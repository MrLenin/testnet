/**
 * The metadata key cap is the writing server's (metadata audit 2026-11-23,
 * item 3; owner's rulings 2026-11-24).
 *
 *  - METADATA_MAX_KEYS counts a target's own keys only: mode-synced keys
 *    (umode.*, chathistory.nostorage, chathistory.pm), the IRCv3 registry's
 *    keys (user: avatar bot color display-name homepage pronouns status;
 *    channel: avatar display-name) and draft/persistence/ keys stand outside
 *    it.
 *  - draft/metadata-2's max-keys is "the maximum number of keys a client is
 *    allowed to set on its own nickname": the cap plus the keys outside it a
 *    client may set on itself (20 + 7 + 7 = 34 with the defaults).
 *  - A server applies a peer's row whatever its own cap says (a ceiling of
 *    4x the cap, never under 80, only stops a runaway peer).  Before, a
 *    server with a lower cap refused the rows past it for good, and no pull
 *    could repair that.
 *
 * The receive cases lower the leaf's cap at runtime (oper SET) and put it
 * back afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  uniqueId, uniqueNick, IRC_OPER, getKeycloakAdminToken, type ServerConfig,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const PASSWORD = 'hunter22xyz';
const MAX_KEYS = 20;
const LEAF_CAP = 2;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const clients: RawSocketClient[] = [];
const created: string[] = [];

async function kcDeleteUser(token: string, username: string): Promise<void> {
  const res = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}/users?username=${encodeURIComponent(username)}&exact=true`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return;
  const users: Array<{ id: string }> = await res.json();
  for (const u of users) {
    await fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}/users/${u.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  }
}

afterAll(async () => {
  for (const c of clients) {
    try { c.send('QUIT'); } catch { /* gone */ }
    try { c.close(); } catch { /* gone */ }
  }
  if (created.length) {
    const token = await getKeycloakAdminToken();
    for (const a of created) await kcDeleteUser(token, a);
  }
});

/** An unauthenticated client with metadata on @a server. */
async function metaClient(server: ServerConfig, prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createClientOnServer(server);
  clients.push(c);
  await c.capLs();
  await c.capReq(['batch', 'draft/metadata-2']);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  return { c, nick };
}

/** One SET, its 761 or FAIL; a RATE_LIMITED FAIL is pacing, retried. */
async function setKey(c: RawSocketClient, key: string, value: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    c.send(`METADATA * SET ${key} :${value}`);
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

describe('metadata key cap: what counts, and what max-keys says', () => {
  it('max-keys is the cap plus the keys outside it a client can set on itself', async () => {
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    const caps = await c.capLs();
    const v = caps.get('draft/metadata-2') ?? '';
    expect(v).toMatch(/(^|,)max-keys=34(,|$)/);
    expect(v).toMatch(/(^|,)max-value-bytes=300(,|$)/);
    expect(v).toMatch(/(^|,)max-subs=50(,|$)/);
    expect(v).toMatch(/(^|,)before-connect(,|$)/);
  });

  it('at the cap, a registry key and a mode key still apply; another custom key does not', async () => {
    const { c } = await metaClient(PRIMARY_SERVER, 'mkc');
    for (let i = 1; i <= MAX_KEYS; i++) {
      const r = await setKey(c, `capk${i}`, `v${i}`);
      expect(r, `custom key ${i}`).toMatch(/ 761 /);
    }
    expect(await setKey(c, 'capk21', 'x')).toMatch(/FAIL METADATA LIMIT_REACHED/);
    expect(await setKey(c, 'pronouns', 'they/them')).toMatch(/ 761 /);
    expect(await setKey(c, 'display-name', 'Someone')).toMatch(/ 761 /);
    expect(await setKey(c, 'umode.invisible', '1')).toMatch(/ 761 /);
    // Still at the cap for its own keys.
    expect(await setKey(c, 'capk22', 'x')).toMatch(/FAIL METADATA LIMIT_REACHED/);
  }, 90000);
});

describe('metadata key cap: a peer\'s row applies past this server\'s own cap', () => {
  let oper: RawSocketClient | null = null;

  beforeAll(async () => {
    oper = (await metaClient(SECONDARY_SERVER, 'mkop')).c;
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    oper.send(`SET METADATA_MAX_KEYS ${LEAF_CAP}`);
    await sleep(500);
  }, 30000);

  afterAll(async () => {
    try {
      oper?.send('RESET METADATA_MAX_KEYS');
      await sleep(500);
    } catch { /* gone */ }
  });

  it('the leaf\'s own client is held to the leaf\'s cap (the writing server\'s)', async () => {
    const { c } = await metaClient(SECONDARY_SERVER, 'mkl');
    for (let i = 1; i <= LEAF_CAP; i++)
      expect(await setKey(c, `lk${i}`, 'v')).toMatch(/ 761 /);
    expect(await setKey(c, `lk${LEAF_CAP + 1}`, 'v')).toMatch(/FAIL METADATA LIMIT_REACHED/);
  }, 30000);

  it('a hub user\'s keys past the leaf\'s cap reach the leaf (nick form)', async () => {
    const { c, nick } = await metaClient(PRIMARY_SERVER, 'mkh');
    const keys = ['rk1', 'rk2', 'rk3', 'rk4', 'rk5'];
    for (const k of keys) expect(await setKey(c, k, `v-${k}`)).toMatch(/ 761 /);
    const { c: viewer } = await metaClient(SECONDARY_SERVER, 'mkv');
    expect(await heldKeys(viewer, nick, keys, 10000)).toEqual(keys);
  }, 60000);

  it('a logged-in account\'s stamped rows past the leaf\'s cap reach the leaf', async () => {
    const acct = `mkc${uniqueId()}`.slice(0, 15);
    const nick = uniqueNick('mka');
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    await c.capLs();
    await c.capReq(['draft/account-registration', 'batch', 'draft/metadata-2']);
    c.send(`REGISTER ${acct} * ${PASSWORD}`);
    await c.waitForParsedLine(m => m.command === 'REGISTER' && m.params[0] === 'SUCCESS', 15000);
    created.push(acct);
    c.capEnd();
    c.register(nick);
    await c.waitForNumeric('001', 15000);
    await bouncerDisableHold(c);

    const keys = ['ak1', 'ak2', 'ak3', 'ak4', 'ak5'];
    for (const k of keys) expect(await setKey(c, k, `v-${k}`)).toMatch(/ 761 /);
    const { c: viewer } = await metaClient(SECONDARY_SERVER, 'mkw');
    expect(await heldKeys(viewer, nick, keys, 10000)).toEqual(keys);
  }, 60000);
});
