import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  authenticateSaslPlain,
  disconnectAbruptly,
  LEAF_NAME,
  HUB_NAME,
  SLOT,
  SLOT_NAME,
  IRC_OPER,
  ircOper,
  restoreLinks,
  linkPresent,
  whoisServer,
  closedOrKilled,
  waitParsedServerLines,
  stableCounters,
  settledCounters,
  expectedCounters,
  readCounters,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type CountedMember,
  type Counters,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { netemOn, netemOffAll } from '../helpers/netem.js';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A member's end that crosses a promote is returned once to the new holder
 * (W3 Task 12c-4, 12b M2; design task-12c-4-m2-design.md).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A member's end of a session issued
 * on the leaf -- BOUNCER DISCONNECT (D), BOUNCER SET HOLD off (O),
 * PERSISTENCE DETACH (T), a RESET, an oper's ORESET or a ban (R) -- is
 * carried to the hub, which holds the session (BS E). If the hub's own
 * promote hands the session to a device on the leaf while that line is in
 * flight, the hub is no longer the holder when it reads it. Before 12c-4
 * the hub dropped it ("its primary is not reached that way from here"):
 * nothing ended, the asker's success reply was false, and a ban was lost
 * when a device survived it.
 *
 * Now the hub returns the line once, toward the device its promote handed
 * the session to: its BX P is queued on that link ahead of the line, so the
 * leaf reads that it holds the session first, and ends it (its "it ends
 * here"). The hub notes the end it returned; if the device's own exit then
 * crosses the promote (its BX X), the hub ends the session by that end
 * (its kind, its reason, its side effects) instead of promoting another
 * device or ending it with a generic reason.
 *
 * The triggers (the hub's promote while the end is in flight):
 *  (a) P, the primary on the hub, QUITs just after a leaf device's end;
 *  (b) a leaf login attaches to the hub's held ghost and ends it at once;
 *  (c) as (a), with the promote going to another leaf device E;
 *  (d) a leaf client in no session +b-joins the hub's held ghost's session
 *      and ends it at once.
 *
 * Every case asserts the counter recount (no drift) and LUSERS/MAP on both
 * fork servers against the roles of the account's connections. The bed's
 * multi profile also links hub2 (an older third fork server) to the hub;
 * the prod graph has two fork servers, so hub2's container is stopped while
 * this file runs (started again at the end).
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const LEAF_CONTAINER = 'nefarious2';
const HUB_CONTAINER = 'nefarious';
const LEAF = leafAddress();

/** The Kill include every fork server's ircd.conf reads (empty on the bed);
 * only the leaf is REHASHed, so the block acts on the leaf alone. */
const LEAF_KILL_INCLUDE = '/home/nefarious/ircd/gitsync/gitsync.conf';

/** The hub's DROP before 12c-4. */
const DROPPED = 'its primary is not reached that way from here; dropped';

type Kind = 'D' | 'O' | 'T';
const KIND_NAME: Record<Kind | 'R', string> = { D: 'disconnect', O: 'hold off', T: 'detach', R: 'reset' };

/** Write `text` into the leaf's Kill include ('' empties it). */
function leafKillInclude(text: string): void {
  execFileSync('docker', ['exec', LEAF_CONTAINER, 'sh', '-c', `printf '%s' "$1" > ${LEAF_KILL_INCLUDE}`, 'sh', text],
    { encoding: 'utf8' });
}

/** The lines of a server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: string, parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** userLog() until it has a line, for up to `ms`. */
async function waitUserLog(container: string, parts: string[], ms = 8000): Promise<string[]> {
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

/** The session id CHECK shows for the client `nick` itself ('' when none). */
async function clientSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const line = (await check(op, nick))?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server that name `sessid`. */
async function sessionRows(op: RawSocketClient, sessid: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  return rows.filter(r => r.includes(sessid));
}

/** The ERROR line `c` got after line `mark`, waiting up to `ms`; '' when none came. */
async function errorLine(c: RawSocketClient, mark: number, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const e = c.allParsedLines.slice(mark).find(m => m.command === 'ERROR');
    if (e) return e.raw;
    if (Date.now() >= deadline) return '';
    await sleep(200);
  }
}

/** Whether `c` answers a PING within 8 s. */
async function answers(c: RawSocketClient, token: string): Promise<boolean> {
  c.send(`PING :${token}`);
  try {
    await c.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === token, 8000);
    return true;
  } catch {
    return false;
  }
}

/** Poll WHOIS from `op` until no server has `nick` (~10 s); true when it is gone. */
async function nickGone(op: RawSocketClient, nick: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if ((await whoisServer(op, nick)) === null) return true;
    await sleep(500);
  }
  return false;
}

/** The first line `c` gets after `mark` that `done` accepts (up to `ms`), or ''. */
async function seen(c: RawSocketClient, mark: number, done: (raw: string) => boolean, ms = 8000): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const m = c.allParsedLines.slice(mark).find(x => done(x.raw));
    if (m) return m.raw;
    if (Date.now() >= deadline) return '';
    await sleep(100);
  }
}

/** A SASL PLAIN login of `account` on `server` as `nick`, realname `gecos`. */
async function saslLogin(account: string, password: string, nick: string,
  server: { host: string; port: number }, gecos = 'w3t12c4'): Promise<RawSocketClient> {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs();
  await c.capReq(['sasl']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) {
    c.close();
    throw new Error(`SASL auth failed for ${account}: ${r.error}`);
  }
  c.capEnd();
  c.register(nick, 'w3t12c4', gecos);
  await c.waitForNumeric('001', 20_000);
  return c;
}

/** Send `kind`'s end from `c`: D a DISCONNECT of `sess` (an oper command), O BOUNCER SET HOLD off, T PERSISTENCE DETACH. */
function sendEnd(c: RawSocketClient, kind: Kind, sess: string): void {
  if (kind === 'D') c.send(`BOUNCER DISCONNECT ${sess}`);
  else if (kind === 'O') c.send('BOUNCER SET HOLD off');
  else c.send('PERSISTENCE DETACH');
}

/** The reply `kind`'s end gives (its success). */
const ENDED_REPLY: Record<Kind, RegExp> = {
  D: /SESSION_DISCONNECTED/,
  O: /SETTINGS_UPDATED :Hold mode disabled/,
  T: /PERSISTENCE DETACH OK/,
};

describe("bouncer: a member's end that crosses a promote is returned once to the new holder", () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;
  let leafKill = false;

  beforeAll(() => {
    netemOffAll();
    try { leafKillInclude(''); } catch { /* best effort */ }
    try {
      const running = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', HUB2_CONTAINER],
        { encoding: 'utf8' }).trim();
      if (running === 'true') {
        execFileSync('docker', ['stop', HUB2_CONTAINER], { encoding: 'utf8' });
        hub2Stopped = true;
      }
    } catch (err) {
      console.warn(`could not stop hub2 (${HUB2_CONTAINER}): ${(err as Error).message}`);
    }
  }, 60_000);

  afterAll(async () => {
    netemOffAll();
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    netemOffAll();
    if (leafKill) {
      try {
        leafKillInclude('');
        const op = (await createLeafOperClient(LEAF.host, LEAF.port)) as unknown as RawSocketClient;
        op.send('REHASH');
        await op.waitForLine(/ 382 /, 8000).catch(() => '');
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not clear the leaf's Kill block: ${(err as Error).message}`);
      }
      leafKill = false;
    }
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, LEAF]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('xpc') });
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
  }, 180_000);

  /** Skip unless the hub and the leaf are up; a pool account. */
  async function twoServers(ctx: { skip: () => void }): Promise<{ account: string; password: string }> {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  /** An oper on the hub, one on the leaf and one on the slot; hub2 is not linked. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; slotOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const leafOp = (await createLeafOperClient(LEAF.host, LEAF.port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const slotOp = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotOp);
    return { hubOp, leafOp, slotOp };
  }

  /** The account's hold preference written to `on` (a throwaway login in no session). */
  async function holdPref(account: string, password: string, on: boolean): Promise<void> {
    const q = await createSaslBouncerClient(account, password, { nick: uniqueNick('xpq') });
    expect(on ? await bouncerEnableHold(q.client) : await bouncerDisableHold(q.client), `hold ${on ? 'on' : 'off'}`).toBe(true);
    if (on) {
      const left = (await bouncerInfo(q.client))?.sessionId;
      if (left) {
        q.client.send(`BOUNCER RESET ${left}`);
        await sleep(1000);
      }
    }
    try { q.client.send('QUIT'); q.client.close(); } catch { /* reset closed it */ }
    await sleep(1500);
  }

  /** A same-account oper on the leaf in no session: an AuthServ login (no
   * SASL, so no resume), then OPER. BOUNCER DISCONNECT names a session of
   * its own account and is an oper command. */
  async function leafAccountOper(account: string, password: string): Promise<RawSocketClient> {
    const L = await createRawSocketClient(LEAF.host, LEAF.port);
    clients.push(L);
    await L.capLs();
    L.capEnd();
    L.register(uniqueNick('xpl'));
    await L.waitForNumeric('001', 20_000);
    await sleep(500);
    L.send(`PRIVMSG AuthServ :AUTH ${account} ${password}`);
    await L.waitForParsedLine(m => m.command === 'NOTICE'
      && /recogni[sz]e you|now identified|authenticated/i.test(m.params[1] ?? ''), 15_000);
    await sleep(1000);
    L.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await L.waitForLine(/ 381 /, 8000);
    await sleep(500);
    return L;
  }

  /** P on the hub as `X` (hold on), then its socket drops: the hub holds a ghost. The session's id and the ghost's numeric. */
  async function heldOnHub(account: string, password: string, X: string, hubOp: RawSocketClient,
    gecos?: string): Promise<{ sess: string; ghost: string }> {
    const p = await saslLogin(account, password, X, PRIMARY_SERVER, gecos);
    await sleep(300);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    await sleep(1000);
    disconnectAbruptly(p);
    let st = '';
    for (let i = 0; i < 10 && !/HOLDING/.test(st); i++) st = await sessionState(hubOp, X);
    expect(st, 'the hub holds the session').toMatch(/HOLDING/);
    const ghost = (await check(hubOp, X))?.primary?.numeric ?? '';
    expect(ghost, "the hub's ghost").toMatch(NUMERIC);
    return { sess, ghost };
  }

  /** P on the hub as `X` (hold on), with `n` devices on the leaf, attached in that order. */
  async function liveWithLeafDevices(account: string, password: string, X: string, n: number):
    Promise<{ p: RawSocketClient; devices: RawSocketClient[]; sess: string }> {
    const p = await saslLogin(account, password, X, PRIMARY_SERVER);
    bouncers.push(p);
    await sleep(300);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const devices: RawSocketClient[] = [];
    for (let i = 0; i < n; i++) {
      const d = await saslLogin(account, password, uniqueNick('xpd'), LEAF);
      bouncers.push(d);
      devices.push(d);
      let live = 0;
      for (let j = 0; j < 10 && live !== i + 2; j++) {
        live = (await bouncerInfo(p))?.live ?? 0;
        if (live !== i + 2) await sleep(500);
      }
      expect(live, `device ${i + 1} attached on the leaf (live=${i + 2})`).toBe(i + 2);
      await sleep(1200);
    }
    return { p, devices, sess };
  }

  /** Both fork servers' counters against the roles of the account's connections, and no drift. */
  async function countersMatch(hubOp: RawSocketClient, leafOp: RawSocketClient, hubZ0: Counters,
    leafZ0: Counters, members: CountedMember[], when: string): Promise<void> {
    const hubWant = expectedCounters(hubZ0, HUB_NAME, members);
    expect.soft(await settledCounters(hubOp, hubWant), `the hub's counters ${when}`).toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, members);
    expect.soft(await settledCounters(leafOp, leafWant), `the leaf's counters ${when}`).toEqual(leafWant);
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  /** The slot counts the network's announced users as the hub does (no phantom of a face left on it). */
  async function slotAgrees(hubOp: RawSocketClient, slotOp: RawSocketClient, when: string): Promise<void> {
    let hub = -1;
    let slot = -2;
    for (let i = 0; i < 10 && hub !== slot; i++) {
      hub = (await readCounters(hubOp)).globalAnnounced;
      slot = (await readCounters(slotOp)).globalAnnounced;
      if (hub !== slot) await sleep(1000);
    }
    expect(slot, `the slot's global users ${when} (the hub's: ${hub})`).toBe(hub);
  }

  /** No record of `sess` on either fork server. */
  async function noRecords(hubOp: RawSocketClient, leafOp: RawSocketClient, sess: string, when: string): Promise<void> {
    let hub: string[] = [];
    let leaf: string[] = [];
    for (let i = 0; i < 6; i++) {
      hub = await sessionRows(hubOp, sess);
      leaf = await sessionRows(leafOp, sess);
      if (!hub.length && !leaf.length) break;
      await sleep(1000);
    }
    expect(hub, `the hub has no record of the session ${when}`).toEqual([]);
    expect(leaf, `the leaf has no record of the session ${when}`).toEqual([]);
  }

  /** The account's hold preference is 0 on both fork servers: a fresh login on each reads it off and starts no session. */
  async function holdOffBoth(account: string, password: string): Promise<void> {
    for (const [where, name] of [[PRIMARY_SERVER, 'hub'], [LEAF, 'leaf']] as const) {
      const r = await createSaslBouncerClient(account, password,
        { host: where.host, port: where.port, nick: uniqueNick('xph') });
      const info = await bouncerInfo(r.client);
      try { r.client.send('QUIT'); r.client.close(); } catch { /* gone */ }
      await sleep(500);
      expect(info?.hold, `the account's hold preference on the ${name}`).toBe('off');
      expect(info?.state, `a login on the ${name} starts no session`).toBe('none');
    }
  }

  /** The hub returned the end exactly once, toward the device its
   * promote handed the session to, and the leaf returned nothing (the
   * return is bounded: W3 12c-4 fix 1, M1). */
  async function returnedOnce(sess: string, name: string): Promise<void> {
    const parts = [`session ${sess} (${name})`, 'its holder now; returned to it'];
    expect((await waitUserLog(HUB_CONTAINER, [LEAF_NAME, ...parts])).length,
      'the hub returned the end to the device its promote handed the session to').toBeGreaterThan(0);
    await sleep(1500);
    expect(userLog(HUB_CONTAINER, [LEAF_NAME, ...parts]).length, 'the hub returned it once').toBe(1);
    expect(userLog(LEAF_CONTAINER, parts), 'the leaf returned nothing').toEqual([]);
  }

  /** The leaf dropped the returned end: its record keeps the old face for
   * the crossed promote (HOLD_OLD), whose primary is back toward the hub. */
  async function leafDroppedReturn(sess: string, name: string): Promise<void> {
    expect((await waitUserLog(LEAF_CONTAINER, [HUB_NAME, `session ${sess} (${name})`, DROPPED])).length,
      'the leaf dropped the returned end (its kept old face)').toBeGreaterThan(0);
  }

  /** Trigger (b)'s crossing (a session move): the hub exits its held ghost
   * by BX X right after the BX P, so the leaf's kept old face goes with it
   * and the leaf's copy is left with no primary. The returned end then ends
   * that copy there ("it ends here": nobody holds it) instead of being
   * dropped -- a second end of the same session, whose effects (the
   * hold preference 0, the BS X) are the hub's own (W3 12c-4 fix 1,
   * finding). Never returned again.
   *
   * INTERIM (W3 Task 12c-3 fix 2, N-2; register row 435, "In trigger (b)'s
   * session move the leaf ENDs its primaryless copy on the returned end"):
   * this pins today's outcome, not the design's (the design DROPs the
   * returned line at the device's server). Flip it to leafDroppedReturn()
   * if row 435 is ever changed to the design's DROP. */
  async function leafEndedItsPrimarylessCopy(sess: string, name: string): Promise<void> {
    expect((await waitUserLog(LEAF_CONTAINER, [`session ${sess}`, 'which already left here'])).length,
      'the leaf kept the old face when the BX P named the departed login').toBeGreaterThan(0);
    expect((await waitUserLog(LEAF_CONTAINER, [HUB_NAME, `session ${sess} (${name})`, 'it ends here'])).length,
      'the leaf ended its copy, left with no primary by the ghost\'s BX X (INTERIM, row 435)').toBeGreaterThan(0);
    expect(userLog(LEAF_CONTAINER, [HUB_NAME, `session ${sess} (${name})`, DROPPED]),
      'the leaf did not also drop it (INTERIM, row 435)').toEqual([]);
  }

  /** The hub did not drop the end and returned it to the leaf, which ended the session. */
  async function returnedAndEnded(sess: string, kind: Kind | 'R'): Promise<void> {
    const name = KIND_NAME[kind];
    expect(userLog(HUB_CONTAINER, [LEAF_NAME, `session ${sess} (${name})`, DROPPED]),
      'the hub did not drop the end').toEqual([]);
    await returnedOnce(sess, name);
    expect((await waitUserLog(LEAF_CONTAINER, [HUB_NAME, `session ${sess} (${name})`, 'it ends here'])).length,
      'the leaf, the holder now, ended the session').toBeGreaterThan(0);
  }

  /**
   * Design test 1 (trigger (b)): a leaf login attaches to the hub's held
   * ghost and ends the session at its 001. The hub's promote hands the
   * session to the login while its end is in flight (hub->leaf delayed
   * 1.5 s, so the BX P comes back late). D is a same-account oper on the
   * leaf's DISCONNECT, sent at the login's 001 (the attach strips a
   * device's own oper).
   */
  for (const kind of ['O', 'T', 'D'] as Kind[]) {
    it(`(b) a leaf login that attaches to the hub's held ghost ends the session at once (${kind}): the hub returns it, the leaf ends it`, async (ctx) => {
      const { account, password } = await twoServers(ctx);
      const { hubOp, leafOp, slotOp } = await opers();
      const L = kind === 'D' ? await leafAccountOper(account, password) : null;
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);
      const X = uniqueNick('xpb');
      const { sess } = await heldOnHub(account, password, X, hubOp);

      netemOn(1500, 'nefarious', 'nefarious2');
      let a: RawSocketClient;
      let reply = '';
      try {
        a = await saslLogin(account, password, uniqueNick('xpa'), LEAF);
        bouncers.push(a);
        const asker = L ?? a;
        const mK = asker.allParsedLines.length;
        sendEnd(asker, kind, sess);
        reply = await seen(asker, mK, r => ENDED_REPLY[kind].test(r) || / FAIL /.test(r));
        await sleep(5000);
      } finally {
        netemOffAll();
      }
      expect(reply, `the leaf took the ${KIND_NAME[kind]}`).toMatch(ENDED_REPLY[kind]);
      await returnedAndEnded(sess, kind);

      // The login, the session's primary when the leaf ended it, carries
      // on outside the session under an id of its own.
      expect(closedOrKilled(a!, 0), 'the login is not closed').toEqual([]);
      expect(await answers(a!, 'xpb-a'), 'the login answers').toBe(true);
      expect((await bouncerInfo(a!))?.state, 'the login is in no session').toBe('none');
      expect(await whoisServer(slotOp, X), 'the slot places X on the leaf').toBe(LEAF_NAME);
      const own = await clientSessionId(leafOp, X);
      expect(own, 'the login has an id of its own').not.toBe('');
      expect(own, "the login's id is not the ended session's").not.toBe(sess);
      if (L) {
        expect(closedOrKilled(L, 0), 'the oper that asked is not closed').toEqual([]);
        expect(await answers(L, 'xpb-l'), 'the oper answers').toBe(true);
      }
      await noRecords(hubOp, leafOp, sess, `after the ${KIND_NAME[kind]}`);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: LEAF_NAME }],
        `after the ${KIND_NAME[kind]}`);
      await slotAgrees(hubOp, slotOp, `after the ${KIND_NAME[kind]}`);
      if (kind !== 'D') await holdOffBoth(account, password);
    }, 180_000);
  }

  /**
   * Design test 2 (trigger (d)): J, a leaf client in no session, turns +b
   * and joins the hub's held ghost's session (the BX C session move), then
   * ends it at once. hub->leaf delayed 1.5 s.
   */
  for (const kind of ['O', 'T'] as Kind[]) {
    it(`(d) a leaf client's +b join of the hub's held ghost's session, ended at once (${kind}): the hub returns it, the leaf ends it`, async (ctx) => {
      const { account, password } = await twoServers(ctx);
      const { hubOp, leafOp, slotOp } = await opers();
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);
      await holdPref(account, password, false);
      const J = uniqueNick('xpj');
      const j = await saslLogin(account, password, J, LEAF);
      bouncers.push(j);
      await sleep(500);
      expect((await bouncerInfo(j))?.state, 'J is in no session').toBe('none');
      const X = uniqueNick('xpx');
      const { sess } = await heldOnHub(account, password, X, hubOp);

      netemOn(1500, 'nefarious', 'nefarious2');
      let joined = '';
      let reply = '';
      try {
        const mJ = j.allParsedLines.length;
        j.send(`MODE ${J} +b`);
        joined = await seen(j, mJ, r => / NOTE BOUNCER ALIAS_ATTACHED /.test(r) || / FAIL /.test(r), 10_000);
        const mK = j.allParsedLines.length;
        sendEnd(j, kind, sess);
        reply = await seen(j, mK, r => ENDED_REPLY[kind].test(r) || / FAIL /.test(r));
        await sleep(5000);
      } finally {
        netemOffAll();
      }
      expect(joined, "J joined the hub's held ghost's session").toMatch(/ALIAS_ATTACHED/);
      expect(reply, `the leaf took the ${KIND_NAME[kind]}`).toMatch(ENDED_REPLY[kind]);
      await returnedAndEnded(sess, kind);

      expect(closedOrKilled(j, 0), 'J is not closed').toEqual([]);
      expect(await answers(j, 'xpd-j'), 'J answers').toBe(true);
      expect((await bouncerInfo(j))?.state, 'J is in no session').toBe('none');
      expect(await whoisServer(slotOp, X), 'the slot places X (J now) on the leaf').toBe(LEAF_NAME);
      const own = await clientSessionId(leafOp, X);
      expect(own, 'J has an id of its own').not.toBe('');
      expect(own, "J's id is not the ended session's").not.toBe(sess);
      await noRecords(hubOp, leafOp, sess, `after the ${KIND_NAME[kind]}`);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: LEAF_NAME }],
        `after the ${KIND_NAME[kind]}`);
      await slotAgrees(hubOp, slotOp, `after the ${KIND_NAME[kind]}`);
      await holdOffBoth(account, password);
    }, 180_000);
  }

  /**
   * Design test 3 (trigger (a)): A, P's device on the leaf, ends the
   * session (D: a same-account oper on the leaf); P QUITs on the hub 200 ms
   * later, and the hub promotes A while the end is in flight (leaf->hub
   * delayed 1.5 s).
   */
  for (const kind of ['O', 'T', 'D'] as Kind[]) {
    it(`(a) a leaf device's end (${kind}) crosses the hub's promote of it when P quits: the hub returns it, the leaf ends it`, async (ctx) => {
      const { account, password } = await twoServers(ctx);
      const { hubOp, leafOp, slotOp } = await opers();
      const L = kind === 'D' ? await leafAccountOper(account, password) : null;
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);
      const X = uniqueNick('xpa');
      const { p, devices: [a], sess } = await liveWithLeafDevices(account, password, X, 1);

      netemOn(1500, 'nefarious2', 'nefarious');
      let reply = '';
      try {
        const asker = L ?? a;
        const mK = asker.allParsedLines.length;
        sendEnd(asker, kind, sess);
        await sleep(200);
        p.send('QUIT :w3t12c4 coincidence');
        reply = await seen(asker, mK, r => ENDED_REPLY[kind].test(r) || / FAIL /.test(r));
        await sleep(5000);
      } finally {
        netemOffAll();
      }
      bouncers.splice(bouncers.indexOf(p), 1);
      expect(reply, `the leaf took the ${KIND_NAME[kind]}`).toMatch(ENDED_REPLY[kind]);
      await returnedAndEnded(sess, kind);

      expect(closedOrKilled(a, 0), 'A is not closed').toEqual([]);
      expect(await answers(a, 'xpa-a'), 'A answers').toBe(true);
      expect((await bouncerInfo(a))?.state, 'A is in no session').toBe('none');
      expect(await whoisServer(slotOp, X), 'the slot places X (A now) on the leaf').toBe(LEAF_NAME);
      const own = await clientSessionId(leafOp, X);
      expect(own, 'A has an id of its own').not.toBe('');
      expect(own, "A's id is not the ended session's").not.toBe(sess);
      if (L) expect(await answers(L, 'xpa-l'), 'the oper that asked answers').toBe(true);
      await noRecords(hubOp, leafOp, sess, `after the ${KIND_NAME[kind]}`);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: LEAF_NAME }],
        `after the ${KIND_NAME[kind]}`);
      await slotAgrees(hubOp, slotOp, `after the ${KIND_NAME[kind]}`);
      if (kind !== 'D') await holdOffBoth(account, password);
    }, 180_000);
  }

  /**
   * Design test 4 (trigger (c)): E and A are P's devices on the leaf, E the
   * later to attach (the hub promotes E when P quits). A ends the
   * session (O) 200 ms before P's QUIT, leaf->hub delayed 1.5 s. The hub
   * returns the end; the leaf ends the session: E, its primary there,
   * carries on outside it; A, a device, ends with it.
   */
  it("(c) a leaf device's end crosses the hub's promote of another leaf device: that device carries on outside the session, the asker ends with it", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('xpc');
    // E attaches last, more than a second after A: its clock is the
    // latest the hub knows, so the hub promotes E. A device's attach
    // states its clock (BX U la=) and counts as told (since 2026-12-05),
    // so its message below, inside the quiet period, tells the hub
    // nothing: the attach order alone ranks the two.
    const { p, devices: [a, e], sess } = await liveWithLeafDevices(account, password, X, 2);
    e.send('PRIVMSG w3t12c4-nobody :activity');
    await sleep(1500);

    netemOn(1500, 'nefarious2', 'nefarious');
    const mA = a.allParsedLines.length;
    const mE = e.allParsedLines.length;
    let reply = '';
    try {
      sendEnd(a, 'O', sess);
      await sleep(200);
      p.send('QUIT :w3t12c4 coincidence');
      reply = await seen(a, mA, r => ENDED_REPLY.O.test(r) || / FAIL /.test(r));
      await sleep(5000);
    } finally {
      netemOffAll();
    }
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(reply, 'the leaf took the hold off').toMatch(ENDED_REPLY.O);
    await returnedAndEnded(sess, 'O');

    expect(await errorLine(a, mA, 6000), 'A, a device of the session, ended with it').toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(a), 1);
    expect(closedOrKilled(e, mE), 'E is not closed').toEqual([]);
    expect(await answers(e, 'xpc-e'), 'E answers').toBe(true);
    expect((await bouncerInfo(e))?.state, 'E is in no session').toBe('none');
    expect(await whoisServer(slotOp, X), 'the slot places X (E now) on the leaf').toBe(LEAF_NAME);
    const own = await clientSessionId(leafOp, X);
    expect(own, "E's id is not the ended session's").not.toBe(sess);
    await noRecords(hubOp, leafOp, sess, 'after the hold off');
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: LEAF_NAME }], 'after the hold off');
    await slotAgrees(hubOp, slotOp, 'after the hold off');
    await holdOffBoth(account, password);
  }, 180_000);

  /**
   * Design test 5 (R via ORESET, shape (a)): an oper on the leaf ORESETs
   * the session while P QUITs on the hub; the hub promotes one of the two
   * leaf devices. The hub returns the reset; the leaf ends it KILL-class:
   * every connection exits with the oper's reason.
   */
  it("an oper's ORESET on the leaf crosses the hub's promote when P quits: the hub returns it, every connection exits with the oper's reason", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('xpo');
    const { p, devices, sess } = await liveWithLeafDevices(account, password, X, 2);

    netemOn(1500, 'nefarious2', 'nefarious');
    const marks = devices.map(d => d.allParsedLines.length);
    const mO = leafOp.allParsedLines.length;
    let reply = '';
    try {
      leafOp.send(`BOUNCER ORESET ${account} ${sess}`);
      await sleep(200);
      p.send('QUIT :w3t12c4 coincidence');
      reply = await seen(leafOp, mO, r => / (NOTE|FAIL) BOUNCER /.test(r));
      await sleep(5000);
    } finally {
      netemOffAll();
    }
    bouncers.length = 0;
    expect(reply, 'the leaf took the ORESET').toMatch(/SESSION_RESET/);
    await returnedAndEnded(sess, 'R');
    for (let i = 0; i < devices.length; i++)
      expect(await errorLine(devices[i], marks[i], 6000), `leaf device ${i + 1} exits with the oper's reason`)
        .toMatch(/Bouncer session reset by oper/);
    expect(closedOrKilled(leafOp, mO), 'the oper is not closed').toEqual([]);
    expect(await nickGone(hubOp, X), 'X is gone from the hub').toBe(true);
    expect(await nickGone(leafOp, X), 'X is gone from the leaf').toBe(true);
    expect(await nickGone(slotOp, X), 'X is gone from the slot').toBe(true);
    await noRecords(hubOp, leafOp, sess, 'after the ORESET');
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [], 'after the ORESET');
    await slotAgrees(hubOp, slotOp, 'after the ORESET');
  }, 180_000);

  /**
   * Design test 6 (R via RESET with a survivor): E and A are P's devices on
   * the leaf, A the more recently active (the hub promotes A when P quits).
   * A RESETs the session and exits; P QUITs on the hub 200 ms later
   * (leaf->hub delayed 1.5 s). The hub promotes A, whose exit (BX X)
   * crosses that promote: before 12c-4 the hub's crossed path handed the
   * session to E, the survivor, and the reset was lost. Now the returned
   * reset is noted at the hub and ends the session there: E exits too.
   */
  it('a RESET by the device the hub promotes, with a surviving device: the noted reset ends the whole session, the survivor too', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('xpr');
    const { p, devices: [e, a], sess } = await liveWithLeafDevices(account, password, X, 2);
    // A's activity is the latest the hub knows: the hub promotes A (its
    // last message, told by BX U la=).
    a.send('PRIVMSG w3t12c4-nobody :activity');
    await sleep(1500);
    const since = new Date(Date.now() - 1000).toISOString();

    netemOn(1500, 'nefarious2', 'nefarious');
    const mA = a.allParsedLines.length;
    const mE = e.allParsedLines.length;
    try {
      a.send(`BOUNCER RESET ${sess}`);
      await sleep(200);
      p.send('QUIT :w3t12c4 coincidence');
      await sleep(6000);
    } finally {
      netemOffAll();
    }
    bouncers.length = 0;
    expect(await errorLine(a, mA, 6000), 'A, which asked, is reset').toMatch(/Bouncer session reset/);
    // The setup: the hub's promote went to A, whose exit had crossed it
    // (the leaf kept the old face when the BX P named A).
    expect((await waitUserLog(LEAF_CONTAINER, [`session ${sess}`, 'which already left here'])).length,
      "the hub's promote went to A, the exiting device").toBeGreaterThan(0);
    expect(userLog(HUB_CONTAINER, [`session ${sess}`, 'takes over']), 'the hub did not hand the session to E').toEqual([]);
    expect((await waitUserLog(HUB_CONTAINER, [`session ${sess}`, 'the end it asked for (reset), returned to it, ends the session'])).length,
      'the hub ended the session by the noted reset').toBeGreaterThan(0);
    await returnedOnce(sess, 'reset');
    await leafDroppedReturn(sess, 'reset');
    // INTERIM TRIPWIRE (W3 12c-4 fix 1, M4; register row "A KILL-class
    // end's devices on another server get the generic end text"): E is
    // exited by the hub's BX X, which carries no reason, so its own server
    // closes it with the generic text. Flip to the reset's reason if a
    // reason ever goes on the wire.
    expect(await errorLine(e, mE, 6000), 'E, the surviving device, exits with the session (INTERIM: the generic text)').toMatch(/Bouncer session ended/);
    expect(await nickGone(hubOp, X), 'X is gone from the hub').toBe(true);
    expect(await nickGone(leafOp, X), 'X is gone from the leaf').toBe(true);
    expect(await nickGone(slotOp, X), 'X is gone from the slot').toBe(true);
    // The face the slot held (A's, after the BX P) quit with the reset's reason.
    const slotQuits = await waitParsedServerLines(SLOT.container, since,
      ls => ls.some(l => / Q :Bouncer session reset$/.test(l)), 8000);
    expect(slotQuits.filter(l => / Q :/.test(l) && /Bouncer session/.test(l)),
      "the slot heard the face's QUIT with the reset's reason").toEqual(
      expect.arrayContaining([expect.stringMatching(/ Q :Bouncer session reset$/)]));
    await noRecords(hubOp, leafOp, sess, 'after the RESET');
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [], 'after the RESET');
    await slotAgrees(hubOp, slotOp, 'after the RESET');
  }, 180_000);

  /**
   * Design test 7 (trigger (b), O then QUIT): the leaf login that attaches
   * to the hub's held ghost turns hold off and quits at once. Its exit
   * crosses the hub's promote of it; the hub, which returned the end and
   * noted it, ends the session by it: the hold preference goes to 0.
   */
  it("(b) a leaf login turns hold off and quits at once: the hub's noted end ends the session and the hold preference goes to 0", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('xpq');
    const { sess } = await heldOnHub(account, password, X, hubOp);

    netemOn(1500, 'nefarious', 'nefarious2');
    try {
      const a = await saslLogin(account, password, uniqueNick('xpa'), LEAF);
      sendEnd(a, 'O', sess);
      a.send('QUIT :w3t12c4 gone at once');
      await sleep(5000);
      try { a.close(); } catch { /* closed */ }
    } finally {
      netemOffAll();
    }
    // The end the login asked for is applied: the hold preference is 0
    // on both servers (before 12c-4 the crossed promote ended the session
    // with a generic end, and the preference stayed on).
    expect(await nickGone(hubOp, X), 'X is gone from the hub').toBe(true);
    await holdOffBoth(account, password);
    await returnedOnce(sess, 'hold off');
    await leafEndedItsPrimarylessCopy(sess, 'hold off');
    expect((await waitUserLog(HUB_CONTAINER, [`session ${sess}`, 'the end it asked for (hold off), returned to it, ends the session'])).length,
      'the hub ended the session by the noted end').toBeGreaterThan(0);
    expect(await nickGone(leafOp, X), 'X is gone from the leaf').toBe(true);
    expect(await nickGone(slotOp, X), 'X is gone from the slot').toBe(true);
    await noRecords(hubOp, leafOp, sess, 'after the hold off and the quit');
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [], 'after the hold off and the quit');
    await slotAgrees(hubOp, slotOp, 'after the hold off and the quit');
  }, 180_000);

  /**
   * Design test 8 (trigger (b), a K-line with no survivor): the leaf login
   * that attaches to the hub's held ghost is K-lined on the leaf at once.
   * The leaf carries the ban (R) to the hub and exits the login; its exit
   * crosses the hub's promote of it. The hub's noted ban ends the session,
   * and the face the slot holds quits with the ban's reason.
   */
  it("(b) a K-line on the leaf of a login that attaches to the hub's held ghost: the noted ban ends the session, the slot hears the ban's reason", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('xpk');
    // A realname only this case's clients have: a Kill block by it, read
    // by a REHASH of the leaf alone, matches the leaf's login only.
    const gecos = `w3t12c4 ban ${uniqueNick('rn')}`;
    const { sess } = await heldOnHub(account, password, X, hubOp, gecos);
    leafKill = true;
    leafKillInclude(`Kill { realname = "${gecos}"; reason = "w3 t12c4 kline"; };\n`);
    const since = new Date(Date.now() - 1000).toISOString();

    netemOn(1500, 'nefarious', 'nefarious2');
    let banned = '';
    try {
      const a = await saslLogin(account, password, uniqueNick('xpa'), LEAF, gecos);
      const mA = a.allParsedLines.length;
      leafOp.send('REHASH');
      banned = await errorLine(a, mA, 8000);
      await sleep(5000);
      try { a.close(); } catch { /* closed */ }
    } finally {
      netemOffAll();
    }
    expect(banned, "the leaf's login was K-lined").toMatch(/K-lined/);
    const slotLines = await waitParsedServerLines(SLOT.container, since,
      ls => ls.some(l => / Q :(K-lined|Bouncer session ended)$/.test(l)), 10_000);
    expect(slotLines.filter(l => / Q :(K-lined|Bouncer session ended)$/.test(l)),
      "the slot heard the stale face's QUIT with the ban's reason").toEqual([expect.stringMatching(/ Q :K-lined$/)]);
    await returnedOnce(sess, 'reset');
    await leafEndedItsPrimarylessCopy(sess, 'reset');
    expect((await waitUserLog(HUB_CONTAINER, [`session ${sess}`, 'the end it asked for (reset), returned to it, ends the session'])).length,
      'the hub ended the session by the noted ban').toBeGreaterThan(0);
    expect(await nickGone(hubOp, X), 'X is gone from the hub').toBe(true);
    expect(await nickGone(leafOp, X), 'X is gone from the leaf').toBe(true);
    expect(await nickGone(slotOp, X), 'X is gone from the slot').toBe(true);
    await noRecords(hubOp, leafOp, sess, 'after the K-line');
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [], 'after the K-line');
    await slotAgrees(hubOp, slotOp, 'after the K-line');
  }, 180_000);
});
