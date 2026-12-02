/**
 * A server MODE that takes a re-created channel back to an older timestamp
 * and sets +R drops the metadata set in the re-created channel (fork
 * ircd, `fix/redate-drops-interim-metadata`; registration-timestamp design,
 * ircd change 1).
 *
 * A registered (+R) channel keeps its metadata in each fork server's store
 * under the channel name.  When everybody leaves, the channel is destroyed
 * and the stored rows stay.  Users who come back re-create it under a newer
 * timestamp, without +R: whoever holds ops can set keys on it, in memory
 * only.  Services then take the channel back with a server MODE carrying the
 * registration's older timestamp and +R.  The +R hook loads the channel:
 * memory first goes to the store under each row's own stamp, then the store
 * comes back into memory -- so the newer interim rows used to overwrite the
 * registration's stored ones.  Now each server that applies such a MODE
 * drops its in-memory metadata first (subscribers told of each key's unset),
 * and the load restores the registration's rows.  A re-date without +R, and
 * a +R at the channel's own timestamp, keep the keys as before.
 *
 * The server MODEs come from the fake leaf (`fuzz.fractalrealities.net`,
 * numeric Fz), not from X3: no ChanServ command is used.  A is a hub client
 * (the channel's creator and chanop), B a client of the leaf.  Each +R set
 * here is removed again with a -R from the fake leaf, which wipes the
 * channel's stored rows on every fork server.  No KILL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  RawSocketClient, SECONDARY_SERVER, createClientOnServer, isSecondaryServerAvailable,
  uniqueId, uniqueNick,
} from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { hubClient, channelTs, type Cleanup } from '../helpers/registered-channel.js';

const CAPS = ['batch', 'draft/metadata-2'];
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

let fake: FakeServer | null = null;
let leafUp = false;
beforeAll(async () => {
  leafUp = await isSecondaryServerAvailable();
  fake = await linkFakeServer({});
}, 120_000);
afterAll(async () => { await fake?.squit(); }, 30_000);

/** The lines @a c receives in answer to @a line, fenced by a PING. */
async function ex(c: RawSocketClient, line: string, timeout = 15000): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `ri${uniqueId()}`;
  c.send(line);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), timeout);
  await sleep(150);   // METADATA_RATE_LIMIT
  return c.allLines.slice(from);
}

/** What a GET of @a key of @a chan answers @a c: "<vis> :<value>", '766',
 * or the lines. */
async function get(c: RawSocketClient, chan: string, key: string): Promise<string> {
  const l = await ex(c, `METADATA ${chan} GET ${key}`);
  for (const x of l) {
    const m = x.match(/ 761 \S+ (\S+) (\S+) (\S+) :(.*)$/);
    if (m && m[1].toLowerCase() === chan.toLowerCase() && m[2] === key) return `${m[3]} :${m[4]}`;
  }
  if (l.some(x => new RegExp(` 766 \\S+ ${escRe(chan)} ${escRe(key)}( |$)`, 'i').test(x))) return '766';
  return `?? ${l.join(' | ')}`;
}

async function setOk(c: RawSocketClient, chan: string, rest: string): Promise<void> {
  const l = await ex(c, `METADATA ${chan} SET ${rest}`);
  expect(l.some(x => / 761 /.test(x)), `SET ${chan} ${rest}: ${l.join(' | ')}`).toBe(true);
}

async function join(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
  await w.c.waitForNumeric('366', 10000).catch(() => undefined);
}

/** A metadata-aware client on the leaf. */
async function leafClient(): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createClientOnServer(SECONDARY_SERVER);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(CAPS);
  expect(r.nak, 'CAP REQ (leaf)').toEqual([]);
  c.capEnd();
  const nick = uniqueNick('rib').slice(0, 15);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await sleep(1000);   // welcome traffic
  return { c, nick };
}

/** The fake leaf's server MODE on @a chan, and the MODE it causes seen by
 * each of @a members (a member of the channel on the server it is on). */
async function serverMode(chan: string, modes: string, ts: number,
  members: Array<{ c: RawSocketClient }>): Promise<void> {
  const marks = members.map(m => m.c.allLines.length);
  fake!.send(`${fake!.numeric} M ${chan} ${modes} ${ts}`);
  await fake!.roundTrip();
  const re = new RegExp(` MODE ${escRe(chan)} :?${escRe(modes)}( |$)`, 'i');
  await Promise.all(members.map((m, i) => (async () => {
    const deadline = Date.now() + 10000;
    while (!m.c.allLines.slice(marks[i]).some(l => re.test(l))) {
      if (Date.now() > deadline) throw new Error(`no MODE ${chan} ${modes} seen: ${m.c.allLines.slice(marks[i]).join(' | ')}`);
      await sleep(100);
    }
  })()));
}

/** -R from the fake leaf at the channel's current timestamp (the fork
 * servers then wipe its stored rows), if the channel still exists. */
async function unmark(w: { c: RawSocketClient }, chan: string): Promise<void> {
  const ts = await channelTs(w.c, chan);
  if (ts === null || !fake?.alive) return;
  fake.send(`${fake.numeric} M ${chan} -R ${ts}`);
  await fake.roundTrip();
  await sleep(500);
}

describe('a server MODE that re-dates a channel and sets +R', () => {
  it("a key set in the re-created channel is gone and the registration's stored key is back", async (ctx) => {
    if (!leafUp) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = `#rdmd-${uniqueId()}`;
    const A = await hubClient(cleanup, 'ria', CAPS);

    // The registration: #c created at T1, marked +R at its own timestamp,
    // k1 stored.
    await join(A, chan);
    const t1 = await channelTs(A.c, chan);
    expect(t1, `precondition: ${chan} exists (329)`).not.toBeNull();
    await serverMode(chan, '+R', t1!, [A]);
    await setOk(A.c, chan, 'k1 :reg');
    expect(await get(A.c, chan, 'k1'), 'precondition: k1 is set').toBe('* :reg');

    // Everybody leaves: the channel is destroyed, its stored rows stay.
    await ex(A.c, `PART ${chan}`);
    await sleep(1000);
    expect(await channelTs(A.c, chan), `precondition: ${chan} is gone (403)`).toBeNull();
    await sleep(2000);

    // Re-created at T2, not +R; the chanop sets interim keys.
    const B = await leafClient();
    await join(A, chan);
    cleanup.push(() => unmark(A, chan));
    await ex(B.c, 'METADATA * SUB k1');
    await ex(B.c, 'METADATA * SUB k2');
    await join(B, chan);
    const t2 = await channelTs(A.c, chan);
    expect(t2, `precondition: ${chan} re-created later than ${t1}`).toBeGreaterThan(t1!);
    await setOk(A.c, chan, 'k1 :interim');
    await setOk(A.c, chan, 'k2 :interim2');
    await sleep(1000);
    expect(await get(B.c, chan, 'k2'), 'precondition: the leaf has k2').toBe('* :interim2');

    // Taken back: the registration's timestamp and +R.
    const bMark = B.c.allLines.length;
    await serverMode(chan, '+R', t1!, [A, B]);
    await sleep(1000);

    const bSince = B.c.allLines.slice(bMark);
    const seen = {
      k1Hub: await get(A.c, chan, 'k1'),
      k1Leaf: await get(B.c, chan, 'k1'),
      k2Hub: await get(A.c, chan, 'k2'),
      k2Leaf: await get(B.c, chan, 'k2'),
      bToldK2Unset: bSince.some(l => new RegExp(` METADATA ${escRe(chan)} k2 \\*$`, 'i').test(l)),
      ts: await channelTs(A.c, chan),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      k1Hub: '* :reg',
      k1Leaf: '* :reg',
      k2Hub: '766',
      k2Leaf: '766',
      bToldK2Unset: true,
      ts: t1,
    });
  }, 120_000);

  it('a re-date that does not set +R keeps the keys', async () => {
    const chan = `#rdmd-${uniqueId()}`;
    const A = await hubClient(cleanup, 'ria', CAPS);
    await join(A, chan);
    const t = await channelTs(A.c, chan);
    expect(t, `precondition: ${chan} exists (329)`).not.toBeNull();
    await setOk(A.c, chan, 'k :v');
    await serverMode(chan, '+m', t! - 10, [A]);
    expect(await channelTs(A.c, chan), 'the channel was re-dated').toBe(t! - 10);
    expect(await get(A.c, chan, 'k')).toBe('* :v');
  }, 60_000);

  it("+R at the channel's own timestamp keeps the keys set before it", async () => {
    const chan = `#rdmd-${uniqueId()}`;
    const A = await hubClient(cleanup, 'ria', CAPS);
    await join(A, chan);
    cleanup.push(() => unmark(A, chan));
    const t = await channelTs(A.c, chan);
    expect(t, `precondition: ${chan} exists (329)`).not.toBeNull();
    await setOk(A.c, chan, 'k :v');
    await serverMode(chan, '+R', t!, [A]);
    expect(await channelTs(A.c, chan), 'the timestamp is unchanged').toBe(t);
    expect(await get(A.c, chan, 'k')).toBe('* :v');
  }, 60_000);
});
