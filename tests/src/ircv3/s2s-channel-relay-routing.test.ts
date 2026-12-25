/**
 * W5 Task 13: a server RELAYING a channel TAGMSG or multiline batch sends it
 * only toward links with a member behind them.
 *
 * Before Task 13 the hub relayed a leaf user's channel TAGMSG to every
 * IRCv3-aware link (ms_tagmsg, sendcmdto_serv_butone_v3) and every line of
 * a leaf user's multiline batch to every multiline link (ms_multiline),
 * whatever their members.  Now the TAGMSG relay walks the channel's
 * members like the origin does, and the multiline relay fixes the batch's
 * links at its start line (the multiline links with a member behind them)
 * and sends every later line of that batch to exactly those links.
 *
 * The bed's hub has only two other links, the leaf (where the sender is)
 * and the stock slot (legacy: never gets TM or ML), so a third
 * IRCv3-aware, multiline link is needed: a fake server (flags `v`, plus its
 * `ML` advertisement).  Runs alone, under RUN_RESTART_TESTS=1.
 *
 * Not built on the bed (pinned by review):
 *   - a membership change between a batch's start and end at a relay hop
 *     (the route is stored at the start line and compared by pointer):
 *     it needs interleaving inside one batch;
 *   - the create-failure fallback (the start and later lines go to the
 *     live member set): it needs 64 open batches on one link.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  uniqueChannel,
  uniqueId,
  releaseTestAccount,
  RawSocketClient,
} from '../helpers/index.js';
import { HUB, LEAF, CH_CAPS, authed, sleep, tagOf } from '../helpers/chathistory-bed.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tmFor = (chan: string): RegExp => new RegExp(` TM (@\\S+ )?${esc(chan)}(\\s|$)`, 'i');
const mlFor = (chan: string): RegExp => new RegExp(` ML (\\S+ )?(@\\S+ )?${esc(chan)}(\\s|$)`, 'i');
const topicFor = (chan: string, text: string): RegExp =>
  new RegExp(` T ${esc(chan)} .*:${esc(text)}`, 'i');

describe.skipIf(!RUN_RESTART)('a relayed channel TAGMSG / multiline goes only toward links with members (W5 Task 13)', () => {
  let fake: FakeServer;
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    fake = await linkFakeServer({ flags: 'v' });
    // Multiline-capable: the hub sets IsMultiline on the fake (ms_multiline).
    fake.send(`${fake.numeric} ML 4096 24`);
    await fake.roundTrip();
  }, 60_000);

  afterAll(async () => {
    if (fake) await fake.squit('relay routing done');
  });

  afterEach(() => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  /** H (hub, authed) and Lu (leaf, authed, multiline) in a fresh channel. */
  async function setup(prefix: string): Promise<{ chan: string; h: RawSocketClient; lu: RawSocketClient }> {
    const chan = uniqueChannel(prefix);
    const caps = [...CH_CAPS, 'draft/multiline'];
    const h = track(await authed(HUB, 'xrh', pool, undefined, caps));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const lu = track(await authed(LEAF, 'xrl', pool, undefined, caps));
    lu.send(`JOIN ${chan}`);
    await lu.waitForJoin(chan);
    await sleep(1000);
    return { chan, h, lu };
  }

  /** H sets a TOPIC; the fake's lines from `from` up to it. */
  async function fenceFake(h: RawSocketClient, chan: string, from: number): Promise<string[]> {
    const fence = `fence-${uniqueId()}`;
    h.send(`TOPIC ${chan} :${fence}`);
    await fake.waitFor((l) => topicFor(chan, fence).test(l), 15_000, from);
    const lines = fake.lines.slice(from);
    return lines.slice(0, lines.findIndex((l) => topicFor(chan, fence).test(l)));
  }

  /** Lu sends a 3-line batch; H (on the relay hop) sees all of it. */
  async function sendBatch(lu: RawSocketClient, h: RawSocketClient, chan: string, id: string): Promise<void> {
    const ref = `ml${id.slice(0, 6)}`;
    lu.send(`BATCH +${ref} draft/multiline ${chan}`);
    for (const s of ['x1', 'x2', 'x3']) lu.send(`@batch=${ref} PRIVMSG ${chan} :${s}-${id}`);
    lu.send(`BATCH -${ref}`);
    const b = await h.waitForBatch('draft/multiline', 10_000);
    expect(b.messages.map((m) => m.params[1])).toEqual(['x1', 'x2', 'x3'].map((s) => `${s}-${id}`));
  }

  it("the hub relays a leaf user's channel TAGMSG to no link without a member", async () => {
    const { chan, h, lu } = await setup('xr1');
    const id = uniqueId();
    const from = fake.mark();
    lu.send(`@+draft/react=r-${id} TAGMSG ${chan}`);
    await h.waitForLine(new RegExp(`r-${id}`), 10_000);
    const lines = await fenceFake(h, chan, from);
    expect(lines.filter((l) => tmFor(chan).test(l))).toEqual([]);
  }, 60_000);

  it("the hub relays a leaf user's multiline batch to no link without a member", async () => {
    const { chan, h, lu } = await setup('xr2');
    const id = uniqueId();
    const from = fake.mark();
    await sendBatch(lu, h, chan, id);
    const lines = await fenceFake(h, chan, from);
    expect(lines.filter((l) => mlFor(chan).test(l))).toEqual([]);
  }, 60_000);

  it('once the fake has a member, it gets the TAGMSG and the whole batch', async () => {
    const { chan, h, lu } = await setup('xr3');
    // The channel's TS, from the hub's CREATE/JOIN lines toward the fake.
    const tsLine = fake.lines.find((l) => new RegExp(` [CJ] ${esc(chan)} (\\d+)`, 'i').test(l));
    expect(tsLine, 'the fake saw the channel created').toBeTruthy();
    const ts = new RegExp(` [CJ] ${esc(chan)} (\\d+)`, 'i').exec(tsLine!)![1];
    const fz = fake.introduceUser(`fz${uniqueId().slice(0, 5)}`);
    fake.send(`${fz.numeric} J ${chan} ${ts}`);
    await h.waitForLine(new RegExp(`:${fz.nick}!\\S+ JOIN ${esc(chan)}`, 'i'), 10_000);
    await sleep(500);

    const id = uniqueId();
    const from = fake.mark();
    lu.send(`@+draft/react=r-${id} TAGMSG ${chan}`);
    const echo = await lu.waitForLine(new RegExp(`r-${id}.* TAGMSG `), 10_000);
    const msgid = tagOf(echo, 'msgid');
    expect(msgid, `Lu's echo carries the TAGMSG's msgid:\n${echo}`).toBeTruthy();
    await h.waitForLine(new RegExp(`r-${id}`), 10_000);
    await sendBatch(lu, h, chan, id);
    const lines = await fenceFake(h, chan, from);

    const tms = lines.filter((l) => tmFor(chan).test(l));
    expect(tms, 'one TM').toHaveLength(1);
    // The relay restates the origin's msgid in @A (after its 7-char time)
    // and carries the reaction in ,C.
    const tag = tms[0].split(' ', 1)[0];
    expect(tag.startsWith('@A') && tag.slice(9).startsWith(msgid!),
      `the TM's @A carries the origin's msgid ${msgid}:\n${tms[0]}`).toBe(true);
    expect(/,C[^ ]*\+draft\/react=r-/.test(tag) && tag.includes(`r-${id}`),
      `the TM's ,C carries the reaction:\n${tms[0]}`).toBe(true);
    const ml = lines.filter((l) => mlFor(chan).test(l));
    const frames = ml.map((l) => /,M([+.c-])([^, ]+)/.exec(l)).map((m) => (m ? [m[1], m[2]] : ['?', '?']));
    expect(frames.map((f) => f[0]), `the batch's lines:\n${ml.join('\n')}`).toEqual(['+', '.', '.', '-']);
    expect(new Set(frames.map((f) => f[1])).size, 'one batch reference').toBe(1);
  }, 90_000);
});
