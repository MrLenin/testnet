import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import * as tls from 'node:tls';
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
  connectClient,
  ownNick,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  type CheckBouncerState,
  type CountedMember,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { CH_CAPS, tagOf } from '../helpers/chathistory-bed.js';
import { hub2Away, hub2Back } from '../helpers/bed-control.js';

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
 * and collides the nick the classic way (two fresh logins carry two
 * session ids, which the same-link successor rule does not cover), so
 * hub2's container is stopped while this file runs and started again at
 * the end, as the sibling bouncer files do.  A SQUIT alone does not keep
 * it away: the bed relinks it within 30 to 60 seconds (the server class's
 * connectfreq, CONNECTFREQUENCY 60), and a relink between a case's last
 * check and its counter read added a server and failed the counters.
 * dropHub2() stays for a run on a bed whose hub2 could not be stopped.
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

/** NAMES `chan` as `c` sees it: the member tokens ("@nick", "nick"), sorted. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .sort();
}

/**
 * The member rows of an oper's CHECK `chan` for `nick`: '~' for an alias
 * membership, '@' or '+' for a real one with that status, ' ' for a plain
 * one (RPL_CHANUSER: "<oplvl> <clones><zombie><status><nick> (...)").
 */
async function chanRows(op: RawSocketClient, chan: string, nick: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${chan}`);
  // "Total users::" closes a channel's report; no such channel is ERR_SEARCHNOMATCH (292).
  await op.waitForParsedLine(m => /Total users::/.test(m.params[m.params.length - 1] ?? '')
    || m.command === '292', 8000);
  const re = new RegExp(`([~@%+ ])${reEscape(nick)} \\(`, 'i');
  return op.allParsedLines.slice(mark).filter(m => m.command === '287')
    .map(m => re.exec(m.params[m.params.length - 1] ?? '')?.[1])
    .filter((s): s is string => s !== undefined)
    .sort();
}

/** The idents an oper's CHECK nick!*@* lists for every client named `nick` (primaries and aliases). */
async function identsOf(op: RawSocketClient, nick: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${nick}!*@*`);
  // "Matching records found:: <n>" then RPL_ENDOFCHECK (291); no match is ERR_SEARCHNOMATCH.
  await op.waitForParsedLine(m => m.command === '291' || m.command === '292', 8000);
  const re = new RegExp(`^\\d+\\s+${reEscape(nick)}\\s+(\\S+)\\s+\\S+$`, 'i');
  return op.allParsedLines.slice(mark)
    .map(m => re.exec((m.params[m.params.length - 1] ?? '').trim())?.[1])
    .filter((s): s is string => s !== undefined)
    .sort();
}

/**
 * The P10 lines among `lines` that name `numeric` as their source or as a
 * word -- also inside a BURST member list ("NUM,NUM2", "NUM:o").
 */
function naming(lines: string[], numeric: string): string[] {
  const re = new RegExp(`(?:^| |:|,)${reEscape(numeric)}(?: |$|,|:)`);
  return lines.filter(l => re.test(l.replace(/^@\S+ /, '')));
}

/** An oper's MODE #chan as `op` sees it: the 324 reply's mode string and parameters. */
async function modeOf(op: RawSocketClient, chan: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`MODE ${chan}`);
  const r = await op.waitForParsedLine(m => m.command === '324' || m.command === '403', 8000);
  return r.command === '324' ? r.params.slice(2).join(' ') : '(no channel)';
}

/** The numeric a JOIN of `chan` by `c` (no key) is answered with: 475, 473, ... or 'JOIN'. */
async function joinAnswer(c: RawSocketClient, chan: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`JOIN ${chan}`);
  const r = await c.waitForParsedLine(m => (m.command === 'JOIN'
    && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase())
    || (/^4\d\d$/.test(m.command) && (m.params[1] ?? '').toLowerCase() === chan.toLowerCase()), 8000);
  return r.command;
}

/** A TLS connection to the hub (6697) logged in with SASL PLAIN as `nick`, with `caps` (sasl among them). */
async function tlsSaslClient(account: string, password: string, nick: string, user: string,
                             caps: string[] = ['sasl']) {
  const lines: string[] = [];
  let buf = '';
  const sock = tls.connect({ host: '127.0.0.1', port: 6697, rejectUnauthorized: false });
  const send = (l: string): void => { sock.write(l + '\r\n'); };
  sock.on('data', d => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (line.startsWith('PING')) { send('PONG' + line.slice(4)); continue; }
      lines.push(line);
    }
  });
  sock.on('error', () => { /* closed by the test */ });
  await new Promise<void>((res, rej) => { sock.once('secureConnect', () => res()); sock.once('error', rej); });
  const waitFor = async (re: RegExp, from = 0, ms = 10_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = lines.slice(from).find(l => re.test(l));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; since ${from}: ${JSON.stringify(lines.slice(from))}`);
  };
  send(`CAP REQ :${caps.join(' ')}`);
  send(`NICK ${nick}`);
  send(`USER ${user} 0 * :tls face`);
  await waitFor(/ CAP .* ACK /);
  send('AUTHENTICATE PLAIN');
  await waitFor(/^AUTHENTICATE/);
  send('AUTHENTICATE ' + Buffer.from(`${account}\0${account}\0${password}`).toString('base64'));
  await waitFor(/ 903 /);
  send('CAP END');
  await waitFor(/ 001 /, 0, 15_000);
  await sleep(1000);
  return { sock, send, lines, waitFor };
}

/** `CHATHISTORY <args>` on a TLS client with the CH caps: every row of the batch (command, msgid, what follows the target). */
async function tlsRows(c: Awaited<ReturnType<typeof tlsSaslClient>>, args: string):
  Promise<{ cmd: string; msgid: string; text: string }[]> {
  const from = c.lines.length;
  c.send(`CHATHISTORY ${args}`);
  await c.waitFor(/:\S+ BATCH -hist\d+\s*$|FAIL CHATHISTORY/, from, 12_000);
  return c.lines.slice(from).filter(l => /^@[^ ]*batch=hist/.test(l)).map(l => {
    const m = /^@\S+ :\S+ (\S+) \S+ ?(.*)$/.exec(l);
    return { cmd: m?.[1] ?? '', msgid: tagOf(l, 'msgid') ?? '', text: m?.[2] ?? '' };
  });
}

describe('bouncer: a lost same-nick merge swaps the legacy face', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  let hub2WasLinked = false;
  let hub2Stopped = false;

  beforeAll(() => { hub2Stopped = hub2Away(); }, 60_000);
  afterAll(async () => { await hub2Back(hub2Stopped); }, 300_000);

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
   * when P2 quits, A1 -- the device with the latest clock the leaf was told -- is
   * promoted with no QUIT on the slot.
   *
   * W3 12c-2a: the slot renumbers P1's face to P2 in the channel P1 was
   * in, with its op. The hub and the leaf hold the same (P2 a real member
   * with P1's op, P1 and A1 alias members of it), so A1, promoted later,
   * is a real member everywhere too. P1 and A1 take P2's face (its ident)
   * on both servers, and a device with chghost is told. After the swap
   * nothing on the slot names P1 or A1 until P2 leaves.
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
    // P1's and P2's idents differ: the face P1 and A1 take is visible.
    const U1 = `u1${X.slice(-5)}`;
    const U2 = `u2${X.slice(-5)}`;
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
      const r2 = await createSaslBouncerClient(account, password,
        { host: leafHost, port: leafPort, nick: X, user: U2 });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p2)).toBe(true);
      p2num = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(p2num, "P2 is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // lastnick has 1 s resolution: start P1 well over a second later.
      await sleep(1500);
      const r1 = await createSaslBouncerClient(account, password, { nick: X, user: U1, extraCaps: ['chghost'] });
      p1 = r1.client;
      bouncers.push(p1);
      expect(r1.nick, 'P1 registered as X on the hub').toBe(X);
      expect(await bouncerEnableHold(p1)).toBe(true);
      p1num = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(p1num, "P1 is the hub session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // A1, a second login on the hub: P1's device. More than a second
      // after P1, so A1's clock is the later one by every way the leaf
      // learns it: the hub states both logins at the merge, and A1's
      // message below (a device's first message after its attach) is told
      // at once. A tie would go to the older connection, P1.
      await sleep(1100);
      const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('se'), extraCaps: ['chghost'] });
      a1 = ra.client;
      bouncers.push(a1);
      await sleep(1000);
      const hubSt = await check(hubOper, X);
      a1num = hubSt.aliases.find(al => al.locality === 'local')?.numeric ?? '';
      expect(a1num, "A1 is the hub session's local alias").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      expect(lastNick(a1).toLowerCase(), 'A1 carries X').toBe(X.toLowerCase());
      expect(await identsOf(hubOper, X), 'P1 and A1 carry P1\'s ident').toEqual([U1, U1]);

      // P1 joins a channel of the slot's and is opped there.
      p1.send(`JOIN ${chan}`);
      await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
      slotObs.send(`MODE ${chan} +o ${X}`);
      await p1.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+o ${reEscape(X)}`, 'i'), 8000);
      await sleep(500);
      expect(await names(slotObs, chan), 'the slot lists X opped').toContain(`@${X}`);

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

    // The channel (W3 12c-2a): every server holds what the slot holds after
    // the renumber -- X, opped. On the hub and the leaf X is P2, a real
    // member with P1's op; P1 and A1 are its alias members.
    const slotNames = await names(slotObs, chan);
    expect(slotNames, 'the slot still lists X opped').toContain(`@${X}`);
    expect.soft(await names(hubOper, chan), "the hub's NAMES match the slot's").toEqual(slotNames);
    expect.soft(await names(leafOper, chan), "the leaf's NAMES match the slot's").toEqual(slotNames);
    expect.soft(await chanRows(hubOper, chan, X), "the hub: P2 opped, P1 and A1 its alias members")
      .toEqual(['@', '~', '~']);
    expect.soft(await chanRows(leafOper, chan, X), "the leaf: P2 opped, P1 and A1 its alias members")
      .toEqual(['@', '~', '~']);
    // P2's own client is told it is in the channel.
    expect.soft(p2.allParsedLines.slice(m2).some(m => m.command === 'JOIN'
      && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()), 'P2 was told it is in the channel').toBe(true);
    expect.soft(await names(p2, chan), "P2's NAMES match the slot's").toEqual(slotNames);

    // The face (W3 12c-2a, the alias core): P1 and A1 carry P2's ident on
    // both servers, and each, having chghost, is told by the ident it had.
    expect.soft(await identsOf(hubOper, X), "the hub's every X carries P2's ident").toEqual([U2, U2, U2]);
    expect.soft(await identsOf(leafOper, X), "the leaf's every X carries P2's ident").toEqual([U2, U2, U2]);
    const chghost = new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!${reEscape(U1)}@\\S+ CHGHOST ${reEscape(U2)} \\S+$`, 'i');
    for (const [who, c, mark] of [['P1', p1, m1], ['A1', a1, mA]] as const) {
      const told = c.allParsedLines.slice(mark).filter(m => m.command === 'CHGHOST').map(m => m.raw);
      expect.soft(told, `${who} was told of its new ident once`).toHaveLength(1);
      expect.soft(told[0] ?? '', `${who}'s CHGHOST names the ident it had`).toMatch(chghost);
    }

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

    // Nothing on the slot names P1's or A1's numeric after the swap: no Q
    // for either, and no line from A1 (its lines go out under P2's face).
    const quiet = parsedServerLines(SLOT.container, sinceIso);
    const swapAt = quiet.findIndex(l => bxP.test(l));
    expect(swapAt, 'the swap is in the slot log').toBeGreaterThanOrEqual(0);
    expect.soft(naming(quiet.slice(swapAt + 1), p1num), "nothing names P1's numeric on the slot after the swap").toEqual([]);
    expect.soft(naming(quiet.slice(swapAt + 1), a1num), "nothing names A1's numeric on the slot after the swap").toEqual([]);

    // P2 quits: the leaf promotes the device with the latest clock it
    // was told, A1 (the later login, and the one that spoke last), and the
    // slot renumbers X to it -- no QUIT.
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
    // A1, promoted, is a real member of the channel, with the op, on all
    // three; P1 stays its alias member.
    const slotP = await names(slotObs, chan);
    expect(slotP, 'the slot lists X opped after the promote').toContain(`@${X}`);
    expect.soft(await names(hubOper, chan), "the hub's NAMES match the slot's after the promote").toEqual(slotP);
    expect.soft(await names(leafOper, chan), "the leaf's NAMES match the slot's after the promote").toEqual(slotP);
    expect.soft(await chanRows(hubOper, chan, X), 'the hub: A1 opped, P1 its alias member').toEqual(['@', '~']);
    expect.soft(await chanRows(leafOper, chan, X), 'the leaf: A1 opped, P1 its alias member').toEqual(['@', '~']);
    expect.soft(await names(a1, chan), "A1's NAMES match the slot's").toEqual(slotP);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);
    const promoted: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }];
    const hubP = expectedCounters(hubZ0, HUB_NAME, promoted);
    expect.soft(await settledCounters(hubOper, hubP), "the hub's counters after the promote").toEqual(hubP);
    const leafP = expectedCounters(leafZ0, LEAF_NAME, promoted);
    expect.soft(await settledCounters(leafOper, leafP), "the leaf's counters after the promote").toEqual(leafP);
  }, 300_000);
  /**
   * The other direction (W3 12c-2a): the leaf loses the same-nick merge.
   *
   * P2 logs in on the hub during a leaf split (the older nick); P1 and its
   * device A1 log in on the leaf (newer), and P1 joins a channel of the
   * leaf's, opped. At the relink the leaf demotes P1 into an alias of P2.
   * The slot never knew P1 or its channel. Before 12c-2a nobody held the
   * session in that channel but the leaf, as alias-only memberships of P1
   * and A1: P2 joined it nowhere, and A1, promoted later, stayed an alias
   * member on the leaf.
   *
   * Now the session's primary is a member of every channel P1 was in, with
   * P1's op, on every server: the leaf converts P1's memberships into P2's,
   * and the network learns it the way a device's own JOIN tells it (a J
   * from the device toward P2's server, which joins its own P2 and relays
   * it on to the slot), with a server MODE for the op. P1 and A1 stay its
   * alias members; A1, promoted later, is a real member everywhere.
   */
  it('the leaf losing a same-nick merge: its primary\'s channel becomes the survivor\'s on every server, with its op', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;

    const X = uniqueNick('sr');
    const U1 = `u1${X.slice(-5)}`;
    const U2 = `u2${X.slice(-5)}`;
    const chan = uniqueChannel('w3sr');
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

    let p1!: RawSocketClient;
    let p2!: RawSocketClient;
    let a1!: RawSocketClient;
    let p1num = '';
    let p2num = '';
    let a1num = '';
    let m1 = 0;
    let m2 = 0;
    let mA = 0;
    let sinceIso = '';

    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P2 on the hub first: its nick TS is the older one.
      const r2 = await createSaslBouncerClient(account, password, { nick: X, user: U2 });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as X on the hub').toBe(X);
      expect(await bouncerEnableHold(p2)).toBe(true);
      p2num = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(p2num, "P2 is the hub session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      await sleep(1500);
      const r1 = await createSaslBouncerClient(account, password,
        { host: leafHost, port: leafPort, nick: X, user: U1, extraCaps: ['chghost'] });
      p1 = r1.client;
      bouncers.push(p1);
      expect(r1.nick, 'P1 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p1)).toBe(true);
      p1num = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(p1num, "P1 is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      // A1 attaches in a later second than P1 registered: its clock is then
      // the later of the two the hub is told at the merge (a tie goes to
      // the older connection, P1).
      await sleep(1100);
      const ra = await createSaslBouncerClient(account, password,
        { host: leafHost, port: leafPort, nick: uniqueNick('ss'), extraCaps: ['chghost'] });
      a1 = ra.client;
      bouncers.push(a1);
      await sleep(1000);
      a1num = (await check(leafOper, X)).aliases.find(al => al.locality === 'local')?.numeric ?? '';
      expect(a1num, "A1 is the leaf session's local alias").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // A channel of the leaf's: the oper makes it, P1 joins and is opped.
      leafOper.send(`JOIN ${chan}`);
      await leafOper.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
      p1.send(`JOIN ${chan}`);
      await leafOper.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
      leafOper.send(`MODE ${chan} +o ${X}`);
      await p1.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+o ${reEscape(X)}`, 'i'), 8000);
      await sleep(500);
      expect(await chanRows(leafOper, chan, X), 'P1 opped, A1 its alias member').toEqual(['@', '~']);

      if (hub2WasLinked) await dropHub2(hubOper);
      m1 = p1.allParsedLines.length;
      m2 = p2.allParsedLines.length;
      mA = a1.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });                   // relink: the leaf's D.2 finds P1 newer -> P1 becomes P2's alias
    await sleep(5000);

    expect(closedOrKilled(p1, m1), 'P1 survives').toEqual([]);
    expect(closedOrKilled(p2, m2), 'P2 survives').toEqual([]);
    expect(closedOrKilled(a1, mA), 'A1 survives').toEqual([]);
    for (const [name, op] of [['hub', hubOper], ['leaf', leafOper]] as const) {
      const st = await check(op, X);
      expect(st.primary?.numeric, `the ${name}'s X is P2`).toBe(p2num);
      expect(st.aliases.find(al => al.numeric === p1num)?.primaryNumeric, `the ${name} files P1 as P2's alias`).toBe(p2num);
      expect.soft(st.aliases.find(al => al.numeric === a1num)?.primaryNumeric, `the ${name} files A1 as P2's alias`).toBe(p2num);
    }

    // The channel: X, opped, on all three. On the fork servers X is P2, a
    // real member; P1 and A1 its alias members.
    const slotNames = await names(slotObs, chan);
    expect.soft(slotNames, 'the slot lists X opped').toContain(`@${X}`);
    expect.soft(await names(hubOper, chan), "the hub's NAMES match the slot's").toEqual(slotNames);
    expect.soft(await names(leafOper, chan), "the leaf's NAMES match the slot's").toEqual(slotNames);
    expect.soft(await chanRows(hubOper, chan, X), 'the hub: P2 opped, P1 and A1 its alias members').toEqual(['@', '~', '~']);
    expect.soft(await chanRows(leafOper, chan, X), 'the leaf: P2 opped, P1 and A1 its alias members').toEqual(['@', '~', '~']);
    // P2's own client is told it is in the channel.
    expect.soft(p2.allParsedLines.slice(m2).some(m => m.command === 'JOIN'
      && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()), 'P2 was told it is in the channel').toBe(true);
    expect.soft(await names(p2, chan), "P2's NAMES match the slot's").toEqual(slotNames);

    // The face: P1 and A1 carry P2's ident on both servers; each is told.
    expect.soft(await identsOf(hubOper, X), "the hub's every X carries P2's ident").toEqual([U2, U2, U2]);
    expect.soft(await identsOf(leafOper, X), "the leaf's every X carries P2's ident").toEqual([U2, U2, U2]);
    const chghost = new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!${reEscape(U1)}@\\S+ CHGHOST ${reEscape(U2)} \\S+$`, 'i');
    for (const [who, c, mark] of [['P1', p1, m1], ['A1', a1, mA]] as const) {
      const told = c.allParsedLines.slice(mark).filter(m => m.command === 'CHGHOST').map(m => m.raw);
      expect.soft(told, `${who} was told of its new ident once`).toHaveLength(1);
      expect.soft(told[0] ?? '', `${who}'s CHGHOST names the ident it had`).toMatch(chghost);
    }

    // Nothing KILLs or quits P2 on the slot, and the slot never hears P1 or A1.
    const kill = new RegExp(`^(?:@\\S+ )?\\S+ D ${reEscape(p2num)}(?: |$)`);
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(slotLines.filter(l => kill.test(l)), 'no KILL of P2 reached the slot').toEqual([]);
    expect.soft(naming(slotLines, p1num), 'the slot never hears P1').toEqual([]);
    expect.soft(naming(slotLines, a1num), 'the slot never hears A1').toEqual([]);

    // The counters follow the roles; the conversion moved no client count.
    if (hub2WasLinked) await dropHub2(hubOper);
    const merged: CountedMember[] = [
      { role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubMerged = expectedCounters(hubZ0, HUB_NAME, merged);
    expect.soft(await settledCounters(hubOper, hubMerged), "the hub's counters after the merge").toEqual(hubMerged);
    const leafMerged = expectedCounters(leafZ0, LEAF_NAME, merged);
    expect.soft(await settledCounters(leafOper, leafMerged), "the leaf's counters after the merge").toEqual(leafMerged);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the merge").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the merge").toEqual(NO_DRIFT);

    // A1 speaks, then P2 quits: A1 -- the device with the latest clock
    // told (the later attach, and a device's first message after its
    // attach is told at once) -- is promoted, and is a real member of the
    // channel, with the op, everywhere.
    a1.send(`PRIVMSG ${chan} :w3sr-${Date.now()}`);
    await sleep(1000);
    const mA2 = a1.allParsedLines.length;
    p2.send('QUIT :w3 12c-2a winner leaves');
    bouncers.splice(bouncers.indexOf(p2), 1);
    let prim = '';
    for (let i = 0; i < 30 && prim !== a1num; i++) {
      await sleep(500);
      prim = (await check(leafOper, X)).primary?.numeric ?? '';
    }
    expect(prim, "A1 is the leaf's primary for X").toBe(a1num);
    expect((await check(hubOper, X)).primary?.numeric, "the hub's X is A1").toBe(a1num);
    expect(closedOrKilled(a1, mA2), 'A1 survives the promote').toEqual([]);
    const slotP = await names(slotObs, chan);
    expect.soft(slotP, 'the slot lists X opped after the promote').toContain(`@${X}`);
    expect.soft(await names(hubOper, chan), "the hub's NAMES match the slot's after the promote").toEqual(slotP);
    expect.soft(await names(leafOper, chan), "the leaf's NAMES match the slot's after the promote").toEqual(slotP);
    expect.soft(await chanRows(hubOper, chan, X), 'the hub: A1 opped, P1 its alias member').toEqual(['@', '~']);
    expect.soft(await chanRows(leafOper, chan, X), 'the leaf: A1 opped, P1 its alias member').toEqual(['@', '~']);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);
    const promoted: CountedMember[] = [{ role: 'live', home: LEAF_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubP = expectedCounters(hubZ0, HUB_NAME, promoted);
    expect.soft(await settledCounters(hubOper, hubP), "the hub's counters after the promote").toEqual(hubP);
    const leafP = expectedCounters(leafZ0, LEAF_NAME, promoted);
    expect.soft(await settledCounters(leafOper, leafP), "the leaf's counters after the promote").toEqual(leafP);
  }, 300_000);
  /**
   * A channel only the losing face is in keeps its modes on every server
   * (W3 12c-2a fix round 1, Important 1).
   *
   * The survivor's server learns the channel from the loser's burst with
   * no member it knows (the face's N was refused), so it holds the channel
   * empty. The swap's JOIN of the survivor into an empty channel used to
   * wipe its modes there (the zannel rule in ms_join): key, invite-only,
   * +nt gone on that server alone. Now a memberless BURST at the channel's
   * TS follows the JOIN and puts them back. Both directions.
   */
  for (const dir of ['hub', 'leaf'] as const) {
    it(`a channel only the losing face is in keeps its modes and key on every server (the ${dir} loses)`, async (ctx) => {
      if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
        console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
        ctx.skip();
      }
      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);
      const { account, password } = acc;
      const X = uniqueNick(dir === 'hub' ? 'sk' : 'sl');
      const chan = uniqueChannel('w3sk');
      const key = `k${X.slice(-5)}`;
      const { host: leafHost, port: leafPort } = leafAddress();
      const loserOn = dir === 'hub' ? PRIMARY_SERVER : SECONDARY_SERVER;
      const winnerOn = dir === 'hub' ? SECONDARY_SERVER : PRIMARY_SERVER;

      const hubOper = await ircOper();
      clients.push(hubOper);
      hub2WasLinked = await dropHub2(hubOper);
      const slotObs = await ircOper(SLOT.host, SLOT.port);
      clients.push(slotObs);
      const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
      clients.push(leafOper);
      const loserOp = dir === 'hub' ? hubOper : leafOper;
      // The slot's oper hears HACK(2/3/4) notices: logged below, the
      // positive control for the +Z case's "no HACK" check.
      slotObs.send(`MODE ${ownNick(slotObs)} +s +${0x8 | 0x10 | 0x100}`);
      const hackMark = slotObs.allParsedLines.length;

      let p1!: RawSocketClient;
      let p2!: RawSocketClient;
      let m1 = 0;
      let m2 = 0;
      let before = '';
      await acrossASplit(hubOper, LEAF_NAME, async () => {
        const r2 = await createSaslBouncerClient(account, password,
          { host: winnerOn.host, port: winnerOn.port, nick: X });
        p2 = r2.client;
        bouncers.push(p2);
        expect(r2.nick, 'P2 registered as X').toBe(X);
        expect(await bouncerEnableHold(p2)).toBe(true);
        await sleep(1500);
        const r1 = await createSaslBouncerClient(account, password,
          { host: loserOn.host, port: loserOn.port, nick: X });
        p1 = r1.client;
        bouncers.push(p1);
        expect(r1.nick, 'P1 registered as X').toBe(X);
        expect(await bouncerEnableHold(p1)).toBe(true);
        // P1 makes the channel, alone, and locks it.
        p1.send(`JOIN ${chan}`);
        await p1.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
        p1.send(`MODE ${chan} +ik ${key}`);
        await p1.waitForLine(new RegExp(` MODE ${reEscape(chan)} \\+ik ${reEscape(key)}`, 'i'), 8000);
        before = await modeOf(loserOp, chan);
        expect(before, 'the channel is +iknt with its key').toMatch(new RegExp(`^\\+\\S*i\\S*k\\S* ${reEscape(key)}$`));
        if (hub2WasLinked) await dropHub2(hubOper);
        m1 = p1.allParsedLines.length;
        m2 = p2.allParsedLines.length;
      });
      await sleep(5000);
      expect(closedOrKilled(p1, m1), 'P1 survives').toEqual([]);
      expect(closedOrKilled(p2, m2), 'P2 survives').toEqual([]);

      // Every server holds the modes and the key it had before the swap.
      expect.soft(await modeOf(hubOper, chan), "the hub's modes").toBe(before);
      expect.soft(await modeOf(leafOper, chan), "the leaf's modes").toBe(before);
      expect.soft(await modeOf(slotObs, chan), "the slot's modes").toBe(before);
      expect.soft(await chanRows(hubOper, chan, X), 'the hub: P2 opped, P1 its alias member').toEqual(['@', '~']);
      expect.soft(await chanRows(leafOper, chan, X), 'the leaf: P2 opped, P1 its alias member').toEqual(['@', '~']);
      expect.soft(await names(slotObs, chan), 'the slot lists X opped').toContain(`@${X}`);
      console.log(`[12c-2a f2, ${dir} loses] HACK notices on the slot: ${JSON.stringify(
        slotObs.allParsedLines.slice(hackMark).map(m => m.raw).filter(r => /HACK/.test(r)))}`);
      // The key holds: a user of the survivor's server without it is refused.
      const outsider = await connectClient(winnerOn, 'sko', []);
      clients.push(outsider);
      expect.soft(await joinAnswer(outsider, chan), "an outsider on the survivor's server without the key").toBe('475');
      // ... and on the loser's server and the slot (review M3).
      for (const [where, srv] of [["the loser's server", loserOn], ['the slot', SLOT]] as const) {
        const o = await connectClient(srv, 'skq', []);
        clients.push(o);
        expect.soft(await joinAnswer(o, chan), `an outsider on ${where} without the key`).toBe('475');
      }

      // A message to the channel's ops (NOTICE @#chan: WALLCHOPS) from the
      // survivor's side reaches P1, the loser's face -- now an opped alias
      // member on its own server, with no other device there (review
      // minor 8: the survivor's server routes it by P1's replica, which
      // the JOIN filed before the MODE opped the survivor).
      if (dir === 'hub') {
        // (P2, opped there, opens the invite-only lock for the leaf's oper.)
        p2.send(`MODE ${chan} -i`);
        await p2.waitForLine(new RegExp(` MODE ${reEscape(chan)} -i`, 'i'), 8000);
        leafOper.send(`JOIN ${chan} ${key}`);
        await leafOper.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
        const marker = `w3sk-${Date.now()}`;
        const m1s = p1.allParsedLines.length;
        leafOper.send(`NOTICE @${chan} :${marker}`);
        let got = false;
        for (let i = 0; i < 20 && !got; i++) {
          got = p1.allParsedLines.slice(m1s).some(m => (m.raw ?? '').includes(marker));
          if (!got) await sleep(250);
        }
        expect.soft(got, "P1 got the leaf's NOTICE @#chan").toBe(true);
      }
      if (hub2WasLinked) await dropHub2(hubOper);
      expect.soft(await recountDrift(hubOper), "the hub's recount").toEqual(NO_DRIFT);
      expect.soft(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
    }, 300_000);
  }

  /**
   * A channel the survivor may not join stays the loser's alone -- and the
   * loser's face leaves it everywhere (W3 12c-2a fix round 1, Important 2).
   *
   * P1, on TLS on the hub, made a +Z channel during the split; P2, the
   * survivor, is plaintext on the leaf. The slot holds the renumbered
   * face (P2's numeric now) in the channel. The swap does not hand a
   * plaintext survivor a TLS-only channel: the face leaves it with the
   * netjoin's Net Rider KICK, the one outcome every server agrees on.
   */
  it('a +Z channel of the losing face is not handed to a plaintext survivor: the face leaves it everywhere by a Net Rider KICK', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('sz');
    const chan = uniqueChannel('w3sz');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // The slot's observer hears every desync and channel-action notice
    // (HACK(2) 0x8, HACK(3) 0x10, HACK(4) 0x100) from here on.
    slotObs.clearRawBuffer();
    slotObs.send(`MODE ${ownNick(slotObs)} +s +${0x8 | 0x10 | 0x100}`);
    const sno = await slotObs.waitForParsedLine(m => m.command === '008', 8000);
    expect(sno.raw, "the slot's oper took the HACK masks").toMatch(/ 008 /);

    let p2!: RawSocketClient;
    const face: { p1?: Awaited<ReturnType<typeof tlsSaslClient>>;
                  obs?: Awaited<ReturnType<typeof tlsSaslClient>> } = {};
    let p2num = '';
    let obsMark = 0;
    let m1 = 0;
    let m2 = 0;
    let sinceIso = '';
    try {
      await acrossASplit(hubOper, LEAF_NAME, async () => {
        // P2, plaintext, on the leaf first (the older nick).
        const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
        p2 = r2.client;
        bouncers.push(p2);
        expect(await bouncerEnableHold(p2)).toBe(true);
        p2num = (await check(leafOper, X)).primary?.numeric ?? '';
        expect(p2num, "P2 is the leaf's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);
        await sleep(1500);
        // P1 on TLS on the hub makes a TLS-only channel.
        const p1 = await tlsSaslClient(account, password, X, `z${X.slice(-5)}`);
        face.p1 = p1;
        expect(p1.lines.some(l => / 001 /.test(l) && l.split(' ')[2] === X), 'P1 registered as X').toBe(true);
        p1.send('BOUNCER SET HOLD on');
        await sleep(1500);
        p1.send(`JOIN ${chan}`);
        await p1.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
        p1.send(`MODE ${chan} +Z`);
        await p1.waitFor(new RegExp(` MODE ${reEscape(chan)} \\+Z`, 'i'));
        // A TLS member of another account keeps the channel alive on the hub
        // and the slot after the KICK (so the slot's view of it can be read).
        const acc2 = await getTestAccount();
        if (acc2.fromPool) pool.push(acc2.account);
        const obs = await tlsSaslClient(acc2.account, acc2.password, uniqueNick('zo'), 'zobs',
          [...CH_CAPS, 'sasl']);
        face.obs = obs;
        obs.send(`JOIN ${chan}`);
        await obs.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
        expect(await names(slotObs, chan), 'the slot lists X in the channel').toContain(`@${X}`);
        if (hub2WasLinked) await dropHub2(hubOper);
        m1 = p1.lines.length;
        m2 = p2.allParsedLines.length;
        obsMark = slotObs.allParsedLines.length;
        sinceIso = new Date().toISOString();
      });
      await sleep(5000);
      expect(closedOrKilled(p2, m2), 'P2 survives').toEqual([]);

      // Nobody holds the survivor in the channel.
      expect.soft(await chanRows(hubOper, chan, X), 'the hub has X in it in no form').toEqual([]);
      expect.soft(await chanRows(leafOper, chan, X), 'the leaf has X in it in no form').toEqual([]);
      expect.soft(await names(slotObs, chan), 'the slot no longer lists X').not.toContain(`@${X}`);
      expect.soft(await names(slotObs, chan), 'the slot no longer lists X').not.toContain(X);
      expect.soft(p2.allParsedLines.slice(m2).some(m => m.command === 'JOIN'
        && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()), 'P2 was not joined').toBe(false);
      // The slot heard one Net Rider KICK of the renumbered face, sourced as
      // the survivor's own server (the leaf: P2's numeric prefix), as a
      // netjoin's Net Rider is (ruling W3-T12c-2a-f2a; review M2).
      const leafYY = p2num.slice(0, 2);
      const kick = new RegExp(`^(?:@\\S+ )?${reEscape(leafYY)} K ${reEscape(chan)} ${reEscape(p2num)} :Net Rider$`, 'i');
      const anyKick = new RegExp(`^(?:@\\S+ )?\\S+ K ${reEscape(chan)} `, 'i');
      const slotLines = await waitParsedServerLines(SLOT.container, sinceIso, ls => ls.some(l => kick.test(l)), 8000);
      expect.soft(slotLines.filter(l => kick.test(l)), "one Net Rider KICK from the leaf's numeric reached the slot").toHaveLength(1);
      expect.soft(slotLines.filter(l => anyKick.test(l)), 'and no other KICK of the channel').toHaveLength(1);
      // No zombie of X on the slot: stock CHECK #chan lists a zombie with "!"
      // (m_check.c ~218); the channel stands (the TLS observer is in it), and
      // no row of it names X in any form.
      slotObs.clearRawBuffer();
      const cmark = slotObs.allParsedLines.length;
      slotObs.send(`CHECK ${chan}`);
      await slotObs.waitForParsedLine(m => /Total users::/.test(m.params[m.params.length - 1] ?? '')
        || m.command === '292', 8000);
      const slotCheck = slotObs.allParsedLines.slice(cmark).map(m => m.params[m.params.length - 1] ?? '');
      expect.soft(slotCheck.some(l => /Total users::/.test(l)), 'the slot still has the channel').toBe(true);
      expect.soft(slotCheck.filter(l => new RegExp(`[ !~@%+]${reEscape(X)} \\(`, 'i').test(l)),
        'the slot holds X in the channel in no form, no zombie').toEqual([]);
      // No HACK notice on the slot: its oper has the HACK(2/3/4) masks, and
      // a KICK from a server that is not the member's own would raise a
      // "HACK: ... KICK" (SNO_HACK4, m_kick.c ~242). The slot's log carries
      // no server notices, so the oper's notices are what is read.
      const hacks = slotObs.allParsedLines.slice(obsMark).map(m => m.raw).filter(r => /HACK/.test(r));
      expect.soft(hacks, 'the slot raised no HACK notice').toEqual([]);
      // P1, the face, was told it left the channel.
      const p1lines = face.p1?.lines.slice(m1) ?? [];
      expect.soft(p1lines.some(l => new RegExp(` KICK ${reEscape(chan)} \\S+ :Net Rider`, 'i').test(l)),
        'P1 was told of the KICK').toBe(true);
      // The hub (the face's server) stored the KICK under the msgid its
      // members saw live, as a KICK of the face (W5 Task 3).
      const k = face.obs!.lines.find(l => new RegExp(` KICK ${reEscape(chan)} ${reEscape(X)} :Net Rider`, 'i').test(l));
      expect.soft(k, 'obs saw the swap KICK').toBeTruthy();
      const hubRows = (await tlsRows(face.obs!, `LATEST ${chan} * 5`)).filter(r => r.cmd === 'KICK');
      expect.soft(hubRows.map(r => r.msgid), 'the hub stored the swap KICK under its live msgid')
        .toEqual([k ? tagOf(k, 'msgid') : 'no live KICK']);
      expect.soft(hubRows.map(r => r.text), "the row's text").toEqual([`${X} :Net Rider`]);
      if (hub2WasLinked) await dropHub2(hubOper);
      expect.soft(await recountDrift(hubOper), "the hub's recount").toEqual(NO_DRIFT);
      expect.soft(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
    } finally {
      for (const c of [face.p1, face.obs]) {
        if (!c) continue;
        try { c.send('BOUNCER SET HOLD off'); c.send('QUIT'); } catch { /* gone */ }
        try { c.sock.destroy(); } catch { /* gone */ }
      }
    }
  }, 300_000);
  /**
   * A channel with no modes keeps none on every server (W3 12c-2a fix
   * round 2, the nit): the swap's first BURST goes in the zannel form
   * ("B #chan <ts>"), so the survivor's server holds the channel when the
   * JOIN lands and never makes it afresh with its own default modes
   * (AUTOCHANMODES). Both directions.
   */
  for (const dir of ['hub', 'leaf'] as const) {
    it(`a channel with no modes keeps none on every server (the ${dir} loses)`, async (ctx) => {
      if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
        console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
        ctx.skip();
      }
      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);
      const { account, password } = acc;
      const X = uniqueNick(dir === 'hub' ? 'sn' : 'so');
      const chan = uniqueChannel('w3sn');
      const { host: leafHost, port: leafPort } = leafAddress();
      const loserOn = dir === 'hub' ? PRIMARY_SERVER : SECONDARY_SERVER;
      const winnerOn = dir === 'hub' ? SECONDARY_SERVER : PRIMARY_SERVER;

      const hubOper = await ircOper();
      clients.push(hubOper);
      hub2WasLinked = await dropHub2(hubOper);
      const slotObs = await ircOper(SLOT.host, SLOT.port);
      clients.push(slotObs);
      const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
      clients.push(leafOper);

      let p1!: RawSocketClient;
      let p2!: RawSocketClient;
      await acrossASplit(hubOper, LEAF_NAME, async () => {
        const r2 = await createSaslBouncerClient(account, password,
          { host: winnerOn.host, port: winnerOn.port, nick: X });
        p2 = r2.client;
        bouncers.push(p2);
        expect(await bouncerEnableHold(p2)).toBe(true);
        await sleep(1500);
        const r1 = await createSaslBouncerClient(account, password,
          { host: loserOn.host, port: loserOn.port, nick: X });
        p1 = r1.client;
        bouncers.push(p1);
        expect(await bouncerEnableHold(p1)).toBe(true);
        p1.send(`JOIN ${chan}`);
        await p1.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
        p1.send(`MODE ${chan} -nt`);
        await p1.waitForLine(new RegExp(` MODE ${reEscape(chan)} -(?:nt|tn)`, 'i'), 8000);
        expect(await modeOf(dir === 'hub' ? hubOper : leafOper, chan), 'the channel has no modes').toBe('+');
        if (hub2WasLinked) await dropHub2(hubOper);
      });
      await sleep(5000);
      expect.soft(await modeOf(hubOper, chan), "the hub's modes").toBe('+');
      expect.soft(await modeOf(leafOper, chan), "the leaf's modes").toBe('+');
      expect.soft(await modeOf(slotObs, chan), "the slot's modes").toBe('+');
      expect.soft(await chanRows(hubOper, chan, X), 'the hub: P2 opped, P1 its alias member').toEqual(['@', '~']);
      expect.soft(await chanRows(leafOper, chan, X), 'the leaf: P2 opped, P1 its alias member').toEqual(['@', '~']);
      if (hub2WasLinked) await dropHub2(hubOper);
      expect.soft(await recountDrift(hubOper), "the hub's recount").toEqual(NO_DRIFT);
      expect.soft(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
    }, 300_000);
  }
});
