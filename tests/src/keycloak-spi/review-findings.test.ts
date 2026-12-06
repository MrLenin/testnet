import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import {
  URL, adminToken, createRealm, deleteRealm, createUser, setPassword, putUser, runRealmSetup, uniqueRealm,
  ircdToken, ircCredentials, certfpAdd, certfpDelete, certfpList, passwordGrant, pbkdf2Cred, verifierMatches,
} from '../helpers/kc-spi-it';

function cert(): { sha256: string; sha512: string } {
  const der = randomBytes(400);
  return {
    sha256: createHash('sha256').update(der).digest('hex').toUpperCase(),
    sha512: createHash('sha512').update(der).digest('hex').toUpperCase(),
  };
}

async function admin(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${URL}/admin/realms/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function adminJson(method: string, path: string, body?: unknown): Promise<any> {
  const r = await admin(method, path, body);
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

/** Runs the set-up tool expecting it to fail; returns what it wrote to standard error. */
function failingRealmSetup(realm: string, args: string[] = []): string {
  try {
    runRealmSetup(realm, args);
  } catch (e: any) {
    expect(e.status).toBe(1);
    return String(e.stderr);
  }
  throw new Error('the set-up tool did not fail');
}

describe('certificates: a name the user already has', () => {
  const realm = uniqueRealm('certname');
  let token: string;
  beforeAll(async () => {
    await createRealm(realm);
    runRealmSetup(realm, ['--service-client', 'ircd']);
    token = await ircdToken(realm);
    await createUser(realm, 'alice');
    await createUser(realm, 'bob');
  });
  afterAll(async () => { await deleteRealm(realm); });

  it('a second certificate under that name is 409 name_in_use, in any letter case and with spaces around it', async () => {
    const first = cert();
    expect((await certfpAdd(realm, 'alice', { ...first, name: 'laptop' }, token)).status).toBe(201);
    for (const name of ['laptop', 'LAPTOP', ' Laptop ']) {
      const r = await certfpAdd(realm, 'alice', { ...cert(), name }, token);
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: 'name_in_use' });
    }
    expect((await certfpList(realm, 'alice', token)).body.certificates).toHaveLength(1);
  });

  it('the same certificate again is still 200 whatever name comes with it, and keeps its name', async () => {
    const c = cert();
    expect((await certfpAdd(realm, 'alice', { ...c, name: 'phone' }, token)).status).toBe(201);
    const again = await certfpAdd(realm, 'alice', { ...c, name: 'laptop' }, token);
    expect(again.status).toBe(200);
    expect(again.body.name).toBe('phone');
  });

  it('another user may use the name, and a certificate another user holds is still 409 taken', async () => {
    const c = cert();
    expect((await certfpAdd(realm, 'bob', { ...c, name: 'laptop' }, token)).status).toBe(201);
    const r = await certfpAdd(realm, 'alice', { ...c, name: 'tablet' }, token);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'taken' });
  });
});

describe('a client\'s service account is not an IRC account', () => {
  const realm = uniqueRealm('svcacct');
  let token: string;
  beforeAll(async () => {
    await createRealm(realm);
    runRealmSetup(realm, ['--service-client', 'ircd']);
    token = await ircdToken(realm);   // the token grant creates service-account-ircd
  });
  afterAll(async () => { await deleteRealm(realm); });

  const notFound = { error: 'user_not_found' };

  it('the read endpoint answers user_not_found', async () => {
    const r = await ircCredentials(realm, 'service-account-ircd', token);
    expect(r.status).toBe(404);
    expect(r.body).toEqual(notFound);
  });

  it('the certificate endpoint answers user_not_found for add, list and remove', async () => {
    const c = cert();
    const add = await certfpAdd(realm, 'service-account-ircd', { ...c, name: 'x' }, token);
    expect(add.status).toBe(404);
    expect(add.body).toEqual(notFound);
    const list = await certfpList(realm, 'service-account-ircd', token);
    expect(list.status).toBe(404);
    expect(list.body).toEqual(notFound);
    const del = await certfpDelete(realm, 'service-account-ircd', c.sha512, token);
    expect(del.status).toBe(404);
    expect(del.body).toEqual(notFound);
  });
});

describe('a SCRAM verifier loaded through the admin API', () => {
  const realm = uniqueRealm('scramload');
  let token: string;
  beforeAll(async () => {
    await createRealm(realm, { passwordPolicy: 'scramSha256' });
    runRealmSetup(realm, ['--service-client', 'ircd']);
    token = await ircdToken(realm);
  });
  afterAll(async () => { await deleteRealm(realm); });

  const b64 = (n: number) => randomBytes(n).toString('base64');
  const verifier = (over: { salt?: string; iterations?: unknown; storedKey?: string; serverKey?: string } = {}) => ({
    type: 'irc-scram-sha256',
    secretData: JSON.stringify({ storedKey: over.storedKey ?? b64(32), serverKey: over.serverKey ?? b64(32) }),
    credentialData: JSON.stringify({ salt: over.salt ?? b64(16), iterations: 'iterations' in over ? over.iterations : 4096 }),
  });

  const malformed: [string, object][] = [
    ['one iteration', verifier({ iterations: 1 })],
    ['an iteration count below 4096', verifier({ iterations: 4095 })],
    ['an iteration count that is not a number', verifier({ iterations: 'many' })],
    ['a one-byte StoredKey', verifier({ storedKey: 'AA==' })],
    ['a one-byte ServerKey', verifier({ serverKey: 'AA==' })],
    ['an empty salt', verifier({ salt: '' })],
    ['a salt that is not base64', verifier({ salt: '!!!!' })],
  ];
  it.each(malformed)('%s is refused with 400 and nothing is stored or served', async (name, cred) => {
    const username = `load${malformed.findIndex(m => m[0] === name)}`;
    const id = await createUser(realm, username);
    expect(await setPassword(realm, id, 'Pw-load-1')).toBe(204);
    const before = (await ircCredentials(realm, username, token)).body.scram;
    expect(await putUser(realm, id, { credentials: [cred] })).toBe(400);
    expect((await ircCredentials(realm, username, token)).body.scram).toEqual(before);
  });

  it('a well-formed one is stored and served', async () => {
    const id = await createUser(realm, 'good');
    expect(await setPassword(realm, id, 'Pw-load-1')).toBe(204);
    const salt = b64(16), storedKey = b64(32), serverKey = b64(32);
    expect(await putUser(realm, id, { credentials: [verifier({ salt, storedKey, serverKey })] })).toBe(204);
    expect((await ircCredentials(realm, 'good', token)).body.scram).toEqual({ salt, iterations: 4096, storedKey, serverKey });
  });
});

describe('certificate changes through the endpoint leave Keycloak events', () => {
  const realm = uniqueRealm('certevents');
  let token: string;
  let aliceId: string;
  beforeAll(async () => {
    await createRealm(realm, { eventsEnabled: true });
    runRealmSetup(realm, ['--service-client', 'ircd']);
    token = await ircdToken(realm);
    aliceId = await createUser(realm, 'alice');
  });
  afterAll(async () => { await deleteRealm(realm); });

  const events = (type: string) => adminJson('GET', `${realm}/events?type=${type}&user=${aliceId}`);

  it('an add is an UPDATE_CREDENTIAL event and a removal a REMOVE_CREDENTIAL event, naming the certificate and the caller', async () => {
    const c = cert();
    expect((await certfpAdd(realm, 'alice', { ...c, name: 'laptop' }, token)).status).toBe(201);
    const added = await events('UPDATE_CREDENTIAL');
    expect(added).toHaveLength(1);
    expect(added[0].clientId).toBe('ircd');
    expect(added[0].details.credential_type).toBe('irc-certfp');
    expect(added[0].details.irc_certfp_sha256).toBe(c.sha256);

    // The same certificate again changes nothing and records nothing.
    expect((await certfpAdd(realm, 'alice', { ...c, name: 'laptop' }, token)).status).toBe(200);
    expect(await events('UPDATE_CREDENTIAL')).toHaveLength(1);

    expect((await certfpDelete(realm, 'alice', c.sha512, token)).status).toBe(204);
    const removed = await events('REMOVE_CREDENTIAL');
    expect(removed).toHaveLength(1);
    expect(removed[0].clientId).toBe('ircd');
    expect(removed[0].details.credential_type).toBe('irc-certfp');
    expect(removed[0].details.irc_certfp_sha256).toBe(c.sha256);

    // A removal that finds nothing records nothing.
    expect((await certfpDelete(realm, 'alice', c.sha512, token)).status).toBe(404);
    expect(await events('REMOVE_CREDENTIAL')).toHaveLength(1);
  });
});

describe('realm set-up tool: a run that stopped part-way', () => {
  const realms: string[] = [];
  const newRealm = async () => {
    const realm = uniqueRealm('resume');
    realms.push(realm);
    await createRealm(realm);
    return realm;
  };
  afterAll(async () => { for (const r of realms) await deleteRealm(r); });

  const executions = (realm: string, flow: string) =>
    adminJson('GET', `${realm}/authentication/flows/${encodeURIComponent(flow)}/executions`);

  it('a copy left unbound by a stopped run is finished and bound by the next run', async () => {
    const realm = await newRealm();
    // What a run leaves when it stops after copying: the copy exists, has no IRC step and is not bound.
    const copy = await admin('POST', `${realm}/authentication/flows/${encodeURIComponent('direct grant')}/copy`,
      { newName: 'irc direct grant' });
    expect(copy.status).toBe(201);

    runRealmSetup(realm);
    const rep = await adminJson('GET', realm);
    expect(rep.directGrantFlow).toBe('irc direct grant');
    expect(rep.browserFlow).toBe('irc browser');
    const top = (await executions(realm, 'irc direct grant')).filter((e: any) => e.level === 0);
    expect(top.slice(-2).map((e: any) => e.providerId)).toEqual(['irc-account-state', 'irc-credential-sync']);
    expect(top.slice(-2).every((e: any) => e.requirement === 'REQUIRED')).toBe(true);
  });

  it('a stopped run that had already placed some steps is finished too', async () => {
    const realm = await newRealm();
    await admin('POST', `${realm}/authentication/flows/${encodeURIComponent('direct grant')}/copy`, { newName: 'irc direct grant' });
    const add = await admin('POST', `${realm}/authentication/flows/${encodeURIComponent('irc direct grant')}/executions/execution`,
      { provider: 'irc-account-state' });
    expect(add.status).toBe(201);

    runRealmSetup(realm);
    expect((await adminJson('GET', realm)).directGrantFlow).toBe('irc direct grant');
    const ex = await executions(realm, 'irc direct grant');
    expect(ex.filter((e: any) => e.providerId === 'irc-account-state')).toHaveLength(1);
  });

  it('an unbound flow of that name that is not a copy of the bound flow is refused before anything is written', async () => {
    const realm = await newRealm();
    const own = await admin('POST', `${realm}/authentication/flows`,
      { alias: 'irc direct grant', providerId: 'basic-flow', topLevel: true, builtIn: false, description: 'someone else\'s' });
    expect(own.status).toBe(201);

    const err = failingRealmSetup(realm);
    expect(err).toContain('irc direct grant');
    expect(err).toContain('is not a copy of');
    expect((await adminJson('GET', realm)).directGrantFlow).toBe('direct grant');
    expect((await admin('GET', `${realm}/roles/irc-read-credentials`)).status).toBe(404);
    expect(await executions(realm, 'irc direct grant')).toEqual([]);
  });
});

describe('the SCRAM iteration count is the password policy\'s value', () => {
  const realms: string[] = [];
  const newRealm = async (passwordPolicy: string) => {
    const realm = uniqueRealm('iter');
    realms.push(realm);
    await createRealm(realm, { passwordPolicy });
    runRealmSetup(realm, ['--service-client', 'ircd']);
    return realm;
  };
  afterAll(async () => { for (const r of realms) await deleteRealm(r); });

  const scramOf = async (realm: string, username: string) =>
    (await ircCredentials(realm, username, await ircdToken(realm))).body.scram;

  /** The verifier once the login's after-commit job has stored one with `iterations`. */
  async function scramWith(realm: string, username: string, iterations: number): Promise<any> {
    for (let i = 0; i < 20; i++) {
      const scram = await scramOf(realm, username);
      if (scram?.iterations === iterations) return scram;
      await new Promise(r => setTimeout(r, 100));
    }
    return scramOf(realm, username);
  }

  it('scramSha256 without a value derives with 4096', async () => {
    const realm = await newRealm('scramSha256');
    const id = await createUser(realm, 'plain');
    expect(await setPassword(realm, id, 'Pw-iter-1')).toBe(204);
    const scram = await scramOf(realm, 'plain');
    expect(scram.iterations).toBe(4096);
    expect(verifierMatches(scram, 'Pw-iter-1')).toBe(true);
  });

  it('scramSha256(20000) derives with 20000, at a password set and at a login that finds no verifier', async () => {
    const realm = await newRealm('scramSha256(20000)');
    const id = await createUser(realm, 'more');
    expect(await setPassword(realm, id, 'Pw-iter-1')).toBe(204);
    const scram = await scramOf(realm, 'more');
    expect(scram.iterations).toBe(20000);
    expect(verifierMatches(scram, 'Pw-iter-1')).toBe(true);

    await createUser(realm, 'hashed', { credentials: [pbkdf2Cred('Pw-iter-2')] });   // pre-hashed: no verifier yet
    expect(await scramOf(realm, 'hashed')).toBeUndefined();
    expect((await passwordGrant(realm, 'hashed', 'Pw-iter-2')).status).toBe(200);
    const atLogin = await scramWith(realm, 'hashed', 20000);
    expect(atLogin.iterations).toBe(20000);
    expect(verifierMatches(atLogin, 'Pw-iter-2')).toBe(true);
  });

  it('after the value is raised, a user keeps their verifier until their next password login, which replaces it', async () => {
    const realm = await newRealm('scramSha256');
    const id = await createUser(realm, 'raised');
    expect(await setPassword(realm, id, 'Pw-iter-1')).toBe(204);
    expect((await admin('PUT', realm, { passwordPolicy: 'scramSha256(20000)' })).status).toBe(204);
    expect((await scramOf(realm, 'raised')).iterations).toBe(4096);

    expect((await passwordGrant(realm, 'raised', 'Pw-iter-1')).status).toBe(200);
    const after = await scramWith(realm, 'raised', 20000);
    expect(after.iterations).toBe(20000);
    expect(verifierMatches(after, 'Pw-iter-1')).toBe(true);
  });

  it('a value outside 4096 to 10000000 is refused when the policy is set', async () => {
    const realm = await newRealm('scramSha256');
    for (const bad of ['scramSha256(100)', 'scramSha256(4095)', 'scramSha256(10000001)', 'scramSha256(many)']) {
      expect((await admin('PUT', realm, { passwordPolicy: bad })).status).toBe(400);
    }
    expect((await adminJson('GET', realm)).passwordPolicy).toBe('scramSha256');
  });
});
