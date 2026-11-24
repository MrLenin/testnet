/**
 * A link burst carries an account's metadata as the store holds it, and
 * nothing else (metadata audit 2026-11-23, item 2).
 *
 * The burst (s_serv.c) walks each logged-in user's in-memory metadata and
 * sends every key as a stamped account row (`MD =<account> <stamp> <key> ...`).
 * A key in memory with NO stored row was sent at stamp 0.0.0, and a peer
 * with no row takes any row, stores it and relays it.  The one such key in
 * normal operation is a mode-synced key a connection class gives by default
 * (`usermode = "+i"` -> `umode.invisible`): register_user applies the class
 * modes after loading the account, before SetUser, so they are noted in
 * memory only (metadata_mode_sync_restore: "no row: the connection keeps
 * its class default").  Every relink then turned the class defaults of
 * every logged-in account into a stored preference on every server.
 *
 * The hub has a bed-only class `UmodeDefault` (data/ircd.conf) with
 * `usermode = "+i"`, for connections on its port 7000 (not mapped to the
 * host; reached at the hub's container address).  A brand-new
 * account (REGISTER before registration ends, so no row of it exists
 * anywhere) connects in it; the fake P10 leaf (helpers/fake-server.ts,
 * linked IRCv3-aware) then reads the hub's burst.
 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, getKeycloakAdminToken, type ServerConfig,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const PASSWORD = 'hunter22xyz';

/** The hub's port 7000, in the class with default +i (data/ircd.conf). */
const HUB_PLUS_I: ServerConfig = {
  ...PRIMARY_SERVER,
  host: process.env.HUB_CONTAINER_IP ?? '172.29.0.2',
  port: 7000,
};

/** Accounts this file created in Keycloak: REGISTER-created accounts never
 * reach X3's cleanup sweep, so the file deletes its own. */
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
  if (created.length === 0) return;
  const token = await getKeycloakAdminToken();
  for (const a of created) await kcDeleteUser(token, a);
});

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** A brand-new account, registered before connection registration ends,
 * on a hub connection in the class whose default modes include +i. */
async function newAccountInPlusIClass(): Promise<{ c: RawSocketClient; acct: string; nick: string }> {
  const acct = `umd${uniqueId()}`.slice(0, 15);
  const nick = uniqueNick('umd');
  const c = await createClientOnServer(HUB_PLUS_I);
  await c.capLs();
  await c.capReq(['draft/account-registration', 'batch', 'draft/metadata-2']);
  c.send(`REGISTER ${acct} * ${PASSWORD}`);
  await c.waitForParsedLine(m => m.command === 'REGISTER' && m.params[0] === 'SUCCESS', 15000);
  created.push(acct);
  c.capEnd();
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await bouncerDisableHold(c);
  return { c, acct, nick };
}

describe('link burst: account metadata as stored', () => {
  let fake: FakeServer | null = null;
  let client: RawSocketClient | null = null;

  afterAll(() => {
    fake?.close();
    try { client?.send('QUIT'); } catch { /* gone */ }
    client?.close();
  });

  it('a class default mode is not sent as an account row; a stored key is', async () => {
    const { c, acct, nick } = await newAccountInPlusIClass();
    client = c;

    // The class gave +i (the precondition: otherwise this proves nothing).
    c.clearRawBuffer();
    c.send(`MODE ${nick}`);
    const mode = await c.waitForParsedLine(m => m.command === '221', 5000);
    expect(mode.params[1]).toContain('i');

    // A key the account really holds: stored, stamped, in the burst.
    c.send('METADATA * SET avatar :https://example.invalid/a.png');
    await c.waitForParsedLine(m => m.command === '761' || m.command === 'FAIL', 5000);
    await sleep(300);

    fake = await linkFakeServer({ flags: 'v' });
    const from = 0;
    const lower = acct.toLowerCase();
    const avatar = await fake.waitFor(
      l => / MD =/.test(l) && l.toLowerCase().includes(` md =${lower} `) && / avatar /.test(l),
      15000, from);
    expect(avatar).toMatch(/ \d+\.\d+\.\d+ avatar /);
    expect(avatar).not.toMatch(/ 0\.0\.0 /);

    // The hub's end of burst: everything the burst had to say is in.
    await fake.waitFor(l => / EB$/.test(l) || / EB /.test(l), 15000, from);
    const rows = fake.lines.filter(l => l.toLowerCase().includes(` md =${lower} `));
    expect(rows.filter(l => /umode\./i.test(l)), rows.join('\n')).toEqual([]);
    expect(rows.filter(l => / 0\.0\.0 /.test(l)), rows.join('\n')).toEqual([]);
  });
});
