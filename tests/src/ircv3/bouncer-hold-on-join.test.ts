import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  SLOT_NAME,
  SLOT,
  HUB_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  linkPresent,
  waitLink,
  lastNick,
  closedOrKilled,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  connectClient,
  ownNick,
  getKeycloakAdminToken,
  IRC_OPER,
  type CheckBouncerState,
  type CountedMember,
  type Counters,
} from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl';
import { createRawSocketClient } from '../helpers/ircv3-client';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;
const HUB2_NAME = 'hub2.fractalrealities.net';

/**
 * Turning hold on joins the account's session (W3 12c-2b; user decision
 * 2026-10-27: "they're only supposed to get the one").
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A client of the account that is
 * in no session -- it logged in while the account's hold preference was
 * off -- turns hold on (MODE +b, BOUNCER SET HOLD on, PERSISTENCE SET ON)
 * while the account already has a session. Before 12c-2b each of the
 * three made a second, parallel session (the bed allows five); now the
 * client joins the one session, as a fresh login of the account would:
 *  - its old face leaves once everywhere, L included (one QUIT, one
 *    msgid), and its socket is told PART for each of its own channels
 *    (U1);
 *  - it takes the primary's face (NICK echo first), is a device of the
 *    primary in the primary's channels, and the other fork server files
 *    it as one (a fresh BX C);
 *  - when the session's primary is our own held ghost, the client takes
 *    the slot (BX P ghost -> client on L).
 * A join the session refuses (another Keycloak user's, full, TLS) gives
 * FAIL and leaves the hold off, with nothing on the wire (U2).
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so the cases take hub2 off.
 */

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** The record's own primary slot as CHECK -b prints it ("BouncerSession:: <sessid> <state> <hs_client|->"). */
function sessionSlot(st: CheckBouncerState | null): string | undefined {
  const line = st?.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
}

/** The numeric CHECK prints for `nick` itself ("Nick:: <nick> (<YYXXX>)"), or ''. */
async function numericOf(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const line = st?.rawLines.find(l => /^\s*Nick::/.test(l)) ?? '';
  return /\(([A-Za-z0-9[\]]{5})\)/.exec(line)?.[1] ?? '';
}

/** The session id CHECK shows for the client `nick` itself ('' when none). */
async function clientSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const line = st?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/** Whether CHECK files the client `nick` in a bouncer session (its "Bouncer Session::" block). */
async function inSession(op: RawSocketClient, nick: string): Promise<boolean> {
  const st = await check(op, nick);
  return (st?.rawLines ?? []).some(l => /^Bouncer Session::/.test(l.trim()));
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server for `account`. */
async function accountRows(op: RawSocketClient, account: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  const re = new RegExp(` 780 \\S+ ${reEscape(account)} `, 'i');
  return rows.filter(r => re.test(r));
}

/** The P10 lines among `lines` that name `numeric` as their source or as a word. */
function naming(lines: string[], numeric: string): string[] {
  const re = new RegExp(`(?:^| |:|,)${reEscape(numeric)}(?: |$|,|:)`);
  return lines.filter(l => re.test(l.replace(/^@\S+ /, '')));
}

/** The token (command) of a P10 line, after its tags and source. */
function token(line: string): string {
  return line.replace(/^@\S+ /, '').split(' ')[1] ?? '';
}

/** Send `line` from `c`; the first line `done` accepts (8 s), or ''. */
async function reply(c: RawSocketClient, line: string, done: (raw: string) => boolean, ms = 8000): Promise<string> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(line);
  const deadline = Date.now() + ms;
  for (;;) {
    const m = c.allParsedLines.slice(mark).find(x => done(x.raw));
    if (m) return m.raw;
    if (Date.now() >= deadline) return '';
    await sleep(100);
  }
}

/** `c`'s user modes, from MODE <nick> (221). */
async function umodes(c: RawSocketClient, nick: string): Promise<string> {
  const r = await reply(c, `MODE ${nick}`, raw => / 221 /.test(raw));
  return / 221 \S+ :?(\S*)/.exec(r)?.[1] ?? '';
}

/** Wait until `c` has a line matching `pred` after `mark` (up to `ms`). */
async function seen(c: RawSocketClient, mark: number, pred: (raw: string) => boolean, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (c.allParsedLines.slice(mark).some(m => pred(m.raw))) return true;
    await sleep(100);
  }
  return false;
}

/** NAMES `chan` as `c` sees it: the member tokens, sorted. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .sort();
}

describe('bouncer: turning hold on joins the account\'s session', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  /** Features a case changed on a server: restored after it. */
  const features: { where: 'hub' | 'leaf'; name: string; value: string }[] = [];
  let hub2WasLinked = false;

  afterEach(async () => {
    for (const f of features) {
      try {
        const { host, port } = f.where === 'hub' ? PRIMARY_SERVER : leafAddress();
        const op = f.where === 'hub' ? await ircOper() : (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
        op.send(`SET ${f.name} ${f.value}`);
        await sleep(500);
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not restore ${f.name} on the ${f.where}: ${(err as Error).message}`);
      }
    }
    features.length = 0;
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('hjc') });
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
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  }, 180_000);

  /** Skip unless the prod graph is up; a pool account. */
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

  /** An oper on the hub (hub2 taken off), one on the leaf, one on the slot. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; slotOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    hub2WasLinked = (await dropHub2(hubOp)) || hub2WasLinked;
    const { host, port } = leafAddress();
    const leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const slotOp = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotOp);
    return { hubOp, leafOp, slotOp };
  }

  /** The account's hold preference off (a throwaway login in no session):
   * the next logins of the account are in no session. */
  async function holdOff(account: string, password: string): Promise<void> {
    const q = await createSaslBouncerClient(account, password, { nick: uniqueNick('hq') });
    expect(await bouncerDisableHold(q.client), 'hold off').toBe(true);
    q.client.send('QUIT');
    q.client.close();
    await sleep(1500);
  }

  /** A login of the account in no session, on the hub or the leaf. */
  async function plainLogin(account: string, password: string, where: 'hub' | 'leaf', nick: string,
    extraCaps: string[] = [], realname?: string): Promise<RawSocketClient> {
    const { host, port } = where === 'hub' ? PRIMARY_SERVER : leafAddress();
    const r = await createSaslBouncerClient(account, password, { host, port, nick, extraCaps, realname });
    bouncers.push(r.client);
    expect(r.nick, `${nick} registered under its own nick`).toBe(nick);
    expect((await bouncerInfo(r.client))?.state, `${nick} is in no session`).toBe('none');
    return r.client;
  }

  /** An IRC operator on the hub that may send METADATA (the cap gates it). */
  async function metadataOper(): Promise<RawSocketClient> {
    const op = await connectClient(PRIMARY_SERVER, 'hmdop', ['draft/metadata-2']);
    clients.push(op);
    op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.waitForNumeric('381', 8000);
    return op;
  }

  /** Both fork servers' counters against the roles of the account's connections. */
  async function countersMatch(hubOp: RawSocketClient, leafOp: RawSocketClient, hubZ0: Counters,
    leafZ0: Counters, members: CountedMember[], when: string): Promise<void> {
    const hubWant = expectedCounters(hubZ0, HUB_NAME, members);
    expect.soft(await settledCounters(hubOp, hubWant), `the hub's counters ${when}`).toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, members);
    expect.soft(await settledCounters(leafOp, leafWant), `the leaf's counters ${when}`).toEqual(leafWant);
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  /** The P10 lines the slot parsed since `since` naming `num`, waiting until `done` holds. */
  async function slotNaming(since: string, num: string, done: (ls: string[]) => boolean): Promise<string[]> {
    const lines = await waitParsedServerLines(SLOT.container, since, ls => done(naming(ls, num)), 10_000);
    return naming(lines, num);
  }

  /**
   * Test 1 (design item 13): J, a hub login in no session, sets +b while P,
   * another hub login, holds the account's session. J joins it.
   */
  it('a local client in no session that sets +b joins the session of a live primary of ours: its face quits once, its socket is told, every server files it as the primary\'s device', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('hx');
    const J0 = uniqueNick('hj');
    const pChan = uniqueChannel('w3hp');
    const jChan = uniqueChannel('w3hj');

    // Observers of J's channel on the hub and the leaf (message tags: the
    // QUIT's msgid), and the slot's oper in both channels.
    const hubObs = await connectClient(PRIMARY_SERVER, 'hob', ['message-tags']);
    clients.push(hubObs);
    const leafObs = await connectClient({ host: leafHost, port: leafPort, name: 'leaf' }, 'lob', ['message-tags']);
    clients.push(leafObs);
    for (const c of [hubObs, leafObs, slotOp]) {
      c.send(`JOIN ${jChan}`);
      await c.waitForLine(new RegExp(` JOIN :?${reEscape(jChan)}`, 'i'), 8000);
    }
    slotOp.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(` JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    // J has setname and a realname of its own: the face it takes is P's.
    const pReal = `w3hj P ${X}`;
    const j = await plainLogin(account, password, 'hub', J0, ['message-tags', 'setname'], `w3hj J ${J0}`);
    const p = await plainLogin(account, password, 'hub', X, [], pReal);
    j.send(`JOIN ${jChan}`);
    await slotOp.waitForLine(new RegExp(`:${reEscape(J0)}!\\S+ JOIN :?${reEscape(jChan)}`, 'i'), 8000);
    p.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(`:${reEscape(X)}!\\S+ JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "P's session").not.toBe('');
    const pNum = await numericOf(hubOp, X);
    const jNum = await numericOf(hubOp, J0);
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    expect(jNum, "J's numeric").toMatch(NUMERIC);
    await sleep(1000);

    const mJ = j.allParsedLines.length;
    const mH = hubObs.allParsedLines.length;
    const mL = leafObs.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(2000);

    // J is in P's session, with P's face.
    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the primary\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);

    // J's socket: PART of its own channel (by its old face), then the NICK
    // echo, then the session's channel.
    const jLines = j.allParsedLines.slice(mJ);
    const partAt = jLines.findIndex(m => m.command === 'PART' && m.source?.nick === J0
      && (m.params[0] ?? '').toLowerCase() === jChan.toLowerCase());
    const nickAt = jLines.findIndex(m => m.command === 'NICK' && m.source?.nick === J0
      && (m.params[0] ?? '').toLowerCase() === X.toLowerCase());
    const joinAt = jLines.findIndex(m => m.command === 'JOIN'
      && (m.params[0] ?? '').toLowerCase() === pChan.toLowerCase());
    expect(partAt, `J was told PART ${jChan}`).toBeGreaterThanOrEqual(0);
    expect(nickAt, 'J was told its NICK change').toBeGreaterThan(partAt);
    expect(joinAt, `J was told JOIN ${pChan}`).toBeGreaterThan(nickAt);
    // Its realname is P's: told by SETNAME (setname), after the NICK echo.
    const setnameAt = jLines.findIndex(m => m.command === 'SETNAME');
    expect(setnameAt, 'J was told SETNAME').toBeGreaterThan(nickAt);
    expect(jLines[setnameAt]?.params[0], "P's realname").toBe(pReal);
    expect(jLines.filter(m => m.command === 'SETNAME'), 'one SETNAME').toHaveLength(1);
    expect(jLines.some(m => m.command === '353' && m.raw.includes(pChan)), `J got NAMES for ${pChan}`).toBe(true);
    expect(jLines.filter(m => m.command === 'QUIT' || m.command === 'ERROR'), 'J was told no QUIT').toEqual([]);

    // One QUIT of J's old face, one msgid, on the hub and the leaf.
    const quitOf = (c: RawSocketClient, mark: number) => c.allParsedLines.slice(mark)
      .filter(m => m.command === 'QUIT' && m.source?.nick === J0);
    await seen(leafObs, mL, raw => new RegExp(`^(?:@\\S+ )?:${reEscape(J0)}!\\S+ QUIT `).test(raw));
    const hq = quitOf(hubObs, mH);
    const lq = quitOf(leafObs, mL);
    expect(hq.map(m => m.params[0]), 'the hub observer saw one QUIT of J').toEqual([`Attached to ${X}'s session`]);
    expect(lq.map(m => m.params[0]), 'the leaf observer saw one QUIT of J').toEqual([`Attached to ${X}'s session`]);
    expect(hq[0]?.tags?.msgid, 'the QUIT carries a msgid').toBeTruthy();
    expect(lq[0]?.tags?.msgid, 'one msgid on both servers').toBe(hq[0]?.tags?.msgid);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'QUIT' && m.source?.nick === J0)
      .map(m => m.params[0]), 'the slot saw one QUIT of J').toEqual([`Attached to ${X}'s session`]);

    // The slot heard Q(J) and nothing else that names J: no N, KILL or BX.
    const sl = await slotNaming(since, jNum, ls => ls.some(l => token(l) === 'Q'));
    expect(sl.filter(l => token(l) === 'Q'), 'exactly one Q of J reached the slot').toHaveLength(1);
    expect(sl.filter(l => ['N', 'D', 'BX'].includes(token(l))), 'no N, KILL or BX naming J reached the slot').toEqual([]);

    // Both fork servers file J as P's device.
    const hubSt = await check(hubOp, X);
    const leafSt = await check(leafOp, X);
    expect(hubSt?.primary?.numeric, "the hub's X is P").toBe(pNum);
    expect(leafSt?.primary?.numeric, "the leaf's X is P").toBe(pNum);
    expect(hubSt?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the hub files J as P's alias").toBe(pNum);
    expect(leafSt?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the leaf files J as P's alias").toBe(pNum);
    expect(hubSt?.aliases.find(a => a.numeric === jNum)?.sessid, "J carries the session's id").toBe(sess);
    expect(await names(hubObs, jChan), `${jChan} on the hub no longer lists J`).not.toContain(J0);

    // J speaks as P toward the slot.
    const msg = `w3hj-${Date.now()}`;
    const mS2 = slotOp.allParsedLines.length;
    j.send(`PRIVMSG ${pChan} :${msg}`);
    expect(await seen(slotOp, mS2, raw => raw.includes(msg)), "J's PRIVMSG reached the slot").toBe(true);
    const got = slotOp.allParsedLines.slice(mS2).find(m => m.raw.includes(msg));
    expect(got?.source?.nick, 'from P\'s face').toBe(X);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }], 'after the join');

    // P leaves: J is promoted, and the slot sees no QUIT of X.
    const mS3 = slotOp.allParsedLines.length;
    const since3 = new Date().toISOString();
    p.send('QUIT :w3 12c-2b primary leaves');
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(3000);
    expect(closedOrKilled(j, mJ), 'J survives P').toEqual([]);
    expect(slotOp.allParsedLines.slice(mS3).filter(m => m.command === 'QUIT' && m.source?.nick === X),
      'the slot saw no QUIT of X').toEqual([]);
    expect((await check(hubOp, X))?.primary?.numeric, 'J is the primary now').toBe(jNum);
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(pNum)} ${reEscape(jNum)} `);
    expect((await waitParsedServerLines(SLOT.container, since3, ls => ls.some(l => bxP.test(l)))).filter(l => bxP.test(l)),
      'the slot renumbered P to J').toHaveLength(1);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after the promote');
  }, 240_000);

  /**
   * Item 6 (12c-2a carry 6): the joiner takes P's face whole, its hidden
   * host included -- a J with +x joining a P without it loses +x (told in
   * the core's one MODE line) and shows P's host.
   */
  it("a joiner with +x takes the face of a primary without it: -x, and the primary's host", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('xx');
    const J0 = uniqueNick('xj');
    await holdOff(account, password);
    const j = await plainLogin(account, password, 'hub', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await umodes(j, J0), 'J has +x').toMatch(/x/);
    // P shows its real host (HOST_HIDING_STYLE 3 lets it remove +x).
    expect(await reply(p, `MODE ${X} -x`, raw => / MODE /.test(raw) || / 4\d\d /.test(raw)), 'P drops +x').toMatch(/-x/);
    expect(await umodes(p, X), 'P has no +x').not.toMatch(/x/);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const opNick = ownNick(hubOp);
    // P's face, as a line of P's shows it to the hub oper.
    const faceOf = async (c: RawSocketClient, tag: string): Promise<string> => {
      const mark = hubOp.allParsedLines.length;
      c.send(`PRIVMSG ${opNick} :${tag}`);
      await seen(hubOp, mark, raw => raw.includes(tag));
      return hubOp.allParsedLines.slice(mark).find(m => m.raw.includes(tag))?.source?.full ?? '';
    };
    const pFace = await faceOf(p, `w3hx-p-${Date.now()}`);
    expect(pFace, "P's face").toMatch(new RegExp(`^${reEscape(X)}!`));
    expect(await faceOf(j, `w3hx-j0-${Date.now()}`), "J's own face before").not.toBe(pFace);

    const mJ = j.allParsedLines.length;
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(1500);
    const modeLines = j.allParsedLines.slice(mJ).filter(m => m.command === 'MODE');
    expect(modeLines.some(m => /-[A-Za-z]*x/.test(m.params.slice(1).join(' '))), 'J was told -x').toBe(true);
    expect(await umodes(j, X), 'J has no +x').not.toMatch(/x/);
    expect(await faceOf(j, `w3hx-j1-${Date.now()}`), "J speaks with P's face").toBe(pFace);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 180_000);

  /**
   * Test 2: the same with J on the leaf: the leaf's copy of the session
   * names P (the hub's client) as its primary, and J is filed under it.
   */
  it('a leaf client in no session that sets +b joins the hub\'s session; the leaf\'s copy keeps P as its primary, and a later leaf login attaches to it', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const X = uniqueNick('rx');
    const J0 = uniqueNick('rj');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'leaf', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "P's session").not.toBe('');
    const pNum = await numericOf(hubOp, X);
    const jNum = await numericOf(leafOp, J0);
    expect(jNum, "J's numeric").toMatch(NUMERIC);
    await sleep(1000);

    const mJ = j.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(2000);

    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the primary\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
    expect(sessionSlot(await check(leafOp, X)), "the leaf's copy has P in its primary slot").toBe(pNum);
    const leafSt = await check(leafOp, X);
    expect(leafSt?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the leaf files J as P's alias").toBe(pNum);
    expect((await check(hubOp, X))?.aliases.find(a => a.numeric === jNum)?.primaryNumeric,
      "the hub files J as P's alias").toBe(pNum);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);

    // L heard Q(J), relayed by the hub, and nothing else naming J.
    const sl = await slotNaming(since, jNum, ls => ls.some(l => token(l) === 'Q'));
    expect(sl.filter(l => token(l) === 'Q'), 'exactly one Q of J reached the slot').toHaveLength(1);
    expect(sl.filter(l => ['N', 'D', 'BX'].includes(token(l))), 'no N, KILL or BX naming J reached the slot').toEqual([]);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'KILL'), 'no KILL on the slot').toEqual([]);

    // A later leaf login attaches to the session as P's device.
    const { host: leafHost, port: leafPort } = leafAddress();
    const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('rl') });
    bouncers.push(r2.client);
    await sleep(1500);
    expect(lastNick(r2.client).toLowerCase(), 'the leaf login carries the primary\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(r2.client))?.sessionId, "the leaf login is in P's session").toBe(sess);
    expect(await accountRows(leafOp, account), 'still one session on the leaf').toHaveLength(1);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }, { role: 'alias', home: LEAF_NAME }],
      'after the join');
  }, 240_000);

  /**
   * Test 3: P's session is held on the hub (its ghost G); J, a hub client
   * in no session, sets +b: it joins and then takes the slot. L hears
   * Q(J) and then BX P G->J.
   */
  it('a local client that sets +b while our ghost holds the session takes the slot: the slot hears Q(J), then BX P from the ghost to J', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const X = uniqueNick('gx');
    const J0 = uniqueNick('gj');
    const pChan = uniqueChannel('w3hg');
    slotOp.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(` JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'hub', J0);
    const p = await plainLogin(account, password, 'hub', X);
    p.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(`:${reEscape(X)}!\\S+ JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const gNum = await numericOf(hubOp, X);
    const jNum = await numericOf(hubOp, J0);
    expect(gNum, "P's numeric").toMatch(NUMERIC);
    // P's connection drops: the hub holds the session (G).
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let state = '';
    for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
      state = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(state)) await sleep(500);
    }
    expect(state, 'the hub holds the session').toMatch(/HOLDING/);

    const mJ = j.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(3000);

    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the session\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, 'J is in the session').toBe(sess);
    const hubSt = await check(hubOp, X);
    expect(hubSt?.primary?.numeric, 'J holds the slot').toBe(jNum);
    expect(hubSt?.rawLines.find(l => /Session state::/.test(l)), 'the session is live again').toMatch(/ACTIVE/);
    expect((await check(leafOp, X))?.primary?.numeric, "the leaf's X is J").toBe(jNum);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);

    // L: Q(J), then BX P G -> J.
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(gNum)} ${reEscape(jNum)} `);
    const lines = await waitParsedServerLines(SLOT.container, since, ls => ls.some(l => bxP.test(l)), 10_000);
    const q = lines.findIndex(l => naming([l], jNum).length > 0 && token(l) === 'Q');
    const bx = lines.findIndex(l => bxP.test(l));
    expect(q, 'the slot heard Q(J)').toBeGreaterThanOrEqual(0);
    expect(bx, 'then BX P from the ghost to J').toBeGreaterThan(q);
    expect(lines.filter(l => bxP.test(l)), 'one BX P').toHaveLength(1);
    expect(naming(lines, jNum).filter(l => ['N', 'D'].includes(token(l))), 'no N or KILL for J').toEqual([]);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'QUIT' && m.source?.nick === X),
      'the slot saw no QUIT of X').toEqual([]);
    expect(await names(slotOp, pChan), `the slot keeps X in ${pChan}`).toContain(X);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after the join and promote');
  }, 240_000);

  /**
   * Test 4: the session is held on the hub; J, a leaf client in no
   * session, sets +b: the session moves to J (the hub's BX C receiver
   * promotes it, as for a leaf login).
   */
  it('a leaf client that sets +b while the hub\'s ghost holds the session takes the session over', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const X = uniqueNick('mx');
    const J0 = uniqueNick('mj');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'leaf', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const gNum = await numericOf(hubOp, X);
    const jNum = await numericOf(leafOp, J0);
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let state = '';
    for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
      state = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(state)) await sleep(500);
    }
    expect(state, 'the hub holds the session').toMatch(/HOLDING/);

    const mJ = j.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(3000);

    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the session\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, 'J is in the session').toBe(sess);
    expect((await check(hubOp, X))?.primary?.numeric, "the hub's X is J").toBe(jNum);
    expect((await check(leafOp, X))?.primary?.numeric, "the leaf's X is J").toBe(jNum);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(gNum)} ${reEscape(jNum)} `);
    const lines = await waitParsedServerLines(SLOT.container, since, ls => ls.some(l => bxP.test(l)), 10_000);
    const q = lines.findIndex(l => naming([l], jNum).length > 0 && token(l) === 'Q');
    expect(q, 'the slot heard Q(J)').toBeGreaterThanOrEqual(0);
    expect(lines.findIndex(l => bxP.test(l)), 'then BX P from the ghost to J').toBeGreaterThan(q);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'QUIT' && m.source?.nick === X),
      'the slot saw no QUIT of X').toEqual([]);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: LEAF_NAME }], 'after the move');
  }, 240_000);

  /**
   * Test 5 (U2): a join the session refuses gives FAIL, leaves the hold
   * off, and puts nothing on the wire. The bed can build two of the three
   * refusals with a feature: the session full (BOUNCER_MAX_ALIASES) and
   * TLS required (BOUNCER_REQUIRE_TLS); another Keycloak user's session is
   * its own case below.
   */
  for (const refusal of [
    { name: 'full', feature: 'BOUNCER_MAX_ALIASES', on: '1', off: '4', code: 'SESSION_FULL',
      text: 'Account already has an active session on this network' },
    { name: 'TLS', feature: 'BOUNCER_REQUIRE_TLS', on: 'TRUE', off: 'FALSE', code: 'TLS_REQUIRED',
      text: 'Account already has an active session on this network' },
  ]) {
    it(`a +b the session refuses (${refusal.name}) gives FAIL: the hold stays off, J stays as it was, nothing goes on the wire`, async (ctx) => {
      const { account, password } = await prodGraph(ctx);
      const { hubOp, leafOp } = await opers();
      const X = uniqueNick('fx');
      const J0 = uniqueNick('fj');
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);

      await holdOff(account, password);
      const j = await plainLogin(account, password, 'hub', J0);
      const p = await plainLogin(account, password, 'hub', X);
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
      const members: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'live', home: HUB_NAME }];
      if (refusal.name === 'full') {
        // A device of P's on the hub fills the session at one alias.
        const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('fa') });
        bouncers.push(ra.client);
        await sleep(1000);
        expect(lastNick(ra.client).toLowerCase(), 'A is P\'s device').toBe(X.toLowerCase());
        members.push({ role: 'alias', home: HUB_NAME });
      }
      hubOp.send(`SET ${refusal.feature} ${refusal.on}`);
      features.push({ where: 'hub', name: refusal.feature, value: refusal.off });
      await sleep(500);
      const jNum = await numericOf(hubOp, J0);
      const jSid = await clientSessionId(hubOp, J0);

      const mJ = j.allParsedLines.length;
      const since = new Date().toISOString();
      const fail = await reply(j, `MODE ${J0} +b`, raw => / FAIL /.test(raw) || / MODE /.test(raw));
      expect(fail, 'J is refused').toMatch(new RegExp(`FAIL MODE ${refusal.code} \\S+ :${reEscape(refusal.text)}`));
      await sleep(2000);
      expect(await umodes(j, J0), 'J is not +b').not.toMatch(/b/);
      expect(lastNick(j), 'J keeps its nick').toBe(J0);
      expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
      expect(await clientSessionId(hubOp, J0), 'J keeps its id').toBe(jSid);
      expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
      expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
      expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
      // Nothing about J left the hub: no line the leaf or the slot parsed names it.
      await sleep(500);
      expect(naming(parsedServerLines('nefarious2', since), jNum), 'the leaf heard nothing of J').toEqual([]);
      expect(naming(parsedServerLines(SLOT.container, since), jNum), 'the slot heard nothing of J').toEqual([]);
      expect(parsedServerLines('nefarious2', since).filter(l => / BS [CA] /.test(l)), 'no BS C or BS A reached the leaf').toEqual([]);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0, members, 'after the refusal');
    }, 240_000);
  }

  /**
   * Test 5, Keycloak: the session belongs to another Keycloak user (#16).
   * The bed stages it with a throwaway Keycloak user: P logs in as it and
   * holds a session; the user is deleted and made again under the same
   * name, with a new id (the realm's webhook listener is off meanwhile, so
   * the deletion does not deauth P); J logs in as the new user while the
   * account's hold preference is off, and sets +b.
   *
   * Live: P is still connected. Held (ruling W3-T12c-2b-a): P's connection
   * has dropped, so the session is the previous user's leftover held here
   * with nothing connected -- the one a fresh login confirmed by Keycloak
   * ends (END_STALE). A hold turned on after registration never ends it:
   * its Keycloak check is the registration's, which may be stale.
   */
  for (const held of [false, true]) {
    it(`a +b into a ${held ? 'held' : 'live'} session of another Keycloak user gives FAIL: the hold stays off, ${held ? 'the session is kept, ' : ''}nothing goes on the wire`, async (ctx) => {
      if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
        console.warn('SKIPPED: needs the prod graph');
        ctx.skip();
      }
      const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';
      let token = '';
      try { token = await getKeycloakAdminToken(); } catch { /* no admin */ }
      if (!token) {
        console.warn('SKIPPED: no Keycloak admin token');
        ctx.skip();
      }
      const kc = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`${KC}/admin/realms/testnet${path}`, {
        ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
      });
      const user = `testhj${Math.random().toString(36).slice(2, 7)}`;
      const pw1 = 'HoldJoin!2026a';
      const pw2 = 'HoldJoin!2026b';
      const make = async (pw: string): Promise<string> => {
        const res = await kc('/users', { method: 'POST', body: JSON.stringify({
          username: user, enabled: true, emailVerified: true, email: `${user}@example.com`,
          credentials: [{ type: 'password', value: pw, temporary: false }] }) });
        expect(res.ok || res.status === 409, `create ${user}: ${res.status}`).toBe(true);
        const q = await kc(`/users?username=${encodeURIComponent(user)}&exact=true`);
        return (await q.json())[0].id;
      };
      const { hubOp, leafOp } = await opers();
      let userId = '';
      let listeners: string[] | null = null;
      try {
        userId = await make(pw1);
        accounts.push({ account: user, password: pw2 });
        const X = uniqueNick('kx');
        const J0 = uniqueNick('kj');
        const rp = await createSaslBouncerClient(user, pw1, { nick: X });
        const p = rp.client;
        bouncers.push(p);
        expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
        const idA = /Keycloak id::\s*(\S+)/.exec((await check(hubOp, X))?.rawLines.find(l => /Keycloak id::/.test(l)) ?? '')?.[1] ?? '';
        expect(idA, "P's Keycloak id").not.toBe('');
        const sess = (await bouncerInfo(p))?.sessionId ?? '';
        expect(sess, "P's session").not.toBe('');

        // The user deleted and made again, with the webhook listener off.
        const cfg = await (await kc('/events/config')).json();
        listeners = [...(cfg.eventsListeners ?? [])];
        expect((await kc('/events/config', { method: 'PUT', body: JSON.stringify({
          ...cfg, eventsListeners: (listeners ?? []).filter(l => l !== 'webhook-events') }) })).ok,
          'the webhook listener is off').toBe(true);
        expect((await kc(`/users/${userId}`, { method: 'DELETE' })).ok, 'the user is deleted').toBe(true);
        userId = await make(pw2);
        expect((await kc('/events/config', { method: 'PUT', body: JSON.stringify({ ...cfg, eventsListeners: listeners }) })).ok,
          'the webhook listener is back').toBe(true);
        listeners = null;
        await sleep(1000);
        expect(await inSession(hubOp, X), "P's session stands").toBe(true);
        // The account's hold preference off, the session kept (an oper's
        // account-wide write; P's own SET HOLD off would end the session).
        const mdOp = await metadataOper();
        mdOp.send(`METADATA *${user} SET draft/persistence/hold private :0`);
        await sleep(1500);
        // J: the new user, in no session.
        const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
        bouncers.push(c);
        await c.capLs();
        await c.capReq(['sasl']);
        expect((await authenticateSaslPlain(c, user, pw2)).success, 'J logs in as the new user').toBe(true);
        c.capEnd();
        c.register(J0);
        await c.waitForNumeric('001', 15_000);
        await sleep(500);
        const idB = /Keycloak id::\s*(\S+)/.exec((await check(hubOp, J0))?.rawLines.find(l => /Keycloak id::/.test(l)) ?? '')?.[1] ?? '';
        expect(idB, "J's Keycloak id").not.toBe('');
        expect(idB, 'a different Keycloak user').not.toBe(idA);
        expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
        const jNum = await numericOf(hubOp, J0);
        if (held) {
          // The preference on again (J is in no session already), and P's
          // connection drops: the hub holds the previous user's session,
          // nothing connected.
          mdOp.send(`METADATA *${user} SET draft/persistence/hold private :1`);
          await sleep(1500);
          p.close();
          bouncers.splice(bouncers.indexOf(p), 1);
          let state = '';
          for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
            state = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
            if (!/HOLDING/.test(state)) await sleep(500);
          }
          expect(state, 'the hub holds the previous user\'s session').toMatch(/HOLDING/);
        }

        // J's own modes before: in the held case the oper's account-wide
        // write of the preference has put +b on it already.
        const before = await umodes(c, J0);
        const mJ = c.allParsedLines.length;
        const since = new Date().toISOString();
        const fail = await reply(c, `MODE ${J0} +b`, raw => / FAIL /.test(raw) || / MODE /.test(raw));
        expect(fail, 'J is refused').toMatch(/FAIL MODE SESSION_CONFLICT \S+ :This account's session belongs to its previous Keycloak user; ask an operator/);
        await sleep(2000);
        expect(c.allParsedLines.slice(mJ).filter(m => m.command === 'MODE'), 'no mode change for J').toEqual([]);
        expect(await umodes(c, J0), "J's modes are unchanged").toBe(before);
        if (!held)
          expect(before, 'J is not +b').not.toMatch(/b/);
        expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
        expect(closedOrKilled(c, mJ), 'J stays connected').toEqual([]);
        const rows = await accountRows(hubOp, user);
        expect(rows, 'the hub has one session of the account').toHaveLength(1);
        expect(rows[0], 'the previous user\'s session stands').toContain(sess);
        if (held)
          expect(rows[0], 'still held').toMatch(/ holding /);
        expect(await accountRows(leafOp, user), 'the leaf has one session of the account').toHaveLength(1);
        expect(naming(parsedServerLines('nefarious2', since), jNum), 'the leaf heard nothing of J').toEqual([]);
        expect(naming(parsedServerLines(SLOT.container, since), jNum), 'the slot heard nothing of J').toEqual([]);
        expect(parsedServerLines('nefarious2', since).filter(l => / BS [CAXD] /.test(l)), 'no BS line reached the leaf').toEqual([]);
        expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
        expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
      } finally {
        try {
          token = await getKeycloakAdminToken();
          if (listeners) {
            const cfg = await (await kc('/events/config')).json();
            await kc('/events/config', { method: 'PUT', body: JSON.stringify({ ...cfg, eventsListeners: listeners }) });
          }
          for (const c of bouncers) {
            try { await bouncerDisableHold(c); } catch { /* gone */ }
          }
          // The previous user's session (held, in the held case) goes too.
          hubOp.send(`BOUNCER ORESET ${user}`);
          await sleep(1500);
          if (userId) await kc(`/users/${userId}`, { method: 'DELETE' });
        } catch { /* best effort */ }
      }
    }, 240_000);
  }

  /** Test 6 (U3): BOUNCER SET HOLD on and PERSISTENCE SET ON join as +b does. */
  for (const cmd of [
    { name: 'BOUNCER SET HOLD on', send: 'BOUNCER SET HOLD on', done: / (NOTE|FAIL) BOUNCER (SETTINGS_UPDATED|SESSION_CREATED|[A-Z_]+ )/ },
    { name: 'PERSISTENCE SET ON', send: 'PERSISTENCE SET ON', done: / PERSISTENCE SET |FAIL PERSISTENCE / },
  ]) {
    it(`${cmd.name} from a client in no session joins the account's session`, async (ctx) => {
      const { account, password } = await prodGraph(ctx);
      const { hubOp, leafOp, slotOp } = await opers();
      const X = uniqueNick('cx');
      const J0 = uniqueNick('cj');
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);

      await holdOff(account, password);
      const j = await plainLogin(account, password, 'leaf', J0);
      const p = await plainLogin(account, password, 'hub', X);
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
      const sess = (await bouncerInfo(p))?.sessionId ?? '';
      const pNum = await numericOf(hubOp, X);
      const jNum = await numericOf(leafOp, J0);
      const since = new Date().toISOString();
      const mJ = j.allParsedLines.length;
      const r = await reply(j, cmd.send, raw => cmd.done.test(raw));
      expect(r, `${cmd.name} answered`).not.toMatch(/FAIL/);
      await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
      await sleep(2000);
      expect(lastNick(j).toLowerCase(), 'J carries the primary\'s nick').toBe(X.toLowerCase());
      expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
      expect((await check(hubOp, X))?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the hub files J as P's alias").toBe(pNum);
      expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
      expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
      const sl = await slotNaming(since, jNum, ls => ls.some(l => token(l) === 'Q'));
      expect(sl.filter(l => token(l) === 'Q'), 'exactly one Q of J reached the slot').toHaveLength(1);
      expect(sl.filter(l => ['N', 'D', 'BX'].includes(token(l))), 'no N, KILL or BX naming J reached the slot').toEqual([]);
      expect(slotOp.allParsedLines.filter(m => m.command === 'KILL'), 'no KILL on the slot').toEqual([]);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
        [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }], 'after the join');
    }, 240_000);
  }

  /**
   * Test 7 (8b concern 2): P holds the session on the hub with a device A
   * on the leaf; during a leaf split the leaf promotes A, and N, a leaf
   * client in no session, sets +b: it joins the leaf's copy (A's), so no
   * second session is made, and at the relink the two copies of the one
   * session converge to one primary on both sides.
   */
  it('a +b during a split joins the leaf\'s copy of the session; after the relink there is one session and one primary on both sides', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('sx');
    const N0 = uniqueNick('sn');
    const { host: leafHost, port: leafPort } = leafAddress();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const n = await plainLogin(account, password, 'leaf', N0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const ra = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('sa') });
    const a = ra.client;
    bouncers.push(a);
    await sleep(1000);
    expect(lastNick(a).toLowerCase(), "A is P's device on the leaf").toBe(X.toLowerCase());
    const aNum = await (async () => (await check(leafOp, X))?.aliases.find(al => al.locality === 'local')?.numeric ?? '')();
    expect(aNum, "A's numeric").toMatch(NUMERIC);
    const mP = p.allParsedLines.length;
    const mA = a.allParsedLines.length;
    const mN = n.allParsedLines.length;

    await acrossASplit(hubOp, LEAF_NAME, async () => {
      // The leaf promotes A, the device left without its primary.
      let prim = '';
      for (let i = 0; i < 20 && prim !== aNum; i++) {
        prim = (await check(leafOp, X))?.primary?.numeric ?? '';
        if (prim !== aNum) await sleep(500);
      }
      expect(prim, 'the leaf promoted A').toBe(aNum);
      const mN2 = n.allParsedLines.length;
      n.send(`MODE ${N0} +b`);
      await seen(n, mN2, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
      await sleep(1500);
      expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
      expect(lastNick(n).toLowerCase(), 'N joined the leaf\'s copy').toBe(X.toLowerCase());
      if (hub2WasLinked) await dropHub2(hubOp);
    });
    await sleep(5000);

    expect(closedOrKilled(p, mP), 'P survives').toEqual([]);
    expect(closedOrKilled(a, mA), 'A survives').toEqual([]);
    expect(closedOrKilled(n, mN), 'N survives').toEqual([]);
    const hubRows = await accountRows(hubOp, account);
    const leafRows = await accountRows(leafOp, account);
    expect(hubRows, 'the hub has one session of the account').toHaveLength(1);
    expect(leafRows, 'the leaf has one session of the account').toHaveLength(1);
    const hubSt = await check(hubOp, X);
    const leafSt = await check(leafOp, X);
    const prim = hubSt?.primary?.numeric ?? '';
    expect(prim, 'the hub has a primary').toMatch(NUMERIC);
    expect(leafSt?.primary?.numeric, 'the same primary on both sides').toBe(prim);
    expect(sessionSlot(hubSt), "the hub's record names it").toBe(prim);
    expect(sessionSlot(leafSt), "the leaf's record names it").toBe(prim);
    const ids = await Promise.all([p, a, n].map(async c => (await bouncerInfo(c))?.sessionId ?? ''));
    expect(new Set(ids).size, 'all three are in one session').toBe(1);
    expect(ids[0], 'the session').not.toBe('');
    void sess;
    const primServer = hubSt?.primary?.server ?? '';
    const members: CountedMember[] = [{ role: 'live', home: primServer }];
    for (const al of hubSt?.aliases ?? []) members.push({ role: 'alias', home: al.server });
    expect(members, 'one primary and two devices').toHaveLength(3);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, members, 'after the relink');
  }, 300_000);

  /**
   * Test 8 (carry M1): MODE P +b-b on a client in no session is no
   * change: no BS C or BS X on the wire, no record, and its id is kept.
   */
  it('MODE +b-b in one command on a client in no session changes nothing: no BS C or BS X, no record, the same id', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('bx');
    await holdOff(account, password);
    const p = await plainLogin(account, password, 'hub', X);
    const sid = await clientSessionId(hubOp, X);
    expect(sid, "P's own id").not.toBe('');
    const since = new Date().toISOString();
    p.send(`MODE ${X} +b-b`);
    await sleep(2500);
    const leafWire = parsedServerLines('nefarious2', since);
    expect(leafWire.filter(l => / BS [CXA] /.test(l)), 'no BS C, BS A or BS X reached the leaf').toEqual([]);
    expect(await accountRows(hubOp, account), 'no record on the hub').toEqual([]);
    expect(await accountRows(leafOp, account), 'no record on the leaf').toEqual([]);
    expect(await clientSessionId(hubOp, X), "P's id is unchanged").toBe(sid);
    expect(await umodes(p, X), 'P is not +b').not.toMatch(/b/);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 120_000);

  /**
   * Test 9 (carry: a device's +b reaches the holder): the holder's hold
   * preference is off while the session stands; a leaf device's MODE +b
   * turns it on on the hub, as its -b turns it off.
   */
  it("a leaf device's MODE +b turns the hub's hold preference on", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('dx');
    const { host: leafHost, port: leafPort } = leafAddress();
    await holdOff(account, password);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const ra = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('da') });
    const a = ra.client;
    bouncers.push(a);
    await sleep(1000);
    expect((await bouncerInfo(a))?.sessionId, "A is P's device").toBe(sess);
    // The preference off, the session kept (an oper's account-wide write).
    const mdOp = await metadataOper();
    mdOp.send(`METADATA *${account} SET draft/persistence/hold private :0`);
    await sleep(1500);
    expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub is off").toBe('off');

    const since = new Date().toISOString();
    expect(await reply(a, `MODE ${X} +b`, raw => / MODE /.test(raw) || / FAIL /.test(raw) || / 50[12] /.test(raw), 4000),
      'the leaf took the +b').not.toMatch(/FAIL/);
    await sleep(2000);
    expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub").toBe('on');
    expect((await bouncerInfo(p))?.sessionId, 'the session stands').toBe(sess);
    // The leaf told it (its own server; the hub parsed the line from the leaf).
    const md = new RegExp(`^(?:@\\S+ )?\\S+ MD ${reEscape(X)} draft/persistence/hold P :1$`, 'i');
    expect(parsedServerLines('nefarious', since).filter(l => md.test(l)), 'the leaf sent hold 1').toHaveLength(1);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 120_000);
});
