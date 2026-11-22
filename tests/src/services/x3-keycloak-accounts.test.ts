/**
 * X3 in Keycloak mode: account management lives on the web.  The commands
 * that would create an account, change a password or an email address, or
 * reset a lost password change nothing and answer with a web address; a
 * user's own UNREGISTER is off; RENAME is refused; an oper's unregister
 * (OUNREGISTER, MERGE, SEARCH UNREGISTER) removes the X3 handle and then
 * deletes the Keycloak user by its stored id.  x3 feature/keycloak-backend,
 * Task 8.
 *
 * Every account here is a Keycloak user (kcAdmin.createUser) that gets its
 * X3 handle (and its bound Keycloak id) by a first AUTH, as in Task 7.  The
 * bed's x3.conf has keycloak_writeback 1, keycloak_account_url
 * http://localhost:8080/realms/<KEYCLOAK_REALM, default testnet>/account
 * (KC_ACCOUNT_URL) and no keycloak_register_url
 * (so REGISTER names the account address too), and email_enabled 0.
 *
 * Logs searched for passwords: every file under /x3/data in the x3
 * container (everything.log, chanserv.log, helpservreq.log, x3.db, x3.conf)
 * and the container's stdout since the case began (`docker logs --since`:
 * the bed's "*.*" target also writes to std:out).  The bed's x3.conf names
 * no target for the "replay" severity, so X3 writes no wire log on the bed.
 *
 * RESETPASS, AUTHCOOKIE and COOKIE exist on the bed only because Keycloak
 * mode defines them whatever email_enabled says; X3 keeps a service's
 * bindings in x3.db and does not bind a module's new commands to a service
 * that has some, so beforeAll binds them to AuthServ (and afterAll unbinds
 * the ones it bound).
 *
 * DISRUPTIVE: one case pauses the bed's Keycloak for a few seconds (every
 * SASL login on the bed stops meanwhile; resumed in a finally); one edits
 * the live /x3/data/x3.conf (keycloak_max_pending 2) and REHASHes X3,
 * restored in afterEach.  Run it ALONE:
 *   IRC_HOST=localhost X3_KEYCLOAK_MODE=1 npm test -- src/services/x3-keycloak-accounts.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { uniqueId } from '../helpers/index.js';
import {
  X3Client, createOperClient, NICKSERV_NICK, OPSERV_NICK, X3_ADMIN,
} from '../helpers/x3-client.js';
import {
  KC_MODE, KC_ACCOUNT_URL, kcAdmin, slotX3Client, pauseKeycloak, resumeKeycloak,
} from '../helpers/x3-keycloak.js';
import { run } from '../helpers/bed-control.js';
import { execFileSync } from 'node:child_process';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const AUTHSERV = NICKSERV_NICK;
const OPSERV = OPSERV_NICK;
const RECOGNIZED = /I recognize you/i;
const NOT_REGISTERED = /has not been registered/i;

const ACCOUNT_URL_RE = KC_ACCOUNT_URL.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const WEB_REGISTER = new RegExp(`Accounts are registered on the web: ${ACCOUNT_URL_RE}\\s+Then log in here with AUTH\\.`);
const WEB_ACCOUNT = new RegExp(`Passwords and email addresses are changed on the web: ${ACCOUNT_URL_RE}`);
const WEB_RESET = new RegExp(`A lost password is reset on the web: ${ACCOUNT_URL_RE}`);
const UNREGISTER_OFF = /Accounts are removed by network staff, not with this command\./;
const RENAME_REFUSED = /Accounts cannot be renamed while X3 uses Keycloak\./;
const UNBOUND = /is not bound to a Keycloak user; only X3 was changed\./;
const DELETE_FAILED = /was removed from X3, but the account server did not confirm deleting its Keycloak user; check for it there\./;
const ID_SHARED = /shares its Keycloak user with/;
const REBIND_SHARED = /is also bound to account/;
const CHECKPASS_OFF = /Passwords are checked by the account server; X3 keeps none to compare\./;

/** Commands Keycloak mode defines whatever email_enabled says; bound in beforeAll. */
const EMAIL_COMMANDS = ['RESETPASS', 'AUTHCOOKIE', 'COOKIE'];

const CONF = '/x3/data/x3.conf';
const CONF_BACKUP = '/x3/data/x3.conf.task8-test-backup';
const SECRET_LINE = /"keycloak_client_secret" "[^"]*";/;

/** Shell in the x3 container. */
function x3sh(script: string): string {
  return run('docker', ['exec', 'x3', 'sh', '-c', script]);
}

/** Rewrite the live x3.conf in place (same inode), keeping a backup copy. */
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

/** Lines of X3's debug log: its length now, and the lines after n matching re (extended). */
function x3LogLines(): number {
  return Number(x3sh('wc -l < /x3/data/everything.log').trim());
}
function x3LogMatching(n: number, re: string): string[] {
  return run('docker', ['exec', 'x3', 'sh', '-c',
    `tail -n +${n + 1} /x3/data/everything.log | grep -a -E -- "$1" || true`, 'sh', re])
    .split('\n').filter((l) => l.length > 0);
}

/** The compact (22-character base64url) form of a Keycloak UUID, as X3 stores it. */
function compactId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

/** Strip IRC formatting (bold etc.). */
const plain = (s: string): string => s.replace(/[\x00-\x1f]/g, '');

/**
 * The files under /x3/data that contain any of these strings, and whether
 * the container's stdout since `since` (an ISO time) does.
 */
function x3LogsWith(strings: string[], since: string): { files: string[]; stdout: boolean } {
  const args = strings.flatMap((s) => ['-e', s]);
  const files = run('docker', ['exec', 'x3', 'sh', '-c',
    'grep -rlaF "$@" /x3/data || true', 'sh', ...args])
    .split('\n').filter((l) => l.length > 0);
  // docker logs writes the container's stdout and stderr to ours.
  const out = run('docker', ['logs', '--since', since, 'x3']);
  return { files, stdout: strings.some((s) => out.includes(s)) };
}

interface Acct { name: string; password: string; id: string }

describe.skipIf(!KC_MODE)('X3 Keycloak-mode account management', () => {
  let oper: X3Client;
  const accounts: Acct[] = [];
  /** Names that may have an X3 handle (or Keycloak user) to remove after the case. */
  const names: string[] = [];
  const clients: { close(): void }[] = [];
  const track = <T extends { close(): void }>(c: T): T => { clients.push(c); return c; };
  const bound: string[] = [];

  /** A Keycloak user only; X3 has no handle for it yet. */
  async function makeKcUser(opts: { email?: string; name?: string } = {}): Promise<Acct> {
    const name = opts.name ?? `kcx${uniqueId()}`;
    const password = `Kc${uniqueId()}!a`;
    const id = await kcAdmin.createUser({ username: name, password, email: opts.email });
    const a = { name, password, id };
    accounts.push(a);
    names.push(name);
    return a;
  }

  async function accountInfo(name: string): Promise<string> {
    return plain((await oper.serviceCmd(AUTHSERV, `ACCOUNTINFO *${name}`)).join('\n'));
  }

  /** A Keycloak user with its X3 handle, made and bound by a first AUTH; the client stays logged in. */
  async function makeBound(opts: { email?: string; name?: string } = {}): Promise<{ a: Acct; c: X3Client }> {
    const a = await makeKcUser(opts);
    const c = track(await slotX3Client());
    const out = (await c.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000)).join('\n');
    expect(out, `first AUTH of ${a.name}`).toMatch(RECOGNIZED);
    expect(await accountInfo(a.name)).toMatch(/Keycloak ID: \S+/);
    return { a, c };
  }

  async function ns(c: X3Client, command: string): Promise<string> {
    return plain((await c.serviceCmd(AUTHSERV, command)).join('\n'));
  }

  /** Waits until Keycloak has no user of this name; false after ms. */
  async function goneFromKeycloak(name: string, ms = 5000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (!(await kcAdmin.findUser(name))) return true;
      await sleep(250);
    }
    return !(await kcAdmin.findUser(name));
  }

  beforeAll(async () => {
    oper = await createOperClient();
    // ACCOUNTINFO * / OUNREGISTER / MERGE / RENAME need security override.
    const god = (await oper.serviceCmd(OPSERV, 'GOD ON')).join('\n');
    expect(god).toMatch(/Security override has been enabled|already/i);
    for (const cmd of EMAIL_COMMANDS) {
      const out = plain((await oper.serviceCmd(OPSERV, `BIND ${AUTHSERV} ${cmd} *nickserv.${cmd.toLowerCase()}`)).join('\n'));
      if (/bound/i.test(out) && !/already/i.test(out)) bound.push(cmd);
    }
  }, 60_000);

  async function rehash(): Promise<void> {
    const out = (await oper.serviceCmd(OPSERV, 'REHASH')).join('\n');
    expect(out, 'O3 REHASH').toMatch(/Completed rehash/i);
  }

  afterEach(async () => {
    for (const c of clients) { try { c.close(); } catch { /* */ } }
    clients.length = 0;
    await resumeKeycloak();     // unpaused if paused
    if (restoreConf()) await rehash();
    for (const n of names) {
      try { await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${n} FORCE`); } catch { /* */ }
    }
    for (const a of accounts) {
      try { await kcAdmin.deleteUser(a.id); } catch { /* */ }
    }
    names.length = 0;
    accounts.length = 0;
  }, 120_000);

  afterAll(async () => {
    await resumeKeycloak();
    try { if (restoreConf() && oper) await rehash(); } catch { /* reported by afterEach */ }
    for (const cmd of bound) {
      try { await oper.serviceCmd(OPSERV, `UNBIND ${AUTHSERV} ${cmd}`); } catch { /* */ }
    }
    try { oper?.close(); } catch { /* */ }
  }, 90_000);

  it('REGISTER answers with the registration address and creates nothing', async () => {
    const id = uniqueId();
    const name = `kcx${id}`;
    names.push(name);
    const c = track(await slotX3Client());
    expect(await ns(c, `REGISTER ${name} S3cret-${id} a@example.org`)).toMatch(WEB_REGISTER);
    expect(await kcAdmin.findUser(name)).toBeNull();
    expect(await accountInfo(name)).toMatch(NOT_REGISTERED);
  });

  it('a password given to a command that is off is not in X3\'s logs', async () => {
    const since = new Date(Date.now() - 2000).toISOString();
    const pw = (k: string): string => `Pw${k}${uniqueId()}x`;
    const given = {
      register: pw('reg'), oregister: pw('oreg'), passNew: pw('pass'),
      setPassword: pw('set'), osetPassword: pw('oset'), resetpass: pw('reset'),
    };
    const { a, c } = await makeBound();
    const regName = `kcx${uniqueId()}`;
    names.push(regName);
    const anon = track(await slotX3Client());
    expect(await ns(anon, `REGISTER ${regName} ${given.register} a@example.org`)).toMatch(WEB_REGISTER);
    expect(plain((await oper.serviceCmd(AUTHSERV, `OREGISTER ${regName} ${given.oregister} *@*`)).join('\n'))).toMatch(WEB_REGISTER);
    expect(await ns(c, `PASS ${a.password} ${given.passNew}`)).toMatch(WEB_ACCOUNT);
    expect(await ns(c, `SET PASSWORD ${given.setPassword}`)).toMatch(WEB_ACCOUNT);
    expect(plain((await oper.serviceCmd(AUTHSERV, `OSET *${a.name} PASSWORD ${given.osetPassword}`)).join('\n'))).toMatch(WEB_ACCOUNT);
    expect(await ns(anon, `RESETPASS ${a.name} ${given.resetpass}`)).toMatch(WEB_RESET);
    await sleep(1000);          // let X3's log writes land
    const found = x3LogsWith(Object.values(given), since);
    expect(found.files, 'files under /x3/data holding a password given to an off command').toEqual([]);
    expect(found.stdout, 'X3\'s stdout holds a password given to an off command').toBe(false);
    // The account's real password (PASS's old one) appeared only in AUTH and PASS.
    const real = x3LogsWith([a.password], since);
    expect(real.files, 'files under /x3/data holding the account\'s password').toEqual([]);
    expect(real.stdout).toBe(false);
    // Nothing changed: the password still works, none of the given ones do.
    expect(await kcAdmin.passwordWorks(a.name, a.password)).toBe(true);
    expect(await kcAdmin.findUser(regName)).toBeNull();
    expect(await accountInfo(regName)).toMatch(NOT_REGISTERED);
  });

  it('PASS answers with the account address and changes nothing', async () => {
    const { a, c } = await makeBound();
    const fresh = `Nw${uniqueId()}!b`;
    expect(await ns(c, `PASS ${a.password} ${fresh}`)).toMatch(WEB_ACCOUNT);
    expect(await kcAdmin.passwordWorks(a.name, a.password)).toBe(true);
    expect(await kcAdmin.passwordWorks(a.name, fresh)).toBe(false);
    // ... and X3 still logs the account in with the old one.
    const c2 = track(await slotX3Client());
    expect(await ns(c2, `AUTH ${a.name} ${a.password}`)).toMatch(RECOGNIZED);
  });

  it('SET EMAIL with a value answers with the account address and changes nothing', async () => {
    const email = `ax-${uniqueId()}@example.org`;
    const { a, c } = await makeBound({ email });
    const other = `bx-${uniqueId()}@example.org`;
    expect(await ns(c, `SET EMAIL ${other}`)).toMatch(WEB_ACCOUNT);
    expect(plain((await oper.serviceCmd(AUTHSERV, `OSET *${a.name} EMAIL ${other}`)).join('\n'))).toMatch(WEB_ACCOUNT);
    expect((await kcAdmin.getUser(a.id)).email).toBe(email);
    // The bed runs email_enabled 0 (ACCOUNTINFO shows no address): an oper's
    // SEARCH by email reads the address X3 has stored.
    expect(plain((await oper.serviceCmd(AUTHSERV, `SEARCH PRINT EMAIL ${email}`)).join('\n'))).toContain(a.name);
    expect(plain((await oper.serviceCmd(AUTHSERV, `SEARCH PRINT EMAIL ${other}`)).join('\n'))).not.toContain(a.name);
    // SEARCH SET cannot change it either.
    expect(plain((await oper.serviceCmd(AUTHSERV, `SEARCH SET HANDLEMASK ${a.name} SETWHAT EMAIL SETVALUE ${other}`)).join('\n'))).toMatch(WEB_ACCOUNT);
    expect(plain((await oper.serviceCmd(AUTHSERV, `SEARCH PRINT EMAIL ${email}`)).join('\n'))).toContain(a.name);
    // With no value, SET EMAIL still shows the address ("Set." to a user
    // below email_visible_level; the address itself to the oper).
    const shown = email.replace(/[.]/g, '\\.');
    expect(await ns(c, 'SET EMAIL')).toMatch(new RegExp(`EMAIL:\\s+(Set\\.|${shown})`));
    expect(plain((await oper.serviceCmd(AUTHSERV, `OSET *${a.name} EMAIL`)).join('\n'))).toMatch(new RegExp(`EMAIL:\\s+${shown}`));
  });

  it('RESETPASS, AUTHCOOKIE and COOKIE answer with the reset address', async () => {
    const { a } = await makeBound({ email: `rx-${uniqueId()}@example.org` });
    const anon = track(await slotX3Client());
    expect(await ns(anon, `RESETPASS ${a.name} Rp${uniqueId()}!c`)).toMatch(WEB_RESET);
    expect(await ns(anon, `AUTHCOOKIE ${a.name}`)).toMatch(WEB_RESET);
    expect(await ns(anon, `COOKIE ${a.name} abcdefgh`)).toMatch(WEB_RESET);
    expect(await kcAdmin.passwordWorks(a.name, a.password)).toBe(true);
    expect(await accountInfo(a.name)).not.toMatch(/cookie/i);
  });

  it('OREGISTER answers with the registration address', async () => {
    const id = uniqueId();
    const name = `kcx${id}`;
    names.push(name);
    const out = plain((await oper.serviceCmd(AUTHSERV, `OREGISTER ${name} Or${id}!d *@*`)).join('\n'));
    expect(out).toMatch(WEB_REGISTER);
    expect(await accountInfo(name)).toMatch(NOT_REGISTERED);
    expect(await kcAdmin.findUser(name)).toBeNull();
  });

  it('OUNREGISTER deletes the Keycloak user', async () => {
    const { a, c } = await makeBound();
    c.close();
    await sleep(500);
    const out = plain((await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`)).join('\n'));
    expect(out).toMatch(/has been unregistered/i);
    expect(out).not.toMatch(UNBOUND);
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
    expect(await goneFromKeycloak(a.name), 'Keycloak user deleted within 5 s').toBe(true);
    // Nothing more is said to the oper (the delete succeeded).
    await sleep(1000);
    expect(oper.allLines.slice(-20).map(plain).join('\n')).not.toMatch(DELETE_FAILED);
  });

  it('MERGE deletes the merged-away account\'s Keycloak user and keeps the other', async () => {
    const from = await makeBound();
    const to = await makeBound();
    from.c.close();
    to.c.close();
    await sleep(500);
    const out = plain((await oper.serviceCmd(AUTHSERV, `MERGE *${from.a.name} *${to.a.name}`)).join('\n'));
    expect(out).toMatch(/merged/i);
    expect(await goneFromKeycloak(from.a.name), 'merged-away user deleted within 5 s').toBe(true);
    expect(await kcAdmin.findUser(to.a.name)).not.toBeNull();
    expect(await accountInfo(to.a.name)).toMatch(/Keycloak ID: \S+/);
  });

  it('SEARCH UNREGISTER deletes the Keycloak user of each account it removes', async () => {
    const { a, c } = await makeBound();
    c.close();
    await sleep(500);
    const out = plain((await oper.serviceCmd(AUTHSERV, `SEARCH UNREGISTER HANDLEMASK ${a.name}`)).join('\n'));
    expect(out).toMatch(/has been unregistered/i);
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
    expect(await goneFromKeycloak(a.name), 'Keycloak user deleted within 5 s').toBe(true);
  });

  it('OUNREGISTER while Keycloak does not answer removes the handle and tells the oper the delete failed', async () => {
    const { a, c } = await makeBound();
    c.close();
    await sleep(500);
    await pauseKeycloak();
    try {
      const out = plain((await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`)).join('\n'));
      expect(out).toMatch(/has been unregistered/i);
      // keycloak_timeout is 2500 ms on the bed.
      const late = plain(await oper.waitForLine(DELETE_FAILED, 8000));
      expect(late).toContain(a.name);
    } finally {
      await resumeKeycloak();
    }
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
    // X3 does not retry.  Whether the Keycloak user is still there is NOT
    // asserted: a paused Keycloak still holds the DELETE X3 sent before its
    // deadline and carries it out once unpaused (seen on the bed: gone after
    // the resume).  The cleanup deletes it if it stayed.
    // Told exactly once.
    await sleep(1000);
    expect(oper.allLines.map(plain).filter((l) => DELETE_FAILED.test(l) && l.includes(a.name))).toHaveLength(1);
  }, 60_000);

  it('a user\'s own UNREGISTER is refused and changes nothing', async () => {
    const since = new Date(Date.now() - 2000).toISOString();
    const { a, c } = await makeBound();
    expect(await ns(c, `UNREGISTER ${a.password}`)).toMatch(UNREGISTER_OFF);
    expect(await accountInfo(a.name)).toMatch(/Keycloak ID: \S+/);
    expect(await kcAdmin.findUser(a.name)).not.toBeNull();
    expect((await c.checkAuth()).authenticated).toBe(true);
    await sleep(1000);
    const found = x3LogsWith([a.password], since);
    expect(found.files, 'files under /x3/data holding the password').toEqual([]);
    expect(found.stdout).toBe(false);
  });

  it('OUNREGISTER of a handle with no Keycloak id leaves a namesake Keycloak user alone', async () => {
    const { a, c } = await makeBound();
    c.close();
    await sleep(500);
    expect(plain((await oper.serviceCmd(AUTHSERV, `REBIND *${a.name} *`)).join('\n'))).toMatch(/binding cleared/i);
    expect(await accountInfo(a.name)).not.toMatch(/Keycloak ID: \S+/);
    const out = plain((await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`)).join('\n'));
    expect(out).toMatch(/has been unregistered/i);
    expect(out).toMatch(new RegExp(`Account ${a.name} ${UNBOUND.source}`));
    await sleep(2000);
    expect(await kcAdmin.findUser(a.name), 'the namesake Keycloak user is still there').not.toBeNull();
  });

  it('RENAME is refused', async () => {
    const { a } = await makeBound();
    const newName = `kcx${uniqueId()}`;
    names.push(newName);
    const out = plain((await oper.serviceCmd(AUTHSERV, `RENAME *${a.name} ${newName}`)).join('\n'));
    expect(out).toMatch(RENAME_REFUSED);
    expect(await accountInfo(a.name)).toMatch(/Keycloak ID: \S+/);
    expect(await accountInfo(newName)).toMatch(NOT_REGISTERED);
  });

  it('CHECKPASS is off and never checks X3\'s stored password hash', async () => {
    // testadmin still carries the MD5 hash of its password in x3.db (from
    // before Keycloak mode); Keycloak mode must not consult it.
    const since = new Date(Date.now() - 2000).toISOString();
    const out = plain((await oper.serviceCmd(AUTHSERV, `CHECKPASS ${X3_ADMIN.account} ${X3_ADMIN.password}`)).join('\n'));
    expect(out).toMatch(CHECKPASS_OFF);
    expect(out).not.toMatch(/Yes\.|No\./);
    await sleep(1000);
    const found = x3LogsWith([`CHECKPASS ${X3_ADMIN.account} ${X3_ADMIN.password}`], since);
    expect(found.files).toEqual([]);
    expect(found.stdout).toBe(false);
  });

  it('MERGE keeps the Keycloak user the target still holds', async () => {
    const A = await makeBound();
    const B = await makeBound();
    A.c.close();
    B.c.close();
    await sleep(500);
    const rebound = plain((await oper.serviceCmd(AUTHSERV, `REBIND *${B.a.name} ${compactId(A.a.id)}`)).join('\n'));
    expect(rebound).toMatch(/Keycloak id set/i);
    const out = plain((await oper.serviceCmd(AUTHSERV, `MERGE *${B.a.name} *${A.a.name}`)).join('\n'));
    expect(out).toMatch(/merged/i);
    await sleep(3000);
    // (First: the point of the case.)
    expect(await kcAdmin.findUser(A.a.name), 'the merge target\'s Keycloak user survives').not.toBeNull();
    expect(rebound, 'REBIND warns that the id is bound to another handle').toMatch(REBIND_SHARED);
    expect(rebound).toContain(A.a.name);
    expect(out).toMatch(new RegExp(`Account ${B.a.name} ${ID_SHARED.source} ${A.a.name}`));
    expect(await accountInfo(A.a.name)).toContain(`Keycloak ID: ${compactId(A.a.id)}`);
    // A still logs in.
    const c = track(await slotX3Client());
    expect(await ns(c, `AUTH ${A.a.name} ${A.a.password}`)).toMatch(RECOGNIZED);
  });

  it('OUNREGISTER of a handle sharing another\'s Keycloak id keeps that Keycloak user', async () => {
    const A = await makeBound();
    const B = await makeBound();
    A.c.close();
    B.c.close();
    await sleep(500);
    const rebound = plain((await oper.serviceCmd(AUTHSERV, `REBIND *${B.a.name} ${compactId(A.a.id)}`)).join('\n'));
    expect(rebound).toMatch(/Keycloak id set/i);
    const out = plain((await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${B.a.name} FORCE`)).join('\n'));
    expect(out).toMatch(/has been unregistered/i);
    await sleep(3000);
    // (First: the point of the case.)
    expect(await kcAdmin.findUser(A.a.name), 'A\'s Keycloak user survives').not.toBeNull();
    expect(rebound).toMatch(REBIND_SHARED);
    expect(out).toMatch(new RegExp(`Account ${B.a.name} ${ID_SHARED.source} ${A.a.name}`));
    expect(await accountInfo(A.a.name)).toContain(`Keycloak ID: ${compactId(A.a.id)}`);
  });

  it('a bound handle is deleted in Keycloak by its stored id, not by its name', async () => {
    // X: a handle bound to its namesake Keycloak user Z; Y: a Keycloak user
    // with no handle.  REBIND X to Y: OUNREGISTER X deletes Y and keeps Z.
    const X = await makeBound();
    X.c.close();
    await sleep(500);
    const Y = await makeKcUser();
    expect(plain((await oper.serviceCmd(AUTHSERV, `REBIND *${X.a.name} ${compactId(Y.id)}`)).join('\n'))).toMatch(/Keycloak id set/i);
    const out = plain((await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${X.a.name} FORCE`)).join('\n'));
    expect(out).toMatch(/has been unregistered/i);
    expect(out).not.toMatch(ID_SHARED);
    expect(await goneFromKeycloak(Y.name), 'Y (the stored id) deleted within 5 s').toBe(true);
    expect(await kcAdmin.findUser(X.a.name), 'Z (the namesake) kept').not.toBeNull();
  });

  it('a SEARCH UNREGISTER past keycloak_max_pending deletes every Keycloak user, and logins keep answering', async () => {
    // An unrelated bound account, to log in while the deletes wait.
    const other = await makeBound();
    other.c.close();
    const tag = uniqueId().slice(0, 5);
    const six: Acct[] = [];
    for (let i = 0; i < 6; i++) {
      const b = await makeBound({ name: `kcq${tag}${i}` });
      b.c.close();
      six.push(b.a);
    }
    await sleep(500);
    editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "keycloak_max_pending" "2";`));
    await rehash();
    const mark = x3LogLines();
    const c = track(await slotX3Client());
    const out = plain((await oper.serviceCmd(AUTHSERV, `SEARCH UNREGISTER HANDLEMASK kcq${tag}*`)).join('\n'));
    expect((out.match(/has been unregistered/gi) || []).length).toBe(6);
    const t0 = Date.now();
    expect(await ns(c, `AUTH ${other.a.name} ${other.a.password}`)).toMatch(RECOGNIZED);
    expect(Date.now() - t0, 'AUTH answered while the deletes wait').toBeLessThan(2000);
    // All six go, within a bounded time.
    const deadline = Date.now() + 30_000;
    let left = six.map((a) => a.name);
    while (left.length && Date.now() < deadline) {
      const still: string[] = [];
      for (const n of left) if (await kcAdmin.findUser(n)) still.push(n);
      left = still;
      if (left.length) await sleep(500);
    }
    expect(left, 'Keycloak users not deleted within 30 s').toEqual([]);
    // They did wait: at most one slot for queued calls with a cap of 2.
    expect(x3LogMatching(mark, 'Keycloak delete of user [0-9a-f-]+ queued').length).toBeGreaterThanOrEqual(4);
    // And nothing was told to the oper as failed.
    await sleep(500);
    expect(oper.allLines.slice(-40).map(plain).join('\n')).not.toMatch(/was removed from X3, but/);
  }, 120_000);
});
