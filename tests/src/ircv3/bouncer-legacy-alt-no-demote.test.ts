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
  isFromService,
  runCheck,
  NICKSERV_NICK,
  SLOT_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  slotClient,
  nickIntros,
  waitParsedServerLines,
  LEAF_NAME,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress, whoisAccount } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * A same-account user on a legacy server is not a member of a fork
 * server's bouncer session, and must never take it over (audit 0.2).
 *
 * Prod shape: F2 (the leaf) holds a user's live session primary; the
 * user's alt sits on L (the stock legacy slot), logged in to the same
 * account through X3 and connected earlier, so its nick TS is older.
 * Every L<->F1 relink re-bursts the alt, and F1 relays its N to F2.
 *
 * Before the fix, F1 stamped that N with the account's session id
 * (bounce_set_n_sessid_hint fell back to "any session of the account"
 * for a client in no session), F2 adopted it, and F2's post-burst
 * reconcile -- which never asked whether the candidate's home server is
 * IRCv3-aware -- found an older "co-primary" in the session and demoted
 * its own live primary into an alias of the legacy alt: the leaf client
 * is renamed to the alt's nick (a NICK echo) and its traffic leaves under
 * the alt's numeric.
 *
 * After the fix only session members carry the session id, and both the
 * reconcile and the demote refuse a candidate homed on a legacy server.
 * Either layer alone keeps the outcome assertions green, so the hint is
 * also checked on the wire: the alt's re-burst N reaches the leaf, and it
 * does not carry the leaf session's id (`,S<sessid>`).
 *
 * Needs the prod graph (hub + leaf + slot). When the slot or the leaf is
 * down the case is reported SKIPPED at run time (ctx.skip(), not
 * describe.skipIf, which is decided at module load).
 */
describe('bouncer: a legacy alt never takes over a leaf session', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];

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
    // The split must never leave the slot (and X3 behind it) off the bed.
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
  });

  it('a same-account user on the legacy slot never takes over a leaf session', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;

    const altNick = uniqueNick('alt');
    const alt = await slotClient(altNick);                       // older nick TS
    clients.push(alt);
    alt.send(`PRIVMSG ${NICKSERV_NICK} :AUTH ${account} ${password}`);
    // X3 answers once Keycloak has (it can take several seconds).
    await alt.waitForParsedLine(m => m.command === 'NOTICE' && isFromService(m, NICKSERV_NICK), 20_000);
    expect(await whoisAccount(alt, altNick)).toBe(account);
    await sleep(1100);

    const { host: leafHost, port: leafPort } = leafAddress();
    const r = await createSaslBouncerClient(account, password, {
      host: leafHost, port: leafPort, nick: uniqueNick('rub'),
    });
    bouncers.push(r.client);
    expect(await bouncerEnableHold(r.client)).toBe(true);
    const leafOper = await createLeafOperClient(leafHost, leafPort);
    clients.push(leafOper);
    const sessid = (await runCheck(leafOper, r.nick)).primary?.sessid ?? '-';
    expect(sessid, 'the leaf session has an id').not.toBe('-');
    const mark = r.client.allParsedLines.length;

    const sinceIso = new Date().toISOString();
    const hubOper = await ircOper();
    clients.push(hubOper);
    await acrossASplit(hubOper, SLOT_NAME, async () => {});      // slot re-bursts alt with +r
    await sleep(5000);

    // The alt's re-burst N (with its account, +...r) as the leaf parsed it from the hub.
    const reburst = (lines: string[]) => nickIntros(lines, altNick).filter(l => / \+[A-Za-z]*r[A-Za-z]* /.test(l));
    const altIntros = reburst(await waitParsedServerLines('nefarious2', sinceIso, ls => reburst(ls).length > 0));
    expect(altIntros.length, "the slot re-burst the alt with its account and the hub relayed it to the leaf")
      .toBeGreaterThan(0);
    expect(altIntros.filter(l => l.includes(`,S${sessid}`)),
      "the alt's N reached the leaf without the leaf session's id").toEqual([]);

    expect(r.client.allParsedLines.slice(mark).filter(m => m.command === 'NICK').map(m => m.raw),
      'the leaf session was not handed to the legacy alt').toEqual([]);
    const st = await runCheck(leafOper, r.nick);
    expect(st.primary?.nick).toBe(r.nick);
    expect(st.primary?.locality).toBe('local');
    expect((await bouncerInfo(r.client))?.live).toBe(1);
  }, 180_000);
});
