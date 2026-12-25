/**
 * X3 binds each handle to one Keycloak user, by id.  A login whose Keycloak
 * id differs from the stored one is refused and reported to opers (the
 * default, keycloak_id_reset 0): the stored id and the account's data stay,
 * the user stays logged in at the ircd and is nobody to X3.  The ids a
 * REBIND replaced (including a clear with *) are remembered -- up to 16,
 * newest first -- so a session that still announces one is refused as an
 * earlier owner's, never taken for a new id.
 *
 * Written for X3 in Keycloak mode (x3 feature/keycloak-backend; the bed
 * since 2026-11-21).  What that mode changes for these cases:
 * - NO ADOPTION (user's ruling, 2026-11-21): a handle with no id stored is
 *   never bound by a login; the login is refused ("not linked to a Keycloak
 *   user ... an oper binds it with REBIND") and an oper binds it with
 *   REBIND.  A name X3 has no handle for is auto-created bound to its id,
 *   after X3 looked the hub's stamp up in Keycloak -- a moment after the
 *   login, not at once, so the first binding is polled for.
 * - ACCOUNTINFO lists the replaced ids as "Previous Keycloak IDs (...): ..."
 *   (previousKcIds()).
 * - The bed's hub runs SASL_REAUTH = refresh: a logged-in connection never
 *   changes account (907), and a same-account OAUTHBEARER refresh announces
 *   nothing.  So a session cannot re-announce its id by re-authenticating;
 *   every "a login announces id X" step is a FRESH connection, made after
 *   the account's earlier connections were closed and their held bouncer
 *   ghosts reaped (oper KILL) -- otherwise the new connection would attach
 *   to the session as an alias, which X3 never sees.
 * - The REBIND-to-a-made-up-id step makes AuthServ AUTH through X3 refused
 *   as well (the same id rule), so the legacy-slot straggler of the
 *   recreate case logs in while the handle is bound to the real id.
 *
 * keycloak_id_reset 1 (the account reset) is NOT covered: the bed runs with
 * it off, and the earlier reset branches were written for LDAP mode; the
 * file skips under KC_ID_RESET=1.
 *
 * GATED behind KC_ID_BIND=1 and X3_KEYCLOAK_MODE=1.  Cleanup: the X3 handle
 * (REBIND *, OUNREGISTER FORCE) and the Keycloak user.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRawSocketClient, RawSocketClient, PRIMARY_SERVER, waitForCondition } from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl';
import { createOperClient, NICKSERV_NICK, OPSERV_NICK, X3Client } from '../helpers/x3-client';
import { createIrcOper, SLOT } from '../helpers/s2s-wire';
import { nickPresent } from '../helpers/webhook-post';
import {
  KC_MODE, kcAdmin, compactKcId, previousKcIds, ensureRebindBound, removeX3Handle, waitForX3Log, x3LogsSince,
} from '../helpers/x3-keycloak';

const RESET = process.env.KC_ID_RESET === '1';
const GATED = process.env.KC_ID_BIND !== '1' || !KC_MODE || RESET;

// 'test*' is swept by src/scripts/cleanup-tests.ts.
const tag = Math.random().toString(36).slice(2, 7);
const NAME = `testreb${tag}`;
const CHAN = `#testreb${tag}`;
const PASSWORD = 'Rebind!2026';
const PASSWORD_AFTER = 'Rebind!2026-again';
/** Ids no Keycloak user has; what an oper would type from the admin console. */
const BOGUS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const BOGUS2 = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
/** X3 remembers 16 replaced ids (KC_ID_REPLACED_MAX); 16 more REBINDs push one off the list. */
const REPLACED_MAX = 16;
const FILLERS = Array.from({ length: REPLACED_MAX }, (_, n) =>
  `6ba7b8${(0x20 + n).toString(16)}-9dad-11d1-80b4-00c04fd430c8`);
/** A "Keycloak ID:" line that is the bound id, not the "Previous Keycloak IDs" one. */
const CURRENT_ID = /(?<!Previous )Keycloak ID:/;
/** X3's look-up of a hub stamp answers within keycloak_timeout (2.5 s); generous for a busy bed. */
const BIND_WAIT_MS = 15_000;

let staff: X3Client | undefined;

/** One AuthServ (or other service) command as the file's oper (GOD ON); the reply lines joined. */
async function asOper(command: string, service: string = NICKSERV_NICK): Promise<string> {
  return (await staff!.serviceCmd(service, command)).join('\n');
}

const accountInfo = () => asOper(`ACCOUNTINFO *${NAME}`);
const currentId = (id: string) => new RegExp(`(?<!Previous )Keycloak ID:\\s*${compactKcId(id)}`);

/**
 * SASL PLAIN login on the hub.  `closed`: the server ended the connection
 * instead of welcoming it.
 */
async function login(nick: string, password: string): Promise<{ c: RawSocketClient; ok: boolean; closed: boolean }> {
  const c = await createRawSocketClient();
  await c.capLs();
  await c.capReq(['sasl']);
  const r = await authenticateSaslPlain(c, NAME, password);
  c.capEnd();
  c.register(nick);
  const first = await c.waitForLine(/ 001 | KILL \S+ :|ERROR :Closing Link/, 15000).catch(() => '');
  return { c, ok: r.success, closed: !/ 001 /.test(first) };
}

/** X3's view of who a client is: the account name, or '' when X3 has no binding. */
async function boundAccount(c: RawSocketClient): Promise<string> {
  c.clearRawBuffer();
  c.send(`PRIVMSG ${NICKSERV_NICK} :ACCOUNTINFO`);
  const line = await c.waitForLine(/Account Information for|must be authenticated/, 8000).catch(() => '');
  return /Account Information for \x02?([^\x02\s]+)/.exec(line)?.[1] ?? '';
}

/** Poll until X3 has bound the client to NAME (the auto-create follows X3's Keycloak look-up). */
async function waitBound(c: RawSocketClient, what: string): Promise<void> {
  await waitForCondition(async () => (await boundAccount(c)) === NAME,
    { timeoutMs: BIND_WAIT_MS, pollIntervalMs: 500, description: what });
}

/** Close a client and KILL its held bouncer ghost, so the account's next login announces itself. */
async function closeAndReap(c: RawSocketClient, nick: string): Promise<void> {
  try { c.send('QUIT'); } catch { /* */ }
  c.close();
  const op = await createIrcOper(PRIMARY_SERVER);
  try {
    await waitForCondition(async () => {
      op.send(`KILL ${nick} :test cleanup`);
      return !(await nickPresent(op, nick));
    }, { timeoutMs: 15_000, pollIntervalMs: 500, description: `${nick} gone after KILL` });
  } finally {
    op.send('QUIT');
    op.close();
  }
}

/** "Registered on: Mon Jan  1 00:00:00 2024" -> epoch seconds (ctime(), container in UTC). */
function registeredOn(info: string): number {
  const line = info.split('\n').find((l) => l.includes('Registered on:'));
  expect(line, `no "Registered on:" in:\n${info}`).toBeDefined();
  const t = Date.parse(`${line!.split('Registered on:')[1].trim()} UTC`);
  expect(Number.isNaN(t), `unparseable date in "${line}"`).toBe(false);
  return Math.floor(t / 1000);
}

/** A login carrying an id the handle had before (a REBIND replaced it): refused as an earlier owner's. */
function staleLine(oldId: string, nowId: string | null): RegExp {
  const now = nowId === null ? 'none' : compactKcId(nowId);   // null: the binding was cleared
  return new RegExp(`account ${NAME} with the Keycloak id it had before \\(${compactKcId(oldId)}, now ${now}\\): bind refused`);
}

/** A login carrying an id the handle never had: refused (keycloak_id_reset off). */
function refuseLine(newId: string, storedId: string): RegExp {
  return new RegExp(`account ${NAME} with a different Keycloak id \\(${compactKcId(newId)}, stored ${compactKcId(storedId)}\\): bind refused`);
}

/** Keycloak mode, no id stored: refused, never adopted (an oper binds with REBIND). */
function unboundLine(id: string): RegExp {
  return new RegExp(`logged in to account ${NAME} as Keycloak user ${compactKcId(id)}, but the account is not linked to a Keycloak user: refused`);
}

const anyReset = new RegExp(`account ${NAME} with a different Keycloak id .*: account data reset`);

describe('a different Keycloak id under a bound name (Keycloak mode)', () => {
  let idBefore = '';
  let idAfter = '';

  beforeAll(async () => {
    if (GATED) return;
    idBefore = await kcAdmin.createUser({ username: NAME, password: PASSWORD, email: `${NAME}@example.com` });
    staff = await createOperClient();
    expect(await asOper('GOD ON', OPSERV_NICK), 'GOD ON')
      .toMatch(/Security override has been enabled|already have security override enabled/);
    await ensureRebindBound(staff);
  }, 60_000);

  afterAll(async () => {
    if (GATED) return;
    try {
      if (staff) await removeX3Handle(staff, NAME);
    } finally {
      staff?.close();
      const u = await kcAdmin.findUser(NAME);
      if (u) await kcAdmin.deleteUser(u.id);
    }
  }, 90_000);

  it.skipIf(GATED)('a login with a different id than the stored one is refused and reported; the stored id and the data stay', async () => {
    const older = await login(`reb${tag}a`, PASSWORD);            // the primary, the one X3 sees
    const older2 = await login(`reb${tag}z`, PASSWORD);           // an alias of it: answered through the primary
    let fresh: Awaited<ReturnType<typeof login>> | undefined;
    try {
      expect(older.ok && !older.closed, 'first login accepted').toBe(true);
      await waitBound(older.c, 'X3 auto-created the handle after its Keycloak look-up and bound the primary');
      expect(await boundAccount(older2.c), 'the alias, through the primary').toBe(NAME);
      const before = await accountInfo();
      expect(before, 'created bound to the user\'s Keycloak id').toMatch(currentId(idBefore));
      const dateBefore = registeredOn(before);

      // Something to lose: access on a registered channel.
      staff!.send(`JOIN ${CHAN}`);
      await staff!.waitForLine(new RegExp(` JOIN :?${CHAN}`, 'i'), 5000).catch(() => '');
      await new Promise((r) => setTimeout(r, 500));                 // let the channel modes settle (skill: X3 gotcha 4)
      const reg = await staff!.registerChannel(CHAN);
      expect(reg.success, `REGISTER ${CHAN}: ${reg.lines.join(' | ')}`).toBe(true);
      const add = await staff!.addUser(CHAN, NAME, 200);
      expect(add.success, `ADDUSER: ${add.lines.join(' | ')}`).toBe(true);
      // USERS listing: the single-account ACCESS reply is worded differently and not parsed.
      const hasAccess = async () =>
        (await staff!.getAccess(CHAN)).some((a) => a.account.toLowerCase() === NAME.toLowerCase());
      expect(await hasAccess(), 'access granted').toBe(true);

      // A different id on the record, without touching Keycloak: ids no
      // user has.  The first REBIND detaches the session and remembers the
      // real id; 16 more push it off the list, so the real id is then
      // simply a different one, not a replaced one.
      const rebound = await asOper(`REBIND *${NAME} ${FILLERS[0]}`);
      expect(rebound).toMatch(/Keycloak id set/i);
      expect(rebound, 'REBIND to a new id detaches the sessions logged in under the old one').toMatch(/1 session\(s\) logged in under the previous id were detached/);
      expect(await boundAccount(older.c), 'the primary is nobody to X3 after the REBIND').toBe('');
      expect(previousKcIds(await accountInfo()), 'the real id is remembered').toContain(compactKcId(idBefore));
      for (const id of [...FILLERS.slice(1), BOGUS])
        expect(await asOper(`REBIND *${NAME} ${id}`)).toMatch(/Keycloak id set/i);
      const pushed = await accountInfo();
      expect(previousKcIds(pushed), 'the list is full').toHaveLength(REPLACED_MAX);
      expect(previousKcIds(pushed), 'the real id has dropped off the replaced list').not.toContain(compactKcId(idBefore));

      // The user logs in again: a fresh connection (a connected session
      // cannot re-authenticate under SASL_REAUTH = refresh) announces the
      // real id, which differs from the stored one.
      await closeAndReap(older.c, `reb${tag}a`);
      await closeAndReap(older2.c, `reb${tag}z`);
      const since = new Date().toISOString();
      fresh = await login(`reb${tag}g`, PASSWORD);
      expect(fresh.ok && !fresh.closed, 'the login is accepted at the ircd; nobody is disconnected').toBe(true);
      await waitForX3Log(refuseLine(idBefore, BOGUS), since);
      expect(await boundAccount(fresh.c), 'the user is nobody to X3').toBe('');
      expect(x3LogsSince(since), 'and the account was not reset').not.toMatch(anyReset);

      const after = await accountInfo();
      expect(after, 'the stored id is kept').toMatch(currentId(BOGUS));
      expect(previousKcIds(after), 'the announced id was not taken for a replaced one').not.toContain(compactKcId(idBefore));
      expect(registeredOn(after), 'the registration date is untouched').toBe(dateBefore);
      expect(await hasAccess(), 'channel access survives').toBe(true);
    } finally {
      older.c.close();
      older2.c.close();
      if (fresh) await closeAndReap(fresh.c, `reb${tag}g`);
      await closeAndReap(older.c, `reb${tag}a`).catch(() => {});
      await closeAndReap(older2.c, `reb${tag}z`).catch(() => {});
      try {
        const un = await staff!.unregisterChannel(CHAN);
        const code = /UNREGISTER \S+ (\S+)/.exec(un.lines.join('\n'))?.[1];
        if (code) await staff!.unregisterChannel(CHAN, code);
        staff!.send(`PART ${CHAN}`);
      } catch { /* best effort */ }
    }
  }, 240_000);

  it.skipIf(GATED)('a login carrying an id that a REBIND replaced is refused as an earlier owner\'s, never a reset', async () => {
    // The previous case left the handle on BOGUS.  REBIND to another id
    // remembers BOGUS; the user's real id still matches nothing.
    expect(await asOper(`REBIND *${NAME} ${BOGUS2}`)).toMatch(/Keycloak id set/i);
    const set = await accountInfo();
    expect(set).toMatch(currentId(BOGUS2));
    expect(previousKcIds(set)[0], 'REBIND remembers the id it replaced, newest first').toBe(compactKcId(BOGUS));

    const since = new Date().toISOString();
    const c = await login(`reb${tag}b`, PASSWORD);              // a plain login: the ghosts were reaped
    try {
      expect(c.ok && !c.closed, 'login accepted at the ircd').toBe(true);
      await waitForX3Log(refuseLine(idBefore, BOGUS2), since);
      expect(await boundAccount(c.c), 'refused by X3').toBe('');
    } finally {
      await closeAndReap(c.c, `reb${tag}b`);
    }
    expect(await accountInfo(), 'the stored id is untouched').toMatch(currentId(BOGUS2));
    expect(x3LogsSince(since), 'no reset').not.toMatch(anyReset);
  }, 120_000);

  it.skipIf(GATED)('a recreated Keycloak user is refused by X3; a session of the previous owner is untouched', async () => {
    // Back to the real id so the previous owner can be logged in through
    // AuthServ (an AUTH whose Keycloak id differs from the stored one is
    // refused by the same rule as an announced one).
    expect(await asOper(`REBIND *${NAME} ${idBefore}`)).toMatch(/Keycloak id set/i);

    // A straggler: a session of the OLD owner on the legacy slot (a separate
    // X3 user, authenticated through AuthServ before the recreate).
    const straggler = await createRawSocketClient(SLOT.host, SLOT.port);
    let fresh: Awaited<ReturnType<typeof login>> | undefined;
    try {
      await straggler.capLs(); straggler.capEnd();
      straggler.register(`reb${tag}l`);
      await straggler.waitForNumeric('001', 25000);
      await new Promise((r) => setTimeout(r, 300));                 // the welcome burst (skill: settle after 001)
      straggler.clearRawBuffer();
      straggler.send(`PRIVMSG ${NICKSERV_NICK} :AUTH ${NAME} ${PASSWORD}`);
      await straggler.waitForLine(/recogni[sz]e you|now identified|authenticated/i, 15000);
      expect(await boundAccount(straggler), 'the straggler is logged in before the recreate').toBe(NAME);

      const oldId = (await kcAdmin.findUser(NAME))!.id;
      await kcAdmin.deleteUser(oldId);
      idAfter = await kcAdmin.createUser({ username: NAME, password: PASSWORD_AFTER, email: `${NAME}@example.com` });
      expect(idAfter, 'a recreated user has a new id').not.toBe(oldId);

      const since = new Date().toISOString();
      fresh = await login(`reb${tag}c`, PASSWORD_AFTER);
      expect(fresh.ok, 'SASL accepted the recreated user').toBe(true);
      expect(fresh.closed, 'not disconnected').toBe(false);
      await waitForX3Log(refuseLine(idAfter, idBefore), since);
      expect(await boundAccount(fresh.c), 'X3 refused the login').toBe('');
      expect(await boundAccount(straggler), 'nothing changed hands: the straggler is still the account\'s user').toBe(NAME);
      expect(x3LogsSince(since), 'no reset').not.toMatch(anyReset);
    } finally {
      if (fresh) await closeAndReap(fresh.c, `reb${tag}c`);
      try { straggler.send('QUIT'); straggler.close(); } catch { /* */ }
    }
    const info = await accountInfo();
    expect(info, 'the stored id is kept').toMatch(currentId(idBefore));
    expect(previousKcIds(info)[0], 'the remembered ids are untouched').toBe(compactKcId(BOGUS2));
  }, 180_000);

  it.skipIf(GATED)('REBIND to * clears the binding; the next login is refused (no adoption) until an oper REBINDs it', async () => {
    const cleared = await asOper(`REBIND *${NAME} *`);
    expect(cleared).toMatch(/binding cleared/i);
    const info = await accountInfo();
    expect(info, 'no id is bound').not.toMatch(CURRENT_ID);
    expect(previousKcIds(info)[0], 'the cleared id is remembered as a replaced one').toBe(compactKcId(idBefore));

    // The recreated user's id: never stored, so not a replaced one -- an
    // unlinked handle, which Keycloak mode never binds by name.
    let since = new Date().toISOString();
    const next = await login(`reb${tag}d`, PASSWORD_AFTER);
    try {
      expect(next.closed, 'the login is accepted at the ircd').toBe(false);
      await waitForX3Log(unboundLine(idAfter), since);
      expect(await boundAccount(next.c), 'the new id is not adopted').toBe('');
    } finally {
      await closeAndReap(next.c, `reb${tag}d`);
    }
    expect(await accountInfo(), 'still unbound').not.toMatch(CURRENT_ID);

    // The oper binds it; the user's next login goes through.
    expect(await asOper(`REBIND *${NAME} ${idAfter}`)).toMatch(/Keycloak id set/i);
    since = new Date().toISOString();
    const bound = await login(`reb${tag}h`, PASSWORD_AFTER);
    try {
      expect(bound.ok && !bound.closed, 'login accepted').toBe(true);
      await waitBound(bound.c, 'X3 bound the login once the oper set the id');
      expect(x3LogsSince(since), 'nothing refused').not.toMatch(new RegExp(`account ${NAME} .*refused`));
    } finally {
      await closeAndReap(bound.c, `reb${tag}h`);
    }
    expect(await accountInfo(), 'the account is on the recreated user\'s id').toMatch(currentId(idAfter));
  }, 120_000);

  it.skipIf(GATED)('every id a change replaced is remembered, not only the last one', async () => {
    // The previous case left the handle on the recreated user's id.  Two
    // changes put that id second on the list; a single remembered id
    // (before 2026-10-22, deferred-items C2) knew only BOGUS and took the
    // login for another recreate.
    expect(await asOper(`REBIND *${NAME} ${BOGUS}`)).toMatch(/Keycloak id set/i);
    expect(await asOper(`REBIND *${NAME} ${BOGUS2}`)).toMatch(/Keycloak id set/i);
    const prev = previousKcIds(await accountInfo());
    expect(prev[0], 'the newest replaced id').toBe(compactKcId(BOGUS));
    expect(prev[1], 'and the one before it').toBe(compactKcId(idAfter));

    const since = new Date().toISOString();
    const c = await login(`reb${tag}e`, PASSWORD_AFTER);
    try {
      expect(c.ok && !c.closed, 'login accepted at the ircd').toBe(true);
      await waitForX3Log(staleLine(idAfter, BOGUS2), since);
      expect(await boundAccount(c.c), 'refused by X3').toBe('');
    } finally {
      await closeAndReap(c.c, `reb${tag}e`);
    }
    expect(await accountInfo(), 'the stored id is untouched').toMatch(currentId(BOGUS2));
    expect(x3LogsSince(since), 'no reset').not.toMatch(anyReset);
  }, 120_000);

  it.skipIf(GATED)('REBIND to * detaches the sessions logged in, and a login still carrying the cleared id cannot take it back', async () => {
    // Back to the recreated user's real id, given in the 22-character form X3
    // itself prints, so that a live session can log in under it.
    expect(await asOper(`REBIND *${NAME} ${compactKcId(idAfter)}`), 'REBIND takes the compact form').toMatch(/Keycloak id set/i);
    const c = await login(`reb${tag}f`, PASSWORD_AFTER);
    try {
      expect(c.ok && !c.closed, 'login accepted').toBe(true);
      await waitBound(c.c, 'bound under the stored id');

      const cleared = await asOper(`REBIND *${NAME} *`);
      expect(cleared).toMatch(/binding cleared/i);
      expect(cleared, 'clearing detaches the sessions logged in under the id').toMatch(/1 session\(s\) logged in under the previous id were detached/);
      expect(await boundAccount(c.c), 'the session is nobody to X3').toBe('');
      // Detached, not dropped: still connected, and still logged in at the ircd.
      c.c.clearRawBuffer();
      c.c.send(`WHOIS reb${tag}f`);
      const whois = await c.c.waitForLine(/ 330 \S+ \S+ (\S+) /, 8000).catch(() => '');
      expect(whois, 'the ircd still shows the account').toMatch(new RegExp(` 330 \\S+ \\S+ ${NAME} `, 'i'));
    } finally {
      await closeAndReap(c.c, `reb${tag}f`);
    }

    // The same user logs in again and announces the cleared id (the
    // connection itself cannot re-authenticate under SASL_REAUTH = refresh).
    // Before 2026-10-22 the cleared handle adopted it back; it is a
    // replaced id, which is checked before the unlinked-handle rule.
    const since = new Date().toISOString();
    const again = await login(`reb${tag}i`, PASSWORD_AFTER);
    try {
      expect(again.ok && !again.closed, 'login accepted at the ircd').toBe(true);
      await waitForX3Log(staleLine(idAfter, null), since);
      expect(await boundAccount(again.c), 'refused: the cleared id is a replaced one').toBe('');
    } finally {
      await closeAndReap(again.c, `reb${tag}i`);
    }
    expect(await accountInfo(), 'the handle did not take it back').not.toMatch(CURRENT_ID);
  }, 180_000);

  it.skipIf(GATED)('refuses a value that is neither a Keycloak UUID nor the compact form', async () => {
    expect(await asOper(`REBIND *${NAME} not-an-id`)).toMatch(/Keycloak ID/i);
  }, 60_000);
});
