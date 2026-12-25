/**
 * The Keycloak user id rides the wire with the account (design F, 5a).
 *
 * After a SASL PLAIN login the ircd introduces the user to its peers with
 * +r account:ts:id, where id is the user's Keycloak id in its compact form
 * and ts is 0: the timestamp field is X3's registration date, stamped by X3
 * when it authenticates a user itself, and the ircd has none of its own to
 * put there (Keycloak's creation time is not that date; user, 2026-09-24)
 * (16 UUID bytes as 22 base64url characters).  The linked server parses the
 * third field (a debug line shows what it took).  A second connection to
 * the same account -- a bouncer alias -- is introduced with the primary's
 * id.
 *
 * A re-authentication to ANOTHER account would announce AC ... M account ts
 * id, but the bed's hub runs SASL_REAUTH = refresh (data/ircd.conf; the
 * Afternet policy since 2026-11-15): a logged-in connection never changes
 * account -- 907 -- and the one re-authentication it allows, an OAUTHBEARER
 * refresh of its own account, announces nothing.  (On this bed every login
 * also gets a bouncer session, whose connections are refused a switch with
 * 907 under any setting.)  So the second case proves the refusal and that
 * no AC M leaves the hub; the AC M with an id is only reachable with the
 * setting changed at runtime (sasl-reauth-setting.test.ts does that for the
 * switch itself, without checking the id).
 *
 * Tokens for OAUTHBEARER carry the user's id as "sub".  Wire lines are read
 * from the origin server's debug log (what it sent) and the linked server's
 * (what it parsed); X3 logs only what it writes.
 *
 * GATED behind WIRE_KC_ID=1: needs nefarious from fix/wire-keycloak-id on
 * both servers.  Cleanup: the Keycloak users and the handle X3 makes for the
 * logged-in account (REBIND *, OUNREGISTER FORCE).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRawSocketClient, RawSocketClient } from '../helpers/index.js';
import { authenticateSaslPlain, authenticateSaslOAuthBearer } from '../helpers/sasl';
import { getKeycloakAdminToken } from '../helpers/keycloak-sync';
import { createOperClient, OPSERV_NICK } from '../helpers/x3-client';
import { whoisAccount } from '../helpers/webhook-post';
import { ensureRebindBound, removeX3Handle } from '../helpers/x3-keycloak';

const GATED = process.env.WIRE_KC_ID !== '1';
const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';
const REALM = 'testnet';

// 'test*' is swept by src/scripts/cleanup-tests.ts.
const tag = Math.random().toString(36).slice(2, 7);
const A = `testwid${tag}a`;
const B = `testwid${tag}b`;
const PASSWORD = 'Wire!2026';
const ID = '[A-Za-z0-9_-]{22}';

let token = '';
let idA = '';

async function kc(p: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${KC}/admin/realms/${REALM}${p}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}

async function kcCreateUser(username: string): Promise<string> {
  const res = await kc('/users', {
    method: 'POST',
    body: JSON.stringify({
      username, enabled: true, emailVerified: true, email: `${username}@example.com`,
      credentials: [{ type: 'password', value: PASSWORD, temporary: false }],
    }),
  });
  if (!res.ok && res.status !== 409) throw new Error(`create ${username}: ${res.status} ${await res.text()}`);
  return (await (await kc(`/users?username=${encodeURIComponent(username)}&exact=true`)).json())[0].id;
}

async function kcDeleteUser(username: string): Promise<void> {
  const id = (await (await kc(`/users?username=${encodeURIComponent(username)}&exact=true`)).json())[0]?.id;
  if (id) await kc(`/users/${id}`, { method: 'DELETE' });
}

/** A bearer token for a realm user, minted to the public irc-client. */
async function kcUserToken(username: string): Promise<string> {
  const res = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'irc-client', username, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`token for ${username}: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

/** Compact form of a canonical UUID, as the ircd encodes it. */
function compact(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

/** The container's log, both streams: the ircd writes its log lines to stderr.  `since`: an ISO time or a docker duration. */
function logs(container: string, since = '3m'): string {
  const r = spawnSync('docker', ['logs', '--since', since, container], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return (r.stdout ?? '') + (r.stderr ?? '');
}

/**
 * Connect, log in by SASL PLAIN, finish registration.  `nick` is the nick
 * the server welcomed the client with: a connection that joins an account's
 * existing bouncer session (an earlier case's held ghost) is an alias and
 * carries the session's nick, not the one it asked for.
 */
async function connect(account: string, wanted: string): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createRawSocketClient();
  await c.capLs();
  await c.capReq(['sasl']);
  const r = await authenticateSaslPlain(c, account, PASSWORD);
  expect(r.success, `SASL PLAIN as ${account}: ${r.error}`).toBe(true);
  c.capEnd();
  c.register(wanted);
  const welcome = await c.waitForNumeric('001', 15000);
  return { c, nick: welcome.params[0] };
}

async function connectAs(account: string, nick: string): Promise<RawSocketClient> {
  return (await connect(account, nick)).c;
}

const settle = () => new Promise((res) => setTimeout(res, 2000));

describe('Keycloak user id on the wire', () => {
  beforeAll(async () => {
    if (GATED) return;
    token = await getKeycloakAdminToken();
    idA = await kcCreateUser(A);
    await kcCreateUser(B);
  }, 60_000);

  afterAll(async () => {
    if (GATED) return;
    try {
      // X3 made a handle for A when the hub stamped it (Keycloak mode:
      // auto-create after its look-up); B never logged in.
      const op = await createOperClient();
      try {
        const god = (await op.serviceCmd(OPSERV_NICK, 'GOD ON')).join('\n');
        expect(god, 'GOD ON').toMatch(/Security override has been enabled|already have security override enabled/);
        await ensureRebindBound(op);
        await removeX3Handle(op, A);
        await removeX3Handle(op, B);
      } finally {
        op.close();
      }
    } finally {
      await kcDeleteUser(A);
      await kcDeleteUser(B);
    }
  }, 90_000);

  it.skipIf(GATED)('introduction carries +r account:ts:id, and it is the Keycloak id', async () => {
    const nick = `wid${tag}n`;
    const c = await connectAs(A, nick);
    try {
      await settle();
      const intro = new RegExp(` N ${nick} \\d+ \\d+ \\S+ \\S+ \\+\\S*r\\S* ${A}:0:(${ID})`);
      const sent = intro.exec(logs('nefarious'));
      expect(sent, 'the origin server sent the introduction with a third field').not.toBeNull();
      expect(sent![1]).toBe(compact(idA));

      const parsed = intro.exec(logs('nefarious2'));
      expect(parsed, 'the linked server received it').not.toBeNull();
      expect(logs('nefarious2')).toMatch(new RegExp(`Received account id ${compact(idA)} in user mode`));
    } finally {
      c.close();
    }
  }, 60_000);

  it.skipIf(GATED)('a re-authentication to another account is refused (907, SASL_REAUTH = refresh) and no AC M leaves the hub', async () => {
    // Likely an alias of the session the first case left held (then the
    // nick is the session's); the refusal is the same for a lone primary.
    const { c, nick } = await connect(A, `wid${tag}m`);
    try {
      // The registration's 903 may still be unread: settle it before the exchange.
      expect(await whoisAccount(c, nick), `setup: logged in as ${A}`).toBe(A);
      const since = new Date().toISOString();
      const other = await authenticateSaslOAuthBearer(c, await kcUserToken(B));
      expect(other.success, `OAUTHBEARER as ${B} after a login as ${A}`).toBe(false);
      expect(other.numeric, 'refused as a change of account').toBe('907');
      expect(await whoisAccount(c, nick), 'the connection keeps its account').toBe(A);

      // The one re-authentication the policy allows: a refresh of A's own token.
      c.clearRawBuffer();
      const own = await authenticateSaslOAuthBearer(c, await kcUserToken(A));
      expect(own.success, `OAUTHBEARER refresh as ${A}: ${own.error}`).toBe(true);
      expect(await whoisAccount(c, nick), 'still the same account after the refresh').toBe(A);
      await settle();                                   // an absence: give a stray AC M time to reach the logs

      const anyAcM = new RegExp(` AC \\S+ M (${A}|${B}) `);
      expect(logs('nefarious', since), 'the hub sent no AC M').not.toMatch(anyAcM);
      expect(logs('nefarious2', since), 'the linked server received none').not.toMatch(anyAcM);
      expect(logs('nefarious2', since), 'and parsed no account id for either name')
        .not.toMatch(new RegExp(`Received account id \\S+ for account "(${A}|${B})"`));
    } finally {
      c.close();
    }
  }, 60_000);

  it.skipIf(GATED)('a second connection to the account (an alias) is introduced with the same id', async () => {
    const primary = await connectAs(A, `wid${tag}p`);
    let alias: RawSocketClient | undefined;
    try {
      alias = await connectAs(A, `wid${tag}q`);
      await settle();
      const bx = new RegExp(` BX C \\S+ \\S+ ${A} \\S+ \\+\\S*r\\S* ${A}:0:(${ID})`);
      const sent = bx.exec(logs('nefarious'));
      expect(sent, 'the alias introduction carries a third field').not.toBeNull();
      expect(sent![1]).toBe(compact(idA));
    } finally {
      alias?.close();
      primary.close();
    }
  }, 60_000);
});
