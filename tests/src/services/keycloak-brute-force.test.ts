/**
 * Keycloak brute-force detection that knows where a login came from, end to
 * end through the IRC paths (keycloak smart brute-force plan, Task 12; spec
 * §6 "Bed").  The bed's Keycloak runs the irc-brute-force provider: it
 * counts failures per (user, source address), where a relay (the confidential
 * client x3-services, attribute irc.relay = true, used by X3 AND the fork
 * ircds) names the end user's address in X-IRC-Client-Address.  With the
 * realm's numbers from setBruteForce(true) a pair (user, address) locks at 3
 * failures, the pool of strangers (every unfamiliar or unknown source of the
 * user together) at 3 x pool-factor 3 = 9; a source the user logged in from
 * is familiar and is not stopped by the pool.
 *
 * Cases:
 *  1. SASL PLAIN on a fork server: the owner's login on the hub makes the
 *     test host's address familiar; nine strangers lock the pool; the right
 *     password from a tenth stranger is refused; the owner's SASL login on
 *     the LEAF (nefarious2: the hub would answer from its cache of good
 *     logins) still succeeds.  Only true when the leaf sends the client's
 *     address: without it the login is an unknown source and the locked
 *     pool refuses it.  Both servers see the test host as the same address
 *     (172.29.0.1, the bed network's gateway).
 *  2. The same through X3: the owner's first and last logins are AuthServ
 *     AUTH on the legacy slot (X3 sends the user's address).
 *  3. One stranger, one pair: three wrong from 203.0.113.20 lock that
 *     address only; 203.0.113.21 still logs in.
 *  4. The header from a NON-relay client (the public irc-client) is ignored:
 *     three wrong under two header addresses count under the connection's
 *     own address, so the right password is refused there; the relay path
 *     from another address still works (the account is not locked).
 *  5. A relay with no header: an unknown source, pool only -- three wrong do
 *     not lock (the relay's own address is never a source), the right
 *     password through the relay succeeds, and a web login of another
 *     account from the same host succeeds.
 *  6. Two at once: after one login from each of two addresses (both
 *     familiar), twenty rounds of two simultaneous right-password relay
 *     logins from those addresses all succeed (spec §4.6: familiar sources
 *     take only their own (user, source) slot).
 *  7. Console unlock releases a pair lock.
 *  8. X3 does not limit a listed address: the bed's X3 conf lists the bed's
 *     docker subnets in keycloak_fail_shared_sources, so eleven wrong AUTHs
 *     from the test host (over X3's 10-per-address limit) are all asked of
 *     Keycloak, and after the realm's records are cleared the right password
 *     logs in.  (X3's limit itself is proven by x3kc-test, not here.)
 *
 * Every case uses its own throwaway Keycloak user (a `testkbf*` name: the
 * cleanup sweep also removes the X3 handles AUTH creates for cases 2 and 8)
 * and its own 203.0.113.x stranger addresses, and clears the realm's
 * failure records first.  Detection is turned on in beforeAll and, whatever
 * happens, off again (with the realm's own numbers) in afterAll, after every
 * record is cleared.  Wrong-password grants for one user are never sent in
 * parallel (the quick-login check locks two failures from one place less
 * than 1 ms apart).
 *
 * Needs: the bed with X3 in Keycloak mode, the irc-brute-force module in
 * Keycloak, the fork ircds and X3 that send X-IRC-Client-Address, and
 * keycloak_fail_shared_sources in X3's live conf.  Run alone:
 *   IRC_HOST=localhost X3_KEYCLOAK_MODE=1 npm test -- src/services/keycloak-brute-force.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createRawSocketClient, RawSocketClient, uniqueId, PRIMARY_SERVER, SECONDARY_SERVER,
} from '../helpers/index.js';
import type { ServerConfig } from '../helpers/index.js';
import { X3Client, NICKSERV_NICK } from '../helpers/x3-client.js';
import { KC_MODE, kcAdmin, slotX3Client, x3LogsSince } from '../helpers/x3-keycloak.js';
import { authenticateSaslPlain, SaslResult } from '../helpers/sasl.js';

const AUTHSERV = NICKSERV_NICK;
const RECOGNIZED = /I recognize you/i;
const BAD_PASSWORD = /Incorrect password/i;
const X3_LIMITED = /Too many failed logins from your address/i;
const WRONG = 'wrong-password';

/** A documentation address (RFC 5737 TEST-NET-3). */
const stranger = (n: number): string => `203.0.113.${n}`;

interface User { name: string; password: string; id: string }

describe.skipIf(!KC_MODE)('Keycloak brute force: strangers do not lock the owner out of a familiar address', () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const userIds: string[] = [];
  const clients: { close(): void }[] = [];
  let bfOn = false;

  const track = <T extends { close(): void }>(c: T): T => { clients.push(c); return c; };

  /** A fresh Keycloak user for one case (`testkbf<tag><c>`), deleted in afterAll. */
  async function makeUser(c: string): Promise<User> {
    const name = `testkbf${tag}${c}`;
    const password = `Bf${uniqueId()}!k`;
    const id = await kcAdmin.createUser({ username: name, password });
    userIds.push(id);
    return { name, password, id };
  }

  /**
   * SASL PLAIN on `server` (a fork ircd: its own Keycloak password grant),
   * then the connection is closed before registration, so no bouncer
   * session is made.
   */
  async function saslLogin(server: ServerConfig, u: User): Promise<SaslResult> {
    const c: RawSocketClient = track(await createRawSocketClient(server.host, server.port));
    await c.capLs();
    const caps = await c.capReq(['sasl']);
    expect(caps.ack, `CAP ACK sasl on ${server.name}`).toContain('sasl');
    const r = await authenticateSaslPlain(c, u.name, u.password);
    try { c.send('QUIT :done'); } catch { /* */ }
    c.close();
    return r;
  }

  /** AuthServ AUTH and every line of its reply. */
  async function auth(c: X3Client, name: string, password: string): Promise<string> {
    return (await c.serviceCmd(AUTHSERV, `AUTH ${name} ${password}`, 15000)).join('\n');
  }

  /** AUTH on a fresh client on the legacy slot (X3 sits behind it), then QUIT. */
  async function x3Login(u: User): Promise<string> {
    const c = track(await slotX3Client());
    const out = await auth(c, u.name, u.password);
    try { c.send('QUIT :done'); } catch { /* */ }
    c.close();
    return out;
  }

  /** `count` wrong relay grants for `u`, one per stranger address from `first` on. */
  async function strangersFail(u: User, first: number, count: number): Promise<void> {
    for (let n = first; n < first + count; n++) {
      const r = await kcAdmin.relayGrant(u.name, WRONG, stranger(n));
      expect(r.ok, `wrong password from ${stranger(n)}`).toBe(false);
      expect(r.error, JSON.stringify(r)).toBe('invalid_grant');
    }
  }

  beforeAll(async () => {
    bfOn = true;          // from here on afterAll clears the records and turns detection off
    await kcAdmin.setBruteForce(true);
  });

  afterEach(() => {
    for (const c of clients) { try { c.close(); } catch { /* */ } }
    clients.length = 0;
  });

  afterAll(async () => {
    // Every step runs even if an earlier one throws: the realm is left with
    // no failure records and detection OFF with its own numbers.
    try {
      if (bfOn) await kcAdmin.clearBruteForce();
    } finally {
      try {
        if (bfOn) await kcAdmin.setBruteForce(false);
      } finally {
        for (const id of userIds) {
          try { await kcAdmin.deleteUser(id); } catch { /* best effort; the cleanup sweep finds testkbf* */ }
        }
      }
    }
  }, 60_000);

  it('SASL on a fork server: the owner logs in on the leaf from a familiar address while strangers have locked the pool', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('s');

    // The owner's first login, by SASL on the hub: the test host's address is
    // familiar from now on (the hub sent it).
    const first = await saslLogin(PRIMARY_SERVER, u);
    expect(first.success, `first SASL login on the hub: ${first.error}`).toBe(true);

    // Nine strangers lock the pool (3 x pool-factor 3).
    await strangersFail(u, 1, 9);
    const st = await kcAdmin.bruteForceStatus(u.id);
    expect(st.disabled, JSON.stringify(st)).toBe(true);
    expect(st.numFailures, JSON.stringify(st)).toBe(9);

    // A tenth stranger with the RIGHT password is refused: the pool is locked.
    const tenth = await kcAdmin.relayGrant(u.name, u.password, stranger(10));
    expect(tenth.ok, `right password from a tenth stranger: ${JSON.stringify(tenth)}`).toBe(false);
    expect(tenth.error).toBe('invalid_grant');

    // The owner on the LEAF (no cache of the hub's good login there): only
    // the address the leaf sends makes this a familiar source.
    const last = await saslLogin(SECONDARY_SERVER, u);
    expect(last.success, `owner's SASL login on the leaf: ${last.numeric} ${last.error}`).toBe(true);
  }, 120_000);

  it('AUTH through X3: the owner logs in again from a familiar address while strangers have locked the pool', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('a');

    // The owner's first login, by AUTH (X3 creates the handle and sends the
    // user's address).
    expect(await x3Login(u), 'first AUTH').toMatch(RECOGNIZED);

    await strangersFail(u, 41, 9);
    const st = await kcAdmin.bruteForceStatus(u.id);
    expect(st.disabled, JSON.stringify(st)).toBe(true);
    expect(st.numFailures, JSON.stringify(st)).toBe(9);

    const tenth = await kcAdmin.relayGrant(u.name, u.password, stranger(50));
    expect(tenth.ok, `right password from a tenth stranger: ${JSON.stringify(tenth)}`).toBe(false);
    expect(tenth.error).toBe('invalid_grant');

    const last = await x3Login(u);
    expect(last, "owner's AUTH from the familiar address").toMatch(RECOGNIZED);
  }, 120_000);

  it('one stranger, one pair: three wrong from one address lock that address only', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('p');

    for (let i = 1; i <= 3; i++) {
      const r = await kcAdmin.relayGrant(u.name, WRONG, stranger(20));
      expect(r.ok, `wrong password ${i}`).toBe(false);
      expect(r.error).toBe('invalid_grant');
    }
    const st = await kcAdmin.bruteForceStatus(u.id);
    expect(st.disabled, JSON.stringify(st)).toBe(true);
    expect(st.lastIPFailure, JSON.stringify(st)).toBe(stranger(20));

    const there = await kcAdmin.relayGrant(u.name, u.password, stranger(20));
    expect(there.ok, `right password from the locked address: ${JSON.stringify(there)}`).toBe(false);
    expect(there.error).toBe('invalid_grant');

    const elsewhere = await kcAdmin.relayGrant(u.name, u.password, stranger(21));
    expect(elsewhere, `right password from another address: ${JSON.stringify(elsewhere)}`)
      .toEqual({ ok: true, status: 200 });
  }, 60_000);

  it('a non-relay client\'s X-IRC-Client-Address is ignored: failures count under the connection\'s address', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('w');

    // Three wrong through the public irc-client, the header naming two
    // different addresses.  Were the header believed, no address would
    // reach 3 (.30 twice, .31 once) and the right password below would pass.
    const headers = [stranger(30), stranger(31), stranger(30)];
    for (const h of headers) {
      const r = await kcAdmin.webGrant(u.name, WRONG, { 'X-IRC-Client-Address': h });
      expect(r.ok, `wrong password, header ${h}`).toBe(false);
      expect(r.error, JSON.stringify(r)).toBe('invalid_grant');
    }
    const st = await kcAdmin.bruteForceStatus(u.id);
    expect(st.disabled, JSON.stringify(st)).toBe(true);
    expect([stranger(30), stranger(31)], `the header's address was not counted: ${JSON.stringify(st)}`)
      .not.toContain(st.lastIPFailure);

    const right = await kcAdmin.webGrant(u.name, u.password, { 'X-IRC-Client-Address': stranger(31) });
    expect(right.ok, `right password, header ${stranger(31)}: ${JSON.stringify(right)}`).toBe(false);
    expect(right.error).toBe('invalid_grant');

    // Only the connection's address is locked, not the account: the right
    // password through the relay from an unrelated address works.
    const viaRelay = await kcAdmin.relayGrant(u.name, u.password, stranger(32));
    expect(viaRelay, `right password through the relay from ${stranger(32)}: ${JSON.stringify(viaRelay)}`)
      .toEqual({ ok: true, status: 200 });
  }, 60_000);

  it('a relay with no header is an unknown source: pool only, the relay\'s own address is never locked', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('n');
    const other = await makeUser('o');

    for (let i = 1; i <= 3; i++) {
      const r = await kcAdmin.relayGrant(u.name, WRONG);
      expect(r.ok, `wrong password ${i}, no header`).toBe(false);
      expect(r.error).toBe('invalid_grant');
    }
    // Counted in the pool only (3 of 9): nothing is locked.  Had the relay's
    // own address been the source, the pair would have locked at 3.
    const st = await kcAdmin.bruteForceStatus(u.id);
    expect(st.numFailures, JSON.stringify(st)).toBe(3);
    expect(st.disabled, JSON.stringify(st)).toBe(false);

    const right = await kcAdmin.relayGrant(u.name, u.password);
    expect(right, `right password through the relay, no header: ${JSON.stringify(right)}`)
      .toEqual({ ok: true, status: 200 });

    const web = await kcAdmin.webGrant(other.name, other.password);
    expect(web, `web login of another account from the relay's host: ${JSON.stringify(web)}`)
      .toEqual({ ok: true, status: 200 });
  }, 60_000);

  it('two logins at once from two familiar addresses both succeed, twenty rounds', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('t');
    const a = stranger(60);
    const b = stranger(61);

    // One login from each address first: both familiar (spec §4.6: a
    // familiar source takes only its own (user, source) slot; two
    // UNFAMILIAR sources at the same instant share the pool slot, and one may
    // be refused as busy by design).
    for (const addr of [a, b]) {
      const r = await kcAdmin.relayGrant(u.name, u.password, addr);
      expect(r, `first login from ${addr}: ${JSON.stringify(r)}`).toEqual({ ok: true, status: 200 });
    }

    const failures: string[] = [];
    for (let round = 1; round <= 20; round++) {
      const [ra, rb] = await Promise.all([
        kcAdmin.relayGrant(u.name, u.password, a),
        kcAdmin.relayGrant(u.name, u.password, b),
      ]);
      if (!ra.ok) failures.push(`round ${round} ${a}: ${JSON.stringify(ra)}`);
      if (!rb.ok) failures.push(`round ${round} ${b}: ${JSON.stringify(rb)}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);

  it('the console\'s unlock releases a pair lock', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('u');
    const addr = stranger(22);

    for (let i = 1; i <= 3; i++) {
      const r = await kcAdmin.relayGrant(u.name, WRONG, addr);
      expect(r.ok, `wrong password ${i}`).toBe(false);
    }
    const locked = await kcAdmin.relayGrant(u.name, u.password, addr);
    expect(locked.ok, `right password from the locked address: ${JSON.stringify(locked)}`).toBe(false);
    expect((await kcAdmin.bruteForceStatus(u.id)).disabled).toBe(true);

    await kcAdmin.unlockUser(u.id);
    const st = await kcAdmin.bruteForceStatus(u.id);
    expect(st.disabled, JSON.stringify(st)).toBe(false);

    const released = await kcAdmin.relayGrant(u.name, u.password, addr);
    expect(released, `right password after the unlock: ${JSON.stringify(released)}`)
      .toEqual({ ok: true, status: 200 });
  }, 60_000);

  it('X3 does not limit a listed address: eleven wrong AUTHs, then the right one logs in', async () => {
    await kcAdmin.clearBruteForce();
    const u = await makeUser('l');
    const since = new Date().toISOString();

    // The owner logs in once (X3 makes the handle; the test host's address
    // is familiar, so the wrong AUTHs below count in the pair only, not the
    // pool or the address's own record).
    expect(await x3Login(u), 'first AUTH').toMatch(RECOGNIZED);

    // Eleven wrong AUTHs from the test host: one more than X3's per-address
    // limit (10 per 10 minutes).  Each is asked of Keycloak (which locks the
    // pair after three and goes on answering invalid_grant).
    const c = track(await slotX3Client());
    for (let i = 1; i <= 11; i++) {
      const out = await auth(c, u.name, WRONG);
      expect(out, `wrong AUTH ${i}`).not.toMatch(X3_LIMITED);
      expect(out, `wrong AUTH ${i}`).toMatch(BAD_PASSWORD);
    }

    await kcAdmin.clearBruteForce();
    const right = await auth(c, u.name, u.password);
    expect(right, 'right AUTH after the records were cleared').not.toMatch(X3_LIMITED);
    expect(right, 'right AUTH after the records were cleared').toMatch(RECOGNIZED);

    const limited = x3LogsSince(since).split('\n')
      .filter((l) => l.includes('refused without asking Keycloak') && l.includes(u.name));
    expect(limited, 'X3 refused none of these logins itself').toEqual([]);
  }, 180_000);
});
