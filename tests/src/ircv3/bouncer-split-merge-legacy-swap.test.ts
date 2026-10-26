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
});
