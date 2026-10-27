import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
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
  createOperClient,
  runCheck,
  parsedServerLines,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  SLOT,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  x3Numnick,
  closedOrKilled,
  lastNick,
  linkPresent,
  waitLink,
  stableCounters,
  settledCounters,
  expectedCounters,
  type CheckBouncerState,
  type CountedMember,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A split promotes the sessions whose primary left (audit 1.2).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. When a fork server splits, each
 * survivor promotes a live alias of every session whose primary was on
 * the departed side, and leaves alone every session whose primary is
 * still reachable: its own, or one on a server that stays linked.
 *
 * Which sessions those are is read from where the primary IS. The
 * record's own idea of the session's origin goes stale: a ghost rebind
 * keeps the old origin, a same-nick merge sets the origin to the server
 * the session was merged into, and nothing moves it back. Deciding by it
 * promoted nothing for a session whose primary had moved to the departed
 * server (its alias here was left out of the nick hash with no primary),
 * and ended a record whose primary is a live client of this very server.
 *
 * At the relink each server announces its sessions again, with a BS A for
 * each primary and one for each of its own aliases: an alias is never
 * made a record's primary by it. And one session left live on both sides
 * under two nicks (the alias the split promoted took another nick) merges
 * at the relink: the newer connection becomes the older one's alias
 * again, and its own socket is told of the rename by the nick it had. Its
 * face leaves the slot with one QUIT, so X3 drops it too; the older face
 * stays on both.
 *
 * Through all of it the client counters (LUSERS, MAP) follow the roles:
 * after the merge both servers count the two connections exactly as before
 * the split (the older the hub's live primary, the newer the leaf's alias),
 * and a KILL from the side that keeps its primary ends the session with
 * every count back where it was before the account connected.
 *
 * The bed's multi profile also links hub2 (an older third fork server)
 * to the hub; the prod graph has two fork servers, so each case takes
 * hub2 off while it runs.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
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

/** Poll sessionState() until it matches `re` (up to ~15 s); the last reading. */
async function waitSessionState(op: RawSocketClient, nick: string, re: RegExp): Promise<string> {
  let s = '';
  for (let i = 0; i < 10 && !re.test(s); i++) s = await sessionState(op, nick);
  return s;
}

/**
 * The session record's own primary slot as CHECK -b prints it
 * ("BouncerSession:: <sessid> <state> <hs_client|->"): the numeric, '-'
 * for an empty slot, undefined when CHECK printed no such line.
 */
function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
}

/** P10 KILL (D) lines among `lines` that name any of `numerics`. */
function killsOf(lines: string[], numerics: string[]): string[] {
  const re = new RegExp(`^(?:@\\S+ )?\\S+ D (?:${numerics.map(reEscape).join('|')})(?: |$)`);
  return lines.filter(l => re.test(l));
}

/** P10 QUIT (Q) lines among `lines` sourced from `numeric`. */
function quitsOf(lines: string[], numeric: string): string[] {
  const re = new RegExp(`^(?:@\\S+ )?${reEscape(numeric)} Q(?: |$)`);
  return lines.filter(l => re.test(l));
}

/** Poll WHOIS from `op` until no server has `nick` (~10 s); true when it is gone. */
async function nickGone(op: RawSocketClient, nick: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if ((await whoisServer(op, nick)) === null) return true;
    await sleep(500);
  }
  return false;
}

/** Wait until `c` answers a PING (it is connected and registered). */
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

describe('bouncer: a split promotes the sessions whose primary left', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  /** Nicks a held ghost of the case may still hold, per server, KILLed in cleanup. */
  const ghosts: { on: 'hub' | 'leaf'; nick: string }[] = [];
  /** The case's account, reset on both servers in cleanup. */
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    // The split must never leave the leaf (or the slot and X3) off the
    // bed before the account is reset on both servers.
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
        try { op?.send(`KILL ${g.nick} :split-promote cleanup`); } catch { /* gone */ }
      }
      await sleep(1500);
      for (const op of [hubOp, leafOp]) {
        try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
      }
    }
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('spc') });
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

  /** Skip unless the prod graph (hub + leaf + slot) is up; a pool account. */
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

  it('a hub alias of a leaf primary is promoted when the leaf splits, whatever the record says of its origin', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const nick = uniqueNick('sp');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // A on the hub (hold on); B attaches on the leaf as its alias.
    const a = await createSaslBouncerClient(account, password, { nick });
    bouncers.push(a.client);
    expect(a.nick, 'A registered as the nick on the hub').toBe(nick);
    expect(await bouncerEnableHold(a.client)).toBe(true);
    ghosts.push({ on: 'hub', nick });
    const rb = await createSaslBouncerClient(account, password, { nick, host: leafHost, port: leafPort });
    const b = rb.client;
    bouncers.push(b);
    await sleep(1500);

    // A split: A's socket drops (the hub holds the session), the leaf
    // promotes B. At the relink the hub's ghost becomes B, the session's
    // live primary on the leaf: the hub's record of the session moves to
    // a primary on the leaf and keeps the hub as its origin.
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      disconnectAbruptly(a.client);
      bouncers.splice(bouncers.indexOf(a.client), 1);
      expect(await waitSessionState(hubOper, nick, /HOLDING/), 'A is held on the hub').toMatch(/HOLDING/);
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    await sleep(5000);
    if (hub2WasLinked) await dropHub2(hubOper);

    const bNum = (await check(leafOper, nick)).primary?.numeric ?? '';
    expect(bNum, "B is the leaf's primary").toMatch(NUMERIC);
    const rebound = await check(hubOper, nick);
    expect(rebound.primary?.numeric, 'the hub sees B as the primary').toBe(bNum);
    expect(sessionSlot(rebound), "the hub's record has B in its primary slot").toBe(bNum);
    console.log(`[split-promote] hub record after the rebind: ${rebound.rawLines.filter(l => /Managing server::|BouncerSession::/.test(l)).join(' | ')}`);

    // C attaches on the hub: an alias of B, local to the hub.
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('sc') });
    const c = rc.client;
    bouncers.push(c);
    await sleep(1500);
    const before = await check(hubOper, nick);
    const cNum = before.aliases.find(al => al.locality === 'local')?.numeric ?? '';
    expect(before.aliases.some(al => al.locality === 'local'), 'C is a local alias of B on the hub').toBe(true);
    expect(cNum, "C's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'leaf', nick });

    const sinceIso = new Date().toISOString();
    const mC = c.allParsedLines.length;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(2000);
      // B left with the leaf: the hub promotes C, its alias here.
      expect(await whoisServer(hubOper, nick), 'the hub promoted its alias').toBe(HUB_NAME);
      expect((await bouncerInfo(c))?.state, "C's session is live").toBe('active');
      const promoted = await check(hubOper, nick);
      expect(promoted.primary?.numeric, "the hub's primary is C").toBe(cNum);
      expect(sessionSlot(promoted), "the hub's record has C in its primary slot").toBe(cNum);
      // The slot and X3 follow: the hub renumbered B's face to C.
      expect(await whoisServer(slotObs, nick), 'the slot places the user on the hub').toBe(HUB_NAME);
      const o3 = await createOperClient();
      clients.push(o3 as unknown as RawSocketClient);
      expect(await x3Numnick(o3, nick), "X3 holds C's numeric").toBe(cNum);
      const swap = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(bNum)} ${reEscape(cNum)} `);
      const slotLines = parsedServerLines(SLOT.container, sinceIso);
      expect(slotLines.filter(l => swap.test(l)), 'the slot heard one BX P from B to C').toHaveLength(1);
      expect(killsOf(slotLines, [bNum, cNum]), 'no KILL reached the slot').toEqual([]);
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    expect(closedOrKilled(c, mC), 'C survives the split').toEqual([]);
  }, 300_000);

  // Re-derived for W3 Task 10 (2026-10-27). The case used to reach "the
  // leaf's live primary holds a record the hub made" through a same-nick
  // merge: the hub's session held with A2, a hub device, live (P1's socket
  // dropped), then handed to P3, a newer login of the nick on the leaf, by
  // the session move. A dropped socket now hands the session to a live
  // device at once (bounce_promote_or_hold), so that held state no longer
  // exists. The record reaches the same shape by the commonest route there
  // is: its primary on the hub QUITs and the hub promotes its device on the
  // leaf (BX P).
  it('after the session moves to the leaf by a promote, the leaf keeps its record of the session through the next split', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('sm');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P on the hub, hold on (the session is the hub's); A attaches on the
    // leaf as its alias.
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('sn') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A attached to P's session on the leaf (live=2)").toBe(2);
    const aNum = (await check(hubOper, X)).aliases.find(al => al.server === LEAF_NAME)?.numeric ?? '';
    expect(aNum, "A is the session's alias on the leaf").toMatch(NUMERIC);

    // P QUITs: the hub promotes A (BX P). The session's primary is now a
    // live client of the leaf, in a record the hub made.
    p.send('QUIT :the session moves to the leaf');
    bouncers.splice(bouncers.indexOf(p), 1);
    let where: string | null = null;
    for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
      await sleep(500);
      where = await whoisServer(leafOper, X);
    }
    expect(where, 'the hub promoted A: X is on the leaf').toBe(LEAF_NAME);
    const moved = await check(leafOper, X);
    expect(moved.primary?.numeric, "the leaf's X is A").toBe(aNum);
    expect(sessionSlot(moved), "the leaf's record has A in its primary slot").toBe(aNum);
    expect(sessionSlot(await check(hubOper, X)), "the hub's record has A in its primary slot").toBe(aNum);
    ghosts.push({ on: 'leaf', nick: X });

    // C attaches on the hub: an alias of A, local to the hub.
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('so') });
    const c = rc.client;
    bouncers.push(c);
    live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(a))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'C attached on the hub (live=2)').toBe(2);
    const cNum = (await check(hubOper, X)).aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(cNum, "C is the session's alias on the hub").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: X });

    // The next split: A is a live client of the leaf, so the leaf keeps
    // its record of the session (A stays its primary, and holdable); the
    // hub promotes C, whose primary left.
    const mA = a.allParsedLines.length;
    const mC = c.allParsedLines.length;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(2000);
      const leafState = await check(leafOper, X);
      expect(leafState.rawLines.find(l => /Session state::/.test(l)) ?? '',
        'the leaf keeps its record of the session').toMatch(/ACTIVE/);
      expect(sessionSlot(leafState), 'A is still its primary').toBe(aNum);
      expect((await bouncerInfo(a))?.state, "A's session is live").toBe('active');
      expect((await bouncerInfo(a))?.sessionId, 'under the session id').toBe(sess);
      expect(await whoisServer(hubOper, X), 'the hub promoted C').toBe(HUB_NAME);
      expect(sessionSlot(await check(hubOper, X)), "the hub's record has C in its primary slot").toBe(cNum);

      // A's socket drops: the leaf holds the session (C, on the other side
      // of the split, is no device of the leaf's copy now).
      disconnectAbruptly(a);
      bouncers.splice(bouncers.indexOf(a), 1);
      expect(await waitSessionState(leafOper, X, /HOLDING/), "A's socket dropped: the leaf holds the session")
        .toMatch(/HOLDING/);
      expect(sessionSlot(await check(leafOper, X)), "the leaf's record has A's ghost in its primary slot").toBe(aNum);
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    expect(closedOrKilled(c, mC), 'C survives').toEqual([]);
    expect(closedOrKilled(a, mA).filter(l => /Killed/.test(l)), 'A was never killed').toEqual([]);
  }, 300_000);

  it('an alias promoted at a split meets its old primary at the relink: one face, nobody killed', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('so');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P on the leaf (hold on); A attaches on the hub as its alias.
    const rp = await createSaslBouncerClient(account, password, { nick: X, host: leafHost, port: leafPort });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X on the leaf').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('sa') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A attached to P's session (live=2)").toBe(2);
    const pNum = (await check(leafOper, X)).primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: X }, { on: 'leaf', nick: X });

    // A split: the hub promotes A (P left with the leaf); P stays the
    // leaf's primary. Both are live primaries of one session id.
    let aNum = '';
    let sinceIso = '';
    let mP = 0;
    let mA = 0;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(2000);
      expect(await whoisServer(hubOper, X), 'the hub promoted A').toBe(HUB_NAME);
      aNum = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(aNum, "A is the hub's primary").toMatch(NUMERIC);
      expect((await bouncerInfo(a))?.sessionId, 'A keeps the session id').toBe(sess);
      expect((await bouncerInfo(p))?.sessionId, 'P keeps the session id').toBe(sess);
      if (hub2WasLinked) await dropHub2(hubOper);
      mP = p.allParsedLines.length;
      mA = a.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // One session, one face: one keeps the primary slot, the other is its
    // alias; nobody is killed, both devices answer.
    expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await answers(p, 'merge-p'), 'P answers').toBe(true);
    expect(await answers(a, 'merge-a'), 'A answers').toBe(true);
    const hubX = (await check(hubOper, X)).primary?.numeric ?? '';
    const leafX = (await check(leafOper, X)).primary?.numeric ?? '';
    expect([pNum, aNum], 'the face is one of the two devices').toContain(hubX);
    expect(leafX, 'the hub and the leaf agree on the face').toBe(hubX);
    const where = hubX === pNum ? LEAF_NAME : HUB_NAME;
    expect(await whoisServer(hubOper, X), 'the hub places X on the face').toBe(where);
    expect(await whoisServer(leafOper, X), 'the leaf places X on the face').toBe(where);
    expect(await whoisServer(slotObs, X), 'the slot places X on the face').toBe(where);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds the face's numeric").toBe(hubX);
    const infoP = await bouncerInfo(p);
    const infoA = await bouncerInfo(a);
    expect(infoP?.sessionId, 'P is in the session').toBe(sess);
    expect(infoA?.sessionId, 'A is in the session').toBe(sess);
    expect(infoP?.live, 'two live devices').toBe(2);
    for (const [name, c] of [['hub', 'nefarious'], ['leaf', 'nefarious2'], ['slot', SLOT.container]] as const) {
      expect(killsOf(parsedServerLines(c, sinceIso), [pNum, aNum]), `no KILL of P or A reached the ${name}`).toEqual([]);
    }
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(quitsOf(slotLines, pNum), 'no Q from P reached the slot').toEqual([]);
    expect(quitsOf(slotLines, aNum), 'no Q from A reached the slot').toEqual([]);
  }, 300_000);

  it("two devices of one session on the leaf: after a relink the hub's record still has the leaf's primary in its slot", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('sd');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P on the leaf (hold on); A attaches on the leaf too, as P's local alias.
    const rp = await createSaslBouncerClient(account, password, { nick: X, host: leafHost, port: leafPort });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X on the leaf').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    ghosts.push({ on: 'leaf', nick: X });
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('se') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A attached to P's session on the leaf (live=2)").toBe(2);
    const leafX = await check(leafOper, X);
    const pNum = leafX.primary?.numeric ?? '';
    const aNum = leafX.aliases.find(al => al.server === LEAF_NAME)?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    expect(aNum, "A is the leaf session's local alias").toMatch(NUMERIC);
    expect(sessionSlot(await check(hubOper, X)), "before the relink the hub's record has P in its slot").toBe(pNum);
    const mP = p.allParsedLines.length;
    const mA = a.allParsedLines.length;

    // A relink: the leaf's burst announces the session with a BS A for P
    // and one for A (its activity).
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    await sleep(3000);
    if (hub2WasLinked) await dropHub2(hubOper);

    // The hub's record keeps the leaf's primary in its slot; A is on its
    // roster, an alias of P -- never its primary.
    const hubX = await check(hubOper, X);
    console.log(`[two-devices] hub CHECK X: ${hubX.rawLines.filter(l => /BouncerSession::|BouncerPrimary::|BouncerAlias::/.test(l)).join(' | ')}`);
    expect(hubX.primary?.numeric, "the hub's X is P").toBe(pNum);
    expect(sessionSlot(hubX), "the hub's record has P in its primary slot").toBe(pNum);
    expect(hubX.aliases.map(al => al.numeric), "the hub lists A as the session's alias").toContain(aNum);
    expect(hubX.aliases.find(al => al.numeric === aNum)?.primaryNumeric, 'an alias of P').toBe(pNum);
    // The leaf's record is as it was.
    const leafAfter = await check(leafOper, X);
    expect(sessionSlot(leafAfter), "the leaf's record has P in its primary slot").toBe(pNum);
    expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await answers(p, 'two-dev-p'), 'P answers').toBe(true);
    expect(await answers(a, 'two-dev-a'), 'A answers').toBe(true);
    const info = await bouncerInfo(p);
    expect(info?.sessionId, 'one session').toBe(sess);
    expect(info?.live, 'two live devices').toBe(2);
  }, 240_000);

  it('an alias promoted at a split takes another nick, then meets its old primary: it becomes its alias again, told of the rename by its own nick', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('sx');
    const Y = uniqueNick('sy');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    // Both servers' counters before the account connects: the observers
    // above stay connected to the end, and nothing else comes or goes.
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // P on the hub (hold on); A attaches on the leaf as its alias.
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('sz') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A attached to P's session (live=2)").toBe(2);
    const pNum = (await check(hubOper, X)).primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: X }, { on: 'leaf', nick: Y });

    // Before the split: P the hub's live primary, A the leaf's alias.
    const roles: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubBefore = expectedCounters(hubZ0, HUB_NAME, roles);
    expect.soft(await settledCounters(hubOper, hubBefore), "the hub's counters before the split").toEqual(hubBefore);
    const leafBefore = expectedCounters(leafZ0, LEAF_NAME, roles);
    expect.soft(await settledCounters(leafOper, leafBefore), "the leaf's counters before the split").toEqual(leafBefore);

    // A split: the leaf promotes A (P left with the hub), and A takes
    // another nick there. One session, live on both sides, under two nicks.
    let aNum = '';
    let mP = 0;
    let mA = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      a.send(`NICK ${Y}`);
      await a.waitForLine(new RegExp(` NICK :?${reEscape(Y)}`, 'i'), 8000);
      aNum = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(aNum, "A is the leaf's primary, as Y").toMatch(NUMERIC);
      expect((await bouncerInfo(a))?.sessionId, 'A keeps the session id').toBe(sess);
      expect(sessionSlot(await check(hubOper, X)), "P is still the hub's primary").toBe(pNum);
      if (hub2WasLinked) await dropHub2(hubOper);
      mP = p.allParsedLines.length;
      mA = a.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // The established connection keeps the primary slot: A (its nick is
    // the newer) becomes P's alias again and takes P's nick. Its own
    // socket is told by the nick it had (":Y!user@host NICK X"), the
    // shape a client reads as its own rename.
    const told = a.allParsedLines.slice(mA).filter(m => m.command === 'NICK');
    expect(told.map(m => m.raw), 'A was told of one rename').toHaveLength(1);
    expect(told[0]?.source?.nick?.toLowerCase(), 'by the nick it had').toBe(Y.toLowerCase());
    expect((told[0]?.params[0] ?? told[0]?.trailing ?? '').toLowerCase(), "to P's nick").toBe(X.toLowerCase());
    expect(told[0]?.raw ?? '', 'the echo names Y as its source').toMatch(new RegExp(`^(?:@\\S+ )?:${reEscape(Y)}!`, 'i'));
    expect(lastNick(a).toLowerCase(), 'A now carries X').toBe(X.toLowerCase());
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
    expect(await answers(a, 'renamed-a'), 'A answers').toBe(true);
    expect(await answers(p, 'renamed-p'), 'P answers').toBe(true);

    // Both servers file A as P's alias under the one session; P keeps the slot.
    for (const [name, op] of [['hub', hubOper], ['leaf', leafOper]] as const) {
      const st = await check(op, X);
      expect(st.primary?.numeric, `the ${name}'s X is P`).toBe(pNum);
      expect(sessionSlot(st), `the ${name}'s record has P in its primary slot`).toBe(pNum);
      expect(st.aliases.find(al => al.numeric === aNum)?.primaryNumeric, `the ${name} files A as P's alias`).toBe(pNum);
    }
    const info = await bouncerInfo(a);
    expect(info?.sessionId, 'one session').toBe(sess);
    expect(info?.live, 'two live devices').toBe(2);

    // The same roles as before the split, so the same counters on both
    // servers: the leaf promoted A at the split and demoted it again at
    // the merge; the hub converted the A the leaf's N introduced into an
    // alias.
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubBefore), "the hub's counters after the merge").toEqual(hubBefore);
    expect.soft(await settledCounters(leafOper, leafBefore), "the leaf's counters after the merge").toEqual(leafBefore);

    // The legacy side: the slot learned Y at the relink (the hub relays the
    // leaf's N), and the face the merge converts leaves it with one QUIT --
    // never a BX P naming two numerics it knows, which it would apply by
    // dropping Y silently while X3 kept a phantom of it. X is unchanged on
    // the slot and in X3. Nobody was KILLed.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(quitsOf(slotLines, aNum), 'the slot heard Y leave with exactly one Q').toHaveLength(1);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(aNum)} `).test(l)),
      'not a silent BX P exit').toEqual([]);
    expect(killsOf(slotLines, [pNum, aNum]), 'no KILL reached the slot').toEqual([]);
    expect(await whoisServer(slotObs, Y), 'the slot has no Y').toBeNull();
    expect(await whoisServer(slotObs, X), 'the slot places X on the hub').toBe(HUB_NAME);
    expect(await x3Numnick(o3, Y), "X3's numnick for Y").toBeNull();
    expect(await x3Numnick(o3, X), "X3 holds P's numeric for X").toBe(pNum);

    // A KILL from the keeper's side (the hub, P's server) ends the session:
    // P and its alias A leave, and each count they held is released once.
    hubOper.send(`KILL ${X} :counters after the merge`);
    expect(await nickGone(hubOper, X), 'the hub has no X').toBe(true);
    expect(await nickGone(leafOper, X), 'the leaf has no X').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
  }, 300_000);
});
