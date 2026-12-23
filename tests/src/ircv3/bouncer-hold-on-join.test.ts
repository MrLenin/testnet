import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  SLOT_NAME,
  SLOT,
  HUB_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  linkPresent,
  waitLink,
  lastNick,
  closedOrKilled,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  connectClient,
  ownNick,
  getKeycloakAdminToken,
  IRC_OPER,
  type CheckBouncerState,
  type CountedMember,
  type Counters,
} from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl';
import { ensureWebhookListener, withoutWebhookListener } from '../helpers/keycloak-listener';
import { createRawSocketClient } from '../helpers/ircv3-client';
import { createLeafOperClient, leafAddress, whoisAccount } from '../helpers/webhook-post';
import { linkFakeServer } from '../helpers/fake-server.js';
import { netemOn, netemOffAll } from '../helpers/netem.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;
const HUB2_NAME = 'hub2.fractalrealities.net';
/** SESSION_CONFLICT's text: it fits the previous Keycloak user's session, a
 * session whose primary is of another identity, and a client already in a
 * session of another identity (fix round 2, N6). */
const CONFLICT_TEXT = 'The session and this connection belong to different identities; ask an operator';

/**
 * Turning hold on joins the account's session (W3 12c-2b; user decision
 * 2026-10-27: "they're only supposed to get the one").
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A client of the account that is
 * in no session -- it logged in while the account's hold preference was
 * off -- turns hold on (MODE +b, BOUNCER SET HOLD on, PERSISTENCE SET ON)
 * while the account already has a session. Before 12c-2b each of the
 * three made a second, parallel session (the bed allows five); now the
 * client joins the one session, as a fresh login of the account would:
 *  - its old face leaves once everywhere, L included (one QUIT, one
 *    msgid), and its socket is told PART for each of its own channels
 *    (U1);
 *  - it takes the primary's face (NICK echo first), is a device of the
 *    primary in the primary's channels, and the other fork server files
 *    it as one (a fresh BX C);
 *  - when the session's primary is our own held ghost, the client takes
 *    the slot (BX P ghost -> client on L).
 * A join the session refuses (another Keycloak user's, full, TLS) gives
 * FAIL and sets nothing, with nothing on the wire (U2). The client's own
 * +b is not the test of that: the hold preference is account-wide
 * (nefarious 16b4ec17), so the session's primary turning hold on has
 * already made every connection of the account on its server +b.
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so the cases take hub2 off.
 */

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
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

/** The record's own primary slot as CHECK -b prints it ("BouncerSession:: <sessid> <state> <hs_client|->"). */
function sessionSlot(st: CheckBouncerState | null): string | undefined {
  const line = st?.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
}

/** The numeric CHECK prints for `nick` itself ("Nick:: <nick> (<YYXXX>)"), or ''. */
async function numericOf(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const line = st?.rawLines.find(l => /^\s*Nick::/.test(l)) ?? '';
  return /\(([A-Za-z0-9[\]]{5})\)/.exec(line)?.[1] ?? '';
}

/** The session id CHECK shows for the client `nick` itself ('' when none). */
async function clientSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const line = st?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/** Whether CHECK files the client `nick` in a bouncer session (its "Bouncer Session::" block). */
async function inSession(op: RawSocketClient, nick: string): Promise<boolean> {
  const st = await check(op, nick);
  return (st?.rawLines ?? []).some(l => /^Bouncer Session::/.test(l.trim()));
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server for `account`. */
async function accountRows(op: RawSocketClient, account: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  const re = new RegExp(` 780 \\S+ ${reEscape(account)} `, 'i');
  return rows.filter(r => re.test(r));
}

/** The P10 lines among `lines` that name `numeric` as their source or as a word. */
function naming(lines: string[], numeric: string): string[] {
  const re = new RegExp(`(?:^| |:|,)${reEscape(numeric)}(?: |$|,|:)`);
  return lines.filter(l => re.test(l.replace(/^@\S+ /, '')));
}

/** The token (command) of a P10 line, after its tags and source. */
function token(line: string): string {
  return line.replace(/^@\S+ /, '').split(' ')[1] ?? '';
}

/** Send `line` from `c`; the first line `done` accepts (8 s), or ''. */
async function reply(c: RawSocketClient, line: string, done: (raw: string) => boolean, ms = 8000): Promise<string> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(line);
  const deadline = Date.now() + ms;
  for (;;) {
    const m = c.allParsedLines.slice(mark).find(x => done(x.raw));
    if (m) return m.raw;
    if (Date.now() >= deadline) return '';
    await sleep(100);
  }
}

/** `c`'s user modes, from MODE <nick> (221). */
async function umodes(c: RawSocketClient, nick: string): Promise<string> {
  const r = await reply(c, `MODE ${nick}`, raw => / 221 /.test(raw));
  return / 221 \S+ :?(\S*)/.exec(r)?.[1] ?? '';
}

/** Wait until `c` has a line matching `pred` after `mark` (up to `ms`). */
async function seen(c: RawSocketClient, mark: number, pred: (raw: string) => boolean, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (c.allParsedLines.slice(mark).some(m => pred(m.raw))) return true;
    await sleep(100);
  }
  return false;
}

/** NAMES `chan` as `c` sees it: the member tokens, sorted. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .sort();
}

/** The channels `c` holds an INVITE to (INVITE with no target: 336 ... 337). */
async function invites(c: RawSocketClient): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send('INVITE');
  await c.waitForParsedLine(m => m.command === '337', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '336')
    .map(m => (m.params[m.params.length - 1] ?? '').toLowerCase());
}

/** The lines of the hub's user log (ircd-user.log) that contain `text`. */
function hubUserLog(text: string): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', 'nefarious', 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => l.includes(text));
}

/** The hub is still up after `since`: its container runs, `op` (on it) gets
 * an answer, and its log has no failed assertion. */
async function hubStillUp(op: RawSocketClient, since: string): Promise<void> {
  const running = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', 'nefarious'],
    { encoding: 'utf8' }).trim();
  expect(running, 'the hub container is up').toBe('true');
  const tag = `w3c1-${Date.now()}`;
  op.send(`PING :${tag}`);
  const pong = await op.waitForParsedLine(
    m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === tag, 8000).catch(() => null);
  expect(pong?.command, 'the hub answers').toBe('PONG');
  const log = spawnSync('docker', ['logs', '--since', since, 'nefarious'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const lines = `${log.stdout ?? ''}\n${log.stderr ?? ''}`.split('\n')
    .filter(l => /Assertion failure|Assertion .* failed|assertion failed|SIGABRT|core dumped/i.test(l));
  expect(lines, 'no failed assertion in the hub log').toEqual([]);
}

describe('bouncer: turning hold on joins the account\'s session', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  /** Features a case changed on a server: restored after it. */
  const features: { where: 'hub' | 'leaf'; name: string; value: string }[] = [];
  let hub2WasLinked = false;

  // The Keycloak cases switch the realm's webhook listener off for a
  // DELETE and a POST: a run that died inside that window is healed here.
  beforeAll(async () => { netemOffAll(); await ensureWebhookListener(); }, 60_000);
  afterAll(async () => { netemOffAll(); await ensureWebhookListener(); }, 60_000);

  afterEach(async () => {
    netemOffAll();
    for (const f of features) {
      try {
        const { host, port } = f.where === 'hub' ? PRIMARY_SERVER : leafAddress();
        const op = f.where === 'hub' ? await ircOper() : (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
        op.send(`SET ${f.name} ${f.value}`);
        await sleep(500);
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not restore ${f.name} on the ${f.where}: ${(err as Error).message}`);
      }
    }
    features.length = 0;
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('hjc') });
          await bouncerDisableHold(r.client);
          const left = (await bouncerInfo(r.client))?.sessionId;
          if (left) {
            r.client.send(`BOUNCER RESET ${left}`);
            await sleep(1000);
          }
          try { r.client.send('QUIT'); } catch { /* reset closed it */ }
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  }, 180_000);

  /** Skip unless the prod graph is up; a pool account. */
  async function prodGraph(ctx: { skip: () => void }): Promise<{ account: string; password: string }> {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  /** An oper on the hub (hub2 taken off), one on the leaf, one on the slot. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; slotOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    hub2WasLinked = (await dropHub2(hubOp)) || hub2WasLinked;
    const { host, port } = leafAddress();
    const leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const slotOp = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotOp);
    return { hubOp, leafOp, slotOp };
  }

  /** The account's hold preference off (a throwaway login in no session):
   * the next logins of the account are in no session. */
  async function holdOff(account: string, password: string): Promise<void> {
    const q = await createSaslBouncerClient(account, password, { nick: uniqueNick('hq') });
    expect(await bouncerDisableHold(q.client), 'hold off').toBe(true);
    q.client.send('QUIT');
    q.client.close();
    await sleep(1500);
  }

  /** A login of the account in no session, on the hub or the leaf. */
  async function plainLogin(account: string, password: string, where: 'hub' | 'leaf', nick: string,
    extraCaps: string[] = [], realname?: string): Promise<RawSocketClient> {
    const { host, port } = where === 'hub' ? PRIMARY_SERVER : leafAddress();
    const r = await createSaslBouncerClient(account, password, { host, port, nick, extraCaps, realname });
    bouncers.push(r.client);
    expect(r.nick, `${nick} registered under its own nick`).toBe(nick);
    expect((await bouncerInfo(r.client))?.state, `${nick} is in no session`).toBe('none');
    return r.client;
  }

  /** An IRC operator on the hub that may send METADATA (the cap gates it). */
  async function metadataOper(): Promise<RawSocketClient> {
    const op = await connectClient(PRIMARY_SERVER, 'hmdop', ['batch', 'draft/metadata-2']);
    clients.push(op);
    op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.waitForNumeric('381', 8000);
    return op;
  }

  /**
   * The bed realm's admin API for throwaway users ("test*": swept by the
   * cleanup script), or null when there is no admin token.
   */
  async function kcAdmin(): Promise<{
    make: (user: string, pw: string) => Promise<string>;
    id: (user: string) => Promise<string>;
    remove: (id: string) => Promise<void>;
    token: (user: string, pw: string) => Promise<string>;
  } | null> {
    const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';
    let admin = '';
    try { admin = await getKeycloakAdminToken(); } catch { /* none */ }
    if (!admin) return null;
    const kc = async (path: string, init: RequestInit = {}): Promise<Response> => {
      admin = await getKeycloakAdminToken();
      return fetch(`${KC}/admin/realms/testnet${path}`, {
        ...init, headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
      });
    };
    const id = async (user: string): Promise<string> =>
      ((await (await kc(`/users?username=${encodeURIComponent(user)}&exact=true`)).json())[0]?.id) ?? '';
    return {
      id,
      make: async (user, pw) => {
        const res = await kc('/users', { method: 'POST', body: JSON.stringify({
          username: user, enabled: true, emailVerified: true, email: `${user}@example.com`,
          credentials: [{ type: 'password', value: pw, temporary: false }] }) });
        if (!res.ok && res.status !== 409) throw new Error(`create ${user}: ${res.status}`);
        return id(user);
      },
      remove: async (uid) => { if (uid) await kc(`/users/${uid}`, { method: 'DELETE' }); },
      token: async (user, pw) => {
        const res = await fetch(`${KC}/realms/testnet/protocol/openid-connect/token`, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'password', client_id: 'irc-client', username: user, password: pw }),
        });
        if (!res.ok) throw new Error(`token for ${user}: ${res.status}`);
        return (await res.json()).access_token;
      },
    };
  }

  /** The Keycloak id CHECK shows for `nick` on `op`'s server, or ''. */
  async function kcIdOf(op: RawSocketClient, nick: string): Promise<string> {
    return /Keycloak id::\s*(\S+)/.exec((await check(op, nick))?.rawLines.find(l => /Keycloak id::/.test(l)) ?? '')?.[1] ?? '';
  }

  /**
   * An account change of the hub's client `nick` to `account` made by a
   * server, as services make one (X3's rename of a logged-in user): a fake
   * P10 leaf (helpers/fake-server.ts, the hub's fuzz Connect block) links
   * in, sends `AC <numeric> M <account> 0 <id>` -- the form a fork server
   * itself sends for a Keycloak account: timestamp 0, the compact Keycloak
   * id -- and leaves again. ms_account only requires a server source.
   *
   * Since #223 a SASL re-authentication can no longer change a logged-in
   * client's account (sasl_reauth_refused()), so this is the one way left
   * to put a session's connection under another account; the bed's X3
   * cannot RENAME a Keycloak account. Returns once both fork servers show
   * `nick` under `account` and the fake server is gone from LINKS.
   */
  async function servicesAccountChange(hubOp: RawSocketClient, leafOp: RawSocketClient, nick: string,
    account: string, kcUuid: string): Promise<void> {
    const num = await numericOf(hubOp, nick);
    expect(num, `setup: ${nick}'s numeric on the hub`).toMatch(NUMERIC);
    const id = Buffer.from(kcUuid.replace(/-/g, ''), 'hex').toString('base64url');
    expect(id, `setup: ${account}'s compact Keycloak id`).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const fake = await linkFakeServer();
    try {
      fake.send(`${fake.numeric} AC ${num} M ${account} 0 ${id}`);
      await fake.roundTrip();
      // The hub applied it once the round trip is back; the leaf has it
      // when the hub's relay arrives (no ordering with our sockets: poll).
      for (const [op, where] of [[hubOp, 'hub'], [leafOp, 'leaf']] as const) {
        let now = '';
        for (let i = 0; i < 20 && now.toLowerCase() !== account.toLowerCase(); i++) {
          now = await whoisAccount(op, nick);
          if (now.toLowerCase() !== account.toLowerCase()) await sleep(500);
        }
        expect(now, `setup: the ${where} shows ${nick} logged in as ${account} after the services AC M`).toBe(account);
      }
      expect(await kcIdOf(hubOp, nick), `setup: the hub took ${account}'s Keycloak id from the AC M`).toBe(id);
    } finally {
      await fake.squit('hold-on-join: services account change done');
    }
    expect(await waitLink(hubOp, fake.name, false, 15_000), 'setup: the fake server left the hub').toBe(true);
    expect(await waitLink(leafOp, fake.name, false, 15_000), 'setup: the fake server left the leaf').toBe(true);
  }

  /** A SASL PLAIN login of `user` on the hub as `nick` (no other cap). */
  async function plainSasl(user: string, pw: string, nick: string): Promise<RawSocketClient> {
    const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    bouncers.push(c);
    await c.capLs();
    await c.capReq(['sasl']);
    expect((await authenticateSaslPlain(c, user, pw)).success, `${nick} logs in as ${user}`).toBe(true);
    c.capEnd();
    c.register(nick);
    await c.waitForNumeric('001', 15_000);
    await sleep(500);
    return c;
  }

  /** `op`'s session rows of `account`, polled until there are `want` (or 10 s). */
  async function rowsSettle(op: RawSocketClient, account: string, want: number): Promise<string[]> {
    let rows: string[] = [];
    for (let i = 0; i < 20; i++) {
      rows = await accountRows(op, account);
      if (rows.length === want) break;
      await sleep(500);
    }
    return rows;
  }

  /** Both fork servers' counters against the roles of the account's connections. */
  async function countersMatch(hubOp: RawSocketClient, leafOp: RawSocketClient, hubZ0: Counters,
    leafZ0: Counters, members: CountedMember[], when: string): Promise<void> {
    // The baselines were read with hub2 dropped (opers()), and hub2 connects
    // back by itself every 30 s: a case that takes longer than that would be
    // compared with five more servers on the map than its baseline had.
    if (hub2WasLinked) await dropHub2(hubOp);
    const hubWant = expectedCounters(hubZ0, HUB_NAME, members);
    expect.soft(await settledCounters(hubOp, hubWant), `the hub's counters ${when}`).toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, members);
    expect.soft(await settledCounters(leafOp, leafWant), `the leaf's counters ${when}`).toEqual(leafWant);
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  /** The P10 lines the slot parsed since `since` naming `num`, waiting until `done` holds. */
  async function slotNaming(since: string, num: string, done: (ls: string[]) => boolean): Promise<string[]> {
    const lines = await waitParsedServerLines(SLOT.container, since, ls => done(naming(ls, num)), 10_000);
    return naming(lines, num);
  }

  /**
   * Test 1 (design item 13): J, a hub login in no session, sets +b while P,
   * another hub login, holds the account's session. J joins it.
   */
  it('a local client in no session that sets +b joins the session of a live primary of ours: its face quits once, its socket is told, every server files it as the primary\'s device', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('hx');
    const J0 = uniqueNick('hj');
    const pChan = uniqueChannel('w3hp');
    const jChan = uniqueChannel('w3hj');

    // Observers of J's channel on the hub and the leaf (message tags: the
    // QUIT's msgid), and the slot's oper in both channels.
    const hubObs = await connectClient(PRIMARY_SERVER, 'hob', ['message-tags']);
    clients.push(hubObs);
    const leafObs = await connectClient({ host: leafHost, port: leafPort, name: 'leaf' }, 'lob', ['message-tags']);
    clients.push(leafObs);
    for (const c of [hubObs, leafObs, slotOp]) {
      c.send(`JOIN ${jChan}`);
      await c.waitForLine(new RegExp(` JOIN :?${reEscape(jChan)}`, 'i'), 8000);
    }
    slotOp.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(` JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    // J has setname and a realname of its own: the face it takes is P's.
    const pReal = `w3hj P ${X}`;
    const j = await plainLogin(account, password, 'hub', J0, ['message-tags', 'setname'], `w3hj J ${J0}`);
    const p = await plainLogin(account, password, 'hub', X, [], pReal);
    j.send(`JOIN ${jChan}`);
    await slotOp.waitForLine(new RegExp(`:${reEscape(J0)}!\\S+ JOIN :?${reEscape(jChan)}`, 'i'), 8000);
    p.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(`:${reEscape(X)}!\\S+ JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "P's session").not.toBe('');
    const pNum = await numericOf(hubOp, X);
    const jNum = await numericOf(hubOp, J0);
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    expect(jNum, "J's numeric").toMatch(NUMERIC);
    await sleep(1000);

    const mJ = j.allParsedLines.length;
    const mH = hubObs.allParsedLines.length;
    const mL = leafObs.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(2000);

    // J is in P's session, with P's face.
    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the primary\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);

    // J's socket: PART of its own channel (by its old face), then the NICK
    // echo, then the session's channel.
    const jLines = j.allParsedLines.slice(mJ);
    const partAt = jLines.findIndex(m => m.command === 'PART' && m.source?.nick === J0
      && (m.params[0] ?? '').toLowerCase() === jChan.toLowerCase());
    const nickAt = jLines.findIndex(m => m.command === 'NICK' && m.source?.nick === J0
      && (m.params[0] ?? '').toLowerCase() === X.toLowerCase());
    const joinAt = jLines.findIndex(m => m.command === 'JOIN'
      && (m.params[0] ?? '').toLowerCase() === pChan.toLowerCase());
    expect(partAt, `J was told PART ${jChan}`).toBeGreaterThanOrEqual(0);
    expect(nickAt, 'J was told its NICK change').toBeGreaterThan(partAt);
    expect(joinAt, `J was told JOIN ${pChan}`).toBeGreaterThan(nickAt);
    // Its realname is P's: told by SETNAME (setname), after the NICK echo.
    const setnameAt = jLines.findIndex(m => m.command === 'SETNAME');
    expect(setnameAt, 'J was told SETNAME').toBeGreaterThan(nickAt);
    expect(jLines[setnameAt]?.params[0], "P's realname").toBe(pReal);
    expect(jLines.filter(m => m.command === 'SETNAME'), 'one SETNAME').toHaveLength(1);
    expect(jLines.some(m => m.command === '353' && m.raw.includes(pChan)), `J got NAMES for ${pChan}`).toBe(true);
    expect(jLines.filter(m => m.command === 'QUIT' || m.command === 'ERROR'), 'J was told no QUIT').toEqual([]);

    // One QUIT of J's old face, one msgid, on the hub and the leaf.
    const quitOf = (c: RawSocketClient, mark: number) => c.allParsedLines.slice(mark)
      .filter(m => m.command === 'QUIT' && m.source?.nick === J0);
    await seen(leafObs, mL, raw => new RegExp(`^(?:@\\S+ )?:${reEscape(J0)}!\\S+ QUIT `).test(raw));
    const hq = quitOf(hubObs, mH);
    const lq = quitOf(leafObs, mL);
    expect(hq.map(m => m.params[0]), 'the hub observer saw one QUIT of J').toEqual([`Attached to ${X}'s session`]);
    expect(lq.map(m => m.params[0]), 'the leaf observer saw one QUIT of J').toEqual([`Attached to ${X}'s session`]);
    expect(hq[0]?.tags?.msgid, 'the QUIT carries a msgid').toBeTruthy();
    expect(lq[0]?.tags?.msgid, 'one msgid on both servers').toBe(hq[0]?.tags?.msgid);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'QUIT' && m.source?.nick === J0)
      .map(m => m.params[0]), 'the slot saw one QUIT of J').toEqual([`Attached to ${X}'s session`]);

    // The slot heard Q(J) and nothing else that names J: no N, KILL or BX.
    const sl = await slotNaming(since, jNum, ls => ls.some(l => token(l) === 'Q'));
    expect(sl.filter(l => token(l) === 'Q'), 'exactly one Q of J reached the slot').toHaveLength(1);
    expect(sl.filter(l => ['N', 'D', 'BX'].includes(token(l))), 'no N, KILL or BX naming J reached the slot').toEqual([]);

    // Both fork servers file J as P's device.
    const hubSt = await check(hubOp, X);
    const leafSt = await check(leafOp, X);
    expect(hubSt?.primary?.numeric, "the hub's X is P").toBe(pNum);
    expect(leafSt?.primary?.numeric, "the leaf's X is P").toBe(pNum);
    expect(hubSt?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the hub files J as P's alias").toBe(pNum);
    expect(leafSt?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the leaf files J as P's alias").toBe(pNum);
    expect(hubSt?.aliases.find(a => a.numeric === jNum)?.sessid, "J carries the session's id").toBe(sess);
    expect(await names(hubObs, jChan), `${jChan} on the hub no longer lists J`).not.toContain(J0);

    // J speaks as P toward the slot.
    const msg = `w3hj-${Date.now()}`;
    const mS2 = slotOp.allParsedLines.length;
    j.send(`PRIVMSG ${pChan} :${msg}`);
    expect(await seen(slotOp, mS2, raw => raw.includes(msg)), "J's PRIVMSG reached the slot").toBe(true);
    const got = slotOp.allParsedLines.slice(mS2).find(m => m.raw.includes(msg));
    expect(got?.source?.nick, 'from P\'s face').toBe(X);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }], 'after the join');

    // P leaves: J is promoted, and the slot sees no QUIT of X.
    const mS3 = slotOp.allParsedLines.length;
    const since3 = new Date().toISOString();
    p.send('QUIT :w3 12c-2b primary leaves');
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(3000);
    expect(closedOrKilled(j, mJ), 'J survives P').toEqual([]);
    expect(slotOp.allParsedLines.slice(mS3).filter(m => m.command === 'QUIT' && m.source?.nick === X),
      'the slot saw no QUIT of X').toEqual([]);
    expect((await check(hubOp, X))?.primary?.numeric, 'J is the primary now').toBe(jNum);
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(pNum)} ${reEscape(jNum)} `);
    expect((await waitParsedServerLines(SLOT.container, since3, ls => ls.some(l => bxP.test(l)))).filter(l => bxP.test(l)),
      'the slot renumbered P to J').toHaveLength(1);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after the promote');
  }, 240_000);

  /**
   * Item 6 (12c-2a carry 6): the joiner takes P's face whole, its hidden
   * host included -- a J with +x joining a P without it loses +x (told in
   * the core's one MODE line) and shows P's host.
   */
  it("a joiner with +x takes the face of a primary without it: -x, and the primary's host", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('xx');
    const J0 = uniqueNick('xj');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    await holdOff(account, password);
    const j = await plainLogin(account, password, 'hub', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await umodes(j, J0), 'J has +x').toMatch(/x/);
    // P shows its real host (HOST_HIDING_STYLE 3 lets it remove +x).
    expect(await reply(p, `MODE ${X} -x`, raw => / MODE /.test(raw) || / 4\d\d /.test(raw)), 'P drops +x').toMatch(/-x/);
    expect(await umodes(p, X), 'P has no +x').not.toMatch(/x/);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const opNick = ownNick(hubOp);
    // P's face, as a line of P's shows it to the hub oper.
    const faceOf = async (c: RawSocketClient, tag: string): Promise<string> => {
      const mark = hubOp.allParsedLines.length;
      c.send(`PRIVMSG ${opNick} :${tag}`);
      await seen(hubOp, mark, raw => raw.includes(tag));
      return hubOp.allParsedLines.slice(mark).find(m => m.raw.includes(tag))?.source?.full ?? '';
    };
    const pFace = await faceOf(p, `w3hx-p-${Date.now()}`);
    expect(pFace, "P's face").toMatch(new RegExp(`^${reEscape(X)}!`));
    expect(await faceOf(j, `w3hx-j0-${Date.now()}`), "J's own face before").not.toBe(pFace);

    const mJ = j.allParsedLines.length;
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(1500);
    const modeLines = j.allParsedLines.slice(mJ).filter(m => m.command === 'MODE');
    expect(modeLines.some(m => /-[A-Za-z]*x/.test(m.params.slice(1).join(' '))), 'J was told -x').toBe(true);
    expect(await umodes(j, X), 'J has no +x').not.toMatch(/x/);
    expect(await faceOf(j, `w3hx-j1-${Date.now()}`), "J speaks with P's face").toBe(pFace);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }], 'after the join');
  }, 180_000);

  /**
   * Test 2: the same with J on the leaf: the leaf's copy of the session
   * names P (the hub's client) as its primary, and J is filed under it.
   */
  it('a leaf client in no session that sets +b joins the hub\'s session; the leaf\'s copy keeps P as its primary, and a later leaf login attaches to it', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const X = uniqueNick('rx');
    const J0 = uniqueNick('rj');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'leaf', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "P's session").not.toBe('');
    const pNum = await numericOf(hubOp, X);
    const jNum = await numericOf(leafOp, J0);
    expect(jNum, "J's numeric").toMatch(NUMERIC);
    // The leaf must have read P's BS C before J acts (see test 6).
    expect(await rowsSettle(leafOp, account, 1), "setup: the leaf knows P's session").toHaveLength(1);

    const mJ = j.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(2000);

    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the primary\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
    expect(sessionSlot(await check(leafOp, X)), "the leaf's copy has P in its primary slot").toBe(pNum);
    const leafSt = await check(leafOp, X);
    expect(leafSt?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the leaf files J as P's alias").toBe(pNum);
    expect((await check(hubOp, X))?.aliases.find(a => a.numeric === jNum)?.primaryNumeric,
      "the hub files J as P's alias").toBe(pNum);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);

    // L heard Q(J), relayed by the hub, and nothing else naming J.
    const sl = await slotNaming(since, jNum, ls => ls.some(l => token(l) === 'Q'));
    expect(sl.filter(l => token(l) === 'Q'), 'exactly one Q of J reached the slot').toHaveLength(1);
    expect(sl.filter(l => ['N', 'D', 'BX'].includes(token(l))), 'no N, KILL or BX naming J reached the slot').toEqual([]);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'KILL'), 'no KILL on the slot').toEqual([]);

    // A later leaf login attaches to the session as P's device.
    const { host: leafHost, port: leafPort } = leafAddress();
    const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('rl') });
    bouncers.push(r2.client);
    await sleep(1500);
    expect(lastNick(r2.client).toLowerCase(), 'the leaf login carries the primary\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(r2.client))?.sessionId, "the leaf login is in P's session").toBe(sess);
    expect(await accountRows(leafOp, account), 'still one session on the leaf').toHaveLength(1);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }, { role: 'alias', home: LEAF_NAME }],
      'after the join');
  }, 240_000);

  /**
   * Test 3: P's session is held on the hub (its ghost G); J, a hub client
   * in no session, sets +b: it joins and then takes the slot. L hears
   * Q(J) and then BX P G->J.
   */
  it('a local client that sets +b while our ghost holds the session takes the slot: the slot hears Q(J), then BX P from the ghost to J', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const X = uniqueNick('gx');
    const J0 = uniqueNick('gj');
    const pChan = uniqueChannel('w3hg');
    slotOp.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(` JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'hub', J0);
    const p = await plainLogin(account, password, 'hub', X);
    p.send(`JOIN ${pChan}`);
    await slotOp.waitForLine(new RegExp(`:${reEscape(X)}!\\S+ JOIN :?${reEscape(pChan)}`, 'i'), 8000);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const gNum = await numericOf(hubOp, X);
    const jNum = await numericOf(hubOp, J0);
    expect(gNum, "P's numeric").toMatch(NUMERIC);
    // P's connection drops: the hub holds the session (G).
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let state = '';
    for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
      state = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(state)) await sleep(500);
    }
    expect(state, 'the hub holds the session').toMatch(/HOLDING/);

    const mJ = j.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(3000);

    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the session\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, 'J is in the session').toBe(sess);
    const hubSt = await check(hubOp, X);
    expect(hubSt?.primary?.numeric, 'J holds the slot').toBe(jNum);
    expect(hubSt?.rawLines.find(l => /Session state::/.test(l)), 'the session is live again').toMatch(/ACTIVE/);
    expect((await check(leafOp, X))?.primary?.numeric, "the leaf's X is J").toBe(jNum);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);

    // L: Q(J), then BX P G -> J.
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(gNum)} ${reEscape(jNum)} `);
    const lines = await waitParsedServerLines(SLOT.container, since, ls => ls.some(l => bxP.test(l)), 10_000);
    const q = lines.findIndex(l => naming([l], jNum).length > 0 && token(l) === 'Q');
    const bx = lines.findIndex(l => bxP.test(l));
    expect(q, 'the slot heard Q(J)').toBeGreaterThanOrEqual(0);
    expect(bx, 'then BX P from the ghost to J').toBeGreaterThan(q);
    expect(lines.filter(l => bxP.test(l)), 'one BX P').toHaveLength(1);
    expect(naming(lines, jNum).filter(l => ['N', 'D'].includes(token(l))), 'no N or KILL for J').toEqual([]);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'QUIT' && m.source?.nick === X),
      'the slot saw no QUIT of X').toEqual([]);
    expect(await names(slotOp, pChan), `the slot keeps X in ${pChan}`).toContain(X);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after the join and promote');
  }, 240_000);

  /**
   * Test 4: the session is held on the hub; J, a leaf client in no
   * session, sets +b: the session moves to J (the hub's BX C receiver
   * promotes it, as for a leaf login).
   */
  it('a leaf client that sets +b while the hub\'s ghost holds the session takes the session over', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp, slotOp } = await opers();
    const X = uniqueNick('mx');
    const J0 = uniqueNick('mj');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'leaf', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const gNum = await numericOf(hubOp, X);
    const jNum = await numericOf(leafOp, J0);
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let state = '';
    for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
      state = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(state)) await sleep(500);
    }
    expect(state, 'the hub holds the session').toMatch(/HOLDING/);

    const mJ = j.allParsedLines.length;
    const mS = slotOp.allParsedLines.length;
    const since = new Date().toISOString();
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(3000);

    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), 'J carries the session\'s nick').toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, 'J is in the session').toBe(sess);
    expect((await check(hubOp, X))?.primary?.numeric, "the hub's X is J").toBe(jNum);
    expect((await check(leafOp, X))?.primary?.numeric, "the leaf's X is J").toBe(jNum);
    expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(gNum)} ${reEscape(jNum)} `);
    const lines = await waitParsedServerLines(SLOT.container, since, ls => ls.some(l => bxP.test(l)), 10_000);
    const q = lines.findIndex(l => naming([l], jNum).length > 0 && token(l) === 'Q');
    expect(q, 'the slot heard Q(J)').toBeGreaterThanOrEqual(0);
    expect(lines.findIndex(l => bxP.test(l)), 'then BX P from the ghost to J').toBeGreaterThan(q);
    expect(slotOp.allParsedLines.slice(mS).filter(m => m.command === 'QUIT' && m.source?.nick === X),
      'the slot saw no QUIT of X').toEqual([]);

    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: LEAF_NAME }], 'after the move');
  }, 240_000);

  /**
   * Test 5 (U2): a join the session refuses gives FAIL, changes nothing
   * and puts nothing on the wire. The bed can build two of the three
   * refusals with a feature: the session full (BOUNCER_MAX_ALIASES) and
   * TLS required (BOUNCER_REQUIRE_TLS); another Keycloak user's session is
   * its own case below.
   *
   * J's +b: the hold preference is account-wide and mode-synced (nefarious
   * 16b4ec17, user decision 2026-11-01): P's BOUNCER SET HOLD on writes the
   * account's row, and the row sets +b on every connection of the account
   * on P's server, J included -- told as its own MODE (umode_sync_apply).
   * That path joins no session (only a client's own hold-on command does),
   * so J is +b and in no session when it asks. The refusal sets nothing:
   * J's modes are exactly what they were before each refused attempt, and
   * no MODE line reaches it.
   *
   * The TLS row's J is refused the join and nothing else: a plaintext
   * login beside its account's session keeps the account's other bouncer
   * commands (PERSISTENCE STATUS answers it).  P, a plaintext primary from
   * before the setting was turned on, is in its session.
   */
  for (const refusal of [
    { name: 'full', feature: 'BOUNCER_MAX_ALIASES', on: '1', off: '4', code: 'SESSION_FULL',
      text: 'Account already has an active session on this network' },
    { name: 'TLS', feature: 'BOUNCER_REQUIRE_TLS', on: 'TRUE', off: 'FALSE', code: 'TLS_REQUIRED',
      text: 'Bouncer sessions require a TLS connection; reconnect with TLS' },
  ]) {
    it(`a +b the session refuses (${refusal.name}) gives FAIL: J stays as it was (in no session, its modes unchanged), nothing goes on the wire`, async (ctx) => {
      const { account, password } = await prodGraph(ctx);
      const { hubOp, leafOp } = await opers();
      const X = uniqueNick('fx');
      const J0 = uniqueNick('fj');
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);

      await holdOff(account, password);
      const j = await plainLogin(account, password, 'hub', J0);
      expect(await umodes(j, J0), "setup: J logged in under the account's hold preference off: not +b").not.toMatch(/b/);
      const p = await plainLogin(account, password, 'hub', X);
      const mJb = j.allParsedLines.length;
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
      // The account-wide preference reaches J as its own mode change, and
      // leaves it in no session.
      expect(await seen(j, mJb, raw => new RegExp(` MODE ${reEscape(J0)} :?\\+b`, 'i').test(raw)),
        "P's hold on is account-wide: J is told MODE +b").toBe(true);
      expect(await umodes(j, J0), 'J is +b from the account preference').toMatch(/b/);
      expect(await inSession(hubOp, J0), 'the preference alone puts J in no session').toBe(false);
      const members: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'live', home: HUB_NAME }];
      if (refusal.name === 'full') {
        // A device of P's on the hub fills the session at one alias.
        const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('fa') });
        bouncers.push(ra.client);
        await sleep(1000);
        expect(lastNick(ra.client).toLowerCase(), 'A is P\'s device').toBe(X.toLowerCase());
        members.push({ role: 'alias', home: HUB_NAME });
      }
      hubOp.send(`SET ${refusal.feature} ${refusal.on}`);
      features.push({ where: 'hub', name: refusal.feature, value: refusal.off });
      await sleep(500);
      const jNum = await numericOf(hubOp, J0);
      const jSid = await clientSessionId(hubOp, J0);
      const modesBefore = await umodes(j, J0);
      expect(modesBefore, 'setup: J is +b before it asks').toMatch(/b/);

      const mJ = j.allParsedLines.length;
      const since = new Date().toISOString();
      const fail = await reply(j, `MODE ${J0} +b`, raw => / FAIL /.test(raw) || / MODE /.test(raw));
      expect(fail, 'J is refused').toMatch(new RegExp(`FAIL MODE ${refusal.code} \\S+ :${reEscape(refusal.text)}`));
      await sleep(2000);
      expect(j.allParsedLines.slice(mJ).filter(m => m.command === 'MODE').map(m => m.raw),
        'the refused +b sends J no MODE line').toEqual([]);
      expect(await umodes(j, J0), "the refusal leaves J's modes as they were").toBe(modesBefore);
      expect(lastNick(j), 'J keeps its nick').toBe(J0);
      expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
      expect(await clientSessionId(hubOp, J0), 'J keeps its id').toBe(jSid);
      expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
      expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
      expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
      // Nothing about J left the hub: no line the leaf or the slot parsed names it.
      await sleep(500);
      expect(naming(parsedServerLines('nefarious2', since), jNum), 'the leaf heard nothing of J').toEqual([]);
      expect(naming(parsedServerLines(SLOT.container, since), jNum), 'the slot heard nothing of J').toEqual([]);
      expect(parsedServerLines('nefarious2', since).filter(l => / BS [CA] /.test(l)), 'no BS C or BS A reached the leaf').toEqual([]);
      // The other two hold-on paths refuse the same join (U3): BOUNCER SET
      // HOLD on with the same FAIL; PERSISTENCE SET ON as the spec has it on
      // its own subcommand (ruling W3-T12c-2b-f1a) -- no FAIL, the unchanged
      // STATUS and a WARN saying why. Nothing set, nothing on the wire.
      const mJ2 = j.allParsedLines.length;
      expect(await reply(j, 'BOUNCER SET HOLD on', raw => / (FAIL|NOTE) BOUNCER /.test(raw)),
        'BOUNCER SET HOLD on is refused').toMatch(new RegExp(`FAIL BOUNCER ${refusal.code} SET :${reEscape(refusal.text)}`));
      const statusBefore = await reply(j, 'PERSISTENCE STATUS', raw => / PERSISTENCE STATUS | FAIL PERSISTENCE /.test(raw));
      expect(statusBefore, 'STATUS answers').toMatch(/ PERSISTENCE STATUS /);
      j.clearRawBuffer();
      const mP = j.allParsedLines.length;
      j.send('PERSISTENCE SET ON');
      // The WARN is the last line, after the STATUS.
      expect(await seen(j, mP, raw => / WARN PERSISTENCE /.test(raw)), 'PERSISTENCE SET ON is answered').toBe(true);
      await sleep(500);
      const pLines = j.allParsedLines.slice(mP).map(m => m.raw);
      expect(pLines.filter(l => / FAIL /.test(l)), 'PERSISTENCE SET ON sends no FAIL').toEqual([]);
      expect(pLines.filter(l => / WARN PERSISTENCE /.test(l)), 'a WARN says why').toEqual(
        [expect.stringMatching(new RegExp(`WARN PERSISTENCE ${refusal.code} SET :${reEscape(refusal.text)}`))]);
      expect(pLines.filter(l => / PERSISTENCE STATUS /.test(l)).map(l => l.replace(/^.* PERSISTENCE STATUS /, '')),
        'the unchanged STATUS').toEqual([statusBefore.replace(/^.* PERSISTENCE STATUS /, '')]);
      expect(pLines.filter(l => / PERSISTENCE SET /.test(l)), 'no SET acknowledgement').toEqual([]);
      await sleep(1000);
      expect(lastNick(j), 'J keeps its nick').toBe(J0);
      expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
      expect(j.allParsedLines.slice(mJ2).filter(m => m.command === 'MODE').map(m => m.raw),
        'neither refused command sends J a MODE line').toEqual([]);
      expect(await umodes(j, J0), "the refusals leave J's modes as they were").toBe(modesBefore);
      expect(await clientSessionId(hubOp, J0), 'J keeps its id').toBe(jSid);
      expect(closedOrKilled(j, mJ2), 'J stays connected').toEqual([]);
      expect(naming(parsedServerLines('nefarious2', since), jNum), 'the leaf heard nothing of J').toEqual([]);
      expect(naming(parsedServerLines(SLOT.container, since), jNum), 'the slot heard nothing of J').toEqual([]);
      expect(parsedServerLines('nefarious2', since).filter(l => / BS [CA] /.test(l)), 'no BS C or BS A reached the leaf').toEqual([]);
      expect(parsedServerLines('nefarious2', since).filter(l => / MD \S+ draft\/persistence\/hold /.test(l)),
        'no hold preference reached the leaf').toEqual([]);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0, members, 'after the refusal');
    }, 240_000);
  }

  /**
   * Test 5, Keycloak: the session belongs to another Keycloak user (#16).
   * The bed stages it with a throwaway Keycloak user: P logs in as it and
   * holds a session; the user is deleted and made again under the same
   * name, with a new id (the realm's webhook listener is off meanwhile, so
   * the deletion does not deauth P); J logs in as the new user while the
   * account's hold preference is off, and sets +b.
   *
   * Live: P is still connected. Held (ruling W3-T12c-2b-a): P's connection
   * has dropped, so the session is the previous user's leftover held here
   * with nothing connected -- the one a fresh login confirmed by Keycloak
   * ends (END_STALE). A hold turned on after registration never ends it:
   * its Keycloak check is the registration's, which may be stale.
   */
  for (const held of [false, true]) {
    it(`a +b into a ${held ? 'held' : 'live'} session of another Keycloak user gives FAIL: the hold stays off, ${held ? 'the session is kept, ' : ''}nothing goes on the wire`, async (ctx) => {
      if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
        console.warn('SKIPPED: needs the prod graph');
        ctx.skip();
      }
      const kc = await kcAdmin();
      if (!kc) {
        console.warn('SKIPPED: no Keycloak admin token');
        ctx.skip();
        return;
      }
      const user = `testhj${Math.random().toString(36).slice(2, 7)}`;
      const pw1 = 'HoldJoin!2026a';
      const pw2 = 'HoldJoin!2026b';
      const { hubOp, leafOp } = await opers();
      const mdOp = await metadataOper();
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);
      let userId = '';
      try {
        userId = await kc.make(user, pw1);
        accounts.push({ account: user, password: pw2 });
        const X = uniqueNick('kx');
        const J0 = uniqueNick('kj');
        const rp = await createSaslBouncerClient(user, pw1, { nick: X });
        const p = rp.client;
        bouncers.push(p);
        expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
        const idA = await kcIdOf(hubOp, X);
        expect(idA, "P's Keycloak id").not.toBe('');
        const sess = (await bouncerInfo(p))?.sessionId ?? '';
        expect(sess, "P's session").not.toBe('');

        // The user deleted and made again, the webhook listener off for the
        // DELETE and the POST only.
        await withoutWebhookListener(async () => {
          await kc.remove(userId);
          await kc.make(user, pw2);
        });
        userId = await kc.id(user);
        await sleep(1000);
        expect(await inSession(hubOp, X), "P's session stands").toBe(true);
        // The account's hold preference off, the session kept (an oper's
        // account-wide write; P's own SET HOLD off would end the session).
        mdOp.send(`METADATA *${user} SET draft/persistence/hold private :0`);
        await sleep(1500);
        // J: the new user, in no session.
        const c = await plainSasl(user, pw2, J0);
        const idB = await kcIdOf(hubOp, J0);
        expect(idB, "J's Keycloak id").not.toBe('');
        expect(idB, 'a different Keycloak user').not.toBe(idA);
        expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
        const jNum = await numericOf(hubOp, J0);
        if (held) {
          // The preference on again (J is in no session already), and P's
          // connection drops: the hub holds the previous user's session,
          // nothing connected.
          mdOp.send(`METADATA *${user} SET draft/persistence/hold private :1`);
          await sleep(1500);
          p.close();
          bouncers.splice(bouncers.indexOf(p), 1);
          let state = '';
          for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
            state = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
            if (!/HOLDING/.test(state)) await sleep(500);
          }
          expect(state, 'the hub holds the previous user\'s session').toMatch(/HOLDING/);
        }

        // J's own modes before: in the held case the oper's account-wide
        // write of the preference has put +b on it already.
        const before = await umodes(c, J0);
        const mJ = c.allParsedLines.length;
        const since = new Date().toISOString();
        const fail = await reply(c, `MODE ${J0} +b`, raw => / FAIL /.test(raw) || / MODE /.test(raw));
        expect(fail, 'J is refused').toMatch(new RegExp(`FAIL MODE SESSION_CONFLICT \\S+ :${reEscape(CONFLICT_TEXT)}`));
        await sleep(2000);
        expect(c.allParsedLines.slice(mJ).filter(m => m.command === 'MODE'), 'no mode change for J').toEqual([]);
        expect(await umodes(c, J0), "J's modes are unchanged").toBe(before);
        if (!held)
          expect(before, 'J is not +b').not.toMatch(/b/);
        expect(await inSession(hubOp, J0), 'J is in no session').toBe(false);
        expect(closedOrKilled(c, mJ), 'J stays connected').toEqual([]);
        const rows = await accountRows(hubOp, user);
        expect(rows, 'the hub has one session of the account').toHaveLength(1);
        expect(rows[0], 'the previous user\'s session stands').toContain(sess);
        if (held)
          expect(rows[0], 'still held').toMatch(/ holding /);
        expect(await accountRows(leafOp, user), 'the leaf has one session of the account').toHaveLength(1);
        expect(naming(parsedServerLines('nefarious2', since), jNum), 'the leaf heard nothing of J').toEqual([]);
        expect(naming(parsedServerLines(SLOT.container, since), jNum), 'the slot heard nothing of J').toEqual([]);
        expect(parsedServerLines('nefarious2', since).filter(l => / BS [CAXD] /.test(l)), 'no BS line reached the leaf').toEqual([]);
        await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
          [{ role: held ? 'held' : 'live', home: HUB_NAME }, { role: 'live', home: HUB_NAME }], 'after the refusal');
      } finally {
        for (const c of bouncers) {
          try { await bouncerDisableHold(c); } catch { /* gone */ }
        }
        // The previous user's session (held, in the held case) goes too.
        hubOp.send(`BOUNCER ORESET ${user}`);
        await sleep(1500);
        try { await kc.remove(userId || await kc.id(user)); } catch (err) {
          console.warn(`could not delete ${user}: ${(err as Error).message}`);
        }
      }
    }, 240_000);
  }

  /** Test 6 (U3): BOUNCER SET HOLD on and PERSISTENCE SET ON join as +b does. */
  for (const cmd of [
    { name: 'BOUNCER SET HOLD on', send: 'BOUNCER SET HOLD on', done: / (NOTE|FAIL) BOUNCER (SETTINGS_UPDATED|SESSION_CREATED|[A-Z_]+ )/ },
    { name: 'PERSISTENCE SET ON', send: 'PERSISTENCE SET ON', done: / PERSISTENCE SET |FAIL PERSISTENCE / },
  ]) {
    it(`${cmd.name} from a client in no session joins the account's session`, async (ctx) => {
      const { account, password } = await prodGraph(ctx);
      const { hubOp, leafOp, slotOp } = await opers();
      const X = uniqueNick('cx');
      const J0 = uniqueNick('cj');
      const hubZ0 = await stableCounters(hubOp);
      const leafZ0 = await stableCounters(leafOp);

      await holdOff(account, password);
      const j = await plainLogin(account, password, 'leaf', J0);
      const p = await plainLogin(account, password, 'hub', X);
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
      const sess = (await bouncerInfo(p))?.sessionId ?? '';
      const pNum = await numericOf(hubOp, X);
      const jNum = await numericOf(leafOp, J0);
      // The leaf joins J to the session it knows of.  P's BS C can sit behind
      // the account's metadata rows on the link (a few hundred lines for a
      // pool account), and a leaf that has not read it yet makes J a session
      // of its own instead -- so the leaf's copy is waited for, not assumed.
      expect(await rowsSettle(leafOp, account, 1), "setup: the leaf knows P's session").toHaveLength(1);
      const since = new Date().toISOString();
      const mJ = j.allParsedLines.length;
      const r = await reply(j, cmd.send, raw => cmd.done.test(raw));
      expect(r, `${cmd.name} answered`).not.toMatch(/FAIL/);
      await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
      await sleep(2000);
      expect(lastNick(j).toLowerCase(), 'J carries the primary\'s nick').toBe(X.toLowerCase());
      expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
      expect((await check(hubOp, X))?.aliases.find(a => a.numeric === jNum)?.primaryNumeric, "the hub files J as P's alias").toBe(pNum);
      expect(await accountRows(hubOp, account), 'the hub has one session of the account').toHaveLength(1);
      expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
      const sl = await slotNaming(since, jNum, ls => ls.some(l => token(l) === 'Q'));
      expect(sl.filter(l => token(l) === 'Q'), 'exactly one Q of J reached the slot').toHaveLength(1);
      expect(sl.filter(l => ['N', 'D', 'BX'].includes(token(l))), 'no N, KILL or BX naming J reached the slot').toEqual([]);
      expect(slotOp.allParsedLines.filter(m => m.command === 'KILL'), 'no KILL on the slot').toEqual([]);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
        [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }], 'after the join');
    }, 240_000);
  }

  /**
   * Test 7 (8b concern 2): P holds the session on the hub with a device A
   * on the leaf; during a leaf split the leaf promotes A, and N, a leaf
   * client in no session, sets +b: it joins the leaf's copy (A's), so no
   * second session is made, and at the relink the two copies of the one
   * session converge to one primary on both sides.
   */
  it('a +b during a split joins the leaf\'s copy of the session; after the relink there is one session and one primary on both sides', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('sx');
    const N0 = uniqueNick('sn');
    const { host: leafHost, port: leafPort } = leafAddress();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const n = await plainLogin(account, password, 'leaf', N0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    // A attaches to the session the leaf knows of: P's BS C can sit behind
    // the account's metadata rows on the link, so the leaf's copy is waited
    // for (as in the leaf joins above), not assumed.
    expect(await rowsSettle(leafOp, account, 1), "setup: the leaf knows P's session").toHaveLength(1);
    const ra = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('sa') });
    const a = ra.client;
    bouncers.push(a);
    await sleep(1000);
    expect(lastNick(a).toLowerCase(), "A is P's device on the leaf").toBe(X.toLowerCase());
    const aNum = await (async () => (await check(leafOp, X))?.aliases.find(al => al.locality === 'local')?.numeric ?? '')();
    expect(aNum, "A's numeric").toMatch(NUMERIC);
    const mP = p.allParsedLines.length;
    const mA = a.allParsedLines.length;
    const mN = n.allParsedLines.length;

    await acrossASplit(hubOp, LEAF_NAME, async () => {
      // The leaf promotes A, the device left without its primary.
      let prim = '';
      for (let i = 0; i < 20 && prim !== aNum; i++) {
        prim = (await check(leafOp, X))?.primary?.numeric ?? '';
        if (prim !== aNum) await sleep(500);
      }
      expect(prim, 'the leaf promoted A').toBe(aNum);
      const mN2 = n.allParsedLines.length;
      n.send(`MODE ${N0} +b`);
      await seen(n, mN2, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
      await sleep(1500);
      expect(await accountRows(leafOp, account), 'the leaf has one session of the account').toHaveLength(1);
      expect(lastNick(n).toLowerCase(), 'N joined the leaf\'s copy').toBe(X.toLowerCase());
      if (hub2WasLinked) await dropHub2(hubOp);
    });
    await sleep(5000);

    expect(closedOrKilled(p, mP), 'P survives').toEqual([]);
    expect(closedOrKilled(a, mA), 'A survives').toEqual([]);
    expect(closedOrKilled(n, mN), 'N survives').toEqual([]);
    const hubRows = await accountRows(hubOp, account);
    const leafRows = await accountRows(leafOp, account);
    expect(hubRows, 'the hub has one session of the account').toHaveLength(1);
    expect(leafRows, 'the leaf has one session of the account').toHaveLength(1);
    const hubSt = await check(hubOp, X);
    const leafSt = await check(leafOp, X);
    const prim = hubSt?.primary?.numeric ?? '';
    expect(prim, 'the hub has a primary').toMatch(NUMERIC);
    expect(leafSt?.primary?.numeric, 'the same primary on both sides').toBe(prim);
    expect(sessionSlot(hubSt), "the hub's record names it").toBe(prim);
    expect(sessionSlot(leafSt), "the leaf's record names it").toBe(prim);
    const ids = await Promise.all([p, a, n].map(async c => (await bouncerInfo(c))?.sessionId ?? ''));
    expect(new Set(ids).size, 'all three are in one session').toBe(1);
    expect(ids[0], 'the session').not.toBe('');
    void sess;
    const primServer = hubSt?.primary?.server ?? '';
    const members: CountedMember[] = [{ role: 'live', home: primServer }];
    for (const al of hubSt?.aliases ?? []) members.push({ role: 'alias', home: al.server });
    expect(members, 'one primary and two devices').toHaveLength(3);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, members, 'after the relink');
  }, 300_000);

  /**
   * Test 8 (carry M1): MODE P +b-b on a client in no session is no
   * change: no BS C or BS X on the wire, no record, and its id is kept.
   */
  it('MODE +b-b in one command on a client in no session changes nothing: no BS C or BS X, no record, the same id', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('bx');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    await holdOff(account, password);
    const p = await plainLogin(account, password, 'hub', X);
    const sid = await clientSessionId(hubOp, X);
    expect(sid, "P's own id").not.toBe('');
    const since = new Date().toISOString();
    p.send(`MODE ${X} +b-b`);
    await sleep(2500);
    const leafWire = parsedServerLines('nefarious2', since);
    expect(leafWire.filter(l => / BS [CXA] /.test(l)), 'no BS C, BS A or BS X reached the leaf').toEqual([]);
    expect(await accountRows(hubOp, account), 'no record on the hub').toEqual([]);
    expect(await accountRows(leafOp, account), 'no record on the leaf').toEqual([]);
    expect(await clientSessionId(hubOp, X), "P's id is unchanged").toBe(sid);
    expect(await umodes(p, X), 'P is not +b').not.toMatch(/b/);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after +b-b');
  }, 120_000);

  /**
   * Test 9 (carry: a device's +b reaches the holder): the holder's hold
   * preference is off while the session stands; a leaf device's MODE +b
   * turns it on on the hub, as its -b turns it off.
   */
  it("a leaf device's MODE +b turns the hub's hold preference on", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('dx');
    const { host: leafHost, port: leafPort } = leafAddress();
    const mdOp = await metadataOper();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    await holdOff(account, password);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    // As above: the leaf's copy of P's session is waited for before A's login.
    expect(await rowsSettle(leafOp, account, 1), "setup: the leaf knows P's session").toHaveLength(1);
    const ra = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('da') });
    const a = ra.client;
    bouncers.push(a);
    await sleep(1000);
    expect((await bouncerInfo(a))?.sessionId, "A is P's device").toBe(sess);
    // The preference off, the session kept (an oper's account-wide write).
    mdOp.send(`METADATA *${account} SET draft/persistence/hold private :0`);
    await sleep(1500);
    expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub is off").toBe('off');

    const since = new Date().toISOString();
    expect(await reply(a, `MODE ${X} +b`, raw => / MODE /.test(raw) || / FAIL /.test(raw) || / 50[12] /.test(raw), 4000),
      'the leaf took the +b').not.toMatch(/FAIL/);
    await sleep(2000);
    expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub").toBe('on');
    expect((await bouncerInfo(p))?.sessionId, 'the session stands').toBe(sess);
    // The leaf told it (its own server; the hub parsed the line from the
    // leaf). Since d86c41a5/9b0d9177 this tell goes by account, never by
    // nick; since W4 Task 8 as the stamped row ("=<account> <stamp>").
    const md = new RegExp(`^(?:@\\S+ )?\\S+ MD =${reEscape(account)} \\S+ draft/persistence/hold P :1$`, 'i');
    expect(parsedServerLines('nefarious', since).filter(l => md.test(l)), 'the leaf sent hold 1').toHaveLength(1);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }], 'after the device +b');
  }, 120_000);
  /**
   * Fix round 1, C1 (Critical): a joiner's pending INVITE belongs to the
   * face that leaves. Before the fix the joiner, now an alias, kept it,
   * and its exit as an alias left it to free_user's assert (an abort of
   * the hub; without asserts a use-after-free).
   */
  it("a joiner's pending INVITE goes with its old face: as a device it holds none, and its exit leaves the hub up", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('ix');
    const J0 = uniqueNick('ij');
    const chan = uniqueChannel('w3hi');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    await holdOff(account, password);
    const j = await plainLogin(account, password, 'hub', J0);
    const p = await plainLogin(account, password, 'hub', X);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    p.send(`MODE ${chan} +i`);
    await sleep(300);
    p.send(`INVITE ${J0} ${chan}`);
    await j.waitForLine(new RegExp(` INVITE ${reEscape(J0)} :?${reEscape(chan)}`, 'i'), 8000);
    expect(await invites(j), 'J holds the INVITE').toEqual([chan.toLowerCase()]);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);

    const mJ = j.allParsedLines.length;
    j.send(`MODE ${J0} +b`);
    await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw));
    await sleep(1500);
    expect(lastNick(j).toLowerCase(), "J is P's device").toBe(X.toLowerCase());
    expect.soft(await invites(j), 'as a device J holds no INVITE').toEqual([]);

    // J leaves, as an alias.
    const since = new Date().toISOString();
    j.send('QUIT :w3 12c-2b C1');
    bouncers.splice(bouncers.indexOf(j), 1);
    await sleep(3000);
    await hubStillUp(hubOp, since);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after J left');
  }, 180_000);

  /**
   * C1 for a D.2 demote (12c-2a): a live primary that holds an INVITE and
   * loses a same-nick merge is an alias from then on, with its INVITE; its
   * exit as an alias must not abort the hub. With M5: the demoted face and
   * its own device take the survivor's -x through the alias core (the
   * 12c-2a live callers: the demote and the re-point).
   */
  it("a demoted face's pending INVITE: its exit as an alias leaves the hub up; it and its device take the survivor's -x", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('dz');
    const chan = uniqueChannel('w3hd');
    const hubObs = await connectClient(PRIMARY_SERVER, 'dob', []);
    clients.push(hubObs);
    hubObs.send(`JOIN ${chan}`);
    await hubObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    hubObs.send(`MODE ${chan} +i`);
    await sleep(300);
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    let p1!: RawSocketClient;
    let p2!: RawSocketClient;
    let a1!: RawSocketClient;
    let p1num = '';
    let p2num = '';
    let a1num = '';
    let m1 = 0;
    let mA = 0;
    await acrossASplit(hubOp, LEAF_NAME, async () => {
      // P2 on the leaf first (the older nick TS), without +x.
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      p2 = r2.client;
      bouncers.push(p2);
      expect(r2.nick, 'P2 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p2)).toBe(true);
      expect(await reply(p2, `MODE ${X} -x`, raw => / MODE /.test(raw) || / 4\d\d /.test(raw)), 'P2 drops +x').toMatch(/-x/);
      p2num = (await check(leafOp, X))?.primary?.numeric ?? '';
      expect(p2num, "P2's numeric").toMatch(NUMERIC);
      await sleep(1500);
      // P1 on the hub, with a device A1; both +x.
      const r1 = await createSaslBouncerClient(account, password, { nick: X });
      p1 = r1.client;
      bouncers.push(p1);
      expect(r1.nick, 'P1 registered as X on the hub').toBe(X);
      expect(await bouncerEnableHold(p1)).toBe(true);
      const ra = await createSaslBouncerClient(account, password, { nick: uniqueNick('dy') });
      a1 = ra.client;
      bouncers.push(a1);
      await sleep(1000);
      expect(lastNick(a1).toLowerCase(), "A1 is P1's device").toBe(X.toLowerCase());
      const st = await check(hubOp, X);
      p1num = st?.primary?.numeric ?? '';
      a1num = st?.aliases.find(al => al.locality === 'local')?.numeric ?? '';
      expect(a1num, "A1's numeric").toMatch(NUMERIC);
      expect(await umodes(p1, X), 'P1 has +x').toMatch(/x/);
      expect(await umodes(a1, X), 'A1 has +x').toMatch(/x/);
      // An INVITE for P1.
      hubObs.send(`INVITE ${X} ${chan}`);
      await p1.waitForLine(new RegExp(` INVITE ${reEscape(X)} :?${reEscape(chan)}`, 'i'), 8000);
      expect(await invites(p1), 'P1 holds the INVITE').toEqual([chan.toLowerCase()]);
      if (hub2WasLinked) await dropHub2(hubOp);
      m1 = p1.allParsedLines.length;
      mA = a1.allParsedLines.length;
    });                   // relink: the hub's D.2 finds P1 newer -> P1 becomes P2's alias
    await sleep(5000);

    const hubX = await check(hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is P2").toBe(p2num);
    expect(hubX?.aliases.map(al => al.numeric), 'P1 and A1 are its aliases').toEqual(expect.arrayContaining([p1num, a1num]));
    // M5: the demoted face (the demote) and its device (the re-point) take
    // the survivor's face, -x included, and are told.
    const toldMinusX = (c: RawSocketClient, mark: number): boolean => c.allParsedLines.slice(mark)
      .some(m => m.command === 'MODE' && /-[A-Za-z]*x/.test(m.params.slice(1).join(' ')));
    expect.soft(toldMinusX(p1, m1), 'P1 was told -x').toBe(true);
    expect.soft(toldMinusX(a1, mA), 'A1 was told -x').toBe(true);
    expect.soft(await umodes(p1, X), 'P1 has no +x').not.toMatch(/x/);
    expect.soft(await umodes(a1, X), 'A1 has no +x').not.toMatch(/x/);

    // P1 leaves, as an alias, with its INVITE.
    const since = new Date().toISOString();
    p1.send('QUIT :w3 12c-2b C1 demote');
    bouncers.splice(bouncers.indexOf(p1), 1);
    await sleep(3000);
    await hubStillUp(hubOp, since);
    if (hub2WasLinked) await dropHub2(hubOp);
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: LEAF_NAME }, { role: 'alias', home: HUB_NAME }], 'after P1 left');
  }, 300_000);

  /**
   * Fix round 2, N2: the C1 demote, but the demoted face goes by another
   * way. An oper on the leaf KILLs P2, the survivor; the session ends, and
   * the leaf's BX X for P1 (the demoted face, still holding its INVITE)
   * tears P1 down on the hub through bounce_alias_destroy()'s bare path,
   * which never passes exit_one_client(). Only the free chokepoint
   * (remove_client_from_list() -> free_user_lists(), prod hotfix 1088b669)
   * frees the INVITE there.
   */
  it("a demoted face's pending INVITE: a leaf KILL of the survivor tears it down on the hub (BX X) and the hub stays up", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('dk');
    const chan = uniqueChannel('w3hk');
    const hubObs = await connectClient(PRIMARY_SERVER, 'dko', []);
    clients.push(hubObs);
    hubObs.send(`JOIN ${chan}`);
    await hubObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    hubObs.send(`MODE ${chan} +i`);
    await sleep(300);

    let p1!: RawSocketClient;
    let p2num = '';
    let p1num = '';
    await acrossASplit(hubOp, LEAF_NAME, async () => {
      // P2 on the leaf first (the older nick TS).
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      bouncers.push(r2.client);
      expect(r2.nick, 'P2 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(r2.client)).toBe(true);
      p2num = (await check(leafOp, X))?.primary?.numeric ?? '';
      expect(p2num, "P2's numeric").toMatch(NUMERIC);
      await sleep(1500);
      // P1 on the hub, invited.
      const r1 = await createSaslBouncerClient(account, password, { nick: X });
      p1 = r1.client;
      bouncers.push(p1);
      expect(r1.nick, 'P1 registered as X on the hub').toBe(X);
      expect(await bouncerEnableHold(p1)).toBe(true);
      p1num = (await check(hubOp, X))?.primary?.numeric ?? '';
      hubObs.send(`INVITE ${X} ${chan}`);
      await p1.waitForLine(new RegExp(` INVITE ${reEscape(X)} :?${reEscape(chan)}`, 'i'), 8000);
      expect(await invites(p1), 'P1 holds the INVITE').toEqual([chan.toLowerCase()]);
      if (hub2WasLinked) await dropHub2(hubOp);
    });                   // relink: the hub's D.2 finds P1 newer -> P1 becomes P2's alias
    await sleep(5000);

    const hubX = await check(hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is P2").toBe(p2num);
    expect(hubX?.aliases.map(al => al.numeric), 'P1 is its alias').toEqual(expect.arrayContaining([p1num]));

    // The leaf's oper KILLs P2: the session ends, and the leaf's BX X takes
    // P1 down on the hub.
    const since = new Date().toISOString();
    const mP1 = p1.allParsedLines.length;
    leafOp.send(`KILL ${X} :w3 12c-2b N2`);
    const bxx = await waitParsedServerLines('nefarious', since,
      ls => naming(ls, p1num).some(l => token(l) === 'BX'), 15_000);
    expect(naming(bxx, p1num).filter(l => token(l) === 'BX'), 'the hub parsed a BX for P1').not.toEqual([]);
    await sleep(3000);
    await hubStillUp(hubOp, since);
    expect.soft(closedOrKilled(p1, mP1).length, 'P1 was taken down').toBeGreaterThan(0);
    bouncers.splice(bouncers.indexOf(p1), 1);
    expect(await recountDrift(hubOp), "the hub's recount after the KILL").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount after the KILL").toEqual(NO_DRIFT);
  }, 300_000);

  /**
   * A services rename under the session (AC M from a server; a SASL
   * re-authentication to another account is refused since #223, so the
   * fake P10 server stands in for services).  The session was filed under
   * the first account and its primary is now another account's: the
   * session ends with the rename (nefarious2#323).  It is not re-filed
   * under the new name and it does not stay behind under the old one with
   * a primary of another identity, which is what this case pinned before
   * (ruling W3-T12c-2b-f1b: such a session refused every join).  The
   * renamed primary carries on in no session, and the first account is
   * free again: a +b of it makes a new session, and a login joins that.
   */
  it('a services rename under the session ends it: the renamed primary is in no session, and its old account makes a new one that a login joins', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph');
      ctx.skip();
    }
    const kc = await kcAdmin();
    if (!kc) {
      console.warn('SKIPPED: no Keycloak admin token');
      ctx.skip();
      return;
    }
    const tag = Math.random().toString(36).slice(2, 7);
    const ua = `testhja${tag}`;
    const ub = `testhjb${tag}`;
    const pw = 'HoldJoin!2026r';
    const { hubOp, leafOp } = await opers();
    const mdOp = await metadataOper();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    try {
      await kc.make(ua, pw);
      const idB = await kc.make(ub, pw);
      accounts.push({ account: ua, password: pw });
      const X = uniqueNick('ox');
      const J0 = uniqueNick('oj');
      const L0 = uniqueNick('ol');
      await holdOff(ua, pw);
      const j = await plainLogin(ua, pw, 'hub', J0);
      const p = await plainLogin(ua, pw, 'hub', X);
      const idA = await kcIdOf(hubOp, X);
      expect(idA, "setup: P's Keycloak id (A's)").not.toBe('');
      const mJb = j.allParsedLines.length;
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
      const sess = (await bouncerInfo(p))?.sessionId ?? '';
      expect(sess, "P's session").not.toBe('');
      // The preference is account-wide (16b4ec17): J, A's other connection,
      // is told +b by the row and stays in no session.
      expect(await seen(j, mJb, raw => new RegExp(` MODE ${reEscape(J0)} :?\\+b`, 'i').test(raw)),
        "P's hold on is account-wide: J is told MODE +b").toBe(true);
      expect(await inSession(hubOp, J0), 'the preference alone puts J in no session').toBe(false);
      const pNum = await numericOf(hubOp, X);
      expect(await accountRows(hubOp, ua), "setup: A's one session on the hub").toHaveLength(1);

      // Services rename P to B.  The session ends: nothing is listed under
      // A on either server, nothing was filed under B, and P is the same
      // connection, now B's, in no session.
      const mP = p.allParsedLines.length;
      await servicesAccountChange(hubOp, leafOp, X, ub, idB);
      expect(await rowsSettle(hubOp, ua, 0), "the rename ended A's session on the hub").toEqual([]);
      expect(await rowsSettle(leafOp, ua, 0), "the rename ended A's session on the leaf").toEqual([]);
      expect(await accountRows(hubOp, ub), 'the session was not filed under B').toEqual([]);
      expect(await inSession(hubOp, X), 'P is in no session').toBe(false);
      expect(await numericOf(hubOp, X), 'P is the same connection').toBe(pNum);
      expect(closedOrKilled(p, mP), 'P stays connected').toEqual([]);
      expect(closedOrKilled(j, mJb), "J, A's other connection, stays connected").toEqual([]);

      // J (A) turns +b: A has no session now, so nothing refuses it.  J
      // makes A's new session and is its primary.
      const fail = await reply(j, `MODE ${J0} +b`, raw => / FAIL /.test(raw), 4000);
      expect(fail, 'J is not refused').toBe('');
      let joined = false;
      for (let i = 0; i < 20 && !joined; i++) {
        joined = await inSession(hubOp, J0);
        if (!joined) await sleep(500);
      }
      expect(joined, "J is in a session: A's new one").toBe(true);
      const rowsNew = await rowsSettle(hubOp, ua, 1);
      expect(rowsNew, 'A has one session again').toHaveLength(1);
      expect(rowsNew[0], 'a new session, not the ended one').not.toContain(sess);
      expect(lastNick(j), 'J keeps its nick').toBe(J0);

      // A login of A with the preference on joins that session as J's
      // device (it registered in no session while a primary of another
      // identity held the old one).
      mdOp.send(`METADATA *${ua} SET draft/persistence/hold private :1`);
      await sleep(1500);
      const rl = await createSaslBouncerClient(ua, pw, { nick: L0 });
      bouncers.push(rl.client);
      await sleep(1000);
      expect(lastNick(rl.client).toLowerCase(), "the login is J's device").toBe(J0.toLowerCase());
      expect(await inSession(hubOp, X), 'P, renamed, is still in no session').toBe(false);
      expect(await kcIdOf(hubOp, X), "P is B's").not.toBe(idA);
      expect(await rowsSettle(leafOp, ua, 1), "the leaf knows A's new session").toHaveLength(1);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
        [{ role: 'live', home: HUB_NAME }, { role: 'live', home: HUB_NAME }, { role: 'alias', home: HUB_NAME }],
        'after the rename');
    } finally {
      for (const c of bouncers) {
        try { await bouncerDisableHold(c); } catch { /* gone */ }
      }
      for (const u of [ua, ub]) hubOp.send(`BOUNCER ORESET ${u}`);
      await sleep(1500);
      for (const u of [ua, ub]) {
        try { await kc.remove(await kc.id(u)); } catch (err) {
          console.warn(`could not delete ${u}: ${(err as Error).message}`);
        }
      }
    }
  }, 240_000);

  /**
   * The renamed primary then turns hold on.  Before nefarious2#323 the
   * record of the first account's session kept its pointer to P, so P was
   * refused as another identity's (SESSION_CONFLICT, fix round 2, N4) and
   * its new account could get no session while that one lived.  The rename
   * ends that session now, so nothing holds P: its new account gets a
   * session of its own with P as its primary, and the first account's
   * stays ended.
   */
  it("a primary renamed by services turns hold on: its new account gets a session of its own, and the old account's stays ended", async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph');
      ctx.skip();
    }
    const kc = await kcAdmin();
    if (!kc) {
      console.warn('SKIPPED: no Keycloak admin token');
      ctx.skip();
      return;
    }
    const tag = Math.random().toString(36).slice(2, 7);
    const ua = `testhja${tag}`;
    const ub = `testhjb${tag}`;
    const pw = 'HoldJoin!2026n';
    const { hubOp, leafOp } = await opers();
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);
    try {
      await kc.make(ua, pw);
      const idB = await kc.make(ub, pw);
      accounts.push({ account: ua, password: pw });
      const X = uniqueNick('nx');
      await holdOff(ub, pw);
      const rp = await createSaslBouncerClient(ua, pw, { nick: X });
      const p = rp.client;
      bouncers.push(p);
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
      const sess = (await bouncerInfo(p))?.sessionId ?? '';
      expect(sess, "P's session").not.toBe('');
      const pNum = await numericOf(hubOp, X);
      expect(await accountRows(hubOp, ua), "setup: A's one session").toHaveLength(1);

      // Services rename P to B: A's session ends and P is in no session.
      const mP = p.allParsedLines.length;
      await servicesAccountChange(hubOp, leafOp, X, ub, idB);
      expect(await rowsSettle(hubOp, ua, 0), "the rename ended A's session on the hub").toEqual([]);
      expect(await rowsSettle(leafOp, ua, 0), "the rename ended A's session on the leaf").toEqual([]);
      expect(await accountRows(hubOp, ub), 'setup: B has no session').toEqual([]);
      expect(await inSession(hubOp, X), 'P is in no session').toBe(false);
      expect(await numericOf(hubOp, X), 'P is the same connection').toBe(pNum);
      const heldLine = `Bouncer: ${X} (${ub}) turns hold on while session ${sess} of ${ua} holds it: refused`;
      const held0 = hubUserLog(heldLine).length;

      // BOUNCER SET HOLD on, as B: accepted, and B has a session with P in it.
      const answer = await reply(p, 'BOUNCER SET HOLD on', raw => / (FAIL|NOTE) BOUNCER /.test(raw));
      expect(answer, 'BOUNCER SET HOLD on is not refused').not.toMatch(/ FAIL /);
      const rowsB = await rowsSettle(hubOp, ub, 1);
      expect(rowsB, 'B has one session on the hub').toHaveLength(1);
      expect(rowsB[0], 'and it is live').toMatch(/ active /);
      expect(await inSession(hubOp, X), 'P is in it').toBe(true);
      expect(await rowsSettle(leafOp, ub, 1), 'the leaf knows it').toHaveLength(1);
      expect(await accountRows(hubOp, ua), "A's session stays ended on the hub").toEqual([]);
      expect(await accountRows(leafOp, ua), "A's session stays ended on the leaf").toEqual([]);
      expect(hubUserLog(heldLine).length - held0, 'nothing held P: no refusal was logged').toBe(0);
      expect(await numericOf(hubOp, X), 'P is the same connection').toBe(pNum);
      expect(closedOrKilled(p, mP), 'P stays connected').toEqual([]);
      await countersMatch(hubOp, leafOp, hubZ0, leafZ0, [{ role: 'live', home: HUB_NAME }], 'after the rename');
    } finally {
      for (const c of bouncers) {
        try { await bouncerDisableHold(c); } catch { /* gone */ }
      }
      for (const u of [ua, ub]) hubOp.send(`BOUNCER ORESET ${u}`);
      await sleep(1500);
      for (const u of [ua, ub]) {
        try { await kc.remove(await kc.id(u)); } catch (err) {
          console.warn(`could not delete ${u}: ${(err as Error).message}`);
        }
      }
    }
  }, 240_000);

  /**
   * W3 12c design test 9: a late BS X does not end the joiner. J, on the
   * leaf, leaves a session of its own and joins the account's session at
   * once; the BS X ending J's old session (its old session id) is delayed
   * on the leaf's link (netem, 1.5 s), so the hub handles it -- and the
   * re-announce it sets off toward the leaf, as the end of a session kept
   * apart from the hub's -- after J's join was made. J stays connected and
   * a member of the account's session on both servers.
   *
   * How J gets a session of its own beside the account's mirrored one: on
   * the prod graph only the oper's BOUNCER TOKEN makes one (a +b or a login
   * of a client in no session joins the mirrored session since U3, and
   * every member end gives the ex-member an id of its own, so a client in
   * no session never carries an id another server's session has).  So on
   * F1+F2 a BS X for a joiner's old id after the join needs the oper's
   * BOUNCER TOKEN; links deliver in order otherwise (reading confirmed by
   * the controller, W3 12c-3 NEEDS_CONTEXT round 1; register row 423).
   */
  it("design test 9: a joiner leaves its own session and joins the account's at once; the BS X of its old session reaches the hub after the join, and the joiner stays a member", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('tx');
    const J0 = uniqueNick('tj');
    const hubZ0 = await stableCounters(hubOp);
    const leafZ0 = await stableCounters(leafOp);

    await holdOff(account, password);
    const j = await plainLogin(account, password, 'leaf', J0);
    const p = await plainLogin(account, password, 'hub', X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "P's session").not.toBe('');
    const pNum = await numericOf(hubOp, X);
    const jNum = await numericOf(leafOp, J0);
    await sleep(1500);

    // J's own session beside it (oper BOUNCER TOKEN), which the hub keeps
    // apart from P's.
    j.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await j.waitForNumeric('381', 8000);
    expect(await reply(j, 'BOUNCER TOKEN', r => / NOTE BOUNCER SESSION_CREATED | FAIL BOUNCER /.test(r)),
      "setup: J's own session").toMatch(/SESSION_CREATED/);
    j.send(`MODE ${J0} -o`);
    await sleep(1500);
    const jSess = (await bouncerInfo(j))?.sessionId ?? '';
    expect(jSess, "setup: J's session is its own").not.toBe('');
    expect(jSess, "setup: J's session is not P's").not.toBe(sess);
    expect(await accountRows(leafOp, account), 'setup: the leaf has both').toHaveLength(2);
    expect(await accountRows(hubOp, account), "setup: the hub keeps J's apart").toHaveLength(1);

    // The leaf's lines to the hub take 1.5 s. J ends its own session and
    // turns +b at once: the join is made on the leaf before the hub reads
    // the BS X of J's old session.
    const since = new Date().toISOString();
    const mJ = j.allParsedLines.length;
    netemOn(1500, 'nefarious2', 'nefarious');
    try {
      expect(await reply(j, 'BOUNCER SET HOLD off', r => / (NOTE|FAIL) BOUNCER /.test(r)),
        "J's own session ends").toMatch(/NOTE BOUNCER/);
      j.send(`MODE ${J0} +b`);
      expect(await seen(j, mJ, raw => / NOTE BOUNCER ALIAS_ATTACHED /.test(raw)), "J joins P's session on the leaf").toBe(true);
      expect(parsedServerLines('nefarious', since).filter(l => l.includes(` BS X ${account} ${jSess}`)),
        'the hub has not read the BS X of J\'s old session yet: the join came first').toEqual([]);
      await sleep(5000);
    } finally {
      netemOffAll();
    }
    await sleep(2000);
    expect(parsedServerLines('nefarious', since).filter(l => l.includes(` BS X ${account} ${jSess}`)).length,
      "the hub read the BS X of J's old session").toBeGreaterThan(0);

    // J stays connected and a member, on both servers.
    expect(closedOrKilled(j, mJ), 'J stays connected').toEqual([]);
    expect(lastNick(j).toLowerCase(), "J carries P's nick").toBe(X.toLowerCase());
    expect((await bouncerInfo(j))?.sessionId, "J is in P's session").toBe(sess);
    expect((await check(leafOp, X))?.aliases.find(a => a.numeric === jNum)?.primaryNumeric,
      "the leaf files J as P's alias").toBe(pNum);
    expect((await check(hubOp, X))?.aliases.find(a => a.numeric === jNum)?.primaryNumeric,
      "the hub files J as P's alias").toBe(pNum);
    expect(await accountRows(hubOp, account), 'one session on the hub').toHaveLength(1);
    expect(await accountRows(leafOp, account), 'one session on the leaf').toHaveLength(1);
    j.send('PING :t9-j');
    expect((await j.waitForParsedLine(m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 't9-j', 8000)
      .catch(() => null))?.command, 'J answers').toBe('PONG');
    await countersMatch(hubOp, leafOp, hubZ0, leafZ0,
      [{ role: 'live', home: HUB_NAME }, { role: 'alias', home: LEAF_NAME }], 'after the late BS X');
  }, 240_000);
});
