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
 *   - the local floor and the per-owner clip (Q1): reaching the cap needs
 *     a drain; pinned by chathistory_recv_cmocka's test_rcv_clip*,
 *     history_trim_cmocka's test_owner_slice_reports_touched_targets and
 *     review of history_recv_covers;
 *   - a remote alias membership never opens a window: it needs a session
 *     whose alias is on a peer with no local member here; pinned by review
 *     of channel_has_local_member (MyConnect only);
 *   - the TS-loss reset: pinned by review (Task 3's Net Rider case runs
 *     the path).
 */
import { describe, it, expect, afterEach } from 'vitest';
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
import { LEAF_NAME } from '../helpers/s2s-wire.js';

/** Cases that SQUIT the leaf run only under RUN_RESTART_TESTS=1, alone. */
const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

/** How long one STATS reply may take (the bed hub runs under valgrind). */
const STATS_REPLY_MS = 45_000;

/**
 * `STATS chathistory <hub>`'s federation counter (trim-stats.ts style):
 *   H :  Federation: started N (unreceived N, short N, absence N, context N), slot misses N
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
    // TAGMSG reaches every IRCv3-aware server whatever its members, so the
    // hub may hold the reaction already; what this case pins is the
    // decision, and that the reaction is on the page either way.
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
  }, 90_000);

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
