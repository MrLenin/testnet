import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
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
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type CountedMember,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { execFileSync } from 'node:child_process';
import { hub2Away, hub2Back } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * Two live primaries of one account, made on either side of a split under
 * different nicks, are one session after the relink.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user is connected on the hub;
 * the leaf splits away and the user connects there too, which makes a
 * session of its own under another nick. At the relink the two sessions
 * converge on one id (BS C keeps the lexicographically lower one), and
 * the two primaries merge: the newer connection becomes the older one's
 * alias, takes its nick, and its own socket is told so by the nick it had.
 *
 * Each server finds the other's primary under the session id the other
 * announced: the one that keeps its id knows the other's copy by the id
 * that copy had before it renamed. The second case makes the side that
 * keeps its id the one whose primary is the newer, so the merge is that
 * side's to make.
 *
 * The face the merge converts leaves the legacy side as a QUIT (one Q
 * toward the slot, so X3 drops it too), never as a silent BX P: a BX P
 * naming two numerics the slot both knows makes the slot drop the face
 * without telling X3, which keeps a phantom of it. The survivor keeps its
 * face on the slot and in X3.
 *
 * The client counters (LUSERS, MAP) follow the roles: the merge leaves the
 * converted connection counted as an alias on both servers -- on its own
 * server a socket that is not announced, on the other nowhere -- and a
 * KILL from the side that keeps its primary ends the session with every
 * count back where it was before the account connected.
 *
 * The bed's multi profile also links hub2 (a third fork server) to the
 * hub; the prod graph has two fork servers, so the file stops hub2's
 * container while it runs (hub2Away()/hub2Back()).  A SQUIT alone is not
 * enough: hub2 connects again by itself 30 s later, and a counter read in
 * that second sees five more servers (seen 2026-12-17, twice: every client
 * count right, `servers` 9 for 4).  The dropHub2() calls in the cases stay
 * for a bed whose hub2 could not be stopped.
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

/**
 * The session record's own primary slot as CHECK -b prints it
 * ("BouncerSession:: <sessid> <state> <hs_client|->"): the numeric, '-'
 * for an empty slot, undefined when CHECK printed no such line.
 */
function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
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

/** The id of the bouncer session CHECK -b files `nick` under ('' when none). */
async function checkSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const from = st.rawLines.findIndex(l => /Bouncer Session::/.test(l));
  const line = from < 0 ? '' : st.rawLines.slice(from).find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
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

/** BX P lines among `lines` whose old numeric is `numeric`. */
function bxpFrom(lines: string[], numeric: string): string[] {
  const re = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(numeric)} `);
  return lines.filter(l => re.test(l));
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

/** Poll WHOIS from `op` until no server has `nick` (~10 s); true when it is gone. */
async function nickGone(op: RawSocketClient, nick: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if ((await whoisServer(op, nick)) === null) return true;
    await sleep(500);
  }
  return false;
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

/** The idents an oper's CHECK nick!*@* lists for every client named `nick` (primaries and aliases), sorted. */
async function identsOf(op: RawSocketClient, nick: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${nick}!*@*`);
  // "Matching records found:: <n>" then RPL_ENDOFCHECK (291); no match is ERR_SEARCHNOMATCH (292).
  await op.waitForParsedLine(m => m.command === '291' || m.command === '292', 8000);
  const re = new RegExp(`^\\d+\\s+${reEscape(nick)}\\s+(\\S+)\\s+\\S+$`, 'i');
  return op.allParsedLines.slice(mark)
    .map(m => re.exec((m.params[m.params.length - 1] ?? '').trim())?.[1])
    .filter((s): s is string => s !== undefined)
    .sort();
}

/** Poll BOUNCER INFO on `c` until its session reports `live` connections (~10 s); the last count. */
async function waitLive(c: RawSocketClient, live: number): Promise<number> {
  let n = 0;
  for (let i = 0; i < 20 && n !== live; i++) {
    n = (await bouncerInfo(c))?.live ?? 0;
    if (n !== live) await sleep(500);
  }
  return n;
}

describe('bouncer: a split-merge of two primaries with different nicks', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  /** Nicks a held ghost of the case may still hold, per server, KILLed in cleanup. */
  const ghosts: { on: 'hub' | 'leaf'; nick: string }[] = [];
  /** The case's account, reset on both servers in cleanup. */
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;
  let hub2Stopped = false;

  beforeAll(() => { hub2Stopped = hub2Away(); }, 60_000);
  afterAll(async () => { await hub2Back(hub2Stopped); }, 300_000);

  afterEach(async () => {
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
        try { op?.send(`KILL ${g.nick} :split-merge cleanup`); } catch { /* gone */ }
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
            { host: where.host, port: where.port, nick: uniqueNick('smc') });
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

  it('two live primaries of one account with different nicks merge after a split', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const A = uniqueNick('da');
    const B = uniqueNick('db');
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

    // P1 on the hub (hold on, nick A).
    const r1 = await createSaslBouncerClient(account, password, { nick: A });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as A on the hub').toBe(A);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sessHub = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sessHub, "the hub session's id").not.toBe('');
    const p1Num = (await check(hubOper, A)).primary?.numeric ?? '';
    expect(p1Num, "P1's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: A }, { on: 'leaf', nick: B });

    // A split: P2 on the leaf (hold on, nick B) gets a session of its own.
    let p2!: RawSocketClient;
    let p2Num = '';
    let sessLeaf = '';
    let m1 = 0;
    let m2 = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(1500);   // P2's nick is the newer (lastnick has 1 s resolution)
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: B });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as B on the leaf').toBe(B);
      expect(await bouncerEnableHold(p2)).toBe(true);
      const info2 = await bouncerInfo(p2);
      expect(info2?.state, 'P2 has a live session on the leaf').toBe('active');
      sessLeaf = info2?.sessionId ?? '';
      expect(sessLeaf, 'the leaf made a session of its own').not.toBe(sessHub);
      p2Num = (await check(leafOper, B)).primary?.numeric ?? '';
      expect(p2Num, "P2 is the leaf session's primary").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
      m1 = p1.allParsedLines.length;
      m2 = p2.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // One session, under the lower id; the newer connection (P2) is the
    // older one's alias and carries its nick, told by the nick it had.
    expect((await bouncerInfo(p2))?.sessionId, 'one session').toBe((await bouncerInfo(p1))?.sessionId);
    expect((await bouncerInfo(p1))?.sessionId, 'under the id BS C keeps (the lower)')
      .toBe([sessHub, sessLeaf].sort()[0]);
    expect(lastNick(p2).toLowerCase(), 'the newer took the older nick').toBe(A.toLowerCase());
    const told = p2.allParsedLines.slice(m2).filter(m => m.command === 'NICK');
    expect(told.map(m => m.raw), 'P2 was told of one rename').toHaveLength(1);
    expect(told[0]?.raw ?? '', 'by the nick it had').toMatch(new RegExp(`^(?:@\\S+ )?:${reEscape(B)}!`, 'i'));
    expect(await waitLive(p1, 2), 'two live devices').toBe(2);
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    expect(closedOrKilled(p2, m2), 'P2 is not closed').toEqual([]);
    expect(await answers(p1, 'dn-p1'), 'P1 answers').toBe(true);
    expect(await answers(p2, 'dn-p2'), 'P2 answers').toBe(true);

    // Both servers: P1 in the primary slot, P2 its alias.
    for (const [name, op] of [['hub', hubOper], ['leaf', leafOper]] as const) {
      const st = await check(op, A);
      expect(st.primary?.numeric, `the ${name}'s A is P1`).toBe(p1Num);
      expect(sessionSlot(st), `the ${name}'s record has P1 in its primary slot`).toBe(p1Num);
      expect(st.aliases.find(al => al.numeric === p2Num)?.primaryNumeric, `the ${name} files P2 as P1's alias`)
        .toBe(p1Num);
    }

    // The counters follow the roles the merge left: P1 the hub's live
    // primary, P2 the leaf's alias. The leaf demoted P2 from its own live
    // primary (no longer announced); the hub converted the P2 the leaf's N
    // introduced into an alias (counted nowhere there).
    if (hub2WasLinked) await dropHub2(hubOper);
    const merged: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubMerged = expectedCounters(hubZ0, HUB_NAME, merged);
    expect.soft(await settledCounters(hubOper, hubMerged), "the hub's counters after the merge").toEqual(hubMerged);
    const leafMerged = expectedCounters(leafZ0, LEAF_NAME, merged);
    expect.soft(await settledCounters(leafOper, leafMerged), "the leaf's counters after the merge").toEqual(leafMerged);
    // BOUNCER STATUS recounts from the users each server knows: no drift.
    expect.soft(await recountDrift(hubOper), "the hub's recount after the merge").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the merge").toEqual(NO_DRIFT);

    // The slot and X3: the converted face left as one Q (never a silent BX
    // P); the survivor's face is unchanged. Nobody was KILLed.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(quitsOf(slotLines, p2Num), "the slot heard P2's face leave with one Q").toHaveLength(1);
    expect(bxpFrom(slotLines, p2Num), 'no BX P for the converted face reached the slot').toEqual([]);
    expect(killsOf(slotLines, [p1Num, p2Num]), 'no KILL reached the slot').toEqual([]);
    expect(await whoisServer(slotObs, B), 'slot dropped the converted face').toBeNull();
    expect(await whoisServer(slotObs, A), 'the slot places A on the hub').toBe(HUB_NAME);
    expect(await x3Numnick(o3, B), 'X3 dropped it').toBeNull();
    expect(await x3Numnick(o3, A), "X3 holds P1's numeric for A").toBe(p1Num);

    // A KILL from the keeper's side (the hub, where the surviving primary
    // is) ends the session: P1 and its alias P2 leave, and each count they
    // held is released once -- both servers are back at their counters
    // from before the account connected.
    hubOper.send(`KILL ${A} :counters after the merge`);
    expect(await nickGone(hubOper, A), 'the hub has no A').toBe(true);
    expect(await nickGone(leafOper, A), 'the leaf has no A').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the KILL").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the KILL").toEqual(NO_DRIFT);
  }, 240_000);

  it("the side whose session id wins holds the newer primary: it finds the other's primary under the id the other had, and merges into it", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const A = uniqueNick('dc');
    const B = uniqueNick('de');
    const N2 = uniqueNick('dn');   // the nick the winner's primary takes during the split
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P1 on the hub (hold on, nick A).
    const r1 = await createSaslBouncerClient(account, password, { nick: A });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sessHub = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sessHub, "the hub session's id").not.toBe('');
    const p1Num = (await check(hubOper, A)).primary?.numeric ?? '';
    expect(p1Num, "P1's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: A }, { on: 'hub', nick: N2 }, { on: 'leaf', nick: B }, { on: 'leaf', nick: N2 });

    // A split: P2 on the leaf (hold on, nick B), its own session.  BS C
    // will keep the lower of the two ids; that side's primary then takes
    // another nick, so it is the newer one and the side that keeps its id
    // is the one that must find the other's primary and merge into it --
    // under the id the other's N carried, before the other renamed.
    let p2!: RawSocketClient;
    let p2Num = '';
    let sessLeaf = '';
    let hubWins = false;
    let m1 = 0;
    let m2 = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: B });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as B on the leaf').toBe(B);
      expect(await bouncerEnableHold(p2)).toBe(true);
      sessLeaf = (await bouncerInfo(p2))?.sessionId ?? '';
      expect(sessLeaf, 'the leaf made a session of its own').not.toBe(sessHub);
      p2Num = (await check(leafOper, B)).primary?.numeric ?? '';
      expect(p2Num, "P2 is the leaf session's primary").toMatch(NUMERIC);
      hubWins = sessHub < sessLeaf;
      await sleep(1500);   // lastnick has 1 s resolution
      const winner = hubWins ? p1 : p2;
      winner.send(`NICK ${N2}`);
      await winner.waitForLine(new RegExp(` NICK :?${reEscape(N2)}`, 'i'), 8000);
      if (hub2WasLinked) await dropHub2(hubOper);
      m1 = p1.allParsedLines.length;
      m2 = p2.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);
    console.log(`[different-nick merge] the ${hubWins ? 'hub' : 'leaf'}'s id wins; its primary is the newer`);

    // The winner's primary (the newer) becomes the other's alias and takes
    // its nick, told by the nick it had; one session under the winning id.
    const newer = hubWins ? p1 : p2;
    const older = hubWins ? p2 : p1;
    const mNewer = hubWins ? m1 : m2;
    const newerNum = hubWins ? p1Num : p2Num;
    const olderNum = hubWins ? p2Num : p1Num;
    const olderNick = hubWins ? B : A;
    const olderHome = hubWins ? LEAF_NAME : HUB_NAME;
    expect(lastNick(newer).toLowerCase(), 'the newer took the older nick').toBe(olderNick.toLowerCase());
    const told = newer.allParsedLines.slice(mNewer).filter(m => m.command === 'NICK');
    expect(told.map(m => m.raw), 'the newer was told of one rename').toHaveLength(1);
    expect(told[0]?.raw ?? '', 'by the nick it had').toMatch(new RegExp(`^(?:@\\S+ )?:${reEscape(N2)}!`, 'i'));
    expect((await bouncerInfo(p1))?.sessionId, 'one session').toBe((await bouncerInfo(p2))?.sessionId);
    expect((await bouncerInfo(p1))?.sessionId, 'under the id BS C keeps (the lower)')
      .toBe(hubWins ? sessHub : sessLeaf);
    expect(await waitLive(older, 2), 'two live devices').toBe(2);
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    expect(closedOrKilled(p2, m2), 'P2 is not closed').toEqual([]);
    expect(await answers(p1, 'dn2-p1'), 'P1 answers').toBe(true);
    expect(await answers(p2, 'dn2-p2'), 'P2 answers').toBe(true);

    for (const [name, op] of [['hub', hubOper], ['leaf', leafOper]] as const) {
      const st = await check(op, olderNick);
      expect(st.primary?.numeric, `the ${name}'s ${olderNick} is the older primary`).toBe(olderNum);
      expect(sessionSlot(st), `the ${name}'s record has it in its primary slot`).toBe(olderNum);
      expect(st.aliases.find(al => al.numeric === newerNum)?.primaryNumeric,
        `the ${name} files the newer as its alias`).toBe(olderNum);
    }

    // The slot and X3: the newer one's face left as one Q; the older one's
    // is unchanged.  Nobody was KILLed.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(quitsOf(slotLines, newerNum), "the slot heard the newer face leave with one Q").toHaveLength(1);
    expect(bxpFrom(slotLines, newerNum), 'no BX P for the converted face reached the slot').toEqual([]);
    expect(killsOf(slotLines, [p1Num, p2Num]), 'no KILL reached the slot').toEqual([]);
    expect(await whoisServer(slotObs, N2), 'slot dropped the converted face').toBeNull();
    expect(await whoisServer(slotObs, olderNick), `the slot places ${olderNick} on its server`).toBe(olderHome);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, N2), 'X3 dropped it').toBeNull();
    expect(await x3Numnick(o3, olderNick), "X3 holds the older primary's numeric").toBe(olderNum);
  }, 240_000);

  it("after the merge the two copies split again: the hub's copy is held, the leaf's live under another nick, and at the relink the held one yields", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const A = uniqueNick('df');
    const B = uniqueNick('dg');
    const C = uniqueNick('dh');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // The plan's merge: P1 on the hub (A); a split; P2 on the leaf (B), its
    // own session; the relink merges them under one id, P2 P1's alias.
    // The two records keep their own tokens.
    const r1 = await createSaslBouncerClient(account, password, { nick: A });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const p1Num = (await check(hubOper, A)).primary?.numeric ?? '';
    expect(p1Num, "P1's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: A }, { on: 'leaf', nick: C }, { on: 'leaf', nick: A });
    let p2!: RawSocketClient;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(1500);
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: B });
      p2 = r2.client;
      bouncers.push(p2);
      expect(await bouncerEnableHold(p2)).toBe(true);
      if (hub2WasLinked) await dropHub2(hubOper);
    });
    await sleep(5000);
    expect(lastNick(p2).toLowerCase(), 'the merge made P2 P1\'s alias (it took A)').toBe(A.toLowerCase());
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect((await bouncerInfo(p2))?.sessionId, 'one session').toBe(sess);
    const p2Num = (await check(leafOper, A)).aliases.find(al => al.server === LEAF_NAME)?.numeric ?? '';
    expect(p2Num, "P2 is the leaf's alias").toMatch(NUMERIC);

    // Split again: the leaf promotes P2; P1's socket drops (the hub holds
    // it as A); P2 takes another nick (C).  One session, held on the hub,
    // live on the leaf.
    let mP2 = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, A);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted P2').toBe(LEAF_NAME);
      disconnectAbruptly(p1);
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, A, /HOLDING/), 'the hub holds the session as A').toMatch(/HOLDING/);
      expect((await check(hubOper, A)).primary?.numeric, "the hub's ghost is P1's").toBe(p1Num);
      p2.send(`NICK ${C}`);
      await p2.waitForLine(new RegExp(` NICK :?${reEscape(C)}`, 'i'), 8000);
      if (hub2WasLinked) await dropHub2(hubOper);
      mP2 = p2.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // The live copy wins: P2 is neither renamed nor demoted; the hub's held
    // ghost leaves (one Q toward the slot), and the hub's record follows P2
    // under the one id.
    const told = p2.allParsedLines.slice(mP2).filter(m => m.command === 'NICK');
    expect(told.map(m => m.raw), 'P2 is not renamed').toEqual([]);
    expect(lastNick(p2).toLowerCase(), 'P2 keeps C').toBe(C.toLowerCase());
    expect(closedOrKilled(p2, mP2), 'P2 is not closed').toEqual([]);
    expect(await answers(p2, 'dn3-p2'), 'P2 answers').toBe(true);
    const info2 = await bouncerInfo(p2);
    expect(info2?.state, "P2's session is live").toBe('active');
    expect(info2?.sessionId, 'under the one id').toBe(sess);
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(quitsOf(slotLines, p1Num), "the slot heard the hub's held ghost leave with one Q").toHaveLength(1);
    expect(killsOf(slotLines, [p1Num, p2Num]), 'no KILL reached the slot').toEqual([]);
    expect(await whoisServer(hubOper, A), 'the hub has no A').toBeNull();
    expect(await whoisServer(slotObs, A), 'the slot has no A').toBeNull();
    expect(await whoisServer(slotObs, C), 'the slot places C on the leaf').toBe(LEAF_NAME);
    const hubC = await check(hubOper, C);
    expect(hubC.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record is live").toMatch(/ACTIVE/);
    expect(sessionSlot(hubC), "the hub's record follows P2").toBe(p2Num);
    expect(await checkSessionId(hubOper, C), 'the hub keeps the one id').toBe(sess);
    expect(sessionSlot(await check(leafOper, C)), "the leaf's record has P2 in its slot").toBe(p2Num);

    // The counters: P2 is the session's one connection, live on the leaf;
    // the hub's held ghost that yielded (BS C) is counted nowhere, on the
    // hub or on the leaf, which learned it by N and was told it left by
    // BX X.
    if (hub2WasLinked) await dropHub2(hubOper);
    const live: CountedMember[] = [{ role: 'live', home: LEAF_NAME }];
    const hubLive = expectedCounters(hubZ0, HUB_NAME, live);
    expect.soft(await settledCounters(hubOper, hubLive), "the hub's counters after the yield").toEqual(hubLive);
    const leafLive = expectedCounters(leafZ0, LEAF_NAME, live);
    expect.soft(await settledCounters(leafOper, leafLive), "the leaf's counters after the yield").toEqual(leafLive);

    // A KILL from the keeper's side (the leaf, whose live copy won) ends
    // the session; both servers are back where they were.
    leafOper.send(`KILL ${C} :counters after the yield`);
    expect(await nickGone(leafOper, C), 'the leaf has no C').toBe(true);
    expect(await nickGone(hubOper, C), 'the hub has no C').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
  }, 300_000);

  /**
   * Every device of the demoted primary moves with it (W3 12c-1, T12-2).
   *
   * Case 1's merge, with a device: during the split a second login on the
   * leaf (A2) attaches to P2's session as its alias. At the relink the
   * leaf demotes P2, the newer primary, into an alias of P1. Before T12-2
   * only P2 followed P1: A2 stayed an alias of P2 -- now itself an alias --
   * under the nick B nobody else carries, and P1's later nick changes
   * never reached it (the lockstep follows a device's own primary).
   *
   * Now A2 follows P1 as well: its socket is told of the rename by the
   * nick it had (":B!... NICK A"), it is filed as P1's alias on both
   * servers, and a NICK of P1 reaches it (lockstep).
   *
   * W3 12c-2a: P2 and A2 also take P1's face (its ident, A) on both
   * servers -- before, the leaf kept P2's (B) for both and the hub kept it
   * for A2 -- and each, having chghost, is told by the ident it had.
   */
  it("the demoted primary's own device follows the survivor: told of the rename, filed as its alias on both servers, and in lockstep after", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const A = uniqueNick('dj');
    const B = uniqueNick('dk');
    const N3 = uniqueNick('dl');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // P1 on the hub (hold on, nick A).
    const r1 = await createSaslBouncerClient(account, password, { nick: A });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as A on the hub').toBe(A);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const p1Num = (await check(hubOper, A)).primary?.numeric ?? '';
    expect(p1Num, "P1's numeric").toMatch(NUMERIC);
    ghosts.push({ on: 'hub', nick: A }, { on: 'leaf', nick: B }, { on: 'hub', nick: N3 });

    // A split: P2 on the leaf (hold on, nick B, the newer) and its device A2.
    let p2!: RawSocketClient;
    let a2!: RawSocketClient;
    let p2Num = '';
    let a2Num = '';
    let m1 = 0;
    let m2 = 0;
    let mA = 0;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(1500);   // P2's nick is the newer (lastnick has 1 s resolution)
      const r2 = await createSaslBouncerClient(account, password,
        { host: leafHost, port: leafPort, nick: B, extraCaps: ['chghost'] });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as B on the leaf').toBe(B);
      expect(await bouncerEnableHold(p2)).toBe(true);
      const ra = await createSaslBouncerClient(account, password,
        { host: leafHost, port: leafPort, nick: uniqueNick('dm'), extraCaps: ['chghost'] });
      a2 = ra.client;
      bouncers.push(a2);
      expect(await waitLive(p2, 2), "A2 attached to P2's session").toBe(2);
      const st = await check(leafOper, B);
      p2Num = st.primary?.numeric ?? '';
      expect(p2Num, "P2 is the leaf session's primary").toMatch(NUMERIC);
      a2Num = st.aliases.find(al => al.locality === 'local')?.numeric ?? '';
      expect(a2Num, "A2 is P2's alias on the leaf").toMatch(NUMERIC);
      expect(lastNick(a2).toLowerCase(), 'A2 carries B').toBe(B.toLowerCase());
      expect(await identsOf(leafOper, B), "P2 and A2 carry P2's ident").toEqual([B, B]);
      if (hub2WasLinked) await dropHub2(hubOper);
      m1 = p1.allParsedLines.length;
      m2 = p2.allParsedLines.length;
      mA = a2.allParsedLines.length;
    });
    await sleep(5000);

    // The merge: P2 and A2 each take A, each told once, by the nick it had.
    expect(lastNick(p2).toLowerCase(), 'P2 took A').toBe(A.toLowerCase());
    const toldP2 = p2.allParsedLines.slice(m2).filter(m => m.command === 'NICK');
    expect(toldP2.map(m => m.raw), 'P2 was told of one rename').toHaveLength(1);
    const toldA2 = a2.allParsedLines.slice(mA).filter(m => m.command === 'NICK');
    expect.soft(toldA2.map(m => m.raw), 'A2 was told of one rename').toHaveLength(1);
    expect.soft(toldA2[0]?.raw ?? '', 'by the nick it had').toMatch(new RegExp(`^(?:@\\S+ )?:${reEscape(B)}!\\S+ NICK :?${reEscape(A)}$`, 'i'));
    expect.soft(lastNick(a2).toLowerCase(), 'A2 took A').toBe(A.toLowerCase());
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    expect(closedOrKilled(p2, m2), 'P2 is not closed').toEqual([]);
    expect(closedOrKilled(a2, mA), 'A2 is not closed').toEqual([]);
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect((await bouncerInfo(p2))?.sessionId, 'P2 is in the one session').toBe(sess);
    expect((await bouncerInfo(a2))?.sessionId, 'A2 is in the one session').toBe(sess);
    expect(await waitLive(p1, 3), 'three live connections').toBe(3);

    // Both servers: P1 in the primary slot, P2 and A2 its aliases.
    for (const [name, op] of [['hub', hubOper], ['leaf', leafOper]] as const) {
      const st = await check(op, A);
      expect(st.primary?.numeric, `the ${name}'s A is P1`).toBe(p1Num);
      expect(sessionSlot(st), `the ${name}'s record has P1 in its primary slot`).toBe(p1Num);
      expect(st.aliases.find(al => al.numeric === p2Num)?.primaryNumeric, `the ${name} files P2 as P1's alias`)
        .toBe(p1Num);
      expect.soft(st.aliases.find(al => al.numeric === a2Num)?.primaryNumeric, `the ${name} files A2 as P1's alias`)
        .toBe(p1Num);
      expect.soft(st.aliases.find(al => al.numeric === a2Num)?.nick?.toLowerCase(), `the ${name}'s A2 carries A`)
        .toBe(A.toLowerCase());
    }

    // The face (W3 12c-2a, the alias core): every connection named A
    // carries P1's ident (A) on both servers. P2 and A2 are each told once,
    // after the rename, under the ident they had (":A!B@host CHGHOST A host").
    expect.soft(await identsOf(leafOper, A), "the leaf's every A carries P1's ident").toEqual([A, A, A]);
    expect.soft(await identsOf(hubOper, A), "the hub's every A carries P1's ident").toEqual([A, A, A]);
    const chghost = new RegExp(`^(?:@\\S+ )?:${reEscape(A)}!${reEscape(B)}@\\S+ CHGHOST ${reEscape(A)} \\S+$`, 'i');
    for (const [who, c, mark] of [['P2', p2, m2], ['A2', a2, mA]] as const) {
      const told = c.allParsedLines.slice(mark).filter(m => m.command === 'CHGHOST').map(m => m.raw);
      expect.soft(told, `${who} was told of its new ident once`).toHaveLength(1);
      expect.soft(told[0] ?? '', `${who}'s CHGHOST names the ident it had`).toMatch(chghost);
      // The rename first, then the face.
      const lines = c.allParsedLines.slice(mark).map(m => m.command);
      expect.soft(lines.indexOf('NICK'), `${who} hears the rename before the CHGHOST`).toBeLessThan(lines.indexOf('CHGHOST'));
    }

    // Lockstep: P1's nick change reaches both devices.
    const mP2n = p2.allParsedLines.length;
    const mA2n = a2.allParsedLines.length;
    p1.send(`NICK ${N3}`);
    await p1.waitForLine(new RegExp(` NICK :?${reEscape(N3)}`, 'i'), 8000);
    const lockstep = new RegExp(`^(?:@\\S+ )?:${reEscape(A)}!\\S+ NICK :?${reEscape(N3)}$`, 'i');
    let p2Told = false;
    let a2Told = false;
    for (let i = 0; i < 20 && !(p2Told && a2Told); i++) {
      p2Told = p2.allParsedLines.slice(mP2n).some(m => lockstep.test(m.raw));
      a2Told = a2.allParsedLines.slice(mA2n).some(m => lockstep.test(m.raw));
      if (!(p2Told && a2Told)) await sleep(250);
    }
    expect(p2Told, "P2 follows P1's nick").toBe(true);
    expect(a2Told, "A2 follows P1's nick").toBe(true);
    // Its own server renamed it. (The hub's copy of a leaf alias keeps the
    // nick it had until the alias is announced again: the primary's server
    // renames only its own aliases -- pre-existing for every remote alias,
    // registered; lines from the alias reach the hub's users under the
    // primary's nick.)
    const leafN3 = await check(leafOper, N3);
    expect(leafN3.aliases.find(al => al.numeric === a2Num)?.nick?.toLowerCase(), "the leaf's A2 carries the new nick")
      .toBe(N3.toLowerCase());
    expect(leafN3.aliases.find(al => al.numeric === a2Num)?.primaryNumeric, "the leaf's A2 follows P1").toBe(p1Num);
    expect((await check(hubOper, N3)).aliases.find(al => al.numeric === a2Num)?.primaryNumeric,
      "the hub's A2 follows P1").toBe(p1Num);

    // The counters follow the roles: P1 the hub's live primary, P2 and A2
    // the leaf's aliases. The re-point moved no count.
    if (hub2WasLinked) await dropHub2(hubOper);
    const merged: CountedMember[] = [
      { role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubMerged = expectedCounters(hubZ0, HUB_NAME, merged);
    expect.soft(await settledCounters(hubOper, hubMerged), "the hub's counters after the merge").toEqual(hubMerged);
    const leafMerged = expectedCounters(leafZ0, LEAF_NAME, merged);
    expect.soft(await settledCounters(leafOper, leafMerged), "the leaf's counters after the merge").toEqual(leafMerged);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the merge").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the merge").toEqual(NO_DRIFT);

    // The leaf's record now mirrors the hub's session (the demote installed
    // P1 in its slot): a member's end from a leaf device goes to the hub,
    // which holds the session, and ends it there (12b M3: a mirror read as
    // held by nobody would end only the leaf's copy).
    const mP2e = p2.allParsedLines.length;
    const mA2e = a2.allParsedLines.length;
    const mP1e = p1.allParsedLines.length;
    a2.clearRawBuffer();
    a2.send('BOUNCER SET HOLD off');
    await a2.waitForParsedLine(m => / (NOTE|FAIL) BOUNCER /.test(m.raw), 8000);
    const endedP2 = async (c: RawSocketClient, mark: number): Promise<string> => {
      for (let i = 0; i < 40; i++) {
        const e = c.allParsedLines.slice(mark).find(m => m.command === 'ERROR');
        if (e) return e.raw;
        await sleep(250);
      }
      return '';
    };
    expect(await endedP2(p2, mP2e), "P2, the leaf's device, ended with the session").toMatch(/Bouncer session ended/);
    expect(await endedP2(a2, mA2e), 'A2, which asked, ended with the session').toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(p2), 1);
    bouncers.splice(bouncers.indexOf(a2), 1);
    expect(userLog('nefarious', [LEAF_NAME, `session ${sess} (hold off): it ends here`]).length,
      'the hub, which holds the session, ended it at the leaf\'s request').toBeGreaterThan(0);
    expect(closedOrKilled(p1, mP1e), 'P1 carries on').toEqual([]);
    expect((await bouncerInfo(p1))?.state, 'P1 is in no session').toBe('none');

    // A KILL of P1 leaves every count where it was before the account
    // connected.
    hubOper.send(`KILL ${N3} :counters after the merge`);
    expect(await nickGone(hubOper, N3), 'the hub has no N3').toBe(true);
    expect(await nickGone(leafOper, N3), 'the leaf has no N3').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the KILL").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the KILL").toEqual(NO_DRIFT);
  }, 300_000);
});
