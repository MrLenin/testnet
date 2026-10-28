import { describe, it, expect, afterEach } from 'vitest';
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
  disconnectAbruptly,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  slotUp,
  closedOrKilled,
  linkPresent,
  waitLink,
  whoisServer,
  acrossASplit,
  lastNick,
  waitParsedServerLines,
  HUB_NAME,
  SLOT,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type Counters,
  type CountedMember,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { IRC_OPER } from '../helpers/x3-client';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * Only the server holding a session ends it.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A session's record lives on every
 * fork server, but only the server where its primary is -- live, or a held
 * ghost -- holds it. A BS X from another server ends that server's own copy
 * and nothing of ours: the holder ends the session (its KILL path, its
 * hold timer, its own user's command).
 *
 * A member (or an oper) on another server who ends the session (BOUNCER
 * DISCONNECT, hold off, MODE -b, PERSISTENCE OFF / DETACH, RESET, ORESET)
 * sends the end to the holder, which ends it: every device of the session
 * goes with it, on every server; a live primary carries on outside it
 * (RESET and ORESET take it too), and a held ghost leaves. KILL and account
 * deauth are not affected: they reach the holder by their own paths. (The
 * other ends are in bouncer-member-end-carry.)
 *
 * Before the BS X guard the BS X destroyed the holder's record too: a live
 * primary carried on in no session, and a held ghost held the nick with no
 * session and no timer left to end it. With the guard and no carry, the
 * end stopped at the member's own server: the holder's record, its primary
 * and its devices carried on.
 *
 * One session can be held on both servers at once, under two nicks (a
 * split, the alias promoted there takes another nick, then both sockets
 * drop). Each server holds its own copy: the peer's burst never replaces
 * a record's own ghost, and the first hold to run out ends only its own
 * copy. Before the BS A guard each server's record took the other's ghost
 * at the relink, so neither hold ever ended anything (only the holder ends
 * a session) and both ghosts held their nicks for good.
 *
 * When one copy goes live the other yields to it; the client counters
 * (LUSERS, MAP) then count the yielded ghost nowhere -- not on its own
 * server, and not on the other, which learned it by N and is told it left
 * by BX X -- and a KILL from the side that kept its copy ends the session
 * with every count back where it was before the account connected.
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so each case takes hub2 off
 * while it runs.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';
/** The hub's base hold for the short-hold case, and the bed's default. */
const SHORT_HOLD_SECS = 40;
const DEFAULT_HOLD_SECS = 14400;

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** CHECK -b's "Session state" line for `nick` from `op` ('' when none, or no such nick). */
async function sessionState(op: RawSocketClient, nick: string): Promise<string> {
  let st: CheckBouncerState;
  try {
    st = await check(op, nick);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return '';
    throw err;
  }
  return st.rawLines.find(t => /Session state::/.test(t)) ?? '';
}

async function waitSessionState(op: RawSocketClient, nick: string, re: RegExp): Promise<string> {
  let s = '';
  for (let i = 0; i < 10 && !re.test(s); i++) s = await sessionState(op, nick);
  return s;
}

function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
}

/** The id of the bouncer session CHECK -b files `nick` under ('' when none). */
async function checkSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const from = st.rawLines.findIndex(l => /Bouncer Session::/.test(l));
  const line = from < 0 ? '' : st.rawLines.slice(from).find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/** P10 QUIT (Q) lines among `lines` sourced from `numeric`. */
function quitsOf(lines: string[], numeric: string): string[] {
  const re = new RegExp(`^(?:@\\S+ )?${reEscape(numeric)} Q(?: |$)`);
  return lines.filter(l => re.test(l));
}

/** The hold-expiry "not ending it here" (KEEP) lines `container`'s user log has for session `sess`. */
function keepLines(container: 'nefarious' | 'nefarious2', sess: string): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'grep', '-F', sess, '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8' });
  } catch { /* grep found nothing */ }
  return out.split('\n').filter(l => /not ending it here/.test(l));
}

/** Poll WHOIS from `op` until no server has `nick` (~10 s); true when it is gone. */
async function nickGone(op: RawSocketClient, nick: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if ((await whoisServer(op, nick)) === null) return true;
    await sleep(500);
  }
  return false;
}

/** Send `BOUNCER <args>` from `c`; the NOTE/FAIL it got. */
async function bouncerCmd(c: RawSocketClient, args: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`BOUNCER ${args}`);
  const m = await c.waitForParsedLine(
    x => (x.command === 'NOTE' || x.command === 'FAIL') && x.params[0] === 'BOUNCER', 8000);
  return m.raw;
}

describe('bouncer: only the server holding a session ends it', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const ghosts: { on: 'hub' | 'leaf'; nick: string }[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;
  /** The hub's hold was shortened by the case: put it back first. */
  let hubHoldShort = false;

  afterEach(async () => {
    if (hubHoldShort) {
      // Asked again until GET reads it back: an oper's fresh connection
      // can sit on a line long enough for a close to drop it.
      let op: RawSocketClient | null = null;
      try {
        op = await ircOper();
        for (let i = 0; i < 3; i++) {
          op.send(`SET BOUNCER_SESSION_HOLD ${DEFAULT_HOLD_SECS}`);
          op.clearRawBuffer();
          op.send('GET BOUNCER_SESSION_HOLD');
          const got = await op.waitForLine(/ 284 .*BOUNCER_SESSION_HOLD/, 8000).catch(() => '');
          if (got.endsWith(`: ${DEFAULT_HOLD_SECS}`)) break;
          if (i === 2) console.warn(`the hub's BOUNCER_SESSION_HOLD is not back at ${DEFAULT_HOLD_SECS}: ${got}`);
        }
      } catch (err) {
        console.warn(`could not reset the hub's BOUNCER_SESSION_HOLD: ${(err as Error).message}`);
      } finally {
        try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
      }
      hubHoldShort = false;
    }
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
    if (ghosts.length > 0) {
      await sleep(1000);
      let hubOp: RawSocketClient | null = null;
      let leafOp: RawSocketClient | null = null;
      try { hubOp = await ircOper(); } catch { /* hub down */ }
      try {
        const { host, port } = leafAddress();
        leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
      } catch { /* leaf down */ }
      for (const g of ghosts) {
        const op = g.on === 'hub' ? hubOp : leafOp;
        try { op?.send(`KILL ${g.nick} :remote-end cleanup`); } catch { /* gone */ }
      }
      await sleep(1500);
      for (const op of [hubOp, leafOp]) {
        try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
      }
    }
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('rec') });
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
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    ghosts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  }, 150_000);

  async function prodGraph(ctx: { skip: () => void }): Promise<{ account: string; password: string }> {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  it("a member on the leaf turns hold off: the hub, which holds the session, ends it -- the leaf's device with it; the primary carries on outside it", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('rm');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P1 on the hub (hold on); A attaches on the leaf as its alias.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('ra') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session on the leaf (live=2)').toBe(2);
    const p1Num = (await check(hubOper, X)).primary?.numeric ?? '';
    expect(p1Num, "P1's numeric").toMatch(NUMERIC);
    const m1 = p1.allParsedLines.length;
    const mA = a.allParsedLines.length;

    // A, on the leaf, ends the session: it turns hold off.
    expect(await bouncerCmd(a, 'SET HOLD off'), 'the leaf turned hold off').toMatch(/SETTINGS_UPDATED/);

    // The hub holds the session (its primary is P1, live there): the end
    // goes there, and the hub ends it. Its BS X ends the session's device
    // on the leaf -- A, which asked: a device cannot carry on outside a
    // session.
    let errA = '';
    for (let i = 0; i < 30 && !errA; i++) {
      errA = closedOrKilled(a, mA).find(l => /^ERROR/.test(l)) ?? '';
      if (!errA) await sleep(200);
    }
    expect(errA, "A, the leaf's device, ended with the session").toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(1000);
    // P1 carries on, outside the session.
    expect(await sessionState(hubOper, X), "the hub's record is gone").toBe('');
    expect(await sessionState(leafOper, X), "the leaf's record is gone").toBe('');
    const info1 = await bouncerInfo(p1);
    expect(info1?.state, 'P1 is in no session').toBe('none');
    // The hold preference is off everywhere: the hub wrote it when it
    // accepted the end, and told every server.
    expect(info1?.hold, "the hold preference on the hub").toBe('off');
    const rl = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('rk') });
    const leafInfo = await bouncerInfo(rl.client);
    try { rl.client.send('QUIT'); rl.client.close(); } catch { /* gone */ }
    expect(leafInfo?.hold, 'the hold preference on the leaf').toBe('off');
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    expect(await whoisServer(leafOper, X), 'the leaf still places X on the hub').toBe(HUB_NAME);
    p1.send('PING :rme-p1-carries-on');
    expect((await p1.waitForParsedLine(m => m.command === 'PONG'
      && (m.params[m.params.length - 1] ?? '') === 'rme-p1-carries-on', 8000).catch(() => null)) !== null,
    'P1 answers').toBe(true);
  }, 240_000);

  it("a same-account oper on the leaf ends a session the hub holds as a ghost: the end goes to the hub, which ends it -- the ghost leaves", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('rg');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P1 on the hub (hold on); its socket drops: the hub holds a ghost.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    ghosts.push({ on: 'hub', nick: X });
    await sleep(1000);
    disconnectAbruptly(p1);
    expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session').toMatch(/HOLDING/);
    const ghostNum = (await check(hubOper, X)).primary?.numeric ?? '';
    expect(ghostNum, "the hub's ghost").toMatch(NUMERIC);

    // A login of the account on the leaf that joins no session (an AuthServ
    // login: no SASL, so no resume) ends the session the leaf mirrors
    // (BOUNCER DISCONNECT names any session of the account; it is an oper
    // command).
    const L = await createRawSocketClient(leafHost, leafPort);
    clients.push(L);
    await L.capLs();
    L.capEnd();
    L.register(uniqueNick('rl'));
    await L.waitForNumeric('001', 20_000);
    await sleep(500);
    L.send(`PRIVMSG AuthServ :AUTH ${account} ${password}`);
    await L.waitForParsedLine(m => m.command === 'NOTICE'
      && /recogni[sz]e you|now identified|authenticated/i.test(m.params[1] ?? ''), 15_000);
    await sleep(1000);
    L.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await L.waitForLine(/ 381 /, 8000);
    const mL = L.allParsedLines.length;
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    expect(await bouncerCmd(L, `DISCONNECT ${sess}`), 'the leaf took the DISCONNECT').toMatch(/SESSION_DISCONNECTED/);

    // The hub holds the session as a ghost: the end goes there, and the
    // hub ends it. A ghost has no connection to carry on with: it leaves
    // (no session and no timer would be left to end it).
    expect(await nickGone(hubOper, X), "the hub's ghost left").toBe(true);
    expect(await nickGone(leafOper, X), 'the leaf has no X').toBe(true);
    expect(await sessionState(hubOper, X), "the hub's record is gone").toBe('');
    expect(await sessionState(leafOper, X), "the leaf's record is gone").toBe('');
    expect(closedOrKilled(L, mL), 'L, which asked, is not closed').toEqual([]);
    // It left as a user does: the slot, which knew it by N, heard its QUIT.
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso,
      ls => quitsOf(ls, ghostNum).length > 0, 10_000);
    expect(quitsOf(slotLines, ghostNum), "the slot heard the ghost's QUIT").toHaveLength(1);
  }, 240_000);

  /**
   * One session held on both servers under two nicks, with the hub's hold
   * short (the leaf's the default): P1 on the hub as X, A its alias on the
   * leaf; a split; the leaf promotes A, which takes Y, and A's socket
   * drops (the leaf holds Y); then P1's socket drops (the hub holds X);
   * the relink. `xDrop` is when P1's socket dropped; `hubZ0` / `leafZ0`
   * are the servers' counters before the account connected.
   */
  async function bothHeld(ctx: { skip: () => void }, tag: string): Promise<{
    account: string; password: string; X: string; Y: string; sess: string;
    hubOper: RawSocketClient; leafOper: RawSocketClient; slotObs: RawSocketClient;
    hubGhost: string; leafGhost: string; xDrop: number;
    hubZ0: Counters; leafZ0: Counters;
  }> {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick(`${tag}x`);
    const Y = uniqueNick(`${tag}y`);
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);

    // The hub's hold is short, the leaf's the default: the hub's copy runs
    // out first.
    hubHoldShort = true;
    hubOper.send(`SET BOUNCER_SESSION_HOLD ${SHORT_HOLD_SECS}`);
    hubOper.clearRawBuffer();
    hubOper.send('GET BOUNCER_SESSION_HOLD');
    expect(await hubOper.waitForLine(/ 284 .*BOUNCER_SESSION_HOLD/, 8000), "the hub's hold is short")
      .toMatch(new RegExp(`: ${SHORT_HOLD_SECS}$`));
    // The observers above stay connected to the end.
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // P1 on the hub (hold on); A attaches on the leaf as its alias.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick(`${tag}a`) });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session on the leaf (live=2)').toBe(2);
    ghosts.push({ on: 'hub', nick: X }, { on: 'leaf', nick: Y });

    // A split. The leaf promotes A, which takes another nick, and its
    // socket drops: the leaf holds the session as Y. Then P1's socket
    // drops: the hub holds it as X. One session, held on both sides.
    let hubGhost = '';
    let leafGhost = '';
    let xDrop = 0;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      a.send(`NICK ${Y}`);
      await a.waitForLine(new RegExp(` NICK :?${reEscape(Y)}`, 'i'), 8000);
      disconnectAbruptly(a);
      bouncers.splice(bouncers.indexOf(a), 1);
      expect(await waitSessionState(leafOper, Y, /HOLDING/), 'the leaf holds the session as Y').toMatch(/HOLDING/);
      leafGhost = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(leafGhost, "the leaf's ghost").toMatch(NUMERIC);
      disconnectAbruptly(p1);
      xDrop = Date.now();
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session as X').toMatch(/HOLDING/);
      hubGhost = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(hubGhost, "the hub's ghost").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    await sleep(2000);
    return { account, password, X, Y, sess, hubOper, leafOper, slotObs, hubGhost, leafGhost, xDrop, hubZ0, leafZ0 };
  }

  it('one session held on both servers under two nicks: the first hold to run out ends only its own copy', async (ctx) => {
    const { account, password, X, Y, sess, hubOper, leafOper, slotObs, hubGhost, leafGhost } = await bothHeld(ctx, 'rh');

    // After the relink each server's record keeps its own ghost in its
    // primary slot: the peer's burst BS A names the peer's ghost, which is
    // not ours to take.
    // (Soft: what the hold expiry below does follows from these.)
    const hubX = await check(hubOper, X);
    expect.soft(hubX.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record holds").toMatch(/HOLDING/);
    expect.soft(sessionSlot(hubX), "the hub's record has its own ghost in its slot").toBe(hubGhost);
    const leafY = await check(leafOper, Y);
    expect.soft(leafY.rawLines.find(l => /Session state::/.test(l)) ?? '', "the leaf's record holds").toMatch(/HOLDING/);
    expect.soft(sessionSlot(leafY), "the leaf's record has its own ghost in its slot").toBe(leafGhost);

    // The hub's hold runs out: its ghost leaves and it ends its copy (BS X).
    let hubWhere: string | null = '?';
    for (let i = 0; i < 24 && hubWhere !== null; i++) {
      await sleep(5000);
      try {
        hubWhere = await whoisServer(hubOper, X);
      } catch {
        hubWhere = '?'; // no answer in time (a purge stall): ask again
      }
    }
    expect(hubWhere, "the hub's ghost left when its hold ran out").toBeNull();
    await sleep(2000);
    // The hub's expiry ends its own copy (its BS X). The leaf keeps its
    // copy, and announces it to the hub again: the hub had no copy of the
    // leaf's while its own stood under the same id, and with none a login
    // on the hub would start a session of its own beside the leaf's.
    expect(await sessionState(hubOper, X), "the hub's record of its own ghost is gone").toBe('');
    const hubMirror = await check(hubOper, Y);
    expect(hubMirror.rawLines.find(l => /Session state::/.test(l)) ?? '',
      "the hub mirrors the leaf's held copy").toMatch(/HOLDING/);
    expect(sessionSlot(hubMirror), "with the leaf's ghost in its slot").toBe(leafGhost);
    expect(await checkSessionId(hubOper, Y), 'under the session id').toBe(sess);

    // The leaf holds the session: its record carries on, with its own
    // ghost in the primary slot, until its own hold ends it.
    const leafAfter = await check(leafOper, Y);
    expect(leafAfter.rawLines.find(l => /Session state::/.test(l)) ?? '', "the leaf keeps its record").toMatch(/HOLDING/);
    expect(sessionSlot(leafAfter), 'with its ghost in the primary slot').toBe(leafGhost);
    expect(await checkSessionId(leafOper, Y), 'under the session id').toBe(sess);
    expect(await whoisServer(hubOper, Y), 'the hub places Y on the leaf').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, X), 'the slot has no X').toBeNull();
    expect(await whoisServer(slotObs, Y), 'the slot places Y on the leaf').toBe(LEAF_NAME);

    // A login on the hub joins the leaf's session (the hub mirrors it): it
    // does not start one of its own.
    const rz = await createSaslBouncerClient(account, password, { nick: uniqueNick('rj') });
    bouncers.push(rz.client);
    let zSess = '';
    for (let i = 0; i < 10 && zSess !== sess; i++) {
      zSess = (await bouncerInfo(rz.client))?.sessionId ?? '';
      if (zSess !== sess) await sleep(500);
    }
    expect(zSess, "a login on the hub joins the leaf's session").toBe(sess);
  }, 300_000);

  it('one session held on both servers under two nicks: when one copy goes live the other yields to it', async (ctx) => {
    const { account, password, X, Y, sess, hubOper, leafOper, slotObs, hubGhost, leafGhost, hubZ0, leafZ0 } =
      await bothHeld(ctx, 'rv');
    const { host: leafHost, port: leafPort } = leafAddress();

    // Y comes back on the leaf: the leaf revives its held ghost, and the
    // session is live there.
    const sinceIso = new Date().toISOString();
    const ry = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('rw') });
    const y = ry.client;
    bouncers.push(y);
    let yState = '';
    for (let i = 0; i < 10 && yState !== 'active'; i++) {
      yState = (await bouncerInfo(y))?.state ?? '';
      if (yState !== 'active') await sleep(500);
    }
    expect(yState, "Y's session is live on the leaf").toBe('active');
    expect(lastNick(y).toLowerCase(), 'the revived connection is Y').toBe(Y.toLowerCase());
    expect(sessionSlot(await check(leafOper, Y)), "the leaf's record has Y in its slot").toBe(leafGhost);

    // The hub's held copy yields to it: X's ghost leaves (one Q toward the
    // slot), and the hub's record follows Y, live.
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso,
      ls => quitsOf(ls, hubGhost).length > 0, 10_000);
    expect(quitsOf(slotLines, hubGhost), 'the slot heard one Q from X').toHaveLength(1);
    // The yield's BX X toward the leaf is the only signal the leaf gets.
    expect(await whoisServer(leafOper, X), 'the leaf has no X').toBeNull();
    expect(await whoisServer(hubOper, X), 'the hub has no X').toBeNull();
    expect(await whoisServer(slotObs, X), 'the slot has no X').toBeNull();
    const hubY = await check(hubOper, Y);
    expect(hubY.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record is live").toMatch(/ACTIVE/);
    expect(sessionSlot(hubY), "the hub's record has Y in its slot").toBe(leafGhost);
    expect(await checkSessionId(hubOper, Y), 'under the session id').toBe(sess);

    // The counters: Y, live on the leaf, is the session's one connection;
    // the yielded ghost X is counted on neither server.
    if (hub2WasLinked) await dropHub2(hubOper);
    const yLive: CountedMember[] = [{ role: 'live', home: LEAF_NAME }];
    const hubYield = expectedCounters(hubZ0, HUB_NAME, yLive);
    expect.soft(await settledCounters(hubOper, hubYield), "the hub's counters after the yield").toEqual(hubYield);
    const leafYield = expectedCounters(leafZ0, LEAF_NAME, yLive);
    expect.soft(await settledCounters(leafOper, leafYield), "the leaf's counters after the yield").toEqual(leafYield);

    // A new connection on the hub attaches as Y's alias.
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('rz') });
    const c = rc.client;
    bouncers.push(c);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(y))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'C attached to the session (live=2)').toBe(2);
    const cRow = (await check(hubOper, Y)).aliases.find(al => al.server === HUB_NAME);
    expect(cRow?.primaryNumeric, "the hub files C as Y's alias").toBe(leafGhost);
    expect(lastNick(c).toLowerCase(), 'C carries Y').toBe(Y.toLowerCase());

    // C leaves first. (Re-derived for W3 Task 10: a primary's dropped
    // socket now hands the session to a live device of it, here C on the
    // hub, at the next tick, as a QUIT does; with C attached Y's drop would
    // not leave the leaf holding. The state this tail is about -- the leaf
    // holds, the hub follows its held copy -- is the one a drop with no
    // live device leaves.)
    c.send('QUIT :remote-member-end: C leaves before Y drops');
    bouncers.splice(bouncers.indexOf(c), 1);
    live = 2;
    for (let i = 0; i < 10 && live !== 1; i++) {
      await sleep(500);
      live = (await bouncerInfo(y))?.live ?? 0;
    }
    expect(live, 'C left: Y is the live connection (live=1)').toBe(1);

    // Y's socket drops again: the leaf holds the session, and the hub's
    // record follows the leaf's held copy (its BS D: the slot is not the
    // hub's own client).
    disconnectAbruptly(y);
    bouncers.splice(bouncers.indexOf(y), 1);
    expect(await waitSessionState(hubOper, Y, /HOLDING/), "the hub's record follows: held").toMatch(/HOLDING/);
    expect(sessionSlot(await check(hubOper, Y)), "with the leaf's ghost in its slot").toBe(leafGhost);

    // Nothing of the hub's runs out under another server's primary: the
    // hub runs no hold timer for the leaf's held copy (CHECK prints a
    // "Hold expires::" line only while one runs), and its log has no
    // hold-expiry KEEP for the session.
    const hubAfter = await check(hubOper, Y);
    expect(hubAfter.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record still follows").toMatch(/HOLDING/);
    expect(hubAfter.rawLines.filter(l => /Hold expires::/.test(l)), 'the hub runs no hold timer for it').toEqual([]);
    expect(sessionSlot(hubAfter), "with the leaf's ghost in its slot").toBe(leafGhost);
    expect(keepLines('nefarious', sess), 'no hold-expiry KEEP on the hub').toEqual([]);
    expect(await whoisServer(slotObs, Y), 'the slot places Y on the leaf').toBe(LEAF_NAME);

    // The counters: Y held on the leaf.
    if (hub2WasLinked) await dropHub2(hubOper);
    const yHeld: CountedMember[] = [{ role: 'held', home: LEAF_NAME }];
    const hubHeld = expectedCounters(hubZ0, HUB_NAME, yHeld);
    expect.soft(await settledCounters(hubOper, hubHeld), "the hub's counters with Y held").toEqual(hubHeld);
    const leafHeld = expectedCounters(leafZ0, LEAF_NAME, yHeld);
    expect.soft(await settledCounters(leafOper, leafHeld), "the leaf's counters with Y held").toEqual(leafHeld);

    // A KILL from the keeper's side (the leaf, which holds Y) ends the
    // session: Y's ghost leaves, the hub hears of it by BX X, and each
    // count is released once on both servers.
    leafOper.send(`KILL ${Y} :counters after the yield`);
    expect(await nickGone(leafOper, Y), 'the leaf has no Y').toBe(true);
    expect(await nickGone(hubOper, Y), 'the hub has no Y').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
    // BOUNCER STATUS recounts from the users each server knows: no drift.
    expect.soft(await recountDrift(hubOper), "the hub's recount after the KILL").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the KILL").toEqual(NO_DRIFT);
  }, 300_000);
});
