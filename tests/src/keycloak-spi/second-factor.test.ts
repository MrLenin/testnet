import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  URL, adminToken, createRealm, deleteRealm, createUser, setPassword, passwordGrant, runRealmSetup, uniqueRealm,
  otpCred, totp, pbkdf2Cred, ircdToken, ircCredentials, verifierMatches, getCredentials,
} from '../helpers/kc-spi-it';

const OTP_SECRET = 'second-factor-otp-secret';

/** A WebAuthn security-key credential as the admin API takes it (the key is never used: nothing here signs with it). */
const webauthnCred = (label: string) => ({
  type: 'webauthn', userLabel: label,
  secretData: '{}',
  credentialData: JSON.stringify({
    aaguid: '00000000-0000-0000-0000-000000000000', credentialId: Buffer.from(label).toString('base64'), counter: 0,
    credentialPublicKey: 'pQECAyYgASFYIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIlggAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    attestationStatementFormat: 'none', transports: [],
  }),
});

async function admin(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${URL}/admin/realms/${path}`, {
    method, headers: { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// A user who has a second factor in Keycloak must not be reachable by a password alone on IRC.  SCRAM
// proves only the password, so the endpoint serves no verifier for such a user; a password grant is
// refused unless the flow itself checked the factor (Keycloak's own OTP step does, given a code; nothing
// in a password grant can check a security key).  Key and certificate logins, and the browser sign-in
// behind OAUTHBEARER, are not affected.
describe('second factor: a password alone is not enough on IRC', () => {
  const realm = uniqueRealm('2fa');
  let token: string;
  beforeAll(async () => {
    await createRealm(realm, { passwordPolicy: 'scramSha256' });
    runRealmSetup(realm, ['--service-client', 'ircd']);
    token = await ircdToken(realm);
  });
  afterAll(async () => { await deleteRealm(realm); });

  it('a user without one: the endpoint names no second factor and serves the verifier', async () => {
    const id = await createUser(realm, 'plain');
    expect(await setPassword(realm, id, 'Pw-plain-1')).toBe(204);
    const body = (await ircCredentials(realm, 'plain', token)).body;
    expect(body.state).toBe('ok');
    expect(body.secondFactors).toEqual([]);
    expect(verifierMatches(body.scram, 'Pw-plain-1')).toBe(true);
    expect((await passwordGrant(realm, 'plain', 'Pw-plain-1')).status).toBe(200);
  });

  it('a user with a one-time code: no verifier is served, before or after a full password login', async () => {
    await createUser(realm, 'coded', { credentials: [pbkdf2Cred('Pw-coded-1'), otpCred(OTP_SECRET)] });
    let body = (await ircCredentials(realm, 'coded', token)).body;
    expect(body.state).toBe('ok');                 // the account is in order: key and certificate logins go on
    expect(body.secondFactors).toEqual(['otp']);
    expect(body.scram).toBeUndefined();
    // Keycloak's own OTP step checks the code, so the grant with a code is a full login and still succeeds ...
    const withCode = await passwordGrant(realm, 'coded', 'Pw-coded-1', { totp: totp(OTP_SECRET) });
    expect(withCode.status).toBe(200);
    // ... and still no verifier is served: SCRAM could not check the code.
    body = (await ircCredentials(realm, 'coded', token)).body;
    expect(body.secondFactors).toEqual(['otp']);
    expect(body.scram).toBeUndefined();
  });

  it('a user with a security key: no verifier, and the password grant is refused with the reason', async () => {
    const id = await createUser(realm, 'keyed', { credentials: [pbkdf2Cred('Pw-keyed-1')] });
    const put = await admin('PUT', `${realm}/users/${id}`, { credentials: [webauthnCred('yubikey')] });
    expect(put.status).toBe(204);
    expect((await getCredentials(realm, id)).map(c => c.type).sort()).toContain('webauthn');

    const body = (await ircCredentials(realm, 'keyed', token)).body;
    expect(body.state).toBe('ok');
    expect(body.secondFactors).toEqual(['webauthn']);
    expect(body.scram).toBeUndefined();

    const grant = await passwordGrant(realm, 'keyed', 'Pw-keyed-1');
    expect(grant.status).toBe(400);
    expect(grant.body).toEqual({
      error: 'invalid_grant', error_description: 'Second factor required',
      irc_state: 'second_factor', irc_reasons: ['second_factor'], irc_second_factors: ['webauthn'],
    });
    // A wrong password learns nothing about the second factor.
    const wrong = await passwordGrant(realm, 'keyed', 'nope');
    expect(wrong.body.irc_state).toBeUndefined();
    expect(wrong.body.error_description).toBe('Invalid user credentials');
  });

  it('removing the second factor brings the verifier back at the next password login', async () => {
    const id = await createUser(realm, 'former', { credentials: [pbkdf2Cred('Pw-former-1')] });
    expect((await admin('PUT', `${realm}/users/${id}`, { credentials: [webauthnCred('old-key')] })).status).toBe(204);
    expect((await ircCredentials(realm, 'former', token)).body.scram).toBeUndefined();
    const key = (await getCredentials(realm, id)).find(c => c.type === 'webauthn')!;
    expect((await admin('DELETE', `${realm}/users/${id}/credentials/${key.id}`)).status).toBe(204);
    expect((await passwordGrant(realm, 'former', 'Pw-former-1')).status).toBe(200);
    const body = (await ircCredentials(realm, 'former', token)).body;
    expect(body.secondFactors).toEqual([]);
    expect(verifierMatches(body.scram, 'Pw-former-1')).toBe(true);
  });
});

describe('second factor: a direct-grant flow that does not ask for the code', () => {
  const realm = uniqueRealm('2fanootp');
  beforeAll(async () => {
    await createRealm(realm, { passwordPolicy: 'scramSha256' });
    // A custom direct-grant flow: user name and password only, no OTP step.
    expect((await admin('POST', `${realm}/authentication/flows`,
      { alias: 'grant no otp', providerId: 'basic-flow', topLevel: true, builtIn: false, description: '' })).status).toBe(201);
    for (const provider of ['direct-grant-validate-username', 'direct-grant-validate-password']) {
      expect((await admin('POST', `${realm}/authentication/flows/grant%20no%20otp/executions/execution`, { provider })).status).toBe(201);
    }
    const executions = await (await admin('GET', `${realm}/authentication/flows/grant%20no%20otp/executions`)).json();
    for (const e of executions) {
      await admin('PUT', `${realm}/authentication/flows/grant%20no%20otp/executions`, { ...e, requirement: 'REQUIRED' });
    }
    const rep = await (await admin('GET', realm)).json();
    expect((await admin('PUT', realm, { ...rep, directGrantFlow: 'grant no otp' })).status).toBe(204);
    runRealmSetup(realm, ['--service-client', 'ircd']);
  });
  afterAll(async () => { await deleteRealm(realm); });

  it('a user with a one-time code is refused: the flow checked the password only', async () => {
    await createUser(realm, 'coded', { credentials: [pbkdf2Cred('Pw-coded-1'), otpCred(OTP_SECRET)] });
    const grant = await passwordGrant(realm, 'coded', 'Pw-coded-1');
    expect(grant.status).toBe(400);
    expect(grant.body).toEqual({
      error: 'invalid_grant', error_description: 'Second factor required',
      irc_state: 'second_factor', irc_reasons: ['second_factor'], irc_second_factors: ['otp'],
    });
  });

  it('a user without one still gets a token', async () => {
    const id = await createUser(realm, 'plain');
    expect(await setPassword(realm, id, 'Pw-plain-1')).toBe(204);
    expect((await passwordGrant(realm, 'plain', 'Pw-plain-1')).status).toBe(200);
  });
});
