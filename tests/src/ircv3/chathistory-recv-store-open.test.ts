/**
 * W5 Task 13 fix round 1 (R43): a receive window counts as open only while
 * the storage rule's channel half holds.
 *
 * A store keeps a channel row only past one gate (channel_store_wanted):
 * the row is ours or a member of ours is in the channel, AND the channel's
 * own storage rule holds -- not +P, and with CHATHISTORY_REQUIRE_AUTH on, an
 * authenticated member or +H (channel_store_open).  The receive window used
 * to read only the member half, so while the channel half refused rows the
 * window still claimed them: a page answered locally from that window was
 * complete without rows a storage peer did keep.  On prod (REQUIRE_AUTH on
 * everywhere) that is a race -- a row crossing the arrival of a channel's
 * first authenticated member, the departure of its last, or a ±H / ±P, from
 * another server -- each server judging the row against its own view.
 *
 * Now the window is open only while (a local member AND channel_store_open),
 * re-decided wherever an input changes (the authenticated-member count
 * crossing 0, ±H, ±P, SET CHATHISTORY_REQUIRE_AUTH), with the usual 30 s
 * slack on both edges, so a row refused here falls outside every window
 * and its page federates.
 *
 * The race itself cannot be timed on the bed; these cases build the same
 * divergence deterministically by turning REQUIRE_AUTH on for the hub
 * alone: the hub refuses the rows of an unauthenticated channel, the leaf
 * keeps them.  Every requester is authenticated (REQUIRE_AUTH lets only
 * them query) and negotiates CH_MSG_CAPS.  Federation is read from the
 * hub's `STATS chathistory` "Federation: started" count.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  uniqueChannel,
  uniqueId,
  releaseTestAccount,
  ownNick,
  HUB_NAME,
  RawSocketClient,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_MSG_CAPS,
  authed,
  plain,
  operOn,
  say,
  history,
  sleep,
} from '../helpers/chathistory-bed.js';
import { setFeature } from '../helpers/trim-stats.js';

/** How long one STATS reply may take (the bed hub runs under valgrind). */
const STATS_REPLY_MS = 45_000;

/** The hub's `Federation: started N` (pages it federated since it started). */
async function fedStarted(op: RawSocketClient): Promise<number> {
  op.clearRawBuffer();
  op.send(`STATS chathistory ${HUB_NAME}`);
  const lines: string[] = [];
  for (;;) {
    const m = await op.waitForParsedLine(
      (x) => x.command === '249' || x.command === '219', STATS_REPLY_MS);
    if (m.command === '219') break;
    lines.push(m.params[m.params.length - 1] ?? '');
  }
  const f = lines.map((l) => /Federation: started (\d+)/.exec(l)).find((m) => m);
  if (!f) throw new Error(`no Federation line in STATS chathistory:\n${lines.join('\n')}`);
  return Number(f[1]);
}

/** The value a boolean feature has on `op`'s server (GET), 'TRUE' or 'FALSE'. */
async function featureNow(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 5000);
  return /: TRUE/.test(r.raw) ? 'TRUE' : 'FALSE';
}

/** SET a boolean feature and confirm it with GET. */
async function setBool(op: RawSocketClient, name: string, value: 'TRUE' | 'FALSE'): Promise<void> {
  await setFeature(op, name, value);
  expect(await featureNow(op, name), `${name} is ${value}`).toBe(value);
}

/** ISO time of `ms`. */
const iso = (ms: number): string => new Date(ms).toISOString();

/** How long after the hub processed an event (seen by its echo) its window
 * surely opened: the 30 s slack, plus a margin for the second a span is
 * widened to. */
const SLACK_MARGIN_MS = 33_000;

describe('a receive window is open only while the storage rule holds (W5 Task 13, R43)', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  let opHub: RawSocketClient | undefined;
  let priorAuth: string | undefined;
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  /** The hub's oper, with REQUIRE_AUTH's prior value noted for the restore. */
  async function hubOper(): Promise<RawSocketClient> {
    opHub = track(await operOn(HUB));
    priorAuth = await featureNow(opHub, 'CHATHISTORY_REQUIRE_AUTH');
    return opHub;
  }

  afterEach(async () => {
    if (opHub && priorAuth) {
      try {
        await setBool(opHub, 'CHATHISTORY_REQUIRE_AUTH', priorAuth as 'TRUE' | 'FALSE');
      } catch {
        /* reported by the next case's own read */
      }
    }
    opHub = undefined;
    priorAuth = undefined;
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

  it('with no authenticated member the hub\'s window stays shut, and the first one opens it only after the slack', async () => {
    const op = await hubOper();
    await setBool(op, 'CHATHISTORY_REQUIRE_AUTH', 'TRUE');   // the hub alone
    const chan = uniqueChannel('rso');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;

    // H creates the channel on the hub: its only member, not authenticated.
    const h = track(await plain(HUB, 'rsh', CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const l = track(await plain(LEAF, 'rsl', CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(500);
    // The hub refuses these (no authenticated member); the leaf keeps them.
    await say(l, chan, t('m1'));
    await say(l, chan, t('m2'));
    await h.waitForLine(new RegExp(t('m2')), 8000);

    // A, authenticated, joins on the hub: the channel's first.
    const a = track(await authed(HUB, 'rsa', pool, undefined, CH_MSG_CAPS));
    a.send(`JOIN ${chan}`);
    await a.waitForJoin(chan);
    // Taken after the hub's echo: the hub (under valgrind) can process a
    // JOIN seconds after it was sent, and the window opens 30 s after it
    // processed it -- never after this.
    const tJoin = Date.now();
    await sleep(300);

    // The hub's window was shut until now and opens 30 s after A's JOIN:
    // a page over the channel's life federates, and gets the leaf's rows.
    const before = await fedStarted(op);
    const page = await history(a, `LATEST ${chan} * 10`);
    expect(page.rows.map((r) => r.text), 'the rows only the leaf kept').toEqual([t('m1'), t('m2')]);
    expect(await fedStarted(op), 'the page federated').toBe(before + 1);

    // A span that starts after A's JOIN but before the slack is not
    // received either ...
    const early = await fedStarted(op);
    await history(a, `AFTER ${chan} timestamp=${iso(tJoin + 1000)} 10`);
    expect(await fedStarted(op), 'not yet received: federates').toBe(early + 1);

    // ... while one past the slack is: the window opened there.
    await sleep(Math.max(0, tJoin + SLACK_MARGIN_MS - Date.now()));
    const tOpen = Date.now();
    await sleep(1100);
    await say(l, chan, t('m3'));
    await sleep(800);
    const late = await fedStarted(op);
    const after = await history(a, `AFTER ${chan} timestamp=${iso(tOpen)} 10`);
    expect(after.rows.map((r) => r.text)).toEqual([t('m3')]);
    expect(await fedStarted(op), 'received since the slack: answered locally').toBe(late);
  }, 120_000);

  it('the channel\'s last authenticated member leaving on the leaf shuts the hub\'s window', async () => {
    // The prod path: the crossing to no authenticated member is a REMOTE
    // member's PART here.  The hub has a member of its own all along (H),
    // so only that crossing can shut its window.
    const op = await hubOper();
    await setBool(op, 'CHATHISTORY_REQUIRE_AUTH', 'TRUE');   // the hub alone
    const chan = uniqueChannel('rsr');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;

    const h = track(await plain(HUB, 'rsh', CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const l = track(await authed(LEAF, 'rsl', pool, undefined, CH_MSG_CAPS));
    const ln = ownNick(l);
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    // L's JOIN on the hub (H sees it): the channel's first authenticated
    // member, so the hub's window opens 30 s after this.
    await h.waitForLine(new RegExp(`:${ln}!\\S+ JOIN ${chan}`, 'i'), 10_000);
    const tL = Date.now();
    const l2 = track(await plain(LEAF, 'rsm', CH_MSG_CAPS));
    l2.send(`JOIN ${chan}`);
    await l2.waitForJoin(chan);
    await sleep(Math.max(0, tL + SLACK_MARGIN_MS - Date.now()));
    const tOpen = Date.now();
    await sleep(1100);
    // Received and kept by both: the hub's window is open.
    await say(l2, chan, t('p'));
    await h.waitForLine(new RegExp(t('p')), 8000);

    // L parts on the leaf: the hub's count crosses to 0 on a remote PART.
    l.send(`PART ${chan}`);
    await h.waitForLine(new RegExp(`:${ln}!\\S+ PART :?${chan}`, 'i'), 10_000);
    // The hub refuses m (no authenticated member); the leaf keeps it.
    await say(l2, chan, t('m'));
    await h.waitForLine(new RegExp(t('m')), 8000);

    const a = track(await authed(HUB, 'rsa', pool, undefined, CH_MSG_CAPS));
    a.send(`JOIN ${chan}`);
    await a.waitForJoin(chan);
    await sleep(300);
    // A span from inside the window that was open: had the remote PART not
    // shut it, the window would still claim [tOpen, now] and the page
    // would be answered locally without m.
    const before = await fedStarted(op);
    const page = await history(a, `AFTER ${chan} timestamp=${iso(tOpen)} 10`);
    expect(page.rows.map((r) => r.text), 'm, which only the leaf kept, is on the page')
      .toEqual([t('p'), t('m')]);
    expect(await fedStarted(op), 'the page federated').toBe(before + 1);
  }, 120_000);

  it('SET CHATHISTORY_REQUIRE_AUTH shuts the window of every channel with no authenticated member', async () => {
    const op = await hubOper();
    await setBool(op, 'CHATHISTORY_REQUIRE_AUTH', 'FALSE');
    const id = uniqueId();
    const chans = [uniqueChannel('rsa'), uniqueChannel('rsb')];

    // Two channels created on the hub, each with an unauthenticated member
    // on each server: the hub's windows open from their creation.
    const h = track(await plain(HUB, 'rsh', CH_MSG_CAPS));
    const l = track(await plain(LEAF, 'rsl', CH_MSG_CAPS));
    for (const c of chans) {
      h.send(`JOIN ${c}`);
      await h.waitForJoin(c);
      l.send(`JOIN ${c}`);
      await l.waitForJoin(c);
    }
    await sleep(500);

    // REQUIRE_AUTH on the hub: both windows shut; the hub refuses x, the
    // leaf keeps it.
    await setBool(op, 'CHATHISTORY_REQUIRE_AUTH', 'TRUE');
    for (const c of chans) await say(l, c, `x-${id}`);
    await sleep(800);

    const a = track(await authed(HUB, 'rsa', pool, undefined, CH_MSG_CAPS));
    for (const c of chans) {
      a.send(`JOIN ${c}`);
      await a.waitForJoin(c);
    }
    await sleep(300);
    const before = await fedStarted(op);
    for (const c of chans) {
      const page = await history(a, `LATEST ${c} * 10`);
      expect(page.rows.map((r) => r.text), `${c}: the row only the leaf kept`).toEqual([`x-${id}`]);
    }
    expect(await fedStarted(op), 'both pages federated').toBe(before + 2);
  }, 90_000);

  it('+P shuts the window and -P opens it again only after the slack', async () => {
    const op = await hubOper();
    await setBool(op, 'CHATHISTORY_REQUIRE_AUTH', 'FALSE');
    const chan = uniqueChannel('rsp');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;

    // H (authenticated) creates the channel on the hub: its window opens
    // from the creation.
    const h = track(await authed(HUB, 'rsh', pool, undefined, CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const l = track(await authed(LEAF, 'rsl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(500);
    await say(h, chan, t('a1'));

    h.send(`MODE ${chan} +P`);
    await h.waitForLine(new RegExp(` MODE ${chan} \\+P`, 'i'), 8000);
    h.send(`MODE ${chan} -P`);
    await h.waitForLine(new RegExp(` MODE ${chan} -P`, 'i'), 8000);
    const tMinus = Date.now();
    await sleep(300);

    // The span from the creation to now crosses the +P stretch: not
    // received here, so the page federates (its rows are the same).
    const before = await fedStarted(op);
    const page = await history(h, `LATEST ${chan} * 10`);
    expect(page.rows.map((r) => r.text)).toEqual([t('a1')]);
    expect(await fedStarted(op), 'the +P stretch is not received: federates').toBe(before + 1);

    // Past the slack after -P the window is open again.
    await sleep(Math.max(0, tMinus + SLACK_MARGIN_MS - Date.now()));
    const tOpen = Date.now();
    await sleep(1100);
    await say(h, chan, t('b1'));
    await sleep(500);
    const late = await fedStarted(op);
    const after = await history(h, `AFTER ${chan} timestamp=${iso(tOpen)} 10`);
    expect(after.rows.map((r) => r.text)).toEqual([t('b1')]);
    expect(await fedStarted(op), 'received since the slack: answered locally').toBe(late);
  }, 120_000);
});
