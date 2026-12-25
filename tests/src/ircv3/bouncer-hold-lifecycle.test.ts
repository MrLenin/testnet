import { describe, it, expect, afterEach } from 'vitest';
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
  isSecondaryServerAvailable,
} from '../helpers/index.js';
import { runCheck } from '../helpers/check-parser.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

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
 * Bouncer hold ON/OFF lifecycle validation via /CHECK -b.
 *
 * The existing bouncer.test.ts covers the BOUNCER SET HOLD on/off
 * commands' immediate responses (NOTE BOUNCER SETTINGS_UPDATED etc.).
 * These scenarios cross-check the resulting bouncer state from /CHECK -b.
 */
describe('Bouncer hold lifecycle', () => {
  const clients: RawSocketClient[] = [];
  const poolAccounts: string[] = [];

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
  });

  it('BOUNCER SET HOLD off removes session — /CHECK -b returns no-match', async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const nick = uniqueNick('lif');

    const { client } = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(client);

    expect(await bouncerEnableHold(client)).toBe(true);

    const oper = await createOperClient();
    clients.push(oper);

    // Before HOLD off: session exists, BouncerPrimary present.
    const before = await runCheck(oper, nick, 10_000);
    expect(before.primary).toBeDefined();
    expect(before.primary?.sessid).toMatch(/^[A-Za-z0-9+\/]{22}$/);  // UUIDv7, 22 chars of standard base64 (its first chars are the mint time)

    // Disable hold → session destroyed.
    expect(await bouncerDisableHold(client)).toBe(true);
    // Settle for destroy + hRem from any bouncer-specific state.
    await new Promise(r => setTimeout(r, 500));

    // After HOLD off: client is now a regular non-bouncer user.  The
    // user struct still exists (they're connected), but they no longer
    // have a bouncer session.  /CHECK -b should not report a
    // BouncerPrimary line (the Bouncer Session block is skipped when
    // bounce_get_session returns NULL).
    const after = await runCheck(oper, nick, 10_000);
    expect(after.primary).toBeUndefined();
  });

  it('repeated HOLD on → off → on cycles: each hold-on starts a session under a new id, and no record keeps the old one', async () => {
    // Re-derived in W3 Task 12c-1 (ruling W3-T12b-f2e).  This case used to
    // assert that the toggles kept ONE session id: bounce_create adopts the
    // client's own cli_session_id, and the client kept the id of the session
    // it left.  Since W3 Task 7 carry 6 (fc9a8279, confirmed by the T7
    // review) a hold-off re-mints the primary's id when its session ends
    // (bounce_give_own_sessid): a connection that carries on outside a
    // session must not keep an ended session's id, which a peer reads as
    // membership (it files devices by id, stamps the id on the next N, and
    // admits the client by it in the reconcile).  So the next hold-on starts
    // a session under the client's NEW id.  What still holds, and is
    // asserted: each hold-on puts the client in a session (it is that
    // session's primary), and the ended session leaves no record of its id
    // on either server.
    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const nick = uniqueNick('cyc');

    const { client } = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(client);

    const oper = await createOperClient();
    clients.push(oper);
    let leafOper: RawSocketClient | null = null;
    if (await isSecondaryServerAvailable()) {
      const { host, port } = leafAddress();
      leafOper = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
      clients.push(leafOper);
    }

    const sessids: string[] = [];

    for (let i = 0; i < 3; i++) {
      expect(await bouncerEnableHold(client)).toBe(true);
      await new Promise(r => setTimeout(r, 300));

      const state = await runCheck(oper, nick, 10_000);
      expect(state.primary?.sessid).toMatch(/^[A-Za-z0-9+\/]{22}$/);  // UUIDv7, 22 chars of standard base64 (its first chars are the mint time)
      sessids.push(state.primary!.sessid);
      // The client is a member of the session the hold-on started: the
      // record CHECK finds for it carries its id, and BOUNCER INFO names it.
      const record = state.rawLines.find(l => /^BouncerSession::/.test(l)) ?? '';
      expect(record.trim().split(/\s+/)[1], `cycle ${i}: the record's id is the client's`).toBe(state.primary!.sessid);
      expect((await bouncerInfo(client))?.sessionId, `cycle ${i}: the client is in that session`)
        .toBe(state.primary!.sessid);

      expect(await bouncerDisableHold(client)).toBe(true);
      await new Promise(r => setTimeout(r, 300));

      // No record keeps the ended id, on either server.
      let hubRows: string[] = [];
      for (let k = 0; k < 10; k++) {
        hubRows = await sessionRows(oper, state.primary!.sessid);
        if (hubRows.length === 0) break;
        await new Promise(r => setTimeout(r, 300));
      }
      expect(hubRows, `cycle ${i}: the hub keeps no record of the ended id`).toEqual([]);
      if (leafOper) {
        let leafRows: string[] = [];
        for (let k = 0; k < 10; k++) {
          leafRows = await sessionRows(leafOper, state.primary!.sessid);
          if (leafRows.length === 0) break;
          await new Promise(r => setTimeout(r, 300));
        }
        expect(leafRows, `cycle ${i}: the leaf keeps no record of the ended id`).toEqual([]);
      }
    }

    // Each hold-on started a session under a new id (the hold-off re-mints).
    expect(new Set(sessids).size).toBe(3);
  });
});
