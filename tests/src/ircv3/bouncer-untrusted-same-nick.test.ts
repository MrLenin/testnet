import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  closedOrKilled,
  lastNick,
  linkPresent,
  waitLink,
  nickIntros,
  parsedServerLines,
  setP10MessageTags,
  restoreP10MessageTags,
  type CheckBouncerState,
  type ServerConfig,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * Two clients of one account meet on one nick with no trusted hold mark
 * (user, 2026-11-06: "Classic, but equal TS merges"): at a differing nick
 * timestamp both servers run the classic collision; at an equal one --
 * one nick claim split in two, a promoted device keeping the timestamp
 * its primary had -- the two live primaries merge as before.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. P1, a session primary on the hub,
 * has A as its alias on the leaf. During a split the leaf promotes A.
 *
 * Differing timestamp (a login in no session): A turns hold off (MODE
 * -b), so it carries on in no session, holding the nick with the older
 * nick timestamp. P1 takes the nick back on the hub (NICK X2, then NICK
 * X), so its timestamp is the newer. The hub turns P10_MESSAGE_TAGS off
 * before the relink: its SERVER line announces no flag H and it stamps no
 * ,S or ,H, so neither server can trust the other's hold mark, and each
 * reads the other's client as unknown. Before the fix the hub merged its
 * live primary into the unknown client by nick age: "demote, swap" --
 * the session took A's id, the slot got a BX P renumbering P1's face to
 * A, and the leaf a BX C filing P1 as an alias of A, a client in no
 * session -- while the leaf ran the classic rules and KILLed P1. Now both
 * run the classic rules: the same-account override makes the older nick
 * win, so the hub KILLs P1 (its session ends with it) and A carries on in
 * no session; the slot sees the stock collision (P1's KILL, A's N), never
 * a BX P.
 *
 * Equal timestamp (one session split in two): nobody changes nick, and
 * both servers turn P10_MESSAGE_TAGS off before the relink. P1 and A meet
 * as two live primaries of unknown state at the same nick timestamp: the
 * lower numeric keeps ("keep, refuse"), the other is demoted into its
 * alias ("demote, swap"), and nobody is disconnected. (The first form of
 * the fix took the classic rules here too, and they KILL both copies at
 * an equal timestamp: every device of the session.)
 *
 * The bed's multi profile also links hub2 (an older third fork server)
 * to the hub; the prod graph has two fork servers, so the cases take
 * hub2 off while they run. The tags are restored and the leaf relinked
 * afterwards, so the link announces flag H again.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB_CONTAINER = 'nefarious';
const LEAF_CONTAINER = 'nefarious2';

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

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server that name `sessid`. */
async function sessionRows(op: RawSocketClient, sessid: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  return rows.filter(r => r.includes(sessid));
}

/**
 * Every line of a server's user log (ircd-user.log); [] when it cannot be
 * read. The file ends in a newline: the empty string after it is not a
 * line, so a length taken as a mark is the count of lines written, and
 * slice(mark) starts at the first line written after it.
 */
function userLogLines(container: string): string[] {
  try {
    const lines = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  } catch {
    return [];
  }
}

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

describe('bouncer: a same-nick meeting with no trusted hold mark: classic at a differing nick TS, a merge at an equal one', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;
  // The fork servers whose P10_MESSAGE_TAGS a case turned off.
  const tagsOff: ServerConfig[] = [];

  /** Turn `server`'s P10_MESSAGE_TAGS off, noting it for the cleanup. */
  async function tagsOffOn(server: ServerConfig, what: string): Promise<void> {
    if (!tagsOff.includes(server)) tagsOff.push(server);
    expect(await setP10MessageTags(server, 'FALSE'), `${what}'s P10_MESSAGE_TAGS`).toMatch(/: FALSE$/);
  }

  afterEach(async () => {
    // The tags first: a link that came up while they were off announced
    // no flag H, so it is relinked once they are back (register row 424: a
    // later file must never run against a fork server without H). A
    // failure to restore them fails the case after the rest of the cleanup.
    let tagsFailure: Error | null = null;
    if (tagsOff.length > 0) {
      const servers = tagsOff.splice(0);
      try {
        await restoreP10MessageTags(servers);
      } catch (err) {
        tagsFailure = err as Error;
      }
      let op: RawSocketClient | null = null;
      try {
        op = await ircOper();
        for (const name of [LEAF_NAME, HUB2_NAME]) {
          if ((await linkPresent(op, name, 5000)) !== true) continue;
          if (name === HUB2_NAME) hub2WasLinked = true;
          op.send(`SQUIT ${name} :relink with flag H`);
          await waitLink(op, name, false, 15_000);
        }
      } catch { /* best effort: restoreLinks below reports what is missing */ } finally {
        if (op) {
          try { op.send('QUIT'); op.close(); } catch { /* gone */ }
        }
      }
    }
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
    await sleep(1000);
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('usn') });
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
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
    if (tagsFailure) throw tagsFailure;
  }, 180_000);

  it('a live primary meeting a login in no session, tags off on the hub: the older nick wins on both servers, no swap', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    const { account, password } = acc;
    const X = uniqueNick('un');
    const X2 = uniqueNick('ux');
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
      { host: leafHost, port: leafPort, nick: uniqueNick('uz') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session on the leaf (live=2)').toBe(2);

    let p1Num = '';
    let m1 = 0;
    let mA = 0;
    let sinceIso = '';
    let logMark = 0;
    let leafLogMark = 0;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // The leaf promoted A (the session's primary left with the hub).
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      // A turns hold off: the leaf ends its record of the session; A
      // carries on in no session, holding X since before the split.
      a.send(`MODE ${X} -b`);
      let info = await bouncerInfo(a);
      for (let i = 0; i < 10 && info?.state !== 'none'; i++) {
        await sleep(500);
        info = await bouncerInfo(a);
      }
      expect(info?.state, 'A is in no session').toBe('none');
      expect(await sessionState(leafOper, X), 'the leaf has no record of the session').toBe('');
      // P1 takes X again on the hub: its nick timestamp is now the newer.
      await sleep(1100);
      p1.send(`NICK ${X2}`);
      await p1.waitForLine(new RegExp(` NICK :?${reEscape(X2)}`, 'i'), 8000);
      await sleep(1100);
      p1.send(`NICK ${X}`);
      await p1.waitForLine(new RegExp(` NICK :?${reEscape(X)}`, 'i'), 8000);
      const p1Check = await check(hubOper, X);
      p1Num = p1Check.primary?.numeric ?? '';
      expect(p1Num, "P1 is the hub's primary, as X").toMatch(NUMERIC);
      expect(p1Check.primary?.sessid, "under the session's id").toBe(sess);
      // No trusted mark at the relink: the hub stops sending tags, so its
      // SERVER line announces no flag H and its N carry no ,S or ,H.
      await tagsOffOn(PRIMARY_SERVER, 'the hub');
      if (hub2WasLinked) await dropHub2(hubOper);
      // The leaf reconnects by itself every 30 s: the meeting must happen
      // at our CONNECT, after all of the above.
      expect(await linkPresent(hubOper, LEAF_NAME, 5000),
        'the leaf is still split (it did not autoconnect back yet)').toBe(false);
      logMark = userLogLines(HUB_CONTAINER).length;
      leafLogMark = userLogLines(LEAF_CONTAINER).length;
      sinceIso = new Date().toISOString();
      m1 = p1.allParsedLines.length;
      mA = a.allParsedLines.length;
    });

    // P1 is KILLed (the classic collision: same account, so the older
    // nick wins); A carries on.
    let ended: string[] = [];
    for (let i = 0; i < 30 && ended.length === 0; i++) {
      ended = closedOrKilled(p1, m1);
      if (ended.length === 0) await sleep(500);
    }
    expect(ended, 'P1 was KILLed').not.toEqual([]);
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await answers(a, 'untrusted-a'), 'A answers').toBe(true);
    expect(lastNick(a), 'A keeps its nick').toBe(X);
    expect(await whoisServer(hubOper, X), 'X is on the leaf, seen from the hub').toBe(LEAF_NAME);
    expect(await whoisServer(leafOper, X), 'X is on the leaf, seen from the leaf').toBe(LEAF_NAME);

    // The hub read A as unknown and took the classic rules: the decision
    // line (RED before the fix: "demote, swap").
    const decided = userLogLines(HUB_CONTAINER).slice(logMark).filter(l =>
      l.includes(`Bouncer same-nick: ${p1Num} (ours, primary`)
      && l.includes(`account ${account}:`));
    expect(decided.length, "the hub logged its same-nick decision for P1").toBeGreaterThan(0);
    for (const line of decided) {
      expect(line, 'the hub read A with no trusted mark').toContain(`(unknown) from ${LEAF_NAME}`);
      expect(line, 'and took the classic collision').toMatch(/: classic, classic\s*$/);
    }
    // The leaf did the same from its side: A, in no session, read P1 (no
    // flag H from the hub) as unknown -- classic, so both servers did.
    const leafDecided = userLogLines(LEAF_CONTAINER).slice(leafLogMark).filter(l =>
      l.includes('Bouncer same-nick: ')
      && l.includes(' (ours, outside')
      && l.includes(`meets ${p1Num} (unknown) from ${HUB_NAME}`)
      && l.includes(`account ${account}:`));
    expect(leafDecided.length, "the leaf logged its same-nick decision for A against P1").toBeGreaterThan(0);
    for (const line of leafDecided) {
      expect(line, 'the leaf took the classic collision').toMatch(/: classic, classic\s*$/);
    }

    // No merge on the wire: the leaf never filed P1 as an alias (BX C
    // <primary> <alias> ...), and the slot never renumbered P1's face
    // (BX P <old> <new> ...). The slot saw the stock collision instead:
    // P1's KILL (D) and A's N.
    const p1Alias = new RegExp(`^(?:@\\S+ )?\\S+ BX C \\S+ ${reEscape(p1Num)} `);
    expect(parsedServerLines('nefarious2', sinceIso).filter(l => p1Alias.test(l)),
      'the leaf got no BX C filing P1 as an alias').toEqual([]);
    const slotLines = parsedServerLines('nefarious-upstream', sinceIso);
    const p1Face = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(p1Num)} `);
    expect(slotLines.filter(l => p1Face.test(l)), "the slot got no BX P renumbering P1's face")
      .toEqual([]);
    const p1Kill = new RegExp(`^(?:@\\S+ )?\\S+ D ${reEscape(p1Num)} `);
    expect(slotLines.filter(l => p1Kill.test(l)).length, "the slot got P1's KILL").toBeGreaterThan(0);
    expect(nickIntros(slotLines, X).length, "the slot got A's N").toBeGreaterThan(0);

    // A is in no session on either server, and P1's session ended with it
    // (#6): no record of its id is left anywhere.
    expect((await bouncerInfo(a))?.state, 'A is in no session').toBe('none');
    expect(await sessionState(hubOper, X), 'the hub files A in no session').toBe('');
    expect(await sessionState(leafOper, X), 'the leaf files A in no session').toBe('');
    expect(await sessionRows(hubOper, sess), "the hub has no record of P1's session").toEqual([]);
    expect(await sessionRows(leafOper, sess), "the leaf has no record of P1's session").toEqual([]);
  }, 300_000);

  it('one session split in two, tags off on both servers, equal nick timestamps: the two primaries merge, nobody is disconnected', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    const { account, password } = acc;
    const X = uniqueNick('ue');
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
      { host: leafHost, port: leafPort, nick: uniqueNick('uq') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session on the leaf (live=2)').toBe(2);
    const p1Num = (await check(hubOper, X)).primary?.numeric ?? '';
    expect(p1Num, "P1 is the hub's primary, as X").toMatch(NUMERIC);

    let aNum = '';
    let m1 = 0;
    let mA = 0;
    let sinceIso = '';
    let hubLogMark = 0;
    let leafLogMark = 0;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // The leaf promoted A (the session's primary left with the hub).
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      // Two copies of one session, one on each side, nobody changing nick:
      // A, promoted, keeps the nick timestamp P1 had.
      const aCheck = await check(leafOper, X);
      aNum = aCheck.primary?.numeric ?? '';
      expect(aNum, "A is the leaf's primary, as X").toMatch(NUMERIC);
      expect(aNum, 'a numeric of its own').not.toBe(p1Num);
      expect(aCheck.primary?.sessid, "A is in the session, under its id").toBe(sess);
      const p1Check = await check(hubOper, X);
      expect(p1Check.primary?.numeric, "P1 is still the hub's primary").toBe(p1Num);
      expect(p1Check.primary?.sessid, "under the session's id").toBe(sess);
      expect(aCheck.primary?.lastnick, "A's nick timestamp is P1's").toBe(p1Check.primary?.lastnick);
      // No trusted mark at the relink, either way: neither server sends
      // tags, so neither SERVER line announces flag H and no N carries ,S
      // or ,H.
      await tagsOffOn(PRIMARY_SERVER, 'the hub');
      await tagsOffOn(SECONDARY_SERVER, 'the leaf');
      if (hub2WasLinked) await dropHub2(hubOper);
      // The leaf reconnects by itself every 30 s: the meeting must happen
      // at our CONNECT, after all of the above.
      expect(await linkPresent(hubOper, LEAF_NAME, 5000),
        'the leaf is still split (it did not autoconnect back yet)').toBe(false);
      hubLogMark = userLogLines(HUB_CONTAINER).length;
      leafLogMark = userLogLines(LEAF_CONTAINER).length;
      sinceIso = new Date().toISOString();
      m1 = p1.allParsedLines.length;
      mA = a.allParsedLines.length;
    });
    await sleep(5000);

    // Both servers decide alike from the same facts: the lower full
    // numeric keeps, the other is demoted into its alias (the same order
    // as the server's strcmp: the numerics are ASCII).
    const hubKeeps = p1Num < aNum;
    const keeperNum = hubKeeps ? p1Num : aNum;
    const loserNum = hubKeeps ? aNum : p1Num;
    const keeperServer = hubKeeps ? HUB_NAME : LEAF_NAME;
    const hubDecided = userLogLines(HUB_CONTAINER).slice(hubLogMark).filter(l =>
      l.includes(`Bouncer same-nick: ${p1Num} (ours, primary`)
      && l.includes(`meets ${aNum} (unknown) from ${LEAF_NAME}`)
      && l.includes(`account ${account}:`));
    const leafDecided = userLogLines(LEAF_CONTAINER).slice(leafLogMark).filter(l =>
      l.includes(`Bouncer same-nick: ${aNum} (ours, primary`)
      && l.includes(`meets ${p1Num} (unknown) from ${HUB_NAME}`)
      && l.includes(`account ${account}:`));
    expect(hubDecided.length, "the hub logged its same-nick decision for P1").toBeGreaterThan(0);
    expect(leafDecided.length, "the leaf logged its same-nick decision for A").toBeGreaterThan(0);
    const keep = /: keep, refuse\s*$/;
    const swap = /: demote, swap\s*$/;
    for (const line of hubDecided) {
      expect(line, `the hub ${hubKeeps ? 'keeps P1' : 'demotes P1'} (RED on the first form of the fix: classic, classic)`)
        .toMatch(hubKeeps ? keep : swap);
    }
    for (const line of leafDecided) {
      expect(line, `the leaf ${hubKeeps ? 'demotes A' : 'keeps A'}`).toMatch(hubKeeps ? swap : keep);
    }

    // Nobody was disconnected: no KILL of either numeric on any server's
    // wire (the slot included), and both sockets carry on under X.
    const killOf = new RegExp(`^(?:@\\S+ )?\\S+ D (?:${reEscape(p1Num)}|${reEscape(aNum)}) `);
    for (const ctr of [HUB_CONTAINER, LEAF_CONTAINER, 'nefarious-upstream'] as const) {
      expect(parsedServerLines(ctr, sinceIso).filter(l => killOf.test(l)),
        `no KILL of P1 or A reached ${ctr}`).toEqual([]);
    }
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await answers(p1, 'equal-ts-p1'), 'P1 answers').toBe(true);
    expect(await answers(a, 'equal-ts-a'), 'A answers').toBe(true);
    expect(lastNick(p1), 'P1 keeps X').toBe(X);
    expect(lastNick(a), 'A keeps X').toBe(X);

    // One session, one id, both connections in it, on both servers.
    for (const [who, c] of [['P1', p1], ['A', a]] as const) {
      const info = await bouncerInfo(c);
      expect(info?.sessionId, `${who} is in the session, under its id`).toBe(sess);
      expect(info?.live, `${who}'s session has both connections`).toBe(2);
    }
    expect(await sessionRows(hubOper, sess), "the hub's record of the session").not.toEqual([]);
    expect(await sessionRows(leafOper, sess), "the leaf's record of the session").not.toEqual([]);
    // Both servers agree on who holds X: the keeper, with the other as its
    // alias.
    expect(await whoisServer(hubOper, X), 'X seen from the hub').toBe(keeperServer);
    expect(await whoisServer(leafOper, X), 'X seen from the leaf').toBe(keeperServer);
    for (const [where, op] of [['the hub', hubOper], ['the leaf', leafOper]] as const) {
      const st = await check(op, X);
      expect(st.primary?.numeric, `${where}: X is the keeper`).toBe(keeperNum);
      expect(st.aliases.map(al => al.numeric), `${where}: the other copy is its alias`).toContain(loserNum);
    }
  }, 300_000);
});
