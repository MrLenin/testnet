import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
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
  waitParsedServerLines,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  SLOT,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  closedOrKilled,
  linkPresent,
  waitLink,
  type CheckBouncerState,
} from '../helpers/index.js';
import { leafAddress, createLeafOperClient } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * BS C never retires a session that still has a live device.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub). On the hub a
 * user's primary P1 drops its socket (no QUIT) while a second device A2
 * is attached as its alias: the session holds (a dead socket holds; it
 * does not promote) with A2 still live. The leaf splits; on it the same
 * account logs in (P3) and gets a session of its own. At the relink each
 * side's burst announces its session: the hub's as "holding", the leaf's
 * as "active".
 *
 * Before the fix the hub read "live beats held" and retired its session
 * with bounce_kill_session(), which exits every alias: A2, a live device,
 * was closed ("Bouncer session moved").
 *
 * After the fix the hub reads its session as the same-nick verdict reads
 * a held ghost: held only when no alias is live. With A2 live it is not
 * retired, nor merged: it keeps its id and the hub does not mirror the
 * leaf's session, as the leaf, reading the hub's "holding", keeps its own
 * and skips the hub's. The two sessions stay apart, and A2 stays
 * connected in the hub's.
 *
 * Kept apart means apart afterwards too: a second login of the account
 * on the leaf (L2) attaches as P3's alias there, and the hub, which has
 * no copy of the leaf's session, does not file it into its own session;
 * nor does the leaf file a hub login's alias (H3, after H2 takes the
 * hub's session) into its own. Before the fix BX C's account fallback
 * filed each into the other server's session (same Keycloak user).
 *
 * The hub's held ghost of P1 stays held; the case KILLs it afterwards so
 * the pool account is left clean.
 *
 * When the hub's kept-apart session later ends and the account logs in on
 * the hub again, that login makes a fresh session, whose announcement
 * (BS C, outside a burst) the leaf's session may beat (BS C keeps the
 * lexicographically lower id). The hub has long since read the leaf's
 * announcement, so the leaf announces its session to the hub again, and
 * the hub's fresh session takes the leaf's id: one id for the account's
 * session on both servers. When the hub's
 * connection then drops and the hub holds it, the leaf, whose primary is
 * live, announces its primary to the hub (a BS A outside a burst), and the
 * hub's held copy yields to it: the live copy wins.
 *
 * The bed's multi profile also links hub2 to the hub; the prod graph has
 * two fork servers, so the case takes hub2 off while it runs.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** The record's own primary slot as CHECK -b prints it (BouncerSession:: <id> <state> <slot>). */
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

describe('bouncer: BS C keeps a held session that still has a live device', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const ghosts: string[] = [];
  let hubOper: RawSocketClient | null = null;
  let hub2WasLinked = false;

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    // A held ghost of the case must not outlive it (the pool account is
    // reused): KILL whatever still holds the case's nick on the hub.
    if (hubOper) {
      await sleep(1000);
      for (const n of ghosts) {
        try { hubOper.send(`KILL ${n} :held-live-alias cleanup`); } catch { /* gone */ }
      }
      await sleep(1000);
    }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    ghosts.length = 0;
    hubOper = null;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  });

  it("the leaf's live session does not end the hub's held session with a live alias", async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('hl');
    const Y = uniqueNick('hm');
    const { host: leafHost, port: leafPort } = leafAddress();

    hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);

    // P1 on the hub, hold on; A2, a second hub connection of the account,
    // attaches as its alias.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    ghosts.push(X);
    await sleep(1500);
    const r2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('ha') });
    const a2 = r2.client;
    bouncers.push(a2);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A2 attached to P1\'s session (live=2)').toBe(2);
    const sessHub = (await bouncerInfo(a2))?.sessionId;
    expect(sessHub, "the hub session's id").toBeTruthy();

    // P1's socket drops without a QUIT: the session holds, A2 still live.
    p1.close();
    bouncers.splice(bouncers.indexOf(p1), 1);
    let state = '';
    for (let i = 0; i < 10 && state !== 'holding'; i++) {
      await sleep(500);
      state = (await bouncerInfo(a2))?.state ?? '';
    }
    expect(state, "the hub session holds with A2 live").toBe('holding');

    let sessLeaf: string | undefined;
    let p3!: RawSocketClient;
    let mark = 0;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // The same account on the leaf, cut off from the hub: a session of
      // its own there.
      const r3 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: Y });
      p3 = r3.client;
      bouncers.push(p3);
      expect(await bouncerEnableHold(p3)).toBe(true);
      const info3 = await bouncerInfo(p3);
      expect(info3?.state, 'P3 has a live session on the leaf').toBe('active');
      sessLeaf = info3?.sessionId;
      expect(sessLeaf, "the leaf session's id").toBeTruthy();
      expect(sessLeaf, 'the leaf made a session of its own').not.toBe(sessHub);
      mark = a2.allParsedLines.length;
    });                   // relink: the leaf's BS C announces its live session
    await sleep(5000);

    const ended = closedOrKilled(a2, mark);
    expect(ended, `A2, a live device, is not closed (${ended.join(' | ')})`).toEqual([]);
    a2.send('PING :held-live-alias');
    const pong = await a2.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'held-live-alias', 8000);
    expect(pong.command, 'A2 is still connected').toBe('PONG');

    // Kept apart: A2's session is still the hub's own, held, under its
    // own id.
    const after = await bouncerInfo(a2);
    expect(after?.sessionId, "A2's session keeps the hub session's id").toBe(sessHub);
    expect(after?.state, "the hub session still holds").toBe('holding');
    // And the leaf's session is untouched: P3 live under its own id.
    const leafAfter = await bouncerInfo(p3);
    expect(leafAfter?.state, "P3's session is live").toBe('active');
    expect(leafAfter?.sessionId, "P3's session keeps its id").toBe(sessLeaf);

    // L2: a second leaf login attaches to the leaf's session. The hub
    // must not file it into its own.
    const l2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('hn') });
    bouncers.push(l2.client);
    await sleep(3000);
    const leafOper = await createLeafOperClient(leafHost, leafPort);
    clients.push(leafOper as unknown as RawSocketClient);
    const leafState = await runCheck(leafOper as unknown as RawSocketClient, Y);
    expect(leafState.aliases.filter(a => a.server === LEAF_NAME).length,
      "L2 attached to the leaf's session").toBeGreaterThan(0);
    const hubState = await runCheck(hubOper, X);
    expect.soft(hubState.aliases.filter(a => a.server === LEAF_NAME).map(a => a.numeric),
      "the hub filed no leaf alias into its own session").toEqual([]);

    // H2 then H3 on the hub: the second is an alias of the hub's session
    // (H2 may revive the held ghost). The leaf must not file it into its own.
    const h2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('ho') });
    bouncers.push(h2.client);
    ghosts.push(h2.nick);
    await sleep(1500);
    const h3 = await createSaslBouncerClient(account, password, { nick: uniqueNick('hp') });
    bouncers.push(h3.client);
    await sleep(3000);
    // Not vacuous: H3 did attach as an alias of the hub's session. (A clean
    // wait buffer: runCheck waits for the CHECK terminator, and the hub
    // oper's earlier CHECK left one behind.)
    hubOper.clearRawBuffer();
    const hubState2 = await runCheck(hubOper, X);
    expect(hubState2.aliases.filter(a => a.server === HUB_NAME).length,
      "H3 attached as an alias of the hub's session").toBeGreaterThan(0);
    // The leaf oper's earlier CHECK left a terminator behind as well.
    (leafOper as unknown as RawSocketClient).clearRawBuffer();
    const leafState2 = await runCheck(leafOper as unknown as RawSocketClient, Y);
    expect(leafState2.primary?.numeric, "the leaf's CHECK of Y answered").toBeTruthy();
    expect.soft(leafState2.aliases.filter(a => a.server === HUB_NAME).map(a => a.numeric),
      "the leaf filed no hub alias into its own session").toEqual([]);
  }, 240_000);

  it("after the hub's kept-apart session ends, a fresh hub login that loses to the leaf's session id takes it, and its held copy yields to the leaf's live one", async (ctx) => {
    if (!(await isSecondaryServerAvailable()) || !(await slotUp())) {
      console.warn('SKIPPED: needs the leaf and the slot');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('hq');
    const Y = uniqueNick('hr');
    const Z = uniqueNick('hs').slice(0, 8);
    const { host: leafHost, port: leafPort } = leafAddress();

    const hub = await ircOper();
    hubOper = hub;
    clients.push(hub);
    hub2WasLinked = await dropHub2(hub);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);

    // The kept-apart pair, as in the case above: the hub's session held
    // with A2 live, the leaf's live with P3 (Y).
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(await bouncerEnableHold(p1)).toBe(true);
    ghosts.push(X);
    await sleep(1500);
    const r2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('ht') });
    const a2 = r2.client;
    bouncers.push(a2);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A2 attached to P1's session (live=2)").toBe(2);
    const sessHub = (await bouncerInfo(a2))?.sessionId ?? '';
    p1.close();
    bouncers.splice(bouncers.indexOf(p1), 1);
    let state = '';
    for (let i = 0; i < 10 && state !== 'holding'; i++) {
      await sleep(500);
      state = (await bouncerInfo(a2))?.state ?? '';
    }
    expect(state, 'the hub session holds with A2 live').toBe('holding');

    let sessLeaf = '';
    let p3!: RawSocketClient;
    let p3Num = '';
    await acrossASplit(hub, LEAF_NAME, async () => {
      const r3 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: Y });
      p3 = r3.client;
      bouncers.push(p3);
      expect(await bouncerEnableHold(p3)).toBe(true);
      sessLeaf = (await bouncerInfo(p3))?.sessionId ?? '';
      expect(sessLeaf, 'the leaf made a session of its own').not.toBe(sessHub);
      p3Num = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(p3Num, "P3 is the leaf session's primary").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hub);
    });
    await sleep(5000);
    expect((await bouncerInfo(a2))?.sessionId, 'kept apart: the hub keeps its id').toBe(sessHub);
    expect((await bouncerInfo(p3))?.sessionId, 'kept apart: the leaf keeps its id').toBe(sessLeaf);

    // The hub's session ends (a KILL of its held ghost ends it, A2 too).
    const mA2 = a2.allParsedLines.length;
    hub.send(`KILL ${X} :held-live-alias: end the hub's session`);
    let gone: string[] = [];
    for (let i = 0; i < 16 && gone.length === 0; i++) {
      await sleep(500);
      gone = closedOrKilled(a2, mA2);
    }
    expect(gone.length, "the hub's session ended, A2 with it").toBeGreaterThan(0);
    bouncers.splice(bouncers.indexOf(a2), 1);
    await sleep(1500);

    // A fresh login on the hub makes a session of its own, and the two
    // converge on one id: BS C keeps the lexicographically lower one.  When
    // the fresh id is the lower the leaf simply takes it.  When the leaf's
    // is the lower, the leaf must tell the hub again -- the hub read the
    // leaf's announcement only at the relink, against the session it had
    // then -- and the hub's fresh session takes the leaf's id.  That is the
    // case this asserts: a login whose fresh id turned out the lower is
    // ended and another made (each id is new).
    let pf!: RawSocketClient;
    let pfNick = '';
    let leafId = sessLeaf;
    let viaReannounce = false;
    for (let attempt = 0; attempt < 5 && !viaReannounce; attempt++) {
      pfNick = `${Z}${attempt}`;
      const rf = await createSaslBouncerClient(account, password, { nick: pfNick });
      pf = rf.client;
      bouncers.push(pf);
      expect(rf.nick, 'PF registered on the hub').toBe(pfNick);
      expect(await bouncerEnableHold(pf)).toBe(true);
      ghosts.push(pfNick);
      // One id on both servers.
      let hubId = '';
      let p3Id = '';
      for (let i = 0; i < 12; i++) {
        hubId = (await bouncerInfo(pf))?.sessionId ?? '';
        p3Id = (await bouncerInfo(p3))?.sessionId ?? '';
        if (hubId && hubId === p3Id) break;
        await sleep(500);
      }
      expect(hubId, "the hub's fresh session and the leaf's converge on one id").toBe(p3Id);
      if (hubId === leafId) {
        viaReannounce = true;     // the hub took the leaf's id
      } else {
        // The fresh id was the lower: the leaf took it.  End the hub's
        // session (the leaf keeps its record: its primary is live) and
        // log in again.
        leafId = hubId;
        const mPf = pf.allParsedLines.length;
        hub.send(`KILL ${pfNick} :held-live-alias: another fresh session`);
        for (let i = 0; i < 16 && closedOrKilled(pf, mPf).length === 0; i++) await sleep(500);
        bouncers.splice(bouncers.indexOf(pf), 1);
        await sleep(1500);
      }
    }
    expect(viaReannounce, "a fresh hub session whose id lost to the leaf's took the leaf's id").toBe(true);
    expect(await checkSessionId(hub, pfNick), "the hub files PF under the leaf's session id").toBe(leafId);
    expect((await bouncerInfo(p3))?.sessionId, "the leaf's session keeps its id").toBe(leafId);
    const pfNum = (await check(hub, pfNick)).primary?.numeric ?? '';
    expect(pfNum, "PF's numeric").toMatch(NUMERIC);

    // PF's socket drops: the hub holds its copy. The leaf's copy is live,
    // and the leaf tells the hub (its primary's BS A): the hub's held copy
    // yields to P3. PF's ghost leaves the slot with one Q.
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    disconnectAbruptly(pf);
    bouncers.splice(bouncers.indexOf(pf), 1);
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso,
      ls => quitsOf(ls, pfNum).length > 0, 15_000);
    expect(quitsOf(slotLines, pfNum), "the slot heard PF's held face leave with one Q").toHaveLength(1);
    expect(await whoisServer(hub, pfNick), "the hub has no PF's nick").toBeNull();
    expect(await whoisServer(slotObs, pfNick), "the slot has no PF's nick").toBeNull();
    const hubY = await check(hub, Y);
    expect(hubY.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record is live").toMatch(/ACTIVE/);
    expect(sessionSlot(hubY), "the hub's record has P3 in its slot").toBe(p3Num);
    expect(await checkSessionId(hub, Y), 'under the one session id').toBe(leafId);
    p3.send('PING :held-live-alias-p3');
    expect((await p3.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'held-live-alias-p3', 8000)).command,
    'P3 is still connected').toBe('PONG');
  }, 300_000);
});
