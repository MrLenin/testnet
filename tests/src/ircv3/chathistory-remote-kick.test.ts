/**
 * W5 Task 3: every server that delivers a KICK stores it, under the origin's
 * msgid and time.
 *
 * Before: ms_kick (ircd/m_kick.c) never stored the KICK it delivered -- only
 * the kicker's own server did (m_kick's local path) -- so a channel's other
 * servers had no row for it, and their members' live msgid resolved nowhere.
 * Three KICKs come from a server rather than a client:
 *  - the burst's Net Rider (ircd/m_burst.c): sent untagged, so every receiver
 *    minted its own msgid; no row anywhere; the victim's presence closed at
 *    the clock;
 *  - the D.2 swap's Net Rider (bounce_swap_kick, bouncer_session.c): tagged,
 *    but no row (its +Z case lives in bouncer-split-merge-legacy-swap.test.ts);
 *  - the SSL-only kick (channel.c): stored at its origin but sent untagged.
 *
 * And the Net Rider pass itself (W5 Task 3, its first commit): it walked the
 * channel's members and kicked every local user the winning modes shut out,
 * a session's devices included -- one KICK per connection, the device's under
 * a numeric legacy peers never learn (bouncer-architecture #10) -- and a
 * kick that took other members with it (the primary's devices) left the walk
 * on a freed membership. A kick of a session primary whose only other
 * members are its devices also swept the primary itself out from under its
 * own removal (the kick marks it a zombie first), freeing the channel twice;
 * the self-kick case below is that path without a split.
 *
 * Prod graph on the bed: hub `nefarious` (F1), leaf `nefarious2` (F2), stock
 * slot `nefarious-upstream` (L) with X3 behind it. Every stored channel keeps
 * an authenticated member (prod runs CHATHISTORY_REQUIRE_AUTH).
 *
 * chathistory-bed.ts's history() reports PRIVMSG/NOTICE rows only; the KICK
 * rows here are read with rowsOf(), which reports every row of the batch.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  uniqueChannel,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createX3Client,
  setupTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  slotUp,
  SLOT,
  SLOT_NAME,
  waitParsedServerLines,
  restoreLinks,
  ownNick,
  type CheckBouncerState,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import {
  HUB,
  LEAF,
  LEAF_NAME,
  acrossLeafSplit,
  ircOper,
  authed,
  plain,
  say,
  sleep,
  tagOf,
} from '../helpers/chathistory-bed.js';

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One row of a CHATHISTORY batch: its command, msgid, and what follows the target. */
interface EvRow {
  cmd: string;
  msgid: string;
  text: string;
}

/**
 * `CHATHISTORY <args>` on `c`: every row of the reply batch, whatever its
 * command (`c` needs draft/event-playback for event rows to be sent).
 */
async function rowsOf(c: RawSocketClient, args: string): Promise<EvRow[]> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY ${args}`);
  await c.waitForLine(/:\S+ BATCH -hist\d+\s*$|FAIL CHATHISTORY/, 12000);
  return c.allLines
    .slice(start)
    .filter((l) => /^@[^ ]*batch=hist/.test(l))
    .map((l) => {
      const m = /^@\S+ :\S+ (\S+) \S+ ?(.*)$/.exec(l);
      return { cmd: m?.[1] ?? '', msgid: tagOf(l, 'msgid') ?? '', text: m?.[2] ?? '' };
    });
}

/** The live KICK lines of `nick` from `chan` that `c` received after line `mark`. */
function kicksSeen(c: RawSocketClient, mark: number, chan: string, nick: string): string[] {
  const re = new RegExp(` KICK ${reEscape(chan)} ${reEscape(nick)} `, 'i');
  return c.allLines.slice(mark).filter((l) => re.test(l) && !/batch=/.test(l));
}

type Container = 'nefarious' | 'nefarious2';

/** A mark in `container`'s valgrind log, or null when it does not run under valgrind. */
function valgrindMark(container: Container): { container: Container; log: string; at: number } | null {
  try {
    const cmd = execFileSync('docker', ['exec', container, 'cat', '/proc/1/cmdline'], { encoding: 'utf8' });
    const arg = cmd.split('\0').find((a) => a.startsWith('--log-file='));
    if (!arg) {
      console.warn(`${container} does not run under valgrind: its memory-error assertion is skipped`);
      return null;
    }
    const log = arg.slice('--log-file='.length);
    const size = execFileSync('docker', ['exec', container, 'stat', '-c', '%s', log], { encoding: 'utf8' });
    return { container, log, at: parseInt(size.trim(), 10) };
  } catch {
    return null;
  }
}

/** The memory errors valgrind wrote since `mark` (invalid reads/writes/frees, jumps, a fatal signal). */
function valgrindErrors(mark: { container: Container; log: string; at: number } | null): string[] {
  if (!mark) return [];
  const r = spawnSync(
    'docker',
    [
      'exec', mark.container, 'sh', '-c',
      'tail -c +"$2" "$1" | grep -E -A6 "Invalid (read|write|free)|Jump to the invalid|Process terminating" || true',
      'sh', mark.log, String(mark.at + 1),
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return (r.stdout ?? '').split('\n').filter((l) => l.trim() !== '');
}

/** runCheck() on a clean wait buffer. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** Wait until `who`'s BOUNCER INFO counts `live` connections of its session. */
async function waitLive(who: RawSocketClient, live: number): Promise<void> {
  let n = 0;
  for (let i = 0; i < 20 && n !== live; i++) {
    n = (await bouncerInfo(who))?.live ?? 0;
    if (n !== live) await sleep(500);
  }
  expect(n, `the session counts ${live} live connections`).toBe(live);
}

describe('chathistory: a KICK is stored by every server that delivers it', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  });

  it('a KICK by a hub op is stored on the leaf under the live msgid', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('w5k');
    const H = await authed(HUB, 'kh', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const V = await plain(LEAF, 'kv');
    clients.push(V);
    const vNick = ownNick(V);
    V.send(`JOIN ${chan}`);
    const O = await authed(LEAF, 'ko', pool);
    clients.push(O);
    O.send(`JOIN ${chan}`);
    await O.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await H.waitForLine(new RegExp(`:${reEscape(ownNick(O))}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);

    H.send(`KICK ${chan} ${vNick} :w5-kick`);
    const live = await O.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(vNick)} `, 'i'), 5000);
    expect(tagOf(live, 'msgid'), 'the live KICK carries a msgid').toBeTruthy();
    const after = await say(O, chan, 'after-kick');
    const rows = await rowsOf(O, `BEFORE ${chan} msgid=${after} 1`); // a full page: no federation
    expect(rows.map((r) => [r.cmd, r.msgid])).toEqual([['KICK', tagOf(live, 'msgid')]]);
  }, 60_000);

  it('a KICK by X3 behind the stock slot is stored on the leaf', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const chan = uniqueChannel('w5x');
    const owner = await createX3Client();
    clients.push(owner);
    const acct = await setupTestAccount(owner);
    if (acct.fromPool) pool.push(acct.account);
    owner.send(`JOIN ${chan}`);
    await owner.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const reg = await owner.registerChannel(chan);
    expect(reg.success, `ChanServ registered ${chan}: ${JSON.stringify(reg.lines)}`).toBe(true);
    const V = await plain(LEAF, 'xv');
    clients.push(V);
    const vNick = ownNick(V);
    V.send(`JOIN ${chan}`);
    const O = await authed(LEAF, 'xo', pool);
    clients.push(O);
    O.send(`JOIN ${chan}`);
    await O.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1500);

    await owner.ban(chan, `${vNick}!*@*`, 'w5-x3');
    const live = await O.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(vNick)} `, 'i'), 15000);
    expect(tagOf(live, 'msgid'), 'the live KICK carries a msgid').toBeTruthy();
    const after = await say(O, chan, 'after-x3-kick');
    const kick = (await rowsOf(O, `BEFORE ${chan} msgid=${after} 3`)).find((r) => r.cmd === 'KICK');
    expect(kick?.msgid).toBe(tagOf(live, 'msgid'));
  }, 90_000);

  /**
   * H (hub, op) holds the channel; during a leaf split R (leaf) JOINs it --
   * the leaf makes it afresh at a newer TS -- and H sets +k. At the relink
   * the hub's older +k BURST makes the leaf kick R as a Net Rider. The KICK
   * is minted once on the leaf: the hub's row (ms_kick) and the leaf's own
   * (stored after the leaf takes the surviving TS, so it is not pruned with
   * the losing incarnation) carry the msgid H saw live.
   *
   * Both rows are read while the leaf is split away again, so each server's
   * own store answers (linked, the hub's answer federates to the leaf right
   * after a relink, and the leaf's own burst MODE, minted after the KICK,
   * is then the newest row). K, a leaf member, keeps the leaf's channel --
   * and with it the surviving incarnation -- through that split (an emptied
   * channel is destroyed and re-made by the next JOIN at a new TS, which
   * hides every row of the old one); H keeps the hub's.
   */
  it('a Net Rider KICK is stored on both sides under one msgid', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('w5nr');
    const opHub = await ircOper();
    clients.push(opHub);
    const H = await authed(HUB, 'nrh', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);

    let rNick = '';
    await acrossLeafSplit(opHub, async () => {
      const R = await authed(LEAF, 'nrr', pool);
      clients.push(R);
      rNick = ownNick(R);
      R.send(`JOIN ${chan}`);
      await R.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      H.send(`MODE ${chan} +k w5key`);
      await H.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+k`, 'i'), 8000);
    });
    const live = await H.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(rNick)} :Net Rider`, 'i'), 20000);
    const m = tagOf(live, 'msgid');
    expect(m, 'the live Net Rider KICK carries a msgid').toBeTruthy();

    const K = await authed(LEAF, 'nrk', pool);
    clients.push(K);
    K.send(`JOIN ${chan} w5key`);
    await K.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
    await acrossLeafSplit(opHub, async () => {
      expect.soft((await rowsOf(H, `LATEST ${chan} * 10`)).filter((r) => r.cmd === 'KICK').map((r) => r.msgid),
        "the hub's own row (ms_kick): the live msgid").toEqual([m]);
      const L2 = await authed(LEAF, 'nrl', pool);
      clients.push(L2);
      L2.send(`JOIN ${chan} w5key`);
      await L2.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      await sleep(800);
      const rows = await rowsOf(L2, `LATEST ${chan} * 10`);
      expect(rows.filter((r) => r.cmd === 'KICK').map((r) => r.msgid),
        "the leaf's own row: the origin's msgid, under the surviving incarnation").toEqual([m]);
    });
  }, 240_000);

  /**
   * The same Net Rider, but the winning side also made the channel +P (no
   * storage) during the split. The leaf's own channel was not +P; the
   * BURST's +P reaches it only when the BURST's modes are applied, so the
   * leaf's row must wait for them (W5 Task 3 review F1). Neither server
   * holds a row: the hub's ms_kick sees its own +P, and the leaf stores
   * after the merge. Each side is asked: an empty page federates to the
   * other, so either one's row would show in both answers.
   */
  it('a Net Rider KICK into a channel the winning side made +P is stored on neither server', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('w5np');
    const opHub = await ircOper();
    clients.push(opHub);
    const H = await authed(HUB, 'nph', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);

    let rNick = '';
    await acrossLeafSplit(opHub, async () => {
      const R = await authed(LEAF, 'npr', pool);
      clients.push(R);
      rNick = ownNick(R);
      R.send(`JOIN ${chan}`);
      await R.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      H.send(`MODE ${chan} +kP w5key`);
      await H.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+(?:kP|Pk)`, 'i'), 8000);
    });
    await H.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(rNick)} :Net Rider`, 'i'), 20000);
    const K = await authed(LEAF, 'npk', pool);
    clients.push(K);
    K.send(`JOIN ${chan} w5key`);
    await K.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
    expect.soft((await rowsOf(K, `LATEST ${chan} * 10`)).filter((r) => r.cmd === 'KICK'),
      "the leaf's answer holds no KICK row").toEqual([]);
    expect.soft((await rowsOf(H, `LATEST ${chan} * 10`)).filter((r) => r.cmd === 'KICK'),
      "the hub's answer holds no KICK row").toEqual([]);
  }, 240_000);

  /**
   * History matches what the channel saw live (W5 Task 3 review F2). In a
   * +D channel a member who has not spoken was never shown; a KICK of it
   * goes to the kicker and the victim only, so no server stores a row:
   * the kicker's (m_kick) nor, when the victim is on another server, the
   * victim's (ms_kick). +D cuts join noise in busy channels and raids;
   * replaying the KICK would bring the noise back.
   */
  for (const where of ['hub', 'leaf'] as const)
  it(`a KICK of a member the +D channel never showed (on the ${where}) is stored nowhere`, async (ctx) => {
    if (where === 'leaf' && !(await isSecondaryServerAvailable())) ctx.skip();
    const server = where === 'hub' ? HUB : LEAF;
    const chan = uniqueChannel('w5dj');
    const H = await authed(HUB, 'djh', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    H.send(`MODE ${chan} +D`);
    await H.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+D`, 'i'), 8000);
    const O = await authed(server, 'djo', pool);
    clients.push(O);
    O.send(`JOIN ${chan}`);
    await O.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await say(O, chan, 'dj-observer-shown');
    const V = await plain(server, 'djv');
    clients.push(V);
    const vNick = ownNick(V);
    V.send(`JOIN ${chan}`);
    await V.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1500);

    const oMark = O.allLines.length;
    H.send(`KICK ${chan} ${vNick} :w5-hidden`);
    await V.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(vNick)} `, 'i'), 8000);
    await sleep(1000);
    expect(kicksSeen(O, oMark, chan, vNick), 'the channel saw no KICK live').toEqual([]);
    await say(O, chan, 'dj-after');
    expect((await rowsOf(O, `LATEST ${chan} * 10`)).filter((r) => r.cmd === 'KICK'),
      'no server stored the KICK').toEqual([]);
  }, 60_000);
});

describe('a Net Rider pass, and a kick that takes devices with it', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  });

  /**
   * R, a session primary on the leaf, and D, its device on the leaf, are in
   * the channel the leaf re-made during the split; the hub's older +k BURST
   * netrides them. The pass kicks the session once -- R, whose removal takes
   * D out with it -- never D on its own: one KICK line on each connection,
   * one S2S KICK (naming R's numeric, never the device's, which a legacy
   * peer does not know), one KICK reaching the slot, one row under one msgid.
   * D's membership comes ahead of R's in the channel (a device is filed after
   * its primary's JOIN, at the head), so before the fix D was kicked first.
   */
  it('a Net Rider pass kicks a session once, never its devices', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const chan = uniqueChannel('w5nd');
    const { host: leafHost, port: leafPort } = leafAddress();
    const opHub = await ircOper();
    clients.push(opHub);
    const leafOp = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const H = await authed(HUB, 'ndh', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const X = uniqueNick('nd');
    let R!: RawSocketClient;
    let D!: RawSocketClient;
    let rNum = '';
    let dNum = '';
    let rMark = 0;
    let dMark = 0;
    let sinceIso = '';
    const leafVg = valgrindMark('nefarious2');
    await acrossLeafSplit(opHub, async () => {
      const r = await createSaslBouncerClient(acc.account, acc.password, { host: leafHost, port: leafPort, nick: X });
      R = r.client;
      bouncers.push(R);
      expect(r.nick, 'R registered as X').toBe(X);
      expect(await bouncerEnableHold(R), 'R turns hold on').toBe(true);
      const d = await createSaslBouncerClient(acc.account, acc.password,
        { host: leafHost, port: leafPort, nick: uniqueNick('ndd') });
      D = d.client;
      bouncers.push(D);
      await waitLive(R, 2);
      await sleep(1000);
      R.send(`JOIN ${chan}`);
      await R.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      await D.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      const st = await check(leafOp, X);
      rNum = st.primary?.numeric ?? '';
      dNum = st.aliases.find((a) => a.server.toLowerCase() === LEAF_NAME)?.numeric ?? st.aliases[0]?.numeric ?? '';
      expect(rNum, "R is the leaf's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      expect(dNum, 'D is a device of the session on the leaf').toMatch(/^[A-Za-z0-9[\]]{5}$/);
      H.send(`MODE ${chan} +k w5key`);
      await H.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+k`, 'i'), 8000);
      rMark = R.allLines.length;
      dMark = D.allLines.length;
      sinceIso = new Date().toISOString();
    });
    const live = await H.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(X)} :Net Rider`, 'i'), 20000);
    await sleep(2000);

    expect.soft(kicksSeen(R, rMark, chan, X), 'R heard one KICK').toHaveLength(1);
    expect.soft(kicksSeen(D, dMark, chan, X), 'D heard one KICK').toHaveLength(1);
    const anyKick = new RegExp(`^(?:@\\S+ )?\\S+ K ${reEscape(chan)} (\\S+)`, 'i');
    const hubLines = (await waitParsedServerLines('nefarious', sinceIso,
      (ls) => ls.some((l) => anyKick.test(l)), 8000)).filter((l) => anyKick.test(l));
    expect.soft(hubLines.filter((l) => l.includes(dNum)), "no S2S KICK names the device's numeric").toEqual([]);
    expect.soft(hubLines.map((l) => anyKick.exec(l)![1]), 'the hub parsed one KICK, of R').toEqual([rNum]);
    const slotLines = (await waitParsedServerLines(SLOT.container, sinceIso,
      (ls) => ls.some((l) => anyKick.test(l)), 8000)).filter((l) => anyKick.test(l));
    expect.soft(slotLines, 'one KICK of the channel reached the slot').toHaveLength(1);
    expect.soft((await rowsOf(H, `LATEST ${chan} * 10`)).filter((r) => r.cmd === 'KICK').map((r) => r.msgid),
      'the hub stored one KICK row, under the live msgid').toEqual([tagOf(live, 'msgid')]);
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
  }, 240_000);

  /**
   * The same removal without a split: P, a session primary on the hub, is
   * alone in its channel with D, its device on the hub, and KICKs itself.
   * The kick marks P a zombie before removing it; removing P first removes
   * D, and D's removal found only zombies left and swept P too -- freeing
   * P's membership (which P's own removal then unlinked again) and the
   * channel (destroyed twice).
   */
  it('a session primary that kicks itself out of a channel it shares only with its device leaves cleanly', async () => {
    const chan = uniqueChannel('w5sk');
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const X = uniqueNick('sk');
    const r = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    const P = r.client;
    bouncers.push(P);
    expect(r.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(P), 'P turns hold on').toBe(true);
    const d = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('skd') });
    const D = d.client;
    bouncers.push(D);
    await waitLive(P, 2);
    await sleep(1000);
    P.send(`JOIN ${chan}`);
    await P.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await D.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(500);

    const hubVg = valgrindMark('nefarious');
    const pMark = P.allLines.length;
    const dMark = D.allLines.length;
    P.send(`KICK ${chan} ${X} :w5-self`);
    await P.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(X)} `, 'i'), 8000);
    await sleep(1500);
    expect.soft(kicksSeen(P, pMark, chan, X), 'P heard its KICK once').toHaveLength(1);
    expect.soft(kicksSeen(D, dMark, chan, X), 'D heard it once').toHaveLength(1);
    expect.soft(valgrindErrors(hubVg), "the hub's valgrind log has no new memory error").toEqual([]);
    // The channel is gone with its last member: a JOIN makes it afresh, and
    // NAMES lists P once.
    P.clearRawBuffer();
    P.send(`JOIN ${chan}`);
    await P.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const names = await P.waitForLine(new RegExp(` 353 \\S+ \\S ${reEscape(chan)} :`, 'i'), 8000);
    expect(names.split(' :').pop()!.split(' ').filter((n) => n.replace(/^[@%+]+/, '') === X),
      'NAMES lists P once').toHaveLength(1);
  }, 60_000);
});
