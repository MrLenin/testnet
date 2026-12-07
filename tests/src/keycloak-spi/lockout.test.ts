import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  URL, adminToken, createRealm, deleteRealm, createUser, setPassword, passwordGrant, runRealmSetup, uniqueRealm,
  ircdToken, ircCredentials, verifierMatches,
} from '../helpers/kc-spi-it';

async function admin(method: string, path: string): Promise<Response> {
  return fetch(`${URL}/admin/realms/${path}`, { method, headers: { Authorization: `Bearer ${await adminToken()}` } });
}

/** The endpoint's answer once `locked` has the wanted value (a failed login is counted before its answer, but give it room). */
async function credentialsWhenLocked(realm: string, username: string, token: string, wanted: boolean): Promise<any> {
  let body: any;
  for (let i = 0; i < 20; i++) {
    body = (await ircCredentials(realm, username, token)).body;
    if (body.locked === wanted) break;
    await new Promise(r => setTimeout(r, 250));
  }
  return body;
}

// Keycloak's brute-force detection locks an account after wrong passwords, and a password login is then
// refused.  SCRAM is checked by the IRC server from the verifier alone, so the endpoint says when the
// account is locked and serves no verifier for as long as it is.
describe('lockout: a locked account gets no SCRAM verifier', () => {
  const realm = uniqueRealm('lock');
  const open = uniqueRealm('nolock');
  let token: string;
  let openToken: string;
  let id: string;
  beforeAll(async () => {
    await createRealm(realm, {
      passwordPolicy: 'scramSha256', bruteForceProtected: true, failureFactor: 3,
      waitIncrementSeconds: 600, maxFailureWaitSeconds: 900,
    });
    runRealmSetup(realm, ['--service-client', 'ircd']);
    token = await ircdToken(realm);
    await createRealm(open, { passwordPolicy: 'scramSha256' });
    runRealmSetup(open, ['--service-client', 'ircd']);
    openToken = await ircdToken(open);
  });
  afterAll(async () => { await deleteRealm(realm); await deleteRealm(open); });

  it('an account nobody guessed at: locked is false and the verifier is served', async () => {
    id = await createUser(realm, 'guessed');
    expect(await setPassword(realm, id, 'Pw-guessed-1')).toBe(204);
    const body = (await ircCredentials(realm, 'guessed', token)).body;
    expect(body.locked).toBe(false);
    expect(body.state).toBe('ok');
    expect(verifierMatches(body.scram, 'Pw-guessed-1')).toBe(true);
  });

  it('after enough wrong passwords: locked is true and no verifier is served', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await passwordGrant(realm, 'guessed', `wrong-${i}`)).status).not.toBe(200);
    }
    const body = await credentialsWhenLocked(realm, 'guessed', token, true);
    expect(body.locked).toBe(true);
    expect(body.scram).toBeUndefined();
    expect(body.state).toBe('ok');                 // the account is in order: key and certificate logins go on
    expect(body.reasons).toEqual([]);
    // what the password login finds: refused, with the right password too
    expect((await passwordGrant(realm, 'guessed', 'Pw-guessed-1')).status).not.toBe(200);
  });

  it('after an admin unlocks the user: locked is false and the verifier is served again', async () => {
    expect((await admin('DELETE', `${realm}/attack-detection/brute-force/users/${id}`)).status).toBe(204);
    const body = await credentialsWhenLocked(realm, 'guessed', token, false);
    expect(body.locked).toBe(false);
    expect(verifierMatches(body.scram, 'Pw-guessed-1')).toBe(true);
    expect((await passwordGrant(realm, 'guessed', 'Pw-guessed-1')).status).toBe(200);
  });

  it('a realm without brute-force detection: wrong passwords lock nothing', async () => {
    const other = await createUser(open, 'free');
    expect(await setPassword(open, other, 'Pw-free-1')).toBe(204);
    for (let i = 0; i < 4; i++) {
      expect((await passwordGrant(open, 'free', `wrong-${i}`)).status).not.toBe(200);
    }
    const body = (await ircCredentials(open, 'free', openToken)).body;
    expect(body.locked).toBe(false);
    expect(verifierMatches(body.scram, 'Pw-free-1')).toBe(true);
  });
});
