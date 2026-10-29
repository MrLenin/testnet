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
  lastNick,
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
 * When the hub's kept-apart session later ends (its BS X names an id the
 * leaf kept apart), the leaf announces its own session to the hub again,
 * and the hub mirrors it: a fresh login on the hub attaches as an alias of
 * the leaf's primary -- one session, one id, one primary. A hub connection
 * leaving then never moves the leaf's record off its own live primary.
 *
 * A session made fresh on one side while the other's is live (a login in
 * no session turning +b) stays apart from it until the next link burst:
 * outside a burst neither side renames into the other's id, so the next
 * EB merges nothing one-sidedly.
 *
 * The bed's multi profile also links hub2 to the hub; the prod graph has
 * two fork servers, so the case takes hub2 off while it runs.
 *
 * RETIRED (W3 Task 10, 2026-10-27): the first two cases. Both start from
 * a session held on the hub with a live device (P1's socket dropped with
 * A2 attached). A dropped socket now goes through the disconnect rule a
 * QUIT does (bounce_promote_or_hold): A2 takes the session over at once,
 * and a held ghost of ours with a live device of its own copy lasts one
 * event-loop tick at most, by any route (a later login revives the ghost,
 * or elsewhere takes the session by the BX C session move; a restart
 * restores ghosts with no devices). The state is made on its holder, from
 * the holder's own disconnect, so a peer on another version (prod F2 is
 * not deployed in lockstep) does not bring it back. So BS C never meets
 * such a session at a burst. Case 1 cannot be re-derived on another
 * route. Case 2's kept-apart pair can: two logins on the hub and the leaf
 * within one round trip still form one (accepted, user 2026-10-27), and
 * injected link latency (netem) makes that reproducible; W3 Task 12 owns
 * that harness. The retire rule they guard (held = a held ghost and no live
 * device of its own copy) keeps its CMocka (bouncer_converge_cmocka) and
 * the one predicate the N time and BS C share (bounce_session_held). The
 * third case does not depend on the state and stays.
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

  // RETIRED (W3 Task 10): see the header. P1's dropped socket now hands
  // the hub's session to A2; at the relink the two live sessions converge.
  it.skip("the leaf's live session does not end the hub's held session with a live alias", async (ctx) => {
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

  // RETIRED (W3 Task 10): see the header; its kept-apart pair needs the
  // hub's held session with a live device at the relink. A pair kept apart
  // outside a burst (a +b login while the other server's session is live,
  // the third case) leaves the server with the newer session mirroring the
  // older one, so the re-announce at the newer one's end brings it nothing.
  // Two logins within one round trip still form the pair this case needs;
  // re-derive it with injected link latency (netem, W3 Task 12).
  it.skip("after the hub's kept-apart session ends, a fresh hub login attaches to the leaf's session, and a hub connection leaving never moves the leaf's record off its primary", async (ctx) => {
    if (!(await isSecondaryServerAvailable()) || !(await slotUp())) {
      console.warn('SKIPPED: needs the leaf and the slot');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('hq');
    const Y = uniqueNick('hr');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hub = await ircOper();
    hubOper = hub;
    clients.push(hub);
    hub2WasLinked = await dropHub2(hub);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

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

    // The hub's kept-apart session ended: the leaf announces its own to the
    // hub again, and the hub mirrors it.  A fresh hub login attaches as an
    // alias of the leaf's primary: one session, one id, one primary.
    // (Soft, so that a run without the mirror still reaches the check
    // below.)
    const rf = await createSaslBouncerClient(account, password, { nick: uniqueNick('hs') });
    const pf = rf.client;
    bouncers.push(pf);
    let pfInfo = await bouncerInfo(pf);
    for (let i = 0; i < 10 && (pfInfo?.live ?? 0) < 2; i++) {
      await sleep(500);
      pfInfo = await bouncerInfo(pf);
    }
    expect.soft(pfInfo?.sessionId, "the fresh hub login is in the leaf's session").toBe(sessLeaf);
    expect.soft(pfInfo?.live, 'two live devices: P3 and the hub login').toBe(2);
    expect.soft(lastNick(pf).toLowerCase(), "the hub login carries P3's nick").toBe(Y.toLowerCase());
    const leafY = await check(leafOper, Y);
    expect.soft(sessionSlot(leafY), "the leaf's record has P3 in its slot").toBe(p3Num);
    expect.soft(leafY.aliases.filter(al => al.server === HUB_NAME).length,
      "the leaf files the hub login as P3's alias").toBe(1);
    const hubY = await check(hub, Y);
    expect.soft(sessionSlot(hubY), "the hub's record has P3 in its slot").toBe(p3Num);

    // A second hub login, then the first one leaves.  The leaf's record
    // keeps P3, its own live primary, in its slot: no line from the hub
    // moves it onto a hub connection.
    const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('hu') });
    const pa = ra.client;
    bouncers.push(pa);
    await sleep(2000);
    pf.send('QUIT :held-live-alias: the first hub login leaves');
    bouncers.splice(bouncers.indexOf(pf), 1);
    await sleep(3000);
    const leafAfter = await check(leafOper, Y);
    expect(sessionSlot(leafAfter), "the leaf's record still has P3 in its slot").toBe(p3Num);
    expect(leafAfter.rawLines.find(l => /Session state::/.test(l)) ?? '', "the leaf's record is live").toMatch(/ACTIVE/);
    expect((await bouncerInfo(p3))?.sessionId, "P3's session keeps its id").toBe(sessLeaf);
    p3.send('PING :held-live-alias-p3');
    expect((await p3.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'held-live-alias-p3', 8000)).command,
    'P3 is still connected').toBe('PONG');
    // The second hub login is P3's alias too.
    expect((await bouncerInfo(pa))?.sessionId, "the second hub login is in the leaf's session").toBe(sessLeaf);
    expect(lastNick(pa).toLowerCase(), "it carries P3's nick").toBe(Y.toLowerCase());
    expect(sessionSlot(await check(hub, Y)), "the hub's record has P3 in its slot").toBe(p3Num);
  }, 300_000);

  /**
   * Re-derived for W3 12c-2b (user decision U3, 2026-10-28: a `+b` by a
   * same-account client in no session JOINS the account's session,
   * "including a session mirrored from the other server"). This case built
   * a kept-apart pair that way: PB's +b made a session of its own on the
   * hub while the hub mirrored the leaf's live one, and the case checked
   * that the next EB (the slot's) demoted nobody. A +b no longer makes that
   * pair: PB joins P3's session as its device. The pair can now only come
   * from two hold-ons (or logins) on F1 and F2 within one round trip, which
   * W3 12c-3 builds with injected latency (design item 15, its test 8).
   * What stays here: the join, and the next EB demotes and renames nobody.
   */
  it("a hub login in no session turns +b while the hub mirrors the leaf's live session: it joins that session, and the next EB demotes nobody", async (ctx) => {
    if (!(await isSecondaryServerAvailable()) || !(await slotUp())) {
      console.warn('SKIPPED: needs the leaf and the slot');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const Y = uniqueNick('hv');
    const Y2 = uniqueNick('hw');
    const B = uniqueNick('hx');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hub = await ircOper();
    hubOper = hub;
    clients.push(hub);
    hub2WasLinked = await dropHub2(hub);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // The account opts out of holding (a hub login with hold off), so the
    // next hub login, PB, gets no session.
    const q0 = await createSaslBouncerClient(account, password, { nick: uniqueNick('hy') });
    expect(await bouncerDisableHold(q0.client), 'hold off').toBe(true);
    q0.client.send('QUIT');
    q0.client.close();
    await sleep(1500);
    const rb = await createSaslBouncerClient(account, password, { nick: B });
    const pb = rb.client;
    bouncers.push(pb);
    expect(rb.nick, 'PB registered as B on the hub').toBe(B);
    expect(await checkSessionId(hub, B), 'PB is in no session').toBe('');

    // P3 on the leaf turns hold on: a session of its own, which the hub
    // mirrors.  PB stays in no session.
    const r3 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: Y });
    const p3 = r3.client;
    bouncers.push(p3);
    expect(await bouncerEnableHold(p3)).toBe(true);
    const sessLeaf = (await bouncerInfo(p3))?.sessionId ?? '';
    expect(sessLeaf, "the leaf session's id").not.toBe('');
    const p3Num = (await check(leafOper, Y)).primary?.numeric ?? '';
    expect(p3Num, "P3's numeric").toMatch(NUMERIC);
    let mirrored = '';
    for (let i = 0; i < 10 && mirrored !== sessLeaf; i++) {
      mirrored = await checkSessionId(hub, Y);
      if (mirrored !== sessLeaf) await sleep(500);
    }
    expect(mirrored, "the hub mirrors the leaf's session").toBe(sessLeaf);
    expect(await checkSessionId(hub, B), 'PB is still in no session').toBe('');
    // P3 takes another nick: P3's nick is the newer one.
    await sleep(1500);
    p3.send(`NICK ${Y2}`);
    await p3.waitForLine(new RegExp(` NICK :?${reEscape(Y2)}`, 'i'), 8000);
    // PB turns +b: it joins the leaf's session (the hub mirrors it), as
    // P3's device -- it takes P3's nick and the session's id; no session of
    // its own is made.
    const mPB = pb.allParsedLines.length;
    pb.send(`MODE ${B} +b`);
    for (let i = 0; i < 16 && !pb.allParsedLines.slice(mPB).some(m => / NOTE BOUNCER ALIAS_ATTACHED /.test(m.raw)); i++)
      await sleep(500);
    await sleep(1500);
    expect(lastNick(pb).toLowerCase(), "PB carries P3's nick").toBe(Y2.toLowerCase());
    expect((await bouncerInfo(pb))?.sessionId, "PB is in the leaf's session").toBe(sessLeaf);
    const leafJoined = await check(leafOper, Y2);
    expect(sessionSlot(leafJoined), "the leaf's record has P3 in its slot").toBe(p3Num);
    expect(leafJoined.aliases.filter(al => al.server === HUB_NAME).map(al => al.primaryNumeric),
      "the leaf files PB as P3's alias").toEqual([p3Num]);
    await sleep(2000);
    const m3 = p3.allParsedLines.length;
    const mB = pb.allParsedLines.length;

    // The next EB: the slot relinks, and both fork servers run the
    // post-burst reconcile.  Nobody is demoted or renamed: the one session
    // stands as it was.
    await acrossASplit(hub, SLOT_NAME, async () => {});
    await sleep(3000);
    expect(p3.allParsedLines.slice(m3).filter(m => m.command === 'NICK').map(m => m.raw), 'P3 is not renamed').toEqual([]);
    expect(pb.allParsedLines.slice(mB).filter(m => m.command === 'NICK').map(m => m.raw), 'PB is not renamed').toEqual([]);
    expect(lastNick(p3).toLowerCase(), 'P3 keeps its nick').toBe(Y2.toLowerCase());
    const leafY2 = await check(leafOper, Y2);
    expect(sessionSlot(leafY2), "the leaf's record has P3 in its slot").toBe(p3Num);
    expect(leafY2.aliases.filter(al => al.server === HUB_NAME).length, "the leaf's record lists PB").toBe(1);
    expect(sessionSlot(await check(hub, Y2)), "the hub's record has P3 in its slot").toBe(p3Num);
    expect((await bouncerInfo(p3))?.sessionId, "P3's session keeps its id").toBe(sessLeaf);
    expect((await bouncerInfo(pb))?.sessionId, 'PB stays in it').toBe(sessLeaf);
    for (const [c, t] of [[p3, 'hbp3'], [pb, 'hbpb']] as const) {
      c.send(`PING :${t}`);
      expect((await c.waitForParsedLine(
        m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === t, 8000)).command,
      `${t} answers`).toBe('PONG');
    }
  }, 300_000);
});
