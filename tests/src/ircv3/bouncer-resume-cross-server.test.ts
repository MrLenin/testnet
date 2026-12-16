import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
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
  disconnectAbruptly,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  SLOT,
  IRC_OPER,
  ircOper,
  restoreLinks,
  linkPresent,
  whoisServer,
  closedOrKilled,
  parsedServerLines,
  ownNick,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type CountedMember,
  type Counters,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress, whoisAccount } from '../helpers/webhook-post';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * BOUNCER RESUME by token (an oper command) of a session held on another
 * server is refused (W3 Task 11, Tier 2; R9), and a same-server RESUME no
 * longer writes freed memory (register row 346).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub.
 *
 * Cross-server: before Task 11 the leaf "resumed" the hub's held session by
 * broadcasting a BX P with 3-character numerics (bounce_initiate_transfer,
 * now deleted) and taking the record over as ACTIVE, while the hub kept its
 * held ghost: two primaries under one id. Now the leaf refuses with
 * `FAIL BOUNCER SESSION_REMOTE <sessid> :Session is held on <server>;
 * reconnect with SASL to attach`, and nothing changes anywhere (#6, #12:
 * the refusal exits nothing; B-2: no remote client is touched).
 *
 * Same server: bounce_attach exited the held ghost BEFORE it re-pointed the
 * record; with an empty roster the ghost's exit ended and freed the session,
 * and bounce_attach and the RESUME handler then wrote to it (the hub runs
 * under valgrind on the bed: an "Invalid write" in its log). Now the record
 * is re-pointed first, the ghost's exit finds it moved, and the resuming
 * client is the session's live primary.
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so hub2's container is
 * stopped while this file runs (started again at the end).
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const HUB_CONTAINER = 'nefarious';
const LEAF = leafAddress();

/** The hub's valgrind log (the file its PID 1 writes when the bed runs it
 * with NEFARIOUS_VALGRIND=1), or null when the hub is not under valgrind. */
function hubValgrindLog(): string | null {
  try {
    const cmd = execFileSync('docker', ['exec', HUB_CONTAINER, 'cat', '/proc/1/cmdline'],
      { encoding: 'utf8' });
    const arg = cmd.split('\0').find(a => a.startsWith('--log-file='));
    return arg ? arg.slice('--log-file='.length) : null;
  } catch {
    return null;
  }
}

/** The size in bytes of the hub's valgrind log now (a mark for valgrindErrorsSince()). */
function valgrindLogSize(log: string): number {
  const out = execFileSync('docker', ['exec', HUB_CONTAINER, 'stat', '-c', '%s', log], { encoding: 'utf8' });
  return parseInt(out.trim(), 10);
}

/** The memory errors valgrind wrote to `log` after byte `mark` (each with
 * its first stack lines): invalid reads, writes and frees, jumps, and a
 * terminating signal. */
function valgrindErrorsSince(log: string, mark: number): string[] {
  const r = spawnSync('docker', ['exec', HUB_CONTAINER, 'sh', '-c',
    'tail -c +"$2" "$1" | grep -E -A6 "Invalid (read|write|free)|Jump to the invalid|Process terminating" || true',
    'sh', log, String(mark + 1)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return (r.stdout ?? '').split('\n').filter(l => l.trim() !== '');
}

/**
 * A mark in the hub's valgrind log, or null (with a warning, once per case)
 * when the hub does not run under valgrind: then only the valgrind
 * assertions are skipped, never the case (W3 Task 11 fix 1, M-3).
 */
function valgrindMark(): { log: string; at: number } | null {
  const log = hubValgrindLog();
  if (!log) {
    console.warn('the hub does not run under valgrind (NEFARIOUS_VALGRIND=1): its memory-error assertions are skipped');
    return null;
  }
  return { log, at: valgrindLogSize(log) };
}

/** The memory errors valgrind wrote since `mark` ([] when there is no valgrind). */
function valgrindErrors(mark: { log: string; at: number } | null): string[] {
  return mark ? valgrindErrorsSince(mark.log, mark.at) : [];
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

/** CHECK -b's machine line for the record `nick` is in: [sessid, state, slot numeric] ([] when none). */
async function sessionLine(op: RawSocketClient, nick: string): Promise<string[]> {
  const line = (await check(op, nick))?.rawLines.find(l => /^BouncerSession::/.test(l.trim())) ?? '';
  return line ? line.trim().split(/\s+/).slice(1) : [];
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

/** Send `line` from `c`; the first line `done` accepts (8 s), or ''. */
async function reply(c: RawSocketClient, line: string, done: (raw: string) => boolean, ms = 8000): Promise<string> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(line);
  const deadline = Date.now() + ms;
  for (;;) {
    const m = c.allParsedLines.slice(mark).find(x => done(x.raw));
    if (m) return m.raw;
    if (Date.now() >= deadline) return '';
    await sleep(100);
  }
}

/** NAMES `chan` as `c` sees it: the member nicks (status prefixes stripped), lower case. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 10_000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .map(n => n.replace(/^[@%+~&!]+/, '').toLowerCase());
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

describe('bouncer: BOUNCER RESUME by token', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;

  beforeAll(() => {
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
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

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
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, LEAF]) {
        try {
          // A case can leave two sessions of the account (M-2's): a
          // RESET per pass, until a login finds none.
          for (let pass = 0; pass < 3; pass++) {
            const r = await createSaslBouncerClient(a.account, a.password,
              { host: where.host, port: where.port, nick: uniqueNick('rsc') });
            await bouncerDisableHold(r.client);
            const left = (await bouncerInfo(r.client))?.sessionId;
            if (left) {
              r.client.send(`BOUNCER RESET ${left}`);
              await sleep(1000);
            }
            try { r.client.send('QUIT'); } catch { /* reset closed it */ }
            r.client.close();
            await sleep(500);
            if (!left) break;
          }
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

  /** An oper on the hub and one on the leaf; hub2 is not linked. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const leafOp = (await createLeafOperClient(LEAF.host, LEAF.port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    return { hubOp, leafOp };
  }

  /** The account's hold preference off and no session left: a SASL login then starts none. */
  async function noSession(account: string, password: string): Promise<void> {
    const q = await createSaslBouncerClient(account, password, { nick: uniqueNick('rsq') });
    expect(await bouncerDisableHold(q.client), 'hold off').toBe(true);
    const left = (await bouncerInfo(q.client))?.sessionId;
    if (left) {
      q.client.send(`BOUNCER RESET ${left}`);
      await sleep(1000);
    }
    try { q.client.send('QUIT'); q.client.close(); } catch { /* reset closed it */ }
    await sleep(1500);
  }

  /**
   * P on the hub as `X`, a SASL login in no session, opers, takes a session
   * by BOUNCER TOKEN, gives up its oper (so its held ghost is no oper),
   * turns hold on, and drops: the hub holds the ghost. The token, the
   * session's id and the ghost's numeric.
   */
  async function tokenHeldOnHub(account: string, password: string, X: string, hubOp: RawSocketClient,
    leafOp: RawSocketClient, chan?: string): Promise<{ token: string; sess: string; ghost: string }> {
    const r = await createSaslBouncerClient(account, password, { nick: X });
    const p = r.client;
    expect(r.nick, 'P registered as X').toBe(X);
    expect((await bouncerInfo(p))?.state, 'P is in no session').toBe('none');
    p.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await p.waitForNumeric('381', 8000);
    const t = await reply(p, 'BOUNCER TOKEN', raw => / 781 /.test(raw) || / FAIL BOUNCER /.test(raw));
    const m = / 781 \S+ (\S+) :?(\S+)/.exec(t);
    expect(m, `BOUNCER TOKEN answered 781 (got ${t})`).not.toBeNull();
    const sess = m![1];
    const token = m![2];
    // -i too: a pool account may carry a stored +i from an earlier file, and
    // an invisible ghost is not in the NAMES a non-member is given.
    p.send(`MODE ${X} -oi`);
    await sleep(1000);
    if (chan) {
      p.clearRawBuffer();
      p.send(`JOIN ${chan}`);
      await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 10_000);
    }
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    expect((await bouncerInfo(p))?.sessionId, "P is the session's primary").toBe(sess);
    await sleep(1500);
    disconnectAbruptly(p);
    let st: string[] = [];
    for (let i = 0; i < 10 && st[1] !== 'HOLDING'; i++) {
      st = await sessionLine(hubOp, X);
      if (st[1] !== 'HOLDING') await sleep(500);
    }
    expect(st.slice(0, 2), 'the hub holds the session').toEqual([sess, 'HOLDING']);
    const ghost = (await check(hubOp, X))?.primary?.numeric ?? '';
    expect(ghost, "the hub's ghost").toMatch(NUMERIC);
    expect(st[2], "the hub's record names its ghost").toBe(ghost);
    let leafSt: string[] = [];
    for (let i = 0; i < 10 && leafSt[1] !== 'HOLDING'; i++) {
      leafSt = await sessionLine(leafOp, X);
      if (leafSt[1] !== 'HOLDING') await sleep(500);
    }
    expect(leafSt.slice(0, 2), "the leaf's copy is held too").toEqual([sess, 'HOLDING']);
    return { token, sess, ghost };
  }

  /** A same-account oper on `where` in no session: an AuthServ login (no
   * SASL, so no resume), checked by WHOIS 330, then OPER. */
  async function authServOper(account: string, password: string, where: { host: string; port: number },
    nick: string, whoisFrom: RawSocketClient): Promise<RawSocketClient> {
    const c = await createRawSocketClient(where.host, where.port);
    clients.push(c);
    await c.capLs();
    c.capEnd();
    c.register(nick);
    await c.waitForNumeric('001', 20_000);
    await sleep(500);
    c.send(`PRIVMSG AuthServ :AUTH ${account} ${password}`);
    await c.waitForParsedLine(m => m.command === 'NOTICE'
      && /recogni[sz]e you|now identified|authenticated/i.test(m.params[1] ?? ''), 15_000);
    let acct = '';
    for (let i = 0; i < 10 && acct.toLowerCase() !== account.toLowerCase(); i++) {
      acct = await whoisAccount(whoisFrom, nick);
      if (acct.toLowerCase() !== account.toLowerCase()) await sleep(500);
    }
    expect(acct.toLowerCase(), `${nick} is logged in (WHOIS 330)`).toBe(account.toLowerCase());
    c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await c.waitForLine(/ 381 /, 8000);
    await sleep(500);
    return c;
  }

  /** Both fork servers' counters against the roles of the account's
   * connections (`opers` of them opered), and no recount drift (#9). */
  async function countersMatch(hubOp: RawSocketClient, leafOp: RawSocketClient, hubZ0: Counters,
    leafZ0: Counters, members: CountedMember[], opered: number, when: string): Promise<void> {
    const hubWant = { ...expectedCounters(hubZ0, HUB_NAME, members), opers: hubZ0.opers + opered };
    expect.soft(await settledCounters(hubOp, hubWant), `the hub's counters ${when}`).toEqual(hubWant);
    const leafWant = { ...expectedCounters(leafZ0, LEAF_NAME, members), opers: leafZ0.opers + opered };
    expect.soft(await settledCounters(leafOp, leafWant), `the leaf's counters ${when}`).toEqual(leafWant);
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  /**
   * Plan Task 11 step 1: the session is held on the hub; a same-account
   * oper on the leaf (an AuthServ login, in no session) sends BOUNCER RESUME
   * with the session's token. The leaf refuses with the exact FAIL and
   * changes nothing: the hub's ghost stays where it is, both records stay
   * held under the ghost, the leaf sends no BX P and no BS A, and the
   * asker stays connected outside the session.
   */
  it('a RESUME on the leaf of a session the hub holds is refused with SESSION_REMOTE, and nothing changes', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('rsx');
    const Lnick = uniqueNick('rsl');

    await noSession(account, password);
    const { token, sess, ghost } = await tokenHeldOnHub(account, password, X, hubOp, leafOp);
    const L = await authServOper(account, password, LEAF, Lnick, leafOp);
    const lNum = (await check(leafOp, Lnick))?.rawLines.map(l => /^\s*Nick::\s*\S+\s+\(([A-Za-z0-9[\]]{5})\)/.exec(l)?.[1])
      .find(Boolean) ?? '';

    const vg = valgrindMark();
    const since = new Date().toISOString();
    const mL = L.allParsedLines.length;
    const got = await reply(L, `BOUNCER RESUME ${token}`,
      raw => / (FAIL|NOTE) BOUNCER /.test(raw));
    expect(got, 'the leaf refuses the RESUME: the session is held on the hub').toMatch(
      new RegExp(` FAIL BOUNCER SESSION_REMOTE ${reEscape(sess)} :Session is held on ${reEscape(HUB_NAME)}; reconnect with SASL to attach$`));

    // A fence from the leaf: every line the leaf sent the hub before it
    // has been parsed there once the hub's oper hears it.
    const fence = `rsfence-${Date.now()}`;
    hubOp.clearRawBuffer();
    L.send(`PRIVMSG ${ownNick(hubOp)} :${fence}`);
    await hubOp.waitForLine(new RegExp(fence), 10_000);
    const parsed = parsedServerLines('nefarious', since);
    expect(parsed.filter(l => / BX P /.test(l) && l.includes(sess)),
      'the leaf sent no BX P for the session').toEqual([]);
    expect(parsed.filter(l => l.includes(` BS A ${account} ${sess}`)),
      'the leaf sent no BS A for the session').toEqual([]);

    // Nothing changed: the ghost is on the hub, both records hold it.
    expect(await whoisServer(hubOp, X), "the hub's ghost is still X, on the hub").toBe(HUB_NAME);
    expect(await sessionLine(hubOp, X), "the hub's record still holds its ghost").toEqual([sess, 'HOLDING', ghost]);
    expect((await sessionLine(leafOp, X)).slice(0, 2), "the leaf's copy is still held").toEqual([sess, 'HOLDING']);
    expect(await sessionRows(leafOp, sess), 'the leaf still has one record of the session').toHaveLength(1);
    expect(await sessionRows(hubOp, sess), 'the hub still has one record of the session').toHaveLength(1);

    // The asker stays connected, outside the session.
    expect(closedOrKilled(L, mL), 'L stays connected').toEqual([]);
    expect(await answers(L, 'rs-l'), 'L answers').toBe(true);
    const lSess = (await check(leafOp, Lnick))?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
    expect(lSess, 'L does not carry the session id').not.toContain(sess);
    expect(lNum, "L's numeric").toMatch(NUMERIC);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'held', home: HUB_NAME }, { role: 'live', home: LEAF_NAME }], 1, 'after the refusal');
    expect(valgrindErrors(vg), 'no memory error on the hub').toEqual([]);
  }, 240_000);

  /**
   * Plan Task 11 step 4's second case; register row 346: the session is
   * held on the hub with no device (an empty roster); a same-account oper
   * on the hub (an AuthServ login, in no session) sends BOUNCER RESUME with
   * the session's token. It resumes: NOTE SESSION_RESUMED, BOUNCER INFO
   * active, CHECK shows the record ACTIVE under the resuming client on the
   * hub and, once the BS A arrives, on the leaf; the ghost is gone. The hub
   * (under valgrind) reports no memory error: before the fix the ghost's
   * exit freed the record and bounce_attach wrote to it.
   */
  it('a RESUME on the hub of a session the hub holds with no device resumes it, and writes no freed memory', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    const X = uniqueNick('rsx');
    const Nnick = uniqueNick('rsn');

    await noSession(account, password);
    const { token, sess } = await tokenHeldOnHub(account, password, X, hubOp, leafOp);
    const N = await authServOper(account, password, PRIMARY_SERVER, Nnick, hubOp);
    const nNum = (await check(hubOp, Nnick))?.rawLines.map(l => /^\s*Nick::\s*\S+\s+\(([A-Za-z0-9[\]]{5})\)/.exec(l)?.[1])
      .find(Boolean) ?? '';
    expect(nNum, "N's numeric").toMatch(NUMERIC);

    const vg = valgrindMark();
    const since = new Date().toISOString();
    const mN = N.allParsedLines.length;
    const got = await reply(N, `BOUNCER RESUME ${token}`, raw => / (FAIL|NOTE) BOUNCER /.test(raw));
    expect(got, 'the hub resumes the session for N').toMatch(
      new RegExp(` NOTE BOUNCER SESSION_RESUMED ${reEscape(sess)} :Session resumed$`));
    await sleep(2000);
    expect(valgrindErrors(vg), 'no memory error on the hub (register row 346)').toEqual([]);

    const info = await bouncerInfo(N);
    expect(info?.state, "N's session is active").toBe('active');
    expect(info?.sessionId, "N is in the token's session").toBe(sess);
    expect(closedOrKilled(N, mN), 'N stays connected').toEqual([]);
    expect(await answers(N, 'rs-n'), 'N answers').toBe(true);

    // The record is N's on the hub; the ghost is gone everywhere.
    expect(await sessionLine(hubOp, Nnick), "the hub's record: ACTIVE under N").toEqual([sess, 'ACTIVE', nNum]);
    let gone = false;
    for (let i = 0; i < 20 && !gone; i++) {
      gone = (await whoisServer(hubOp, X)) === null && (await whoisServer(leafOp, X)) === null;
      if (!gone) await sleep(500);
    }
    expect(gone, 'the ghost X is gone from the hub and the leaf').toBe(true);
    expect(await sessionRows(hubOp, sess), 'the hub has one record of the session').toHaveLength(1);

    // The leaf follows (BS A): its copy is ACTIVE under N.
    let leafSt: string[] = [];
    for (let i = 0; i < 20 && !(leafSt[1] === 'ACTIVE' && leafSt[2] === nNum); i++) {
      leafSt = await sessionLine(leafOp, Nnick);
      if (!(leafSt[1] === 'ACTIVE' && leafSt[2] === nNum)) await sleep(500);
    }
    expect(leafSt, "the leaf's copy: ACTIVE under N").toEqual([sess, 'ACTIVE', nNum]);
    expect(await sessionRows(leafOp, sess), 'the leaf has one record of the session').toHaveLength(1);

    // The hub announced N (BS A) before its ghost's QUIT, so the leaf's copy
    // named N when the QUIT came and the leaf did not end it (it would have
    // sent the hub a BS X). A fence from the leaf: every line it sent the
    // hub before it has been parsed there once the hub's oper hears it.
    const fence = `rsfence-${Date.now()}`;
    hubOp.clearRawBuffer();
    leafOp.send(`PRIVMSG ${ownNick(hubOp)} :${fence}`);
    await hubOp.waitForLine(new RegExp(fence), 10_000);
    expect(parsedServerLines('nefarious', since).filter(l => l.includes(` BS X ${account} ${sess}`)),
      'the leaf did not end its copy on the ghost\'s QUIT (no BS X to the hub)').toEqual([]);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 1, 'after the resume');
    expect(valgrindErrors(vg), 'still no memory error on the hub').toEqual([]);
  }, 240_000);

  /**
   * Ruling W3-T11-f1c: the held ghost is in a channel. The attach would move
   * its membership to the resuming client on the hub only -- the leaf and
   * the slot would never learn of it -- so the RESUME is refused before any
   * change, with the exact FAIL. The ghost stays in the channel on every
   * server, the record stays held under it, and the asker stays outside.
   */
  it('a RESUME of a session the hub holds in a channel is refused with SESSION_HAS_CHANNELS, and nothing changes', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('rsx');
    const Nnick = uniqueNick('rsn');
    const chan = `#w3rs-${uniqueNick('c').slice(-6)}`;
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);

    await noSession(account, password);
    const { token, sess, ghost } = await tokenHeldOnHub(account, password, X, hubOp, leafOp, chan);
    const N = await authServOper(account, password, PRIMARY_SERVER, Nnick, hubOp);

    const vg = valgrindMark();
    const since = new Date().toISOString();
    const mN = N.allParsedLines.length;
    const got = await reply(N, `BOUNCER RESUME ${token}`, raw => / (FAIL|NOTE) BOUNCER /.test(raw));
    expect(got, 'the hub refuses the RESUME: the held ghost is in a channel').toMatch(
      new RegExp(` FAIL BOUNCER SESSION_HAS_CHANNELS ${reEscape(sess)} :Session is held in channels; reconnect with SASL to attach$`));
    await sleep(1500);

    // Nothing changed: the ghost holds the session and its channel on
    // every server; N is in neither.
    expect(await sessionLine(hubOp, X), "the hub's record still holds its ghost").toEqual([sess, 'HOLDING', ghost]);
    expect((await sessionLine(leafOp, X)).slice(0, 2), "the leaf's copy is still held").toEqual([sess, 'HOLDING']);
    for (const [op, where] of [[hubOp, 'hub'], [leafOp, 'leaf'], [slotObs, 'slot']] as const) {
      const members = await names(op, chan);
      expect(members, `the ${where}'s NAMES ${chan} lists the ghost X`).toContain(X.toLowerCase());
      expect(members, `the ${where}'s NAMES ${chan} does not list N`).not.toContain(Nnick.toLowerCase());
    }
    expect(parsedServerLines('nefarious', since).filter(l => / BX P | BS A /.test(l) && l.includes(sess)),
      'no BX P or BS A of the session went out').toEqual([]);
    expect(closedOrKilled(N, mN), 'N stays connected').toEqual([]);
    expect((await bouncerInfo(N))?.state, "the account's session is still held").toBe('holding');
    const nSess = (await check(hubOp, Nnick))?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
    expect(nSess, 'N does not carry the session id').not.toContain(sess);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
    expect(valgrindErrors(vg), 'no memory error on the hub').toEqual([]);
  }, 240_000);

  /**
   * M-2 (W3 Task 11 fix 1): a client that already belongs to a session
   * cannot RESUME another. N, a same-account oper on the hub, takes a
   * session of its own by BOUNCER TOKEN (it is that session's primary),
   * then sends BOUNCER RESUME with the token of the session the hub holds
   * for P: refused before any change, with the exact FAIL. Before the fix
   * N became the primary of both sessions.
   */
  it('a RESUME from a client that is already a session\'s primary is refused with SESSION_CONFLICT, and nothing changes', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('rsx');
    const Nnick = uniqueNick('rsn');

    await noSession(account, password);
    const { token, sess, ghost } = await tokenHeldOnHub(account, password, X, hubOp, leafOp);
    const N = await authServOper(account, password, PRIMARY_SERVER, Nnick, hubOp);
    const t = await reply(N, 'BOUNCER TOKEN', raw => / 781 /.test(raw) || / FAIL BOUNCER /.test(raw));
    const own = / 781 \S+ (\S+) :?\S+/.exec(t)?.[1] ?? '';
    expect(own, `N's own session (BOUNCER TOKEN answered ${t})`).not.toBe('');
    expect(own, "N's session is not P's").not.toBe(sess);
    await sleep(1500);

    const mN = N.allParsedLines.length;
    const got = await reply(N, `BOUNCER RESUME ${token}`, raw => / (FAIL|NOTE) BOUNCER /.test(raw));
    expect(got, "the hub refuses: N already belongs to a session").toMatch(
      new RegExp(` FAIL BOUNCER SESSION_CONFLICT ${reEscape(sess)} :This connection already belongs to a session$`));
    await sleep(1500);
    expect(await sessionLine(hubOp, X), "P's session is still held by its ghost").toEqual([sess, 'HOLDING', ghost]);
    expect((await sessionLine(hubOp, Nnick)).slice(0, 2), "N is still its own session's live primary").toEqual([own, 'ACTIVE']);
    expect(closedOrKilled(N, mN), 'N stays connected').toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);
});
