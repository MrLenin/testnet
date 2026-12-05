/**
 * Smoke test for helpers/x3-keycloak.ts (x3 Keycloak-backend plan, Task 5).
 * Proves the helpers against the bed's realm: a throwaway `test*` user is
 * created (email checked to have stuck), read, changed, put in and taken out
 * of /x3-opers, logged in through X3's client, then deleted; and one
 * X3Client connects to the legacy slot and leaves.  Does NOT pause Keycloak.
 * One case drives the brute-force helpers against the bed's irc-brute-force
 * provider: detection on, three wrong relay grants from 203.0.113.7 lock a
 * second throwaway user at that address only (203.0.113.8 still logs in),
 * unlock releases it; afterAll turns detection off (restoring the realm's
 * numbers) and clears every failure record, even after a failure.
 *
 * Each step logs its duration ("[kc-smoke] <step> <ms>ms"), so a slow run
 * shows which call it was.  Every Keycloak call is bounded by the helper's
 * own 10 s limit.
 *
 * Run alone: IRC_HOST=localhost npm test -- src/services/x3-keycloak-helpers.smoke.test.ts
 * Timing (2026-11-21): the Vitest part is ~37 s (setup ~23 s, the three
 * cases ~12 s, 10 s of which is the deliberate timeout case); a PASSING run
 * is then followed by npm's posttest, the testnet cleanup script, which took
 * ~180 s on its own (account search ~45 s, channel search ~35 s, clearing
 * pool-account metadata ~100 s).  Give the whole command >= 300 s, or run
 * `IRC_HOST=localhost npx vitest run <this file>` to skip the posttest.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import * as net from 'node:net';
import { kcAdmin, slotX3Client } from '../helpers/x3-keycloak';
import { SLOT } from '../helpers/s2s-wire';

const tag = Math.random().toString(36).slice(2, 8);
const USER = `testkch${tag}`;            // 'test*' is swept by cleanup-tests.ts
const PASSWORD = 'Smoke!2026kc';
const EMAIL = `${USER}@example.com`;

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    console.log(`[kc-smoke] ${name} ${Date.now() - t0}ms`);
  }
}

describe('x3-keycloak helpers', () => {
  let id = '';
  let bfId = '';
  let bfOn = false;

  afterAll(async () => {
    // Every step runs even if an earlier one throws: the realm is left with
    // detection OFF and no failure records, whatever happened in the cases.
    try {
      if (id) await kcAdmin.deleteUser(id);
    } finally {
      try {
        if (bfOn) await kcAdmin.setBruteForce(false);
      } finally {
        try {
          if (bfOn) await kcAdmin.clearBruteForce();
        } finally {
          if (bfId) await kcAdmin.deleteUser(bfId);
        }
      }
    }
  });

  it('kcAdmin round trip', async () => {
    id = await step('createUser+email', () =>
      kcAdmin.createUser({ username: USER, password: PASSWORD, email: EMAIL }));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const found = await step('findUser', () => kcAdmin.findUser(USER));
    expect(found?.id).toBe(id);
    expect(await step('findUser miss', () => kcAdmin.findUser(`${USER}x`))).toBeNull();

    const rep = await step('getUser', () => kcAdmin.getUser(id));
    expect(rep.username).toBe(USER);
    expect(rep.email).toBe(EMAIL);
    expect(rep.enabled).toBe(true);

    // The email claim reaches X3's client's id_token.
    const tok = await step('userToken', () => kcAdmin.userToken(USER, PASSWORD));
    expect(tok.id_token, 'id_token present').toBeTruthy();
    const claims = JSON.parse(Buffer.from(tok.id_token!.split('.')[1], 'base64url').toString('utf8'));
    expect(claims.sub).toBe(id);
    expect(claims.email).toBe(EMAIL);

    expect(await step('passwordWorks right', () => kcAdmin.passwordWorks(USER, PASSWORD))).toBe(true);
    expect(await step('passwordWorks wrong', () => kcAdmin.passwordWorks(USER, `${PASSWORD}x`))).toBe(false);

    // Attribute set, then removed; another field kept.
    await step('updateUser attr set', () => kcAdmin.updateUser(id, { attributes: { x3_opserv_level: ['200'] } }));
    expect((await kcAdmin.getUser(id)).attributes?.x3_opserv_level).toEqual(['200']);
    await step('updateUser attr remove', () => kcAdmin.updateUser(id, { attributes: { x3_opserv_level: null } }));
    const after = await kcAdmin.getUser(id);
    expect(after.attributes?.x3_opserv_level).toBeUndefined();
    expect(after.email).toBe(EMAIL);

    // Disabled -> the password no longer works; enabled again -> it does.
    await step('updateUser disable', () => kcAdmin.updateUser(id, { enabled: false }));
    expect(await step('passwordWorks disabled', () => kcAdmin.passwordWorks(USER, PASSWORD))).toBe(false);
    await step('updateUser enable', () => kcAdmin.updateUser(id, { enabled: true }));
    expect(await kcAdmin.passwordWorks(USER, PASSWORD)).toBe(true);

    // Group: resolve, not a member, add, member, remove, not a member.
    const gid = await step('groupId', () => kcAdmin.groupId('/x3-opers'));
    expect(gid).toMatch(/^[0-9a-f-]{36}$/);
    expect(await kcAdmin.groupId('x3-opers')).toBe(gid);
    expect(await step('isInGroup', () => kcAdmin.isInGroup(id, '/x3-opers'))).toBe(false);
    await step('addToGroup', () => kcAdmin.addToGroup(id, '/x3-opers'));
    expect(await kcAdmin.isInGroup(id, 'x3-opers')).toBe(true);
    await kcAdmin.addToGroup(id, 'x3-opers');          // idempotent
    await step('removeFromGroup', () => kcAdmin.removeFromGroup(id, '/x3-opers'));
    expect(await kcAdmin.isInGroup(id, '/x3-opers')).toBe(false);

    await step('deleteUser', () => kcAdmin.deleteUser(id));
    expect(await kcAdmin.findUser(USER)).toBeNull();
    await kcAdmin.deleteUser(id);          // already gone: not an error
    id = '';
  });

  it('brute force: three wrong relay grants from one address lock that address only; unlock releases', async () => {
    // A fresh user and documentation addresses (203.0.113.0/24).  The
    // irc-brute-force provider counts failures per (user, address) from the
    // relay's X-IRC-Client-Address; with failureFactor 3 the third locks
    // 203.0.113.7 for this user, while 203.0.113.8 stays open (all strangers
    // together have a limit of 3 x pool-factor 3 = 9).  Keycloak's default
    // detector -- or the module with the header ignored -- would lock the
    // user everywhere and record the relay's own address: the .8 login and
    // lastIPFailure below fail then.
    const bfUser = `testkcbf${tag}`;
    const addr = '203.0.113.7';
    const other = '203.0.113.8';
    bfId = await step('createUser (bf)', () => kcAdmin.createUser({ username: bfUser, password: PASSWORD }));

    bfOn = true;          // from here on afterAll turns detection off and clears the records
    await step('setBruteForce on', () => kcAdmin.setBruteForce(true));
    expect((await kcAdmin.bruteForceStatus(bfId)).disabled).toBe(false);

    for (let i = 1; i <= 3; i++) {
      const r = await step(`relayGrant wrong ${i}`, () => kcAdmin.relayGrant(bfUser, 'wrong', addr));
      expect(r.ok, `wrong password ${i}`).toBe(false);
      expect(r.error).toBe('invalid_grant');
    }

    // The status shows the user locked (the module reports "locked" when
    // any address is locked for the user) and names the end user's address.
    const locked = await step('bruteForceStatus locked', () => kcAdmin.bruteForceStatus(bfId));
    expect(locked.disabled, JSON.stringify(locked)).toBe(true);
    expect(locked.lastIPFailure, JSON.stringify(locked)).toBe(addr);

    // Locked from .7: even the right password is refused there ...
    const fromLocked = await step('relayGrant right, locked address', () => kcAdmin.relayGrant(bfUser, PASSWORD, addr));
    expect(fromLocked.ok, JSON.stringify(fromLocked)).toBe(false);
    expect(fromLocked.error).toBe('invalid_grant');
    // ... and from another address the right password still works.
    const fromOther = await step('relayGrant right, other address', () => kcAdmin.relayGrant(bfUser, PASSWORD, other));
    expect(fromOther, JSON.stringify(fromOther)).toEqual({ ok: true, status: 200 });

    await step('unlockUser', () => kcAdmin.unlockUser(bfId));
    const released = await step('bruteForceStatus released', () => kcAdmin.bruteForceStatus(bfId));
    expect(released.disabled, JSON.stringify(released)).toBe(false);

    // And the right password from the released address works again.
    const good = await step('relayGrant right, released address', () => kcAdmin.relayGrant(bfUser, PASSWORD, addr));
    expect(good, JSON.stringify(good)).toEqual({ ok: true, status: 200 });
  });

  it('an unreachable Keycloak throws "Keycloak unreachable", never false or a hang', async () => {
    // A fresh copy of the module pointed elsewhere (KEYCLOAK_URL is read at
    // import): a refused port, and for the timeout a local listener that
    // accepts and never answers (what a paused Keycloak looks like).
    const saved = process.env.KEYCLOAK_URL;
    const held: net.Socket[] = [];
    const silent = net.createServer((s) => { held.push(s); });
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    const silentPort = (silent.address() as net.AddressInfo).port;
    try {
      process.env.KEYCLOAK_URL = 'http://127.0.0.1:1';
      vi.resetModules();
      const refused = await import('../helpers/x3-keycloak');
      await expect(step('refused: passwordWorks', () => refused.kcAdmin.passwordWorks(USER, PASSWORD)))
        .rejects.toThrow(/^Keycloak unreachable \(password grant for /);
      await expect(refused.kcAdmin.findUser(USER)).rejects.toThrow(/^Keycloak unreachable \(admin token, /);

      process.env.KEYCLOAK_URL = `http://127.0.0.1:${silentPort}`;
      vi.resetModules();
      const mute = await import('../helpers/x3-keycloak');
      const t0 = Date.now();
      await expect(step('silent: passwordWorks', () => mute.kcAdmin.passwordWorks(USER, PASSWORD)))
        .rejects.toThrow(`Keycloak unreachable (password grant for ${USER}, ${mute.KC_REQUEST_TIMEOUT_MS}ms)`);
      const took = Date.now() - t0;
      expect(took).toBeGreaterThanOrEqual(mute.KC_REQUEST_TIMEOUT_MS - 500);
      expect(took).toBeLessThan(mute.KC_REQUEST_TIMEOUT_MS + 3000);
    } finally {
      if (saved === undefined) delete process.env.KEYCLOAK_URL;
      else process.env.KEYCLOAK_URL = saved;
      vi.resetModules();
      for (const s of held) s.destroy();
      silent.close();
    }
  }, 30_000);

  it('slotX3Client connects to the legacy slot', async () => {
    const nick = `kch${tag}`;
    const c = await step('slotX3Client connect', () => slotX3Client(nick));
    try {
      c.send(`WHOIS ${nick}`);
      const line = await c.waitForLine(/ 312 /, 8000);
      expect(line).toContain(SLOT.name);
    } finally {
      c.close();
    }
  });
});
