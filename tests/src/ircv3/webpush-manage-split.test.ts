/**
 * A push subscription removed while a server was split away stays removed
 * when that server links again (nefarious2 #332).
 *
 * Each server keeps its own copy of every subscription and sends its copies
 * to the other when they link.  A server that was split away during a
 * `WEBPUSH UNREGISTER` never heard of the removal, so its burst used to
 * bring the subscription back: the removal was undone everywhere, and
 * nothing told the user.  Now the server that removed it keeps a marker
 * with the removal's time, refuses the copy the burst offers, and answers
 * the link with the removal (`WP U <account> <endpoint> <removed>`), which
 * removes the other server's copy too.
 *
 * Kept apart from webpush-manage.test.ts because it splits the leaf from the
 * hub, which disturbs anything else running on the bed.  The split and the
 * relink are webpush-split.test.ts's: acrossLeafSplit() with an oper on the
 * hub.  The helpers below are copies of webpush-manage.test.ts's: each of
 * these files stands alone, as webpush-split.test.ts does.
 *
 * On a build from before the change the capability does not exist: a CAP REQ
 * that names it is refused whole, and connect() below says so.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import {
  RawSocketClient,
  createRawSocketClient,
  uniqueId,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  authenticateSaslPlain,
  bouncerDisableHold,
  isSecondaryServerAvailable,
  runCheck,
  waitParsedServerLines,
  type ServerConfig,
  type IRCMessage,
} from '../helpers/index.js';
import { HUB, LEAF, acrossLeafSplit, leafLinked, ircOper, sleep } from '../helpers/chathistory-bed.js';

const PUSH = 'draft/webpush';
const MANAGE = 'evilnet.github.io/webpush-manage';

interface Account {
  account: string;
  password: string;
}

interface Subscription {
  id: string;
  armed: number;
  endpoint: string;
}

/** The keys a browser hands over: a real P-256 point and a 16-byte secret (as webpush-split.test.ts makes them). */
function pushKeys(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const p256dh = Buffer.concat([
    Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
  const auth = randomBytes(16).toString('base64url');
  return `p256dh=${p256dh};auth=${auth}`;
}

/** The id LIST shows for an endpoint: the first 16 hex digits of its SHA-256, lower case. */
function idOf(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 16);
}

/** Send one WEBPUSH line and return its answer: the echo, or the FAIL. */
async function webpush(c: RawSocketClient, args: string, timeout = 20_000): Promise<IRCMessage> {
  c.clearRawBuffer();
  c.send(`WEBPUSH ${args}`);
  return c.waitForParsedLine(
    (m) => m.command === 'WEBPUSH' || (m.command === 'FAIL' && m.params[0] === 'WEBPUSH'),
    timeout,
  );
}

/** WEBPUSH LIST: every subscription row up to the end line. */
async function list(c: RawSocketClient): Promise<Subscription[]> {
  const start = c.allLines.length;
  c.clearRawBuffer();
  c.send('WEBPUSH LIST');
  const end = await c.waitForParsedLine(
    (m) => (m.command === 'WEBPUSH' && m.params.length === 2 && m.params[0] === 'LIST' && m.params[1] === '*')
      || (m.command === 'FAIL' && m.params[0] === 'WEBPUSH'),
    20_000,
  );
  if (end.command === 'FAIL') throw new Error(`WEBPUSH LIST was refused: ${end.raw}`);
  return c.allParsedLines.slice(start)
    .filter((m) => m.command === 'WEBPUSH' && m.params.length === 4 && m.params[0] === 'LIST')
    .map((m) => ({ id: m.params[1], armed: Number(m.params[2]), endpoint: m.params[3] }));
}

/** Ask LIST until `ok` holds: how a change made by the other server is waited for. */
async function listedWhen(
  c: RawSocketClient,
  ok: (subs: Subscription[]) => boolean,
  what: string,
  ms: number,
): Promise<Subscription[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const subs = await list(c);
    if (ok(subs)) return subs;
    if (Date.now() >= deadline) throw new Error(`${what}: not within ${ms} ms; LIST shows ${JSON.stringify(subs)}`);
    await sleep(1000);
  }
}

/** Remove every subscription the account holds on this connection's server. */
async function wipe(c: RawSocketClient): Promise<void> {
  const echo = await webpush(c, 'UNREGISTER *');
  expect(echo.command, echo.raw).toBe('WEBPUSH');
  expect(echo.params, echo.raw).toEqual(['UNREGISTER', '*']);
}

/**
 * The "removed here" count of STATS webpush: records a peer offered that
 * this server refused because it holds a removal marker against them.
 */
async function refusedAsRemoved(op: RawSocketClient): Promise<number> {
  const start = op.allLines.length;
  op.clearRawBuffer();
  op.send('STATS webpush');
  await op.waitForParsedLine((m) => m.command === '219', 20_000);
  const text = op.allParsedLines.slice(start)
    .filter((m) => m.command === '249')
    .map((m) => m.params[m.params.length - 1])
    .join('\n');
  const m = /refused since boot: \d+ already expired here, (\d+) removed here/.exec(text);
  if (!m) throw new Error(`STATS webpush has no "removed here" count (a build from before the change?)\n${text}`);
  return parseInt(m[1], 10);
}

describe('evilnet.github.io/webpush-manage across a split', () => {
  const sessions: RawSocketClient[] = [];   // logged in, with the capability: they clean up
  const others: RawSocketClient[] = [];     // opers
  const poolAccounts: string[] = [];
  const nicks = new WeakMap<RawSocketClient, string>();

  afterEach(async () => {
    for (const c of sessions) {
      try { await webpush(c, 'UNREGISTER *', 15_000); } catch { /* gone, or not answered */ }
    }
    for (const c of sessions) {
      try { await bouncerDisableHold(c, 15_000); } catch { /* gone */ }
    }
    for (const c of [...sessions, ...others]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    sessions.length = 0;
    others.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  /**
   * Log in on `server` holding draft/webpush and the manage capability.
   * Both must be acknowledged: a server without the second refuses the
   * whole request, and the login after it would fail for a reason that says
   * nothing of that.
   */
  async function connect(server: ServerConfig, login: Account): Promise<RawSocketClient> {
    const c = await createRawSocketClient(server.host, server.port);
    sessions.push(c);
    await c.capLs();
    const want = ['sasl', PUSH, MANAGE];
    const { ack, nak } = await c.capReq(want);
    expect([...ack].sort(), `CAP REQ :${want.join(' ')} (refused: ${nak.join(' ') || 'nothing'})`).toEqual([...want].sort());
    const sasl = await authenticateSaslPlain(c, login.account, login.password);
    expect(sasl.success, `SASL login of ${login.account}: ${sasl.error ?? ''}`).toBe(true);
    c.capEnd();
    c.register(uniqueNick('wpx'));
    const welcome = await c.waitForNumeric('001', 20_000);
    nicks.set(c, welcome.params[0]);
    // The welcome burst keeps arriving after 001; a PING's answer comes
    // after all of it, so what the case reads next is its own.
    const ready = `r${uniqueId()}`;
    c.send(`PING :${ready}`);
    await c.waitForParsedLine((m) => m.command === 'PONG' && m.params[m.params.length - 1] === ready, 20_000);
    return c;
  }

  /**
   * A second connection of an account that logs in on another server joins
   * the first one's bouncer session only once that server knows the session;
   * earlier it starts a session of its own.  Wait until the oper `there` is
   * shown a session id for `first`, as the oper `here` is (nothing to wait
   * for when that connection has no session).
   */
  async function sessionKnownThere(here: RawSocketClient, there: RawSocketClient, first: RawSocketClient): Promise<void> {
    const nick = nicks.get(first) ?? '';
    const own = await runCheck(here, nick, 10_000).catch(() => null);
    if ((own?.primary?.sessid ?? '-') === '-') return;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const seen = await runCheck(there, nick, 10_000).catch(() => null);
      if (seen?.primary && seen.primary.sessid !== '-') return;
      if (Date.now() >= deadline) throw new Error(`the session of ${nick} did not reach the other server`);
      await sleep(250);
    }
  }

  // Before the change the leaf's burst brought the subscription back: the
  // hub listed it again after the relink, and the leaf never lost its copy.
  it('a subscription removed during a split stays removed on both servers after the relink', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const opHub = await ircOper();
    others.push(opHub);
    const opLeaf = await ircOper(LEAF.host, LEAF.port);
    others.push(opLeaf);
    const { account, password } = await getTestAccount();
    poolAccounts.push(account);

    // Only the hub holds a connection of the account until the link is back:
    // a second one on the leaf would be cut off from its session by the
    // split, which is another subject.
    const hub = await connect(HUB, { account, password });
    await wipe(hub);

    // The leaf has its copy before the split: it parsed the registration.
    const endpoint = `https://webhook.site/${uniqueId()}-gone`;
    const registration = (l: string): boolean => / WP R /.test(l) && l.includes(` ${endpoint} `);
    const since = new Date(Date.now() - 1000).toISOString();
    const echo = await webpush(hub, `REGISTER ${endpoint} ${pushKeys()}`);
    expect(echo.command, echo.raw).toBe('WEBPUSH');
    expect(echo.params, echo.raw).toEqual(['REGISTER', endpoint]);
    const parsed = await waitParsedServerLines('nefarious2', since, (ls) => ls.some(registration), 20_000);
    expect(parsed.some(registration), 'the leaf was sent the registration before the split').toBe(true);

    const refusedBefore = await refusedAsRemoved(opHub);

    await acrossLeafSplit(opHub, async () => {
      const removed = await webpush(hub, `UNREGISTER ${idOf(endpoint)}`);
      expect(removed.command, removed.raw).toBe('WEBPUSH');
      expect(removed.params, removed.raw).toEqual(['UNREGISTER', endpoint]);
      expect(await list(hub), "the hub's LIST is empty").toEqual([]);
      // The leaf links again by itself after a while: the removal must have
      // been made with no link to send it over, or this case shows nothing.
      expect(await leafLinked(opHub), 'the leaf was still split away when the subscription was removed').toBe(false);
    });

    // After the relink the leaf offers its copy in its burst; the hub's
    // answer removes it there.  The leaf's LIST without the endpoint is that
    // answer applied, so the hub's own LIST is read after it: by then the
    // hub has seen the leaf's copy and has not taken it.  (The hub's LIST is
    // asked for this endpoint, not for being empty: the same burst can bring
    // subscriptions of the pool account that only the leaf held, from runs
    // that ended during a split.)
    await sessionKnownThere(opHub, opLeaf, hub);
    const leaf = await connect(LEAF, { account, password });
    await listedWhen(leaf, (subs) => !subs.some((s) => s.endpoint === endpoint),
      "the leaf's copy is removed by the hub's answer to its burst", 40_000);
    expect((await list(hub)).map((s) => s.endpoint), "the hub's LIST stays without it").not.toContain(endpoint);
    expect(await refusedAsRemoved(opHub), 'the hub counts the copy it refused as removed here')
      .toBeGreaterThan(refusedBefore);
  }, 240000);
});
