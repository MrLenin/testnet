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
 * Settings are per server.  Every case here writes, subscribes and asks
 * CAP LS on the hub only, so only the hub's settings are changed (oper SET,
 * read back with GET); afterAll RESETs each one, whatever the cases did.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, getKeycloakAdminToken,
  authenticateSaslPlain,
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

/** An unauthenticated, metadata-aware client on the hub. */
async function metaClient(prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
  const c = track(await createClientOnServer(PRIMARY_SERVER));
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
