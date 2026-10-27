import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { createConnection } from 'node:net';
import {
  RawSocketClient,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  createOperClient,
  HUB_NAME,
  LEAF_NAME,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  linkPresent,
  waitLink,
  whoisServer,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  type CountedMember,
} from '../helpers/index.js';
import { runCheck } from '../helpers/check-parser.js';
import { createLeafOperClient } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const HUB2_NAME = 'hub2.fractalrealities.net';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/** Poll WHOIS from `op` until no server has `nick` (~10 s); true when it is gone. */
async function nickGone(op: RawSocketClient, nick: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if ((await whoisServer(op, nick)) === null) return true;
    await sleep(500);
  }
  return false;
}

/**
 * Cross-server immediate-promote on primary clean QUIT.
 *
 * v2 of the alias-promote race fix (.claude/plans/alias-promote-race-fix.md).
 *
 * Setup:
 *   - Primary connects to testnet (port 6667).
 *   - Alias connects to leaf (port 6668) with the same account.
 *     `bounce_setup_local_alias` on leaf detaches the would-be
 *     primary and attaches as an alias of testnet's primary.
 *
 * Action:
 *   - Primary on testnet cleanly QUITs.
 *
 * Expected (post-d8236f7):
 *   - m_quit on testnet: bounce_promote_alias(session, 1) returns -1
 *     (no local alias on testnet); falls through to bounce_hold_client.
 *   - bounce_schedule_cross_server_promote arms a 0-tick timer.
 *   - At next event-loop tick, the timer fires:
 *     bounce_promote_alias(session, 0) picks the leaf alias, broadcasts
 *     BX P + BS T, channel-strips the testnet ghost, exits it cleanly.
 *   - /CHECK -b on testnet (a few hundred ms later) shows session
 *     ACTIVE, primary on the leaf-side numeric, no aliases.
 *
 * Requires the "linked" docker-compose profile.  Skips cleanly when
 * the leaf isn't reachable.
 *
 * The promoted alias takes the primary's place in the client counters
 * (LUSERS, MAP) on both servers: on its own server a live primary,
 * announced; on the other a user its server introduced. A KILL from the
 * server that holds the session now releases every count once. Both ways
 * round: the alias on the leaf promoted by the hub's BX P (the leaf
 * receives its own alias promoted), and two devices on the hub, where
 * the hub promotes locally and the leaf receives the promote of an alias
 * the hub introduced to it by BX C -- the commonest promote in the prod
 * shape (F1 receiving it from F2 and the other way round). BOUNCER
 * STATUS's recount shows no drift on either server, which needs no
 * prediction of the roles.
 */
describe('Bouncer cross-server immediate-promote on primary clean QUIT', () => {
  const clients: RawSocketClient[] = [];
  const poolAccounts: string[] = [];
  let hub2WasLinked = false;

  let leafHost: string;
  let leafPort: number;
  let leafReachable = false;

  beforeAll(async () => {
    leafHost = process.env.IRC_HOST2
      ?? (process.env.IRC_HOST === 'localhost' ? 'localhost' : 'nefarious2');
    leafPort = parseInt(
      process.env.IRC_PORT2 ?? (leafHost === 'localhost' ? '6668' : '6667'),
      10,
    );
    leafReachable = await new Promise<boolean>(resolve => {
      const sock = createConnection({ host: leafHost, port: leafPort });
      const cleanup = (ok: boolean) => {
        sock.removeAllListeners();
        sock.destroy();
        resolve(ok);
      };
      sock.once('connect', () => cleanup(true));
      sock.once('error', () => cleanup(false));
      setTimeout(() => cleanup(false), 2000);
    });
  });

  afterEach(async () => {
    for (const client of clients) {
      try { await bouncerDisableHold(client); } catch { /* ignore */ }
      try { client.close(); } catch { /* ignore */ }
    }
    clients.length = 0;
    for (const account of poolAccounts) {
      releaseTestAccount(account);
    }
    poolAccounts.length = 0;
    if (hub2WasLinked) await restoreLinks([LEAF_NAME, SLOT_NAME, HUB2_NAME]);
    hub2WasLinked = false;
  }, 120_000);

  // Re-skipped pending verification: nefarious e9b3b34 added the missing
  // BS A broadcast from m_bouncer.c's create paths (root cause of why
  // cross-server alias attach was silently falling through to regular-
  // user welcome).  Couldn't get a clean end-to-end pass yet because the
  // testnet pool↔Keycloak state is intermittently SASL-failing — when
  // pool init falls back to fresh account creation, the new account is
  // missing from Keycloak.
  //
  // Once the pool drift is stable, un-skip and verify the full chain:
  //   1. Primary on testnet enables hold → BS A now broadcast (e9b3b34)
  //   2. Leaf's BS A handler sets session->hs_client = primary
  //   3. Leaf's local SASL'd client → bounce_auto_resume returns
  //      BOUNCE_RESUME_ALIAS_REMOTE → bounce_setup_local_alias →
  //      BX C broadcast back to testnet
  //   4. testnet's hs_aliases[] populated; /CHECK -b shows 1 alias
  //   5. Primary clean QUIT → bounce_promote_alias(local_only=1)
  //      returns -1 → bounce_hold_client + bounce_schedule_cross_server_promote
  //   6. 0-tick timer fires → bounce_promote_alias(0) → BX P → leaf
  //      alias becomes primary
  // VERIFIED PASSING 2026-07-28 (this test and bouncer-alias-multi-server,
  // both 1/1 against nefarious 91fff9c).  The obsolete "cross-server alias
  // attach isn't landing" narrative that used to sit here was written BEFORE
  // e9b3b34 and is deleted: that root cause (BOUNCER SET HOLD emitted BS C
  // but not BS A, so the replica's hs_client stayed NULL and registration
  // fell through to the ordinary-user welcome) was fixed by e9b3b34 +
  // abac5f4 + e96fde1.  It cost real debugging time because it read as
  // current; if this test starts failing again, describe the NEW symptom
  // rather than restoring the old text.
  //
  // Note this is a live it() with an early return when the leaf is
  // unreachable — it no-ops rather than reporting as skipped, so a green
  // run does not by itself prove the leaf was exercised.
  it('remote alias promoted via 0-tick deferred timer after primary QUIT', async () => {
    if (!leafReachable) {
      console.warn(`Skipping: leaf at ${leafHost}:${leafPort} not reachable. ` +
        'Run docker compose --profile linked up -d, or set IRC_HOST2/IRC_PORT2.');
      return;
    }

    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const nick = uniqueNick('xsp');

    // Primary on testnet.
    const primary = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(primary.client);
    expect(await bouncerEnableHold(primary.client)).toBe(true);

    // Alias on leaf, same account.
    const aliasResult = await createSaslBouncerClient(
      account.account, account.password,
      { nick, host: leafHost, port: leafPort },
    );
    clients.push(aliasResult.client);

    // Settle BX C cross-link.
    await new Promise(r => setTimeout(r, 1500));

    const oper = await createOperClient();
    clients.push(oper);

    const before = await runCheck(oper, nick, 10_000);
    expect(before.primary).toBeDefined();
    expect(before.primary?.locality).toBe('local'); // testnet primary
    expect(before.aliases.length).toBe(1);
    // Alias is on leaf — locality should be 'remote' from testnet's POV.
    expect(before.aliases[0].locality).toBe('remote');
    const sessidBefore = before.primary!.sessid;
    const primaryNumericBefore = before.primary!.numeric;
    const aliasNumericBefore = before.aliases[0].numeric;

    // Primary on testnet cleanly QUITs.
    primary.client.send('QUIT :primary leaving');
    primary.client.close();
    const idx = clients.indexOf(primary.client);
    if (idx >= 0) clients.splice(idx, 1);

    // Settle: 0-tick timer fires on testnet, BX P broadcasts, leaf
    // converts alias → primary.  Allow generous time for cross-link
    // propagation.
    await new Promise(r => setTimeout(r, 2000));

    // Alias on leaf should still be responsive (it just became primary).
    aliasResult.client.send('PING :promoted-now');
    await aliasResult.client.waitForLine(/\bPONG\b.*promoted-now/, 5000);

    const after = await runCheck(oper, nick, 10_000);

    expect(after.primary).toBeDefined();
    // Sessid stable across the cross-server promote.
    expect(after.primary!.sessid).toBe(sessidBefore);
    // The primary is now on leaf — locality reads 'remote' from testnet.
    expect(after.primary!.locality).toBe('remote');
    // The new primary's numeric is the OLD ALIAS's (leaf) numeric.
    expect(after.primary!.numeric).toBe(aliasNumericBefore);
    // Old primary numeric (testnet's) is gone.
    expect(after.primary!.numeric).not.toBe(primaryNumericBefore);
    // No aliases remain.
    expect(after.aliases.length).toBe(0);
    // Session state is ACTIVE — promote ran via the 0-tick timer.
    expect(after.rawLines.some(l => /Session state:: ACTIVE/.test(l))).toBe(true);
    // From testnet's POV, the primary is now on leaf — output format
    // for ACTIVE with remote primary and no aliases is "Connections::
    // primary on <server>".  See m_check.c around line 738.
    expect(after.rawLines.some(l => /Connections:: primary on \S+/.test(l))).toBe(true);
  });

  it("the alias a cross-server promote makes primary takes the primary's place in the counters", async (ctx) => {
    if (!leafReachable) {
      console.warn(`SKIPPED: leaf at ${leafHost}:${leafPort} not reachable`);
      ctx.skip();
    }

    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const nick = uniqueNick('xsc');

    // The prod graph has two fork servers: the bed's hub2 is taken off.
    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    // Both servers' counters before the account connects: the two opers
    // stay connected to the end, and nothing else comes or goes.
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // P on the hub (hold on); A attaches on the leaf as its alias.
    const primary = await createSaslBouncerClient(account.account, account.password, { nick });
    clients.push(primary.client);
    expect(await bouncerEnableHold(primary.client)).toBe(true);
    const alias = await createSaslBouncerClient(account.account, account.password,
      { nick, host: leafHost, port: leafPort });
    clients.push(alias.client);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(primary.client))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A attached to P's session (live=2)").toBe(2);
    const before: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }];
    const hubBefore = expectedCounters(hubZ0, HUB_NAME, before);
    expect.soft(await settledCounters(hubOper, hubBefore), "the hub's counters before the promote").toEqual(hubBefore);
    const leafBefore = expectedCounters(leafZ0, LEAF_NAME, before);
    expect.soft(await settledCounters(leafOper, leafBefore), "the leaf's counters before the promote").toEqual(leafBefore);

    // P QUITs: the hub promotes A (BX P), and A is the session's primary.
    primary.client.send('QUIT :primary leaving');
    primary.client.close();
    clients.splice(clients.indexOf(primary.client), 1);
    let where: string | null = null;
    for (let i = 0; i < 20 && where !== LEAF_NAME; i++) {
      await sleep(500);
      where = await whoisServer(hubOper, nick);
    }
    expect(where, 'the hub places the promoted A on the leaf').toBe(LEAF_NAME);
    const after: CountedMember[] = [{ role: 'live', home: LEAF_NAME }];
    if (hub2WasLinked) await dropHub2(hubOper);
    const hubAfter = expectedCounters(hubZ0, HUB_NAME, after);
    expect.soft(await settledCounters(hubOper, hubAfter), "the hub's counters after the promote").toEqual(hubAfter);
    const leafAfter = expectedCounters(leafZ0, LEAF_NAME, after);
    expect.soft(await settledCounters(leafOper, leafAfter), "the leaf's counters after the promote").toEqual(leafAfter);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);

    // A KILL from the keeper's side (the leaf, A's server) ends the
    // session; both servers are back where they were.
    leafOper.send(`KILL ${nick} :counters after the promote`);
    expect(await nickGone(leafOper, nick), 'the leaf has no A').toBe(true);
    expect(await nickGone(hubOper, nick), 'the hub has no A').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the KILL").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the KILL").toEqual(NO_DRIFT);
  }, 180_000);

  it("the alias another server promotes takes its primary's place in the counters of the server that receives the BX P", async (ctx) => {
    if (!leafReachable) {
      console.warn(`SKIPPED: leaf at ${leafHost}:${leafPort} not reachable`);
      ctx.skip();
    }

    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const nick = uniqueNick('xsr');

    // The prod graph has two fork servers: the bed's hub2 is taken off.
    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    // Both servers' counters before the account connects: the two opers
    // stay connected to the end, and nothing else comes or goes.
    const hubZ0 = await stableCounters(hubOper);
    const leafZ0 = await stableCounters(leafOper);

    // P and A, two devices of one session, both on the hub; the leaf
    // knows P by its N and A by BX C.
    const primary = await createSaslBouncerClient(account.account, account.password, { nick });
    clients.push(primary.client);
    expect(await bouncerEnableHold(primary.client)).toBe(true);
    const alias = await createSaslBouncerClient(account.account, account.password,
      { nick: uniqueNick('xsa') });
    clients.push(alias.client);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(primary.client))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A attached to P's session on the hub (live=2)").toBe(2);
    const before: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }];
    const hubBefore = expectedCounters(hubZ0, HUB_NAME, before);
    expect.soft(await settledCounters(hubOper, hubBefore), "the hub's counters before the promote").toEqual(hubBefore);
    const leafBefore = expectedCounters(leafZ0, LEAF_NAME, before);
    expect.soft(await settledCounters(leafOper, leafBefore), "the leaf's counters before the promote").toEqual(leafBefore);

    // P QUITs: the hub promotes A, its alias there, and tells the leaf by
    // BX P. On the leaf the alias the hub introduced by BX C is the
    // primary now: a user the hub introduced, announced.
    primary.client.send('QUIT :primary leaving');
    primary.client.close();
    clients.splice(clients.indexOf(primary.client), 1);
    let left = 2;
    for (let i = 0; i < 20 && left !== 1; i++) {
      await sleep(500);
      left = (await bouncerInfo(alias.client))?.live ?? 0;
    }
    expect(left, 'A is the session\'s one connection').toBe(1);
    expect((await bouncerInfo(alias.client))?.state, "A's session is live").toBe('active');
    expect(await whoisServer(leafOper, nick), 'the leaf places A on the hub').toBe(HUB_NAME);
    const after: CountedMember[] = [{ role: 'live', home: HUB_NAME }];
    if (hub2WasLinked) await dropHub2(hubOper);
    const hubAfter = expectedCounters(hubZ0, HUB_NAME, after);
    expect.soft(await settledCounters(hubOper, hubAfter), "the hub's counters after the promote").toEqual(hubAfter);
    const leafAfter = expectedCounters(leafZ0, LEAF_NAME, after);
    expect.soft(await settledCounters(leafOper, leafAfter), "the leaf's counters after the promote").toEqual(leafAfter);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);

    // A KILL from the keeper's side (the hub, A's server) ends the
    // session; both servers are back where they were.
    hubOper.send(`KILL ${nick} :counters after the promote`);
    expect(await nickGone(hubOper, nick), 'the hub has no A').toBe(true);
    expect(await nickGone(leafOper, nick), 'the leaf has no A').toBe(true);
    if (hub2WasLinked) await dropHub2(hubOper);
    expect.soft(await settledCounters(hubOper, hubZ0), "the hub's counters after the KILL").toEqual(hubZ0);
    expect.soft(await settledCounters(leafOper, leafZ0), "the leaf's counters after the KILL").toEqual(leafZ0);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the KILL").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the KILL").toEqual(NO_DRIFT);
  }, 180_000);
});
