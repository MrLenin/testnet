/**
 * Helpers for X3's Keycloak mode (the x3 `feature/keycloak-backend` plan).
 *
 * - KC_MODE: the bed's X3 runs with keycloak_enable 1 (set
 *   X3_KEYCLOAK_MODE=1 for the run; the suites that need it skip otherwise).
 * - kcAdmin: the bed realm's (KC_REALM) admin REST API, as the master-realm admin
 *   (admin-cli, the same credentials keycloak-sync.ts's
 *   getKeycloakAdminToken uses), never as X3's own service account, so a
 *   test sees Keycloak's state independently of what X3 was allowed to do.
 *   Its brute-force methods (setBruteForce, clearBruteForce,
 *   bruteForceStatus, unlockUser, relayGrant, webGrant) drive the bed Keycloak's
 *   irc-brute-force provider; detection stays OFF outside the tests that
 *   turn it on.
 * - slotX3Client(): an X3Client on the legacy stock slot (port 6671), the
 *   server X3 links behind on the bed (hub -> slot -> X3).
 * - pauseKeycloak() / resumeKeycloak(): `docker pause` / `docker unpause
 *   keycloak`; resume waits until the token endpoint answers again.
 *   Disruptive: every SASL login on the bed stops while Keycloak is paused.
 *   Put resumeKeycloak() in a finally.
 *
 * Every request here (admin calls, token grants) is bounded by
 * KC_REQUEST_TIMEOUT_MS: a Keycloak that does not answer (paused, down)
 * throws "Keycloak unreachable (<what>, <ms>ms)" instead of hanging the test
 * until Vitest's own timeout.
 *
 * Realm facts these lean on (probes P2/P5, 2026-11-21): realm `testnet` is
 * LDAP-federated and DROPS an `email` given in a user CREATE body; an email
 * set by a later update sticks (a realm with no federation keeps it either
 * way).  createUser() therefore creates, then sets
 * the email, then reads it back and throws if it did not stick (deleting
 * the half-made user first).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { run } from './bed-control.js';
import { X3Client, createX3Client, NICKSERV_NICK, OPSERV_NICK } from './x3-client.js';
import { SLOT } from './s2s-wire.js';

export const KC_MODE = process.env.X3_KEYCLOAK_MODE === '1';

const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';
/**
 * The realm X3 is pointed at (keycloak_realm in the bed's x3.conf):
 * KEYCLOAK_REALM for the run, default `testnet`.  `testnet-native` is the
 * same set-up with no LDAP federation (scripts/setup-keycloak.sh with
 * REALM_NAME=testnet-native SKIP_LDAP_FEDERATION=1).
 */
export const KC_REALM = process.env.KEYCLOAK_REALM || 'testnet';
const REALM = KC_REALM;
/**
 * The account page X3 names in its web-address replies (keycloak_account_url
 * in the bed's x3.conf): the realm's own page as the host sees it.
 */
export const KC_ACCOUNT_URL = `http://localhost:8080/realms/${KC_REALM}/account`;
/** X3's own client (keycloak_client_id / keycloak_client_secret on the bed). */
const X3_CLIENT_ID = 'x3-services';
const X3_CLIENT_SECRET = 'x3-services-secret';
const TOKEN_URL = `${KC}/realms/${REALM}/protocol/openid-connect/token`;

/** The longest any one request to Keycloak may take, body included. */
export const KC_REQUEST_TIMEOUT_MS = 10_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A Keycloak user representation (the parts tests read; the rest is kept). */
export interface KcUser {
  id: string;
  username: string;
  email?: string;
  emailVerified?: boolean;
  enabled: boolean;
  requiredActions?: string[];
  attributes?: Record<string, string[]>;
  [key: string]: unknown;
}

/**
 * A change for updateUser().  Top-level fields replace the user's; under
 * `attributes`, each key named replaces that attribute and a `null` removes
 * it -- every attribute not named is kept.
 */
export type KcUserPatch = Partial<Omit<KcUser, 'attributes'>> & {
  attributes?: Record<string, string[] | null>;
};

/** The token endpoint's answer to a password grant. */
export interface KcTokenResponse {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope?: string;
  [key: string]: unknown;
}

/**
 * A user's brute-force status (GET .../attack-detection/brute-force/users/<id>,
 * Keycloak 26.8).  With the irc-brute-force provider, `disabled` is true when
 * any address is locked for the user or strangers together have locked the
 * account; `numFailures` is the account's per-user record (the strangers'
 * pool count); `lastFailure` and `failedLoginNotBefore` are ms since the
 * epoch (0: none); `lastIPFailure` is "n/a" when there was none.
 */
export interface KcBruteForceStatus {
  numFailures: number;
  disabled: boolean;
  failedLoginNotBefore: number;
  lastFailure: number;
  lastIPFailure: string;
}

/** The token endpoint's verdict on a relay's password grant (relayGrant). */
export interface KcRelayGrantResult {
  ok: boolean;
  /** HTTP status: 200 on success; 400 for a wrong password or a lock on Keycloak 26.8 (401 on 26.4). */
  status: number;
  /** The answer's `error` (e.g. invalid_grant) when not ok. */
  error?: string;
  /** The answer's `error_description` when not ok. */
  errorDescription?: string;
}

/** The realm's brute-force settings while setBruteForce(true) has them on. */
export const KC_BRUTE_FORCE_SETTINGS = {
  failureFactor: 3,
  waitIncrementSeconds: 60,
  maxFailureWaitSeconds: 900,
  maxDeltaTimeSeconds: 43200,
  quickLoginCheckMilliSeconds: 1,
  minimumQuickLoginWaitSeconds: 60,
  permanentLockout: false,
} as const;

// ---------------------------------------------------------------- transport

/** A Keycloak answer, read in full within the request's time limit. */
interface KcReply {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

/**
 * fetch() with a time limit that covers the body as well.  A timeout or a
 * connection failure throws "Keycloak unreachable (<what>, ...)"; an HTTP
 * error status is returned for the caller to judge.
 */
async function kcFetch(what: string, url: string, init: RequestInit = {},
                       ms: number = KC_REQUEST_TIMEOUT_MS): Promise<KcReply> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    return { status: res.status, ok: res.ok, headers: res.headers, text };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new Error(`Keycloak unreachable (${what}, ${ms}ms)`);
    }
    const cause = e.cause?.code || e.cause?.message || e.message;
    throw new Error(`Keycloak unreachable (${what}, ${cause})`);
  }
}

function parseJson<T>(what: string, reply: KcReply): T {
  try {
    return JSON.parse(reply.text) as T;
  } catch {
    throw new Error(`Keycloak ${what}: HTTP ${reply.status}, answer is not JSON: ${reply.text.slice(0, 200)}`);
  }
}

function fail(what: string, reply: KcReply): never {
  throw new Error(`Keycloak ${what}: HTTP ${reply.status} ${reply.text.slice(0, 300)}`);
}

// ---------------------------------------------------------------- admin token

let adminToken = '';
let adminTokenExp = 0; // ms since the epoch

/** The `exp` claim of a JWT, in ms; 0 when it cannot be read. */
function jwtExpMs(jwt: string): number {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/**
 * A master-admin token with at least 10 s left (master tokens live 60 s).
 * Same credentials and environment variables as getKeycloakAdminToken(),
 * but bounded by KC_REQUEST_TIMEOUT_MS.
 */
async function token(): Promise<string> {
  if (adminToken && Date.now() < adminTokenExp - 10_000) return adminToken;
  const clientId = process.env.KEYCLOAK_ADMIN_CLIENT || 'admin-cli';
  const clientSecret = process.env.KEYCLOAK_ADMIN_SECRET;
  const form: Record<string, string> = clientSecret
    ? { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }
    : {
        grant_type: 'password',
        client_id: clientId,
        username: process.env.KEYCLOAK_ADMIN_USER || 'admin',
        password: process.env.KEYCLOAK_ADMIN_PASS || 'admin',
      };
  const reply = await kcFetch('admin token', `${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  if (!reply.ok) throw new Error(`Keycloak admin token: HTTP ${reply.status}`);
  const t = parseJson<{ access_token?: string }>('admin token', reply).access_token;
  if (!t) throw new Error('Keycloak admin token: answer without access_token');
  adminToken = t;
  adminTokenExp = jwtExpMs(t) || Date.now() + 30_000;
  return adminToken;
}

async function admin(what: string, path: string, init: RequestInit = {}): Promise<KcReply> {
  const bearer = await token();
  return kcFetch(what, `${KC}/admin/realms/${REALM}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

// ---------------------------------------------------------------- kcAdmin

/** Group ids by canonical path, cached for the life of the test process. */
const groupIds = new Map<string, string>();

/** '/a/b' and 'a/b' are one group path; the canonical form has the slash. */
function normalPath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

async function getUser(id: string): Promise<KcUser> {
  const what = `GET user ${id}`;
  const reply = await admin(what, `/users/${encodeURIComponent(id)}`);
  if (!reply.ok) fail(what, reply);
  return parseJson<KcUser>(what, reply);
}

async function updateUser(id: string, patch: KcUserPatch): Promise<void> {
  // Keycloak's PUT takes the whole representation: read it, change what the
  // patch names, write it all back (what X3's seam does for its attribute).
  const rep = await getUser(id);
  const { attributes: attrPatch, ...fields } = patch;
  const next: Record<string, unknown> = { ...rep, ...fields };
  if (attrPatch) {
    const attrs: Record<string, string[]> = { ...(rep.attributes || {}) };
    for (const [k, v] of Object.entries(attrPatch)) {
      if (v === null) delete attrs[k];
      else attrs[k] = v;
    }
    next.attributes = attrs;
  }
  const what = `PUT user ${id}`;
  const reply = await admin(what, `/users/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(next) });
  if (!reply.ok) fail(what, reply);
}

async function deleteUser(id: string): Promise<void> {
  const what = `DELETE user ${id}`;
  const reply = await admin(what, `/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!reply.ok && reply.status !== 404) fail(what, reply);
}

async function findUser(username: string): Promise<KcUser | null> {
  const what = `search user ${username}`;
  const reply = await admin(what, `/users?username=${encodeURIComponent(username)}&exact=true`);
  if (!reply.ok) fail(what, reply);
  const users = parseJson<KcUser[]>(what, reply)
    .filter((u) => u.username.toLowerCase() === username.toLowerCase());
  if (users.length > 1) throw new Error(`Keycloak has ${users.length} users named ${username}`);
  return users[0] ?? null;
}

async function groupId(path: string): Promise<string> {
  const p = normalPath(path);
  const cached = groupIds.get(p);
  if (cached) return cached;
  const what = `group ${p}`;
  const segs = p.slice(1).split('/').map(encodeURIComponent).join('/');
  const reply = await admin(what, `/group-by-path/${segs}`);
  if (!reply.ok) fail(what, reply);
  const id = parseJson<{ id?: string }>(what, reply).id;
  if (!id) throw new Error(`Keycloak group ${p} answered without an id`);
  groupIds.set(p, id);
  return id;
}

async function setMembership(id: string, groupPath: string, member: boolean): Promise<void> {
  const gid = await groupId(groupPath);
  const what = `${member ? 'add' : 'remove'} user ${id} ${member ? 'to' : 'from'} ${normalPath(groupPath)}`;
  const reply = await admin(what, `/users/${encodeURIComponent(id)}/groups/${encodeURIComponent(gid)}`,
    { method: member ? 'PUT' : 'DELETE' });
  if (!reply.ok) fail(what, reply);
}

/**
 * The realm's values of the fields setBruteForce(true) overwrites, read at
 * the first turn-on (in this process, or since the last restore); null when
 * nothing is remembered.  setBruteForce(false) writes them back and forgets.
 */
let savedBruteForce: Record<string, unknown> | null = null;

async function getRealm(): Promise<Record<string, unknown>> {
  const what = `GET realm ${REALM}`;
  const reply = await admin(what, '');
  if (!reply.ok) fail(what, reply);
  return parseJson<Record<string, unknown>>(what, reply);
}

/**
 * POST the password grant through X3's client (scope openid, as X3's login).
 * `extraHeaders` are added to the request (relayGrant's X-IRC-Client-Address).
 */
function passwordGrant(username: string, password: string,
                       extraHeaders: Record<string, string> = {}): Promise<KcReply> {
  return kcFetch(`password grant for ${username}`, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: X3_CLIENT_ID,
      client_secret: X3_CLIENT_SECRET,
      username,
      password,
      scope: 'openid',
    }).toString(),
  });
}

export const kcAdmin = {
  /**
   * Create a realm user with a (non-temporary) password and return its id.
   * A name already taken throws (409): pick a fresh, `test*`-prefixed name so
   * the cleanup sweep finds leftovers.  With `email`, the address is set by a
   * follow-up update and read back (the realm drops it from the CREATE body).
   * If any step after the create fails, the new user is deleted (best
   * effort) and the error, naming the id, is thrown: no user is left behind
   * that the caller does not know about.
   */
  async createUser(opts: {
    username: string;
    password: string;
    email?: string;
    enabled?: boolean;
    requiredActions?: string[];
  }): Promise<string> {
    const what = `create user ${opts.username}`;
    const reply = await admin(what, '/users', {
      method: 'POST',
      body: JSON.stringify({
        username: opts.username,
        enabled: opts.enabled ?? true,
        requiredActions: opts.requiredActions ?? [],
        credentials: [{ type: 'password', value: opts.password, temporary: false }],
      }),
    });
    if (reply.status !== 201) fail(what, reply);
    const location = reply.headers.get('location') || '';
    let id = location.slice(location.lastIndexOf('/') + 1);
    try {
      if (!id) {
        const found = await findUser(opts.username);
        if (!found) throw new Error(`Keycloak created ${opts.username} but cannot find it`);
        id = found.id;
      }
      if (opts.email !== undefined) {
        await updateUser(id, { email: opts.email, emailVerified: true });
        const rep = await getUser(id);
        if ((rep.email || '').toLowerCase() !== opts.email.toLowerCase()) {
          throw new Error(`Keycloak did not keep the email of ${opts.username}: `
            + `asked ${opts.email}, has ${rep.email ?? '(none)'}`);
        }
      }
    } catch (err) {
      let cleanup = 'deleted';
      if (id) {
        try { await deleteUser(id); } catch (e) { cleanup = `NOT deleted (${(e as Error).message})`; }
      } else {
        cleanup = 'id unknown, NOT deleted';
      }
      throw new Error(`${what}: created as ${id || '(unknown id)'}, then failed, user ${cleanup}: `
        + `${(err as Error).message}`);
    }
    return id;
  },

  /** Delete a user; one already gone (404) is not an error. */
  deleteUser,

  /** The user with exactly this name (Keycloak names are lower case), or null. */
  findUser,

  /** The user's full representation; a missing user throws (HTTP 404). */
  getUser,

  /** Change named fields / attributes of a user; see KcUserPatch. */
  updateUser,

  /**
   * The id of the group at `path` ('/x3-opers' or 'x3-opers').  Cached for
   * the life of the test process: a group deleted and re-created under the
   * same path meanwhile keeps answering the old id.
   */
  groupId,

  /** Whether the user is a direct member of the group at `groupPath`. */
  async isInGroup(id: string, groupPath: string): Promise<boolean> {
    const p = normalPath(groupPath);
    const what = `groups of user ${id}`;
    const reply = await admin(what, `/users/${encodeURIComponent(id)}/groups?briefRepresentation=true&first=0&max=1000`);
    if (!reply.ok) fail(what, reply);
    return parseJson<{ path: string }[]>(what, reply).some((g) => g.path === p);
  },

  /** Make the user a direct member of the group at `groupPath` (idempotent). */
  async addToGroup(id: string, groupPath: string): Promise<void> {
    await setMembership(id, groupPath, true);
  },

  /** End the user's direct membership of the group at `groupPath` (idempotent). */
  async removeFromGroup(id: string, groupPath: string): Promise<void> {
    await setMembership(id, groupPath, false);
  },

  /**
   * A password grant through X3's own client (x3-services, scope openid, so
   * the answer carries an id_token as X3's login does).  A refused grant
   * throws with Keycloak's error code (never the password).
   */
  async userToken(username: string, password: string): Promise<KcTokenResponse> {
    const reply = await passwordGrant(username, password);
    if (!reply.ok) {
      let err = '';
      try { const j = JSON.parse(reply.text); err = `${j.error}: ${j.error_description}`; } catch { /* ignore */ }
      throw new Error(`Keycloak refused a token for ${username}: HTTP ${reply.status} ${err}`);
    }
    return parseJson<KcTokenResponse>(`token for ${username}`, reply);
  },

  /**
   * Whether Keycloak accepts this password for the user right now, through
   * X3's client.  Only a refused grant (HTTP 400/401 with error
   * invalid_grant: wrong password, unknown user, disabled, not fully set up)
   * is false; anything else -- a client error, a timeout, Keycloak down --
   * throws.
   */
  async passwordWorks(username: string, password: string): Promise<boolean> {
    const reply = await passwordGrant(username, password);
    if (reply.ok) return true;
    let error = '';
    try { error = (JSON.parse(reply.text) as { error?: string }).error || ''; } catch { /* ignore */ }
    if ((reply.status === 400 || reply.status === 401) && error === 'invalid_grant') return false;
    throw new Error(`Keycloak password check for ${username}: HTTP ${reply.status} ${error}`);
  },

  // ------------------------------------------------ brute-force detection
  //
  // The bed's Keycloak runs the irc-brute-force provider (keycloak-webhook-spi
  // brute-force/), which counts failures per (user, address).  The realm keeps
  // detection OFF outside the tests that turn it on (other suites fail
  // logins on purpose): a test that calls setBruteForce(true) puts
  // setBruteForce(false) and clearBruteForce() in its afterAll/finally.

  /**
   * Turn the realm's brute-force detection on, with KC_BRUTE_FORCE_SETTINGS
   * (failureFactor 3, ...), or off.  The first turn-on remembers the realm's
   * own values of the fields it overwrites; off writes them back with
   * `bruteForceProtected: false`, so the tests leave the realm's numbers as
   * they found them (off with nothing remembered only turns detection off).
   * Reads the realm back and throws if Keycloak did not keep what was sent.
   */
  async setBruteForce(on: boolean): Promise<void> {
    if (on && !savedBruteForce) {
      // First turn-on in this process (or since the last restore): remember
      // the realm's own values of the fields about to be overwritten.
      const rep = await getRealm();
      const saved: Record<string, unknown> = {};
      for (const k of Object.keys(KC_BRUTE_FORCE_SETTINGS)) saved[k] = rep[k];
      savedBruteForce = saved;
    }
    const restoring = !on && savedBruteForce !== null;
    const body: Record<string, unknown> = on
      ? { bruteForceProtected: true, ...KC_BRUTE_FORCE_SETTINGS }
      : { bruteForceProtected: false, ...(savedBruteForce ?? {}) };
    const what = `PUT realm ${REALM} brute force ${on ? 'on' : 'off'}`;
    const reply = await admin(what, '', { method: 'PUT', body: JSON.stringify(body) });
    if (!reply.ok) fail(what, reply);
    const rep = await getRealm();
    const wrong = Object.entries(body).filter(([k, v]) => rep[k] !== v)
      .map(([k, v]) => `${k}: sent ${v}, has ${rep[k]}`);
    if (wrong.length) throw new Error(`Keycloak realm ${REALM} did not keep the brute-force settings: ${wrong.join('; ')}`);
    if (restoring) savedBruteForce = null;
  },

  /** Clear every user's brute-force record in the realm (the console's "Unlock all users"). */
  async clearBruteForce(): Promise<void> {
    const what = `DELETE brute-force records of realm ${REALM}`;
    const reply = await admin(what, '/attack-detection/brute-force/users', { method: 'DELETE' });
    if (!reply.ok) fail(what, reply);
  },

  /** The user's brute-force status; see KcBruteForceStatus. */
  async bruteForceStatus(id: string): Promise<KcBruteForceStatus> {
    const what = `brute-force status of user ${id}`;
    const reply = await admin(what, `/attack-detection/brute-force/users/${encodeURIComponent(id)}`);
    if (!reply.ok) fail(what, reply);
    const s = parseJson<Record<string, unknown>>(what, reply);
    if (typeof s.numFailures !== 'number' || typeof s.disabled !== 'boolean') {
      throw new Error(`Keycloak ${what}: unexpected answer ${reply.text.slice(0, 300)}`);
    }
    return {
      numFailures: s.numFailures,
      disabled: s.disabled,
      failedLoginNotBefore: typeof s.failedLoginNotBefore === 'number' ? s.failedLoginNotBefore : 0,
      lastFailure: typeof s.lastFailure === 'number' ? s.lastFailure : 0,
      lastIPFailure: typeof s.lastIPFailure === 'string' ? s.lastIPFailure : 'n/a',
    };
  },

  /** Release every brute-force lock on the user (the console's "Unlock"). */
  async unlockUser(id: string): Promise<void> {
    const what = `unlock user ${id}`;
    const reply = await admin(what, `/attack-detection/brute-force/users/${encodeURIComponent(id)}`,
      { method: 'DELETE' });
    if (!reply.ok) fail(what, reply);
  },

  /**
   * A password grant as a relay would send it: through x3-services (a
   * confidential client with `irc.relay` = true) with its secret, and with
   * `X-IRC-Client-Address: <clientAddr>` when given (the end user's address,
   * which the irc-brute-force provider counts the login under).  Any answer
   * other than 200 is `ok: false` with the body's `error` and
   * `error_description` -- Keycloak 26.8 answers a wrong password and a
   * locked login alike with 400 invalid_grant.  Only a timeout or a
   * connection failure throws.
   */
  async relayGrant(username: string, password: string, clientAddr?: string): Promise<KcRelayGrantResult> {
    const reply = await passwordGrant(username, password,
      clientAddr !== undefined ? { 'X-IRC-Client-Address': clientAddr } : {});
    if (reply.status === 200) return { ok: true, status: 200 };
    let error: string | undefined;
    let errorDescription: string | undefined;
    try {
      const j = JSON.parse(reply.text) as { error?: unknown; error_description?: unknown };
      if (typeof j.error === 'string') error = j.error;
      if (typeof j.error_description === 'string') errorDescription = j.error_description;
    } catch { /* not JSON: status only */ }
    return { ok: false, status: reply.status, error, errorDescription };
  },

  /**
   * A password grant as a web or IRC client would send it: through the
   * PUBLIC client `irc-client` (no secret, so never a relay), with any
   * `headers` added (e.g. an X-IRC-Client-Address the irc-brute-force
   * provider must ignore from a non-relay client).  Keycloak counts such a
   * login under the connection's own address -- the test host's address as
   * Keycloak sees it.  Same verdict shape as relayGrant; only a timeout or a
   * connection failure throws.
   */
  async webGrant(username: string, password: string,
                 headers: Record<string, string> = {}): Promise<KcRelayGrantResult> {
    const reply = await kcFetch(`web password grant for ${username}`, TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'irc-client',
        username,
        password,
        scope: 'openid',
      }).toString(),
    });
    if (reply.status === 200) return { ok: true, status: 200 };
    let error: string | undefined;
    let errorDescription: string | undefined;
    try {
      const j = JSON.parse(reply.text) as { error?: unknown; error_description?: unknown };
      if (typeof j.error === 'string') error = j.error;
      if (typeof j.error_description === 'string') errorDescription = j.error_description;
    } catch { /* not JSON: status only */ }
    return { ok: false, status: reply.status, error, errorDescription };
  },
};

// ---------------------------------------------------------------- IRC

/**
 * Give X3 a handle `name` whose x3.db password is `x3password` (an old-style
 * MD5 hash), as a handle from before Keycloak mode has: an oper's MERGEDB of
 * a one-handle database file written into the x3 container's /x3/data
 * (removed again).  With `kcUuid` the handle carries that Keycloak user's id
 * ("kc_id", compact form), as the binding script leaves a handle at the
 * switch; without, it has none -- and in Keycloak mode no login binds it
 * (only an oper's REBIND does).  OREGISTER is off in Keycloak mode and
 * auto-create makes handles with no hash.  `oper` must be an oper of level
 * 999+ with security override (GOD ON) where needed.  Throws if X3 does not
 * then know the handle.
 */
export async function loadX3Handle(oper: X3Client, name: string, x3password: string,
  kcUuid?: string): Promise<void> {
  const hash = createHash('md5').update(x3password).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const file = `/x3/data/mergedb-${name}.db`;
  const kcId = kcUuid ? ` "kc_id" "${Buffer.from(kcUuid.replace(/-/g, ''), 'hex').toString('base64url')}";` : '';
  execFileSync('docker', ['exec', '-i', 'x3', 'sh', '-c', `cat > ${file}`], {
    input: `"${name}" { "flags" "c"; "masks" ("*@*"); "passwd" "${hash}"; "register" "${now}"; "lastseen" "${now}"; "user_style" "n";${kcId} };\n`,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const merged = (await oper.serviceCmd(NICKSERV_NICK, `MERGEDB ${file}`)).join('\n');
    if (!/merged DB/i.test(merged)) throw new Error(`MERGEDB of handle ${name} failed: ${merged}`);
  } finally {
    run('docker', ['exec', 'x3', 'rm', '-f', file]);
  }
  const info = (await oper.serviceCmd(NICKSERV_NICK, `ACCOUNTINFO *${name}`)).join('\n');
  if (/has not been registered/i.test(info)) throw new Error(`X3 has no handle ${name} after MERGEDB`);
}

/** An X3Client connected to the legacy stock slot (port 6671). */
export function slotX3Client(nick?: string): Promise<X3Client> {
  return createX3Client(nick, SLOT);
}

// ---------------------------------------------------------------- Keycloak ids in X3

/** The 22-character form of a Keycloak UUID, as the ircd announces it and X3 stores and prints it. */
export function compactKcId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

/**
 * The ids an oper's ACCOUNTINFO lists as replaced, newest first.  X3 prints
 * them four to a line: "Previous Keycloak IDs (replaced by a reset or by
 * REBIND, newest first): <id> <id> ..." (up to KC_ID_REPLACED_MAX = 16).
 */
export function previousKcIds(info: string): string[] {
  const ids: string[] = [];
  for (const line of info.split('\n')) {
    const m = /Previous Keycloak IDs \([^)]*\): (.*)$/.exec(line);
    if (m) ids.push(...m[1].trim().split(/\s+/).filter(Boolean));
  }
  return ids;
}

/**
 * Bind AuthServ REBIND (`O3 BIND AuthServ REBIND *nickserv.rebind`): X3
 * keeps a service's command bindings in x3.db and does not pick up a new
 * module command on an install that already has some (x3-services skill).
 * Idempotent.  `oper`: olevel 800+.
 */
export async function ensureRebindBound(oper: X3Client): Promise<void> {
  const reply = (await oper.serviceCmd(OPSERV_NICK, `BIND ${NICKSERV_NICK} REBIND *nickserv.rebind`)).join('\n');
  if (!/bound|already/i.test(reply)) throw new Error(`BIND AuthServ REBIND: ${reply}`);
}

/**
 * Remove a test's X3 handle without a Keycloak write: `REBIND *` first (an
 * unbound handle is X3-local, so the oper unregister then deletes no
 * Keycloak user by id -- the test deletes its own users), then `OUNREGISTER
 * *name FORCE` (X3's own UNREGISTER is off in Keycloak mode; FORCE because
 * held bouncer ghosts may still be logged in to it).  `oper`: olevel 800+
 * with security override on (GOD ON), REBIND bound (ensureRebindBound).
 * A handle X3 does not have is not an error.  Throws if X3 still has it.
 */
export async function removeX3Handle(oper: X3Client, name: string): Promise<void> {
  const before = (await oper.serviceCmd(NICKSERV_NICK, `ACCOUNTINFO *${name}`)).join('\n');
  if (/has not been registered/i.test(before)) return;
  await oper.serviceCmd(NICKSERV_NICK, `REBIND *${name} *`);
  const out = (await oper.serviceCmd(NICKSERV_NICK, `OUNREGISTER *${name} FORCE`)).join('\n');
  const after = (await oper.serviceCmd(NICKSERV_NICK, `ACCOUNTINFO *${name}`)).join('\n');
  if (!/has not been registered/i.test(after)) throw new Error(`X3 still has handle ${name} after OUNREGISTER: ${out}`);
}

/** X3's container log (both streams) since `since` (an ISO time or a docker duration such as `60s`). */
export function x3LogsSince(since: string): string {
  const r = spawnSync('docker', ['logs', '--since', since, 'x3'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return (r.stdout ?? '') + (r.stderr ?? '');
}

/**
 * Poll X3's log (every 500 ms) until `re` matches a line written since
 * `since`; returns the line.  Throws after `timeoutMs`.
 */
export async function waitForX3Log(re: RegExp, since: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const line = x3LogsSince(since).split('\n').find((l) => re.test(l));
    if (line) return line;
    if (Date.now() >= deadline) throw new Error(`X3 log: no line matching ${re} within ${timeoutMs}ms`);
    await sleep(500);
  }
}

// ---------------------------------------------------------------- Keycloak up/down

const KEYCLOAK_CONTAINER = 'keycloak';

function isPaused(): boolean {
  return run('docker', ['inspect', '--format', '{{.State.Paused}}', KEYCLOAK_CONTAINER]).trim() === 'true';
}

/** Freeze Keycloak (`docker pause`): its sockets stay open, nothing answers. */
export async function pauseKeycloak(): Promise<void> {
  if (!isPaused()) run('docker', ['pause', KEYCLOAK_CONTAINER]);
}

/**
 * Unfreeze Keycloak and wait until its token endpoint answers a
 * client-credentials grant for X3's client.  Safe when it is not paused.
 */
export async function resumeKeycloak(timeoutMs = 60_000): Promise<void> {
  if (isPaused()) run('docker', ['unpause', KEYCLOAK_CONTAINER]);
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const reply = await kcFetch('token endpoint after unpause', TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: X3_CLIENT_ID,
          client_secret: X3_CLIENT_SECRET,
        }).toString(),
      }, 5000);
      if (reply.ok) return;
      last = `HTTP ${reply.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await sleep(500);
  }
  throw new Error(`Keycloak's token endpoint did not answer within ${timeoutMs}ms after unpause (${last})`);
}
