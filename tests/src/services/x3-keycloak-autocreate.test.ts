/**
 * X3 in Keycloak mode creates the handle of an account only Keycloak knows:
 * at its first password login through X3 (AUTH, SASL PLAIN through X3), or
 * the first time a fork server stamps a user with it (the hub's own
 * Keycloak login, announced to X3 through the legacy slot as AC R / +r with
 * the Keycloak id; X3 looks the name up in Keycloak before creating
 * anything).  x3 feature/keycloak-backend, Task 7.
 *
 * Every account here is ONLY a Keycloak user (kcAdmin.createUser); X3 has
 * no handle for it until the case makes one.  The bed's x3.conf has
 * keycloak_autocreate 1.
 *
 * DISRUPTIVE: one case edits the live /x3/data/x3.conf (keycloak_max_pending
 * 8) and another (keycloak_autocreate 0 for a moment) and REHASHes X3; both
 * are restored in afterEach.  One case pauses the bed's Keycloak for a few
 * seconds (every SASL login on the bed stops meanwhile; resumed in a
 * finally).  Run it ALONE:
 *   IRC_HOST=localhost X3_KEYCLOAK_MODE=1 npm test -- src/services/x3-keycloak-autocreate.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRawSocketClient, RawSocketClient, uniqueId } from '../helpers/index.js';
import { X3Client, createOperClient, NICKSERV_NICK, OPSERV_NICK } from '../helpers/x3-client.js';
import {
  KC_MODE, kcAdmin, slotX3Client, pauseKeycloak, resumeKeycloak,
} from '../helpers/x3-keycloak.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { SLOT } from '../helpers/s2s-wire.js';
import { run, flushX3Saxdb, isRunning } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const AUTHSERV = NICKSERV_NICK;
const OPSERV = OPSERV_NICK;
const RECOGNIZED = /I recognize you/i;
const NOT_REGISTERED = /has not been registered/i;

const CONF = '/x3/data/x3.conf';
const CONF_BACKUP = '/x3/data/x3.conf.task7-test-backup';
const SECRET_LINE = /"keycloak_client_secret" "[^"]*";/;
const AUTOCREATE_LINE = /"keycloak_autocreate" "1";/;

/** Shell in the x3 container. */
function x3sh(script: string): string {
  return run('docker', ['exec', 'x3', 'sh', '-c', script]);
}

/**
 * Rewrite the live x3.conf in place (same inode: truncate and write, never
 * a rename) with edit() applied to the original, keeping a backup copy.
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

/** X3's debug log (/x3/data/everything.log): its length now, and the lines after. */
function x3LogLines(): number {
  return Number(x3sh('wc -l < /x3/data/everything.log').trim());
}
function x3LogSince(n: number, grep: string): string {
  return run('docker', ['exec', 'x3', 'sh', '-c',
    `tail -n +${n + 1} /x3/data/everything.log | grep -a -F -- "$1" || true`, 'sh', grep]);
}

/** The lines after line n of X3's debug log that match the extended regex re. */
function x3LogMatching(n: number, re: string): string[] {
  const out = run('docker', ['exec', 'x3', 'sh', '-c',
    `tail -n +${n + 1} /x3/data/everything.log | grep -a -E -- "$1" || true`, 'sh', re]);
  return out.split('\n').filter((l) => l.length > 0);
}

/** Stop Keycloak outright (connections refused, not frozen). */
function stopKeycloak(): void {
  run('docker', ['stop', 'keycloak']);
}

/** Start a stopped Keycloak and wait until its token endpoint answers. */
async function startKeycloak(): Promise<void> {
  if (!isRunning('keycloak')) run('docker', ['start', 'keycloak']);
  await resumeKeycloak(180_000);
}

/** The compact (22-character base64url) form of a Keycloak UUID, as X3 stores it. */
function compactId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

interface Acct { name: string; password: string; id: string }

describe.skipIf(!KC_MODE)('X3 Keycloak-mode auto-create', () => {
  let oper: X3Client;
  const accounts: Acct[] = [];
  const clients: { close(): void }[] = [];
  const track = <T extends { close(): void }>(c: T): T => { clients.push(c); return c; };
  /** Hub clients by nick: their sessions are ended (hold off, QUIT) after each case. */
  const hubClients: { c: RawSocketClient; nick: string }[] = [];

  /** A Keycloak user only: X3 has no handle of that name. */
  async function makeKcUser(opts: { email?: string } = {}): Promise<Acct> {
    const name = `kca${uniqueId()}`;
    const password = `Kc${uniqueId()}!a`;
    const id = await kcAdmin.createUser({ username: name, password, email: opts.email });
    const a = { name, password, id };
    accounts.push(a);
    return a;
  }

  async function accountInfo(name: string): Promise<string> {
    return (await oper.serviceCmd(AUTHSERV, `ACCOUNTINFO *${name}`)).join('\n').replace(/[\x00-\x1f]/g, '');
  }

  /** ACCOUNTINFO once it shows the handle bound to a Keycloak id; throws after ms. */
  async function waitForHandle(name: string, ms = 15000): Promise<string> {
    const deadline = Date.now() + ms;
    let last = '';
    while (Date.now() < deadline) {
      last = await accountInfo(name);
      if (/Keycloak ID: \S+/.test(last)) return last;
      await sleep(500);
    }
    throw new Error(`no handle ${name} in X3 after ${ms}ms; last ACCOUNTINFO:\n${last}`);
  }

  async function rehash(): Promise<void> {
    const out = (await oper.serviceCmd(OPSERV, 'REHASH')).join('\n');
    expect(out, 'O3 REHASH').toMatch(/Completed rehash/i);
  }

  /** SASL PLAIN on the hub (the fork server: its own Keycloak), not yet registered. */
  async function hubSasl(a: Acct, nick: string): Promise<RawSocketClient> {
    const c = await createRawSocketClient();
    hubClients.push({ c, nick });
    await c.capLs();
    const caps = await c.capReq(['sasl']);
    expect(caps.ack, 'hub CAP ACK sasl').toContain('sasl');
    const r = await authenticateSaslPlain(c, a.name, a.password, 15000);
    expect(r.success, `hub SASL for ${a.name}: ${r.error}`).toBe(true);
    return c;
  }

  /** SASL PLAIN on the hub, then register: the hub stamps the user. */
  async function hubLogin(a: Acct, nick: string): Promise<RawSocketClient> {
    const c = await hubSasl(a, nick);
    c.capEnd();
    c.register(nick);
    await c.waitForLine(/ 001 /, 15000);
    return c;
  }

  /** End a hub user for good: hold off (else the hub keeps its session and
   * the next login to the account resumes it, with no new stamp), QUIT. */
  async function hubLeave(c: RawSocketClient, nick: string): Promise<void> {
    // (MODE -b is not echoed; BOUNCER INFO says the session is gone.)
    c.send(`MODE ${nick} -b`);
    c.send('BOUNCER INFO');
    await c.waitForLine(/ 782 \S+ :state=none/, 5000);
    c.send('QUIT :primed');
    await sleep(500);
    c.close();
  }

  /**
   * Fill the hub's positive SASL cache (300 s) for these accounts while X3
   * does not auto-create (keycloak_autocreate 0 for the moment), so that the
   * hub can log them in later with Keycloak paused or stopped and X3 still
   * has no handle.  The conf is restored (and REHASHed) before returning.
   */
  async function primeHubCache(accts: Acct[]): Promise<void> {
    editConf((t) => t.replace(AUTOCREATE_LINE, '"keycloak_autocreate" "0";'));
    await rehash();
    await Promise.all(accts.map(async (a) => {
      const nick = `kap${uniqueId().slice(0, 6)}`;
      await hubLeave(await hubLogin(a, nick), nick);
    }));
    await sleep(1000);
    for (const a of accts) expect(await accountInfo(a.name), a.name).toMatch(NOT_REGISTERED);
    expect(restoreConf()).toBe(true);
    await rehash();
  }

  beforeAll(async () => {
    oper = await createOperClient();
    // ACCOUNTINFO * / OUNREGISTER need security override.
    const god = (await oper.serviceCmd(OPSERV, 'GOD ON')).join('\n');
    expect(god).toMatch(/Security override has been enabled|already/i);
  }, 60_000);

  afterEach(async () => {
    for (const c of clients) { try { c.close(); } catch { /* */ } }
    clients.length = 0;
    // The hub holds a logged-in user's session when the connection drops
    // (BOUNCER_DEFAULT_HOLD): hold off and QUIT, so nothing of these
    // throwaway accounts stays on the hub.
    for (const { c, nick } of hubClients) {
      try { c.send(`MODE ${nick} -b`); c.send('QUIT :done'); } catch { /* */ }
    }
    if (hubClients.length) await sleep(1500);
    for (const { c } of hubClients) { try { c.close(); } catch { /* */ } }
    hubClients.length = 0;
    await startKeycloak();      // started if stopped, unpaused if paused
    if (restoreConf()) await rehash();
    for (const a of accounts) {
      try { await kcAdmin.deleteUser(a.id); } catch { /* */ }
      try { await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`); } catch { /* */ }
    }
    accounts.length = 0;
  }, 300_000);

  afterAll(async () => {
    await startKeycloak();
    try { if (restoreConf() && oper) await rehash(); } catch { /* reported by afterEach */ }
    try { oper?.close(); } catch { /* */ }
  }, 90_000);

  it('first AUTH for a Keycloak-only account creates the handle', async () => {
    const email = `ac-${uniqueId()}@example.org`;
    const a = await makeKcUser({ email });
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);

    const c = track(await slotX3Client());
    const out = (await c.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000)).join('\n');
    expect(out).toMatch(RECOGNIZED);
    const st = await c.checkAuth();
    expect(st.authenticated).toBe(true);
    expect(st.account?.replace(/[\x00-\x1f]/g, '').toLowerCase()).toBe(a.name.toLowerCase());

    const info = await accountInfo(a.name);
    expect(info).toContain(`Keycloak ID: ${compactId(a.id)}`);
    // The bed runs email_enabled 0 (ACCOUNTINFO shows no address): an
    // oper's SEARCH by email reads the address X3 stored from the token.
    const found = (await oper.serviceCmd(AUTHSERV, `SEARCH PRINT EMAIL ${email}`)).join('\n');
    expect(found).toContain(a.name);
  });

  it('first SASL PLAIN for a Keycloak-only account creates the handle', async () => {
    const a = await makeKcUser();
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c.capLs();
    await c.capReq(['sasl']);
    const r = await authenticateSaslPlain(c, a.name, a.password);
    expect(r.success, r.error).toBe(true);
    expect(r.account).toBe(a.name);
    expect(await accountInfo(a.name)).toContain(`Keycloak ID: ${compactId(a.id)}`);
  });

  it('two first logins at once for one name create one handle, both logged in', async () => {
    const a = await makeKcUser();
    const n1 = `kat${uniqueId().slice(0, 6)}`;
    const n2 = `kat${uniqueId().slice(0, 6)}`;
    const c1 = track(await slotX3Client(n1));
    const c2 = track(await slotX3Client(n2));
    const [o1, o2] = await Promise.all([
      c1.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000),
      c2.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000),
    ]);
    expect(o1.join('\n')).toMatch(RECOGNIZED);
    expect(o2.join('\n')).toMatch(RECOGNIZED);
    const info = await accountInfo(a.name);
    expect(info).toContain(`Keycloak ID: ${compactId(a.id)}`);
    const nicks = /Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '';
    expect(nicks).toContain(n1);
    expect(nicks).toContain(n2);
    // (X3 keys handles by name, so a second one cannot exist side by side;
    // what a double creation would do is overwrite or crash.  X3 is up and
    // both logins sit on the one handle above.)
    expect(run('docker', ['inspect', '--format', '{{.State.Running}}', 'x3']).trim()).toBe('true');
  });

  it('an account stamped by a fork server is created in X3', async () => {
    const a = await makeKcUser();
    const nick = `kas${uniqueId().slice(0, 6)}`;
    await hubLogin(a, nick);
    const info = await waitForHandle(a.name);
    expect(info).toContain(`Keycloak ID: ${compactId(a.id)}`);
    // ... and the stamped user is bound to it.
    expect(/Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '').toContain(nick);
  }, 60_000);

  it('40 unknown stamped accounts at once are all created; a login is answered while their look-ups wait', async () => {
    // keycloak_max_pending 4 for this case (the bed's default is 64): the
    // queued look-ups get 3 slots, logins keep 1.
    editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "keycloak_max_pending" "4";`));
    await rehash();
    // A bound account whose login must not wait for the look-ups.
    const b = await makeKcUser();
    const cb = track(await slotX3Client());
    expect((await cb.serviceCmd(AUTHSERV, `AUTH ${b.name} ${b.password}`, 10000)).join('\n')).toMatch(RECOGNIZED);
    const cb2 = track(await slotX3Client());

    const accts: Acct[] = [];
    for (let i = 0; i < 40; i++) accts.push(await makeKcUser());
    const nicks = accts.map(() => `kam${uniqueId().slice(0, 6)}`);
    // SASL first (Keycloak up), then all 40 register at once: 40 stamps.
    const hubs = await Promise.all(accts.map((a, i) => hubSasl(a, nicks[i])));
    const mark = x3LogLines();
    const names = new Set(accts.map((a) => a.name));
    const queuedRe = /look-up of (\S+) queued/;
    // The hub registers them over a few seconds and X3 keeps up, so
    // nothing would queue: Keycloak is paused for a moment, until X3 has
    // queued one of their look-ups (the first ones wait in flight, well
    // inside keycloak_timeout), then resumed -- and the AUTH goes in while
    // the queue is still there.
    await pauseKeycloak();
    try {
      hubs.forEach((c, i) => { c.capEnd(); c.register(nicks[i]); });
      const waitQueued = Date.now() + 10_000;
      while (Date.now() < waitQueued
        && !x3LogMatching(mark, 'look-up of kca[0-9a-f]+ queued').some((l) => names.has(queuedRe.exec(l)?.[1] ?? ''))) {
        await sleep(50);
      }
    } finally {
      await resumeKeycloak();
    }
    const t0 = Date.now();
    const out = (await cb2.serviceCmd(AUTHSERV, `AUTH ${b.name} ${b.password}`, 10000)).join('\n');
    const ms = Date.now() - t0;
    expect(out).toMatch(RECOGNIZED);
    expect(ms, 'AUTH answered while the look-ups were queued').toBeLessThan(2000);
    await Promise.all(hubs.map((c) => c.waitForLine(/ 001 /, 15000)));

    const deadline = Date.now() + 60_000;
    const missing = new Set(names);
    while (missing.size && Date.now() < deadline) {
      for (const name of [...missing]) {
        if (/Keycloak ID: \S+/.test(await accountInfo(name))) missing.delete(name);
      }
      if (missing.size) await sleep(1000);
    }
    expect([...missing], 'handles not created').toEqual([]);
    for (let i = 0; i < accts.length; i++) {
      const info = await accountInfo(accts[i].name);
      expect(info, accts[i].name).toContain(`Keycloak ID: ${compactId(accts[i].id)}`);
      expect(/Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '', accts[i].name).toContain(nicks[i]);
    }
    // In X3's log, look-ups of the 40 were queued before the AUTH's audit
    // line, and some of the 40 handles were made after it: the login was
    // answered while their look-ups were still waiting.
    const log = x3LogMatching(mark, `look-up of kca[0-9a-f]+ queued|created handle kca|\\]: AUTH ${b.name} `);
    const at = log.findIndex((l) => l.includes(`]: AUTH ${b.name} `));
    expect(at, 'the AUTH audit line').toBeGreaterThan(-1);
    const isOurs = (l: string): boolean => [...names].some((n) => l.includes(n));
    expect(log.slice(0, at).some((l) => queuedRe.test(l) && isOurs(l)), 'a look-up queued before the AUTH answered').toBe(true);
    expect(log.slice(at + 1).some((l) => /created handle/.test(l) && isOurs(l)), 'a handle made after the AUTH answered').toBe(true);
  }, 300_000);

  it('a stamp look-up that waited for a slot still gets its full keycloak_timeout once it starts', async () => {
    // keycloak_max_pending 4: queued look-ups get 3 slots.  Nine unknown
    // stamps arrive while Keycloak is frozen: three look-ups start, six
    // wait.  The first three run out at keycloak_timeout (2500 ms) and free
    // their slots; the next three start only then, with their own 2500 ms.
    // Keycloak comes back a second into that, so they -- and the last
    // three after them -- are answered and their handles made.  (Timed
    // from the call, the waiting six ran out together with the first three
    // and nothing was made.)
    editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "keycloak_max_pending" "4";`));
    await rehash();
    const accts: Acct[] = [];
    for (let i = 0; i < 9; i++) accts.push(await makeKcUser());
    const nicks = accts.map(() => `kaw${uniqueId().slice(0, 6)}`);
    const hubs = await Promise.all(accts.map((a, i) => hubSasl(a, nicks[i])));
    const mark = x3LogLines();
    const names = new Set(accts.map((a) => a.name));
    const queuedRe = /look-up of (\S+) queued/;
    await pauseKeycloak();
    try {
      hubs.forEach((c, i) => { c.capEnd(); c.register(nicks[i]); });
      // Until X3 has queued six of them (three are in flight).
      const until = Date.now() + 15_000;
      let queued = 0;
      while (Date.now() < until && queued < 6) {
        queued = x3LogMatching(mark, 'look-up of kca[0-9a-f]+ queued')
          .filter((l) => names.has(queuedRe.exec(l)?.[1] ?? '')).length;
        if (queued < 6) await sleep(50);
      }
      expect(queued, 'look-ups queued behind the three in flight').toBe(6);
      // Past the first three's deadline: the next three are in flight now.
      await sleep(3500);
    } finally {
      await resumeKeycloak();
    }
    await Promise.all(hubs.map((c) => c.waitForLine(/ 001 /, 15000)));
    const deadline = Date.now() + 20_000;
    let made: string[] = [];
    while (Date.now() < deadline && made.length < 6) {
      made = [];
      for (const a of accts) if (/Keycloak ID: \S+/.test(await accountInfo(a.name))) made.push(a.name);
      if (made.length < 6) await sleep(1000);
    }
    expect(made.length, 'handles made from look-ups that had waited for a slot').toBeGreaterThanOrEqual(6);
  }, 180_000);

  it('an auto-created handle has no password hash', async () => {
    const a = await makeKcUser();
    const c = track(await slotX3Client());
    expect((await c.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000)).join('\n')).toMatch(RECOGNIZED);
    await flushX3Saxdb(a.name);
    // X3 writes one account per line; only this account's line is read.
    const line = run('docker', ['exec', 'x3', 'grep', '-a', '-F', `"${a.name}" {`, '/x3/data/x3.db']);
    const m = /"passwd" "([^"]*)"/.exec(line);
    // X3 writes the key with an empty value (it always writes "passwd").
    expect(m, 'a "passwd" entry').not.toBeNull();
    expect(m![1]).toBe('');
  }, 180_000);

  it('a stamp X3 cannot look up (Keycloak paused) leaves the user unbound; a later AUTH creates the handle', async () => {
    const a = await makeKcUser();
    // The hub must log the user in while Keycloak is paused: from its
    // positive SASL cache, filled while X3 did not auto-create.
    await primeHubCache([a]);

    const since = x3LogLines();
    const nick = `kau${uniqueId().slice(0, 6)}`;
    await pauseKeycloak();
    try {
      await hubLogin(a, nick);             // from the hub's cache
      // X3's look-up is answered UNREACHABLE at keycloak_timeout (2500 ms).
      await sleep(4500);
      expect(x3LogSince(since, `account stamp ${a.name} `)).toMatch(/could not be asked/);
      expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
    } finally {
      await resumeKeycloak();
    }
    // Nothing tries again on its own: 12 s on (longer than any retry timer
    // would plausibly be), no line in X3's log names the account, and
    // there is still no handle.
    const resumed = x3LogLines();
    await sleep(12_000);
    expect(x3LogMatching(resumed, a.name)).toEqual([]);
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);

    const later = `kal${uniqueId().slice(0, 6)}`;
    const c = track(await slotX3Client(later));
    expect((await c.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000)).join('\n')).toMatch(RECOGNIZED);
    const info = await accountInfo(a.name);
    expect(info).toContain(`Keycloak ID: ${compactId(a.id)}`);
    const nicks = /Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '';
    expect(nicks).toContain(later);
    expect(nicks).not.toContain(nick);    // the stamped user stays unbound
  }, 120_000);

  it('a netjoin of unknown stamps during a hard Keycloak outage logs a few lines, not one per stamp', async () => {
    const accts: Acct[] = [];
    for (let i = 0; i < 20; i++) accts.push(await makeKcUser());
    await primeHubCache(accts);
    const mark = x3LogLines();
    stopKeycloak();                         // refused connections, not a freeze
    try {
      // 20 logins from the hub's cache: 20 unknown stamps reach X3.
      await Promise.all(accts.map((a) => hubLogin(a, `kao${uniqueId().slice(0, 6)}`)));
      await sleep(5000);
      const lines = x3LogMatching(mark, '\\((keycloak|x3|NickServ):(warning|error|info)\\)');
      const kc = lines.filter((l) => /kc_keycloak:|kc_http:/.test(l));
      const ours = lines.filter((l) => !/kc_keycloak:|kc_http:/.test(l) && /Keycloak|account stamp/.test(l));
      if (process.env.T7_COUNTS) {
        fs.writeFileSync(process.env.T7_COUNTS,
          `ours=${ours.length}\n${ours.join('\n')}\nkc=${kc.length}\n${kc.join('\n')}\n`);
      }
      // X3's own lines: the seam's first failure, the first unanswered
      // stamp, perhaps a count line each -- not one per stamp.
      expect(ours.length, ours.join('\n')).toBeLessThanOrEqual(4);
      expect(ours.join('\n')).toMatch(/could not be asked about the account stamp/);
      for (const a of accts) expect(await accountInfo(a.name), a.name).toMatch(NOT_REGISTERED);
    } finally {
      await startKeycloak();
    }
  }, 400_000);

  it('a stamp whose user quits before Keycloak answers is dropped; X3 carries on', async () => {
    const a = await makeKcUser();
    await primeHubCache([a]);
    const mark = x3LogLines();
    const nick = `kaq${uniqueId().slice(0, 6)}`;
    await pauseKeycloak();
    try {
      const c = await hubLogin(a, nick);   // from the hub's cache: X3's look-up waits
      await sleep(300);
      await hubLeave(c, nick);             // the user is gone for good
    } finally {
      // Back before keycloak_timeout: Keycloak answers, X3 drops it.
      await resumeKeycloak();
    }
    await sleep(2000);
    const dropped = x3LogSince(mark, `Account stamp ${a.name}:`);
    expect(dropped).toMatch(/answer dropped/);
    if (process.env.T7_COUNTS) fs.appendFileSync(process.env.T7_COUNTS, `dropped: ${dropped}\n`);
    expect(run('docker', ['inspect', '--format', '{{.State.Running}}', 'x3']).trim()).toBe('true');
    // X3 still answers (and so is linked), and made nothing.
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
  }, 120_000);

  it("X3's own old stamp for a handle it no longer has creates nothing when X3 replays it", async () => {
    // The account timestamp is X3's delete detector: X3 stamps a user it
    // logs in as name:registered (no id).  Once that handle is gone and a
    // new owner holds the name in Keycloak, a replay of the old stamp must
    // not make a handle for the old session.
    const a = await makeKcUser();
    const n1 = `kar${uniqueId().slice(0, 6)}`;
    const c1 = track(await slotX3Client(n1));
    expect((await c1.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000)).join('\n')).toMatch(RECOGNIZED);

    // Keycloak recreates the user (a new id); with keycloak_id_reset the
    // new owner's login resets the handle, which detaches c1 in X3 without
    // touching its stamp at the ircd.
    editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "keycloak_id_reset" "1";`));
    await rehash();
    await kcAdmin.deleteUser(a.id);
    a.id = await kcAdmin.createUser({ username: a.name, password: a.password });
    const n2 = `kas${uniqueId().slice(0, 6)}`;
    const c2 = track(await slotX3Client(n2));
    expect((await c2.serviceCmd(AUTHSERV, `AUTH ${a.name} ${a.password}`, 10000)).join('\n')).toMatch(RECOGNIZED);
    let info = await accountInfo(a.name);
    expect(info).toContain(`Keycloak ID: ${compactId(a.id)}`);
    expect(/Current nickname\(s\): (.*)/.exec(info)?.[1] ?? '').not.toContain(n1);
    // The new owner's handle goes as well: OUNREGISTER unstamps the users
    // bound to it (c2), not c1, which keeps name:<old date> at the slot.
    expect((await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`)).join('\n')).toMatch(/unregistered|has been/i);
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
    expect(restoreConf()).toBe(true);
    await rehash();

    // X3 writes its databases (so the restart cannot bring the handle
    // back), then restarts: the slot's burst replays c1 as name:<old date>.
    const before = x3sh('stat -c %Y /x3/data/x3.db').trim();
    run('docker', ['kill', '-s', 'QUIT', 'x3']);
    for (let i = 0; i < 120 && x3sh('stat -c %Y /x3/data/x3.db').trim() === before; i++) await sleep(500);
    expect(x3sh('stat -c %Y /x3/data/x3.db').trim(), 'x3.db written').not.toBe(before);
    expect(x3sh(`grep -c -a -F '"${a.name}" {' /x3/data/x3.db || true`).trim()).toBe('0');
    const mark = x3LogLines();
    run('docker', ['restart', 'x3']);
    // Linked again once O3 answers (security override is per X3 process).
    let god = '';
    for (let i = 0; i < 40 && !/Security override has been enabled|already/i.test(god); i++) {
      try { god = (await oper.serviceCmd(OPSERV, 'GOD ON', 3000)).join('\n'); } catch { await sleep(1000); }
    }
    expect(god, 'X3 back and linked').toMatch(/Security override has been enabled|already/i);
    await sleep(4000);                    // any look-up would be answered by now

    // No handle was made for the old session, and X3 said why.
    expect(await accountInfo(a.name)).toMatch(NOT_REGISTERED);
    expect(x3LogMatching(mark, `${n1} using account ${a.name} but timestamp does not match`).length,
      'the old stamp refused').toBeGreaterThan(0);
    expect(x3LogMatching(mark, `created handle ${a.name} `)).toEqual([]);
    expect((await c1.checkAuth()).authenticated).toBe(false);
  }, 240_000);
});
