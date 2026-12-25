/**
 * Hotfix (ahead of W5): a KICK of a bouncer session primary that shares a
 * channel only with its own devices, and the burst's Net Rider pass.
 *
 * remove_user_from_channel() takes a member's devices out before the member
 * itself (bounce_sync_alias_part()). A kick marks the member a zombie first
 * (make_zombie()), so a device's removal that found only zombies left swept
 * the kicked primary too: its membership was unlinked twice and the channel
 * destroyed twice -- an abort at channel.c:463 ("0 == chptr->members") with
 * asserts on, heap corruption without. A self-KICK alone with one's devices
 * was enough, whether the device is on the same server or on another one
 * (a remote device is a member wherever its primary is, invariant #17), and
 * the server receiving that KICK took the same path.
 *
 * The Net Rider pass (m_burst.c) kicked every local user the winning BURST
 * shut out, a session's devices included: one KICK per connection, the
 * device's naming a numeric a legacy peer never learns (#10). It now kicks
 * the session once, as its primary, and re-walks the channel after each
 * kick (a kick can remove other members or destroy the channel).
 *
 * No chathistory rows are asserted: this file runs on the hotfix branch,
 * which has no W5 history change.
 *
 * Prod graph on the bed: hub `nefarious` (F1), leaf `nefarious2` (F2), stock
 * slot `nefarious-upstream` (L). Both fork servers run under valgrind.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  uniqueChannel,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  slotUp,
  SLOT,
  SLOT_NAME,
  LEAF_NAME,
  waitParsedServerLines,
  restoreLinks,
  ircOper,
  ownNick,
  connectClient,
  PRIMARY_SERVER,
  type CheckBouncerState,
} from '../helpers/index.js';
import { acrossLeafSplit } from '../helpers/bed-control.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Container = 'nefarious' | 'nefarious2';
interface VgMark { container: Container; log: string; at: number }

/**
 * A mark in `container`'s valgrind log. Warns, and returns null, when the
 * server does not run under valgrind or the log cannot be read -- the
 * caller's memory-error assertion is then vacuous, and says so.
 */
function valgrindMark(container: Container): VgMark | null {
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
  } catch (err) {
    console.warn(`${container}: could not read its valgrind log (${(err as Error).message.split('\n')[0]}): `
      + 'its memory-error assertion is skipped');
    return null;
  }
}

/** The memory errors valgrind wrote since `mark` (invalid reads/writes/frees, jumps, a fatal signal). */
function valgrindErrors(mark: VgMark | null): string[] {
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
  if (r.status !== 0) {
    // A stopped container (the server aborted) cannot be read: that is a failure, never "no errors".
    return [`could not read ${mark.container}'s valgrind log: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`];
  }
  return (r.stdout ?? '').split('\n').filter((l) => l.trim() !== '');
}

/** The live KICK lines of `nick` from `chan` that `c` received after line `mark`. */
function kicksSeen(c: RawSocketClient, mark: number, chan: string, nick: string): string[] {
  const re = new RegExp(` KICK ${reEscape(chan)} ${reEscape(nick)} `, 'i');
  return c.allLines.slice(mark).filter((l) => re.test(l));
}

/** Whether `c` answers a PING within 8 s. */
async function answers(c: RawSocketClient): Promise<boolean> {
  const token = `hf${Date.now()}`;
  c.send(`PING :${token}`);
  try {
    await c.waitForLine(new RegExp(` PONG .*${token}`), 8000);
    return true;
  } catch {
    return false;
  }
}

/** Whether `op`'s server has `chan` (oper CHECK: 286 for a channel, 292 for none). */
async function channelExists(op: RawSocketClient, chan: string): Promise<boolean> {
  op.clearRawBuffer();
  op.send(`CHECK ${chan}`);
  const line = await op.waitForLine(new RegExp(
    ` 286 \\S+ :Information for channel ${reEscape(chan)}\\s*$| 292 \\S+ :?CHECK ${reEscape(chan)} `, 'i'), 15_000);
  op.clearRawBuffer();
  return / 286 /.test(line);
}

/** The member rows (RPL_CHANUSER 287) of an oper's CHECK `chan`. */
async function checkRows(op: RawSocketClient, chan: string): Promise<string[]> {
  const head = new RegExp(` 286 \\S+ :Information for channel ${reEscape(chan)}\\s*$`, 'i');
  op.clearRawBuffer();
  const m0 = op.allLines.length;
  op.send(`CHECK ${chan}`);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lines = op.allLines.slice(m0);
    const start = lines.findIndex((l) => head.test(l));
    const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && / 291 /.test(l));
    if (end > 0) {
      op.clearRawBuffer();
      return lines.slice(start, end + 1).filter((l) => / 287 /.test(l));
    }
    await sleep(200);
  }
  throw new Error(`CHECK ${chan} unanswered in 15 s`);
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

describe('a KICK of a session primary alone with its devices, and the Net Rider pass', () => {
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
   * P (hold on) and its device D are both on the hub, alone in a channel;
   * P KICKs itself. The hub survives, the channel is gone, both heard the
   * KICK once, and valgrind logged nothing on the hub.
   */
  it('a self-KICK alone with a device on the same server leaves the channel cleanly', async () => {
    const chan = uniqueChannel('hfsk');
    const op = await ircOper();
    clients.push(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const X = uniqueNick('hfs');
    const r = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    const P = r.client;
    bouncers.push(P);
    expect(r.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(P), 'P turns hold on').toBe(true);
    const d = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('hfd') });
    const D = d.client;
    bouncers.push(D);
    await waitLive(P, 2);
    await sleep(1000);
    P.send(`JOIN ${chan}`);
    await P.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await D.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const rows = await checkRows(op, chan);
    expect(rows.filter((l) => new RegExp(`~${reEscape(X)} `, 'i').test(l)),
      'the hub files the device in the channel').toHaveLength(1);
    expect(rows, 'P and its device are the only members').toHaveLength(2);

    const hubVg = valgrindMark('nefarious');
    const pMark = P.allLines.length;
    const dMark = D.allLines.length;
    P.send(`KICK ${chan} ${X} :hotfix-self`);
    await sleep(2500);
    expect.soft(kicksSeen(P, pMark, chan, X), 'P heard its KICK once').toHaveLength(1);
    expect.soft(kicksSeen(D, dMark, chan, X), 'D heard it once').toHaveLength(1);
    expect.soft(await answers(P), 'the hub still answers P').toBe(true);
    expect.soft(valgrindErrors(hubVg), "the hub's valgrind log has no new memory error").toEqual([]);
    const op2 = await ircOper();
    clients.push(op2);
    expect(await channelExists(op2, chan), 'the channel is gone with its last member').toBe(false);
  }, 90_000);

  /**
   * The same self-KICK with the device on the OTHER server: P on the hub,
   * D on the leaf. The hub holds D's mirrored membership (#17) and the leaf
   * holds D's own, so the hub's KICK and the leaf's handling of it (ms_kick
   * removes P, then D) both take the path. Both servers survive, the
   * channel is gone on both, valgrind is clean on both.
   */
  it('a self-KICK alone with a device on the other server leaves the channel cleanly on both', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('hfsr');
    const { host: leafHost, port: leafPort } = leafAddress();
    const op = await ircOper();
    clients.push(op);
    const leafOp = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const X = uniqueNick('hfr');
    const r = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    const P = r.client;
    bouncers.push(P);
    expect(r.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(P), 'P turns hold on').toBe(true);
    const d = await createSaslBouncerClient(acc.account, acc.password,
      { host: leafHost, port: leafPort, nick: uniqueNick('hfe') });
    const D = d.client;
    bouncers.push(D);
    await waitLive(P, 2);
    await sleep(1500);
    P.send(`JOIN ${chan}`);
    await P.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await D.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
    const hubRows = await checkRows(op, chan);
    expect(hubRows.filter((l) => new RegExp(`~${reEscape(X)} `, 'i').test(l)),
      "the hub files the leaf's device in the channel (#17)").toHaveLength(1);
    expect(hubRows, 'P and its device are the only members on the hub').toHaveLength(2);
    const leafRows = await checkRows(leafOp, chan);
    expect(leafRows.filter((l) => new RegExp(`~${reEscape(X)} `, 'i').test(l)),
      'the leaf files its device in the channel').toHaveLength(1);
    expect(leafRows, 'P and its device are the only members on the leaf').toHaveLength(2);

    const hubVg = valgrindMark('nefarious');
    const leafVg = valgrindMark('nefarious2');
    const pMark = P.allLines.length;
    const dMark = D.allLines.length;
    P.send(`KICK ${chan} ${X} :hotfix-self-remote`);
    await sleep(3000);
    expect.soft(kicksSeen(P, pMark, chan, X), 'P heard its KICK once').toHaveLength(1);
    expect.soft(kicksSeen(D, dMark, chan, X), 'D heard it once').toHaveLength(1);
    expect.soft(await answers(P), 'the hub still answers P').toBe(true);
    expect.soft(await answers(D), 'the leaf still answers D').toBe(true);
    expect.soft(valgrindErrors(hubVg), "the hub's valgrind log has no new memory error").toEqual([]);
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
    const op2 = await ircOper();
    clients.push(op2);
    expect.soft(await channelExists(op2, chan), 'the channel is gone on the hub').toBe(false);
    const leafOp2 = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOp2);
    expect.soft(await channelExists(leafOp2, chan), 'the channel is gone on the leaf').toBe(false);
  }, 120_000);

  /**
   * R, a session primary on the leaf, and D, its device on the leaf, are in
   * the channel the leaf re-made during a split; the hub's older +k BURST
   * netrides them. The pass kicks the session once -- R, whose removal takes
   * D out with it -- never D on its own: one KICK line on each connection,
   * one S2S KICK (naming R's numeric, never the device's, which a legacy
   * peer does not know), one KICK reaching the slot. D's membership comes
   * ahead of R's (a device is filed after its primary's JOIN, at the head),
   * so the old pass kicked D first.
   */
  it('a Net Rider pass kicks a session once, never its device', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const chan = uniqueChannel('hfnd');
    const { host: leafHost, port: leafPort } = leafAddress();
    const opHub = await ircOper();
    clients.push(opHub);
    const leafOp = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const H = await connectClient(PRIMARY_SERVER, 'hfh', ['message-tags']);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const X = uniqueNick('hfn');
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
        { host: leafHost, port: leafPort, nick: uniqueNick('hfnd') });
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
      H.send(`MODE ${chan} +k hfkey`);
      await H.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+k`, 'i'), 8000);
      rMark = R.allLines.length;
      dMark = D.allLines.length;
      sinceIso = new Date().toISOString();
    });
    await H.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(X)} :Net Rider`, 'i'), 20000);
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
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
  }, 240_000);

  /**
   * The pass's re-walk after a kick: two plain leaf users and a leaf oper
   * are in the channel the leaf re-made during a split; the hub's older +i
   * BURST shuts out the two (+i passes opers). Each is kicked once (the
   * walk starts over from the head after the first kick and skips the
   * survivor), the oper stays, and valgrind logged nothing on the leaf.
   */
  it('a Net Rider pass that kicks two members and keeps one walks the channel again after each kick', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('hfnw');
    const { host: leafHost, port: leafPort } = leafAddress();
    const opHub = await ircOper();
    clients.push(opHub);
    const H = await connectClient(PRIMARY_SERVER, 'hfw', ['message-tags']);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);

    let survivor!: RawSocketClient;
    let n1 = '';
    let n2 = '';
    const leafVg = valgrindMark('nefarious2');
    await acrossLeafSplit(opHub, async () => {
      survivor = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
      clients.push(survivor);
      survivor.send(`JOIN ${chan}`);
      await survivor.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      for (const p of ['hfw1', 'hfw2']) {
        const u = await connectClient({ host: leafHost, port: leafPort, name: 'leaf' }, p, []);
        clients.push(u);
        u.send(`JOIN ${chan}`);
        await u.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
        if (!n1) n1 = ownNick(u); else n2 = ownNick(u);
      }
      H.send(`MODE ${chan} +i`);
      await H.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+i`, 'i'), 8000);
    });
    await H.waitForLine(new RegExp(` KICK ${reEscape(chan)} ${reEscape(n2)} :Net Rider`, 'i'), 20000)
      .catch(() => '');
    await sleep(2000);
    const kicks = H.allLines.filter((l) => new RegExp(` KICK ${reEscape(chan)} \\S+ :Net Rider`, 'i').test(l));
    expect.soft(kicks.map((l) => l.split(' ').slice(-3)[0]).sort(), 'the two shut-out users, each once')
      .toEqual([n1, n2].sort());
    const sNick = ownNick(survivor);
    expect.soft(kicks.some((l) => l.includes(` ${sNick} `)), 'the oper was not kicked').toBe(false);
    const leafRows = await checkRows(survivor, chan);
    expect.soft(leafRows.some((l) => new RegExp(`[ @%+]${reEscape(sNick)} \\(`, 'i').test(l)),
      'the oper is still in the channel on the leaf').toBe(true);
    expect.soft(leafRows.some((l) => new RegExp(`[ @%+](${reEscape(n1)}|${reEscape(n2)}) \\(`, 'i').test(l)),
      'neither shut-out user is').toBe(false);
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
  }, 240_000);
});
