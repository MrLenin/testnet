/**
 * Channel metadata across servers: LWW stamps, tombstones and the TS rule
 * (metadata audit 2026-11-23 item 1; owner's rulings 2026-11-24).
 *
 *  - A channel's rows travel stamped: "MD %<channel> <stamp> <key> <flags>
 *    [:value]", tombstone flag D.  Merged by last writer wins, so after a
 *    split both halves end with the newer value of each key and a delete
 *    made on one side reaches the other.
 *  - A channel that loses on channel TS drops its metadata with its modes
 *    and topic, and takes the winner's rows; when ours wins, the rows the
 *    loser's burst sends are dropped.
 *  - A row in the old unstamped form ("MD #chan key ...") counts as stamp
 *    0.0.0: it loses to any stamped row.
 *
 * A fake P10 leaf (helpers/fake-server.ts, IRCv3-aware) bursts channels at
 * chosen timestamps with its own rows; a hub client reads the result.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  isSecondaryServerAvailable, uniqueId, uniqueNick, IRC_OPER, type ServerConfig,
} from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

/** A hub client with metadata, in a channel of its own making (so its op). */
async function hubOp(chan: string, server: ServerConfig = PRIMARY_SERVER): Promise<{ c: RawSocketClient; nick: string; ts: number }> {
  const c = await createClientOnServer(server);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  await c.capReq(['batch', 'draft/metadata-2']);
  c.capEnd();
  const nick = uniqueNick('mcs');
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  c.send(`JOIN ${chan}`);
  await c.waitForParsedLine(m => m.command === 'JOIN', 5000);
  c.send(`MODE ${chan}`);
  const ct = await c.waitForParsedLine(m => m.command === '329', 5000);
  return { c, nick, ts: parseInt(ct.params[2], 10) };
}

/** One SET on the channel; its 761 or FAIL (RATE_LIMITED retried). */
async function setKey(c: RawSocketClient, chan: string, key: string, value?: string): Promise<string> {
  for (let i = 0; i < 5; i++) {
    c.send(value === undefined ? `METADATA ${chan} SET ${key}` : `METADATA ${chan} SET ${key} :${value}`);
    const r = await c.waitForParsedLine(
      m => (m.command === 'FAIL' && m.params[0] === 'METADATA') ||
           ((m.command === '761' || m.command === '766') && m.params[2] === key),
      5000);
    if (r.command === 'FAIL' && r.raw.includes('RATE_LIMITED')) { await sleep(1100); continue; }
    return r.raw;
  }
  throw new Error(`RATE_LIMITED: ${key}`);
}

/** The hub's value of @a key on @a chan, or null. */
async function getKey(c: RawSocketClient, chan: string, key: string): Promise<string | null> {
  await sleep(150);
  c.send(`METADATA ${chan} GET ${key}`);
  const r = await c.waitForParsedLine(
    m => (m.command === '761' || m.command === '766') &&
         m.params[1]?.toLowerCase() === chan.toLowerCase() && m.params[2] === key,
    5000);
  return r.command === '761' ? r.params[r.params.length - 1] : null;
}

/** A stamp @a offsetMs from now (the hub refuses one too far ahead). */
function stamp(offsetMs = 0): string {
  return `${Date.now() + offsetMs}.0.4093`;
}

/** A fake leaf holding its burst open, with one user to put in channels. */
async function fakeWithUser(): Promise<{ fake: FakeServer; member: string }> {
  const fake = await linkFakeServer({ flags: 'v', holdBurst: true });
  cleanup.push(() => fake.squit());
  const u = fake.introduceUser(`fz${uniqueId().slice(0, 6)}`);
  return { fake, member: u.numeric };
}

describe('channel metadata: stamps and the TS rule', () => {
  it('A: a burst of a younger channel loses on TS, and its rows are dropped', async () => {
    const chan = `#mcsa${uniqueId().slice(0, 6)}`;
    const { c, ts } = await hubOp(chan);
    expect(await setKey(c, chan, 'k1', 'hub')).toMatch(/ 761 /);

    const { fake, member } = await fakeWithUser();
    fake.send(`${fake.numeric} B ${chan} ${ts + 100} ${member}:o`);
    fake.send(`${fake.numeric} MD %${chan} ${stamp()} k1 * :fake-stamped`);
    fake.send(`${fake.numeric} MD %${chan} ${stamp()} k2 * :fake-stamped`);
    fake.send(`${fake.numeric} MD ${chan} k3 * :fake-legacy`);
    fake.send(`${fake.numeric} MD ${chan} k1 * :fake-legacy`);
    fake.finish();
    await fake.roundTrip();

    expect(await getKey(c, chan, 'k1')).toBe('hub');
    expect(await getKey(c, chan, 'k2')).toBeNull();
    expect(await getKey(c, chan, 'k3')).toBeNull();
  }, 60000);

  it('B: a burst of an older channel wins: the hub drops its own keys and takes the winner\'s', async () => {
    const chan = `#mcsb${uniqueId().slice(0, 6)}`;
    const { c, ts } = await hubOp(chan);
    expect(await setKey(c, chan, 'k1', 'hub')).toMatch(/ 761 /);
    expect(await setKey(c, chan, 'k3', 'hub-only')).toMatch(/ 761 /);

    const { fake, member } = await fakeWithUser();
    fake.send(`${fake.numeric} B ${chan} ${ts - 1000} ${member}:o`);
    // Stamped an hour ago: older than the hub's writes, taken all the same
    // (the hub's rows went with its TS loss).
    fake.send(`${fake.numeric} MD %${chan} ${stamp(-3600_000)} k1 * :winner`);
    fake.finish();
    await fake.roundTrip();

    expect(await getKey(c, chan, 'k1')).toBe('winner');
    expect(await getKey(c, chan, 'k3')).toBeNull();
  }, 60000);

  it('C: equal TS: the newer row of each key wins, a newer tombstone deletes', async () => {
    const chan = `#mcsc${uniqueId().slice(0, 6)}`;
    const { c, ts } = await hubOp(chan);
    expect(await setKey(c, chan, 'k1', 'hub')).toMatch(/ 761 /);
    expect(await setKey(c, chan, 'k2', 'hub')).toMatch(/ 761 /);
    expect(await setKey(c, chan, 'k3', 'hub')).toMatch(/ 761 /);

    const { fake, member } = await fakeWithUser();
    fake.send(`${fake.numeric} B ${chan} ${ts} ${member}`);
    fake.send(`${fake.numeric} MD %${chan} ${stamp(-600_000)} k1 * :older`);   // the hub's is newer
    fake.send(`${fake.numeric} MD %${chan} ${stamp(2000)} k2 * :newer`);       // the fake's is newer
    fake.send(`${fake.numeric} MD %${chan} ${stamp(2000)} k3 D`);              // a delete made after
    fake.send(`${fake.numeric} MD %${chan} ${stamp(2000)} k4 * :new-key`);
    fake.finish();
    await fake.roundTrip();

    expect(await getKey(c, chan, 'k1')).toBe('hub');
    expect(await getKey(c, chan, 'k2')).toBe('newer');
    expect(await getKey(c, chan, 'k3')).toBeNull();
    expect(await getKey(c, chan, 'k4')).toBe('new-key');
  }, 60000);

  it('D: an unstamped (old form) row loses to a stamped one', async () => {
    const chan = `#mcsd${uniqueId().slice(0, 6)}`;
    const { c, ts } = await hubOp(chan);
    expect(await setKey(c, chan, 'k1', 'hub')).toMatch(/ 761 /);

    const { fake, member } = await fakeWithUser();
    fake.send(`${fake.numeric} B ${chan} ${ts} ${member}`);
    fake.finish();
    fake.send(`${fake.numeric} MD ${chan} k1 * :legacy`);
    fake.send(`${fake.numeric} MD ${chan} k5 * :legacy-new`);   // nothing to beat: taken
    await fake.roundTrip();

    expect(await getKey(c, chan, 'k1')).toBe('hub');
    expect(await getKey(c, chan, 'k5')).toBe('legacy-new');
  }, 60000);

  it('E: the hub bursts its channel rows stamped, and a CLEAR sends stamped tombstones', async () => {
    const chan = `#mcse${uniqueId().slice(0, 6)}`;
    const { c } = await hubOp(chan);
    expect(await setKey(c, chan, 'k1', 'hub')).toMatch(/ 761 /);
    expect(await setKey(c, chan, 'k2', 'gone')).toMatch(/ 766 | 761 /);
    expect(await setKey(c, chan, 'k2')).toMatch(/ 766 | 761 /);   // a delete: its tombstone

    const fake = await linkFakeServer({ flags: 'v' });
    cleanup.push(() => fake.squit());
    const lc = chan.toLowerCase();
    const k1 = fake.lines.find(l => l.toLowerCase().includes(` md %${lc} `) && / k1 /.test(l));
    expect(k1, fake.lines.filter(l => / MD /.test(l)).join('\n')).toMatch(/ MD %\S+ \d+\.\d+\.\d+ k1 \* :hub$/);
    const k2 = fake.lines.find(l => l.toLowerCase().includes(` md %${lc} `) && / k2 /.test(l));
    expect(k2).toMatch(/ MD %\S+ \d+\.\d+\.\d+ k2 D$/);
    expect(fake.lines.some(l => l.toLowerCase().includes(` md ${lc} `)), 'no unstamped channel row').toBe(false);

    const from = fake.mark();
    c.send(`METADATA ${chan} CLEAR`);
    const t = await fake.waitFor(l => l.toLowerCase().includes(` md %${lc} `) && / k1 D$/.test(l), 10000, from);
    expect(t).toMatch(/ \d+\.\d+\.\d+ k1 D$/);
  }, 60000);
});

/** @a c's server's value of @a key on @a chan, asked until it is @a want
 * or @a ms passes; the last answer. */
async function keyBecomes(c: RawSocketClient, chan: string, key: string,
                          want: string | null, ms = 15000): Promise<string | null> {
  const deadline = Date.now() + ms;
  let got: string | null = null;
  while (Date.now() < deadline) {
    got = await getKey(c, chan, key);
    if (got === want) return got;
    await sleep(500);
  }
  return got;
}

/** Give the leaf's client op from the hub's, once the hub has seen it
 * join; returns when the leaf has seen the +o. */
async function opLeaf(hub: RawSocketClient, leaf: RawSocketClient, chan: string, leafNick: string): Promise<void> {
  const deadline = Date.now() + 15000;
  for (;;) {
    hub.clearRawBuffer();
    hub.send(`NAMES ${chan}`);
    const names = await hub.waitForParsedLine(m => m.command === '366', 5000);
    void names;
    if (hub.allLines.some(l => / 353 /.test(l) && l.toLowerCase().includes(leafNick.toLowerCase()))) break;
    if (Date.now() > deadline) throw new Error('the hub never saw the leaf client join');
    await sleep(500);
  }
  hub.send(`MODE ${chan} +o ${leafNick}`);
  await leaf.waitForParsedLine(m => m.command === 'MODE' && m.params[0]?.toLowerCase() === chan.toLowerCase()
                                    && m.params[1] === '+o', 10000);
}

describe('channel metadata: the CLEAR floor', () => {
  it('H: after a CLEAR, an unstamped row of a key the CLEAR never saw does not come back', async () => {
    const chan = `#mcsh${uniqueId().slice(0, 6)}`;
    const { c, ts } = await hubOp(chan);
    expect(await setKey(c, chan, 'k1', 'hub')).toMatch(/ 761 /);
    c.send(`METADATA ${chan} CLEAR`);
    await c.waitForParsedLine(m => m.command === '766' && m.params[2] === 'k1', 5000);
    await sleep(500);

    const { fake, member } = await fakeWithUser();
    fake.send(`${fake.numeric} B ${chan} ${ts} ${member}`);
    fake.finish();
    await fake.roundTrip();
    const from = fake.mark();
    // Written before the CLEAR as far as anyone can tell (no stamp: 0.0.0).
    fake.send(`${fake.numeric} MD ${chan} k9 * :from-before-the-clear`);
    await fake.roundTrip();

    expect(await getKey(c, chan, 'k9')).toBeNull();
    // The hub sends the floor's tombstone for it back, the sender included.
    const t = await fake.waitFor(l => l.toLowerCase().includes(` md %${chan.toLowerCase()} `)
                                      && / k9 D$/.test(l), 10000, from);
    expect(t).toMatch(/ \d+\.\d+\.\d+ k9 D$/);
  }, 60000);
});

describe('channel metadata between two fork servers', () => {
  it('F: a key set on one server reaches the other, and so does its delete', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) { ctx.skip(); return; }
    const chan = `#mcsf${uniqueId().slice(0, 6)}`;
    const hub = await hubOp(chan);
    const leaf = await hubOp(chan, SECONDARY_SERVER);
    await opLeaf(hub.c, leaf.c, chan, leaf.nick);

    expect(await setKey(hub.c, chan, 'k1', 'from-hub')).toMatch(/ 761 /);
    expect(await keyBecomes(leaf.c, chan, 'k1', 'from-hub')).toBe('from-hub');
    expect(await setKey(leaf.c, chan, 'k2', 'from-leaf')).toMatch(/ 761 /);
    expect(await keyBecomes(hub.c, chan, 'k2', 'from-leaf')).toBe('from-leaf');
    await setKey(leaf.c, chan, 'k1');
    expect(await keyBecomes(hub.c, chan, 'k1', null)).toBeNull();
  }, 90000);

  it('G: writes on both sides of a split: both servers end with the newer value of each key, and a delete made in the split', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) { ctx.skip(); return; }
    const chan = `#mcsg${uniqueId().slice(0, 6)}`;
    const hub = await hubOp(chan);
    const leaf = await hubOp(chan, SECONDARY_SERVER);
    await opLeaf(hub.c, leaf.c, chan, leaf.nick);
    expect(await setKey(hub.c, chan, 'k2', 'before')).toMatch(/ 761 /);
    expect(await keyBecomes(leaf.c, chan, 'k2', 'before')).toBe('before');

    const op = await createClientOnServer(PRIMARY_SERVER);
    cleanup.push(() => { try { op.send('QUIT'); } catch { /* */ } op.close(); });
    await op.capLs();
    op.capEnd();
    op.register(uniqueNick('mcsop'));
    await op.waitForNumeric('001', 15000);
    op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.waitForNumeric('381', 20000);

    let healed = false;
    const heal = async (): Promise<void> => {
      op.send('CONNECT leaf.fractalrealities.net');
      for (let i = 0; i < 30 && !healed; i++) {
        await sleep(1000);
        op.clearRawBuffer();
        op.send('LINKS');
        try {
          await op.waitForLine(/ 364 \S+ leaf\.fractalrealities\.net/i, 1500);
          healed = true;
        } catch { /* retry */ }
      }
    };
    cleanup.push(async () => { if (!healed) await heal(); });

    op.send('SQUIT leaf.fractalrealities.net :metadata channel stamps test');
    let split = false;
    for (let i = 0; i < 20 && !split; i++) {
      await sleep(1000);
      op.clearRawBuffer();
      op.send('LINKS');
      const end = await op.waitForParsedLine(m => m.command === '365', 3000);
      split = !op.allLines.some(l => / 364 \S+ leaf\.fractalrealities\.net/i.test(l));
      void end;
    }
    expect(split, 'the leaf never split').toBe(true);

    // In the split: the hub writes k1 first, the leaf later (newer); the
    // leaf deletes k2; the hub alone sets k3.
    expect(await setKey(hub.c, chan, 'k1', 'hub-split')).toMatch(/ 761 /);
    await sleep(1200);
    expect(await setKey(leaf.c, chan, 'k1', 'leaf-split')).toMatch(/ 761 /);
    await setKey(leaf.c, chan, 'k2');
    expect(await setKey(hub.c, chan, 'k3', 'hub-only')).toMatch(/ 761 /);

    await heal();
    expect(healed, 'the link did not come back').toBe(true);

    for (const side of [hub.c, leaf.c]) {
      expect(await keyBecomes(side, chan, 'k1', 'leaf-split')).toBe('leaf-split');
      expect(await keyBecomes(side, chan, 'k2', null)).toBeNull();
      expect(await keyBecomes(side, chan, 'k3', 'hub-only')).toBe('hub-only');
    }
  }, 180000);
});
