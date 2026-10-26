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
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  closedOrKilled,
  linkPresent,
  waitLink,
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
 * The bed's multi profile also links hub2 to the hub; the prod graph has
 * two fork servers, so the case takes hub2 off while it runs.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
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

  it("the leaf's live session does not end the hub's held session with a live alias", async (ctx) => {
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
});
