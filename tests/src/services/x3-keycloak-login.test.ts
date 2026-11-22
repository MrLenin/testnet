/**
 * X3 in Keycloak mode: AUTH, login-on-connect and SASL PLAIN through X3 ask
 * Keycloak (a password grant) and answer when it answers, without blocking
 * X3.  x3 feature/keycloak-backend, Task 6.
 *
 * Every account here is made twice: a Keycloak user (kcAdmin) and an X3
 * handle whose x3.db password is DIFFERENT from the Keycloak one, so a login
 * that checked the stored hash instead of Keycloak shows up.  The handle is
 * loaded with an oper's MERGEDB of a one-handle database file carrying that
 * hash (the shape of a handle from before Keycloak mode): OREGISTER is off in
 * Keycloak mode (Task 8), and auto-create would make a handle with no hash.
 * The handle carries the Keycloak user's id, as the binding script leaves it
 * at the switch -- except in the case for an unbound handle: X3 never binds
 * one by a login in Keycloak mode (final-review ruling R1), only an oper's
 * REBIND does.
 *
 * Bed: hub (6667) -> legacy slot (6671, TLS 6701) -> X3; Keycloak realm
 * `testnet`.  Some cases pause the bed's Keycloak for a few seconds (every
 * SASL login on the bed stops meanwhile); each resumes it in a finally.
 * The unbound-handle case waits a minute for X3's rate-limited oper notice
 * count.
 *
 * The two no-id stamp cases make the hub announce a login WITHOUT a
 * Keycloak id and with no account timestamp (`+r name`): an impersonated
 * SASL PLAIN login (authzid = the account, authcid = another Keycloak user
 * put on the hub's SASL_TRUSTED_AUTHZID with an oper SET for the case;
 * RESET in afterEach).  The hub never announces an id for an impersonated
 * login (sasl_id_for()), so this is the shape of every fork-server login
 * that carries none: EXTENDED_ACCOUNTS off, an ID token without a UUID sub,
 * AC R with no timestamp slot.  User ruling 2026-11-21 23:14: X3 refuses
 * such a stamp for a handle with no Keycloak id bound (O1).
 *
 * Run alone, with the bed's X3 in Keycloak mode:
 *   IRC_HOST=localhost X3_KEYCLOAK_MODE=1 npm test -- src/services/x3-keycloak-login.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import {
  createRawSocketClient, RawSocketClient, uniqueId,
} from '../helpers/index.js';
import { X3Client, createOperClient, NICKSERV_NICK, OPSERV_NICK } from '../helpers/x3-client.js';
import {
  KC_MODE, kcAdmin, slotX3Client, pauseKeycloak, resumeKeycloak, loadX3Handle,
} from '../helpers/x3-keycloak.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { SLOT } from '../helpers/s2s-wire.js';
import { makeCert } from '../helpers/cert-client.js';
import { run } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const AUTHSERV = NICKSERV_NICK;
const OPSERV = OPSERV_NICK;
const SLOT_TLS_PORT = 6701;
const HOST = process.env.IRC_HOST || 'localhost';

const RECOGNIZED = /I recognize you/i;
const BAD_PASSWORD = /Incorrect password/i;
const DISABLED = /That account is disabled/i;
const PENDING = /A login for this connection is already in progress/i;
const KC_FAIL = /There was a problem contacting the account server/i;

/** The compact (22-character base64url) form of a Keycloak UUID, as X3 stores it. */
function compactId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

interface Acct { name: string; password: string; x3password: string; id: string }

describe.skipIf(!KC_MODE)('X3 Keycloak-mode logins', () => {
  let oper: X3Client;
  const accounts: Acct[] = [];
  const clients: { close(): void }[] = [];

  const track = <T extends { close(): void }>(c: T): T => { clients.push(c); return c; };

  /**
   * A Keycloak user and an X3 handle of the same name, with different
   * passwords; the handle bound to the user's id (as the binding script
   * leaves it), or with `unbound` carrying no id at all.
   */
  async function makeAccount(opts: { email?: string; password?: string; unbound?: boolean } = {}): Promise<Acct> {
    const name = `kcx${uniqueId()}`;
    const password = opts.password ?? `Kc${uniqueId()}!x`;
    const x3password = `x3db${uniqueId()}`;
    const id = await kcAdmin.createUser({ username: name, password, email: opts.email });
    const acct = { name, password, x3password, id };
    accounts.push(acct);
    await loadX3Handle(oper, name, x3password, opts.unbound ? undefined : id);
    return acct;
  }

  /** Hub clients by nick: their sessions are ended (hold off, QUIT) after each case. */
  const hubClients: { c: RawSocketClient; nick: string }[] = [];

  /** SASL PLAIN on the hub (a fork server: its own Keycloak login), then
   * register: the hub stamps the user with the Keycloak id, and the stamp
   * reaches X3 through the legacy slot. */
  async function hubLogin(name: string, password: string, nick: string): Promise<RawSocketClient> {
    const c = await createRawSocketClient();
    hubClients.push({ c, nick });
    await c.capLs();
    const caps = await c.capReq(['sasl']);
    expect(caps.ack, 'hub CAP ACK sasl').toContain('sasl');
    const r = await authenticateSaslPlain(c, name, password, 15000);
    expect(r.success, `hub SASL for ${name}: ${r.error}`).toBe(true);
    c.capEnd();
    c.register(nick);
    await c.waitForLine(/ 001 /, 15000);
    return c;
  }

  /** The hub's SASL_TRUSTED_AUTHZID was set by this case: RESET it after. */
  let trustedSet = false;

  /** Put `verifier` (alone) on the hub's SASL_TRUSTED_AUTHZID: its logins may
   * name another account as the authzid.  `oper` is IRC-opered on the hub. */
  async function trustOnHub(verifier: string): Promise<void> {
    oper.send(`SET SASL_TRUSTED_AUTHZID ${verifier}`);
    trustedSet = true;
    oper.clearRawBuffer();
    oper.send('STATS f');                 // lists the features not at their default
    await oper.waitForLine(new RegExp(`SASL_TRUSTED_AUTHZID\\S* :?${verifier}`), 8000);
  }

  /**
   * SASL PLAIN on the hub as `authcid` (its own Keycloak password) asking to
   * be `authzid`, then register.  With `authcid` trusted, the hub logs the
   * client in as `authzid` and announces it with no Keycloak id and no
   * timestamp: an account stamp `authzid` that reaches X3 through the slot.
   */
  async function hubLoginAs(authzid: string, authcid: string, password: string, nick: string): Promise<RawSocketClient> {
    const c = await createRawSocketClient();
    hubClients.push({ c, nick });
    await c.capLs();
    const caps = await c.capReq(['sasl']);
    expect(caps.ack, 'hub CAP ACK sasl').toContain('sasl');
    c.send('AUTHENTICATE PLAIN');
    await c.waitForParsedLine((m) => m.command === 'AUTHENTICATE' && m.params[0] === '+', 10000);
    c.send(`AUTHENTICATE ${Buffer.from(`${authzid}\0${authcid}\0${password}`).toString('base64')}`);
    const res = await c.waitForParsedLine(
      (m) => ['900', '902', '904', '905', '906', '907', '908'].includes(m.command), 15000);
    expect(res.command, `hub SASL as ${authzid} by ${authcid}`).toBe('900');
    expect(res.params[2], 'logged in as the authzid').toBe(authzid);
    await c.waitForLine(/ 903 /, 10000);
    c.capEnd();
    c.register(nick);
    await c.waitForLine(/ 001 /, 15000);
    return c;
  }

  /** A Keycloak user only (no X3 handle), to verify an impersonated login. */
  async function makeVerifier(): Promise<Acct> {
    const name = `kcv${uniqueId()}`;
    const password = `Kc${uniqueId()}!v`;
    const id = await kcAdmin.createUser({ username: name, password });
    const v = { name, password, x3password: '', id };
    accounts.push(v);
    return v;
  }

  /** End a hub user for good: hold off (else the hub keeps its session and
   * the next login to the account resumes it, with no new stamp), QUIT. */
  async function hubLeave(c: RawSocketClient, nick: string): Promise<void> {
    c.send(`MODE ${nick} -b`);
    c.send('BOUNCER INFO');
    await c.waitForLine(/ 782 \S+ :state=none/, 5000);
    c.send('QUIT :done');
    await sleep(500);
    c.close();
  }

  async function removeAccount(a: Acct): Promise<void> {
    try { await kcAdmin.deleteUser(a.id); } catch { /* best effort */ }
    try { await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`); } catch { /* best effort */ }
  }

  /** AUTH and the first reply that settles it (any of the outcomes). */
  async function auth(c: X3Client, name: string, password: string, timeout = 10000): Promise<string> {
    const lines = await c.serviceCmd(AUTHSERV, `AUTH ${name} ${password}`, timeout);
    return lines.join('\n');
  }

  /** Handles X3 has stored with this email address (oper SEARCH). */
  async function searchEmail(email: string): Promise<string> {
    return (await oper.serviceCmd(AUTHSERV, `SEARCH PRINT EMAIL ${email}`)).join('\n');
  }

  async function accountInfo(name: string): Promise<string> {
    return (await oper.serviceCmd(AUTHSERV, `ACCOUNTINFO *${name}`)).join('\n');
  }

  beforeAll(async () => {
    oper = await createOperClient();
    // MERGEDB / OUNREGISTER / ACCOUNTINFO * need security override.
    const god = (await oper.serviceCmd(OPSERV, 'GOD ON')).join('\n');
    expect(god).toMatch(/Security override has been enabled|already/i);
  }, 60_000);

  afterEach(async () => {
    for (const c of clients) { try { c.close(); } catch { /* */ } }
    clients.length = 0;
    // The hub holds a logged-in user's session when the connection drops
    // (BOUNCER_DEFAULT_HOLD): hold off and QUIT.
    for (const { c, nick } of hubClients) {
      try { c.send(`MODE ${nick} -b`); c.send('QUIT :done'); } catch { /* */ }
    }
    if (hubClients.length) await sleep(1500);
    for (const { c } of hubClients) { try { c.close(); } catch { /* */ } }
    hubClients.length = 0;
    if (trustedSet) {
      try { oper.send('RESET SASL_TRUSTED_AUTHZID'); } catch { /* */ }
      trustedSet = false;
    }
    // Never leave the bed with Keycloak frozen.
    await resumeKeycloak();
    for (const a of accounts) await removeAccount(a);
    accounts.length = 0;
  }, 120_000);

  afterAll(async () => {
    await resumeKeycloak();
    try { oper?.close(); } catch { /* */ }
  }, 90_000);

  it('AUTH with the right password logs in', async () => {
    const a = await makeAccount();
    const c = track(await slotX3Client());
    expect(await auth(c, a.name, a.password)).toMatch(RECOGNIZED);
    const st = await c.checkAuth();
    expect(st.authenticated).toBe(true);
    // (the header bolds the name: strip IRC formatting)
    expect(st.account?.replace(/[\x00-\x1f]/g, '').toLowerCase()).toBe(a.name.toLowerCase());
    // Bound as the binding script left it: the id is the login's.
    expect(await accountInfo(a.name)).toContain(`Keycloak ID: ${compactId(a.id)}`);
  });

  it('an unbound handle with a namesake Keycloak user is refused on AUTH, SASL and a fork stamp; REBIND lets it in', async () => {
    const a = await makeAccount({ unbound: true });
    const since = x3LogLines();
    const noticeMark = oper.allLines.length;
    const NOT_LINKED = new RegExp(`Account \\S*${a.name}\\S* is not linked to a Keycloak user yet; ask a network operator`, 'i');

    // AUTH: Keycloak accepts the password, X3 refuses (no id to compare).
    const c1 = track(await slotX3Client());
    const out = await auth(c1, a.name, a.password);
    expect(out.replace(/[\x00-\x1f]/g, '')).toMatch(NOT_LINKED);
    expect(out).not.toMatch(RECOGNIZED);
    expect((await c1.checkAuth()).authenticated).toBe(false);
    // ... and the x3.db password is still refused (Keycloak's verdict).
    expect(await auth(c1, a.name, a.x3password)).toMatch(BAD_PASSWORD);
    expect((await c1.checkAuth()).authenticated).toBe(false);

    // SASL PLAIN through X3: 904.
    const c2 = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c2.capLs();
    await c2.capReq(['sasl']);
    const r = await authenticateSaslPlain(c2, a.name, a.password);
    expect(r.numeric, r.error).toBe('904');

    // A fork server's stamp (the hub's own Keycloak login, with the id):
    // the user is logged in at the ircd, nobody to X3.
    const hubNick = `kcf${uniqueId().slice(0, 6)}`;
    const hub1 = await hubLogin(a.name, a.password, hubNick);
    await sleep(2000);
    let info = (await accountInfo(a.name)).replace(/[\x00-\x1f]/g, '');
    expect(info).not.toMatch(/Keycloak ID:/);
    expect(/Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '').not.toContain(hubNick);

    // Each refusal is logged; opers get one notice now and a count when
    // the minute is over (the first may fall in a minute an earlier
    // refusal opened, then it is counted too).
    const refusals = x3LogMatching(since, `account ${a.name} as Keycloak user ${compactId(a.id)}.*not linked`);
    expect(refusals.length, refusals.join('\n')).toBe(3);
    const unboundNotice = new RegExp(`${a.name}\\S* is not linked to a Keycloak user: a login as Keycloak user ${compactId(a.id)} was refused`);
    const told = (): string[] => oper.allLines.slice(noticeMark).filter((l) => unboundNotice.test(l.replace(/[\x00-\x1f]/g, '')));
    expect(told().length, 'at most one notice at once').toBeLessThanOrEqual(1);
    const count = await oper.waitForLine(/(\d+) more Keycloak id refusal\(s\) in the last minute/, 70_000);
    const held = Number(/(\d+) more Keycloak id refusal/.exec(count)![1]);
    expect(held + told().length, count).toBeGreaterThanOrEqual(3);

    await hubLeave(hub1, hubNick);

    // An oper binds the handle: every login goes through from now on.
    const rebind = (await oper.serviceCmd(AUTHSERV, `REBIND *${a.name} ${a.id}`)).join('\n');
    expect(rebind).toMatch(/Keycloak id set/i);
    const c3 = track(await slotX3Client());
    expect(await auth(c3, a.name, a.password)).toMatch(RECOGNIZED);
    const c4 = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c4.capLs();
    await c4.capReq(['sasl']);
    const r2 = await authenticateSaslPlain(c4, a.name, a.password);
    expect(r2.success, r2.error).toBe(true);
    const hubNick2 = `kcf${uniqueId().slice(0, 6)}`;
    await hubLogin(a.name, a.password, hubNick2);
    let nicks = '';
    for (let i = 0; i < 20 && !nicks.includes(hubNick2); i++) {
      await sleep(500);
      info = (await accountInfo(a.name)).replace(/[\x00-\x1f]/g, '');
      nicks = /Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '';
    }
    expect(nicks, 'the fork-stamped user is bound once the handle is').toContain(hubNick2);
  }, 180_000);

  it('a fork stamp with no Keycloak id and no timestamp for an unbound handle is refused (O1)', async () => {
    const a = await makeAccount({ unbound: true });
    const v = await makeVerifier();
    await trustOnHub(v.name);
    const since = x3LogLines();
    const noticeMark = oper.allLines.length;

    // The hub logs the client in as a.name (an impersonated login: no id,
    // no timestamp) and announces it; X3 refuses it.
    const hubNick = `kcn${uniqueId().slice(0, 6)}`;
    const hub = await hubLoginAs(a.name, v.name, v.password, hubNick);
    expect((await whoisAccount(hub, hubNick))?.toLowerCase(), 'logged in at the ircd as the account').toBe(a.name.toLowerCase());
    await sleep(2000);
    const info = (await accountInfo(a.name)).replace(/[\x00-\x1f]/g, '');
    expect(info, 'X3 still has the handle').not.toMatch(/has not been registered/i);
    expect(info, 'nothing bound by the stamp').not.toMatch(/Keycloak ID:/);
    expect(/Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '', 'the stamped user is nobody to X3').not.toContain(hubNick);

    // Logged, and opers told (at once, or counted when the minute that an
    // earlier refusal opened is over).
    const refusals = x3LogMatching(since,
      `${hubNick} was announced logged in to account ${a.name} with no Keycloak id.*not linked to a Keycloak user: refused`);
    expect(refusals.length, refusals.join('\n')).toBe(1);
    const noIdNotice = new RegExp(`${a.name}\\S* is not linked to a Keycloak user: a login by ${hubNick}, announced by its server without a Keycloak id, was refused`);
    const told = oper.allLines.slice(noticeMark).filter((l) => noIdNotice.test(l.replace(/[\x00-\x1f]/g, '')));
    if (told.length === 0) {
      const count = await oper.waitForLine(/(\d+) more Keycloak id refusal\(s\) in the last minute/, 70_000);
      expect(Number(/(\d+) more Keycloak id refusal/.exec(count)![1]), count).toBeGreaterThanOrEqual(1);
    } else {
      expect(told.length).toBe(1);
    }
    await hubLeave(hub, hubNick);
  }, 180_000);

  it('a fork stamp with no Keycloak id for a bound handle still logs in at X3 (fail open)', async () => {
    const a = await makeAccount();          // bound to its Keycloak id
    const v = await makeVerifier();
    await trustOnHub(v.name);
    const since = x3LogLines();
    const hubNick = `kcb${uniqueId().slice(0, 6)}`;
    const hub = await hubLoginAs(a.name, v.name, v.password, hubNick);
    let nicks = '';
    for (let i = 0; i < 20 && !nicks.includes(hubNick); i++) {
      await sleep(500);
      const info = (await accountInfo(a.name)).replace(/[\x00-\x1f]/g, '');
      nicks = /Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '';
    }
    expect(nicks, 'the no-id stamp for a bound handle is taken').toContain(hubNick);
    expect(x3LogMatching(since, `${hubNick} .*account ${a.name}.*refused`), 'no refusal logged').toEqual([]);
    await hubLeave(hub, hubNick);
  }, 120_000);

  it('AUTH with a wrong password is refused as today', async () => {
    const a = await makeAccount();
    const c = track(await slotX3Client());
    expect(await auth(c, a.name, `${a.password}nope`)).toMatch(BAD_PASSWORD);
    expect((await c.checkAuth()).authenticated).toBe(false);
  });

  it('AUTH with the password stored in x3.db is refused (the hash is never consulted)', async () => {
    const a = await makeAccount();
    const c = track(await slotX3Client());
    expect(await auth(c, a.name, a.x3password)).toMatch(BAD_PASSWORD);
    expect((await c.checkAuth()).authenticated).toBe(false);
  });

  it('AUTH for a disabled account says so', async () => {
    const a = await makeAccount();
    await kcAdmin.updateUser(a.id, { enabled: false });
    const c = track(await slotX3Client());
    const out = await auth(c, a.name, a.password);
    expect(out).toMatch(DISABLED);
    expect(out).not.toMatch(BAD_PASSWORD);
    expect((await c.checkAuth()).authenticated).toBe(false);
  });

  it('a second AUTH while one is pending is refused', async () => {
    const a = await makeAccount();
    const c = track(await slotX3Client());
    await pauseKeycloak();
    try {
      c.clearRawBuffer();
      c.send(`PRIVMSG ${AUTHSERV} :AUTH ${a.name} ${a.password}`);
      await sleep(300);
      const second = await auth(c, a.name, a.password, 3000);
      expect(second).toMatch(PENDING);
      // The first one is still answered, exactly once (the outage, at keycloak_timeout).
      await c.waitForServiceNotice(AUTHSERV, KC_FAIL, 6000);
    } finally {
      await resumeKeycloak();
    }
    await sleep(1500);
    const all = c.allLines.filter((l) => KC_FAIL.test(l));
    expect(all.length).toBe(1);
    expect((await c.checkAuth()).authenticated).toBe(false);
  });

  it('SASL PLAIN through X3 logs in', async () => {
    const a = await makeAccount();
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c.capLs();
    const caps = await c.capReq(['sasl']);
    expect(caps.ack).toContain('sasl');
    const r = await authenticateSaslPlain(c, a.name, a.password);
    expect(r.success, r.error).toBe(true);           // 900 (logged in as) then 903
    expect(r.account).toBe(a.name);
  });

  it('SASL PLAIN with a payload over 400 bytes logs in', async () => {
    const long = `P${'q'.repeat(417)}!9`;           // 420 characters
    expect(long.length).toBe(420);
    const a = await makeAccount({ password: long });
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c.capLs();
    await c.capReq(['sasl']);
    const r = await authenticateSaslPlain(c, a.name, a.password);
    expect(r.success, r.error).toBe(true);
    expect(r.account).toBe(a.name);
  });

  it('SASL PLAIN with a wrong password fails', async () => {
    const a = await makeAccount();
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c.capLs();
    await c.capReq(['sasl']);
    const r = await authenticateSaslPlain(c, a.name, `${a.password}nope`);
    expect(r.numeric).toBe('904');
    // ... and the x3.db password does not work either.
    const c2 = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c2.capLs();
    await c2.capReq(['sasl']);
    const r2 = await authenticateSaslPlain(c2, a.name, a.x3password);
    expect(r2.numeric).toBe('904');
  });

  it('SASL EXTERNAL still logs in with Keycloak paused', async () => {
    const a = await makeAccount();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcx-ext-'));
    try {
      makeCert(dir, 'ext');
      const fp = run('openssl', ['x509', '-in', path.join(dir, 'ext.crt'), '-noout', '-fingerprint', '-sha256'])
        .split('=')[1].trim().replace(/:/g, '').toLowerCase();
      const added = (await oper.serviceCmd(AUTHSERV, `OADDCERTFP *${a.name} ${fp}`)).join('\n');
      expect(added).toMatch(/added/i);

      await pauseKeycloak();
      try {
        const c = track(new SaslTlsClient(dir, 'ext'));
        await c.connect();
        c.send('CAP LS 302');
        c.send('CAP REQ :sasl');
        await c.waitFor(/CAP \S+ ACK :?sasl/);
        c.send('AUTHENTICATE EXTERNAL');
        await c.waitFor(/^AUTHENTICATE \+/);
        c.send('AUTHENTICATE +');
        const res = await c.waitFor(/ (903|904|905|906|908) /, 15000);
        expect(res).toMatch(/ 903 /);
      } finally {
        await resumeKeycloak();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('login-on-connect logs in', async () => {
    const a = await makeAccount();
    const nick = `kcl${uniqueId().slice(0, 6)}`;
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    c.send(`PASS :/${a.name}/${a.password}`);
    c.send(`NICK ${nick}`);
    c.send(`USER ${nick} 0 * :loc test`);
    const notice = await c.waitForLine(/AUTHENTICATION (SUCCESSFUL|FAILED) as/, 10000);
    expect(notice).toMatch(/AUTHENTICATION SUCCESSFUL as/);
    await c.waitForLine(/ 001 /, 10000);
    expect(await whoisAccount(c, nick)).toBe(a.name);
  });

  it('login-on-connect with a wrong password connects not logged in', async () => {
    const a = await makeAccount();
    const nick = `kcl${uniqueId().slice(0, 6)}`;
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    c.send(`PASS :/${a.name}/${a.x3password}`);      // x3.db's password: not Keycloak's
    c.send(`NICK ${nick}`);
    c.send(`USER ${nick} 0 * :loc test`);
    const notice = await c.waitForLine(/AUTHENTICATION (SUCCESSFUL|FAILED) as/, 10000);
    expect(notice).toMatch(/AUTHENTICATION FAILED as/);
    c.send('PASS :');                                   // "/QUOTE PASS to connect anyway"
    await c.waitForLine(/ 001 /, 10000);
    expect(await whoisAccount(c, nick)).toBeNull();
  });

  it('a Keycloak id that differs from the stored one is refused', async () => {
    const a = await makeAccount();
    const c1 = track(await slotX3Client());
    expect(await auth(c1, a.name, a.password)).toMatch(RECOGNIZED);
    expect(await accountInfo(a.name)).toContain(`Keycloak ID: ${compactId(a.id)}`);
    c1.close();

    // Recreated in Keycloak under the same name: a new id.
    await kcAdmin.deleteUser(a.id);
    a.id = await kcAdmin.createUser({ username: a.name, password: a.password });

    const since = x3LogLines();
    const c2 = track(await slotX3Client());
    const out = await auth(c2, a.name, a.password);
    expect(out).not.toMatch(RECOGNIZED);
    expect((await c2.checkAuth()).authenticated).toBe(false);
    // Logged every time (the oper notice is rate-limited: within a minute
    // of another refusal it is only counted).
    const seen = x3LogMatching(since, `account ${a.name} with a different Keycloak id \\(${compactId(a.id)}, stored [^)]*\\): bind refused`);
    expect(seen.length, 'the refusal in X3\'s log').toBe(1);
  });

  it('an answer for a user who quit is dropped', async () => {
    // What this shows: Keycloak ACCEPTS the password of a user who has
    // quit while waiting, and X3 drops that answer (its log says so, with
    // result 0 = accepted) instead of applying it to anyone.  It does not
    // show the numeric case directly: nefarious hands out numerics round
    // robin, so the next client practically never gets the quitter's.
    const a = await makeAccount();
    const aNick = `kcq${uniqueId().slice(0, 6)}`;
    const first = await createRawSocketClient(SLOT.host, SLOT.port);
    first.send(`NICK ${aNick}`);
    first.send(`USER ${aNick} 0 * :quitter`);
    await first.waitForLine(/ 001 /, 10000);

    const since = x3LogLines();
    await pauseKeycloak();
    try {
      first.send(`PRIVMSG ${AUTHSERV} :AUTH ${a.name} ${a.password}`);
      await sleep(200);
      first.send('QUIT :gone');
      first.close();
      await sleep(300);
    } finally {
      // Back before the seam's deadline (keycloak_timeout 2500 ms), so
      // Keycloak answers with an acceptance rather than X3 with an outage.
      await resumeKeycloak();
    }
    await sleep(2000);
    expect(x3LogSince(since)).toMatch(new RegExp(`AUTH ${a.name}: the user left before Keycloak answered \\(result 0\\); answer dropped`));
    // The handle has nobody on it.
    expect(await accountInfo(a.name)).not.toMatch(/Current nickname\(s\)/i);
  });

  it('AUTH for an account that is not fully set up says so', async () => {
    const a = await makeAccount();
    await kcAdmin.updateUser(a.id, { requiredActions: ['UPDATE_PASSWORD'] });
    const c = track(await slotX3Client());
    const out = await auth(c, a.name, a.password);
    expect(out).toMatch(/That account is not fully set up: \S/);
    expect(out).not.toMatch(BAD_PASSWORD);
    expect((await c.checkAuth()).authenticated).toBe(false);
  });

  it('a SASL PLAIN login pending when the client leaves is dropped', async () => {
    const a = await makeAccount();
    const since = x3LogLines();
    const c = await createRawSocketClient(SLOT.host, SLOT.port);
    await c.capLs();
    await c.capReq(['sasl']);
    await pauseKeycloak();
    try {
      c.send('AUTHENTICATE PLAIN');
      await c.waitForParsedLine((m) => m.command === 'AUTHENTICATE' && m.params[0] === '+', 5000);
      c.send(`AUTHENTICATE ${Buffer.from(`${a.name}\0${a.name}\0${a.password}`).toString('base64')}`);
      await sleep(300);
      c.send('QUIT :gone');          // the slot tells X3 "D A": the session ends
      c.close();
      await sleep(300);
    } finally {
      // Back before keycloak_timeout: Keycloak accepts, and X3 drops it.
      await resumeKeycloak();
    }
    await sleep(2000);
    expect(x3LogSince(since)).toMatch(/SASL: session \S+ ended before its login was answered \(accepted\); answer dropped/);
    // X3 still answers SASL.
    const c2 = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c2.capLs();
    await c2.capReq(['sasl']);
    const r = await authenticateSaslPlain(c2, a.name, a.password);
    expect(r.success, r.error).toBe(true);
  });

  it('an email changed in Keycloak shows in X3 after the next password login', async () => {
    // The bed runs with email_enabled 0, so ACCOUNTINFO shows no address;
    // an oper's SEARCH by email reads X3's stored one.
    const first = `old-${uniqueId()}@example.org`;
    const a = await makeAccount({ email: first });
    const c1 = track(await slotX3Client());
    expect(await auth(c1, a.name, a.password)).toMatch(RECOGNIZED);
    expect(await searchEmail(first)).toContain(a.name);
    const email = `new-${uniqueId()}@example.org`;
    await kcAdmin.updateUser(a.id, { email, emailVerified: true });
    const c2 = track(await slotX3Client());
    expect(await auth(c2, a.name, a.password)).toMatch(RECOGNIZED);
    expect(await searchEmail(email)).toContain(a.name);
    expect(await searchEmail(first)).not.toContain(a.name);
  });

  it('20 logins at once all complete', async () => {
    const accts: Acct[] = [];
    for (let i = 0; i < 20; i++) accts.push(await makeAccount());
    const cs = await Promise.all(accts.map(() => slotX3Client().then(track)));
    const t0 = Date.now();
    const outs = await Promise.all(cs.map((c, i) => auth(c, accts[i].name, accts[i].password, 15000)));
    const ms = Date.now() - t0;
    outs.forEach((o, i) => expect(o, `login ${i} (${accts[i].name})`).toMatch(RECOGNIZED));
    expect(ms).toBeLessThan(15000);
    expect(run('docker', ['inspect', '--format', '{{.State.Running}}', 'x3']).trim()).toBe('true');
    expect((await oper.serviceCmd(AUTHSERV, 'HELP')).length).toBeGreaterThan(0);
  }, 180_000);
});

/* X3's debug log on the bed (/x3/data/everything.log takes every level):
 * the number of lines now, and the lines after that. */
function x3LogLines(): number {
  return Number(run('docker', ['exec', 'x3', 'sh', '-c', 'wc -l < /x3/data/everything.log']).trim());
}
function x3LogSince(n: number): string {
  return run('docker', ['exec', 'x3', 'sh', '-c', `tail -n +${n + 1} /x3/data/everything.log | grep -a 'answer dropped' || true`]);
}
/** The lines after line n of X3's debug log that match the extended regex re. */
function x3LogMatching(n: number, re: string): string[] {
  const out = run('docker', ['exec', 'x3', 'sh', '-c',
    `tail -n +${n + 1} /x3/data/everything.log | grep -a -E -- "$1" || true`, 'sh', re]);
  return out.split('\n').filter((l) => l.length > 0);
}

/** WHOIS account (330) of nick as the slot reports it, or null. */
async function whoisAccount(c: RawSocketClient, nick: string): Promise<string | null> {
  c.send(`WHOIS ${nick}`);
  let account: string | null = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const line = await c.waitForLine(new RegExp(` (330|318) \\S+ ${nick} `, 'i'), 8000);
    if (/ 330 /.test(line)) account = line.split(' ')[4];
    if (/ 318 /.test(line)) return account;
  }
  return account;
}

/** A TLS client with a client certificate that negotiates SASL before registering. */
class SaslTlsClient {
  readonly lines: string[] = [];
  private sock!: tls.TLSSocket;
  private buf = '';
  private closed = false;
  readonly nick = `kce${Math.random().toString(36).slice(2, 8)}`;

  constructor(private readonly dir: string, private readonly name: string) {}

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.sock = tls.connect({
        host: HOST,
        port: SLOT_TLS_PORT,
        cert: fs.readFileSync(path.join(this.dir, `${this.name}.crt`)),
        key: fs.readFileSync(path.join(this.dir, `${this.name}.key`)),
        rejectUnauthorized: false,          // the bed's own self-signed chain
      }, () => resolve());
      this.sock.once('error', reject);
      this.sock.on('data', (d) => this.onData(d.toString()));
      this.sock.on('close', () => { this.closed = true; });
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      const ping = /^PING :?(\S+)/.exec(line);
      if (ping) { this.send(`PONG :${ping[1]}`); continue; }
      this.lines.push(line);
    }
  }

  send(line: string): void { if (!this.closed) this.sock.write(line + '\r\n'); }

  async waitFor(re: RegExp, timeout = 10000): Promise<string> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const hit = this.lines.find((l) => re.test(l) || re.test(l.replace(/^:\S+ /, '')));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; saw:\n${this.lines.slice(-12).join('\n')}`);
  }

  close(): void {
    if (this.closed) return;
    try { this.send('QUIT'); this.sock.end(); } catch { /* */ }
  }
}
