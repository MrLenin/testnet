/**
 * Separate metadata key limits per holder, and a subscription limit for
 * unauthenticated connections (metadata settings store, Part A; design
 * section 1 of .claude/para/projects/2026-11-25-metadata-settings-store-design.md).
 *
 *  - METADATA_MAX_KEYS caps a logged-in user's (an account's) own keys;
 *    METADATA_MAX_KEYS_CHANNEL a channel's; METADATA_MAX_KEYS_UNAUTH an
 *    unauthenticated user's.  The last two default to -1: they follow
 *    METADATA_MAX_KEYS.  Keys outside the cap (the IRCv3 registry's, the
 *    mode-synced ones) stay outside every cap.
 *  - Before registration a connection is an account once SASL has
 *    succeeded: what it may set then is the account's cap.
 *  - METADATA_MAX_SUBS_UNAUTH caps the subscriptions of a connection not
 *    logged in (-1: follows METADATA_MAX_SUBS).
 *  - draft/metadata-2's capability value keeps the logged-in figures:
 *    max-keys = METADATA_MAX_KEYS plus the 14 keys outside it (7 registry,
 *    7 mode-synced), max-subs = METADATA_MAX_SUBS.
 *
 * Settings are per server.  Only the hub's settings are changed (oper SET,
 * read back with GET); afterAll RESETs each one, whatever the cases did.
 * The leaf (nefarious2) stays at its defaults: the two-server cases write
 * on one server and read on the other while the two servers' caps differ.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, getKeycloakAdminToken,
  authenticateSaslPlain, type ServerConfig,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const PASSWORD = 'Mdsplit!2026x';
const CAPS = ['batch', 'message-tags', 'draft/metadata-2'];

/** The defaults afterAll's RESET must bring back (ircd_features.c). */
const DEFAULTS: Record<string, string> = {
  METADATA_MAX_KEYS: '20',
  METADATA_MAX_KEYS_CHANNEL: '-1',
  METADATA_MAX_KEYS_UNAUTH: '-1',
  METADATA_MAX_SUBS: '50',
  METADATA_MAX_SUBS_UNAUTH: '-1',
};

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const clients: RawSocketClient[] = [];
const created: string[] = [];   // Keycloak users afterAll deletes

const track = (c: RawSocketClient): RawSocketClient => { clients.push(c); return c; };

/* ------------------------------------------------------------------ */
/* Keycloak                                                            */
/* ------------------------------------------------------------------ */

async function kcAdmin(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getKeycloakAdminToken();
  return fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}

async function kcCreateUser(username: string, password: string): Promise<void> {
  const res = await kcAdmin('/users', {
    method: 'POST',
    body: JSON.stringify({
      username, enabled: true, emailVerified: true, email: `${username}@example.com`,
      credentials: [{ type: 'password', value: password, temporary: false }],
    }),
  });
  if (!res.ok && res.status !== 409) throw new Error(`create ${username}: ${res.status} ${await res.text()}`);
  created.push(username);
}

async function kcDeleteUser(username: string): Promise<void> {
  const res = await kcAdmin(`/users?username=${encodeURIComponent(username)}&exact=true`);
  if (!res.ok) return;
  const users: Array<{ id: string }> = await res.json();
  for (const u of users) await kcAdmin(`/users/${u.id}`, { method: 'DELETE' });
}

afterAll(async () => {
  for (const c of clients) {
    try { c.send('QUIT'); } catch { /* gone */ }
    try { c.close(); } catch { /* gone */ }
  }
  for (const a of created) {
    try { await kcDeleteUser(a); } catch (e) { console.warn(`[cleanup] ${a}: ${e}`); }
  }
});

/* ------------------------------------------------------------------ */
/* Settings (hub only)                                                 */
/* ------------------------------------------------------------------ */

/** A fresh IRC oper on the hub (a fresh one each time: the bed fake-lags
 * an oper's lines, and a kept one carries that lag into the next use). */
async function hubOper(): Promise<RawSocketClient> {
  const c = track(await createClientOnServer(PRIMARY_SERVER));
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('msop'));
  await c.waitForNumeric('001', 15000);
  await sleep(300);
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 20000);
  return c;
}

/** The setting's value, as GET reports it (284). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.send(`GET ${name}`);
  const r = await op.waitForParsedLine(
    m => m.command === '284' && m.raw.includes(`value of ${name}: `), 10000);
  return r.raw.slice(r.raw.indexOf(`value of ${name}: `) + `value of ${name}: `.length).trim();
}

/** The hub's settings for one describe block: each SET/RESET is read back,
 * and restore() RESETs every one touched. */
function hubSettings() {
  const touched = new Set<string>();
  let op: RawSocketClient | null = null;

  return {
    async set(name: string, value: number): Promise<void> {
      op ??= await hubOper();
      touched.add(name);
      op.send(`SET ${name} ${value}`);
      expect(await getFeature(op, name), `setup: SET ${name} ${value}`).toBe(String(value));
    },
    async reset(name: string): Promise<void> {
      op ??= await hubOper();
      touched.add(name);
      op.send(`RESET ${name}`);
      expect(await getFeature(op, name), `setup: RESET ${name}`).toBe(DEFAULTS[name]);
    },
    async restore(): Promise<void> {
      if (touched.size === 0) return;
      const o = await hubOper();   // the setup oper may be gone
      // Every RESET goes out before any is checked: a failed check must
      // not leave a later setting changed on the shared bed.
      for (const name of touched) o.send(`RESET ${name}`);
      for (const name of touched)
        expect(await getFeature(o, name), `restore: RESET ${name}`).toBe(DEFAULTS[name]);
      o.send('QUIT');
    },
  };
}

/* ------------------------------------------------------------------ */
/* Clients                                                             */
/* ------------------------------------------------------------------ */

/** An unauthenticated, metadata-aware client (on the hub unless @a server
 * says otherwise). */
async function metaClient(prefix: string, server: ServerConfig = PRIMARY_SERVER):
    Promise<{ c: RawSocketClient; nick: string }> {
  const c = track(await createClientOnServer(server));
  await c.capLs();
  await c.capReq(CAPS);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await c.waitForNumeric(['376', '422'], 15000);
  await sleep(300);
  return { c, nick };
}

/** A logged-in, metadata-aware client on the hub: a fresh account made by
 * REGISTER (draft/account-registration), no bouncer hold. */
async function accountClient(prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
  const acct = `testmsl${uniqueId()}`.slice(0, 15);
  const c = track(await createClientOnServer(PRIMARY_SERVER));
  await c.capLs();
  await c.capReq(['draft/account-registration', ...CAPS]);
  c.send(`REGISTER ${acct} * ${PASSWORD}`);
  await c.waitForParsedLine(m => m.command === 'REGISTER' && m.params[0] === 'SUCCESS', 15000);
  created.push(acct);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await c.waitForNumeric(['376', '422'], 15000);
  await sleep(300);
  await bouncerDisableHold(c);
  return { c, nick };
}

/** One SET on @a target, its 761 or FAIL; a RATE_LIMITED FAIL is pacing,
 * retried. */
async function setKey(c: RawSocketClient, target: string, key: string, value: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    c.send(`METADATA ${target} SET ${key} :${value}`);
    const r = await c.waitForParsedLine(
      m => (m.command === 'FAIL' && m.params[0] === 'METADATA') ||
           (m.command === '761' && m.params[2] === key),
      5000);
    if (r.command === 'FAIL' && r.raw.includes('RATE_LIMITED')) {
      await sleep(1100);
      continue;
    }
    return r.raw;
  }
  throw new Error(`still RATE_LIMITED: ${key}`);
}

/** Sets @a n custom keys `${prefix}1..n` on @a target, each must be 761;
 * then the next one must be refused with LIMIT_REACHED. */
async function fillThenRefused(c: RawSocketClient, target: string, prefix: string, n: number): Promise<void> {
  for (let i = 1; i <= n; i++)
    expect(await setKey(c, target, `${prefix}${i}`, `v${i}`), `${target} ${prefix}${i}`).toMatch(/ 761 /);
  expect(await setKey(c, target, `${prefix}${n + 1}`, 'x'), `${target} ${prefix}${n + 1}`)
    .toMatch(new RegExp(`FAIL METADATA LIMIT_REACHED ${esc(prefix)}${n + 1} `));
}

/** A channel @a c created (and so is op on). */
async function createChannel(c: RawSocketClient): Promise<string> {
  const chan = uniqueChannel('msl');
  c.send(`JOIN ${chan}`);
  await c.waitForNumeric('366', 10000);
  await sleep(300);
  return chan;
}

/** The keys of @a keys that @a c's server holds for @a target (761), asked
 * until all are there or @a ms passes. */
async function heldKeys(c: RawSocketClient, target: string, keys: string[], ms: number): Promise<string[]> {
  const deadline = Date.now() + ms;
  let held: string[] = [];
  while (Date.now() < deadline) {
    held = [];
    for (const k of keys) {
      c.send(`METADATA ${target} GET ${k}`);
      const r = await c.waitForParsedLine(
        m => (m.command === '761' || m.command === '766') &&
             m.params[1]?.toLowerCase() === target.toLowerCase() && m.params[2] === k,
        5000);
      if (r.command === '761') held.push(k);
      await sleep(150);   /* the rate limit */
    }
    if (held.length === keys.length) return held;
    await sleep(500);
  }
  return held;
}

/** The registration metadata batch for @a nick: its rows, key -> value
 * (draft/persistence/* left out: the server's). */
function burstKeys(c: RawSocketClient, nick: string): Record<string, string> | null {
  const lines = c.allLines;
  const start = lines.findIndex(l => new RegExp(` BATCH \\+\\S+ metadata ${esc(nick)}$`, 'i').test(l));
  if (start < 0) return null;
  const ref = / BATCH \+(\S+) /.exec(lines[start])![1];
  const out: Record<string, string> = {};
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].endsWith(` BATCH -${ref}`)) break;
    const m = / METADATA \S+ (\S+) (\S+) :(.*)$/.exec(lines[i]);
    if (m && !m[1].startsWith('draft/persistence/')) out[m[1]] = m[3];
  }
  return out;
}

/** The lines of the leaf's log (its container's stdout) since @a since that
 * say a row from a peer exceeded the leaf's METADATA limits. */
function leafLimitLog(since: string): string[] {
  try {
    return execFileSync('sh', ['-c',
      `docker logs --since '${since}' nefarious2 2>&1 | grep -F "exceeds this server's METADATA limits"`],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
  } catch {
    return [];   // grep found nothing
  }
}

/* ------------------------------------------------------------------ */
/* Cases                                                               */
/* ------------------------------------------------------------------ */

describe('metadata split limits: separate caps', () => {
  const s = hubSettings();

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS', 5);
    await s.set('METADATA_MAX_KEYS_CHANNEL', 2);
    await s.set('METADATA_MAX_KEYS_UNAUTH', 1);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  it('a logged-in user takes METADATA_MAX_KEYS (5)', async () => {
    const { c } = await accountClient('msla');
    await fillThenRefused(c, '*', 'k', 5);
  }, 60000);

  it('an unauthenticated user takes METADATA_MAX_KEYS_UNAUTH (1)', async () => {
    const { c } = await metaClient('mslu');
    await fillThenRefused(c, '*', 'k', 1);
  }, 30000);

  it('a channel takes METADATA_MAX_KEYS_CHANNEL (2), whatever its creator\'s own cap', async () => {
    // The creator is unauthenticated (its own cap is 1): the channel's cap
    // is the channel's.
    const { c } = await metaClient('mslc');
    const chan = await createChannel(c);
    await fillThenRefused(c, chan, 'c', 2);
  }, 30000);

  it('capability value: max-keys is the logged-in figure, 5 + 7 registry + 7 mode-synced', async () => {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    const caps = await c.capLs();
    expect(caps.get('draft/metadata-2') ?? '').toMatch(/(^|,)max-keys=19(,|$)/);
  }, 15000);
});

describe('metadata split limits: unset follows', () => {
  const s = hubSettings();

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS', 3);
    await s.reset('METADATA_MAX_KEYS_CHANNEL');
    await s.reset('METADATA_MAX_KEYS_UNAUTH');
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  it('an unauthenticated user takes 3 keys, refuses the 4th', async () => {
    const { c } = await metaClient('mslf');
    await fillThenRefused(c, '*', 'k', 3);
  }, 30000);

  it('a channel takes 3 keys, refuses the 4th', async () => {
    const { c } = await metaClient('mslg');
    const chan = await createChannel(c);
    await fillThenRefused(c, chan, 'c', 3);
  }, 30000);
});

describe('metadata split limits: unauthenticated cap 0', () => {
  const s = hubSettings();

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS_UNAUTH', 0);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  it('a registry key stands outside the cap; a custom key is refused', async () => {
    const { c } = await metaClient('mslz');
    expect(await setKey(c, '*', 'avatar', 'x')).toMatch(/ 761 /);
    expect(await setKey(c, '*', 'example/k', 'x')).toMatch(/FAIL METADATA LIMIT_REACHED example\/k /);
  }, 30000);
});

describe('metadata split limits: between two servers with different caps', () => {
  // The hub's unauthenticated and channel caps are lowered; the leaf keeps
  // its defaults (20 each).  A row from another server applies past this
  // server's own cap, up to the ceiling of its target's holder (4 x the
  // holder's cap, never under 80): the leaf's keys still reach the hub.
  const s = hubSettings();
  const KEYS = ['xk1', 'xk2', 'xk3'];

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS_UNAUTH', 0);
    await s.set('METADATA_MAX_KEYS_CHANNEL', 1);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  it('control: the hub holds its own unauthenticated user to 0 keys and its own channel to 1', async () => {
    const { c } = await metaClient('mslx');
    expect(await setKey(c, '*', 'xk1', 'v')).toMatch(/FAIL METADATA LIMIT_REACHED xk1 /);
    const chan = await createChannel(c);
    await fillThenRefused(c, chan, 'xc', 1);
  }, 30000);

  it('a leaf unauthenticated user\'s keys, past the hub\'s cap of 0, are readable on the hub', async () => {
    const { c, nick } = await metaClient('msly', SECONDARY_SERVER);
    for (const k of KEYS) expect(await setKey(c, '*', k, `v-${k}`), `leaf ${k}`).toMatch(/ 761 /);
    const { c: viewer } = await metaClient('mslv');
    expect(await heldKeys(viewer, nick, KEYS, 10000)).toEqual(KEYS);
  }, 60000);

  it('a leaf channel\'s keys, past the hub\'s cap of 1, are readable on the hub', async () => {
    const { c } = await metaClient('mslw', SECONDARY_SERVER);
    const chan = await createChannel(c);
    for (const k of KEYS) expect(await setKey(c, chan, k, `v-${k}`), `leaf ${chan} ${k}`).toMatch(/ 761 /);
    const { c: viewer } = await metaClient('mslv');
    expect(await heldKeys(viewer, chan, KEYS, 10000)).toEqual(KEYS);
  }, 60000);
});

describe('metadata split limits: a row refused at the receiver\'s ceiling', () => {
  // The hub's channel cap is raised to 100; the leaf's stays 20, so its
  // ceiling for a channel is 4 x 20 = 80.  A hub channel's 90 keys reach
  // the leaf, which applies 80 and refuses the rest; its log names the
  // holder's setting.  Ten ops set the keys at once, each under its own
  // fake lag.
  const s = hubSettings();
  const OPS = 10;
  const PER = 9;

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS_CHANNEL', 100);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  it('the leaf\'s log gives the ceiling as 4 x METADATA_MAX_KEYS_CHANNEL', async () => {
    const since = new Date(Date.now() - 2000).toISOString();
    const ops: RawSocketClient[] = [];
    const nicks: string[] = [];
    for (let i = 0; i < OPS; i++) {
      const { c, nick } = await metaClient('mslr');
      ops.push(c);
      nicks.push(nick);
    }
    const chan = await createChannel(ops[0]);
    for (const c of ops.slice(1)) {
      c.send(`JOIN ${chan}`);
      await c.waitForNumeric('366', 10000);
    }
    for (let i = 1; i < OPS; i += 6) {
      const batch = nicks.slice(i, i + 6);
      ops[0].send(`MODE ${chan} +${'o'.repeat(batch.length)} ${batch.join(' ')}`);
      await ops[0].waitForParsedLine(
        m => m.command === 'MODE' && m.params[0]?.toLowerCase() === chan.toLowerCase() &&
             m.params.includes(batch[batch.length - 1]), 10000);
    }
    await Promise.all(ops.map(async (c, i) => {
      for (let j = 1; j <= PER; j++)
        expect(await setKey(c, chan, `r${i}k${j}`, 'v'), `hub ${chan} r${i}k${j}`).toMatch(/ 761 /);
    }));

    let lines: string[] = [];
    for (let t = 0; t < 20 && lines.length === 0; t++) {
      // The target as on the wire: the stamped channel form, %<channel>.
      lines = leafLimitLog(since).filter(l => l.includes(` %${chan}/`));
      if (lines.length === 0) await sleep(1000);
    }
    expect(lines.length, 'the leaf refused the rows past its ceiling').toBeGreaterThan(0);
    for (const l of lines)
      expect(l).toContain('(key count at the ceiling 80 (4 x METADATA_MAX_KEYS_CHANNEL 20, never under 80))');
  }, 180000);
});

describe('metadata split limits: login after registration', () => {
  const s = hubSettings();

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS_UNAUTH', 1);
    await s.set('METADATA_MAX_KEYS', 5);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  it('an unauthenticated user at its cap of 1 logs in by SASL, then holds the account\'s 5', async () => {
    const acct = `testmsl${uniqueId()}`.slice(0, 15);
    await kcCreateUser(acct, PASSWORD);
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    await c.capLs();
    const r = await c.capReq([...CAPS, 'sasl']);
    expect(r.nak, 'CAP REQ').toEqual([]);
    c.capEnd();
    c.register(uniqueNick('msln'));
    await c.waitForNumeric('001', 15000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(300);
    await fillThenRefused(c, '*', 'k', 1);

    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN after registration ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    await sleep(500);
    await bouncerDisableHold(c);
    // Its keys are now the account's rows (none: a fresh account), its cap
    // the account's.
    await fillThenRefused(c, '*', 'a', 5);
  }, 90000);
});

describe('metadata split limits: before registration', () => {
  const s = hubSettings();

  beforeAll(async () => {
    await s.set('METADATA_MAX_KEYS_UNAUTH', 1);
    await s.set('METADATA_MAX_KEYS', 5);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  /** CAP negotiation, `before` (SASL, SETs) before CAP END, then
   * registration; resolves once the MOTD is through. */
  async function register(before: (c: RawSocketClient) => Promise<void>, sasl: boolean):
      Promise<{ c: RawSocketClient; nick: string }> {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    await c.capLs();
    const r = await c.capReq([...CAPS, ...(sasl ? ['sasl'] : [])]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    await before(c);
    c.capEnd();
    const nick = uniqueNick('mslb');
    c.register(nick);
    const welcome = await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    return { c, nick: welcome.params[0] || nick };
  }

  it('without SASL: k1 is kept, k2 refused once; the burst holds k1 only', async () => {
    const { c, nick } = await register(async c => {
      expect(await setKey(c, '*', 'k1', 'v1')).toMatch(/ 761 /);
      expect(await setKey(c, '*', 'k2', 'v2')).toMatch(/FAIL METADATA LIMIT_REACHED k2 /);
    }, false);
    expect(burstKeys(c, nick), 'registration burst').toEqual({ k1: 'v1' });
    expect(c.allLines.filter(l => /FAIL METADATA LIMIT_REACHED k2 /.test(l))).toHaveLength(1);
  }, 60000);

  it('SASL PLAIN first: k1..k5 are the account\'s, the burst holds all five', async () => {
    const acct = `testmsl${uniqueId()}`.slice(0, 15);
    await kcCreateUser(acct, PASSWORD);
    const want: Record<string, string> = {};
    const { c, nick } = await register(async c => {
      const res = await authenticateSaslPlain(c, acct, PASSWORD);
      expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
      for (let i = 1; i <= 5; i++) {
        expect(await setKey(c, '*', `k${i}`, `v${i}`), `k${i}`).toMatch(/ 761 /);
        want[`k${i}`] = `v${i}`;
      }
    }, true);
    expect(burstKeys(c, nick), 'registration burst').toEqual(want);
    await bouncerDisableHold(c);
  }, 60000);
});

describe('metadata split limits: subscriptions', () => {
  const s = hubSettings();

  beforeAll(async () => {
    await s.set('METADATA_MAX_SUBS', 4);
    await s.set('METADATA_MAX_SUBS_UNAUTH', 2);
  }, 60000);

  afterAll(async () => { await s.restore(); }, 60000);

  /** The 770 keys and FAIL lines answering one SUB, read up to `until`. */
  async function sub(c: RawSocketClient, keys: string[], until: (m: { command: string; params: string[] }) => boolean):
      Promise<{ ok: string[]; fails: string[] }> {
    const start = c.allLines.length;
    c.send(`METADATA * SUB ${keys.join(' ')}`);
    await c.waitForParsedLine(m => until(m), 10000);
    const lines = c.allLines.slice(start);
    return {
      ok: lines.map(l => / 770 \S+ :?(\S+)$/.exec(l)?.[1]).filter((k): k is string => !!k),
      fails: lines.filter(l => / FAIL METADATA /.test(l)),
    };
  }

  it('capability value: max-subs is the logged-in figure (4), not METADATA_MAX_SUBS_UNAUTH (2)', async () => {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    const caps = await c.capLs();
    expect(caps.get('draft/metadata-2') ?? '').toMatch(/(^|,)max-subs=4(,|$)/);
  }, 15000);

  it('unauthenticated: SUB a b c -> 770 a, b; TOO_MANY_SUBS c', async () => {
    const { c } = await metaClient('msls');
    const r = await sub(c, ['a', 'b', 'c'],
      m => m.command === 'FAIL' || (m.command === '770' && m.params[m.params.length - 1] === 'c'));
    expect(r.ok).toEqual(['a', 'b']);
    expect(r.fails).toHaveLength(1);
    expect(r.fails[0]).toMatch(/FAIL METADATA TOO_MANY_SUBS c /);
  }, 30000);

  it('logged in: SUB a b c d -> 770 for all four', async () => {
    const { c } = await accountClient('msll');
    const r = await sub(c, ['a', 'b', 'c', 'd'],
      m => m.command === 'FAIL' || (m.command === '770' && m.params[m.params.length - 1] === 'd'));
    expect(r.fails).toEqual([]);
    expect(r.ok).toEqual(['a', 'b', 'c', 'd']);
  }, 60000);

  it('at the limit, a key already held is confirmed again: SUB a e -> 770 a; TOO_MANY_SUBS e', async () => {
    const { c } = await accountClient('mslh');
    const full = await sub(c, ['a', 'b', 'c', 'd'],
      m => m.command === 'FAIL' || (m.command === '770' && m.params[m.params.length - 1] === 'd'));
    expect(full.fails).toEqual([]);
    expect(full.ok).toEqual(['a', 'b', 'c', 'd']);
    const again = await sub(c, ['a', 'e'],
      m => m.command === 'FAIL' || (m.command === '770' && m.params[m.params.length - 1] === 'e'));
    expect(again.ok).toEqual(['a']);
    expect(again.fails).toHaveLength(1);
    expect(again.fails[0]).toMatch(/FAIL METADATA TOO_MANY_SUBS e /);
  }, 60000);

  it('before registration: unauthenticated SUB a b c -> 770 a, b; TOO_MANY_SUBS c; after SASL, SUB c d -> 770 c, d', async () => {
    const acct = `testmsl${uniqueId()}`.slice(0, 15);
    await kcCreateUser(acct, PASSWORD);
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    await c.capLs();
    const cr = await c.capReq([...CAPS, 'sasl']);
    expect(cr.nak, 'CAP REQ').toEqual([]);

    const before = await sub(c, ['a', 'b', 'c'],
      m => m.command === 'FAIL' || (m.command === '770' && m.params[m.params.length - 1] === 'c'));
    expect(before.ok).toEqual(['a', 'b']);
    expect(before.fails).toHaveLength(1);
    expect(before.fails[0]).toMatch(/FAIL METADATA TOO_MANY_SUBS c /);

    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    await c.waitForLine(/ 903 /, 10000).catch(() => '');   // the helper returns at the 900
    const after = await sub(c, ['c', 'd'],
      m => m.command === 'FAIL' || (m.command === '770' && m.params[m.params.length - 1] === 'd'));
    expect(after.fails).toEqual([]);
    expect(after.ok).toEqual(['c', 'd']);

    c.capEnd();
    c.register(uniqueNick('mslq'));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
  }, 60000);
});

describe('metadata split limits: a private key reaches only its owner', () => {
  /** A client of @a acct, logged in by SASL PLAIN, metadata-aware, on the hub. */
  async function saslClient(acct: string, prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    await c.capLs();
    const r = await c.capReq([...CAPS, 'sasl']);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    const nick = uniqueNick(prefix);
    c.register(nick);
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    return { c, nick };
  }

  const told = (c: RawSocketClient, key: string, from = 0): string[] =>
    c.allLines.slice(from).filter(l => new RegExp(` METADATA \\S+ ${esc(key)} `).test(l));

  it('the owner\'s other connection is told; a subscribed user sharing a channel is not', async () => {
    const acct = `testmsl${uniqueId()}`.slice(0, 15);
    await kcCreateUser(acct, PASSWORD);
    const one = await saslClient(acct, 'mslo');
    const two = await saslClient(acct, 'mslp');
    const { c: third } = await metaClient('mslt');

    const chan = uniqueChannel('mslp');
    for (const c of [one.c, third]) {
      c.send(`JOIN ${chan}`);
      await c.waitForNumeric('366', 10000);
    }
    for (const c of [one.c, two.c, third]) {
      c.send('METADATA * SUB p/k p/pub');
      await c.waitForParsedLine(m => m.command === '770' && m.params[m.params.length - 1] === 'p/pub', 10000);
    }
    await sleep(300);

    const mark = third.allLines.length;
    one.c.send('METADATA * SET p/k private :secret');
    await one.c.waitForParsedLine(m => m.command === '761' && m.params[2] === 'p/k', 10000);
    const heard = await two.c.waitForParsedLine(
      m => m.command === 'METADATA' && m.params[1] === 'p/k', 10000);
    expect(heard.raw).toMatch(/ METADATA \S+ p\/k private :secret$/);
    await sleep(2000);
    expect(told(third, 'p/k', mark), 'the third user, subscribed and in the channel').toEqual([]);

    // Control: the same third user does hear a public key of the same owner.
    one.c.send('METADATA * SET p/pub :open');
    await third.waitForParsedLine(m => m.command === 'METADATA' && m.params[1] === 'p/pub', 10000);
  }, 90000);
});
