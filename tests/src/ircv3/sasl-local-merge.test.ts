/**
 * SASL_LOCAL_MERGE: with the local Keycloak tier healthy, CAP LS sasl= (and
 * CAP NEW, 908) list SASL_LOCAL_MECHANISMS alone; with the setting on, the
 * tier's list is followed by each mechanism services offer that it does not
 * name, in services' order, no name twice.
 *
 * Runs on the LEAF (nefarious2, data/ircd2.conf): SASL_LOCAL TRUE,
 * SASL_LOCAL_MECHANISMS "PLAIN,OAUTHBEARER,SCRAM-SHA-256", SASL_SERVER
 * "x3.services", no IAuth.  X3 (keycloak_enable 1, so sasl_announce on)
 * announces "SASL * * M :PLAIN,EXTERNAL" to every server
 * (x3-sasl-announce.test.ts), so the merged value adds EXTERNAL:
 *   off: sasl=PLAIN,OAUTHBEARER,SCRAM-SHA-256
 *   on:  sasl=PLAIN,OAUTHBEARER,SCRAM-SHA-256,EXTERNAL
 *
 * The HUB (data/ircd.conf) runs an IAuth (iauthd-ts).  An oper sets, for
 * the length of that block, SASL_LOCAL_MECHANISMS "OAUTHBEARER" and
 * SASL_LOCAL_MERGE TRUE, and the block then takes one of two shapes, told
 * apart by what CAP LS says to a client still registering:
 *
 *  - IAuth handles SASL (policy S, W :PLAIN while its provider is healthy):
 *    a client still registering is offered sasl=OAUTHBEARER,PLAIN (IAuth's
 *    PLAIN after the tier's), a registered one sasl=OAUTHBEARER (IAuth
 *    serves no registered client), and a cap-notify CAP 302 client is sent
 *    CAP NEW :sasl=OAUTHBEARER once at the end of its registration --
 *    fresh, reviving a held bouncer session, or attaching as another
 *    device.  X3's EXTERNAL never shows: while IAuth handles SASL, the
 *    merge takes IAuth's list.
 *  - IAuth does not handle SASL: the merge takes X3's list for everyone,
 *    sasl=OAUTHBEARER,PLAIN,EXTERNAL registered or not, and NO CAP NEW
 *    comes at the end of a registration (the two values are the same).
 *
 * THE BED AS IT STANDS IS THE SECOND SHAPE: iauthd-ts is started with
 * "-c ircd.conf", which in the container is a stub of include lines, and
 * iauthd-ts follows no include -- so it never sees data/ircd.conf's
 * "#IAUTH POLICY SRTAWUwFr" / "#IAUTH AUTH ..." directives and runs its
 * default policy (no S).  The first shape runs once those directives are
 * in the file iauthd-ts reads.
 * The bouncer logins use OAUTHBEARER (the tier takes it in both shapes).
 *
 * Settings are changed at runtime by an oper (/SET) and put back to exactly
 * what GET reported before (afterAll, which runs when a case throws).  A
 * /SET tells cap-notify clients the difference at once
 * (sasl_setting_changed()).
 *
 * Run it alone:
 *   IRC_HOST=localhost npm test -- src/ircv3/sasl-local-merge.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  isSecondaryServerAvailable, uniqueNick, getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import { createIrcOper } from '../helpers/s2s-wire.js';
import {
  bouncerEnableHold, bouncerDisableHold, disconnectAbruptly, resetPoolAccount,
} from '../helpers/bouncer.js';
import { authenticateSaslOAuthBearer } from '../helpers/sasl.js';

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';

/** A bearer token for a pool account, minted to the public irc-client in
 * the bed's realm (helpers' getKeycloakUserToken() defaults to another). */
async function userToken(account: string, password: string): Promise<string> {
  const res = await fetch(`${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'irc-client', username: account, password }),
  });
  if (!res.ok) throw new Error(`token for ${account}: HTTP ${res.status}`);
  return (await res.json()).access_token;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const LOCAL = 'PLAIN,OAUTHBEARER,SCRAM-SHA-256';   // data/ircd2.conf
const SERVICES = 'PLAIN,EXTERNAL';                  // what X3 announces
const MERGED = 'PLAIN,OAUTHBEARER,SCRAM-SHA-256,EXTERNAL';
const SASL_NOTIFY = /CAP \S+ (NEW|DEL) :?sasl/;

const leafUp = await isSecondaryServerAvailable();

describe.skipIf(!leafUp)('SASL_LOCAL_MERGE (leaf)', () => {
  let op: RawSocketClient;
  let original = '';
  const clients: RawSocketClient[] = [];
  const track = (c: RawSocketClient): RawSocketClient => { clients.push(c); return c; };

  /** The value GET reports for SASL_LOCAL_MERGE on the leaf (TRUE/FALSE). */
  async function getMerge(): Promise<string> {
    op.clearRawBuffer();
    op.send('GET SASL_LOCAL_MERGE');
    const r = await op.waitForParsedLine(
      (m) => m.command === '284' && /SASL_LOCAL_MERGE/.test(m.params[m.params.length - 1]), 5000);
    return /SASL_LOCAL_MERGE: (\S+)/.exec(r.params[r.params.length - 1])?.[1] ?? '';
  }

  /** SET SASL_LOCAL_MERGE on the leaf; returns what GET then reports. */
  async function setMerge(value: 'TRUE' | 'FALSE'): Promise<string> {
    op.send(`SET SASL_LOCAL_MERGE ${value}`);
    await sleep(300);
    return getMerge();
  }

  /** What CAP LS 302 says of sasl to a new connection on the leaf. */
  async function lsSasl(): Promise<string> {
    const c = track(await createClientOnServer(SECONDARY_SERVER));
    const caps = await c.capLs(302);
    return caps.get('sasl') ?? '';
  }

  /** A registered cap-notify (CAP LS 302) client on the leaf. */
  async function capNotifyClient(): Promise<RawSocketClient> {
    const c = track(await createClientOnServer(SECONDARY_SERVER));
    await c.capLs(302);                       // 302: cap-notify is implicit
    c.capEnd();
    c.register(uniqueNick('merge'));
    await c.waitForNumeric('001', 15000);
    await sleep(300);                         // the welcome burst
    c.clearRawBuffer();
    return c;
  }

  beforeAll(async () => {
    op = await createIrcOper(SECONDARY_SERVER);
    original = await getMerge();
    expect(original, 'GET SASL_LOCAL_MERGE answered').toMatch(/^(TRUE|FALSE|ON|OFF)$/i);
    if (!/^(FALSE|OFF)$/i.test(original))
      expect(await setMerge('FALSE')).toMatch(/^(FALSE|OFF)$/i);
  }, 30_000);

  afterEach(() => {
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
  });

  afterAll(async () => {
    try {
      if (original) await setMerge(/^(TRUE|ON)$/i.test(original) ? 'TRUE' : 'FALSE');
    } finally {
      try { op.send('QUIT'); op.close(); } catch { /* */ }
    }
  }, 30_000);

  it('off: CAP LS sasl= is the local list alone', async () => {
    expect(await lsSasl()).toBe(LOCAL);
  });

  it('on: a cap-notify client gets CAP NEW with the local list first, then services\' others, no name twice; off again: CAP NEW with the local list', async () => {
    const c = await capNotifyClient();

    expect(await setMerge('TRUE')).toMatch(/^(TRUE|ON)$/i);
    const on = await c.waitForLine(SASL_NOTIFY, 10000);
    const value = /NEW :?sasl=(\S+)/.exec(on)?.[1] ?? '';
    expect(on, 'a CAP NEW, not a CAP DEL').toMatch(/ NEW /);
    // Without X3's announcement stored on the leaf there is nothing to merge
    // and no CAP NEW comes at all (the wait above times out).
    expect(value).toBe(MERGED);
    expect(value.startsWith(`${LOCAL},`), 'the local list first').toBe(true);
    const names = value.split(',');
    expect(new Set(names.map((n) => n.toUpperCase())).size, 'no name twice').toBe(names.length);
    for (const m of SERVICES.split(',')) expect(names).toContain(m);

    // A new connection's CAP LS 302 says the same.
    expect(await lsSasl()).toBe(MERGED);

    // Setting it to what it is already tells nothing.
    c.clearRawBuffer();
    expect(await setMerge('TRUE')).toMatch(/^(TRUE|ON)$/i);
    await sleep(1500);
    expect(c.getUnconsumedLines().filter((l) => SASL_NOTIFY.test(l)), 'no change, nothing told').toEqual([]);

    // Off again: CAP NEW with the shorter value.
    expect(await setMerge('FALSE')).toMatch(/^(FALSE|OFF)$/i);
    const off = await c.waitForLine(SASL_NOTIFY, 10000);
    expect(off).toMatch(new RegExp(` NEW :?sasl=${LOCAL}$`));
    await sleep(1500);
    expect(c.getUnconsumedLines().filter((l) => SASL_NOTIFY.test(l)), 'told once').toEqual([]);
    expect(await lsSasl()).toBe(LOCAL);
  }, 60_000);
});

/* ======================================================================
 * The hub: the registered value is told at the end of registration
 * ====================================================================== */

const HUB_TIER = 'OAUTHBEARER';             // set for this block
/** IAuth handles SASL: the tier's, then IAuth's PLAIN -- to a client still
 * registering only. */
const IAUTH_UNREGISTERED = 'OAUTHBEARER,PLAIN';
const IAUTH_REGISTERED = 'OAUTHBEARER';
/** IAuth does not: the tier's, then X3's others, to everyone. */
const RELAY_BOTH = 'OAUTHBEARER,PLAIN,EXTERNAL';
const SASL_NEW = /CAP \S+ NEW :?sasl(=\S*)?$/;

describe('SASL_LOCAL_MERGE: the end of registration (hub, IAuth handles SASL)', () => {
  let op: RawSocketClient;
  let watcher: RawSocketClient;
  let origMechs = '';                       // GET before any change
  let origMerge = '';
  let changedMechs = false;
  let changedMerge = false;
  /** What this hub says of sasl in the block (set in beforeAll from the
   * CAP LS of a client still registering: which of the two shapes). */
  let unregistered = '';
  let registered = '';
  /** The two differ: a registration ends with a CAP NEW. */
  let endTells = false;
  const clients: RawSocketClient[] = [];
  const track = (c: RawSocketClient): RawSocketClient => { clients.push(c); return c; };

  /** The value GET reports for a feature on the hub. */
  async function get(name: string): Promise<string> {
    op.clearRawBuffer();
    op.send(`GET ${name}`);
    const r = await op.waitForParsedLine(
      (m) => m.command === '284' && m.params[m.params.length - 1].includes(name), 5000);
    const text = r.params[r.params.length - 1];
    const v = new RegExp(`${name}: (\\S+)`).exec(text)?.[1];
    if (!v) throw new Error(`GET ${name}: no value in "${text}"`);
    return v;
  }

  /** SET a feature on the hub; returns what GET then reports. */
  async function set(name: string, value: string): Promise<string> {
    op.send(`SET ${name} ${value}`);
    await sleep(300);
    return get(name);
  }

  /** CAP LS 302 on a new hub connection, still registering: its sasl value. */
  async function lsUnregistered(): Promise<string> {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    return (await c.capLs(302)).get('sasl') ?? '';
  }

  /** After a client's 001: the sasl CAP NEW lines it gets within the
   * registration burst and a settle after it (the line comes after the
   * MOTD end). */
  async function saslNewsAfterWelcome(c: RawSocketClient): Promise<string[]> {
    await c.waitForLine(/ (376|422) /, 15000);
    await sleep(2000);
    return c.getUnconsumedLines().filter((l) => SASL_NEW.test(l));
  }

  /** A hub connection that does CAP LS 302 (asserting the value a client
   * still registering is given), logs in to @a account with OAUTHBEARER
   * and registers as @a nick: its 001 target. */
  async function registerWithToken(c: RawSocketClient, token: string, nick: string): Promise<string> {
    const caps = await c.capLs(302);
    expect(caps.get('sasl'), 'CAP LS while registering').toBe(unregistered);
    await c.capReq(['sasl']);
    const r = await authenticateSaslOAuthBearer(c, token);
    expect(r.success, `OAUTHBEARER: ${r.error}`).toBe(true);
    c.capEnd();
    c.register(nick);
    const welcome = await c.waitForNumeric('001', 15000);
    return welcome.params[0] ?? '';
  }

  beforeAll(async () => {
    op = await createIrcOper(PRIMARY_SERVER);
    origMechs = await get('SASL_LOCAL_MECHANISMS');
    origMerge = await get('SASL_LOCAL_MERGE');

    // A registered cap-notify client from before the change.
    watcher = await createClientOnServer(PRIMARY_SERVER);
    await watcher.capLs(302);
    watcher.capEnd();
    watcher.register(uniqueNick('mwatch'));
    await watcher.waitForNumeric('001', 15000);
    await sleep(500);
    watcher.clearRawBuffer();

    changedMechs = true;
    expect(await set('SASL_LOCAL_MECHANISMS', HUB_TIER)).toBe(HUB_TIER);
    changedMerge = true;
    expect(await set('SASL_LOCAL_MERGE', 'TRUE')).toMatch(/^(TRUE|ON)$/i);
    await sleep(1000);

    unregistered = await lsUnregistered();
    expect([IAUTH_UNREGISTERED, RELAY_BOTH],
      'CAP LS to a client still registering: the tier\'s list, then IAuth\'s PLAIN or X3\'s PLAIN,EXTERNAL').toContain(unregistered);
    registered = unregistered === IAUTH_UNREGISTERED ? IAUTH_REGISTERED : RELAY_BOTH;
    endTells = registered !== unregistered;
    console.info(`sasl-local-merge (hub): IAuth ${endTells ? 'handles' : 'does not handle'} SASL here: `
      + `registering sasl=${unregistered}, registered sasl=${registered}`);
  }, 60_000);

  afterEach(() => {
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
  });

  afterAll(async () => {
    try {
      if (changedMerge) await set('SASL_LOCAL_MERGE', /^(TRUE|ON)$/i.test(origMerge) ? 'TRUE' : 'FALSE');
    } finally {
      try {
        if (changedMechs) await set('SASL_LOCAL_MECHANISMS', origMechs);
      } finally {
        try { watcher?.send('QUIT'); watcher?.close(); } catch { /* */ }
        try { op.send('QUIT'); op.close(); } catch { /* */ }
      }
    }
  }, 60_000);

  it('the change: a registered client is told the tier\'s list, then the merge only where it changes a registered client\'s value (never IAuth\'s part)', async () => {
    const told = watcher.getUnconsumedLines().filter((l) => SASL_NEW.test(l) || / DEL :?sasl/.test(l));
    // At the SASL_LOCAL_MECHANISMS change, always.
    expect(told[0]).toMatch(new RegExp(` NEW :?sasl=${HUB_TIER}$`));
    if (endTells) {
      // IAuth handles SASL: the merge adds nothing for a registered client.
      expect(told, 'one CAP NEW, at the SASL_LOCAL_MECHANISMS change').toHaveLength(1);
    } else {
      // X3's list is for registered clients too: a second line at the merge.
      expect(told, 'two CAP NEW: the mechanisms change, then the merge').toHaveLength(2);
      expect(told[1]).toMatch(new RegExp(` NEW :?sasl=${RELAY_BOTH}$`));
    }
    expect(await lsUnregistered()).toBe(unregistered);
  });

  it('a cap-notify CAP 302 client that registers is sent CAP NEW with the registered value once where it differs from what CAP LS said, and none where it does not', async () => {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    const caps = await c.capLs(302);
    expect(caps.get('sasl')).toBe(unregistered);
    c.capEnd();
    c.register(uniqueNick('mfresh'));
    await c.waitForNumeric('001', 15000);
    const news = await saslNewsAfterWelcome(c);
    if (!endTells) {
      expect(news, 'the same value registered or not: nothing to tell').toEqual([]);
      return;
    }
    expect(news, 'exactly one sasl CAP NEW').toHaveLength(1);
    expect(news[0]).toMatch(new RegExp(` NEW :?sasl=${registered}$`));
    expect(news[0], "without IAuth's part").not.toMatch(/PLAIN/);
  }, 30_000);

  it('a client without CAP 302 / cap-notify is sent none', async () => {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    c.send('CAP LS');                       // no version: CAP 301, no cap-notify
    await c.waitForLine(/CAP \S+ LS/, 5000);
    c.capEnd();
    c.register(uniqueNick('mold'));
    await c.waitForNumeric('001', 15000);
    expect(await saslNewsAfterWelcome(c)).toEqual([]);
  }, 30_000);

  it('a connection reviving a held session, and one attaching as a second device, are each sent it once (none where the two values are the same)', async () => {
    const want = endTells ? 1 : 0;
    const acct = await getTestAccount();
    let live: RawSocketClient | null = null;
    try {
      const token = await userToken(acct.account, acct.password);

      // The session: a first connection with hold on, dropped.
      const first = track(await createClientOnServer(PRIMARY_SERVER));
      const ghostNick = await registerWithToken(first, token, uniqueNick('mghost'));
      expect(await saslNewsAfterWelcome(first), 'the first connection (fresh)').toHaveLength(want);
      expect(await bouncerEnableHold(first), 'hold on').toBe(true);
      disconnectAbruptly(first);
      await sleep(2500);

      // Revive: the 001 names the ghost's nick, not the one asked for.
      const revived = track(await createClientOnServer(PRIMARY_SERVER));
      live = revived;
      const asNick = await registerWithToken(revived, token, uniqueNick('mrev'));
      expect(asNick, 'revived the held session (the ghost\'s nick)').toBe(ghostNick);
      const rNews = await saslNewsAfterWelcome(revived);
      expect(rNews, 'revive: sasl CAP NEW lines').toHaveLength(want);
      if (want) expect(rNews[0]).toMatch(new RegExp(` NEW :?sasl=${registered}$`));

      // A second device while the session's primary is live.
      const device = track(await createClientOnServer(PRIMARY_SERVER));
      await registerWithToken(device, token, uniqueNick('mdev'));
      await device.waitForLine(/ NOTE BOUNCER ALIAS_ATTACHED /, 15000);
      const dNews = await saslNewsAfterWelcome(device);
      expect(dNews, 'attach: sasl CAP NEW lines').toHaveLength(want);
      if (want) expect(dNews[0]).toMatch(new RegExp(` NEW :?sasl=${registered}$`));
    } finally {
      // Hold off again: on the live connection, else by a login of its own
      // (which revives a ghost the case left).
      if (live) { try { await bouncerDisableHold(live); } catch { /* */ } }
      else await resetPoolAccount(acct.account, acct.password);
      releaseTestAccount(acct.account);
    }
  }, 90_000);
});
