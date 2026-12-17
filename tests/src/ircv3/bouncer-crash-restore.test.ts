import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  disconnectAbruptly,
  isSecondaryServerAvailable,
  runCheck,
  ircOper,
  restoreLinks,
  linkPresent,
  waitLink,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  IRC_OPER,
  type CheckBouncerState,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * An ACTIVE bouncer session survives an unclean restart of its server, and
 * comes back held (user decision 2026-11-06: "Yes, restore as held").
 *
 * Every record written while a session is live used to carry
 * disconnect_time 0; the restore read 0 as expired and its eviction pass
 * deleted the record. Revive and attach deleted the record outright, and a
 * promote to a device of ours never wrote one. So only a session that was
 * HOLDING when the server died came back: a crash, SIGKILL or the OOM
 * killer lost every live one. (A clean SIGTERM, DIE or RESTART writes every
 * session in bounce_db_shutdown, which is why `docker restart` -- SIGTERM
 * first -- hides this; these cases SIGKILL the hub.)
 *
 * Now a live session's record carries the restart marker (-1) when its
 * disconnect would hold it here -- hold on, primary on this server, no
 * device on another server -- and the restore brings it back held from the
 * crash (the previous run's last heartbeat, every 30 s), rewriting the
 * record with that real time before it builds any ghost
 * (bounce_record_stamp / bounce_record_restore, CMocka in
 * bouncer_record_cmocka.c). Revive, attach, every promote to a device of
 * ours and the BX P install mark the session dirty; the persist tick
 * (BOUNCER_PERSIST_INTERVAL, 5 s on the bed) writes it. A revoked oper
 * grant is written at once. A start that dies within
 * BOUNCER_RESTORE_CRASH_WINDOW (600 s) of restoring sessions that were
 * live at the crash does not get those back at the next start (the
 * crash-loop breaker); sessions held before the crash are never skipped.
 *
 *  1. A session revived from hold, then a new JOIN, SIGKILL: the same
 *     session id and both channels come back (RED before: the revive
 *     deleted the record, the JOIN's flush wrote it with 0, the boot
 *     "cleaned up 1 expired").
 *  2. The crossed promote (bouncer-analyst 2026-11-06, (B)): P on the hub,
 *     A its device on the leaf. With the leaf paused, P quits (the hub
 *     holds, promotes A and deletes its record: the session moved), A
 *     quits on the leaf, and D logs in on the hub as an alias of A.
 *     Unpaused, A's exit crosses the promote and the hub makes D the
 *     primary -- before the fix nothing wrote the record then. SIGKILL:
 *     the session comes back.
 *  (a) A device on the leaf: the hub's record is not marked (the leaf's
 *     split promote carries the session); the hub restores nothing, the
 *     leaf's device keeps the session.
 *  (b) Hold off for the session (BOUNCER SET SESSION ... HOLD off): not
 *     restored.
 *  (c) The hold runs from the crash, and a settled start does not trip the
 *     breaker: SIGKILL, an outage of 45 s, start -- the first boot's
 *     remaining hold is at most the hold before the kill minus the outage
 *     (plus the 30 s heartbeat tick: RED when held from the restart) --;
 *     SET the crash window to 5 s (the start settles), SIGKILL again with
 *     no revive between: the second boot restores the session as an
 *     ordinary held one, its hold no longer, and no breaker line names it.
 *     (I2a, the first pass's rewrite before any ghost is built, cannot be
 *     tested on the bed without fault injection: fa7d284a's end-of-restore
 *     write-back passes the second half of this case too.)
 *  The breaker: the same, the second start killed inside its window: the
 *     third boot does not restore the session it restored from the restart
 *     marker (L_CRIT); a session held before the first crash is not on its
 *     list and comes back at every boot, as it did before this change.
 *  (d) /OPER, a persist tick, MODE -o, SIGKILL at once: the session comes
 *     back without +o (RED before: the clear waited for the tick, and the
 *     restored record re-granted it).
 *  (e) A start with the bouncer off between: a live session, SIGKILL, a
 *     start with BOUNCER_ENABLE off (the hub's include), a clean stop, a
 *     start with it on: the session comes back (RED before: the start with
 *     the bouncer off kept no heartbeat and its clean shutdown swept the
 *     marker it had left; now every start rewrites the markers first).
 *  (f) The shown host. The record keeps the host the user showed at its
 *     last write, and nothing wrote it when the user hid afterwards: -x,
 *     a JOIN and a persist tick (the record now holds the real host), +x,
 *     a persist tick, SIGKILL. The restored ghost shows the hidden host
 *     to the hub's own users, as the leaf does, and so does the login
 *     that revives it (RED before: the hub showed the real host under
 *     +x, and MODE +x changed nothing). The +x is itself written now:
 *     the restore finds a hidden host in the record and says nothing.
 *  (g) The same with the SIGKILL right behind the +x, before a tick can
 *     write it: the record still holds the real host, and the restore
 *     shows what the hiding rules give instead (and logs that it did,
 *     unless a tick slipped in between; the case tells which).
 *  (h) A login that joins nothing and sets nothing. The session and its
 *     first record are made during registration, before registration
 *     hides the host: the record carries the restart marker and the REAL
 *     host, and nothing wrote it again until the first join. The
 *     registration's own host hiding now writes it again within a
 *     persist tick, and the restore shows the hidden host (RED before:
 *     the session came back and the hub showed the real host, held and
 *     revived, while the leaf showed the hidden one). The account must
 *     have hold on before the login: a pool account's stored preference
 *     is off, and such a login makes no session at all.
 *
 * Gated behind RUN_RESTART_TESTS=1: SIGKILLs the hub, which knocks every
 * other test off it. The bed's multi profile also links hub2 (an older
 * third fork server) to the hub; the prod graph has two fork servers, so
 * hub2's container is stopped while this file runs (started again at the
 * end).
 */
const RUN = process.env.RUN_RESTART_TESTS === '1';

const HUB_CONTAINER = 'nefarious';
const LEAF_CONTAINER = 'nefarious2';
const HUB2_CONTAINER = 'nefarious3';
const HUB2_NAME = 'hub2.fractalrealities.net';
const LEAF = leafAddress();

/** BOUNCER_PERSIST_INTERVAL (5 s) and a margin: the dirty mark has been written. */
const PERSIST_TICK_MS = 8000;

function docker(args: string[]): string {
  return execFileSync('docker', args,
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function containerState(container: string, field: string): string {
  try {
    return docker(['inspect', '-f', `{{.State.${field}}}`, container]).trim();
  } catch {
    return '';
  }
}

/** Unpause the leaf if a run left it paused. */
function leafUnpaused(): void {
  if (containerState(LEAF_CONTAINER, 'Paused') === 'true') {
    try { docker(['unpause', LEAF_CONTAINER]); } catch { /* best effort */ }
  }
}

/** Wait until the hub is healthy and answers CAP LS (120 s: a valgrind hub is slow). */
async function waitForHubReady(timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (containerState(HUB_CONTAINER, 'Health.Status') === 'healthy') {
      let probe: RawSocketClient | null = null;
      try {
        probe = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
        await Promise.race([
          probe.capLs(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('cap ls timeout')), 3000)),
        ]);
        probe.capEnd();
        probe.send('QUIT');
        probe.close();
        return;
      } catch {
        if (probe) probe.close();
      }
    }
    await sleep(500);
  }
  throw new Error(`the hub did not become ready within ${timeoutMs}ms`);
}

/** Start the hub if a run left it down, and wait for it. */
async function hubStarted(): Promise<void> {
  if (containerState(HUB_CONTAINER, 'Running') === 'true') return;
  try { docker(['start', HUB_CONTAINER]); } catch { /* best effort */ }
  try { await waitForHubReady(); } catch { /* reported by the next test */ }
}

/**
 * Kill the hub with SIGKILL -- an unclean exit: no SIGTERM handler, no
 * bounce_db_shutdown -- then start it and wait until it answers and its
 * links have settled. Returns when the new process was started (for
 * `docker logs --since`).
 */
async function sigkillAndRestartHub(outageMs = 0): Promise<string> {
  docker(['kill', '-s', 'KILL', HUB_CONTAINER]);
  for (let i = 0; i < 80 && containerState(HUB_CONTAINER, 'Running') === 'true'; i++) await sleep(250);
  expect(containerState(HUB_CONTAINER, 'Running'), 'the hub is down').toBe('false');
  expect(containerState(HUB_CONTAINER, 'ExitCode'), 'the hub died of SIGKILL (137)').toBe('137');
  // The outage: the hold of a session live at the crash runs from it.
  if (outageMs > 0) await sleep(outageMs);
  const since = new Date(Date.now() - 1000).toISOString();
  docker(['start', HUB_CONTAINER]);
  await waitForHubReady();
  // The cross-server burst convergence the bouncer holds back 001 on;
  // the same pad as bouncer-channel-restart and bouncer-oper-restart.
  await sleep(35_000);
  return since;
}

/**
 * Stop the hub cleanly (`docker stop`: SIGTERM, the DIE path:
 * bounce_db_shutdown), start it, and wait as sigkillAndRestartHub() does.
 * Returns when the new process was started.
 */
async function cleanRestartHub(): Promise<string> {
  docker(['stop', HUB_CONTAINER]);
  expect(containerState(HUB_CONTAINER, 'Running'), 'the hub is down').toBe('false');
  expect(containerState(HUB_CONTAINER, 'ExitCode'), 'the hub stopped cleanly (not SIGKILL)').not.toBe('137');
  const since = new Date(Date.now() - 1000).toISOString();
  docker(['start', HUB_CONTAINER]);
  await waitForHubReady();
  await sleep(35_000);
  return since;
}

/** The conf every fork server's ircd.conf includes last (gitsync/gitsync.conf,
 * empty on the bed; read at a start or a REHASH). The volume is shared by
 * every fork server: whatever is written here is cleared before the next
 * start of any other. */
const HUB_INCLUDE = '/home/nefarious/ircd/gitsync/gitsync.conf';

/** Write `text` into the hub's include ('' empties it). */
function hubInclude(text: string): void {
  docker(['exec', HUB_CONTAINER, 'sh', '-c', `printf '%s' "$1" > ${HUB_INCLUDE}`, 'sh', text]);
}

/**
 * The hub's own log (ircd.log is its stdout: read through `docker logs`,
 * never inside the container) since `since`: the restore's bouncer_persist
 * lines.
 */
function hubPersistLog(since: string): string[] {
  let out = '';
  try {
    out = docker(['logs', '--since', since, HUB_CONTAINER]);
  } catch { /* no log */ }
  return out.split('\n').filter(l => l.includes('bouncer_persist:'));
}

/** hubPersistLog() until a line names `sess` as restored (up to `ms`). */
async function restoredAtBoot(since: string, sess: string, ms = 15_000): Promise<{ hit: string; all: string[] }> {
  const deadline = Date.now() + ms;
  for (;;) {
    const all = hubPersistLog(since);
    const hit = all.find(l => l.includes(`restored session ${sess} `)) ?? '';
    if (hit || Date.now() >= deadline) return { hit, all };
    await sleep(1000);
  }
}

/** The `remaining=` a boot's "restored session" line gives, or -1. */
function remainingOf(line: string): number {
  const m = / remaining=(\d+)/.exec(line);
  return m ? parseInt(m[1], 10) : -1;
}

/** hubPersistLog() until a line contains every one of `parts` (up to `ms`); '' when none. */
async function persistLine(since: string, parts: string[], ms = 15_000): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = hubPersistLog(since).find(l => parts.every(p => l.includes(p))) ?? '';
    if (hit || Date.now() >= deadline) return hit;
    await sleep(1000);
  }
}

/** The lines of a server's user log (ircd-user.log, a real file) that contain every one of `parts`. */
function userLog(container: string, parts: string[]): string[] {
  let out = '';
  try {
    out = docker(['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log']);
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** userLog() until it has a line, for up to `ms`. */
async function waitUserLog(container: string, parts: string[], ms = 10_000): Promise<string[]> {
  const deadline = Date.now() + ms;
  let hits = userLog(container, parts);
  while (!hits.length && Date.now() < deadline) {
    await sleep(500);
    hits = userLog(container, parts);
  }
  return hits;
}

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** CHECK -b's "Session state" line for `nick` ('' when none). */
async function sessionState(op: RawSocketClient, nick: string): Promise<string> {
  return (await check(op, nick))?.rawLines.find(t => /Session state::/.test(t)) ?? '';
}

/** Whether WHOIS from `observer` shows `target` as an IRC operator (313). */
async function whoisIsOper(observer: RawSocketClient, target: string): Promise<boolean> {
  observer.clearRawBuffer();
  observer.send(`WHOIS ${target}`);
  let sawOper = false;
  try {
    await observer.waitForParsedLine(m => {
      if (m.command === '313') { sawOper = true; return true; }
      return m.command === '318';
    }, 8000);
  } catch { /* no 318: sawOper stays as it is */ }
  observer.clearRawBuffer();
  return sawOper;
}

/**
 * What WHOIS shows `c` for `nick`: the user@host of 311, and the real host
 * of 338 (operators only; '' otherwise).
 */
async function whoisFace(c: RawSocketClient, nick: string): Promise<{ shown: string; host: string; real: string }> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`WHOIS ${nick}`);
  await c.waitForParsedLine(m => m.command === '318', 15_000).catch(() => undefined);
  const rows = c.allParsedLines.slice(mark);
  const shown = rows.find(m => m.command === '311');
  const actual = rows.find(m => m.command === '338');
  c.clearRawBuffer();
  return {
    shown: shown ? `${shown.params[2] ?? ''}@${shown.params[3] ?? ''}` : '',
    host: shown ? (shown.params[3] ?? '') : '',
    real: actual ? (actual.params[2] ?? '').replace(/^[^@]*@/, '') : '',
  };
}

/** A plain client on the hub, registered. */
async function plainClient(): Promise<RawSocketClient> {
  const c = await createRawSocketClient();
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('crobs'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  return c;
}

/** The NAMES reply `observer` gets for `channel`, one string. */
async function names(observer: RawSocketClient, channel: string): Promise<string> {
  observer.clearRawBuffer();
  observer.send(`NAMES ${channel}`);
  const lines: string[] = [];
  for (;;) {
    const msg = await observer.waitForParsedLine(m => m.command === '353' || m.command === '366', 15_000);
    if (msg.command === '353') lines.push(msg.trailing ?? msg.raw);
    else break;
  }
  observer.clearRawBuffer();
  return lines.join(' ');
}

/** Whether `nick` is a member of `channel` by NAMES (prefixes stripped). */
async function inChannel(observer: RawSocketClient, channel: string, nick: string): Promise<{ yes: boolean; got: string }> {
  const got = await names(observer, channel);
  const members = got.split(/\s+/).map(n => n.replace(/^[~&@%+]+/, '').toLowerCase());
  return { yes: members.includes(nick.toLowerCase()), got };
}

(RUN ? describe : describe.skip)('bouncer: a live session survives an unclean restart, restored as held', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;
  let includeSet = false;

  beforeAll(() => {
    leafUnpaused();
    if (containerState(HUB2_CONTAINER, 'Running') === 'true') {
      try {
        docker(['stop', HUB2_CONTAINER]);
        hub2Stopped = true;
      } catch (err) {
        console.warn(`could not stop hub2 (${HUB2_CONTAINER}): ${(err as Error).message}`);
      }
    }
  }, 60_000);

  afterAll(async () => {
    leafUnpaused();
    if (!hub2Stopped) return;
    try {
      docker(['start', HUB2_CONTAINER]);
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    leafUnpaused();
    await hubStarted();
    if (includeSet) {
      // A run left the hub with the bouncer off: clear the include (shared
      // by every fork server) and start the hub again with it on.
      try {
        hubInclude('');
        docker(['restart', HUB_CONTAINER]);
        await waitForHubReady();
      } catch (err) {
        console.warn(`could not clear the hub's include: ${(err as Error).message}`);
      }
      includeSet = false;
    }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    clients.length = 0;
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, LEAF]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('crx') });
          await bouncerDisableHold(r.client);
          const left = (await bouncerInfo(r.client))?.sessionId;
          if (left) {
            r.client.send(`BOUNCER RESET ${left}`);
            await sleep(1000);
          }
          try { r.client.send('QUIT'); } catch { /* reset closed it */ }
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }, 360_000);

  async function account(): Promise<{ account: string; password: string }> {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  /** After the restart: the hub restored `sess` from the restart marker, and the login revives it. */
  async function resumesSameSession(acct: { account: string; password: string }, X: string,
    sess: string, since: string): Promise<RawSocketClient> {
    const boot = await restoredAtBoot(since, sess);
    expect(boot.hit,
      `the hub restored session ${sess} at boot; its bouncer_persist lines: ${boot.all.join(' | ')}`)
      .not.toBe('');
    expect(boot.hit, 'restored from the restart marker').toMatch(/live at an unclean exit/);
    return resumesSameSessionHeld(acct, X, sess);
  }

  /** The login revives the restored ghost -- its nick, the same session, live. */
  async function resumesSameSessionHeld(acct: { account: string; password: string }, X: string,
    sess: string): Promise<RawSocketClient> {
    const r = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick('crs') });
    clients.push(r.client);
    expect(r.nick, 'the login revived the restored ghost (its nick)').toBe(X);
    await sleep(1500);
    const info = await bouncerInfo(r.client);
    expect(info?.state, 'the session is live again').toBe('active');
    expect(info?.sessionId, 'the same session id').toBe(sess);
    return r.client;
  }

  /** A hold-on session on the hub, in `chan`: its client, nick and id. */
  async function liveHoldOn(acct: { account: string; password: string }, prefix: string,
    chan: string): Promise<{ p: RawSocketClient; X: string; sess: string }> {
    const rp = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick(prefix) });
    clients.push(rp.client);
    expect(await bouncerEnableHold(rp.client), 'hold on').toBe(true);
    rp.client.send(`JOIN ${chan}`);
    await rp.client.waitForJoin(chan, undefined, 10_000);
    const sess = (await bouncerInfo(rp.client))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    return { p: rp.client, X: rp.nick, sess };
  }

  /** The boot's restore has run (its summary line is out); the lines naming `sess` as restored. */
  async function bootRestoredLines(since: string, sess: string): Promise<{ hits: string[]; all: string[] }> {
    const summary = await persistLine(since, ['bouncer_persist: restored ', ' sessions (']);
    expect(summary, 'the boot logged its restore summary').not.toBe('');
    const all = hubPersistLog(since);
    return { hits: all.filter(l => l.includes(`restored session ${sess} `)), all };
  }

  /** A login after the restart that revives nothing of `sess`: its own nick and no such session. */
  async function notRevived(acct: { account: string; password: string }, X: string, sess: string,
    why: string): Promise<void> {
    const r = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick('crn') });
    clients.push(r.client);
    expect(r.nick, `${why}: a login after the restart revives no ghost of X`).not.toBe(X);
    expect((await bouncerInfo(r.client))?.sessionId ?? '', `${why}: not the session`).not.toBe(sess);
  }

  it('a session revived from hold, then a new JOIN: SIGKILL brings back the same session and both channels', async () => {
    const acct = await account();
    const c1 = uniqueChannel('crA');
    const c2 = uniqueChannel('crB');

    // P: hold on, in c1.
    const rp = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick('cr') });
    const p = rp.client;
    clients.push(p);
    const X = rp.nick;
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${c1}`);
    await p.waitForJoin(c1, undefined, 10_000);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');

    // Drop to hold.
    const hubOp = await ircOper();
    clients.push(hubOp);
    await sleep(1000);
    disconnectAbruptly(p);
    let st = '';
    for (let i = 0; i < 10 && !/HOLDING/.test(st); i++) {
      st = await sessionState(hubOp, X);
      if (!/HOLDING/.test(st)) await sleep(500);
    }
    expect(st, 'the hub holds the session').toMatch(/HOLDING/);

    // Revive: the record of the hold was deleted here before the fix.
    const rr = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick('crr') });
    const r = rr.client;
    clients.push(r);
    expect(rr.nick, 'the login revived the ghost').toBe(X);
    const live = await bouncerInfo(r);
    expect(live?.state, 'live again').toBe('active');
    expect(live?.sessionId, 'the same session').toBe(sess);

    // A new channel while live: only a write of the live session has it.
    r.send(`JOIN ${c2}`);
    await r.waitForJoin(c2, undefined, 10_000);
    await sleep(PERSIST_TICK_MS);

    const since = await sigkillAndRestartHub();
    clients.length = 0;   // every socket to the hub died with it

    const s = await resumesSameSession(acct, X, sess, since);
    const observer = await plainClient();
    clients.push(observer);
    for (const chan of [c1, c2]) {
      const m = await inChannel(observer, chan, X);
      expect(m.yes, `${X} is in ${chan} after the restart; NAMES: ${m.got}`).toBe(true);
    }
    await bouncerDisableHold(s);
  }, 300_000);

  it('the crossed promote with a local winner: SIGKILL brings back the session the hub\'s device took over', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acct = await account();
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const c1 = uniqueChannel('crC');

    // P on the hub (hold on, in c1); A, its device on the leaf.
    const rp = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick('crp') });
    const p = rp.client;
    clients.push(p);
    const X = rp.nick;
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${c1}`);
    await p.waitForJoin(c1, undefined, 10_000);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    await sleep(1500);   // the leaf mirrors the session
    const ra = await createSaslBouncerClient(acct.account, acct.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('cra') });
    const a = ra.client;
    clients.push(a);
    let n = 0;
    for (let i = 0; i < 10 && n !== 2; i++) {
      n = (await bouncerInfo(p))?.live ?? 0;
      if (n !== 2) await sleep(500);
    }
    expect(n, 'A attached on the leaf (live=2)').toBe(2);
    const st0 = await check(hubOp, X);
    const aNum = (st0?.aliases ?? []).find(al => al.server === LEAF_NAME)?.numeric ?? '';
    expect(aNum, "A's numeric").toMatch(NUMERIC);
    await sleep(1000);

    // The leaf is paused: P's QUIT holds the session on the hub, which
    // promotes A at the next tick (BX P queued to the leaf) and deletes its
    // record (the session moved); A's QUIT reaches the leaf's socket; D logs
    // in on the hub, an alias of A there. Unpaused, the leaf reads A's QUIT
    // first (BX X), and the hub's crossed promote makes D the primary.
    let d: RawSocketClient | null = null;
    docker(['pause', LEAF_CONTAINER]);
    try {
      p.send('QUIT :crash-restore crossed');
      clients.splice(clients.indexOf(p), 1);
      await sleep(1500);
      a.send('QUIT :crash-restore crossed device');
      clients.splice(clients.indexOf(a), 1);
      await sleep(800);
      const rd = await createSaslBouncerClient(acct.account, acct.password, { nick: uniqueNick('crd') });
      d = rd.client;
      clients.push(d);
      await sleep(500);
    } finally {
      docker(['unpause', LEAF_CONTAINER]);
    }

    const crossed = await waitUserLog(HUB_CONTAINER, [`removes ${aNum}`, 'crossed the promote', 'takes over', sess]);
    expect(crossed.length,
      'the scenario: A\'s exit crossed the hub\'s promote, and D took over (the hub\'s user log)').toBeGreaterThan(0);
    const st1 = await check(hubOp, X);
    expect(st1?.primary?.server, 'the primary is on the hub').toBe(HUB_NAME);
    expect(st1?.primary?.locality, 'the primary is local to the hub').toBe('local');
    const dInfo = await bouncerInfo(d!);
    expect(dInfo?.state, 'D carries the session').toBe('active');
    expect(dInfo?.sessionId, 'under the same id').toBe(sess);
    await sleep(PERSIST_TICK_MS);

    const since = await sigkillAndRestartHub();
    clients.length = 0;   // every socket to the hub died with it

    const s = await resumesSameSession(acct, X, sess, since);
    const observer = await plainClient();
    clients.push(observer);
    const m = await inChannel(observer, c1, X);
    expect(m.yes, `${X} is in ${c1} after the restart; NAMES: ${m.got}`).toBe(true);
    await bouncerDisableHold(s);
  }, 300_000);

  it('(a) a device on the leaf: the hub restores nothing after a SIGKILL, the leaf\'s device keeps the session', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acct = await account();
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const { p, X, sess } = await liveHoldOn(acct, 'cra', uniqueChannel('crD'));
    await sleep(1500);
    const ra = await createSaslBouncerClient(acct.account, acct.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('crad') });
    const a = ra.client;
    clients.push(a);
    let n = 0;
    for (let i = 0; i < 10 && n !== 2; i++) {
      n = (await bouncerInfo(p))?.live ?? 0;
      if (n !== 2) await sleep(500);
    }
    expect(n, 'A attached on the leaf (live=2)').toBe(2);
    // The roster write that filed A, and a tick: the hub's record carries 0.
    await sleep(PERSIST_TICK_MS);

    const since = await sigkillAndRestartHub();
    clients.splice(0, clients.length, a);   // the hub's sockets died; A is the leaf's

    const boot = await bootRestoredLines(since, sess);
    expect(boot.hits, `the hub restored nothing of ${sess}: ${boot.all.join(' | ')}`).toEqual([]);
    const info = await bouncerInfo(a);
    expect(info?.state, "the leaf's device carries the session").toBe('active');
    expect(info?.sessionId, 'under the same id').toBe(sess);
    const hubOp2 = await ircOper();
    clients.push(hubOp2);
    expect(await waitLink(hubOp2, LEAF_NAME, true, 60_000), 'the leaf links back').toBe(true);
    await sleep(3000);   // its burst settles
    const st = await check(hubOp2, X);
    expect(st?.primary?.server, 'the hub sees the primary on the leaf, no ghost of its own').toBe(LEAF_NAME);
    await bouncerDisableHold(a);
  }, 300_000);

  it('(b) hold off for the session: a SIGKILL restores nothing', async () => {
    const acct = await account();
    const { p, X, sess } = await liveHoldOn(acct, 'crb', uniqueChannel('crE'));
    p.clearRawBuffer();
    p.send(`BOUNCER SET SESSION ${sess} HOLD off`);
    const reply = await p.waitForParsedLine(
      m => m.raw.includes('SETTINGS_UPDATED') || m.command === 'FAIL', 8000);
    expect(reply.raw, 'the override took').toMatch(/SETTINGS_UPDATED/);
    await sleep(PERSIST_TICK_MS);

    const since = await sigkillAndRestartHub();
    clients.length = 0;

    const boot = await bootRestoredLines(since, sess);
    expect(boot.hits, `the hub restored nothing of ${sess}: ${boot.all.join(' | ')}`).toEqual([]);
    await notRevived(acct, X, sess, 'hold off');
  }, 300_000);

  it('(c) the hold runs from the crash; a settled start does not trip the breaker: an ordinary held session, its hold no longer', async () => {
    const OUTAGE_S = 45;
    const acct = await account();
    const { p, sess, X } = await liveHoldOn(acct, 'crc', uniqueChannel('crF'));
    await sleep(PERSIST_TICK_MS);
    // The hold it would get if held now (BOUNCER INFO, live: seconds).
    const holdBefore = (await bouncerInfo(p))?.holdTime ?? 0;
    expect(holdBefore, 'the hold before the kill').toBeGreaterThan(OUTAGE_S + 60);

    const since1 = await sigkillAndRestartHub(OUTAGE_S * 1000);
    clients.length = 0;
    const first = await restoredAtBoot(since1, sess);
    expect(first.hit, `the first boot restored ${sess}: ${first.all.join(' | ')}`).toMatch(/live at an unclean exit/);
    const r1 = remainingOf(first.hit);
    expect(r1, 'its remaining hold at the first boot').toBeGreaterThan(0);
    // Held from the crash (the last heartbeat, at most 30 s before it), not
    // from the restart: the outage is gone from the hold.
    expect(r1, `held from the crash: remaining ${r1} <= hold ${holdBefore} - outage ${OUTAGE_S} + 30`)
      .toBeLessThanOrEqual(holdBefore - OUTAGE_S + 30);

    // This start settles at once: its crash window is now 5 s.
    const op = await ircOper();
    clients.push(op);
    op.send('SET BOUNCER_RESTORE_CRASH_WINDOW 5');
    const settled = await persistLine(since1, ['outlived its crash window'], 20_000);
    expect(settled, 'the second start settled (its boot record is SETTLED)').not.toBe('');

    const since2 = await sigkillAndRestartHub();
    clients.length = 0;
    const second = await restoredAtBoot(since2, sess);
    expect(second.hit, `the second boot restored ${sess}: ${second.all.join(' | ')}`).not.toBe('');
    expect(second.hit, 'as an ordinary held session: its record carried its real time')
      .not.toMatch(/live at an unclean exit/);
    expect(second.all.filter(l => l.includes(`not restoring session ${sess}`)), 'no breaker for it').toEqual([]);
    const r2 = remainingOf(second.hit);
    expect(r2, `its remaining hold (${r2}) is no longer than at the first boot (${r1})`).toBeLessThanOrEqual(r1);

    const s = await resumesSameSessionHeld(acct, X, sess);
    await bouncerDisableHold(s);
  }, 480_000);

  it('the crash-loop breaker: a start killed inside its crash window does not get back what it restored from the crash; a session held before the crash still comes back', async () => {
    // L: live at the first crash (restored from the restart marker).
    const acctL = await account();
    const { sess, X } = await liveHoldOn(acctL, 'crk', uniqueChannel('crG'));
    // H: held before the first crash (restored before this change too).
    const acctH = await account();
    const h = await liveHoldOn(acctH, 'crh', uniqueChannel('crI'));
    const hubOp = await ircOper();
    clients.push(hubOp);
    await sleep(1000);
    disconnectAbruptly(h.p);
    let st = '';
    for (let i = 0; i < 10 && !/HOLDING/.test(st); i++) {
      st = await sessionState(hubOp, h.X);
      if (!/HOLDING/.test(st)) await sleep(500);
    }
    expect(st, 'the hub holds H before the crash').toMatch(/HOLDING/);
    await sleep(PERSIST_TICK_MS);

    const since1 = await sigkillAndRestartHub();
    clients.length = 0;
    const first = await restoredAtBoot(since1, sess);
    expect(first.hit, `the first boot restored ${sess}: ${first.all.join(' | ')}`).toMatch(/live at an unclean exit/);
    const firstH = await restoredAtBoot(since1, h.sess);
    expect(firstH.hit, `the first boot restored H (${h.sess})`).not.toBe('');
    expect(firstH.hit, 'H as an ordinary held session').not.toMatch(/live at an unclean exit/);

    // Killed again well inside BOUNCER_RESTORE_CRASH_WINDOW (600 s).
    const since2 = await sigkillAndRestartHub();
    clients.length = 0;
    const crit = await persistLine(since2, [`not restoring session ${sess}`]);
    expect(crit, 'the breaker named L (L_CRIT)').not.toBe('');
    expect(await persistLine(since2, ['ended uncleanly within its crash window'], 2000),
      'the breaker said why').not.toBe('');
    const boot = await bootRestoredLines(since2, sess);
    expect(boot.hits, `the third boot restored nothing of L (${sess})`).toEqual([]);
    expect(boot.all.filter(l => l.includes(`not restoring session ${h.sess}`)),
      'the breaker leaves H alone: a session held before the crash restores as it always did').toEqual([]);
    expect(boot.all.filter(l => l.includes(`restored session ${h.sess} `)).length,
      `the third boot restored H (${h.sess})`).toBe(1);
    await notRevived(acctL, X, sess, 'the breaker');
    const sH = await resumesSameSessionHeld(acctH, h.X, h.sess);
    await bouncerDisableHold(sH);
  }, 480_000);

  it('(d) /OPER, a persist tick, MODE -o, SIGKILL at once: the session comes back without +o', async () => {
    const acct = await account();
    const { p, X, sess } = await liveHoldOn(acct, 'cro', uniqueChannel('crH'));
    p.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await p.waitForNumeric('381', 8000);
    // The tick writes the live record with the grant.
    await sleep(PERSIST_TICK_MS);
    p.clearRawBuffer();
    p.send(`MODE ${X} -o`);
    await p.waitForLine(new RegExp(` MODE ${X.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} :?-[a-zA-Z]*o`, 'i'), 8000);

    const since = await sigkillAndRestartHub();   // at once: no tick after the -o
    clients.length = 0;

    const s = await resumesSameSession(acct, X, sess, since);
    const observer = await plainClient();
    clients.push(observer);
    expect(await whoisIsOper(observer, X), 'the restored session is not an operator').toBe(false);
    await bouncerDisableHold(s);
  }, 300_000);


  it('(e) a start with the bouncer off between: the live session still comes back', async () => {
    const acct = await account();
    const chan = uniqueChannel('crJ');
    const { sess, X } = await liveHoldOn(acct, 'cre', chan);
    await sleep(PERSIST_TICK_MS);

    // The next start reads BOUNCER_ENABLE off (the include comes after
    // local.conf).
    hubInclude('features { "BOUNCER_ENABLE" = "FALSE"; };');
    includeSet = true;
    const since1 = await sigkillAndRestartHub();
    clients.length = 0;
    expect(await persistLine(since1, ['skipping restore', 'FEAT_BOUNCER_ENABLE is off']),
      'the start with the bouncer off restored nothing').not.toBe('');
    expect(hubPersistLog(since1).filter(l => l.includes(`restored session ${sess} `)),
      'no ghost of it with the bouncer off').toEqual([]);
    // Its marker was rewritten with its real time (this start's first pass).
    expect.soft(await persistLine(since1, ['held from the crash', 'not restored this start'], 5000),
      'the start with the bouncer off rewrote the marker').not.toBe('');

    // A clean stop (the DIE path), then a start with the bouncer on.
    hubInclude('');
    const since2 = await cleanRestartHub();
    includeSet = false;
    const boot = await restoredAtBoot(since2, sess);
    expect(boot.hit, `the session came back: ${boot.all.join(' | ')}`).not.toBe('');
    expect(boot.hit, 'as a held session with its real time (the marker was rewritten)')
      .not.toMatch(/live at an unclean exit/);

    const s = await resumesSameSessionHeld(acct, X, sess);
    const observer = await plainClient();
    clients.push(observer);
    const m = await inChannel(observer, chan, X);
    expect(m.yes, `${X} is in ${chan} after both restarts; NAMES: ${m.got}`).toBe(true);
    await bouncerDisableHold(s);
  }, 480_000);

  /** The restored ghost of `X` shows what `X` showed before the restart
   * (`before`) and never its real host: held, on the hub and on the leaf,
   * and after the login revives it.  Returns the revived client. */
  async function restoredShowsTheHiddenHost(acct: { account: string; password: string }, X: string,
    sess: string, before: { host: string; shown: string }, real: string): Promise<RawSocketClient> {
    // Held: what the hub shows its own users, and what the leaf shows.
    const hubUser = await plainClient();
    clients.push(hubUser);
    const held = await whoisFace(hubUser, X);
    expect(held.shown, 'the restored ghost is there').not.toBe('');
    expect.soft(held.shown, 'held: the hub shows the hidden host, as before the restart').toBe(before.shown);
    expect.soft(held.host, 'held: the hub never shows the real host').not.toBe(real);
    if (await isSecondaryServerAvailable()) {
      const leafUser = await createRawSocketClient(LEAF.host, LEAF.port);
      clients.push(leafUser);
      await leafUser.capLs();
      leafUser.capEnd();
      leafUser.register(uniqueNick('crlf'));
      await leafUser.waitForNumeric('001', 20_000);
      await sleep(300);
      const onLeaf = await whoisFace(leafUser, X);
      expect.soft(onLeaf.shown, 'held: the leaf and the hub show the same user@host').toBe(held.shown);
    }

    // Revived: the same.
    const s = await resumesSameSessionHeld(acct, X, sess);
    const live = await whoisFace(hubUser, X);
    expect.soft(live.host, 'revived: the hub shows the hidden host').toBe(before.host);
    expect.soft(live.host, 'revived: the hub never shows the real host').not.toBe(real);
    return s;
  }

  /** (f) and (g): a user shown unhidden at the record's last write hides
   * again, and the hub is killed -- after the next persist tick
   * (`tickAfterHide`), or at once. */
  async function hidAfterTheLastWrite(ctx: { skip: () => void }, prefix: string,
    tickAfterHide: boolean): Promise<void> {
    const acct = await account();
    const c1 = uniqueChannel('crK');
    const c2 = uniqueChannel('crL');
    const { p, X, sess } = await liveHoldOn(acct, prefix, c1);
    const hubOp = await ircOper();
    clients.push(hubOp);
    const observer = await plainClient();
    clients.push(observer);

    // A SASL login is hidden at registration.
    const before = await whoisFace(observer, X);
    const real = (await whoisFace(hubOp, X)).real;
    expect(before.host, 'premise: the login is hidden').not.toBe('');
    expect(real, 'premise: an operator is shown the real host').not.toBe('');
    expect(before.host, 'premise: the shown host is not the real one').not.toBe(real);

    // -x (allowed under this bed's host-hiding style), then a JOIN: the
    // tick writes the record while the user shows the real host.
    p.send(`MODE ${X} -x`);
    await sleep(1500);
    const bare = await whoisFace(observer, X);
    if (bare.host !== real) {
      console.warn(`SKIPPED: -x did not show the real host here (${bare.shown}); the case needs it`);
      ctx.skip();
    }
    p.send(`JOIN ${c2}`);
    await p.waitForJoin(c2, undefined, 10_000);
    await sleep(PERSIST_TICK_MS);

    // +x again: hidden to everyone.
    p.clearRawBuffer();
    p.send(`MODE ${X} +x`);
    if (tickAfterHide) {
      await sleep(1500);
      expect((await whoisFace(observer, X)).shown, 'premise: +x hides the user again').toBe(before.shown);
      await sleep(PERSIST_TICK_MS);
    } else {
      // 396: the hub has hidden the user; nothing else is waited for.
      await p.waitForNumeric('396', 10_000);
    }

    const since = await sigkillAndRestartHub();
    clients.length = 0;   // every socket to the hub died with it
    const boot = await restoredAtBoot(since, sess);
    expect(boot.hit, `the hub restored session ${sess}: ${boot.all.join(' | ')}`).not.toBe('');
    // What the restore found in the record: it says so ("the record of
    // <nick> (session <id>) kept ...") when the record held no hidden
    // host and the hiding rules gave the ghost's.
    const fromRules = await persistLine(since, ['bouncer_persist: the record of', `(session ${sess})`], 3000);
    if (tickAfterHide)
      expect.soft(fromRules, 'the +x was written: the record held the hidden host').toBe('');
    else
      console.info(`(g) the restore took the host from ${fromRules ? 'the hiding rules (the record held the real host)' : 'the record (a persist tick wrote the +x before the SIGKILL)'}`);

    const s = await restoredShowsTheHiddenHost(acct, X, sess, before, real);
    await bouncerDisableHold(s);
  }

  it('(f) a user who hid after the record\'s last write: the restored ghost shows the hidden host, held and revived',
    (ctx) => hidAfterTheLastWrite(ctx, 'crf', true), 300_000);

  it('(g) a user who hid and lost the server at once: the restored ghost shows the hidden host, held and revived',
    (ctx) => hidAfterTheLastWrite(ctx, 'crg', false), 300_000);

  it('(h) a login that joins nothing: its hide at registration is written, and the restored ghost shows the hidden host', async (ctx) => {
    const acct = await account();
    const asked = uniqueNick('crh');
    // The session has to be made BY the registration, before the login is
    // hidden, and a pool account's stored preference is "off" (every case
    // ends with it): turn it on from a first connection and end the
    // session that makes.  BOUNCER RESET ends the session and its
    // connections and leaves the preference alone.
    {
      const first = await createSaslBouncerClient(acct.account, acct.password);
      clients.push(first.client);
      expect(await bouncerEnableHold(first.client), 'the preference: hold on').toBe(true);
      first.client.send('BOUNCER RESET');
      await first.client.waitForLine(/Bouncer session reset|^ERROR /i, 10_000).catch(() => undefined);
      first.client.close();
      await sleep(500);
    }
    // No JOIN and no command: nothing after the registration writes the record.
    const rp = await createSaslBouncerClient(acct.account, acct.password, { nick: asked });
    clients.push(rp.client);
    if (rp.nick !== asked) {
      console.warn(`SKIPPED: the account already had a held session (${rp.nick}); the case needs a new one`);
      ctx.skip();
    }
    const info = await bouncerInfo(rp.client);
    const sess = info?.sessionId ?? '';
    expect(sess, `premise: the registration made a session (${info?.raw ?? 'no answer'})`).not.toBe('');
    expect(info?.state, 'premise: a live session').toBe('active');
    const hubOp = await ircOper();
    clients.push(hubOp);
    const observer = await plainClient();
    clients.push(observer);
    const before = await whoisFace(observer, rp.nick);
    const real = (await whoisFace(hubOp, rp.nick)).real;
    expect(before.host, 'premise: the login is hidden').not.toBe('');
    expect(real, 'premise: an operator is shown the real host').not.toBe('');
    expect(before.host, 'premise: the login was hidden at registration').not.toBe(real);
    await sleep(PERSIST_TICK_MS);

    const since = await sigkillAndRestartHub();
    clients.length = 0;   // every socket to the hub died with it
    const boot = await restoredAtBoot(since, sess);
    expect(boot.hit, `the hub restored session ${sess}: ${boot.all.join(' | ')}`)
      .toMatch(/live at an unclean exit/);
    // The record was made before the registration hid the login, and
    // nothing wrote it again but the hide itself: a restore that had to
    // take the host from the hiding rules says so.
    const fromRules = await persistLine(since, ['bouncer_persist: the record of', `(session ${sess})`], 3000);
    expect.soft(fromRules, 'the hide at registration was written: the record held the hidden host').toBe('');
    const s = await restoredShowsTheHiddenHost(acct, rp.nick, sess, before, real);
    await bouncerDisableHold(s);
  }, 300_000);

});
