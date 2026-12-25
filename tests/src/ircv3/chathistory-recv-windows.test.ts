/**
 * W5 Task 9 (D2 = B): receive windows.
 *
 * P10 sends a channel PRIVMSG only toward links with members behind them,
 * so a server stores a channel's messages only while it has a member
 * there.  Before Task 9 a CHATHISTORY page federated only when it was
 * short (or overlapped a storage peer's absence): a FULL page whose span
 * covered a stretch when this server had no member silently skipped the
 * rows said meanwhile.
 *
 * Each server now records, per channel, the windows during which it had a
 * local member that the channel's messages are relayed to (it received the
 * channel's traffic) -- never a deaf (+d) member nor one with a positive
 * SILENCE mask, which the sender's server skips -- and a channel page
 * federates when the span it claims is not inside one of them -- full or
 * not.  A short page over a span it did receive is answered locally (the
 * old short-page trigger is gone for channels; PM targets keep it).
 *
 * Every requester negotiates CH_MSG_CAPS (no draft/event-playback), so
 * JOIN/PART rows never fill a page.  Window bounds are never asserted:
 * a close is backdated 30 s (an in-flight relay can carry earlier times),
 * so a hub presence shorter than that leaves no window at all, which
 * still federates.
 *
 * Not built on the bed (pinned elsewhere):
 *   - the local floor: reaching it needs a drain past everyone's share;
 *     pinned by chathistory_recv_cmocka's test_rcv_clip* and review of
 *     history_recv_covers.  The per-owner clip (Q1) of an OPEN window has
 *     its own file, chathistory-recv-owner-clip.test.ts (a drain, alone);
 *   - a remote alias membership never opens a window: it needs a session
 *     whose alias is on a peer with no local member here; pinned by review
 *     of channel_has_local_member (MyConnect only);
 *   - the TS-loss reset: pinned by review (Task 3's Net Rider case runs
 *     the path);
 *   - a failed window write: the window's open start is kept in memory and
 *     history_recv_covers never reads the record's own (a stale one cannot
 *     come back); it needs a store failing writes; pinned by review.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  uniqueChannel,
  uniqueId,
  releaseTestAccount,
  getTestAccount,
  bouncerDisableHold,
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
  splitLeaf,
  healLeaf,
} from '../helpers/chathistory-bed.js';
import { restoreLinks } from '../helpers/topology.js';
import { setFeature } from '../helpers/trim-stats.js';
import { LEAF_NAME } from '../helpers/s2s-wire.js';

/** Cases that SQUIT the leaf run only under RUN_RESTART_TESTS=1, alone. */
const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

/** How long one STATS reply may take (the bed hub runs under valgrind). */
const STATS_REPLY_MS = 45_000;

/**
 * `STATS chathistory <hub>`'s federation counter (trim-stats.ts style):
 *   H :  Federation: started N (unreceived N, short N, absence N, context N), slot misses N, window misses N
 * N started = the channel/PM pages this server federated since it started.
 */
async function fedStarted(op: RawSocketClient): Promise<number> {
  return (await fedCounts(op)).started;
}

/** The Federation line's `started` and `context` counts. */
async function fedCounts(op: RawSocketClient): Promise<{ started: number; context: number }> {
  op.clearRawBuffer();
  op.send(`STATS chathistory ${HUB_NAME}`);
  const lines: string[] = [];
  for (;;) {
    const m = await op.waitForParsedLine(
      (x) => x.command === '249' || x.command === '219', STATS_REPLY_MS);
    if (m.command === '219') break;
    lines.push(m.params[m.params.length - 1] ?? '');
  }
  const f = lines
    .map((l) => /Federation: started (\d+) \(unreceived \d+, short \d+, absence \d+, context (\d+)\), slot misses \d+/.exec(l))
    .find((m) => m);
  if (!f) throw new Error(`no Federation line in STATS chathistory:\n${lines.join('\n')}`);
  return { started: Number(f[1]), context: Number(f[2]) };
}

/**
 * Case 3's check, inline: `c` just created `chan` on the hub and is its only
 * member, so the hub's window is live from the channel's creation and an
 * empty short page is answered locally -- complete, no federation.  Run
 * before a case changes `c`'s modes, so a case that expects federation
 * afterwards cannot pass only because the hub's windows were not live (no
 * storage peer's burst ended yet) or the leaf's absence was still open.
 */
async function liveWindowCheck(c: RawSocketClient, chan: string, opHub: RawSocketClient): Promise<void> {
  const before = await fedStarted(opHub);
  const page = await history(c, `LATEST ${chan} * 10`);
  expect(page.rows, 'a fresh channel has no rows').toEqual([]);
  expect(page.end, 'the sole creator\'s short page is complete').toBe(true);
  expect(await fedStarted(opHub), 'answered locally: the hub\'s window is live').toBe(before);
}

/**
 * After a relink the leaf's absence stays open until its burst has ended
 * (Task 12), and a page then is partial: wait (<= 60 s) until a probe page
 * on a fresh channel of `c`'s is not.
 */
async function waitLeafAbsenceClosed(c: RawSocketClient): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const probe = uniqueChannel('rwp');
    c.send(`JOIN ${probe}`);
    await c.waitForJoin(probe);
    const p = await history(c, `LATEST ${probe} * 10`);
    c.send(`PART ${probe}`);
    if (!p.partial) return;
    if (Date.now() >= deadline) throw new Error('the leaf\'s absence never closed');
    await sleep(2000);
  }
}

/** `c`'s nick, as its 001 named it. */
function nickOf(c: RawSocketClient): string {
  for (const l of c.allLines) {
    const m = /^(?:@\S+ )?:\S+ 001 (\S+) /.exec(l);
    if (m) return m[1];
  }
  throw new Error('no 001 seen');
}

/** The value a boolean feature has on `op`'s server (GET), 'TRUE' or 'FALSE'. */
async function featureNow(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 5000);
  return /: TRUE/.test(r.raw) ? 'TRUE' : 'FALSE';
}

describe('chathistory receive windows: a page federates over spans this server did not receive', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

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

  it('a full hub page across a window with no hub member is filled from the leaf', async () => {
    const chan = uniqueChannel('rw');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;

    // L1 (leaf, authed) and H1 (hub) join; A reaches both stores.
    const l1 = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l1.send(`JOIN ${chan}`);
    await l1.waitForJoin(chan);
    const h1 = track(await plain(HUB, 'rwh', CH_MSG_CAPS));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    await sleep(500);
    await say(l1, chan, t('A'));
    await sleep(800);

    // H1 leaves: the hub has no member while B1..B3 are said (not relayed to it).
    h1.send(`PART ${chan}`);
    await sleep(800);
    for (const s of ['B1', 'B2', 'B3']) await say(l1, chan, t(s));
    await sleep(800);

    // H2 joins the hub; C1..C3 reach both stores.
    const h2 = track(await plain(HUB, 'rwh', CH_MSG_CAPS));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(500);
    for (const s of ['C1', 'C2', 'C3']) await say(l1, chan, t(s));
    await sleep(1000);

    // The hub alone holds A, C1, C2, C3: a full page, whose span covers the gap.
    const page = await history(h2, `LATEST ${chan} * 4`);
    expect(page.rows.map((r) => r.text)).toEqual([t('B3'), t('C1'), t('C2'), t('C3')]);
  });

  it('strict presence: an account present via the leaf sees the gap rows on the hub', async () => {
    const chan = uniqueChannel('rws');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const opHub = track(await operOn(HUB));
    const opLeaf = track(await operOn(LEAF));
    const priorHub = await featureNow(opHub, 'CHATHISTORY_STRICT_PRESENCE');
    const priorLeaf = await featureNow(opLeaf, 'CHATHISTORY_STRICT_PRESENCE');
    opHub.send('SET CHATHISTORY_STRICT_PRESENCE TRUE');
    opLeaf.send('SET CHATHISTORY_STRICT_PRESENCE TRUE');
    await sleep(400);
    try {
      const acct = await getTestAccount();
      if (acct.fromPool) pool.push(acct.account);

      // X (leaf) is present from before A to after C3.
      const x1 = track(await authed(LEAF, 'rwx', pool, acct, CH_MSG_CAPS));
      x1.send(`JOIN ${chan}`);
      await x1.waitForJoin(chan);
      // Y holds hub reception for A ...
      const y = track(await plain(HUB, 'rwy', CH_MSG_CAPS));
      y.send(`JOIN ${chan}`);
      await y.waitForJoin(chan);
      await sleep(500);
      await say(x1, chan, t('A'));
      await sleep(800);
      // ... is gone for B1..B3 ...
      y.send(`PART ${chan}`);
      await sleep(800);
      for (const s of ['B1', 'B2', 'B3']) await say(x1, chan, t(s));
      await sleep(800);
      // ... and back for C1..C3.
      y.send(`JOIN ${chan}`);
      await y.waitForJoin(chan);
      await sleep(500);
      for (const s of ['C1', 'C2', 'C3']) await say(x1, chan, t(s));
      await sleep(800);

      // X leaves for good (no held ghost), then comes back on the HUB.
      expect(await bouncerDisableHold(x1)).toBe(true);
      x1.send('QUIT');
      await sleep(1500);
      const x2 = track(await authed(HUB, 'rwx', pool, acct, CH_MSG_CAPS));
      x2.send(`JOIN ${chan}`);
      await x2.waitForJoin(chan);
      await sleep(800);

      const page = await history(x2, `LATEST ${chan} * 4`);
      expect(page.rows.map((r) => r.text)).toEqual([t('B3'), t('C1'), t('C2'), t('C3')]);
    } finally {
      opHub.send(`SET CHATHISTORY_STRICT_PRESENCE ${priorHub}`);
      opLeaf.send(`SET CHATHISTORY_STRICT_PRESENCE ${priorLeaf}`);
      await sleep(300);
    }
  });

  it('a short page over a received span answers locally', async () => {
    const opHub = track(await operOn(HUB));
    const before = await fedStarted(opHub);

    // H creates a fresh channel (its sole member) and speaks.
    const chan = uniqueChannel('rwf');
    const h = track(await authed(HUB, 'rwf', pool, undefined, CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    await sleep(300);
    await say(h, chan, 'one');
    await say(h, chan, 'two');
    await sleep(300);

    const page = await history(h, `LATEST ${chan} * 10`);
    expect(page.rows.map((r) => r.text)).toEqual(['one', 'two']);
    expect(page.end).toBe(true);
    expect(await fedStarted(opHub)).toBe(before);
  });

  it('a full page whose newest row is older than a span the hub did not receive is filled from the leaf', async () => {
    // LATEST claims "nothing newer": its span runs to now, not to the
    // newest row the hub holds.  The hub's window covers A1..A4 (H1 stays
    // well past the 30 s close backdate), but not B1, said after H1 left.
    const chan = uniqueChannel('rwn');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;

    const l1 = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l1.send(`JOIN ${chan}`);
    await l1.waitForJoin(chan);
    const h1 = track(await plain(HUB, 'rwh', CH_MSG_CAPS));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    // H1's window opens 30 s after its JOIN (a relay in flight may carry
    // earlier times), and a span is widened to whole seconds: A1 must fall
    // in a later second than the window's start, or the span would not be
    // received for that reason alone and the case would not discriminate.
    await sleep(31_500);
    for (const s of ['A1', 'A2', 'A3', 'A4']) await say(l1, chan, t(s));
    await sleep(33_000);
    h1.send(`PART ${chan}`);
    await sleep(800);
    await say(l1, chan, t('B1'));
    await sleep(800);

    const h2 = track(await plain(HUB, 'rwh', CH_MSG_CAPS));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(500);
    // The hub alone: A1..A4, a full page entirely inside its closed window.
    const page = await history(h2, `LATEST ${chan} * 4`);
    expect(page.rows.map((r) => r.text)).toEqual([t('A2'), t('A3'), t('A4'), t('B1')]);
  }, 120_000);

  it('a reaction to a page\'s row, said while the hub had no member, is fetched although the page\'s own span was received', async () => {
    // Context (reactions, redactions) hangs on a page's rows whatever the
    // child's own time, so a page with rows is answered locally only if
    // everything from its oldest row to now was received (user decision
    // 2026-11-08, option B).  Here the page's own span is inside the hub's
    // window, but the reaction came while the hub had no member: the page
    // fans out for its context (the STATS "context" count).  A channel
    // TAGMSG goes only toward links with a member behind them (W5 Task 13),
    // so the hub, with no member then, was never sent the reaction and
    // never stored it: the page gets it from the leaf.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwc');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    // H1 creates the channel on the hub (its window starts at the creation).
    const h1 = track(await plain(HUB, 'rwh', CH_MSG_CAPS));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(500);
    const parent = await say(l, chan, t('parent'));
    await sleep(1500);
    const tMid = new Date().toISOString();
    // H1 stays past tMid + the 30 s close backdate, so the hub's window
    // still covers [creation, tMid] once it closes.
    await sleep(33_000);
    h1.send(`PART ${chan}`);
    await sleep(1000);
    // No hub member: the reaction is not relayed to the hub.
    l.send(`@+draft/reply=${parent};+draft/react=${t('r')} TAGMSG ${chan}`);
    await sleep(1500);

    const h2 = track(await plain(HUB, 'rwh', CH_MSG_CAPS));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(500);
    const before = await fedCounts(opHub);
    const start = h2.allLines.length;
    const page = await history(h2, `BEFORE ${chan} timestamp=${tMid} 50`);
    expect(page.rows.map((r) => r.text)).toEqual([t('parent')]);
    const after = await fedCounts(opHub);
    expect(after.context, 'the page fanned out for its context').toBe(before.context + 1);
    const react = h2.allLines.slice(start)
      .find((x) => /^@[^ ]*batch=hist/.test(x) && / TAGMSG /.test(x) && x.includes(t('r')));
    expect(react, 'the reaction reaches the hub page as context').toBeTruthy();
    expect(react!).toMatch(/draft\/chathistory-context/);

    // ... and the hub never stored it (W5 Task 13): its own page, with
    // federation off, holds no line of the reaction.
    const priorFed = await featureNow(opHub, 'CHATHISTORY_FEDERATION');
    await setFeature(opHub, 'CHATHISTORY_FEDERATION', 'FALSE');
    expect(await featureNow(opHub, 'CHATHISTORY_FEDERATION'), 'federation off on the hub').toBe('FALSE');
    try {
      const start2 = h2.allLines.length;
      await history(h2, `BEFORE ${chan} timestamp=${tMid} 50`);
      const own = h2.allLines.slice(start2).filter((x) => /^@[^ ]*batch=hist/.test(x));
      expect(own.filter((x) => x.includes(t('r'))), 'the hub stored no reaction').toEqual([]);
    } finally {
      await setFeature(opHub, 'CHATHISTORY_FEDERATION', priorFed);
      expect(await featureNow(opHub, 'CHATHISTORY_FEDERATION'), 'federation restored').toBe(priorFed);
    }
  }, 90_000);

  it('a page whose context range was received is answered locally, with its end tag', async () => {
    // The context check's quiet side: a page with rows whose claim stops
    // short of now is checked again over [claim start, now].  Here the hub's
    // window has been open since H created the channel, so both checks pass
    // and nothing fans out -- for a short BEFORE, a short BETWEEN and a full
    // BETWEEN (each stops short of now, so each runs the second check).
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwk');
    const h = track(await authed(HUB, 'rwk', pool, undefined, CH_MSG_CAPS));
    const tStart = new Date(Date.now() - 2000).toISOString();
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    await liveWindowCheck(h, chan, opHub);
    for (const s of ['one', 'two', 'three']) await say(h, chan, s);
    await sleep(1100);
    const tAfter = new Date().toISOString();
    await sleep(300);

    const before = await fedStarted(opHub);
    const short = await history(h, `BEFORE ${chan} timestamp=${tAfter} 10`);
    expect(short.rows.map((r) => r.text)).toEqual(['one', 'two', 'three']);
    expect(short.end, 'a short page over a received range is complete').toBe(true);
    const between = await history(h, `BETWEEN ${chan} timestamp=${tStart} timestamp=${tAfter} 10`);
    expect(between.rows.map((r) => r.text)).toEqual(['one', 'two', 'three']);
    expect(between.end).toBe(true);
    const full = await history(h, `BETWEEN ${chan} timestamp=${tStart} timestamp=${tAfter} 2`);
    expect(full.rows.map((r) => r.text)).toEqual(['one', 'two']);
    expect(await fedStarted(opHub), 'all three answered locally').toBe(before);
  });

  it('an empty page over a received span does not fan out for context, whatever came after it', async () => {
    // An empty page has no parents, so only its own span decides (user
    // decision 2026-11-08): a membership gap on the hub AFTER that span must
    // not make it fan out.  L keeps the channel alive across the gap.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwe');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const h1 = track(await authed(HUB, 'rwe', pool, undefined, CH_MSG_CAPS));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    await liveWindowCheck(h1, chan, opHub);
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(1100);
    const tRef = new Date().toISOString();
    // H1 stays past tRef + the 30 s close backdate: [creation, tRef] stays
    // inside the hub's (closed) window.
    await sleep(32_000);
    h1.send(`PART ${chan}`);
    await sleep(1000);
    await say(l, chan, t('gap'));   // the hub has no member
    await sleep(800);

    const h2 = track(await plain(HUB, 'rwe', CH_MSG_CAPS));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(500);
    const before = await fedStarted(opHub);
    const page = await history(h2, `BEFORE ${chan} timestamp=${tRef} 10`);
    expect(page.rows).toEqual([]);
    expect(page.end).toBe(true);
    expect(await fedStarted(opHub), 'the empty page is answered locally').toBe(before);
  }, 90_000);

  it('an AROUND page that fans out only for its context keeps its own centred rows', async () => {
    // The hub holds P1..P3 (the leaf had no member then), R and Q1..Q3; its
    // AROUND R 4 page is P2 P3 R Q1, whose own span the hub received.  The
    // hub then has no member for a while, so the page fans out for its
    // context (reactions, REDACTs hang on its rows whatever their time).
    // The leaf's own AROUND page is R Q1 Q2 Q3.  The local rows are the page:
    // merging the leaf's rows and keeping the newest four drifted it to
    // R Q1 Q2 Q3, off its reference.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwo');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const h1 = track(await authed(HUB, 'rwo', pool, undefined, CH_MSG_CAPS));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    await liveWindowCheck(h1, chan, opHub);
    for (const s of ['P1', 'P2', 'P3']) await say(h1, chan, t(s));
    // R in a later second than P3: AROUND counts its earlier half by second.
    await sleep(1100);
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(500);
    const ref = await say(h1, chan, t('R'));
    for (const s of ['Q1', 'Q2', 'Q3']) await say(h1, chan, t(s));
    // H1 stays past Q3 + the 30 s close backdate: the page's own span stays
    // inside the hub's window.
    await sleep(32_000);
    h1.send(`PART ${chan}`);
    await sleep(1000);
    await say(l, chan, t('G'));   // the hub has no member
    await sleep(800);

    const h2 = track(await plain(HUB, 'rwo', CH_MSG_CAPS));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(500);
    const before = await fedCounts(opHub);
    const page = await history(h2, `AROUND ${chan} msgid=${ref} 4`);
    expect(page.rows.map((r) => r.text)).toEqual([t('P2'), t('P3'), t('R'), t('Q1')]);
    const after = await fedCounts(opHub);
    expect(after.context, 'the page fanned out for its context only').toBe(before.context + 1);
    expect(after.started).toBe(before.started + 1);
  }, 90_000);

  it('an AROUND page that fans out for its own span is merged centred on its reference', async () => {
    // The hub had no member while P1, P2 were said, so the page's own span is
    // not received: the rows are merged.  Hub: R Q1 Q2 Q3; leaf: P1 P2 R Q1.
    // The merged page is centred as a local AROUND page is (the newest
    // limit/2 before R, then R and what follows), not the newest four.
    const chan = uniqueChannel('rwm');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(500);
    for (const s of ['P1', 'P2']) await say(l, chan, t(s));
    await sleep(300);
    const h = track(await authed(HUB, 'rwm', pool, undefined, CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    await sleep(800);
    const ref = await say(l, chan, t('R'));
    for (const s of ['Q1', 'Q2', 'Q3']) await say(l, chan, t(s));
    await sleep(1000);

    const page = await history(h, `AROUND ${chan} msgid=${ref} 4`);
    expect(page.rows.map((r) => r.text)).toEqual([t('P1'), t('P2'), t('R'), t('Q1')]);
  });

  it('a hub member that SILENCEs the speaker does not count: the page is filled from the leaf', async () => {
    // The speaker's server skips a member who silences it (FEAT
    // SILENCE_CHANMSGS; positive masks reach every server), so a hub whose
    // only member silences S is not sent S's lines.
    const chan = uniqueChannel('rwq');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const opHub = track(await operOn(HUB));
    const s = track(await authed(LEAF, 'rwq', pool, undefined, CH_MSG_CAPS));
    const sNick = nickOf(s);

    // U (plain: X3 keeps no SILENCE for it) is alone on the hub and silences S.
    const u = track(await plain(HUB, 'rwu', CH_MSG_CAPS));
    u.send(`JOIN ${chan}`);
    await u.waitForJoin(chan);
    await liveWindowCheck(u, chan, opHub);
    u.send(`SILENCE +${sNick}!*@*`);
    await sleep(1500);

    s.send(`JOIN ${chan}`);
    await s.waitForJoin(chan);
    await sleep(500);
    await say(s, chan, t('S1'));
    await say(s, chan, t('S2'));
    await sleep(1000);

    const v = track(await plain(HUB, 'rwv', CH_MSG_CAPS));
    v.send(`JOIN ${chan}`);
    await v.waitForJoin(chan);
    await sleep(500);
    const page = await history(v, `LATEST ${chan} * 50`);
    expect(page.rows.map((r) => r.text)).toEqual([t('S1'), t('S2')]);
    u.send(`SILENCE -${sNick}!*@*`);
  });

  it('a deaf hub member does not count: the page is filled from the leaf', async () => {
    // Channel PRIVMSG/NOTICE skip deaf (+d) members: a hub whose only member
    // is deaf is not sent the channel's lines.
    const chan = uniqueChannel('rwd');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const opHub = track(await operOn(HUB));
    const u = track(await plain(HUB, 'rwd', CH_MSG_CAPS));
    u.send(`JOIN ${chan}`);
    await u.waitForJoin(chan);
    await liveWindowCheck(u, chan, opHub);
    u.send(`MODE ${nickOf(u)} +d`);
    await sleep(1500);

    const s = track(await authed(LEAF, 'rws', pool, undefined, CH_MSG_CAPS));
    s.send(`JOIN ${chan}`);
    await s.waitForJoin(chan);
    await sleep(500);
    await say(s, chan, t('D1'));
    await say(s, chan, t('D2'));
    await sleep(1000);

    const v = track(await plain(HUB, 'rwv', CH_MSG_CAPS));
    v.send(`JOIN ${chan}`);
    await v.waitForJoin(chan);
    await sleep(500);
    const page = await history(v, `LATEST ${chan} * 50`);
    expect(page.rows.map((r) => r.text)).toEqual([t('D1'), t('D2')]);
  });

  (RUN_RESTART ? it : it.skip)('after a relink, a short page over a received span still answers locally', async () => {
    // The hub keeps the leaf's absence [SQUIT, end of its burst] for up to
    // retention.  A channel created after it is untouched by it: the
    // absence is checked over the span the page claims, clamped to the
    // channel's creation -- not over "everything back to the horizon".
    const opHub = track(await operOn(HUB));
    let healed = false;
    try {
      await splitLeaf(opHub);
      await sleep(1000);
      await healLeaf(opHub);
      healed = true;
    } finally {
      if (!healed) await restoreLinks([LEAF_NAME]);
    }
    // The absence stays open until the leaf's burst has ended (Task 12).
    const h = track(await authed(HUB, 'rwr', pool, undefined, CH_MSG_CAPS));
    await waitLeafAbsenceClosed(h);
    await sleep(1100);   // the case's channel is created in a later second

    const before = await fedStarted(opHub);
    const chan = uniqueChannel('rwf');
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    await sleep(300);
    await say(h, chan, 'one');
    await say(h, chan, 'two');
    await sleep(300);
    const page = await history(h, `LATEST ${chan} * 10`);
    expect(page.rows.map((r) => r.text)).toEqual(['one', 'two']);
    expect(page.end).toBe(true);
    expect(await fedStarted(opHub)).toBe(before);
  }, 180_000);

  (RUN_RESTART ? it : it.skip)('while a peer is away, a page whose own span was received keeps its end tag', async () => {
    // Only a gap in the page's OWN span makes it partial and withholds the
    // end tag (user decision 2026-11-08 15:08).  This BEFORE page's own span
    // ends before the split; its context range runs to now and meets the
    // leaf's open absence, so it may lack a reaction or REDACT -- never a
    // row -- and stays complete.  A LATEST page, whose own span reaches into
    // the split, is still partial.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwt');
    const h = track(await authed(HUB, 'rwt', pool, undefined, CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    await liveWindowCheck(h, chan, opHub);
    await say(h, chan, 'one');
    await say(h, chan, 'two');
    await sleep(1100);
    const tRef = new Date().toISOString();
    await sleep(1100);   // the split starts in a later second than tRef

    let linked = true;
    try {
      await splitLeaf(opHub);
      linked = false;
      const page = await history(h, `BEFORE ${chan} timestamp=${tRef} 10`);
      expect(page.rows.map((r) => r.text)).toEqual(['one', 'two']);
      expect(page.partial, 'only context can be missing: not partial').toBe(false);
      expect(page.end, 'its rows are complete: the end tag stays').toBe(true);
      const latest = await history(h, `LATEST ${chan} * 10`);
      expect(latest.rows.map((r) => r.text)).toEqual(['one', 'two']);
      expect(latest.partial, 'a span reaching into the split is partial').toBe(true);
      expect(latest.end).toBe(false);
      await healLeaf(opHub);
      linked = true;
    } finally {
      if (!linked) await restoreLinks([LEAF_NAME]);
    }
    await waitLeafAbsenceClosed(h);
  }, 180_000);

  (RUN_RESTART ? it : it.skip)('a responder that never answers costs a context-only page nothing; an own-span fan-out is partial', async () => {
    // R38: a page that fans out for its context only is as complete as its
    // local walk -- a lost responder costs it a reaction or REDACT, never a
    // row.  The leaf is paused past CHATHISTORY_TIMEOUT (3 s on the bed) and
    // well short of the link's ping timeout, so the hub's CH Q to it goes
    // unanswered: the BEFORE page (own span received, context range crossing
    // the hub's membership gap) keeps its rows and end tag; the LATEST page
    // (own span crossing the gap) is partial.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwz');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const h1 = track(await authed(HUB, 'rwz', pool, undefined, CH_MSG_CAPS));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    await liveWindowCheck(h1, chan, opHub);
    await say(h1, chan, t('one'));
    await say(h1, chan, t('two'));
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(1100);
    const tRef = new Date().toISOString();
    // H1 stays past tRef + the 30 s close backdate.
    await sleep(32_000);
    h1.send(`PART ${chan}`);
    await sleep(1000);
    await say(l, chan, t('gap'));   // the hub has no member
    await sleep(800);
    const h2 = track(await plain(HUB, 'rwz', CH_MSG_CAPS));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(500);

    const before = await fedCounts(opHub);
    let ctx: Awaited<ReturnType<typeof history>>;
    let own: Awaited<ReturnType<typeof history>>;
    let paused = false;
    try {
      execFileSync('docker', ['pause', 'nefarious2']);
      paused = true;
      ctx = await history(h2, `BEFORE ${chan} timestamp=${tRef} 10`);
      own = await history(h2, `LATEST ${chan} * 10`);
    } finally {
      if (paused) execFileSync('docker', ['unpause', 'nefarious2']);
    }
    expect(ctx.rows.map((r) => r.text)).toEqual([t('one'), t('two')]);
    expect(ctx.partial, 'a context-only page is not partial when a responder is lost').toBe(false);
    expect(ctx.end, 'its rows are complete: the end tag stays').toBe(true);
    expect(own.partial, 'an own-span fan-out with a lost responder is partial').toBe(true);
    expect(own.end).toBe(false);
    const after = await fedCounts(opHub);
    expect(after.context, 'the BEFORE page fanned out for its context').toBe(before.context + 1);
    expect(after.started, 'both pages fanned out').toBe(before.started + 2);
  }, 180_000);

  (RUN_RESTART ? it : it.skip)('a peer\'s row that reacts to a row of a page fanned out for its context is spliced in as context', async () => {
    // The hub's AFTER page A1 A2 A3 is its own (the leaf had no member when
    // they were said), and its own span was received; a split after it puts
    // an absence in its context range, so it fans out for context only.
    // During the split L reacted to A2, so the hub never got that TAGMSG.
    // The leaf holds no A row: its own AFTER page is B1 and the reaction, as
    // a ROW (no parent of it is on that page, so it is not declared as
    // context).  The hub keeps its own rows and hangs the reaction on A2.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwj');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const t0 = new Date(Date.now() - 1000).toISOString();
    const h = track(await authed(HUB, 'rwj', pool, undefined, CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    await liveWindowCheck(h, chan, opHub);
    await say(h, chan, t('A1'));
    const a2 = await say(h, chan, t('A2'));
    await say(h, chan, t('A3'));
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(500);
    await say(h, chan, t('B1'));
    await sleep(1100);   // the split starts in a later second than A3

    let linked = true;
    try {
      await splitLeaf(opHub);
      linked = false;
      l.send(`@+draft/reply=${a2};+draft/react=${t('r')} TAGMSG ${chan}`);
      await sleep(1000);
      await healLeaf(opHub);
      linked = true;
    } finally {
      if (!linked) await restoreLinks([LEAF_NAME]);
    }
    await waitLeafAbsenceClosed(h);

    const before = await fedCounts(opHub);
    const start = h.allLines.length;
    const page = await history(h, `AFTER ${chan} timestamp=${t0} 3`);
    expect(page.rows.map((r) => r.text)).toEqual([t('A1'), t('A2'), t('A3')]);
    const after = await fedCounts(opHub);
    expect(after.context, 'the page fanned out for its context only').toBe(before.context + 1);
    const lines = h.allLines.slice(start).filter((x) => /^@[^ ]*batch=hist/.test(x));
    const ri = lines.findIndex((x) => / TAGMSG /.test(x) && x.includes(t('r')));
    expect(ri, 'the leaf\'s reaction is on the hub page').toBeGreaterThan(0);
    expect(lines[ri]).toMatch(/draft\/chathistory-context/);
    expect(lines[ri - 1], 'it follows its parent').toContain(t('A2'));
  }, 180_000);

  (RUN_RESTART ? it : it.skip)('a split the hub did not receive still federates after four more splits of the same peer', async () => {
    // H stays on the hub throughout, so the hub's window is open across every
    // split: only the leaf's absence says the hub did not receive what the
    // leaf's side said during split 1.  The hub keeps a few absences per
    // peer; four more splits must not make it forget split 1's.
    const opHub = track(await operOn(HUB));
    const chan = uniqueChannel('rwa');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const h = track(await authed(HUB, 'rwh', pool, undefined, CH_MSG_CAPS));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const l = track(await authed(LEAF, 'rwl', pool, undefined, CH_MSG_CAPS));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(1500);
    const t1 = new Date(Date.now() - 1000).toISOString();

    let linked = true;
    try {
      await splitLeaf(opHub);
      linked = false;
      await say(l, chan, t('split1-a'));
      await say(l, chan, t('split1-b'));
      await sleep(500);
      await healLeaf(opHub);
      linked = true;
      const t2 = new Date(Date.now() + 1000).toISOString();
      for (let i = 0; i < 4; i++) {
        await waitLeafAbsenceClosed(h);
        await splitLeaf(opHub);
        linked = false;
        await sleep(1000);
        await healLeaf(opHub);
        linked = true;
      }
      await waitLeafAbsenceClosed(h);

      const page = await history(h, `BETWEEN ${chan} timestamp=${t1} timestamp=${t2} 50`);
      expect(page.rows.map((r) => r.text)).toEqual([t('split1-a'), t('split1-b')]);
    } finally {
      if (!linked) await restoreLinks([LEAF_NAME]);
    }
  }, 900_000);
});
