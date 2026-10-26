import { describe, it, expect, afterEach } from 'vitest';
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
  SLOT,
  type CheckBouncerState,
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
 * Interim, until a member's end is carried to the holder (W3 Task 12): a
 * member on another server who ends the session (BOUNCER DISCONNECT, hold
 * off, MODE -b, PERSISTENCE OFF / DETACH) ends only its own server's
 * record; the holder's record, and its primary, carry on. KILL and account
 * deauth are not affected: they reach the holder by their own paths.
 *
 * Before the guard the BS X destroyed the holder's record too: a live
 * primary carried on in no session, and a held ghost held the nick with no
 * session and no timer left to end it.
 *
 * One session can be held on both servers at once, under two nicks (a
 * split, the alias promoted there takes another nick, then both sockets
 * drop). Each server holds its own copy: the peer's burst never replaces
 * a record's own ghost, and the first hold to run out ends only its own
 * copy. Before the BS A guard each server's record took the other's ghost
 * at the relink, so neither hold ever ended anything (only the holder ends
 * a session) and both ghosts held their nicks for good.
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

  it("a member on the leaf turns hold off: the hub's record and its live primary carry on (interim, until the end is carried to the holder)", async (ctx) => {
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
    await sleep(2000);

    // The hub holds the session (its primary is P1, live there): its record
    // carries on, and so does P1 in it.
    const hubX = await check(hubOper, X);
    expect(hubX.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record carries on").toMatch(/ACTIVE/);
    expect(sessionSlot(hubX), 'with P1 in its primary slot').toBe(p1Num);
    const info1 = await bouncerInfo(p1);
    expect(info1?.state, "P1's session is live").toBe('active');
    expect(info1?.sessionId, 'under its id').toBe(sess);
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    // Interim: the leaf ended only its own record; A stays connected. A
    // member's end reaching the holder is W3 Task 12's.
    expect(await sessionState(leafOper, X), "the leaf's record is gone").toBe('');
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
  }, 240_000);

  it("a same-account login on the leaf ends a session the hub holds as a ghost: the hub keeps its record (its own hold ends it)", async (ctx) => {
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
    expect(await bouncerCmd(L, `DISCONNECT ${sess}`), 'the leaf ended its record').toMatch(/SESSION_DISCONNECTED/);
    await sleep(2000);

    // The hub holds the session as a ghost: its record carries on, with
    // the ghost in its primary slot, until its own hold ends it.
    const hubX = await check(hubOper, X);
    expect(hubX.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub keeps its record").toMatch(/HOLDING/);
    expect(sessionSlot(hubX), 'with its ghost in the primary slot').toBe(ghostNum);
    expect(await sessionState(leafOper, X), "the leaf's record is gone").toBe('');
  }, 240_000);

  it('one session held on both servers under two nicks: the first hold to run out ends only its own copy', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('rh');
    const Y = uniqueNick('ri');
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

    // P1 on the hub (hold on); A attaches on the leaf as its alias.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('rj') });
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
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session as X').toMatch(/HOLDING/);
      hubGhost = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(hubGhost, "the hub's ghost").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    await sleep(2000);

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
    expect(await sessionState(hubOper, X), "the hub's record is gone").toBe('');

    // The leaf holds the session: its record carries on, with its own
    // ghost in the primary slot, until its own hold ends it.
    const leafAfter = await check(leafOper, Y);
    expect(leafAfter.rawLines.find(l => /Session state::/.test(l)) ?? '', "the leaf keeps its record").toMatch(/HOLDING/);
    expect(sessionSlot(leafAfter), 'with its ghost in the primary slot').toBe(leafGhost);
    expect(await checkSessionId(leafOper, Y), 'under the session id').toBe(sess);
    expect(await whoisServer(hubOper, Y), 'the hub places Y on the leaf').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, X), 'the slot has no X').toBeNull();
    expect(await whoisServer(slotObs, Y), 'the slot places Y on the leaf').toBe(LEAF_NAME);
  }, 300_000);
});
