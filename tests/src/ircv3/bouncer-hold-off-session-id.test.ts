import { describe, it, expect, afterEach } from 'vitest';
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
  type CheckBouncerState,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * Turning hold off ends the session; the connection that carries on is in
 * no session, and its session id is its own from then on.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user's session has its primary
 * on the hub and an alias on the leaf. During a split the leaf promotes
 * the alias; the user turns hold off there (MODE -b), which ends the
 * leaf's record of the session. The hub's record lives on with its own
 * primary. At the relink the leaf introduces the connection by N with
 * the session id it carries.
 *
 * Before the fix it kept the ended session's id, so the leaf stamped that
 * id on the N of a client that is in no session, and the hub took it for
 * a member: its post-burst pass merged its own live primary into it (the
 * primary renamed to the other connection's nick and made its alias).
 *
 * The bed's multi profile also links hub2 (an older third fork server)
 * to the hub; the prod graph has two fork servers, so the case takes
 * hub2 off while it runs.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';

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

function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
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

describe('bouncer: a connection that turns hold off carries its own session id', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;

  afterEach(async () => {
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
            { host: where.host, port: where.port, nick: uniqueNick('hoc') });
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
  }, 150_000);

  it('a promoted alias that turns hold off is not taken for a member of the session at the relink', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    const { account, password } = acc;
    const X = uniqueNick('ho');
    const Y = uniqueNick('hy');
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
      { host: leafHost, port: leafPort, nick: uniqueNick('hz') });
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
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // The leaf promoted A (the session's primary left with the hub).
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      // A turns hold off: the leaf ends its record of the session; A
      // carries on in no session.
      a.send(`MODE ${X} -b`);
      let info = await bouncerInfo(a);
      for (let i = 0; i < 10 && info?.state !== 'none'; i++) {
        await sleep(500);
        info = await bouncerInfo(a);
      }
      // The leaf reconnects by itself every 30 s: the case needs the split
      // to outlast it.
      expect(await linkPresent(hubOper, LEAF_NAME, 5000),
        'the leaf is still split (it did not autoconnect back yet)').toBe(false);
      expect(info?.state, 'A is in no session').toBe('none');
      expect(await sessionState(leafOper, X), 'the leaf has no record of the session').toBe('');
      // P1 takes another nick on the hub (its nick is now the newer one).
      await sleep(1100);
      p1.send(`NICK ${Y}`);
      await p1.waitForLine(new RegExp(` NICK :?${reEscape(Y)}`, 'i'), 8000);
      p1Num = (await check(hubOper, Y)).primary?.numeric ?? '';
      expect(p1Num, "P1 is the hub's primary, as Y").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
      m1 = p1.allParsedLines.length;
      mA = a.allParsedLines.length;
    });
    await sleep(5000);

    // Both connections carry on; P1 is still the hub session's primary,
    // under its own nick; A is in no session.
    expect(closedOrKilled(p1, m1), 'P1 is not closed').toEqual([]);
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await answers(p1, 'hold-off-p1'), 'P1 answers').toBe(true);
    expect(await answers(a, 'hold-off-a'), 'A answers').toBe(true);
    expect(lastNick(p1), 'P1 keeps its nick').toBe(Y);
    expect(lastNick(a), 'A keeps its nick').toBe(X);
    expect(await whoisServer(hubOper, Y), 'Y is on the hub').toBe(HUB_NAME);
    expect(await whoisServer(hubOper, X), 'X is on the leaf').toBe(LEAF_NAME);
    const hubY = await check(hubOper, Y);
    expect(hubY.primary?.numeric, "the hub's Y is P1").toBe(p1Num);
    expect(sessionSlot(hubY), "the hub's record has P1 in its primary slot").toBe(p1Num);
    const infoP1 = await bouncerInfo(p1);
    expect(infoP1?.state, "P1's session is live").toBe('active');
    expect(infoP1?.sessionId, 'under its id').toBe(sess);
    expect(infoP1?.live, 'A is not in it').toBe(1);
    expect(await sessionState(hubOper, X), 'the hub files A in no session').toBe('');
    // (BOUNCER INFO answers for the account, whose session the leaf now
    // mirrors from the hub: CHECK is the per-connection reading.)
    expect(await sessionState(leafOper, X), 'the leaf files A in no session').toBe('');
  }, 300_000);
});
