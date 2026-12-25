import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  ircOper,
  restoreLinks,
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

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A session made by the user mode `+b` is one the other fork server can
 * attach to.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub). A user who is
 * in no session sets `+b` on the hub: the hub makes a session and
 * announces it. There are three ways to turn hold on, and the two
 * commands (BOUNCER SET HOLD on, PERSISTENCE SET ON) announce the session
 * with BS C and then BS A, which names its primary. The user mode sent
 * BS C alone (pre-existing, found by the W3 12c design pass), so the
 * leaf's copy of the session had no primary: a login of the same account
 * on the leaf then took the copy over as a second live primary of the same
 * session id (auto-resume's orphan reclaim), outside any burst.
 *
 * With BS A sent, the leaf's copy names the hub's client as its primary,
 * and a leaf login attaches to it as an alias: one session, one primary.
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so the case takes hub2 off
 * while it runs.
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

/** The id of the record CHECK -b printed ("BouncerSession:: <sessid> ..."), or ''. */
function recordId(st: CheckBouncerState): string {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[1] : '';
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

/** The id of the bouncer session CHECK -b files `nick` under on `op`'s server ('' when none). */
async function checkSessionId(op: RawSocketClient, nick: string): Promise<string> {
  return recordId(await check(op, nick));
}

describe('bouncer: a session made by umode +b', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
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
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('umc') });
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
  }, 120_000);

  it("the leaf's copy names the hub's client as its primary, and a leaf login attaches to it as an alias", async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    accounts.push({ account, password });
    const B = uniqueNick('ub');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // The account opts out of holding, so the next hub login, PB, is in
    // no session.
    const q0 = await createSaslBouncerClient(account, password, { nick: uniqueNick('uq') });
    expect(await bouncerDisableHold(q0.client), 'hold off').toBe(true);
    q0.client.send('QUIT');
    q0.client.close();
    await sleep(1500);
    const rb = await createSaslBouncerClient(account, password, { nick: B });
    const pb = rb.client;
    bouncers.push(pb);
    expect(rb.nick, 'PB registered as B on the hub').toBe(B);
    expect(await checkSessionId(hubOper, B), 'PB is in no session').toBe('');

    // PB turns +b: the hub makes a session and announces it.
    pb.send(`MODE ${B} +b`);
    let sessB = '';
    for (let i = 0; i < 10 && !sessB; i++) {
      await sleep(500);
      sessB = await checkSessionId(hubOper, B);
    }
    expect(sessB, "PB's session on the hub").not.toBe('');
    const pbNum = (await check(hubOper, B)).primary?.numeric ?? '';
    expect(pbNum, "PB's numeric").toMatch(NUMERIC);

    // The leaf has a copy of it (BS C), and the copy names PB as its
    // primary (BS A): CHECK finds a record by its primary.
    let rows: string[] = [];
    for (let i = 0; i < 10 && rows.length === 0; i++) {
      rows = await sessionRows(leafOper, sessB);
      if (rows.length === 0) await sleep(500);
    }
    expect(rows, "the leaf has a copy of PB's session").toHaveLength(1);
    const leafB = await check(leafOper, B);
    expect(sessionSlot(leafB), "the leaf's copy has PB in its primary slot").toBe(pbNum);
    expect(recordId(leafB), "that copy is PB's session").toBe(sessB);

    // A login of the account on the leaf attaches to the session as an
    // alias of PB: it takes PB's nick and the session's id.
    const rl = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('ul') });
    const l1 = rl.client;
    bouncers.push(l1);
    await sleep(1500);
    expect(lastNick(l1).toLowerCase(), 'the leaf login carries the primary\'s nick').toBe(B.toLowerCase());
    expect((await bouncerInfo(l1))?.sessionId, 'the leaf login is in PB\'s session').toBe(sessB);

    // One primary, on both servers: PB, with the leaf login its alias.
    const hubSt = await check(hubOper, B);
    const leafSt = await check(leafOper, B);
    expect(hubSt.primary?.numeric, "the hub's B is PB").toBe(pbNum);
    expect(leafSt.primary?.numeric, "the leaf's B is PB").toBe(pbNum);
    expect(sessionSlot(hubSt), "the hub's record has PB in its slot").toBe(pbNum);
    expect(sessionSlot(leafSt), "the leaf's record has PB in its slot").toBe(pbNum);
    const l1Alias = leafSt.aliases.find(a => a.locality === 'local');
    expect(l1Alias?.primaryNumeric, "the leaf files its login as PB's alias").toBe(pbNum);
    expect(hubSt.aliases.map(a => a.numeric), 'the hub knows the leaf login as an alias')
      .toContain(l1Alias?.numeric);
    expect(hubSt.aliases.find(a => a.numeric === l1Alias?.numeric)?.primaryNumeric,
      "the hub files it as PB's alias").toBe(pbNum);

    // The counters follow the roles: PB the hub's live primary, the leaf
    // login the leaf's alias.
    if (hub2WasLinked) await dropHub2(hubOper);
    const live: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubLive = expectedCounters(hubZ0, HUB_NAME, live);
    expect.soft(await settledCounters(hubOper, hubLive), "the hub's counters").toEqual(hubLive);
    const leafLive = expectedCounters(leafZ0, LEAF_NAME, live);
    expect.soft(await settledCounters(leafOper, leafLive), "the leaf's counters").toEqual(leafLive);
    expect.soft(await recountDrift(hubOper), "the hub's recount").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 180_000);
});
