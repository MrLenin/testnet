import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import {
  createRealm, deleteRealm, createUser, getUser, getCredentials, runRealmSetup, uniqueRealm, ircdToken,
  adminSearch, certfpAdd, certfpList,
} from '../helpers/kc-spi-it';

const ROUNDS = 25;

function cert(): { sha256: string; sha512: string } {
  const der = randomBytes(400);
  return {
    sha256: createHash('sha256').update(der).digest('hex').toUpperCase(),
    sha512: createHash('sha512').update(der).digest('hex').toUpperCase(),
  };
}

const certCredentials = async (realm: string, id: string) =>
  (await getCredentials(realm, id)).filter((c: any) => c.type === 'irc-certfp');

// A certificate belongs to one account.  The check ("does another user hold it?") and the write are two
// steps, so two requests at the same moment could both pass the check.  Adding a certificate is done one
// at a time per realm, under a lock held until the request's transaction ends.
describe('certificate credential: requests at the same moment', () => {
  const realm = uniqueRealm('certrace');
  let m: string;
  let aId: string;
  let bId: string;
  beforeAll(async () => {
    await createRealm(realm, { passwordPolicy: 'scramSha256' });
    runRealmSetup(realm, ['--service-client', 'ircd']);
    m = await ircdToken(realm);
    aId = await createUser(realm, 'alice');
    bId = await createUser(realm, 'bob');
  });
  afterAll(async () => { await deleteRealm(realm); });

  it('two users claiming one certificate at once: exactly one gets it', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const c = cert();
      const [a, b] = await Promise.all([
        certfpAdd(realm, 'alice', { ...c, name: `r${round}` }, m),
        certfpAdd(realm, 'bob', { ...c, name: `r${round}` }, m),
      ]);
      expect([a.status, b.status].sort(), `round ${round}`).toEqual([201, 409]);
      const holders = (await adminSearch(realm, `x509_fingerprints:${c.sha256}`)).map((u: any) => u.username);
      expect(holders, `round ${round}`).toHaveLength(1);
    }
  }, 120000);

  it('one user adding one certificate twice at once: it is stored once', async () => {
    const before = (await certCredentials(realm, aId)).length;
    for (let round = 0; round < ROUNDS; round++) {
      const c = cert();
      const [x, y] = await Promise.all([
        certfpAdd(realm, 'alice', { ...c, name: `twice${round}` }, m),
        certfpAdd(realm, 'alice', { ...c, name: `twice${round}` }, m),
      ]);
      expect([x.status, y.status].sort(), `round ${round}`).toEqual([200, 201]);
    }
    expect((await certCredentials(realm, aId)).length).toBe(before + ROUNDS);
  }, 120000);

  it('one user adding two certificates at once: both are stored and both are in the index', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const c1 = cert(), c2 = cert();
      const [x, y] = await Promise.all([
        certfpAdd(realm, 'bob', { ...c1, name: `pair${round}a` }, m),
        certfpAdd(realm, 'bob', { ...c2, name: `pair${round}b` }, m),
      ]);
      expect([x.status, y.status], `round ${round}`).toEqual([201, 201]);
      const index: string[] = (await getUser(realm, bId)).attributes.x509_fingerprints;
      expect(index, `round ${round}`).toEqual(expect.arrayContaining([c1.sha256, c2.sha256]));
    }
    const listed = (await certfpList(realm, 'bob', m)).body.certificates.length;
    const index: string[] = (await getUser(realm, bId)).attributes.x509_fingerprints;
    expect(index).toHaveLength(listed);
  }, 120000);
});
