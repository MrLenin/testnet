/**
 * X3 in Keycloak mode keeps the Keycloak oper group and the level attribute
 * in step with an OpServ level change, and changes the level in X3 only
 * once Keycloak confirmed.  x3 feature/keycloak-backend, Task 9.
 *
 * The bed's x3.conf has keycloak_writeback 1, keycloak_oper_group
 * /x3-opers, keycloak_oper_group_level unset (99: a level above 99 is in
 * the group) and keycloak_field_oslevel x3_opserv_level; the realm declares
 * x3_opserv_level editable by admins only.  keycloak_timeout is unset
 * (2500 ms).
 *
 * Every target here is a Keycloak user (kcAdmin.createUser) that gets its X3
 * handle (and its bound Keycloak id) by a first AUTH, as in Task 7.
 *
 * DISRUPTIVE: several cases pause the bed's Keycloak for a few seconds
 * (every SASL login on the bed stops meanwhile; resumed in a finally);
 * six edit the live /x3/data/x3.conf (keycloak_timeout 10000 in four;
 * keycloak_writeback 0; the oper group and level attribute keys emptied)
 * and REHASH X3, restored in afterEach.  Back up x3.db and x3.conf first.
 * Run it ALONE:
 *   IRC_HOST=localhost X3_KEYCLOAK_MODE=1 npm test -- src/services/x3-keycloak-oslevel.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { uniqueId } from '../helpers/index.js';
import { X3Client, createOperClient, NICKSERV_NICK, OPSERV_NICK } from '../helpers/x3-client.js';
import {
  KC_MODE, KC_REALM, kcAdmin, slotX3Client, pauseKeycloak, resumeKeycloak,
} from '../helpers/x3-keycloak.js';
import { run, isRunning } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const AUTHSERV = NICKSERV_NICK;
const OPSERV = OPSERV_NICK;
const RECOGNIZED = /I recognize you/i;

const GROUP = '/x3-opers';
const ATTR = 'x3_opserv_level';
const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';

const PENDING = /Updating the account server for (\S+)\.\.\./;
const LEVEL_SET = /OpServ level of (\S+) is now (\d+)\./;
const UNCONFIRMED = /The account server did not confirm the level change for (\S+); it may be partly made there\./;
const REFUSED = /The account server refused the level change for (\S+); check the account and its Keycloak binding/;
const STILL_FINISHING = /An earlier level change for (\S+) is still being finished by the account server/;
const KC_BUSY = /The account server is busy/;
const IN_PROGRESS = /A level change for (\S+) is already in progress/;
const IN_PROGRESS_SHARED = /A level change for the Keycloak user of (\S+) \(via (\S+)\) is already in progress\./;
const UNBOUND = /is not bound to a Keycloak user; only X3 was changed\./;
const UNBOUND_SAME = /is not bound to a Keycloak user, and its level is already \d+; nothing was changed\./;
const ACCESS_IS = /\(account (\S+)\) has (\d+) access\./;
const SET_LEVEL_LINE = /LEVEL:\s+\d+/;
/** Any line that ends a level change for the oper. */
const OUTCOME = new RegExp([LEVEL_SET, UNCONFIRMED, REFUSED, STILL_FINISHING, KC_BUSY, IN_PROGRESS,
  IN_PROGRESS_SHARED, ACCESS_IS, SET_LEVEL_LINE]
  .map((r) => r.source).join('|'));

const CONF = '/x3/data/x3.conf';
const CONF_BACKUP = '/x3/data/x3.conf.task9-test-backup';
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

/** Lines of X3's everything.log containing `text` (fixed string). */
function x3LogWith(text: string): string[] {
  return run('docker', ['exec', 'x3', 'sh', '-c', 'grep -aF -- "$1" /x3/data/everything.log || true', 'sh', text])
    .split('\n').filter((l) => l.length > 0);
}

/** The compact (22-character base64url) form of a Keycloak UUID, as X3 stores it. */
function compactId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

/** Strip IRC formatting (bold etc.). */
const plain = (s: string): string => s.replace(/[\x00-\x1f]/g, '');

/** O3's notices to this client from line index `mark` on, formatting stripped. */
function opservSince(c: X3Client, mark: number): string[] {
  return c.allLines.slice(mark)
    .filter((l) => / NOTICE /.test(l) && l.toLowerCase().startsWith(`:${OPSERV.toLowerCase()}!`))
    .map(plain);
}

/** AuthServ's notices to this client from line index `mark` on. */
function authservSince(c: X3Client, mark: number): string[] {
  return c.allLines.slice(mark)
    .filter((l) => / NOTICE /.test(l) && l.toLowerCase().startsWith(`:${AUTHSERV.toLowerCase()}!`))
    .map(plain);
}

/** Waits until a line from `from` after `mark` matches re; the lines so far. */
async function waitFor(c: X3Client, from: (c: X3Client, m: number) => string[], mark: number,
                       re: RegExp, ms: number): Promise<string[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const lines = from(c, mark);
    if (lines.some((l) => re.test(l)) || Date.now() >= deadline) return lines;
    await sleep(100);
  }
}

interface Acct { name: string; password: string; id: string }

describe.skipIf(!KC_MODE)('X3 Keycloak-mode OpServ level', () => {
  let oper: X3Client;
  const accounts: Acct[] = [];
  const clients: { close(): void }[] = [];
  const track = <T extends { close(): void }>(c: T): T => { clients.push(c); return c; };

  async function accountInfo(name: string): Promise<string> {
    return plain((await oper.serviceCmd(AUTHSERV, `ACCOUNTINFO *${name}`)).join('\n'));
  }

  /** The OpServ level ACCOUNTINFO shows (0 when it shows none). */
  async function x3Level(name: string): Promise<number> {
    const m = (await accountInfo(name)).match(/Opserv level: (\d+)/i);
    return m ? Number(m[1]) : 0;
  }

  /** A Keycloak user with its X3 handle, made and bound by a first AUTH. */
  async function makeBound(opts: { email?: string } = {}): Promise<Acct> {
    const name = `kco${uniqueId()}`;
    const password = `Kc${uniqueId()}!a`;
    const id = await kcAdmin.createUser({ username: name, password, email: opts.email });
    const a = { name, password, id };
    accounts.push(a);
    const c = track(await slotX3Client());
    const out = (await c.serviceCmd(AUTHSERV, `AUTH ${name} ${password}`, 10000)).join('\n');
    expect(out, `first AUTH of ${name}`).toMatch(RECOGNIZED);
    expect(await accountInfo(name)).toMatch(/Keycloak ID: \S+/);
    c.close();
    return a;
  }

  /**
   * O3 ACCESS *name level, by `who` (the oper by default); waits up to ms
   * for a line that ends the change and returns O3's lines since the
   * command (all of them, after a further 700 ms of quiet).
   */
  async function access(name: string, level: number, who: X3Client = oper, ms = 8000): Promise<string[]> {
    const mark = who.allLines.length;
    await who.serviceCmd(OPSERV, `ACCESS *${name} ${level}`);
    await waitFor(who, opservSince, mark, OUTCOME, ms);
    await sleep(700);
    return opservSince(who, mark);
  }

  async function attr(id: string): Promise<string[] | undefined> {
    return (await kcAdmin.getUser(id)).attributes?.[ATTR];
  }

  async function rehash(): Promise<void> {
    const out = (await oper.serviceCmd(OPSERV, 'REHASH')).join('\n');
    expect(out, 'O3 REHASH').toMatch(/Completed rehash/i);
  }

  /**
   * keycloak_timeout 10000 (conf edit + REHASH; restored in afterEach), for
   * the cases that need a second command to reach X3 while the first change
   * is still pending: the oper's commands go through the hub, whose flood
   * lag can hold one for a couple of seconds late in the file -- longer
   * than the bed's 2.5 s deadline.
   */
  async function longDeadline(): Promise<void> {
    editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "keycloak_timeout" "10000";`));
    await rehash();
  }

  beforeAll(async () => {
    oper = await createOperClient();
    const god = (await oper.serviceCmd(OPSERV, 'GOD ON')).join('\n');
    expect(god).toMatch(/Security override has been enabled|already/i);
  }, 60_000);

  afterEach(async () => {
    for (const c of clients) { try { c.close(); } catch { /* */ } }
    clients.length = 0;
    await resumeKeycloak();     // unpaused if paused
    if (restoreConf()) await rehash();
    // A change still in flight would refuse the reset below: let it end.
    await sleep(1000);
    for (const a of accounts) {
      try { await access(a.name, 0); } catch { /* */ }
      try { await kcAdmin.removeFromGroup(a.id, GROUP); } catch { /* */ }
      try { await oper.serviceCmd(AUTHSERV, `OUNREGISTER *${a.name} FORCE`); } catch { /* */ }
      try { await kcAdmin.deleteUser(a.id); } catch { /* */ }
    }
    accounts.length = 0;
  }, 120_000);

  afterAll(async () => {
    await resumeKeycloak();
    try { if (restoreConf() && oper) await rehash(); } catch { /* reported by afterEach */ }
    try { oper?.close(); } catch { /* */ }
  }, 90_000);

  it('raising a level above 99 adds the account to the oper group and writes the attribute', async () => {
    const a = await makeBound();
    const out = await access(a.name, 200);
    expect(out.join('\n')).toMatch(PENDING);
    expect(out.join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 200\\.`));
    // Exactly one outcome: no "has N access" line besides it.
    expect(out.filter((l) => OUTCOME.test(l))).toHaveLength(1);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(true);
    expect(await attr(a.id)).toEqual(['200']);
    expect(await x3Level(a.name)).toBe(200);
    // The command is in O3's audit log (modcmd logs a command that returns 1).
    expect(x3LogWith(`ACCESS *${a.name} 200`).filter((l) => l.includes('(O3:)')),
      'audit line for ACCESS').toHaveLength(1);
    // The same level again puts a drifted Keycloak back in step.
    await kcAdmin.removeFromGroup(a.id, GROUP);
    const again = await access(a.name, 200);
    expect(again.join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 200\\.`));
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(true);
    expect(x3LogWith(`re-synced oper level 200 of account ${a.name} `)).toHaveLength(1);
  });

  it('99 is not in the oper group, 100 is', async () => {
    const a = await makeBound();
    expect((await access(a.name, 99)).join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 99\\.`));
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toEqual(['99']);
    expect((await access(a.name, 100)).join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 100\\.`));
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(true);
    expect(await attr(a.id)).toEqual(['100']);
  });

  it('lowering it to 50 removes the membership and keeps the number', async () => {
    const a = await makeBound();
    expect((await access(a.name, 200)).join('\n')).toMatch(LEVEL_SET);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(true);
    const out = await access(a.name, 50);
    expect(out.join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 50\\.`));
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toEqual(['50']);
    expect(await x3Level(a.name)).toBe(50);
  });

  it('setting it to 0 removes the attribute', async () => {
    const a = await makeBound();
    expect((await access(a.name, 200)).join('\n')).toMatch(LEVEL_SET);
    const out = await access(a.name, 0);
    expect(out.join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 0\\.`));
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toBeUndefined();
    expect(await x3Level(a.name)).toBe(0);
  });

  it('OSET LEVEL goes the same way and gives one outcome', async () => {
    const a = await makeBound();
    const mark = oper.allLines.length;
    await oper.serviceCmd(AUTHSERV, `OSET *${a.name} LEVEL 120`);
    const lines = await waitFor(oper, authservSince, mark, LEVEL_SET, 8000);
    await sleep(700);
    const all = authservSince(oper, mark);
    expect(lines.join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 120\\.`));
    expect(all.join('\n')).toMatch(PENDING);
    // No "LEVEL: 0" line (the old level) besides the outcome.
    expect(all.filter((l) => OUTCOME.test(l))).toHaveLength(1);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(true);
    expect(await attr(a.id)).toEqual(['120']);
    expect(await x3Level(a.name)).toBe(120);
    expect(x3LogWith(`OSET *${a.name} LEVEL 120`).filter((l) => l.includes(`(${AUTHSERV}:)`)),
      'audit line for OSET LEVEL').toHaveLength(1);
  });

  it('with Keycloak paused the level does not change', async () => {
    const a = await makeBound();
    expect((await access(a.name, 100)).join('\n')).toMatch(LEVEL_SET);
    expect(await attr(a.id)).toEqual(['100']);
    await pauseKeycloak();
    let out: string[];
    try {
      out = await access(a.name, 300);
    } finally {
      await resumeKeycloak();
    }
    expect(out.join('\n')).toMatch(PENDING);
    expect(out.find((l) => UNCONFIRMED.test(l))).toContain(a.name);
    expect(out.filter((l) => OUTCOME.test(l))).toHaveLength(1);
    expect(await x3Level(a.name)).toBe(100);
    // Keycloak may still carry out the step it held, but no later step is
    // sent after the deadline: the attribute keeps the old number.
    await sleep(3000);
    expect(await attr(a.id)).toEqual(['100']);
    expect(await x3Level(a.name)).toBe(100);
  }, 60_000);

  it('a second level change for the same account while one is in flight is refused at once', async () => {
    await longDeadline();
    const a = await makeBound();
    await pauseKeycloak();
    let first: string[] = [];
    let second: string[] = [];
    const mark = oper.allLines.length;
    try {
      await oper.serviceCmd(OPSERV, `ACCESS *${a.name} 200`);
      second = plain((await oper.serviceCmd(OPSERV, `ACCESS *${a.name} 300`)).join('\n')).split('\n');
      first = await waitFor(oper, opservSince, mark, UNCONFIRMED, 15000);
      await sleep(700);
    } finally {
      await resumeKeycloak();
    }
    expect(second.join('\n'), `second ACCESS got: ${second.join(' | ')}`).toMatch(new RegExp(`A level change for ${a.name} is already in progress`));
    // The refusal shows no level line.
    expect(second.join('\n')).not.toMatch(ACCESS_IS);
    const all = opservSince(oper, mark);
    // At once: before the first change's outcome (its 10 s deadline).
    expect(all.findIndex((l) => IN_PROGRESS.test(l)), 'refusal before the first outcome')
      .toBeLessThan(all.findIndex((l) => UNCONFIRMED.test(l)));
    expect(all.filter((l) => PENDING.test(l))).toHaveLength(1);
    expect(all.filter((l) => UNCONFIRMED.test(l))).toHaveLength(1);
    expect(all.filter((l) => LEVEL_SET.test(l))).toHaveLength(0);
    expect(first.join('\n')).toMatch(UNCONFIRMED);
    expect(await x3Level(a.name)).toBe(0);
    // A promotion writes the attribute first and adds the group last: the
    // request a paused Keycloak held (and carries out once resumed) was the
    // read before the attribute write, so the group was not added, nor the
    // attribute written, and X3 and the group agree.
    await sleep(3000);
    expect(await kcAdmin.isInGroup(a.id, GROUP), 'group not added ahead of X3').toBe(false);
    expect(await attr(a.id)).toBeUndefined();
    expect(await x3Level(a.name)).toBe(0);
  }, 90_000);

  it('a retry right after a change timed out, while its request is still out, is told so', async () => {
    // Twenty logins with Keycloak paused hold libcurl's 16 connections to
    // it, so the level change's request waits in libcurl's queue and is
    // still out (its clock started late) after the seam's deadline answered
    // the change: the seam keeps refusing a second change for that user.
    await longDeadline();
    const a = await makeBound();
    const cs = await Promise.all(Array.from({ length: 20 }, () => slotX3Client().then(track)));
    let first: string[] = [];
    let retry = '';
    const mark = oper.allLines.length;
    await pauseKeycloak();
    try {
      for (const c of cs) c.send(`PRIVMSG ${AUTHSERV} :AUTH ${a.name} ${a.password}`);
      await sleep(300);
      await oper.serviceCmd(OPSERV, `ACCESS *${a.name} 200`);
      first = await waitFor(oper, opservSince, mark, UNCONFIRMED, 15000);
      retry = plain((await oper.serviceCmd(OPSERV, `ACCESS *${a.name} 300`)).join('\n'));
    } finally {
      await resumeKeycloak();
    }
    expect(first.join('\n')).toMatch(UNCONFIRMED);
    expect(retry).toMatch(new RegExp(`An earlier level change for ${a.name} is still being finished by the account server; try again in a moment\\.`));
    expect(retry).not.toMatch(PENDING);
    expect(retry).not.toMatch(ACCESS_IS);
    expect(await x3Level(a.name)).toBe(0);
    // Once the earlier request is over, the change goes through.
    await sleep(3000);
    expect((await access(a.name, 300)).join('\n')).toMatch(new RegExp(`OpServ level of ${a.name} is now 300\\.`));
  }, 120_000);

  it('two handles bound to one Keycloak user share the in-flight lock', async () => {
    await longDeadline();
    const A = await makeBound();
    const B = await makeBound();
    const rebound = plain((await oper.serviceCmd(AUTHSERV, `REBIND *${B.name} ${compactId(A.id)}`)).join('\n'));
    expect(rebound).toMatch(/Keycloak id set/i);
    let second = '';
    let first: string[] = [];
    const mark = oper.allLines.length;
    await pauseKeycloak();
    try {
      await oper.serviceCmd(OPSERV, `ACCESS *${A.name} 200`);
      second = plain((await oper.serviceCmd(OPSERV, `ACCESS *${B.name} 300`)).join('\n'));
      first = await waitFor(oper, opservSince, mark, UNCONFIRMED, 15000);
    } finally {
      await resumeKeycloak();
    }
    expect(second, `second ACCESS got: ${second}`).toMatch(new RegExp(`A level change for the Keycloak user of ${B.name} \\(via ${A.name}\\) is already in progress\\.`));
    expect(second).not.toMatch(ACCESS_IS);
    expect(first.join('\n')).toMatch(UNCONFIRMED);
    expect(await x3Level(B.name)).toBe(0);
  }, 90_000);

  it('a handle bound to a Keycloak user that does not exist: the change is refused, nothing changes', async () => {
    const a = await makeBound();
    const ghost = compactId(randomUUID());
    expect(plain((await oper.serviceCmd(AUTHSERV, `REBIND *${a.name} ${ghost}`)).join('\n'))).toMatch(/Keycloak id set/i);
    const out = await access(a.name, 200);
    expect(out.join('\n')).toMatch(PENDING);
    expect(out.join('\n')).toMatch(new RegExp(`The account server refused the level change for ${a.name}; check the account and its Keycloak binding \\(REBIND\\)\\.`));
    expect(out.filter((l) => OUTCOME.test(l))).toHaveLength(1);
    expect(await x3Level(a.name)).toBe(0);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toBeUndefined();
  });

  it('with keycloak_writeback 0 a level change is X3\'s alone, as before', async () => {
    editConf((t) => t.replace('"keycloak_writeback" "1";', '"keycloak_writeback" "0";'));
    await rehash();
    const a = await makeBound();
    const out = await access(a.name, 150);
    expect(out.join('\n')).toMatch(new RegExp(`\\(account ${a.name}\\) has 150 access\\.`));
    expect(out.join('\n')).not.toMatch(PENDING);
    expect(out.join('\n')).not.toMatch(UNBOUND);
    expect(await x3Level(a.name)).toBe(150);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toBeUndefined();
  });

  it('with no oper group and no level attribute configured a level change is X3\'s alone, as before', async () => {
    editConf((t) => t
      .replace('"keycloak_oper_group" "/x3-opers";', '"keycloak_oper_group" "";')
      .replace('"keycloak_field_oslevel" "x3_opserv_level";', '"keycloak_field_oslevel" "";'));
    await rehash();
    const a = await makeBound();
    const out = await access(a.name, 150);
    expect(out.join('\n')).toMatch(new RegExp(`\\(account ${a.name}\\) has 150 access\\.`));
    expect(out.join('\n')).not.toMatch(PENDING);
    expect(out.join('\n')).not.toMatch(UNBOUND);
    expect(await x3Level(a.name)).toBe(150);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toBeUndefined();
  });

  it('an oper who quits while a change is pending: the level is applied and X3 stays up', async () => {
    // A deadline long enough for the pause below.
    await longDeadline();
    const a = await makeBound();
    const oper2 = track(await createOperClient());
    await pauseKeycloak();
    try {
      const out = plain((await oper2.serviceCmd(OPSERV, `ACCESS *${a.name} 200`)).join('\n'));
      expect(out).toMatch(PENDING);
      oper2.close();
      await sleep(1500);
    } finally {
      await resumeKeycloak();
    }
    const deadline = Date.now() + 15_000;
    let level = 0;
    while (Date.now() < deadline && (level = await x3Level(a.name)) !== 200) await sleep(500);
    expect(level).toBe(200);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(true);
    expect(await attr(a.id)).toEqual(['200']);
    expect(isRunning('x3'), 'X3 is still running').toBe(true);
    expect((await oper.serviceCmd(OPSERV, `ACCESS *${a.name}`)).join('\n')).toMatch(/has 200 access/);
  }, 90_000);

  it('a user cannot change their own level attribute', async () => {
    const a = await makeBound({ email: `ox-${uniqueId()}@example.org` });
    expect((await access(a.name, 50)).join('\n')).toMatch(LEVEL_SET);
    expect(await attr(a.id)).toEqual(['50']);
    const tok = await kcAdmin.userToken(a.name, a.password);
    const rep = await kcAdmin.getUser(a.id);
    const res = await fetch(`${KC}/realms/${KC_REALM}/account`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: rep.username, email: rep.email, firstName: rep.firstName, lastName: rep.lastName,
        attributes: { ...(rep.attributes || {}), [ATTR]: ['900'] },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    expect(res.status, `account API answered ${res.status} ${body.slice(0, 300)}`).toBeGreaterThanOrEqual(400);
    expect(body).toContain('error-user-attribute-read-only');
    expect(await attr(a.id)).toEqual(['50']);
  });

  it('a handle with no Keycloak id gets its level in X3 only', async () => {
    const a = await makeBound();
    expect(plain((await oper.serviceCmd(AUTHSERV, `REBIND *${a.name} *`)).join('\n'))).toMatch(/binding cleared/i);
    expect(await accountInfo(a.name)).not.toMatch(/Keycloak ID: \S+/);
    const out = await access(a.name, 150);
    expect(out.join('\n')).toMatch(new RegExp(`Account ${a.name} ${UNBOUND.source}`));
    expect(out.join('\n')).toMatch(/has 150 access/);
    expect(out.join('\n')).not.toMatch(PENDING);
    expect(await x3Level(a.name)).toBe(150);
    expect(await kcAdmin.isInGroup(a.id, GROUP)).toBe(false);
    expect(await attr(a.id)).toBeUndefined();
    // The same level again: nothing changed, and the reply says so.
    const same = await access(a.name, 150);
    expect(same.join('\n')).toMatch(new RegExp(`Account ${a.name} ${UNBOUND_SAME.source}`));
    expect(same.join('\n')).not.toMatch(UNBOUND);
  });
});
