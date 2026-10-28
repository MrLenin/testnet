import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  isSecondaryServerAvailable,
  createOperClient,
  runCheck,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  SLOT_NAME,
  SLOT,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  x3Numnick,
  nickIntros,
  closedOrKilled,
  linkPresent,
  waitLink,
  HUB_NAME,
  lastNick,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type CountedMember,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The full numeric (YYXXX) a P10 N introduction gives its user: the last word before the realname. */
const introNumeric = (line: string): string => {
  const words = line.split(' :')[0].trim().split(/\s+/);
  return words[words.length - 1];
};

/**
 * A same-nick merge the hub loses swaps the face the legacy slot knows
 * instead of introducing a second one (audit 0.3b).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * legacy slot, X3 behind it) hangs off the hub. During a leaf split the
 * same user is live on both sides under one account and one nick: P2 on
 * the leaf (connected first, so its nick TS is older), P1 on the hub
 * (which L and X3 know). At the relink the hub's same-nick convergence
 * (D.2) finds P1 newer and makes it an alias of P2.
 *
 * Before the fix the hub also relayed P2's N to L: L saw two clients
 * named X, collided them and KILLed one, and either KILL ends the whole
 * session (a KILL of any member ends the session by design).
 *
 * After the fix the hub withholds P2's N from legacy links (aware links
 * still get it) and tells L to renumber P1's face to P2 with one BX P:
 * L and X3 swap the numeric in place and keep the nick and the channels.
 * Nobody is killed; the slot routes X to the leaf; X3 holds P2's numeric;
 * a nick change right after the swap reaches the slot under the new
 * numeric; and a network KILL of the survivor still ends both devices.
 *
 * Needs the prod graph (hub + leaf + slot). When the slot or the leaf is
 * down the case is reported SKIPPED at run time (ctx.skip(), not
 * describe.skipIf, which is decided at module load).
 *
 * The prod graph has exactly two fork servers. The bed's multi profile
 * also links hub2 (the crdt-mesh tree's hub, IRCv3-aware) to the hub; it
 * hears the leaf user's N like any aware link, is not part of the merge,
 * and collides the nick the classic way, so the case takes hub2 off the
 * hub while it runs (hub2 retries its autoconnect only every 5 minutes)
 * and links it back afterwards.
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

/** The record's own primary slot as CHECK -b prints it ("BouncerSession:: <sessid> <state> <hs_client|->"). */
function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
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

describe('bouncer: a lost same-nick merge swaps the legacy face', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  let hub2WasLinked = false;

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
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // The split must never leave the leaf (or the slot and X3) off the bed,
    // nor hub2 when the case took it off.
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  });

  it('the hub losing a same-nick merge hands its face to the leaf user on the slot', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;

    const X = uniqueNick('sw');
    const X2 = uniqueNick('sx');
    const chan = uniqueChannel('w3sw');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    // An oper on the slot: WHOIS shows a non-oper "*.network" for the server.
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    slotObs.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);

    let p1!: RawSocketClient;
    let p2!: RawSocketClient;
    let leafOper!: RawSocketClient;
    let p1num = '';
    let p2num = '';
    let m1 = 0;
    let m2 = 0;
    let obsMark = 0;
    let sinceIso = '';

    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P2 on the leaf first: its nick TS is the older one.
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p2)).toBe(true);
      leafOper = await createLeafOperClient(leafHost, leafPort);
      clients.push(leafOper);
      p2num = (await runCheck(leafOper, X)).primary?.numeric ?? '';
      expect(p2num, "P2 is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // lastnick has 1 s resolution: start P1 well over a second later.
      await sleep(1500);
      const r1 = await createSaslBouncerClient(account, password, { nick: X });
      p1 = r1.client;
      bouncers.push(p1);
      expect(r1.nick, 'P1 registered as X on the hub').toBe(X);
      expect(await bouncerEnableHold(p1)).toBe(true);
      p1num = (await runCheck(hubOper, X)).primary?.numeric ?? '';
      expect(p1num, "P1 is the hub session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      p1.send(`JOIN ${chan}`);
      await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);

      // hub2 may have autoconnected back meanwhile: the merge runs without it.
      if (hub2WasLinked) await dropHub2(hubOper);

      m1 = p1.allParsedLines.length;
      m2 = p2.allParsedLines.length;
      obsMark = slotObs.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });                   // relink: the hub's D.2 finds P1 newer -> P1 becomes P2's alias
    await sleep(5000);

    expect(closedOrKilled(p1, m1), 'P1 survives').toEqual([]);
    expect(closedOrKilled(p2, m2), 'P2 survives').toEqual([]);

    // The merge ran on the hub: P1 is now an alias of the leaf's P2.
    const hubState = await runCheck(hubOper, X);
    expect(hubState.primary?.numeric, "the hub's primary for X is the leaf's P2").toBe(p2num);
    expect(hubState.aliases.map(a => a.numeric), 'P1 is an alias of P2 on the hub').toContain(p1num);

    expect(await whoisServer(slotObs, X), 'the slot routes X to the leaf').toBe(LEAF_NAME);
    const o3 = await createOperClient();
    clients.push(o3);
    expect(await x3Numnick(o3, X), "X3 holds P2's numeric").toBe((await runCheck(leafOper, X)).primary!.numeric);

    // The slot heard the swap in its own vocabulary: one BX P from P1's face
    // to P2's numeric, and never an N introducing P2 ahead of it.
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(p1num)} ${reEscape(p2num)} `);
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso, ls => ls.some(l => bxP.test(l)));
    const swaps = slotLines.filter(l => bxP.test(l));
    expect(swaps, 'exactly one BX P from the old face to P2 reached the slot').toHaveLength(1);
    // Sent by the hub itself (its server numeric is P1's prefix) and naming
    // the nick the slot keeps: "<hub> BX P <P1> <P2> <sessid|*> <X>".
    const hubYY = p1num.slice(0, 2);
    expect(swaps[0], "the BX P comes from the hub and carries X").toMatch(
      new RegExp(`^(?:@\\S+ )?${reEscape(hubYY)} BX P ${reEscape(p1num)} ${reEscape(p2num)} \\S+ ${reEscape(X)}$`));
    // The swap replaces the retraction: no Q from P1's numeric. (The slot
    // would drop one silently -- the numeric is P2's now -- so only the
    // wire shows a retraction sent alongside the swap.)
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${reEscape(p1num)} Q(?: |$)`).test(l)),
      'no Q from P1 reached the slot').toEqual([]);
    const swapAt = slotLines.findIndex(l => bxP.test(l));
    const p2Intros = nickIntros(slotLines, X).filter(l => introNumeric(l) === p2num);
    expect(nickIntros(slotLines.slice(0, swapAt), X).filter(l => introNumeric(l) === p2num),
      'no N for P2 reached the slot before the BX P').toEqual([]);
    expect(p2Intros, 'no N for P2 reached the slot at all (it would collide with the swapped face)').toEqual([]);

    // No KILL of either numeric: none reached the slot, and the slot sent
    // none to the hub (a collision KILL is the slot's own line).
    const kill = new RegExp(`^(?:@\\S+ )?\\S+ D (?:${reEscape(p1num)}|${reEscape(p2num)})(?: |$)`);
    expect(slotLines.filter(l => kill.test(l)), 'no KILL of P1 or P2 reached the slot').toEqual([]);
    expect(parsedServerLines('nefarious', sinceIso).filter(l => kill.test(l)),
      'no KILL of P1 or P2 reached the hub').toEqual([]);

    // The slot observer in the channel saw X stay: no QUIT, no KILL.
    const gone = slotObs.allParsedLines.slice(obsMark)
      .filter(m => (m.command === 'QUIT' && m.source?.nick?.toLowerCase() === X.toLowerCase())
        || (m.command === 'KILL' && m.params[0]?.toLowerCase() === X.toLowerCase()))
      .map(m => m.raw);
    expect(gone, `the slot kept X in ${chan}`).toEqual([]);

    // A line from the user right after its numeric changed: the slot already
    // holds the new numeric, so a nick change is a rename, not an unknown
    // numeric (which a stock server KILLs).
    p2.send(`NICK ${X2}`);
    await sleep(2000);
    expect(await whoisServer(slotObs, X2), 'the slot followed the nick change').toBe(LEAF_NAME);
    expect(closedOrKilled(p2, m2), 'P2 survives its nick change').toEqual([]);
    expect(closedOrKilled(p1, m1), 'P1 survives the nick change').toEqual([]);

    // A network KILL of the surviving primary still ends the whole session.
    hubOper.send(`KILL ${X2} :w3 kill check`);
    await sleep(3000);
    expect(closedOrKilled(p1, m1).length, 'the KILL ended P1 (the alias)').toBeGreaterThan(0);
    expect(closedOrKilled(p2, m2).length, 'the KILL ended P2 (the primary)').toBeGreaterThan(0);
  }, 240_000);

  /**
   * Every device of the losing primary moves with it (W3 12c-1, T12-2).
   *
   * The same split as above, and the hub's session also has a device: A1,
   * a second login on the hub, is P1's alias. At the relink the hub's D.2
   * makes P1 an alias of P2 and tells the slot to renumber P1's face to
   * P2. Before T12-2 only P1 followed P2: A1 stayed an alias of P1, now
   * itself an alias. A1's lines toward the slot went out under P1's
   * numeric, which the slot no longer knows (dropped), and the leaf never
   * learned of A1 at all (the hub's burst announced it under P1, whose N
   * the leaf refused).
   *
   * Now A1 follows P2 too, and the hub announces it (BX C): the leaf files
   * it as P2's alias, its PRIVMSG reaches the slot under P2's face, and,
   * when P2 quits, A1 -- the session's most recently active device -- is
   * promoted with no QUIT on the slot.
   */
  it("the losing primary's own device follows the winner: the leaf files it, its lines reach the slot, and it is promoted when the winner quits", async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;

    const X = uniqueNick('sd');
    const chan = uniqueChannel('w3sd');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    slotObs.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    // Both fork servers' counters before the account connects (the
    // observers above stay to the end).
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    let p1!: RawSocketClient;
    let p2!: RawSocketClient;
    let a1!: RawSocketClient;
    let p1num = '';
    let p2num = '';
    let a1num = '';
    let m1 = 0;
    let m2 = 0;
    let mA = 0;
    let obsMark = 0;
    let sinceIso = '';

    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P2 on the leaf first: its nick TS is the older one.
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p2)).toBe(true);
      p2num = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(p2num, "P2 is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // lastnick has 1 s resolution: start P1 well over a second later.
      await sleep(1500);
      const r1 = await createSaslBouncerClient(account, password, { nick: X });
      p1 = r1.client;
      bouncers.push(p1);
      expect(r1.nick, 'P1 registered as X on the hub').toBe(X);
      expect(await bouncerEnableHold(p1)).toBe(true);
      p1num = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(p1num, "P1 is the hub session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // A1, a second login on the hub: P1's device.
      const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('se') });
      a1 = ra.client;
      bouncers.push(a1);
      await sleep(1000);
      const hubSt = await check(hubOper, X);
      a1num = hubSt.aliases.find(al => al.locality === 'local')?.numeric ?? '';
      expect(a1num, "A1 is the hub session's local alias").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      expect(lastNick(a1).toLowerCase(), 'A1 carries X').toBe(X.toLowerCase());

      p1.send(`JOIN ${chan}`);
      await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
      await sleep(500);

      if (hub2WasLinked) await dropHub2(hubOper);

      m1 = p1.allParsedLines.length;
      m2 = p2.allParsedLines.length;
      mA = a1.allParsedLines.length;
      obsMark = slotObs.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });                   // relink: the hub's D.2 finds P1 newer -> P1 becomes P2's alias
    await sleep(5000);

    expect(closedOrKilled(p1, m1), 'P1 survives').toEqual([]);
    expect(closedOrKilled(p2, m2), 'P2 survives').toEqual([]);
    expect(closedOrKilled(a1, mA), 'A1 survives').toEqual([]);
    // The swap itself, as in the case above.
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(p1num)} ${reEscape(p2num)} `);
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso, ls => ls.some(l => bxP.test(l)));
    expect(slotLines.filter(l => bxP.test(l)), 'one BX P from P1\'s face to P2 reached the slot').toHaveLength(1);

    // A1 follows P2 on the hub, and the leaf files it as P2's alias.
    const hubSt = await check(hubOper, X);
    expect(hubSt.primary?.numeric, "the hub's X is the leaf's P2").toBe(p2num);
    expect(sessionSlot(hubSt), "the hub's record has P2 in its slot").toBe(p2num);
    expect(hubSt.aliases.find(al => al.numeric === p1num)?.primaryNumeric, 'the hub files P1 as P2\'s alias').toBe(p2num);
    expect.soft(hubSt.aliases.find(al => al.numeric === a1num)?.primaryNumeric, 'the hub has A1 follow P2').toBe(p2num);
    const leafSt = await check(leafOper, X);
    expect(leafSt.primary?.numeric, "the leaf's X is P2").toBe(p2num);
    expect(leafSt.aliases.find(al => al.numeric === p1num)?.primaryNumeric, 'the leaf files P1 as P2\'s alias').toBe(p2num);
    expect.soft(leafSt.aliases.find(al => al.numeric === a1num)?.primaryNumeric, 'the leaf files A1 as P2\'s alias').toBe(p2num);

    // A1's line reaches the slot, under the face the slot holds for X.
    const marker = `w3sd-${Date.now()}`;
    a1.send(`PRIVMSG ${chan} :${marker}`);
    let seen = false;
    for (let i = 0; i < 20 && !seen; i++) {
      seen = slotObs.allParsedLines.slice(obsMark).some(m => m.command === 'PRIVMSG'
        && (m.params[1] ?? '').includes(marker) && m.source?.nick?.toLowerCase() === X.toLowerCase());
      if (!seen) await sleep(250);
    }
    expect.soft(seen, "A1's PRIVMSG reached the slot from X").toBe(true);
    expect(await answers(a1, 'sd-a1'), 'A1 answers').toBe(true);

    // The counters follow the roles: P2 the leaf's live primary, P1 and A1
    // the hub's aliases. Nobody's count moved at the re-point.
    if (hub2WasLinked) await dropHub2(hubOper);
    const merged: CountedMember[] = [
      { role: 'live', home: LEAF_NAME }, { role: 'alias', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }];
    const hubMerged = expectedCounters(hubZ0, HUB_NAME, merged);
    expect.soft(await settledCounters(hubOper, hubMerged), "the hub's counters after the merge").toEqual(hubMerged);
    const leafMerged = expectedCounters(leafZ0, LEAF_NAME, merged);
    expect.soft(await settledCounters(leafOper, leafMerged), "the leaf's counters after the merge").toEqual(leafMerged);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the merge").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the merge").toEqual(NO_DRIFT);

    // P2 quits: the leaf promotes the session's most recently active
    // device, A1 (it just spoke), and the slot renumbers X to it -- no QUIT.
    const obs2 = slotObs.allParsedLines.length;
    const mA2 = a1.allParsedLines.length;
    const m12 = p1.allParsedLines.length;
    p2.send('QUIT :w3 12c-1 winner leaves');
    bouncers.splice(bouncers.indexOf(p2), 1);
    let prim = '';
    for (let i = 0; i < 30 && prim !== a1num; i++) {
      await sleep(500);
      prim = (await check(hubOper, X)).primary?.numeric ?? '';
    }
    expect(prim, "A1 is the hub's primary for X").toBe(a1num);
    expect((await check(leafOper, X)).primary?.numeric, "the leaf's X is A1").toBe(a1num);
    expect(closedOrKilled(a1, mA2), 'A1 survives the promote').toEqual([]);
    expect(closedOrKilled(p1, m12), 'P1 survives the promote').toEqual([]);
    expect(await whoisServer(slotObs, X), 'the slot routes X to the hub').toBe(HUB_NAME);
    const gone = slotObs.allParsedLines.slice(obs2)
      .filter(m => m.command === 'QUIT' && m.source?.nick?.toLowerCase() === X.toLowerCase())
      .map(m => m.raw);
    expect(gone, `the slot kept X in ${chan}`).toEqual([]);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);
    const promoted: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }];
    const hubP = expectedCounters(hubZ0, HUB_NAME, promoted);
    expect.soft(await settledCounters(hubOper, hubP), "the hub's counters after the promote").toEqual(hubP);
    const leafP = expectedCounters(leafZ0, LEAF_NAME, promoted);
    expect.soft(await settledCounters(leafOper, leafP), "the leaf's counters after the promote").toEqual(leafP);
  }, 300_000);
});
