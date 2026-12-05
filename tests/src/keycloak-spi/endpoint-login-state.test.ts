import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createRealm, deleteRealm, createUser, setPassword, getUser, putUser, passwordGrant, runRealmSetup, uniqueRealm,
  ircdToken, ircCredentials,
} from '../helpers/kc-spi-it';

const storedActions = async (realm: string, id: string): Promise<string[]> =>
  (await getUser(realm, id)).requiredActions ?? [];

/** What the endpoint says of the account, in the shape of the grant's refusal. */
async function endpointState(realm: string, username: string): Promise<{ state: string; reasons: string[] }> {
  const r = await ircCredentials(realm, username, await ircdToken(realm));
  expect(r.status).toBe(200);
  return { state: r.body.state, reasons: r.body.reasons };
}

/** What the password grant says of the account: `ok` for a token, else the refusal's state and reasons. */
async function grantState(realm: string, username: string, password: string): Promise<{ state: string; reasons: string[] }> {
  const r = await passwordGrant(realm, username, password);
  if (r.status === 200) return { state: 'ok', reasons: [] };
  expect(r.body.error_description).toBe('Account is not fully set up');
  return { state: r.body.irc_state, reasons: r.body.irc_reasons };
}

// The endpoint answers for logins that never reach the password grant (SCRAM, ECDSA, certificate), so it
// must name what the grant would name BEFORE any password login has happened: an action Keycloak adds at
// login is not stored on the user until then, and some (verify_profile) are never stored.
describe('IRC credentials endpoint: the account state is the one the password grant gives', () => {
  const realm = uniqueRealm('epstate');
  beforeAll(async () => {
    await createRealm(realm, { passwordPolicy: 'scramSha256', verifyEmail: true });
    runRealmSetup(realm, ['--service-client', 'ircd']);
  });
  afterAll(async () => { await deleteRealm(realm); });

  it('a complete account is ok for both', async () => {
    const id = await createUser(realm, 'whole');
    expect(await setPassword(realm, id, 'Pw-whole-1')).toBe(204);
    expect(await endpointState(realm, 'whole')).toEqual({ state: 'ok', reasons: [] });
    expect(await grantState(realm, 'whole', 'Pw-whole-1')).toEqual({ state: 'ok', reasons: [] });
  });

  it('an unverified email in a realm that verifies emails is verify_email before any password login', async () => {
    const id = await createUser(realm, 'unverified', { emailVerified: false });
    expect(await setPassword(realm, id, 'Pw-unverified-1')).toBe(204);
    expect(await storedActions(realm, id)).toEqual([]);
    const fromEndpoint = await endpointState(realm, 'unverified');
    expect(fromEndpoint).toEqual({ state: 'incomplete', reasons: ['verify_email'] });
    expect(await grantState(realm, 'unverified', 'Pw-unverified-1')).toEqual(fromEndpoint);
  });

  it('reading the state stores nothing on the user, however often', async () => {
    const id = await createUser(realm, 'untouched', { emailVerified: false });
    for (let i = 0; i < 3; i++) {
      expect(await endpointState(realm, 'untouched')).toEqual({ state: 'incomplete', reasons: ['verify_email'] });
    }
    expect(await storedActions(realm, id)).toEqual([]);
    // An admin marks the email verified: nothing was stored, so the account is ok at once.
    expect(await putUser(realm, id, { emailVerified: true })).toBe(204);
    expect(await endpointState(realm, 'untouched')).toEqual({ state: 'ok', reasons: [] });
  });

  it('a profile the realm finds incomplete is verify_profile, which no login ever stores', async () => {
    const id = await createUser(realm, 'nameless', { firstName: undefined, lastName: undefined });
    expect(await setPassword(realm, id, 'Pw-nameless-1')).toBe(204);
    const fromEndpoint = await endpointState(realm, 'nameless');
    expect(fromEndpoint).toEqual({ state: 'incomplete', reasons: ['verify_profile'] });
    expect(await grantState(realm, 'nameless', 'Pw-nameless-1')).toEqual(fromEndpoint);
    expect(await storedActions(realm, id)).toEqual([]);
    expect(await endpointState(realm, 'nameless')).toEqual(fromEndpoint);
  });
});

// Password expiry is the one login-time rule the endpoint does not apply: Keycloak applies it only to a
// login that checked a password, and the endpoint checks none.  The password grant applies it and stores
// UPDATE_PASSWORD on the user; from then on the endpoint reports it like any stored action.
describe('IRC credentials endpoint: password expiry stays with the password login', () => {
  const realm = uniqueRealm('epexpiry');
  beforeAll(async () => {
    await createRealm(realm, { passwordPolicy: 'scramSha256 and forceExpiredPasswordChange(0)' });
    runRealmSetup(realm, ['--service-client', 'ircd']);
  });
  afterAll(async () => { await deleteRealm(realm); });

  it('an expired password is not reported until a password login has stored the action', async () => {
    const id = await createUser(realm, 'expired');
    expect(await setPassword(realm, id, 'Pw-expired-1')).toBe(204);
    await new Promise(r => setTimeout(r, 2100));   // Keycloak compares the password's age in whole seconds
    expect(await endpointState(realm, 'expired')).toEqual({ state: 'ok', reasons: [] });
    expect(await storedActions(realm, id)).toEqual([]);

    expect(await grantState(realm, 'expired', 'Pw-expired-1')).toEqual({ state: 'incomplete', reasons: ['update_password'] });
    expect(await storedActions(realm, id)).toEqual(['UPDATE_PASSWORD']);
    expect(await endpointState(realm, 'expired')).toEqual({ state: 'incomplete', reasons: ['update_password'] });
  });
});
