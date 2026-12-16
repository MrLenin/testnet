import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  IRC_OPER,
  uniqueChannel,
  recountDrift,
  NO_DRIFT,
  stableCounters,
  settledCounters,
  expectedCounters,
  parsedServerLines,
  type Counters,
  type CountedMember,
  type IRCMessage,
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
import { netemOffAll, hubLeafDelay, loginRace } from '../helpers/netem.js';
import { bedWhole } from '../helpers/bed-control.js';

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
 *
 * REVIVED (W3 Task 12c-3, design item 15 / register row 345): the second
 * case, re-derived with injected link latency (helpers/netem.ts,
 * loginRace): two logins of the account on the hub and the leaf within one
 * round trip (1.5 s each way) form the kept-apart pair directly, live on
 * both sides, and the hub's session ends by a KILL of its primary. The
 * first case stays retired (its subject, BS C meeting a held session with
 * a live device of its own copy at a burst, is holder-side and lasts one
 * tick; latency does not stop the holder's own promote). Design test 8
 * (the fresh-session race converges) is the two cases after the third:
 * the race by +b, ended on one side, and the race by logins, converged at
 * the next link burst after an unrelated one (the slot's) changed nothing.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';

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

/** An oper on the hub that may write account metadata (draft/metadata-2). */
async function metadataOper(): Promise<RawSocketClient> {
  const op = await createRawSocketClient();
  await op.capLs();
  await op.capReq(['draft/metadata-2']);
  op.capEnd();
  op.register(uniqueNick('hmo'));
  await op.waitForNumeric('001', 10_000);
  await sleep(500);
  op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await op.waitForNumeric('381', 5000);
  return op;
}

/** `account`'s hold preference, written as an oper (it reaches every
 * server: the account-target METADATA is relayed). */
async function holdPref(op: RawSocketClient, account: string, on: boolean): Promise<void> {
  op.send(`METADATA *${account} SET draft/persistence/hold private :${on ? 1 : 0}`);
  const r = await op.waitForParsedLine(m => m.command === '761' || m.command === 'FAIL', 8000);
  expect(r.command, `setup: ${account}'s hold preference is ${on ? 'on' : 'off'} (${r.raw})`).toBe('761');
  await sleep(500);
}

/** The lines of a fork server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: 'nefarious' | 'nefarious2', parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** The session ids `BOUNCER LISTSESSIONS *` on `op`'s server lists for `account`. */
async function accountSessions(op: RawSocketClient, account: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  const out: string[] = [];
  for (const r of rows) {
    // ":<server> 780 <me> <account> <sessid> <name> <state> ..."
    const f = r.split(' ');
    const at = f.indexOf(account);
    if (at > 2 && f[at + 1]) out.push(f[at + 1]);
  }
  return out.sort();
}

/** The nicks `op`'s server lists in `chan` (NAMES; status prefixes dropped), sorted. */
async function namesOf(op: RawSocketClient, chan: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send(`NAMES ${chan}`);
  await op.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 10_000);
  const nicks = op.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .map(n => n.replace(/^[@+%~&!]+/, '').toLowerCase());
  op.clearRawBuffer();
  return [...new Set(nicks)].sort();
}

describe('bouncer: BS C keeps a held session that still has a live device', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const ghosts: string[] = [];
  let hubOper: RawSocketClient | null = null;
  let hub2WasLinked = false;
  let hub2Stopped = false;

  beforeAll(() => {
    // A run that died mid-case may have left a delay on a link. hub2 (an
    // older third fork server) reconnects on its own every 30 s and its
    // burst holds back the hub's toward the leaf: stopped for the file.
    netemOffAll();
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

  // REVIVED (W3 Task 12c-3): retired in W3 Task 10 (its kept-apart pair
  // came from the hub's session held with a live device at a relink, a
  // state that lasts one tick since then); re-derived with injected link
  // latency: two logins of the account on the hub and the leaf within one
  // round trip (1.5 s each way) make the pair, live on both sides.
  it("after the hub's kept-apart session ends, a fresh hub login attaches to the leaf's session, and a hub connection leaving never moves the leaf's record off its primary", async (ctx) => {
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
    const mo = await metadataOper();
    clients.push(mo);
    await holdPref(mo, account, true);

    // The kept-apart pair: P1 (X) on the hub and P3 (Y) on the leaf log in
    // within one round trip; each makes a session of its own.
    const race = await loginRace(account, password, X, Y);
    const p1 = race.hub;
    const p3 = race.leaf;
    bouncers.push(p1, p3);
    const sessHub = (await bouncerInfo(p1))?.sessionId ?? '';
    const sessLeaf = (await bouncerInfo(p3))?.sessionId ?? '';
    expect(sessHub, 'setup: the hub login made a session').not.toBe('');
    expect(sessLeaf, 'setup: the leaf login made a session of its own (else the race was lost)').not.toBe('');
    expect(sessLeaf, 'setup: two sessions').not.toBe(sessHub);
    expect(userLog('nefarious', [`new session ${sessLeaf} of ${account} stays apart from ours ${sessHub}`]).length,
      'the hub keeps the leaf\'s session apart').toBeGreaterThan(0);
    expect(userLog('nefarious2', [`new session ${sessHub} of ${account} stays apart from ours ${sessLeaf}`]).length,
      'the leaf keeps the hub\'s session apart').toBeGreaterThan(0);
    const p3Num = (await check(leafOper, Y)).primary?.numeric ?? '';
    expect(p3Num, "P3 is the leaf session's primary").toMatch(NUMERIC);
    expect(await recountDrift(hub), "the hub's recount while apart").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount while apart").toEqual(NO_DRIFT);

    // The hub's session ends (a KILL of its primary ends it).
    const mP1 = p1.allParsedLines.length;
    hub.send(`KILL ${X} :held-live-alias: end the hub's session`);
    let gone: string[] = [];
    for (let i = 0; i < 16 && gone.length === 0; i++) {
      await sleep(500);
      gone = closedOrKilled(p1, mP1);
    }
    expect(gone.length, "the hub's session ended, P1 with it").toBeGreaterThan(0);
    bouncers.splice(bouncers.indexOf(p1), 1);
    await sleep(2000);

    // The hub's kept-apart session ended: the leaf announces its own to the
    // hub again, and the hub mirrors it.  A fresh hub login attaches as an
    // alias of the leaf's primary: one session, one id, one primary.
    expect(await accountSessions(hub, account), "the hub mirrors the leaf's session").toEqual([sessLeaf]);
    const rf = await createSaslBouncerClient(account, password, { nick: uniqueNick('hs') });
    const pf = rf.client;
    bouncers.push(pf);
    let pfInfo = await bouncerInfo(pf);
    for (let i = 0; i < 10 && (pfInfo?.live ?? 0) < 2; i++) {
      await sleep(500);
      pfInfo = await bouncerInfo(pf);
    }
    expect(pfInfo?.sessionId, "the fresh hub login is in the leaf's session").toBe(sessLeaf);
    expect(pfInfo?.live, 'two live devices: P3 and the hub login').toBe(2);
    expect(lastNick(pf).toLowerCase(), "the hub login carries P3's nick").toBe(Y.toLowerCase());
    const leafY = await check(leafOper, Y);
    expect(sessionSlot(leafY), "the leaf's record has P3 in its slot").toBe(p3Num);
    expect(leafY.aliases.filter(al => al.server === HUB_NAME).length,
      "the leaf files the hub login as P3's alias").toBe(1);
    const hubY = await check(hub, Y);
    expect(sessionSlot(hubY), "the hub's record has P3 in its slot").toBe(p3Num);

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
    expect(await accountSessions(hub, account), 'one session on the hub').toEqual([sessLeaf]);
    expect(await accountSessions(leafOper, account), 'one session on the leaf').toEqual([sessLeaf]);
    expect(await recountDrift(hub), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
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

  /** The MODE echo `c` gets for its own `mode` change, or a FAIL (10 s). */
  async function modeReply(c: RawSocketClient, mark: number, mode: '+b' | '-b'): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const hit = c.allParsedLines.slice(mark).find(m => (m.command === 'MODE' && (m.params[1] ?? '').includes(mode.slice(1))
        && (m.params[1] ?? '').startsWith(mode[0])) || m.command === 'FAIL');
      if (hit) return hit.raw;
      await sleep(500);
    }
    return '';
  }

  /**
   * W3 12c design test 8 (the fresh-session race converges), by +b: two
   * clients of one account in no session turn +b on the hub and the leaf
   * within one round trip (1.5 s each way). Each server creates a session
   * of its own, and each BS C reaches the other outside a burst while the
   * receiver's own session is live: both stay apart (bounce_bsc_fresh_apart,
   * "stays apart" on both sides), with no counter drift. Then the hub's
   * ends (its client turns hold off): the leaf announces its session to
   * the hub again (the BS X re-announce), the hub mirrors it, and the hub
   * client's next +b joins it -- one session and one primary on both.
   */
  it("design test 8: two clients in no session turn +b on the hub and the leaf within one round trip; the sessions stay apart both ways; when the hub's ends, the leaf's is announced again and a +b joins it", async (ctx) => {
    if (!(await isSecondaryServerAvailable()) || !(await slotUp())) {
      console.warn('SKIPPED: needs the leaf and the slot');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('ra');
    const Y = uniqueNick('rb');
    const { host: leafHost, port: leafPort } = leafAddress();
    const hub = await ircOper();
    hubOper = hub;
    clients.push(hub);
    hub2WasLinked = await dropHub2(hub);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const mo = await metadataOper();
    clients.push(mo);
    await holdPref(mo, account, false);
    const hubZ0: Counters = await stableCounters(hub);
    const leafZ0: Counters = await stableCounters(leafOper);

    // H on the hub and J on the leaf, both in no session.
    const rh = await createSaslBouncerClient(account, password, { nick: X });
    const h = rh.client;
    bouncers.push(h);
    const rj = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: Y });
    const j = rj.client;
    bouncers.push(j);
    expect(await checkSessionId(hub, X), 'setup: H is in no session').toBe('');
    expect(await checkSessionId(leafOper, Y), 'setup: J is in no session').toBe('');

    // Both turn +b within one round trip.
    const mH = h.allParsedLines.length;
    const mJ = j.allParsedLines.length;
    hubLeafDelay(1500);
    try {
      h.send(`MODE ${X} +b`);
      j.send(`MODE ${Y} +b`);
      expect(await modeReply(h, mH, '+b'), "H's +b is taken").toMatch(/ MODE .*\+b/);
      expect(await modeReply(j, mJ, '+b'), "J's +b is taken").toMatch(/ MODE .*\+b/);
      await sleep(4500);   // each BS C lands on the other 1.5 s later
    } finally {
      netemOffAll();
    }
    await sleep(1000);
    const sessH = (await bouncerInfo(h))?.sessionId ?? '';
    const sessJ = (await bouncerInfo(j))?.sessionId ?? '';
    expect(sessH, "H's +b made a session").not.toBe('');
    expect(sessJ, "J's +b made a session of its own (else the race was lost)").not.toBe('');
    expect(sessJ, 'two sessions').not.toBe(sessH);
    expect(userLog('nefarious', [`new session ${sessJ} of ${account} stays apart from ours ${sessH}`]).length,
      "the hub keeps the leaf's session apart").toBeGreaterThan(0);
    expect(userLog('nefarious2', [`new session ${sessH} of ${account} stays apart from ours ${sessJ}`]).length,
      "the leaf keeps the hub's session apart").toBeGreaterThan(0);
    expect(await accountSessions(hub, account), 'the hub lists only its own').toEqual([sessH]);
    expect(await accountSessions(leafOper, account), 'the leaf lists only its own').toEqual([sessJ]);
    expect(await recountDrift(hub), "the hub's recount while apart").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount while apart").toEqual(NO_DRIFT);
    const jNum = (await check(leafOper, Y)).primary?.numeric ?? '';
    expect(jNum, "J's numeric").toMatch(NUMERIC);

    // The hub's session ends: H turns hold off.
    const sinceEnd = new Date().toISOString();
    const mH2 = h.allParsedLines.length;
    h.send(`MODE ${X} -b`);
    expect(await modeReply(h, mH2, '-b'), "H's -b is taken").toMatch(/ MODE .*-b/);
    await sleep(3000);
    expect(parsedServerLines('nefarious', sinceEnd).filter(l => l.includes(` BS C ${account} ${sessJ} `)).length,
      "the leaf announced its session to the hub again").toBeGreaterThan(0);
    expect(await accountSessions(hub, account), "the hub mirrors the leaf's session").toEqual([sessJ]);

    // H's +b joins it: J's device, under J's nick and the session's id.
    const mH3 = h.allParsedLines.length;
    h.send(`MODE ${X} +b`);
    for (let i = 0; i < 16 && !h.allParsedLines.slice(mH3).some(m => / NOTE BOUNCER ALIAS_ATTACHED /.test(m.raw)); i++)
      await sleep(500);
    await sleep(1500);
    expect(lastNick(h).toLowerCase(), "H carries J's nick").toBe(Y.toLowerCase());
    expect((await bouncerInfo(h))?.sessionId, "H is in the leaf's session").toBe(sessJ);
    // Exactly one session and one primary on both servers.
    expect(await accountSessions(hub, account), 'one session on the hub').toEqual([sessJ]);
    expect(await accountSessions(leafOper, account), 'one session on the leaf').toEqual([sessJ]);
    for (const [op, where] of [[hub, 'hub'], [leafOper, 'leaf']] as const) {
      const st = await check(op, Y);
      expect(st.primary?.numeric, `the ${where}'s primary is J`).toBe(jNum);
      expect(sessionSlot(st), `the ${where}'s record has J in its slot`).toBe(jNum);
      expect(st.aliases.filter(al => al.server === HUB_NAME).map(al => al.primaryNumeric),
        `the ${where} files H as J's alias`).toEqual([jNum]);
    }
    const members: CountedMember[] = [{ role: 'live', home: LEAF_NAME }, { role: 'alias', home: HUB_NAME }];
    const hubWant = expectedCounters(hubZ0, HUB_NAME, members);
    expect.soft(await settledCounters(hub, hubWant), "the hub's counters").toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, members);
    expect.soft(await settledCounters(leafOper, leafWant), "the leaf's counters").toEqual(leafWant);
    expect(await recountDrift(hub), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 300_000);

  /**
   * W3 12c design test 8 (the fresh-session race converges), by logins,
   * at the next link burst. Two logins of one account on the hub (H) and
   * the leaf (J) within one round trip make two sessions kept apart; each
   * gets a device on its own server (H2, J2) and channels. An unrelated
   * end of burst (the slot relinks; both fork servers run the post-burst
   * reconcile) demotes and renames nobody: the pair stays as it was (the
   * assertion carried from bouncer-held-live-alias-bsc's U3 re-derivation,
   * W3 12c-2b review). The next hub-leaf burst converges them: the
   * cross-sessid rename (one id), then the post-burst reconcile demote (one
   * primary; T12-2 re-points the loser's devices): the loser's device
   * follows the survivor. NAMES agree on
   * the hub, the leaf and the slot for the survivor's own channel and the
   * one both were in; the session is in no channel only the loser joined
   * (ruling W3-T12c-3-a: L heard the loser's face QUIT), and the loser's
   * socket and device are told they left it.
   */
  it("design test 8: two logins on the hub and the leaf within one round trip stay apart; the slot's end of burst changes nothing; the next hub-leaf burst converges them: one id, one primary, the loser's device follows, NAMES agree everywhere, the loser's own channel left", async (ctx) => {
    if (!(await isSecondaryServerAvailable()) || !(await slotUp())) {
      console.warn('SKIPPED: needs the leaf and the slot');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('rc');
    const Y = uniqueNick('rd');
    const chA = uniqueChannel('w3ra');
    const chB = uniqueChannel('w3rb');
    const chC = uniqueChannel('w3rc');
    const { host: leafHost, port: leafPort } = leafAddress();
    const hub = await ircOper();
    hubOper = hub;
    clients.push(hub);
    hub2WasLinked = await dropHub2(hub);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const slotOp = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotOp);
    const mo = await metadataOper();
    clients.push(mo);
    await holdPref(mo, account, true);
    const hubZ0: Counters = await stableCounters(hub);
    const leafZ0: Counters = await stableCounters(leafOper);

    const race = await loginRace(account, password, X, Y);
    const h = race.hub;
    const j = race.leaf;
    bouncers.push(h, j);
    const sessH = (await bouncerInfo(h))?.sessionId ?? '';
    const sessJ = (await bouncerInfo(j))?.sessionId ?? '';
    expect(sessH, 'setup: the hub login made a session').not.toBe('');
    expect(sessJ, 'setup: the leaf login made a session of its own (else the race was lost)').not.toBe('');
    expect(sessJ, 'setup: two sessions').not.toBe(sessH);
    expect(userLog('nefarious', [`new session ${sessJ} of ${account} stays apart from ours ${sessH}`]).length,
      "the hub keeps the leaf's session apart").toBeGreaterThan(0);
    expect(userLog('nefarious2', [`new session ${sessH} of ${account} stays apart from ours ${sessJ}`]).length,
      "the leaf keeps the hub's session apart").toBeGreaterThan(0);
    expect(await recountDrift(hub), "the hub's recount while apart").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount while apart").toEqual(NO_DRIFT);

    // A device of each, on its own server; channels.
    const rh2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('re') });
    const h2 = rh2.client;
    bouncers.push(h2);
    const rj2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('rf') });
    const j2 = rj2.client;
    bouncers.push(j2);
    await sleep(2000);
    expect((await bouncerInfo(h2))?.sessionId, "H2 is the hub session's device").toBe(sessH);
    expect((await bouncerInfo(j2))?.sessionId, "J2 is the leaf session's device").toBe(sessJ);
    expect(lastNick(h2).toLowerCase(), 'H2 carries X').toBe(X.toLowerCase());
    expect(lastNick(j2).toLowerCase(), 'J2 carries Y').toBe(Y.toLowerCase());
    for (const [c, ch] of [[h, chA], [j, chB], [h, chC], [j, chC]] as const) {
      c.send(`JOIN ${ch}`);
      await c.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === ch.toLowerCase(), 8000);
    }
    // A plain observer in every channel on each server: a member's NAMES
    // lists every member, invisible ones too.
    const observers: RawSocketClient[] = [];
    for (const where of [PRIMARY_SERVER, { host: leafHost, port: leafPort }, SLOT]) {
      const o = await createRawSocketClient(where.host, where.port);
      clients.push(o);
      await o.capLs();
      o.capEnd();
      o.register(uniqueNick('rob'));
      await o.waitForNumeric('001', 20_000);
      for (const ch of [chA, chB, chC]) {
        o.send(`JOIN ${ch}`);
        await o.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === ch.toLowerCase(), 8000);
      }
      observers.push(o);
    }
    await sleep(2000);
    const sids = async (): Promise<string[]> =>
      Promise.all([h, h2, j, j2].map(async c => (await bouncerInfo(c))?.sessionId ?? ''));
    const marks = [h, h2, j, j2].map(c => c.allParsedLines.length);
    const nickLines = (): string[] => [h, h2, j, j2].flatMap((c, i) =>
      c.allParsedLines.slice(marks[i]).filter(m => m.command === 'NICK').map(m => m.raw));

    // The slot relinks: an end of burst on both fork servers that has
    // nothing to do with the pair. Nobody is demoted or renamed.
    await acrossASplit(hub, SLOT_NAME, async () => {});
    await sleep(3000);
    expect(nickLines(), "the slot's end of burst renames nobody").toEqual([]);
    expect(await sids(), 'nobody changes session').toEqual([sessH, sessH, sessJ, sessJ]);
    expect(await accountSessions(hub, account), 'the hub still lists only its own').toEqual([sessH]);
    expect(await accountSessions(leafOper, account), 'the leaf still lists only its own').toEqual([sessJ]);
    expect(sessionSlot(await check(hub, X)), "the hub's primary is still H").toBe((await check(hub, X)).primary?.numeric);

    // Each primary's numeric, to find the losing face's Q on the slot.
    const hNum = (await check(hub, X)).primary?.numeric ?? '';
    const jNum = (await check(leafOper, Y)).primary?.numeric ?? '';
    expect(hNum, "H's numeric").toMatch(NUMERIC);
    expect(jNum, "J's numeric").toMatch(NUMERIC);

    // The next hub-leaf burst converges the pair: the cross-sessid rename
    // (one id), then the post-burst reconcile demote (one primary).
    const sinceBurst = new Date().toISOString();
    const bMarks = new Map<RawSocketClient, number>();
    for (const c of [h, h2, j, j2, ...observers]) bMarks.set(c, c.allParsedLines.length);
    await acrossASplit(hub, LEAF_NAME, async () => {});
    await sleep(6000);
    const burstLog = (ctr: 'nefarious' | 'nefarious2', re: RegExp): string[] => {
      const r = spawnSync('docker', ['logs', '--since', sinceBurst, ctr], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter(l => re.test(l));
    };
    const renamed = [...burstLog('nefarious', /cross-sessid convergence .* renaming local session/),
      ...burstLog('nefarious2', /cross-sessid convergence .* renaming local session/)];
    expect(renamed.length, 'one side renamed its session into the other\'s id (cross-sessid convergence)').toBeGreaterThan(0);
    const demoted = [...burstLog('nefarious', /post-burst reconcile: demoted local primary/),
      ...burstLog('nefarious2', /post-burst reconcile: demoted local primary/)];
    expect(demoted.length, 'then the post-burst reconcile demoted one primary').toBeGreaterThan(0);
    const after = await sids();
    const survivorId = after[0];
    expect(new Set(after).size, `one session id for every device (${after.join(' ')})`).toBe(1);
    expect([sessH, sessJ], 'one of the two ids').toContain(survivorId);
    const nicks = [h, h2, j, j2].map(c => lastNick(c).toLowerCase());
    expect(new Set(nicks).size, `one nick for every device (${nicks.join(' ')})`).toBe(1);
    const N = nicks[0];
    expect([X.toLowerCase(), Y.toLowerCase()], "one of the two nicks").toContain(N);
    const loserNick = N === X.toLowerCase() ? Y : X;
    expect(await accountSessions(hub, account), 'one session on the hub').toEqual([survivorId]);
    expect(await accountSessions(leafOper, account), 'one session on the leaf').toEqual([survivorId]);
    const hubSt = await check(hub, N);
    const leafSt = await check(leafOper, N);
    const pNum = hubSt.primary?.numeric ?? '';
    expect(pNum, 'the survivor').toMatch(NUMERIC);
    expect(leafSt.primary?.numeric, 'one primary on both servers').toBe(pNum);
    for (const [st, where] of [[hubSt, 'hub'], [leafSt, 'leaf']] as const) {
      expect(st.aliases.length, `the ${where} files three devices`).toBe(3);
      expect(st.aliases.filter(al => al.primaryNumeric !== pNum).map(al => al.numeric),
        `every device the ${where} files follows the survivor`).toEqual([]);
    }
    const survivorOnHub = hubSt.primary?.server === HUB_NAME;
    // L heard the losing face leave once: exactly one Q for its numeric
    // (W3 12c-3 fix 1, M-3; the split took the leaf's users from L by its
    // SQUIT, not by Q lines).
    {
      const faceNum = survivorOnHub ? jNum : hNum;
      const slotLines = await waitParsedServerLines(SLOT.container, sinceBurst,
        ls => quitsOf(ls, faceNum).length > 0, 10_000);
      await sleep(1000);
      expect(quitsOf(parsedServerLines(SLOT.container, sinceBurst), faceNum),
        `the slot got one Q for the losing face ${faceNum}`).toHaveLength(1);
      void slotLines;
    }
    // The loser's device follows the survivor (T12-2).
    const loserDevice = survivorOnHub ? j2 : h2;
    expect(lastNick(loserDevice).toLowerCase(), "the loser's device carries the survivor's nick").toBe(N);
    expect((await bouncerInfo(loserDevice))?.sessionId, "the loser's device is in the survivor's session").toBe(survivorId);
    // NAMES agree on the hub, the leaf and the slot.
    const views: Record<string, { hub: string[]; leaf: string[]; slot: string[] }> = {};
    for (const ch of [chA, chB, chC])
      views[ch] = { hub: await namesOf(observers[0], ch), leaf: await namesOf(observers[1], ch), slot: await namesOf(observers[2], ch) };
    console.log(`NAMES after the convergence (survivor ${N}, on the ${survivorOnHub ? 'hub' : 'leaf'}): ${JSON.stringify(views)}`);
    for (const ch of [chA, chB, chC]) {
      const v = views[ch];
      if (JSON.stringify(v.hub) !== JSON.stringify(v.leaf) || JSON.stringify(v.hub) !== JSON.stringify(v.slot)) {
        // Evidence for a mismatch: each fork server's CHECK of the channel.
        for (const [op, where] of [[hub, 'hub'], [leafOper, 'leaf']] as const) {
          op.clearRawBuffer();
          const m0 = op.allParsedLines.length;
          op.send(`CHECK ${ch}`);
          await sleep(2500);
          console.log(`CHECK ${ch} on the ${where}:\n` + op.allParsedLines.slice(m0).map(m => m.raw).join('\n'));
        }
      }
    }
    // The survivor's own channel and the one both were in: every server
    // lists the survivor, none the loser's nick.
    const loserOwn = survivorOnHub ? chB : chA;
    for (const ch of [survivorOnHub ? chA : chB, chC]) {
      const v = views[ch];
      expect(v.leaf, `the leaf's NAMES ${ch} agree with the hub's`).toEqual(v.hub);
      expect(v.slot, `the slot's NAMES ${ch} agree with the hub's`).toEqual(v.hub);
      expect(v.hub, `${ch} lists the survivor`).toContain(N);
      expect(v.hub, `${ch} no longer lists the loser's nick`).not.toContain(loserNick.toLowerCase());
    }
    // The loser's own channel (joined while the pair was kept apart): the
    // session is not in it (ruling W3-T12c-3-a: every server agrees with
    // L, which heard the loser's face QUIT). No session user on any
    // server; the loser's socket and its device are told they left it
    // (PART, as U1's joiner is); every server's members of it saw the
    // loser's face leave once, with L's text. Before the fix the survivor's
    // server kept the converted face there as a real member, under the
    // survivor's nick (register row 371(1)).
    {
      const v = views[loserOwn];
      const loser = survivorOnHub ? j : h;
      const partsOf = (c: RawSocketClient): string[] => c.allParsedLines.slice(bMarks.get(c) ?? 0)
        .filter(m => m.command === 'PART' && (m.params[0] ?? '').toLowerCase() === loserOwn.toLowerCase()).map(m => m.raw);
      // What an observer saw of the loser's face since the relink: the
      // split's QUIT and the netjoin's JOIN came first where the loser is
      // remote (the hub's and the slot's view when the leaf loses), so
      // count from the face's last JOIN into the channel, if any.
      const leavesSeen = (o: RawSocketClient): string[] => {
        const lines = o.allParsedLines.slice(bMarks.get(o) ?? 0);
        const isLoser = (m: IRCMessage): boolean =>
          (m.source?.nick ?? '').toLowerCase() === loserNick.toLowerCase();
        let from = 0;
        lines.forEach((m, i) => {
          if (m.command === 'JOIN' && isLoser(m)
              && (m.params[0] ?? '').toLowerCase() === loserOwn.toLowerCase()) from = i + 1;
        });
        return lines.slice(from).filter(m => isLoser(m) && (m.command === 'QUIT'
          || (m.command === 'PART' && (m.params[0] ?? '').toLowerCase() === loserOwn.toLowerCase()))).map(m => m.raw);
      };
      const seen = observers.map(leavesSeen);
      console.log(`the loser's face leaving, as each observer saw it (hub, leaf, slot): ${JSON.stringify(seen)}; `
        + `the loser's PARTs: ${JSON.stringify(partsOf(loser))}, its device's: ${JSON.stringify(partsOf(loserDevice))}`);
      expect(v.leaf, `the leaf's NAMES ${loserOwn} agree with the hub's`).toEqual(v.hub);
      expect(v.slot, `the slot's NAMES ${loserOwn} agree with the hub's`).toEqual(v.hub);
      expect([...v.hub, ...v.leaf, ...v.slot], `no server lists the survivor in the loser's own ${loserOwn}`).not.toContain(N);
      expect([...v.hub, ...v.leaf, ...v.slot], `no server lists the loser's nick in ${loserOwn}`).not.toContain(loserNick.toLowerCase());
      expect(partsOf(loser), `the loser's socket is told it left ${loserOwn}`).toHaveLength(1);
      expect(partsOf(loserDevice), `so is the loser's device`).toHaveLength(1);
      for (const [i, where] of [[0, 'hub'], [1, 'leaf'], [2, 'slot']] as const)
        expect(seen[i], `the ${where}'s member of ${loserOwn} saw the loser's face leave once`).toHaveLength(1);
      const text = (raw: string): string => raw.replace(/^(@\S+ )?:\S+ QUIT :?/, '');
      expect(text(seen[0][0] ?? ''), "the hub's members were told L's QUIT text").toBe(text(seen[2][0] ?? '-'));
      expect(text(seen[1][0] ?? ''), "the leaf's members were told L's QUIT text").toBe(text(seen[2][0] ?? '-'));
    }
    for (const [c, t] of [[h, 'rch'], [h2, 'rch2'], [j, 'rcj'], [j2, 'rcj2']] as const) {
      c.send(`PING :${t}`);
      expect((await c.waitForParsedLine(
        m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === t, 8000).catch(() => null))?.command,
      `${t} answers`).toBe('PONG');
    }
    const home = (c: RawSocketClient): string => (c === h || c === h2 ? HUB_NAME : LEAF_NAME);
    const survivor = survivorOnHub ? h : j;
    const members: CountedMember[] = [h, h2, j, j2].map(c => ({ role: c === survivor ? 'live' : 'alias', home: home(c) }));
    // And the three observers, plain users on the hub, the leaf and the slot.
    members.push({ role: 'live', home: HUB_NAME }, { role: 'live', home: LEAF_NAME }, { role: 'live', home: SLOT_NAME });
    const hubWant = expectedCounters(hubZ0, HUB_NAME, members);
    expect.soft(await settledCounters(hub, hubWant), "the hub's counters").toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, members);
    expect.soft(await settledCounters(leafOper, leafWant), "the leaf's counters").toEqual(leafWant);
    expect(await recountDrift(hub), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 360_000);
});
