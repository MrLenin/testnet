import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER, uniqueId } from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { connectClient, connectSlotClient, ownNick } from '../helpers/s2s-wire.js';
import { channelTs } from '../helpers/registered-channel.js';
import { assertBedLinks } from '../helpers/bed-control.js';

/**
 * A JOIN from a server never leaves a channel at timestamp 0.
 *
 * A server that gets a DESTRUCT for a channel that has members sends the
 * members back over that link: a PART and a JOIN for each, then the modes.
 * That JOIN carried no timestamp.  Where the PART had destroyed the other
 * side's copy, the JOIN made the channel again at 0: older than every real
 * copy, so the server refused every other server's MODE for the channel and
 * sent it back reversed, until a BURST.  A server at 0 sends `J <chan> 0`
 * itself and passes the 0 on.
 *
 * Fixed in three places (fork branch fix/destruct-join-ts): the JOINs sent
 * back after a DESTRUCT name the channel's timestamp, so does the JOIN that
 * sends a member back when a KICK is bounced, and a channel made by a JOIN
 * with no timestamp, or with 0, takes the receiving server's own time, which
 * the first MODE, JOIN or BURST with the real timestamp then normally corrects.
 *
 * The fake server (helpers/fake-server.ts) links to the hub and sends the
 * lines a real server only sends in the crossing.  Case e is for a stock
 * slot build under test (RUN_STOCK_SLOT_CASE=1): the hub may be without the
 * fix there, and only the stock server's copy is judged.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nowSec = (): number => Math.floor(Date.now() / 1000);

/** The nicks NAMES shows `c` in `chan` (status prefixes dropped), lower case.
 * `c` has to be in the channel: the fake server's users are +i, and NAMES
 * hides an invisible user from a client outside the channel. */
async function namesIn(c: RawSocketClient, chan: string): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `nm${uniqueId()}`;
  c.send(`NAMES ${chan}`);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  const re = new RegExp(` 353 \\S+ [=*@] ${escRe(chan)} :(.*)$`, 'i');
  const out: string[] = [];
  for (const l of c.allLines.slice(from)) {
    const m = l.match(re);
    if (!m) continue;
    for (const e of m[1].trim().split(/\s+/))
      out.push(e.replace(/^[~&@%+]+/, '').replace(/!.*$/, '').toLowerCase());
  }
  return out;
}

/** `c` joins `chan` (which exists) to see its members. */
async function joinToLook(c: RawSocketClient, chan: string): Promise<void> {
  c.send(`JOIN ${chan}`);
  await c.waitForJoin(chan, undefined, 10_000);
}

/** The numeric the hub introduced `nick` to the fake server with:
 * `<hub> N <nick> <hop> <ts> <user> <host> [+modes ...] <ip> <YYXXX> :<info>`. */
async function numericOf(fake: FakeServer, nick: string): Promise<string> {
  const line = await fake.waitFor(l => new RegExp(`^\\S+ N ${escRe(nick)} `, 'i').test(l), 15000);
  const head = line.slice(0, line.indexOf(' :'));
  return head.split(' ').pop() as string;
}

describe('A JOIN from a server never leaves a channel at timestamp 0', () => {
  let fake: FakeServer;
  let hubView: RawSocketClient;
  let leafView: RawSocketClient;
  let slotView: RawSocketClient;
  const clients: RawSocketClient[] = [];

  beforeAll(async () => {
    fake = await linkFakeServer();
    hubView = await connectClient(PRIMARY_SERVER, 'drjh', []);
    leafView = await connectClient(SECONDARY_SERVER, 'drjl', []);
    slotView = await connectSlotClient('drjs');
  }, 120_000);

  afterAll(async () => {
    for (const c of [hubView, leafView, slotView]) {
      try { c?.send('QUIT'); } catch { /* gone */ }
      try { c?.close(); } catch { /* closed */ }
    }
    if (fake) await fake.squit();
    await assertBedLinks();
  }, 240_000);

  afterEach(() => {
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    clients.length = 0;
  });

  /** The channel's timestamp on the hub, the leaf and the stock server, once
   * each of them has the channel (null where one still has not after 15 s). */
  async function tsEverywhere(chan: string): Promise<{ hub: number | null; leaf: number | null; slot: number | null }> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const v = {
        hub: await channelTs(hubView, chan),
        leaf: await channelTs(leafView, chan),
        slot: await channelTs(slotView, chan),
      };
      if ((v.hub !== null && v.leaf !== null && v.slot !== null) || Date.now() > deadline) return v;
      await sleep(500);
    }
  }

  /** The same, once all three hold `want` (what they hold after 15 s otherwise). */
  async function tsEverywhereIs(chan: string, want: number): Promise<{ hub: number | null; leaf: number | null; slot: number | null }> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const v = await tsEverywhere(chan);
      if ((v.hub === want && v.leaf === want && v.slot === want) || Date.now() > deadline) return v;
      await sleep(500);
    }
  }

  it('a DESTRUCT for a channel with members is answered with JOINs that carry the timestamp', async () => {
    const chan = `#drj-a-${uniqueId()}`;
    const u = await connectClient(PRIMARY_SERVER, 'drju', []);
    const v = await connectClient(PRIMARY_SERVER, 'drjv', []);
    clients.push(u, v);
    const uNick = ownNick(u);
    const vNick = ownNick(v);
    u.send(`JOIN ${chan}`);
    await u.waitForJoin(chan, undefined, 10_000);
    v.send(`JOIN ${chan}`);
    await v.waitForJoin(chan, undefined, 10_000);
    u.send(`MODE ${chan} +v ${vNick}`);
    u.send(`MODE ${chan} +k drj-key`);
    const T = await channelTs(u, chan);
    expect(T, 'the hub holds the channel with a real timestamp').toBeGreaterThan(1_000_000_000);
    const uNum = await numericOf(fake, uNick);
    const vNum = await numericOf(fake, vNick);
    await fake.roundTrip();

    const from = fake.mark();
    fake.send(`${fake.numeric} DE ${chan} ${T}`);
    const joinOf = (num: string) => (l: string) => new RegExp(`^${escRe(num)} J ${escRe(chan)}( |$)`).test(l);
    const uJoin = await fake.waitFor(joinOf(uNum), 10_000, from);
    const vJoin = await fake.waitFor(joinOf(vNum), 10_000, from);
    const mode = await fake.waitFor(l => new RegExp(`^\\S+ M ${escRe(chan)} `).test(l), 10_000, from);

    expect(uJoin, 'the op is sent back with the channel\'s timestamp').toBe(`${uNum} J ${chan} ${T}`);
    expect(vJoin, 'the voiced member is sent back with the channel\'s timestamp').toBe(`${vNum} J ${chan} ${T}`);
    expect(mode, 'the modes follow in a MODE that carries the timestamp').toMatch(new RegExp(` ${T}$`));
    expect(await channelTs(u, chan), 'the hub\'s own copy is as it was').toBe(T);
  }, 90_000);

  it('a JOIN with no timestamp makes the channel at the server\'s own time, on every server', async () => {
    const chan = `#drj-b-${uniqueId()}`;
    const f = fake.introduceUser(`drjb${uniqueId().slice(0, 5)}`);
    const before = nowSec();
    fake.send(`${f.numeric} J ${chan}`);
    await fake.roundTrip();

    const v = await tsEverywhere(chan);
    expect(v.hub, 'the hub made the channel').not.toBeNull();
    expect(Math.abs((v.hub as number) - before), 'the hub dated it now, not 0').toBeLessThanOrEqual(60);
    expect(v.leaf, 'the leaf holds it at the same timestamp').toBe(v.hub);
    expect(v.slot, 'the stock server holds it at the same timestamp').toBe(v.hub);
    await joinToLook(hubView, chan);
    expect(await namesIn(hubView, chan), 'the user is in it').toContain(f.nick.toLowerCase());
    hubView.send(`PART ${chan}`);
  }, 90_000);

  it('a later MODE with the real timestamp re-dates it', async () => {
    const chan = `#drj-c-${uniqueId()}`;
    const f = fake.introduceUser(`drjc${uniqueId().slice(0, 5)}`);
    fake.send(`${f.numeric} J ${chan}`);
    await fake.roundTrip();
    expect((await tsEverywhere(chan)).hub, 'the hub made the channel').not.toBeNull();

    const real = nowSec() - 86_400;
    fake.send(`${fake.numeric} M ${chan} +n ${real}`);
    await fake.roundTrip();

    const v = await tsEverywhereIs(chan, real);
    expect(v.hub, 'the hub took the older timestamp').toBe(real);
    expect(v.leaf, 'the leaf took it').toBe(real);
    expect(v.slot, 'the stock server took it').toBe(real);
    await joinToLook(hubView, chan);
    await joinToLook(leafView, chan);
    expect(await namesIn(hubView, chan), 'the member is still in it on the hub').toContain(f.nick.toLowerCase());
    expect(await namesIn(leafView, chan), 'and on the leaf').toContain(f.nick.toLowerCase());
    expect((await tsEverywhere(chan)).hub, 'two more joins leave the timestamp where the MODE put it').toBe(real);
    hubView.send(`PART ${chan}`);
    leafView.send(`PART ${chan}`);
  }, 90_000);

  it('JOIN 0 from a server still leaves every channel', async () => {
    const c1 = `#drj-d1-${uniqueId()}`;
    const c2 = `#drj-d2-${uniqueId()}`;
    const f = fake.introduceUser(`drjd${uniqueId().slice(0, 5)}`);
    const ts = nowSec();
    fake.send(`${f.numeric} J ${c1} ${ts}`);
    fake.send(`${f.numeric} J ${c2} ${ts}`);
    await fake.roundTrip();
    expect(await channelTs(hubView, c1), 'a JOIN that names a timestamp makes the channel at it').toBe(ts);
    await joinToLook(hubView, c1);
    await joinToLook(hubView, c2);
    expect(await namesIn(hubView, c1), 'in the first channel').toContain(f.nick.toLowerCase());
    expect(await namesIn(hubView, c2), 'in the second channel').toContain(f.nick.toLowerCase());

    fake.send(`${f.numeric} J 0`);
    await fake.roundTrip();

    const mine = ownNick(hubView).toLowerCase();
    const in1 = await namesIn(hubView, c1);
    const in2 = await namesIn(hubView, c2);
    expect(in1, 'the looking client is still in the first channel').toContain(mine);
    expect(in1, 'the user is out of the first channel').not.toContain(f.nick.toLowerCase());
    expect(in2, 'the looking client is still in the second channel').toContain(mine);
    expect(in2, 'the user is out of the second channel').not.toContain(f.nick.toLowerCase());
    hubView.send(`PART ${c1},${c2}`);
  }, 90_000);

  it('a bounced KICK sends the kicked member back with a JOIN that carries the timestamp', async () => {
    const chan = `#drj-f-${uniqueId()}`;
    const u = await connectClient(PRIMARY_SERVER, 'drjk', []);
    clients.push(u);
    const uNick = ownNick(u);
    u.send(`JOIN ${chan}`);
    await u.waitForJoin(chan, undefined, 10_000);
    const T = await channelTs(u, chan);
    expect(T, 'the hub holds the channel with a real timestamp').toBeGreaterThan(1_000_000_000);
    const uNum = await numericOf(fake, uNick);
    // A user of the fake server joins, with no status on the hub, and kicks the op.
    const f = fake.introduceUser(`drjf${uniqueId().slice(0, 5)}`);
    fake.send(`${f.numeric} J ${chan} ${T}`);
    await fake.roundTrip();

    const from = fake.mark();
    fake.send(`${f.numeric} K ${chan} ${uNum} :not an op here`);
    const join = await fake.waitFor(l => new RegExp(`^${escRe(uNum)} J ${escRe(chan)}( |$)`).test(l), 10_000, from);
    const mode = await fake.waitFor(l => new RegExp(`^\\S+ M ${escRe(chan)} `).test(l), 10_000, from);

    expect(join, 'the kicked member is sent back with the channel\'s timestamp').toBe(`${uNum} J ${chan} ${T}`);
    expect(mode, 'its op follows in a MODE that carries the timestamp').toMatch(new RegExp(` ${T}$`));
    expect(await namesIn(u, chan), 'the member is still in the channel on the hub').toContain(uNick.toLowerCase());
    expect(await channelTs(u, chan), 'the hub\'s own copy is as it was').toBe(T);
  }, 90_000);

  it.runIf(process.env.RUN_STOCK_SLOT_CASE === '1')('the stock server does not take 0 from an unfixed hub', async () => {
    const chan = `#drj-e-${uniqueId()}`;
    const f = fake.introduceUser(`drje${uniqueId().slice(0, 5)}`);
    const before = nowSec();
    fake.send(`${f.numeric} J ${chan}`);
    await fake.roundTrip();

    const v = await tsEverywhere(chan);
    expect(v.slot, 'the stock server made the channel').not.toBeNull();
    expect(Math.abs((v.slot as number) - before), 'the stock server dated it now, not 0').toBeLessThanOrEqual(60);
  }, 90_000);
});
