import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  IRC_OPER,
  authenticateSaslPlain,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  waitParsedServerLines,
  ircOper,
  lastNick,
  type CheckBouncerState,
  type IRCMessage,
} from '../helpers/index.js';
import { createX3Client } from '../helpers/x3-client';
import { createLeafOperClient, leafAddress, whoisAccount } from '../helpers/webhook-post';

/**
 * A bouncer session without a Keycloak id takes the id of a login that
 * Keycloak itself confirmed (nefarious2 #330), and what that does to an
 * oper grant made before the id was known (nefarious2 #328).
 *
 * A session is bound to one Keycloak user by that user's id. A session
 * that began with a login through services (AuthServ AUTH on a registered
 * connection) has none: X3's account stamp carries no id. When a later
 * login of the account joins it as a device, and Keycloak answered that
 * login itself, the session takes the login's id: the device's server
 * tells the others with one "BX U <primary> :kcid=<id>".
 *
 * Only a login Keycloak answered gives its id. One answered from the
 * server's password cache (SASL_POSCACHE_TTL) proves nothing now: the
 * device attaches, and the session stays without an id.
 *
 * An oper grant the session's record holds from before it had an id was
 * made for a user nobody can name. It is dropped from the STORED record
 * only, on every server by itself, so that a restart does not hand it to
 * the user the session now belongs to. No connection loses +o, and no
 * clear of the grant goes on the wire (a clear de-opers the user on its
 * own server). A grant made when the session already had its id names
 * that id and stays.
 *
 * The bed: the session's primary is on the hub, the device logs in on the
 * leaf. The link is watched through the hub's parse log (every line the
 * hub received from a server). "Nothing was sent" is read from the lines
 * before a fence: a message the device sends to a client on the hub after
 * it attached, which travels the same link after everything its server
 * sent for the attach.
 *
 * The cases set SASL_POSCACHE_TTL on the leaf (0 = every login is asked of
 * Keycloak) and put its old value back.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const same = (a: string | undefined, b: string): boolean => (a ?? '').toLowerCase() === b.toLowerCase();
const lastParam = (m: IRCMessage): string => m.params[m.params.length - 1] ?? '';
const tag = (): string => Math.random().toString(36).slice(2, 8);
/** A `docker logs --since` mark, one second back (the clocks' slack). */
const isoNow = (): string => new Date(Date.now() - 1000).toISOString();

const HUB_CONTAINER = 'nefarious' as const;
const LEAF_CONTAINER = 'nefarious2' as const;
const TTL = 'SASL_POSCACHE_TTL';
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;
/** A Keycloak user id in its compact wire form. */
const KC_ID = /^[A-Za-z0-9_-]{22}$/;

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function tryCheck(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/**
 * What CHECK shows of the client `nick` itself: its numeric
 * ("Nick:: <nick> (<YYXXX>)") and the Keycloak id its server holds for it
 * ("Keycloak id:: <id>", a line that is only there when it has one).
 */
async function identityOf(op: RawSocketClient, nick: string): Promise<{ numeric: string; kcId: string }> {
  const lines = (await tryCheck(op, nick))?.rawLines ?? [];
  const nickLine = lines.find(l => /^\s*Nick::/.test(l)) ?? '';
  const idLine = lines.find(l => /Keycloak id::/.test(l)) ?? '';
  return {
    numeric: /\(([A-Za-z0-9[\]]{5})\)/.exec(nickLine)?.[1] ?? '',
    kcId: /Keycloak id::\s*(\S+)/.exec(idLine)?.[1] ?? '',
  };
}

/** The first line `c` got after line `mark` that `pred` accepts, waiting up to `ms`; null when none came. */
async function lineAfter(c: RawSocketClient, mark: number, pred: (m: IRCMessage) => boolean,
  ms: number): Promise<IRCMessage | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = c.allParsedLines.slice(mark).find(pred);
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(100);
  }
}

/** `from` says `text` to `to`'s nick; true once `to` has it (asked again once after 8 s). */
async function tell(from: RawSocketClient, to: RawSocketClient, text: string): Promise<boolean> {
  const mark = to.allParsedLines.length;
  const got = (m: IRCMessage): boolean => m.command === 'PRIVMSG' && lastParam(m) === text;
  for (let i = 0; i < 2; i++) {
    from.send(`PRIVMSG ${lastNick(to)} :${text}`);
    if (await lineAfter(to, mark, got, 8000)) return true;
  }
  return false;
}

/**
 * The server lines the hub parsed since `since`, up to (not including) the
 * first that carries `fence`; null when the fence did not show in 15 s.
 */
async function hubLinesBefore(since: string, fence: string): Promise<string[] | null> {
  const lines = await waitParsedServerLines(HUB_CONTAINER, since, ls => ls.some(l => l.includes(fence)), 15_000);
  const at = lines.findIndex(l => l.includes(fence));
  return at < 0 ? null : lines.slice(0, at);
}

/** The lines of a server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: string, parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** The lines of the leaf's own log (its container output) since `since` that contain `part`. */
function leafLog(since: string, part: string): string[] {
  const r = spawnSync('docker', ['logs', '--since', since, LEAF_CONTAINER],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter(l => l.includes(part));
}

/** `GET <name>` from `op`: the value its 284 reports, or '' when none came. */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const line = await op
    .waitForLine(new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000)
    .catch(() => '');
  return /: (\S+)\s*$/.exec(line)?.[1] ?? '';
}

/** `SET <name> <value>` from `op`, then GET until it reads `value` (up to ~10 s). */
async function setFeature(op: RawSocketClient, name: string, value: string): Promise<void> {
  op.send(`SET ${name} ${value}`);
  for (let i = 0; i < 6; i++) {
    await sleep(500);
    if ((await getFeature(op, name)) === value) return;
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

/** The user's own mode letters as its server reports them (221). */
async function ownModes(c: RawSocketClient, nick: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`MODE ${nick}`);
  const m = await c.waitForNumeric('221', 8000);
  return m.params[1] ?? '';
}

/** ownModes() until they include +o (up to ~8 s); the last answer. */
async function modesUntilOper(c: RawSocketClient, nick: string): Promise<string> {
  let modes = '';
  for (let i = 0; i < 5; i++) {
    modes = await ownModes(c, nick);
    if (modes.includes('o')) return modes;
    await sleep(1500);
  }
  return modes;
}

/** CHECK is for opers only: refused with 481 (or 517), else answered. */
async function checkAllowed(c: RawSocketClient, nick: string): Promise<'refused' | 'allowed'> {
  c.clearRawBuffer();
  c.send(`CHECK ${nick}`);
  const reply = await c.waitForParsedLine(
    m => m.command === '481' || m.command === '517'
      || /^(28[6-9]|290|291)$/.test(m.command), 10_000);
  return (reply.command === '481' || reply.command === '517') ? 'refused' : 'allowed';
}

/** The MODE lines `c` got after line `mark` that take o or O from `nick`. */
function minusO(c: RawSocketClient, mark: number, nick: string): string[] {
  return c.allParsedLines.slice(mark)
    .filter(m => m.command === 'MODE' && same(m.params[0], nick) && /-[a-zA-Z]*[oO]/.test(m.params[1] ?? ''))
    .map(m => m.raw);
}

describe('bouncer: a session without a Keycloak id takes the id of a login Keycloak confirmed', () => {
  /** Every connection of a case: closed at its end. */
  const clients: RawSocketClient[] = [];
  /** Session primaries: hold turned off before they close. */
  const primaries: RawSocketClient[] = [];
  /** Connections that became opers: -o before they close. */
  const opered: { c: RawSocketClient; nick: string }[] = [];
  const pool: string[] = [];
  const accounts: string[] = [];
  /** The leaf's SASL_POSCACHE_TTL from before a case changed it, until it is put back. */
  let leafTtlOwed: string | null = null;

  afterEach(async () => {
    // A case puts the leaf's setting back itself; this is for one that
    // could not (its oper connection died).
    if (leafTtlOwed !== null) {
      try {
        const leaf = leafAddress();
        const op = (await createLeafOperClient(leaf.host, leaf.port)) as unknown as RawSocketClient;
        await setFeature(op, TTL, leafTtlOwed);
        leafTtlOwed = null;
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not put the leaf's ${TTL} back to ${leafTtlOwed}: ${(err as Error).message}`);
      }
    }
    for (const { c, nick } of opered) {
      try { c.send(`MODE ${nick} -o`); } catch { /* gone */ }
    }
    if (opered.length) await sleep(1000);
    opered.length = 0;
    for (const c of primaries) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    primaries.length = 0;
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    clients.length = 0;
    await sleep(1000);
    // A case that failed half way may leave a session behind: an oper ends
    // whatever the accounts still have.
    if (accounts.length) {
      try {
        const op = await ircOper();
        for (const account of accounts) {
          for (let i = 0; i < 3; i++) {
            op.clearRawBuffer();
            op.send(`BOUNCER ORESET ${account}`);
            const r = await op.waitForParsedLine(
              m => (m.command === 'NOTE' || m.command === 'FAIL') && m.params[0] === 'BOUNCER', 8000)
              .catch(() => null);
            if (!r || r.command === 'FAIL') break;   // NO_SUCH_SESSION: nothing left
          }
        }
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not end leftover sessions: ${(err as Error).message}`);
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 120_000);

  /** Skip unless the leaf is up; a pool account, an oper on each server, the leaf's address. */
  async function bed(ctx: { skip: () => void }): Promise<{
    account: string; password: string; hubOp: RawSocketClient; leafOp: RawSocketClient;
    leaf: { host: string; port: number };
  }> {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push(acc.account);
    const leaf = leafAddress();
    const hubOp = await ircOper();
    clients.push(hubOp);
    const leafOp = (await createLeafOperClient(leaf.host, leaf.port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    return { account: acc.account, password: acc.password, hubOp, leafOp, leaf };
  }

  /** Set the leaf's SASL_POSCACHE_TTL, remembering the value to put back. */
  async function leafTtl(leafOp: RawSocketClient, value: string, before: string): Promise<void> {
    leafTtlOwed = before;
    await setFeature(leafOp, TTL, value);
  }

  /** Put the leaf's SASL_POSCACHE_TTL back (a case's `finally`). */
  async function leafTtlBack(leafOp: RawSocketClient, before: string): Promise<void> {
    try {
      await setFeature(leafOp, TTL, before);
      leafTtlOwed = null;
    } catch (err) {
      console.warn(`${TTL} not put back by the case (${(err as Error).message}); the cleanup tries again`);
    }
  }

  /**
   * A session that began with a login through services: a connection
   * registers on the hub with no SASL, logs in with AuthServ AUTH, and
   * turns hold on (a login made after registration joins no session by
   * itself). Its user carries no Keycloak id, so the session has none.
   */
  async function servicesSession(hubOp: RawSocketClient, account: string, password: string, nick: string):
    Promise<{ p: RawSocketClient; sess: string; pNum: string }> {
    const p = await createX3Client(nick);
    clients.push(p);
    const auth = await p.auth(account, password, 20_000);
    expect(auth.success, `setup: AuthServ takes the login (${auth.error ?? auth.lines.join(' | ')})`).toBe(true);
    let now = '';
    for (let i = 0; i < 10 && !same(now, account); i++) {
      now = await whoisAccount(p, nick);
      if (!same(now, account)) await sleep(500);
    }
    expect(now.toLowerCase(), 'setup: the hub has the login').toBe(account.toLowerCase());
    const who = await identityOf(hubOp, nick);
    expect(who.numeric, "setup: the primary's numeric").toMatch(NUMERIC);
    expect(who.kcId, 'setup: a login through services carries no Keycloak id').toBe('');
    expect(await bouncerEnableHold(p), 'setup: hold on').toBe(true);
    primaries.push(p);
    const info = await bouncerInfo(p);
    expect(info?.state, 'setup: hold on made the session').toBe('active');
    const sess = info?.sessionId ?? '';
    expect(sess, "setup: the session's id").not.toBe('');
    return { p, sess, pNum: who.numeric };
  }

  /** /OPER on `c`; the grant line ("BS O <account> <sessid> <time> <block>[ kcid=<id>]") the leaf got for it. */
  async function operUp(c: RawSocketClient, nick: string, account: string, sess: string): Promise<string> {
    const since = isoNow();
    c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await c.waitForNumeric('381', 8000);
    opered.push({ c, nick });
    const grantRe = new RegExp(
      ` BS O ${reEscape(account)} ${reEscape(sess)} \\d+ ${reEscape(IRC_OPER.name)}(?: kcid=\\S+)?\\s*$`, 'i');
    const lines = await waitParsedServerLines(LEAF_CONTAINER, since, ls => ls.some(l => grantRe.test(l)), 10_000);
    return lines.find(l => grantRe.test(l)) ?? '';
  }

  /** A SASL PLAIN login of the account on the leaf that attaches to the session as a device. */
  async function deviceOnLeaf(account: string, password: string, leaf: { host: string; port: number },
    nick: string): Promise<RawSocketClient> {
    const r = await createSaslBouncerClient(account, password,
      { host: leaf.host, port: leaf.port, nick: uniqueNick('idd') });
    clients.push(r.client);
    expect(r.nick, "the leaf login attached as a device of the session (it has the primary's nick)").toBe(nick);
    return r.client;
  }

  /** Both connections are still opers: no -o reached either, each reports +o, and CHECK answers each. */
  async function bothStillOpers(p: RawSocketClient, mP: number, d: RawSocketClient, nick: string): Promise<void> {
    expect(await modesUntilOper(p, nick), 'the primary reports +o').toContain('o');
    expect(await modesUntilOper(d, nick), 'the device reports +o').toContain('o');
    expect(minusO(p, mP, nick), 'no MODE -o reached the primary').toEqual([]);
    expect(minusO(d, 0, nick), 'no MODE -o reached the device').toEqual([]);
    expect(await checkAllowed(p, nick), 'an oper-only command still works for the primary').toBe('allowed');
    expect(await checkAllowed(d, nick), 'an oper-only command still works for the device').toBe('allowed');
  }

  // Before the change no id line leaves the leaf: the session stays without
  // an id (the count below is 0). On the first version of the change the
  // leaf also sent a clear of the grant, which took +o from the primary:
  // there the clear and the MODE -o are what fail.
  it('a device whose login Keycloak confirmed gives the session its id, with one line on the link; an oper of before keeps +o on both connections', async (ctx) => {
    const { account, password, hubOp, leafOp, leaf } = await bed(ctx);
    const nick = uniqueNick('idp');
    const ttlBefore = await getFeature(leafOp, TTL);
    expect(ttlBefore, `setup: the leaf reports its ${TTL}`).toMatch(/^\d+$/);
    try {
      // Every login on the leaf is asked of Keycloak.
      await leafTtl(leafOp, '0', ttlBefore);

      const { p, sess, pNum } = await servicesSession(hubOp, account, password, nick);
      const grant = await operUp(p, nick, account, sess);
      expect(grant, 'setup: the oper grant reached the leaf').not.toBe('');
      expect(grant, 'setup: it names no Keycloak user (the session has no id)').not.toMatch(/ kcid=/);
      expect(await modesUntilOper(p, nick), 'setup: the primary is +o').toContain('o');

      const mP = p.allParsedLines.length;
      const since = isoNow();
      const d = await deviceOnLeaf(account, password, leaf, nick);

      // Everything the leaf sent for the attach is before this on the link.
      const fence = `id-fence-${tag()}`;
      expect(await tell(d, hubOp, fence), 'setup: the device reaches a client on the hub').toBe(true);
      const before = await hubLinesBefore(since, fence);
      expect(before, "setup: the fence is in the hub's parse log").not.toBeNull();
      const kcidRe = new RegExp(`(?:^| )BX U ${reEscape(pNum)} :kcid=(\\S+)`);
      const told = (before ?? []).filter(l => kcidRe.test(l));
      expect(told, 'the leaf told the hub the id the session took, once').toHaveLength(1);
      const id = kcidRe.exec(told[0] ?? '')?.[1] ?? '';
      expect(id, 'a Keycloak id in its wire form').toMatch(KC_ID);
      const clearRe = new RegExp(` BS O ${reEscape(account)} ${reEscape(sess)}\\s*$`, 'i');
      expect((before ?? []).filter(l => clearRe.test(l)), 'no clear of the oper grant came with it').toEqual([]);

      // ... and whatever the hub sent the leaf in answer is before this.
      expect(await tell(hubOp, leafOp, `id-back-${tag()}`), 'setup: the hub reaches a client on the leaf').toBe(true);
      await bothStillOpers(p, mP, d, nick);

      // The id, where an oper can see it: the hub now holds it for the
      // session's user, who had none.
      expect((await identityOf(hubOp, nick)).kcId, 'CHECK on the hub shows the id for the primary').toBe(id);
      expect.soft(userLog(LEAF_CONTAINER, [`session ${sess} of `, `adopts Keycloak id ${id}`]).length,
        "the leaf's user log has the adoption").toBeGreaterThan(0);
      // The stored grant of before the id is dropped on the hub, and only
      // there in the record: the log line is the one place that shows it
      // without a restart.
      expect.soft(userLog(HUB_CONTAINER, [`session ${sess} of `, `takes Keycloak id ${id}`,
        'is dropped (no connection is de-opered)']).length,
        "the hub's user log has the stored grant's drop").toBeGreaterThan(0);
    } finally {
      await leafTtlBack(leafOp, ttlBefore);
    }
  }, 180_000);

  // A control: it reads the same before the change. It fails on a build
  // that sends an id line, a clear or a -o at every attach, or drops a
  // grant that names the session's own id.
  it('a grant made when the session already had its id stays: a second login sends no id line and takes +o from nobody', async (ctx) => {
    const { account, password, hubOp, leafOp, leaf } = await bed(ctx);
    const nick = uniqueNick('idp');
    const ttlBefore = await getFeature(leafOp, TTL);
    expect(ttlBefore, `setup: the leaf reports its ${TTL}`).toMatch(/^\d+$/);
    try {
      // The device's login is asked of Keycloak: the kind that could give an id.
      await leafTtl(leafOp, '0', ttlBefore);

      // The session begins with a SASL login: it has that login's id.
      const sinceLogin = isoNow();
      const rp = await createSaslBouncerClient(account, password, { nick });
      const p = rp.client;
      clients.push(p);
      expect(rp.nick, 'setup: the primary registered under its own nick').toBe(nick);
      expect(await bouncerEnableHold(p), 'setup: hold on').toBe(true);
      primaries.push(p);
      const sess = (await bouncerInfo(p))?.sessionId ?? '';
      expect(sess, "setup: the session's id").not.toBe('');
      const who = await identityOf(hubOp, nick);
      expect(who.numeric, "setup: the primary's numeric").toMatch(NUMERIC);
      expect(who.kcId, 'setup: a SASL login carries its Keycloak id').toMatch(KC_ID);
      const kcidRe = new RegExp(`(?:^| )BX U ${reEscape(who.numeric)} :kcid=(\\S+)`);
      // The hub told the leaf the id when it made the session. (This is
      // also the proof that the watch below can see such a line.)
      const made = (await waitParsedServerLines(LEAF_CONTAINER, sinceLogin, ls => ls.some(l => kcidRe.test(l)), 10_000))
        .filter(l => kcidRe.test(l));
      expect(made.length, "setup: the hub told the leaf the session's id when it made the session").toBeGreaterThan(0);
      expect(kcidRe.exec(made[0] ?? '')?.[1], "setup: and it is the login's").toBe(who.kcId);

      const grant = await operUp(p, nick, account, sess);
      expect(grant, 'setup: the oper grant reached the leaf').not.toBe('');
      expect(grant, "setup: it names the session's Keycloak user").toContain(` kcid=${who.kcId}`);
      expect(await modesUntilOper(p, nick), 'setup: the primary is +o').toContain('o');

      const mP = p.allParsedLines.length;
      const since = isoNow();
      const d = await deviceOnLeaf(account, password, leaf, nick);

      const fence = `id-fence-${tag()}`;
      expect(await tell(d, hubOp, fence), 'setup: the device reaches a client on the hub').toBe(true);
      const before = await hubLinesBefore(since, fence);
      expect(before, "setup: the fence is in the hub's parse log").not.toBeNull();
      expect((before ?? []).filter(l => kcidRe.test(l)), 'the leaf sent no id line for the attach').toEqual([]);
      const clearRe = new RegExp(` BS O ${reEscape(account)} ${reEscape(sess)}\\s*$`, 'i');
      expect((before ?? []).filter(l => clearRe.test(l)), 'and no clear of the oper grant').toEqual([]);

      expect(await tell(hubOp, leafOp, `id-back-${tag()}`), 'setup: the hub reaches a client on the leaf').toBe(true);
      await bothStillOpers(p, mP, d, nick);
      expect((await identityOf(hubOp, nick)).kcId, 'the session keeps the id it began with').toBe(who.kcId);
      expect.soft(userLog(LEAF_CONTAINER, [`session ${sess} of `, 'adopts Keycloak id']),
        'the leaf adopted nothing').toEqual([]);
      expect.soft(userLog(HUB_CONTAINER, [`session ${sess} of `, 'takes Keycloak id']),
        'the hub dropped no stored grant').toEqual([]);
    } finally {
      await leafTtlBack(leafOp, ttlBefore);
    }
  }, 180_000);

  // Before the change the first half reads the same (no login gave an id
  // then); the second half fails there, with no id line at all. On a build
  // that takes the id of any login, cached or not, the first half fails.
  it('a login answered from the password cache gives the session no id; the next one, which Keycloak confirms, does', async (ctx) => {
    const { account, password, hubOp, leafOp, leaf } = await bed(ctx);
    const nick = uniqueNick('idp');
    const ttlBefore = await getFeature(leafOp, TTL);
    expect(ttlBefore, `setup: the leaf reports its ${TTL}`).toMatch(/^\d+$/);
    // Long enough for the case: the leaf's own value, or the default.
    const cacheTtl = Number(ttlBefore) >= 120 ? ttlBefore : '300';
    try {
      // A fresh cache entry for the account's password on the leaf: with
      // the cache off the login is asked of Keycloak, and its answer is
      // kept. The connection closes before it registers, so it makes no
      // session and joins none.
      await leafTtl(leafOp, '0', ttlBefore);
      const c = await createRawSocketClient(leaf.host, leaf.port);
      try {
        await c.capLs();
        await c.capReq(['sasl']);
        const first = await authenticateSaslPlain(c, account, password, 20_000);
        expect(first.success, `setup: the login that fills the cache is accepted (${first.error ?? ''})`).toBe(true);
        await c.waitForNumeric('903', 5000).catch(() => undefined);
      } finally {
        c.close();
      }
      await setFeature(leafOp, TTL, cacheTtl);

      const { p, sess, pNum } = await servicesSession(hubOp, account, password, nick);
      const kcidRe = new RegExp(`(?:^| )BX U ${reEscape(pNum)} :kcid=(\\S+)`);

      // The first device: the same password, seconds later. The cache answers.
      const since = isoNow();
      const d1 = await deviceOnLeaf(account, password, leaf, nick);
      const fence1 = `id-fence-${tag()}`;
      expect(await tell(d1, hubOp, fence1), 'setup: the first device reaches a client on the hub').toBe(true);
      const before1 = await hubLinesBefore(since, fence1);
      expect(before1, "setup: the first fence is in the hub's parse log").not.toBeNull();
      expect((before1 ?? []).filter(l => kcidRe.test(l)),
        'the cached login attached and no id line went out').toEqual([]);
      // Keycloak was not asked for it: the leaf logs each login Keycloak
      // confirmed, and has none for the account since the device began.
      // (If the last check of this case finds no such line either, this
      // one proves nothing.)
      const confirmed = `SASL PLAIN: Successful authentication for ${account} (client`;
      expect.soft(leafLog(since, confirmed), 'the leaf asked Keycloak nothing for the first device').toEqual([]);
      expect.soft((await identityOf(hubOp, nick)).kcId, 'the primary still has no Keycloak id on the hub').toBe('');
      expect.soft(userLog(LEAF_CONTAINER, [`session ${sess} of `, 'adopts Keycloak id']),
        'the leaf adopted nothing').toEqual([]);

      // The second device: the cache off again, so Keycloak answers. The
      // session was still without an id, and takes this login's.
      await setFeature(leafOp, TTL, '0');
      const d2 = await deviceOnLeaf(account, password, leaf, nick);
      const fence2 = `id-fence-${tag()}`;
      expect(await tell(d2, hubOp, fence2), 'setup: the second device reaches a client on the hub').toBe(true);
      const before2 = await hubLinesBefore(since, fence2);
      expect(before2, "setup: the second fence is in the hub's parse log").not.toBeNull();
      const told = (before2 ?? []).filter(l => kcidRe.test(l));
      expect(told, 'the confirmed login gave the session its id, with one line').toHaveLength(1);
      const id = kcidRe.exec(told[0] ?? '')?.[1] ?? '';
      expect(id, 'a Keycloak id in its wire form').toMatch(KC_ID);
      expect((await identityOf(hubOp, nick)).kcId, 'CHECK on the hub shows the id for the primary').toBe(id);
      expect.soft(leafLog(since, confirmed).length, 'the leaf logged the login Keycloak confirmed').toBeGreaterThan(0);
      // Both devices are still there.
      for (const [d, which] of [[d1, 'first'], [d2, 'second']] as const) {
        d.send(`PING :id-${which}`);
        const pong = await d.waitForParsedLine(
          m => m.command === 'PONG' && lastParam(m) === `id-${which}`, 8000).catch(() => null);
        expect(pong, `the ${which} device is still connected`).not.toBeNull();
      }
      expect((await bouncerInfo(p))?.live, 'the session has its three connections').toBe(3);
    } finally {
      await leafTtlBack(leafOp, ttlBefore);
    }
  }, 180_000);
});
