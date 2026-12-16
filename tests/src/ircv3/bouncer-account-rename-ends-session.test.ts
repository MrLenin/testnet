import { describe, it, expect, afterEach } from 'vitest';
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
  isSecondaryServerAvailable,
  runCheck,
  ircOper,
  whoisServer,
  closedOrKilled,
  lastNick,
  type CheckBouncerState,
  type IRCMessage,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress, whoisAccount } from '../helpers/webhook-post';
import { linkFakeServer } from '../helpers/fake-server.js';

/**
 * A rename of an account by services ends that account's bouncer session
 * (nefarious2 #323).
 *
 * Services rename a logged-in user with "AC <user> M <new name>", sent
 * from their own server. A user's own server sends the same line when the
 * user re-authenticates to another account; the two are told apart by the
 * line's source: a rename comes from a server that is not the user's own
 * (ms_account(), ircd/m_account.c).
 *
 * A session is filed under the account it was made with and found through
 * its members' current account. A renamed primary was therefore lost to its
 * own session: the session stayed listed under the old name, its devices
 * kept the old name, and a held ghost stayed in its channels with nothing
 * left to revive it. Now the session ends on the primary's server, under
 * the name it was filed under:
 *  - its devices are disconnected, on every server;
 *  - a live primary carries on under the new name, in no session;
 *  - a held ghost quits with "Session ended: its account was renamed";
 *  - a later login under the new name finds no session and starts one.
 *
 * How the rename is made here. The bed's X3 cannot make one: with the
 * Keycloak backend its RENAME is refused, and it would send no AC M with
 * its sync log off. So a fake P10 server (helpers/fake-server.ts) links to
 * the hub and sends the line X3's RENAME sends, "AC <numeric> M <name>"
 * with no timestamp and no id, then leaves. It is a server other than the
 * user's own, which is all the rule asks. Nothing durable is renamed: X3
 * and Keycloak keep the account under its old name, and only the network's
 * view of the one connection changes, until that connection closes. So no
 * rename back is needed, and a pool account can be used.
 *
 * The watchers negotiate chghost. A hidden host carries the account name,
 * so the rename changes the user's host, and a client without chghost is
 * shown a host change as a quit and a join (HIDDEN_HOST_QUIT). With it, a
 * QUIT of the user is a real one. They also negotiate account-notify: its
 * ACCOUNT line is what the cases wait for.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const same = (a: string | undefined, b: string): boolean => (a ?? '').toLowerCase() === b.toLowerCase();

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;
const HUB_CONTAINER = 'nefarious';
/** BOUNCE_RENAME_END_REASON (include/bouncer_session.h): a held ghost's quit. */
const RENAME_QUIT = 'Session ended: its account was renamed';

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function tryCheck(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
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

/** The numeric CHECK prints for `nick` itself ("Nick:: <nick> (<YYXXX>)"), or ''. */
async function numericOf(op: RawSocketClient, nick: string): Promise<string> {
  const st = await tryCheck(op, nick);
  const line = st?.rawLines.find(l => /^\s*Nick::/.test(l)) ?? '';
  return /\(([A-Za-z0-9[\]]{5})\)/.exec(line)?.[1] ?? '';
}

/** The session id CHECK shows for the client `nick` itself ('' when none). */
async function clientSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await tryCheck(op, nick);
  const line = st?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/** The first line `c` got after line `mark` that `pred` accepts, waiting up to `ms`; null when none came. */
async function lineAfter(c: RawSocketClient, mark: number, pred: (m: IRCMessage) => boolean,
  ms: number): Promise<IRCMessage | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = c.allParsedLines.slice(mark).find(pred);
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(100);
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

/** The lines of a server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: string, parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server (780, up to its 782). */
async function allSessionRows(op: RawSocketClient): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  return rows;
}

/** The rows that name the session `sessid`. */
async function sessionRows(op: RawSocketClient, sessid: string): Promise<string[]> {
  return (await allSessionRows(op)).filter(r => r.includes(` ${sessid} `));
}

/** The rows of the account `account` ("780 <me> <account> <sessid> ..."). */
async function accountRows(op: RawSocketClient, account: string): Promise<string[]> {
  const re = new RegExp(` 780 \\S+ ${reEscape(account)} `, 'i');
  return (await allSessionRows(op)).filter(r => re.test(r));
}

/** sessionRows() until it is empty (up to ~6 s); the last read. */
async function sessionRowsGone(op: RawSocketClient, sessid: string): Promise<string[]> {
  let rows = await sessionRows(op, sessid);
  for (let i = 0; i < 4 && rows.length > 0; i++) {
    await sleep(1500);
    rows = await sessionRows(op, sessid);
  }
  return rows;
}

/** NAMES `chan` as `c` sees it: the member nicks, without their status prefixes. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .map(t => t.replace(/^[~&@%+]+/, '').toLowerCase())
    .sort();
}

/** names() until `nick` is listed (up to ~8 s). */
async function memberSeen(c: RawSocketClient, chan: string, nick: string): Promise<boolean> {
  for (let i = 0; i < 8; i++) {
    if ((await names(c, chan)).includes(nick.toLowerCase())) return true;
    await sleep(1000);
  }
  return false;
}

/** WHOIS's account for `nick` on `op`'s server, asked until it reads `want` (up to ~8 s); the last answer. */
async function accountUntil(op: RawSocketClient, nick: string, want: string): Promise<string> {
  let now = '';
  for (let i = 0; i < 8; i++) {
    now = await whoisAccount(op, nick);
    if (same(now, want)) return now;
    await sleep(1000);
  }
  return now;
}

/**
 * A client on `host`:`port` that joined `chan`, with chghost and
 * account-notify (see the file comment for why it needs both).
 */
async function watcher(chan: string, host = PRIMARY_SERVER.host, port = PRIMARY_SERVER.port): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  const { ack } = await c.capReq(['chghost', 'account-notify']);
  expect([...ack].sort(), `setup: the watcher on ${host}:${port} has chghost and account-notify`)
    .toEqual(['account-notify', 'chghost']);
  c.capEnd();
  c.register(uniqueNick('rnw'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  return c;
}

/** The QUIT, PART and NICK lines of `nick` that `c` got after line `mark` and before the PRIVMSG `marker`. */
function leftBefore(c: RawSocketClient, mark: number, nick: string, marker: string): string[] {
  const lines = c.allParsedLines;
  const out: string[] = [];
  for (let i = mark; i < lines.length; i++) {
    const m = lines[i];
    if (m.command === 'PRIVMSG' && (m.params[m.params.length - 1] ?? '') === marker) break;
    if (['QUIT', 'PART', 'NICK'].includes(m.command) && same(m.source?.nick, nick)) out.push(m.raw);
  }
  return out;
}

/** A name no account has: the new name of a rename that nobody logs in under afterwards. */
function unusedName(): string {
  return `rn${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * The rename, as services make it: a server that is not the user's own
 * sends "AC <numeric> M <new name>" (X3's irc_rename() form: no timestamp,
 * no id). The fake server links to the hub, sends the line and leaves;
 * returns once the hub has handled it (a PING it answered after it).
 */
async function servicesRename(numeric: string, newName: string): Promise<void> {
  const fake = await linkFakeServer();
  try {
    fake.send(`${fake.numeric} AC ${numeric} M ${newName}`);
    await fake.roundTrip();
  } finally {
    await fake.squit('account rename test: done');
  }
}

describe('bouncer: a rename of the account by services ends its session', () => {
  /** Closed at the end of a case. */
  const clients: RawSocketClient[] = [];
  /** Hold turned off first, then closed: connections logged in to a pool account. */
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: string[] = [];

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
    // A case that failed half way may leave a session behind (a held
    // ghost, or one whose primary was renamed away from it): an oper ends
    // whatever the accounts still have.
    if (accounts.length) {
      try {
        const op = await ircOper();
        for (const account of accounts) {
          for (let i = 0; i < 3; i++) {
            op.clearRawBuffer();
            op.send(`BOUNCER ORESET ${account}`);
            const r = await op.waitForParsedLine(
              m => (m.command === 'NOTE' || m.command === 'FAIL') && m.params[0] === 'BOUNCER', 8000)
              .catch(() => null);
            if (!r || r.command === 'FAIL') break;   // NO_SUCH_SESSION: nothing left
          }
        }
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not end leftover sessions: ${(err as Error).message}`);
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 120_000);

  /** A pool account, given back (and left with no session) after the case. */
  async function pooled(): Promise<{ account: string; password: string; fromPool: boolean }> {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push(acc.account);
    return acc;
  }

  /** The primary: a SASL login on the hub as `nick`, hold on, in `chan`; its session's id. */
  async function primaryOnHub(account: string, password: string, nick: string, chan: string):
    Promise<{ p: RawSocketClient; sess: string }> {
    const rp = await createSaslBouncerClient(account, password, { nick });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'setup: the primary registered under its own nick').toBe(nick);
    expect(await bouncerEnableHold(p), 'setup: hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "setup: the session's id").not.toBe('');
    return { p, sess };
  }

  /** After the rename the connection is under the new name: closed at the end, its hold preference left alone. */
  function renamedAway(p: RawSocketClient): void {
    const i = bouncers.indexOf(p);
    if (i >= 0) bouncers.splice(i, 1);
    clients.push(p);
  }

  // Before the change: the device on the leaf stays connected (the first
  // expectation fails) and the session stays listed, under the old name,
  // on both servers.
  it('the device on the other server is disconnected; the primary stays, under the new account, and no channel sees it leave', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
      return;
    }
    const acc = await pooled();
    const leaf = leafAddress();
    const hubOp = await ircOper();
    clients.push(hubOp);
    const leafOp = (await createLeafOperClient(leaf.host, leaf.port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const chan = uniqueChannel('rn');
    const X = uniqueNick('rnp');
    const newName = unusedName();

    const { p, sess } = await primaryOnHub(acc.account, acc.password, X, chan);
    const ra = await createSaslBouncerClient(acc.account, acc.password,
      { host: leaf.host, port: leaf.port, nick: uniqueNick('rnd') });
    const a = ra.client;
    bouncers.push(a);
    expect(ra.nick, "setup: the leaf login attached as a device (it has the primary's nick)").toBe(X);
    let live = 0;
    for (let i = 0; i < 10 && live !== 2; i++) {
      live = (await bouncerInfo(p))?.live ?? 0;
      if (live !== 2) await sleep(500);
    }
    expect(live, 'setup: the session has two connections').toBe(2);

    const wHub = await watcher(chan);
    clients.push(wHub);
    const wLeaf = await watcher(chan, leaf.host, leaf.port);
    clients.push(wLeaf);
    expect(await memberSeen(wHub, chan, X), 'setup: the hub watcher shares the channel with the user').toBe(true);
    expect(await memberSeen(wLeaf, chan, X), 'setup: the leaf watcher shares the channel with the user').toBe(true);
    expect((await sessionRows(leafOp, sess)).length, 'setup: the leaf has the session').toBeGreaterThan(0);
    const pNum = await numericOf(hubOp, X);
    expect(pNum, "setup: the primary's numeric").toMatch(NUMERIC);

    const mP = p.allParsedLines.length;
    const mA = a.allParsedLines.length;
    const mH = wHub.allParsedLines.length;
    const mL = wLeaf.allParsedLines.length;
    await servicesRename(pNum, newName);

    // Both servers applied the rename: their watchers are told the new account.
    const told = (m: IRCMessage): boolean =>
      m.command === 'ACCOUNT' && same(m.source?.nick, X) && same(m.params[0], newName);
    expect(await lineAfter(wHub, mH, told, 10_000), 'the hub watcher is told the new account').not.toBeNull();
    expect(await lineAfter(wLeaf, mL, told, 10_000), 'the leaf watcher is told the new account').not.toBeNull();

    // The device is disconnected.
    const err = await lineAfter(a, mA, m => m.command === 'ERROR', 8000);
    expect(err, 'the device on the leaf is disconnected').not.toBeNull();
    expect.soft(err?.raw ?? '', 'and is told its session ended').toMatch(/Bouncer session ended|its account was renamed/);
    expect(await answers(a, 'rn-device-gone'), 'the device no longer answers').toBe(false);
    bouncers.splice(bouncers.indexOf(a), 1);
    a.close();
    renamedAway(p);

    // The primary is still there, and still in its channel: it says so
    // itself. What it says is the marker: everything the rename made the
    // servers send to the watchers came before it.
    const marker = `rn-still-here-${Math.random().toString(36).slice(2, 8)}`;
    p.send(`PRIVMSG ${chan} :${marker}`);
    const said = (m: IRCMessage): boolean =>
      m.command === 'PRIVMSG' && (m.params[m.params.length - 1] ?? '') === marker;
    const atHub = await lineAfter(wHub, mH, said, 10_000);
    const atLeaf = await lineAfter(wLeaf, mL, said, 10_000);
    expect(atHub?.source?.nick, 'the primary still speaks in its channel, under its nick (hub watcher)').toBe(X);
    expect(atLeaf?.source?.nick, 'the primary still speaks in its channel, under its nick (leaf watcher)').toBe(X);
    expect(leftBefore(wHub, mH, X, marker), 'the hub watcher saw no QUIT, PART or NICK of the user').toEqual([]);
    expect(leftBefore(wLeaf, mL, X, marker), 'the leaf watcher saw no QUIT, PART or NICK of the user').toEqual([]);

    expect(closedOrKilled(p, mP), 'the primary was not disconnected').toEqual([]);
    expect(await answers(p, 'rn-primary-here'), 'the primary answers').toBe(true);
    expect(lastNick(p), 'the primary keeps its nick').toBe(X);
    expect(await names(wHub, chan), 'the primary is still a member of its channel (hub)').toContain(X.toLowerCase());
    expect(await names(wLeaf, chan), 'the primary is still a member of its channel (leaf)').toContain(X.toLowerCase());
    expect(await accountUntil(hubOp, X, newName), 'WHOIS on the hub shows the new account').toBe(newName);
    expect(await accountUntil(leafOp, X, newName), 'WHOIS on the leaf shows the new account').toBe(newName);

    // The session ended, everywhere, and the primary is in none.
    expect(await sessionRowsGone(hubOp, sess), 'the hub has no record of the session').toEqual([]);
    expect(await sessionRowsGone(leafOp, sess), 'the leaf has no record of the session').toEqual([]);
    expect(await accountRows(hubOp, newName), 'the hub has no session under the new name').toEqual([]);
    expect(await accountRows(leafOp, newName), 'the leaf has no session under the new name').toEqual([]);
    expect((await bouncerInfo(p))?.state, 'the primary is in no session').toBe('none');
    expect.soft(userLog(HUB_CONTAINER, [`services renamed ${acc.account} to ${newName}`, `session ${sess} of ${X} ends`]).length,
      "the hub's user log names the rename as the session's end").toBeGreaterThan(0);
  }, 150_000);

  // The new name here is a second pool account's, so that somebody can log
  // in under it. Before the change the last two parts read the same (the
  // old session stayed under the old name and the login made a new one):
  // what fails there is "the session ended with the rename". On a build
  // that moved the session to the new name instead of ending it, the login
  // is refused (another Keycloak user's session) or comes up as a device of
  // the renamed primary.
  it('a later login under the new name is taken and starts a session of its own, outside the ended session and its channels', async (ctx) => {
    const acc = await pooled();
    const other = await pooled();
    if (!other.fromPool) {
      console.warn('SKIPPED: needs a second pool account for the new name');
      ctx.skip();
      return;
    }
    const hubOp = await ircOper();
    clients.push(hubOp);
    const chan = uniqueChannel('rn');
    const X = uniqueNick('rnp');
    const N = uniqueNick('rnn');

    const { p, sess } = await primaryOnHub(acc.account, acc.password, X, chan);
    const pNum = await numericOf(hubOp, X);
    expect(pNum, "setup: the primary's numeric").toMatch(NUMERIC);
    const mP = p.allParsedLines.length;
    await servicesRename(pNum, other.account);
    expect(await accountUntil(hubOp, X, other.account), 'setup: the hub shows the primary under the new name')
      .toBe(other.account);
    renamedAway(p);
    expect(await sessionRowsGone(hubOp, sess), 'the session ended with the rename').toEqual([]);

    // The login under the new name.
    let refusal = '';
    let l: RawSocketClient | null = null;
    let lNick = '';
    try {
      const rl = await createSaslBouncerClient(other.account, other.password, { nick: N });
      l = rl.client;
      lNick = rl.nick;
      bouncers.push(l);
    } catch (e) {
      refusal = (e as Error).message;
    }
    expect(refusal, 'the login under the new name is taken').toBe('');
    if (!l) return;
    expect(lNick, "it registers under its own nick, not the renamed primary's").toBe(N);
    expect(await bouncerEnableHold(l), 'hold on for the login').toBe(true);
    const info = await bouncerInfo(l);
    expect(info?.state, 'the login is in a session').toBe('active');
    const newSess = info?.sessionId ?? '';
    expect(newSess, "the new session's id").not.toBe('');
    expect(newSess, 'it is not the ended session').not.toBe(sess);

    // Not in the ended session's channel: the server sent it no JOIN of
    // it (the PING's answer comes after everything the login was sent).
    expect(await answers(l, 'rn-login-settled'), 'the login answers').toBe(true);
    expect(l.allParsedLines.filter(m => m.command === 'JOIN' && same(m.params[0], chan)).map(m => m.raw),
      "the login was not put into the ended session's channel").toEqual([]);
    const members = await names(p, chan);
    expect(members, 'the renamed primary is still in its channel').toContain(X.toLowerCase());
    expect(members, 'the login is not a member of it').not.toContain(N.toLowerCase());
    expect(lastNick(l), 'the login keeps its own nick').toBe(N);

    // One session under the new name, the login's; the renamed primary is
    // not in it, and was not disturbed.
    const rows = await accountRows(hubOp, other.account);
    expect(rows, 'the new name has one session').toHaveLength(1);
    expect(rows[0] ?? '', "and it is the login's").toContain(` ${newSess} `);
    expect.soft(await clientSessionId(hubOp, X), "the renamed primary does not carry the new session's id").not.toBe(newSess);
    expect(closedOrKilled(p, mP), 'the renamed primary was not disconnected').toEqual([]);
    expect(await answers(p, 'rn-primary-here'), 'the renamed primary answers').toBe(true);
    expect(lastNick(p), 'the renamed primary keeps its nick').toBe(X);
  }, 150_000);

  // Before the change: the ghost stays in the channel (no QUIT comes) and
  // the session stays listed as holding under the old name, with nothing
  // that could ever revive it.
  it('a held session: the ghost quits, and the channel is told the account was renamed', async () => {
    const acc = await pooled();
    const hubOp = await ircOper();
    clients.push(hubOp);
    const chan = uniqueChannel('rn');
    const X = uniqueNick('rnp');
    const newName = unusedName();

    const { p, sess } = await primaryOnHub(acc.account, acc.password, X, chan);
    const w = await watcher(chan);
    clients.push(w);
    expect(await memberSeen(w, chan, X), 'setup: the watcher shares the channel with the user').toBe(true);
    // A second watcher on the leaf, when there is one: the quit is the
    // same on every server.
    let wLeaf: RawSocketClient | null = null;
    if (await isSecondaryServerAvailable()) {
      const leaf = leafAddress();
      wLeaf = await watcher(chan, leaf.host, leaf.port);
      clients.push(wLeaf);
      expect(await memberSeen(wLeaf, chan, X), 'setup: the leaf watcher shares the channel with the user').toBe(true);
    }

    // The primary's connection drops: the session is held, its ghost stays
    // in the channel.
    const mW = w.allParsedLines.length;
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let rows: string[] = [];
    for (let i = 0; i < 10; i++) {
      rows = await sessionRows(hubOp, sess);
      if (rows.some(r => / holding /.test(r))) break;
      await sleep(1000);
    }
    expect(rows.filter(r => / holding /.test(r)), 'setup: the session is held').toHaveLength(1);
    expect(await names(w, chan), 'setup: the ghost is still in the channel').toContain(X.toLowerCase());
    expect(w.allParsedLines.slice(mW).filter(m => m.command === 'QUIT' && same(m.source?.nick, X)).map(m => m.raw),
      'setup: the watcher saw no quit when the connection dropped').toEqual([]);
    const gNum = await numericOf(hubOp, X);
    expect(gNum, "setup: the ghost's numeric").toMatch(NUMERIC);

    const mR = w.allParsedLines.length;
    const mRL = wLeaf ? wLeaf.allParsedLines.length : 0;
    await servicesRename(gNum, newName);

    const quits = (m: IRCMessage): boolean => m.command === 'QUIT' && same(m.source?.nick, X);
    const quit = await lineAfter(w, mR, quits, 10_000);
    expect(quit, 'the watcher sees the ghost quit').not.toBeNull();
    expect(quit?.params[quit.params.length - 1] ?? '', 'with the rename as the reason').toContain(RENAME_QUIT);
    if (wLeaf) {
      const quitL = await lineAfter(wLeaf, mRL, quits, 10_000);
      expect(quitL, 'the leaf watcher sees the ghost quit').not.toBeNull();
      expect.soft(quitL?.params[quitL.params.length - 1] ?? '', 'with the same reason').toContain(RENAME_QUIT);
    }
    expect(await sessionRowsGone(hubOp, sess), 'the hub has no record of the session').toEqual([]);
    expect(await whoisServer(hubOp, X), 'the nick is gone').toBeNull();
    expect(await names(w, chan), 'and so is its membership').not.toContain(X.toLowerCase());
    expect.soft(userLog(HUB_CONTAINER, [`services renamed ${acc.account} to ${newName}`, `session ${sess} of the held ${X} ends`]).length,
      "the hub's user log names the rename as the held session's end").toBeGreaterThan(0);
  }, 120_000);
});
