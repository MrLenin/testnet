/**
 * X3 in Keycloak mode does not block on Keycloak: while a login waits for
 * Keycloak, X3 keeps answering everybody else, and the login itself is
 * answered at keycloak_timeout (2500 ms on the bed) as an outage -- under
 * the legacy ircd's 3 s login-on-connect limit.  x3 feature/keycloak-backend,
 * Task 6.
 *
 * DISRUPTIVE: pauses the bed's Keycloak (every SASL login on the bed stops
 * meanwhile) and, for four cases, edits the live /x3/data/x3.conf and
 * REHASHes X3 (restored afterwards; one of them is a configuration X3
 * refuses, which on a rehash leaves X3 running with Keycloak logins
 * answering "unreachable").  Run it ALONE:
 *   IRC_HOST=localhost X3_KEYCLOAK_MODE=1 npm test -- src/services/x3-keycloak-nonblocking.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { uniqueId, createRawSocketClient } from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { SLOT } from '../helpers/s2s-wire.js';
import { X3Client, createOperClient, NICKSERV_NICK, OPSERV_NICK } from '../helpers/x3-client.js';
import {
  KC_MODE, kcAdmin, slotX3Client, pauseKeycloak, resumeKeycloak, loadX3Handle,
} from '../helpers/x3-keycloak.js';
import { execFileSync } from 'node:child_process';
import { run } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const AUTHSERV = NICKSERV_NICK;
const OPSERV = OPSERV_NICK;
const RECOGNIZED = /I recognize you/i;
const KC_FAIL = /There was a problem contacting the account server/i;
const BUSY = /The account server is busy/i;
const BAD_PASSWORD = /Incorrect password/i;

const CONF = '/x3/data/x3.conf';
const CONF_BACKUP = '/x3/data/x3.conf.task6-test-backup';
const SECRET_LINE = /"keycloak_client_secret" "[^"]*";/;

/** Shell in the x3 container. */
function x3sh(script: string): string {
  return run('docker', ['exec', 'x3', 'sh', '-c', script]);
}

/**
 * Rewrite the live x3.conf in place (same inode: truncate and write, never
 * a rename) with edit() applied, keeping a backup copy next to it.
 */
function editConf(edit: (text: string) => string): void {
  x3sh(`test -e ${CONF_BACKUP} || cp -p ${CONF} ${CONF_BACKUP}`);
  const text = x3sh(`cat ${CONF_BACKUP}`);
  const next = edit(text);
  if (next === text) throw new Error('conf edit changed nothing');
  execFileSync('docker', ['exec', '-i', 'x3', 'sh', '-c', `cat > ${CONF}`],
    { input: next, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Put the backup back (in place) and drop it; true if there was one. */
function restoreConf(): boolean {
  const had = x3sh(`test -e ${CONF_BACKUP} && echo yes || echo no`).trim() === 'yes';
  if (had) x3sh(`cat ${CONF_BACKUP} > ${CONF} && rm -f ${CONF_BACKUP}`);
  return had;
}

interface Acct { name: string; password: string; id: string }

/** The compact (22-character base64url) form of a Keycloak UUID, as X3 stores it. */
function compactId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

describe.skipIf(!KC_MODE)('X3 Keycloak-mode logins do not block', () => {
  let oper: X3Client;
  const accounts: Acct[] = [];
  const clients: X3Client[] = [];
  const track = (c: X3Client): X3Client => { clients.push(c); return c; };

  async function makeAccount(): Promise<Acct> {
    const name = `kcx${uniqueId()}`;
    const password = `Kc${uniqueId()}!x`;
    const id = await kcAdmin.createUser({ username: name, password });
    const a = { name, password, id };
    accounts.push(a);
    // An X3 handle with an x3.db password unlike the Keycloak one
    // (OREGISTER is off in Keycloak mode), bound to the Keycloak user as
    // the binding script leaves it.
    await loadX3Handle(oper, name, `x3db${uniqueId()}`, id);
    return a;
  }

  async function rehash(): Promise<void> {
    const out = (await oper.serviceCmd(OPSERV_NICK, 'REHASH')).join('\n');
    expect(out, 'O3 REHASH').toMatch(/Completed rehash/i);
  }

  /** When the first AuthServ notice matching re arrives, in ms after t0. */
  async function noticeAt(c: X3Client, re: RegExp, t0: number, timeout: number): Promise<number> {
    await c.waitForServiceNotice(AUTHSERV, re, timeout);
    return Date.now() - t0;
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
    await resumeKeycloak();
    if (restoreConf()) await rehash();
    for (const a of accounts) {
      try { await kcAdmin.deleteUser(a.id); } catch { /* */ }
      try { await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`); } catch { /* */ }
    }
    accounts.length = 0;
  }, 120_000);

  afterAll(async () => {
    // Whatever happened above: Keycloak running, the conf as it was.
    await resumeKeycloak();
    try { if (restoreConf() && oper) await rehash(); } catch { /* reported by afterEach */ }
    try { oper?.close(); } catch { /* */ }
  }, 90_000);

  it('X3 keeps answering while a login waits, then reports the outage', async () => {
    const acct = await makeAccount();
    const a = track(await slotX3Client());
    const b = track(await slotX3Client());
    await pauseKeycloak();
    try {
      a.clearRawBuffer();
      b.clearRawBuffer();
      const t0 = Date.now();
      a.send(`PRIVMSG ${AUTHSERV} :AUTH ${acct.name} ${acct.password}`);
      // HELP only once X3 has had A's AUTH for a while: a blocking AUTH
      // would hold it until Keycloak's answer (2.5 s from now).
      await sleep(300);
      const tHelp = Date.now();
      b.send(`PRIVMSG ${AUTHSERV} :HELP`);                   // another user, unrelated command
      const helpAt = await noticeAt(b, /./, tHelp, 5000);
      expect(helpAt, 'HELP answered while A is pending').toBeLessThan(1000);
      const failedAt = await noticeAt(a, KC_FAIL, t0, 6000);
      expect(failedAt).toBeGreaterThan(2000);
      expect(failedAt).toBeLessThan(3000);                    // keycloak_timeout 2500 ms, under the 3 s LOC limit
    } finally {
      await resumeKeycloak();
    }
    expect((await a.checkAuth()).authenticated).toBe(false);
  });

  it('more than 16 logins waiting at once are each answered within keycloak_timeout', async () => {
    // libcurl queues requests beyond 16 connections per host with a clock
    // that starts late; the seam's own deadline must still hold for each.
    const acct = await makeAccount();
    const cs = await Promise.all(Array.from({ length: 20 }, () => slotX3Client().then(track)));
    await pauseKeycloak();
    try {
      const t0 = Date.now();
      for (const c of cs) c.send(`PRIVMSG ${AUTHSERV} :AUTH ${acct.name} ${acct.password}`);
      const at = await Promise.all(cs.map((c) => noticeAt(c, KC_FAIL, t0, 8000)));
      for (const ms of at) expect(ms).toBeLessThan(3500);
    } finally {
      await resumeKeycloak();
    }
    // Keycloak back: the same login works.
    expect((await cs[0].serviceCmd(AUTHSERV, `AUTH ${acct.name} ${acct.password}`)).join('\n')).toMatch(RECOGNIZED);
  }, 90_000);

  it('login-on-connect during an outage connects not logged in, answered within the 3 s limit', async () => {
    const acct = await makeAccount();
    const nick = `kcl${uniqueId().slice(0, 6)}`;
    const c = await createRawSocketClient(SLOT.host, SLOT.port);
    try {
      await pauseKeycloak();
      try {
        c.send(`PASS :/${acct.name}/${acct.password}`);
        c.send(`NICK ${nick}`);
        c.send(`USER ${nick} 0 * :loc outage`);
        // The slot sends AC ... H to X3 right after this notice and starts
        // its LOC_TIMEOUT (3 s) clock.
        await c.waitForLine(/Attempting service login to AuthServ/i, 15000);
        const t0 = Date.now();
        const answer = await c.waitForLine(/AUTHENTICATION (SUCCESSFUL|FAILED) as|is not available \(timeout\)/, 6000);
        const ms = Date.now() - t0;
        expect(answer, 'X3 answered, not the slot\'s timeout').toMatch(/AUTHENTICATION FAILED as/);
        expect(ms).toBeGreaterThan(2000);             // at keycloak_timeout (2500 ms) ...
        expect(ms).toBeLessThan(3000);                // ... under the legacy 3 s limit
      } finally {
        await resumeKeycloak();
      }
      c.send('PASS :');                                // "/QUOTE PASS to connect anyway"
      await c.waitForLine(/ 001 /, 10000);
      c.send(`WHOIS ${nick}`);
      const end = await c.waitForLine(new RegExp(` 318 \\S+ ${nick} `), 8000);
      expect(end).toBeTruthy();
      expect(c.allLines.some((l) => new RegExp(` 330 \\S+ ${nick} `).test(l)), 'not logged in').toBe(false);
    } finally {
      c.close();
    }
  });

  it('SASL PLAIN during an outage fails within keycloak_timeout', async () => {
    const acct = await makeAccount();
    const c = await createRawSocketClient(SLOT.host, SLOT.port);
    try {
      await c.capLs();
      await c.capReq(['sasl']);
      await pauseKeycloak();
      try {
        const t0 = Date.now();
        const r = await authenticateSaslPlain(c, acct.name, acct.password, 8000);
        const ms = Date.now() - t0;
        expect(r.numeric).toBe('904');
        expect(ms).toBeLessThan(3500);                // keycloak_timeout 2500 ms + margin
      } finally {
        await resumeKeycloak();
      }
    } finally {
      c.close();
    }
  });

  it('a Keycloak id reset on SASL or login-on-connect gives the new owner a hostmask', async () => {
    // keycloak_id_reset 1 and default_hostmask 0 for this case: the reset
    // happens on a login with no user yet, so the new owner's mask must
    // come from the request's ident@host:ip (as AUTH makes it from the user).
    const acct = await makeAccount();
    const sasl = async (): Promise<{ success: boolean; numeric?: string; error?: string }> => {
      const c = await createRawSocketClient(SLOT.host, SLOT.port);
      try {
        await c.capLs();
        await c.capReq(['sasl']);
        return await authenticateSaslPlain(c, acct.name, acct.password, 8000);
      } finally {
        c.close();
      }
    };
    // The handle is bound to the first Keycloak id (as the binding script
    // leaves it): the first login goes through.
    expect((await sasl()).success).toBe(true);
    const info1 = (await oper.serviceCmd(AUTHSERV, `ACCOUNTINFO *${acct.name}`)).join('\n');
    expect(info1).toContain(`Keycloak ID: ${compactId(acct.id)}`);
    // Recreated in Keycloak: a new id under the same name.
    await kcAdmin.deleteUser(acct.id);
    acct.id = await kcAdmin.createUser({ username: acct.name, password: acct.password });

    editConf((t) => t
      .replace(/"default_hostmask" "1";/, '"default_hostmask" "0";')
      .replace(SECRET_LINE, (m) => `${m}\n        "keycloak_id_reset" "1";`));
    await rehash();

    oper.clearRawBuffer();
    const r = await sasl();
    expect(r.success, `SASL after the reset: ${r.numeric} ${r.error ?? ''}`).toBe(true);
    await oper.waitForLine(/was recreated in Keycloak/, 10000);
    const info2 = (await oper.serviceCmd(AUTHSERV, `ACCOUNTINFO *${acct.name}`)).join('\n');
    expect(info2).toContain(`Keycloak ID: ${compactId(acct.id)}`);
    expect(info2).toMatch(/Hostmask\(s\): \*@\S+/);
    expect(info2).not.toMatch(/Hostmask\(s\): \*@\*(\s|$)/);   // the request's, not the default

    // And login-on-connect with the same handle now.
    const nick = `kcl${uniqueId().slice(0, 6)}`;
    const c = await createRawSocketClient(SLOT.host, SLOT.port);
    try {
      c.send(`PASS :/${acct.name}/${acct.password}`);
      c.send(`NICK ${nick}`);
      c.send(`USER ${nick} 0 * :loc after reset`);
      const notice = await c.waitForLine(/AUTHENTICATION (SUCCESSFUL|FAILED) as/, 10000);
      expect(notice).toMatch(/AUTHENTICATION SUCCESSFUL as/);
    } finally {
      c.close();
    }
  }, 120_000);

  it('a wrong client secret does not count as failed passwords', async () => {
    const acct = await makeAccount();
    editConf((t) => t.replace(SECRET_LINE, '"keycloak_client_secret" "not-the-secret-task6";'));
    await rehash();
    const c = track(await slotX3Client());
    // The auth policer gags after 5 quick failures (auth_policer size 5);
    // seven refusals that counted would gag this client.
    for (let i = 0; i < 7; i++) {
      const out = (await c.serviceCmd(AUTHSERV, `AUTH ${acct.name} ${acct.password}`, 8000)).join('\n');
      expect(out, `attempt ${i + 1}`).toMatch(KC_FAIL);
      expect(out).not.toMatch(BAD_PASSWORD);
    }
    // Not gagged: X3 still answers this client.
    expect((await c.serviceCmd(AUTHSERV, 'HELP', 5000)).length).toBeGreaterThan(0);
    expect(restoreConf()).toBe(true);
    await rehash();
    expect((await c.serviceCmd(AUTHSERV, `AUTH ${acct.name} ${acct.password}`)).join('\n')).toMatch(RECOGNIZED);
  }, 120_000);

  it('a keycloak_* setting refused on REHASH keeps X3 linked with logins answered "unreachable"; a fixed rehash brings them back', async () => {
    const acct = await makeAccount();
    const c = track(await slotX3Client());
    expect((await c.serviceCmd(AUTHSERV, `AUTH ${acct.name} ${acct.password}`)).join('\n')).toMatch(RECOGNIZED);
    const since = Number(x3sh('wc -l < /x3/data/everything.log').trim());
    // Two refusals at once: keycloak_timeout out of range, and LDAP on as
    // well (which must not be turned on in Keycloak's place).
    editConf((t) => t
      .replace(SECRET_LINE, (m) => `${m}\n        "keycloak_timeout" "100";`)
      .replace(/"ldap_enable" "0";/, '"ldap_enable" "1";'));
    await rehash();
    expect(run('docker', ['inspect', '--format', '{{.State.Running}}', 'x3']).trim()).toBe('true');
    const log = x3sh(`tail -n +${since + 1} /x3/data/everything.log | grep -a -E 'keycloak_timeout is 100|keycloak_enable and ldap_enable are both on|Rehash: the keycloak_\\* settings above were refused' || true`);
    expect(log).toMatch(/keycloak_timeout is 100; it must be 500 to 60000/);
    expect(log).toMatch(/keycloak_enable and ldap_enable are both on/);
    expect(log).toMatch(/Rehash: the keycloak_\* settings above were refused/);
    // Linked and answering: a login is told the account server cannot be
    // reached (neither Keycloak nor LDAP is asked), at once.
    const c2 = track(await slotX3Client());
    const t0 = Date.now();
    const out = (await c2.serviceCmd(AUTHSERV, `AUTH ${acct.name} ${acct.password}`, 8000)).join('\n');
    expect(out).toMatch(KC_FAIL);
    expect(out).not.toMatch(BAD_PASSWORD);
    expect(Date.now() - t0, 'answered without waiting for anything').toBeLessThan(1500);
    expect((await c2.checkAuth()).authenticated).toBe(false);
    // Fixed: logins work again.
    expect(restoreConf()).toBe(true);
    await rehash();
    expect((await c2.serviceCmd(AUTHSERV, `AUTH ${acct.name} ${acct.password}`)).join('\n')).toMatch(RECOGNIZED);
  }, 120_000);

  it('logins over the in-flight limit are refused as busy', async () => {
    const accts = [await makeAccount(), await makeAccount(), await makeAccount()];
    editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "keycloak_max_pending" "2";`));
    await rehash();
    const cs = await Promise.all(accts.map(() => slotX3Client().then(track)));
    await pauseKeycloak();
    try {
      cs[0].send(`PRIVMSG ${AUTHSERV} :AUTH ${accts[0].name} ${accts[0].password}`);
      cs[1].send(`PRIVMSG ${AUTHSERV} :AUTH ${accts[1].name} ${accts[1].password}`);
      await sleep(300);
      const t0 = Date.now();
      cs[2].send(`PRIVMSG ${AUTHSERV} :AUTH ${accts[2].name} ${accts[2].password}`);
      const busyAt = await noticeAt(cs[2], BUSY, t0, 3000);
      expect(busyAt, 'busy at once').toBeLessThan(1000);
      // The two in flight are answered as the outage.
      await noticeAt(cs[0], KC_FAIL, t0, 6000);
      await noticeAt(cs[1], KC_FAIL, t0, 6000);
    } finally {
      await resumeKeycloak();
    }
  }, 120_000);
});
