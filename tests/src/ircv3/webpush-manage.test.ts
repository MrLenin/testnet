/**
 * evilnet.github.io/webpush-manage: managing an account's push subscriptions
 * from any of its connections (nefarious2 #332).
 *
 * draft/webpush lets a device register and unregister its own endpoint and
 * nothing else: there is no way to see what an account has registered, or to
 * remove the subscription of a device that is lost.  The capability adds
 *
 *   WEBPUSH LIST                 -> :<server> WEBPUSH LIST <id> <armed> <endpoint>   (one per subscription)
 *                                   :<server> WEBPUSH LIST *                         (the end)
 *   WEBPUSH UNREGISTER <id>      -> :<server> WEBPUSH UNREGISTER <endpoint>
 *   WEBPUSH UNREGISTER *         -> :<server> WEBPUSH UNREGISTER *
 *
 * where <id> is the first 16 hex digits of the endpoint's SHA-256 (the same
 * on every server, taken in either case) and <armed> the unix second of the
 * subscription's last REGISTER.  A removal on one server removes the
 * subscription on the others.
 *
 * On a build from before the change the capability does not exist: a CAP REQ
 * that names it is refused whole, and connect() below says so for every case.
 * Where a case guards something narrower than "the feature exists", its
 * comment says what.
 *
 * Endpoints are made the way webpush-split.test.ts makes them (an https URL
 * on a public host name; nothing is ever pushed to them here).  Every case
 * starts by removing what its pool account still holds from earlier runs
 * (`UNREGISTER *`) and removes what it registered when it ends.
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
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  ircOper,
  runCheck,
  type ServerConfig,
  type IRCMessage,
} from '../helpers/index.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const PUSH = 'draft/webpush';
const MANAGE = 'evilnet.github.io/webpush-manage';
/** What a client needs for a labelled answer (labeled-response depends on batch). */
const LABELS = ['batch', 'labeled-response', 'message-tags'];

const HUB: ServerConfig = PRIMARY_SERVER;
const LEAF: ServerConfig = SECONDARY_SERVER;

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

/** An endpoint REGISTER accepts, new for every call. */
function newEndpoint(tag: string): string {
  return `https://webhook.site/${uniqueId()}-${tag}`;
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

/** REGISTER an endpoint and check the echo. */
async function register(c: RawSocketClient, endpoint: string): Promise<void> {
  const echo = await webpush(c, `REGISTER ${endpoint} ${pushKeys()}`);
  expect(echo.command, echo.raw).toBe('WEBPUSH');
  expect(echo.params, echo.raw).toEqual(['REGISTER', endpoint]);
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

/** Ask LIST until `ok` holds: how a change made on another server is waited for. */
async function listedWhen(
  c: RawSocketClient,
  ok: (subs: Subscription[]) => boolean,
  what: string,
  ms = 20_000,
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
 * Send `line`, then a PING, and return every line the server sent before the
 * PONG: the whole answer to `line`, with nothing cut off by a timeout.
 */
async function upToPong(c: RawSocketClient, line: string): Promise<IRCMessage[]> {
  const mark = `m${uniqueId()}`;
  const isPong = (m: IRCMessage): boolean => m.command === 'PONG' && m.params[m.params.length - 1] === mark;
  const start = c.allLines.length;
  c.clearRawBuffer();
  c.send(line);
  c.send(`PING :${mark}`);
  await c.waitForParsedLine(isPong, 20_000);
  const got = c.allParsedLines.slice(start);
  return got.slice(0, got.findIndex(isPong));
}

/** The lines of an answer that are the answer: not a notice or a ping that happened to arrive. */
function answerLines(lines: IRCMessage[]): IRCMessage[] {
  return lines.filter((m) => ['BATCH', 'WEBPUSH', 'ACK'].includes(m.command)
    || (m.command === 'FAIL' && m.params[0] === 'WEBPUSH'));
}

describe('evilnet.github.io/webpush-manage: WEBPUSH LIST, UNREGISTER by id and UNREGISTER *', () => {
  const sessions: RawSocketClient[] = [];   // logged in: hold off before closing
  const managers: RawSocketClient[] = [];   // logged in with the capability: they clean up
  const others: RawSocketClient[] = [];     // opers, connections without an account
  const poolAccounts: string[] = [];
  const nicks = new WeakMap<RawSocketClient, string>();

  afterEach(async () => {
    for (const c of managers) {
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
    managers.length = 0;
    others.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  async function poolAccount(): Promise<Account> {
    const { account, password } = await getTestAccount();
    poolAccounts.push(account);
    return { account, password };
  }

  /**
   * Connect to `server` holding exactly `caps` (and sasl, when logging in).
   * Every capability asked for must be acknowledged: a server without
   * evilnet.github.io/webpush-manage refuses the whole request, and the
   * login after it would fail for a reason that says nothing of that.
   */
  async function connect(server: ServerConfig, caps: string[], login?: Account): Promise<RawSocketClient> {
    const c = await createRawSocketClient(server.host, server.port);
    (login ? sessions : others).push(c);
    await c.capLs();
    const want = login ? ['sasl', ...caps] : caps;
    const { ack, nak } = await c.capReq(want);
    expect([...ack].sort(), `CAP REQ :${want.join(' ')} (refused: ${nak.join(' ') || 'nothing'})`).toEqual([...want].sort());
    if (login) {
      const sasl = await authenticateSaslPlain(c, login.account, login.password);
      expect(sasl.success, `SASL login of ${login.account}: ${sasl.error ?? ''}`).toBe(true);
      if (caps.includes(MANAGE)) managers.push(c);
    }
    c.capEnd();
    c.register(uniqueNick('wpm'));
    const welcome = await c.waitForNumeric('001', 20_000);
    nicks.set(c, welcome.params[0]);
    // The welcome burst keeps arriving after 001; a PING's answer comes
    // after all of it, so what a case reads next is its own.
    const ready = `r${uniqueId()}`;
    c.send(`PING :${ready}`);
    await c.waitForParsedLine((m) => m.command === 'PONG' && m.params[m.params.length - 1] === ready, 20_000);
    return c;
  }

  async function oper(server: ServerConfig): Promise<RawSocketClient> {
    const c = await ircOper(server.host, server.port);
    others.push(c);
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
    const deadline = Date.now() + 15_000;
    for (;;) {
      const seen = await runCheck(there, nick, 10_000).catch(() => null);
      if (seen?.primary && seen.primary.sessid !== '-') return;
      if (Date.now() >= deadline) throw new Error(`the session of ${nick} did not reach the other server`);
      await sleep(250);
    }
  }

  /** The same account on the hub and on the leaf, both with the capability, holding nothing. */
  async function onBothServers(): Promise<{ hub: RawSocketClient; leaf: RawSocketClient }> {
    const acct = await poolAccount();
    const hubOper = await oper(HUB);
    const leafOper = await oper(LEAF);
    const hub = await connect(HUB, [PUSH, MANAGE], acct);
    await sessionKnownThere(hubOper, leafOper, hub);
    const leaf = await connect(LEAF, [PUSH, MANAGE], acct);
    // Each server removes what it holds itself: a copy only the leaf has
    // (left by a run that ended during a split) is not the hub's to remove.
    await wipe(hub);
    await wipe(leaf);
    return { hub, leaf };
  }

  it('CAP LS offers the capability beside draft/webpush', async () => {
    const c = await createRawSocketClient(HUB.host, HUB.port);
    others.push(c);
    const caps = await c.capLs();
    expect(caps.has(PUSH), 'draft/webpush is offered').toBe(true);
    expect(caps.has(MANAGE), `${MANAGE} is offered`).toBe(true);
  }, 30_000);

  // The id is taken in either case, and the answer to UNREGISTER <id> names
  // the endpoint, so a client knows what went without keeping the list.
  it('one connection registers, another lists the subscription and removes it by its id', async () => {
    const acct = await poolAccount();
    const phone = await connect(HUB, [PUSH, MANAGE], acct);
    const desktop = await connect(HUB, [PUSH, MANAGE], acct);
    await wipe(phone);

    const endpoint = newEndpoint('one');
    const before = Math.floor(Date.now() / 1000);
    await register(phone, endpoint);
    const after = Math.floor(Date.now() / 1000);

    const listed = await list(desktop);
    expect(listed.map((s) => s.endpoint), 'the other connection is shown the subscription').toEqual([endpoint]);
    expect(listed[0].id, 'its id is the first 16 hex digits of the SHA-256 of the endpoint').toBe(idOf(endpoint));
    // The arming time is the second of the REGISTER, by the server's clock
    // (the bed's servers share this machine's): a minute either way tells it
    // from 0, "unknown", and from anything that is not a time.
    expect(listed[0].armed, 'the arming time is the time of the REGISTER').toBeGreaterThanOrEqual(before - 60);
    expect(listed[0].armed, 'the arming time is the time of the REGISTER').toBeLessThanOrEqual(after + 60);

    const unknown = idOf(`https://nowhere.invalid/${uniqueId()}`);
    const refused = await webpush(desktop, `UNREGISTER ${unknown}`);
    expect(refused.command, refused.raw).toBe('FAIL');
    expect(refused.params.slice(0, 4), refused.raw).toEqual(['WEBPUSH', 'INVALID_PARAMS', 'UNREGISTER', unknown]);
    expect(refused.params[4], refused.raw).toContain('No push subscription with that id');
    expect((await list(desktop)).map((s) => s.endpoint), 'an unknown id removes nothing').toEqual([endpoint]);

    const removed = await webpush(desktop, `UNREGISTER ${listed[0].id.toUpperCase()}`);
    expect(removed.command, removed.raw).toBe('WEBPUSH');
    expect(removed.params, 'the answer names the endpoint that was removed').toEqual(['UNREGISTER', endpoint]);
    expect(await list(desktop), 'LIST is empty for the connection that removed it').toEqual([]);
    expect(await list(phone), 'and for the one that registered it').toEqual([]);
  }, 90_000);

  // With the capability `*` is every subscription of the account.  (A
  // server that took it for an endpoint, as the draft has it, would echo
  // the same line and remove nothing.)
  it('UNREGISTER * removes every subscription of the account and is answered with one line', async () => {
    const acct = await poolAccount();
    const phone = await connect(HUB, [PUSH, MANAGE], acct);
    const desktop = await connect(HUB, [PUSH, MANAGE], acct);
    await wipe(phone);

    const endpoints = [newEndpoint('a'), newEndpoint('b')];
    for (const e of endpoints) await register(phone, e);
    expect((await list(desktop)).map((s) => s.endpoint).sort(), 'both are listed').toEqual([...endpoints].sort());

    const answer = answerLines(await upToPong(desktop, 'WEBPUSH UNREGISTER *'));
    expect(answer.map((m) => m.params), 'one line, whatever the number removed').toEqual([['UNREGISTER', '*']]);
    expect(answer[0].command).toBe('WEBPUSH');
    expect(await list(desktop), 'LIST is empty').toEqual([]);
    expect(await list(phone), 'for every connection of the account').toEqual([]);
  }, 90_000);

  // What the three label cases guard: the lines of the answer going out
  // bare, with the parser's ACK after them.  To a client that pairs answers
  // with labels that is an empty answer and lines it never asked for.
  it('a labelled LIST of two subscriptions is one labeled-response batch that carries the label, with no ACK', async () => {
    const acct = await poolAccount();
    const c = await connect(HUB, [PUSH, MANAGE, ...LABELS], acct);
    await wipe(c);
    const endpoints = [newEndpoint('la'), newEndpoint('lb')];
    for (const e of endpoints) await register(c, e);

    const label = `list${uniqueId()}`;
    const lines = await upToPong(c, `@label=${label} WEBPUSH LIST`);
    const answer = answerLines(lines);
    expect(answer.map((m) => m.command), answer.map((m) => m.raw).join(' | '))
      .toEqual(['BATCH', 'WEBPUSH', 'WEBPUSH', 'WEBPUSH', 'BATCH']);
    const [open, row1, row2, end, close] = answer;

    expect(open.params[0].startsWith('+'), open.raw).toBe(true);
    expect(open.params[1], open.raw).toBe('labeled-response');
    expect(open.tags.label, 'the batch carries the label').toBe(label);
    const ref = open.params[0].slice(1);
    for (const m of [row1, row2, end]) expect(m.tags.batch, m.raw).toBe(ref);
    expect([row1, row2].map((m) => m.params[3]).sort(), 'a row for each subscription').toEqual([...endpoints].sort());
    expect(end.params, end.raw).toEqual(['LIST', '*']);
    expect(close.params[0], close.raw).toBe(`-${ref}`);
    expect(lines.filter((m) => m.tags.label !== undefined).length, 'the label is used once').toBe(1);
  }, 90_000);

  it('a labelled UNREGISTER * is one line that carries the label', async () => {
    const acct = await poolAccount();
    const c = await connect(HUB, [PUSH, MANAGE, ...LABELS], acct);
    await wipe(c);
    for (const e of [newEndpoint('ua'), newEndpoint('ub')]) await register(c, e);

    const label = `all${uniqueId()}`;
    const lines = await upToPong(c, `@label=${label} WEBPUSH UNREGISTER *`);
    const answer = answerLines(lines);
    expect(answer.map((m) => m.command), answer.map((m) => m.raw).join(' | ')).toEqual(['WEBPUSH']);
    expect(answer[0].params, answer[0].raw).toEqual(['UNREGISTER', '*']);
    expect(answer[0].tags.label, 'the line carries the label').toBe(label);
    expect(answer[0].tags.batch, 'one line needs no batch').toBeUndefined();
    expect(await list(c), 'both subscriptions are gone').toEqual([]);
  }, 90_000);

  it('a labelled LIST from a connection that is not logged in is one labelled FAIL', async () => {
    const c = await connect(HUB, [PUSH, MANAGE, ...LABELS]);
    const label = `anon${uniqueId()}`;
    const lines = await upToPong(c, `@label=${label} WEBPUSH LIST`);
    const answer = answerLines(lines);
    expect(answer.map((m) => m.command), answer.map((m) => m.raw).join(' | ')).toEqual(['FAIL']);
    expect(answer[0].params.slice(0, 3), answer[0].raw).toEqual(['WEBPUSH', 'ACCOUNT_REQUIRED', 'LIST']);
    expect(answer[0].params[3], answer[0].raw).toContain('You must be logged in to list push subscriptions');
    expect(answer[0].tags.label, 'the FAIL carries the label').toBe(label);
  }, 60_000);

  // The capability is the connection's own.  The second connection here
  // joins the first one's session, and the session as a whole does hold the
  // capability: judged by the session, this connection would be given LIST
  // and its `*` would remove everything.  A server that gave the new
  // subcommands to every draft/webpush client fails here as well.
  it('a connection with draft/webpush alone gets no LIST, and its UNREGISTER * and UNREGISTER <id> remove nothing', async () => {
    const acct = await poolAccount();
    const capable = await connect(HUB, [PUSH, MANAGE], acct);
    const plain = await connect(HUB, [PUSH], acct);
    await wipe(capable);

    const endpoint = newEndpoint('plain');
    await register(plain, endpoint);   // the draft's own subcommands need no more than draft/webpush

    const refused = await webpush(plain, 'LIST');
    expect(refused.command, refused.raw).toBe('FAIL');
    expect(refused.params.slice(0, 3), refused.raw).toEqual(['WEBPUSH', 'INVALID_PARAMS', 'LIST']);
    expect(refused.params[3], refused.raw).toContain('Unknown subcommand (expected REGISTER or UNREGISTER)');

    // To this connection `*` and an id are endpoints, and the draft's
    // UNREGISTER succeeds for an endpoint that is not registered: echoed.
    const star = await webpush(plain, 'UNREGISTER *');
    expect(star.command, star.raw).toBe('WEBPUSH');
    expect(star.params, star.raw).toEqual(['UNREGISTER', '*']);
    const byId = await webpush(plain, `UNREGISTER ${idOf(endpoint)}`);
    expect(byId.command, byId.raw).toBe('WEBPUSH');
    expect(byId.params, 'the id is echoed as the endpoint it was taken for').toEqual(['UNREGISTER', idOf(endpoint)]);

    // The removals are done by the time they are answered, on this server:
    // the capable connection's LIST comes after both answers.
    expect((await list(capable)).map((s) => s.endpoint), 'the subscription is still there').toEqual([endpoint]);
  }, 90_000);

  it("an account is shown its own subscriptions only, and cannot remove another account's", async () => {
    const owner = await connect(HUB, [PUSH, MANAGE], await poolAccount());
    const stranger = await connect(HUB, [PUSH, MANAGE], await poolAccount());
    await wipe(owner);
    await wipe(stranger);

    const endpoint = newEndpoint('mine');
    await register(owner, endpoint);

    expect(await list(stranger), "the other account's LIST is empty").toEqual([]);
    const byId = await webpush(stranger, `UNREGISTER ${idOf(endpoint)}`);
    expect(byId.command, byId.raw).toBe('FAIL');
    expect(byId.params.slice(0, 4), byId.raw).toEqual(['WEBPUSH', 'INVALID_PARAMS', 'UNREGISTER', idOf(endpoint)]);
    const star = await webpush(stranger, 'UNREGISTER *');
    expect(star.params, star.raw).toEqual(['UNREGISTER', '*']);

    expect((await list(owner)).map((s) => s.endpoint), "the owner's subscription is untouched").toEqual([endpoint]);
  }, 90_000);

  // The removal travels as `WP U <account> <endpoint> <removed>`; the id is
  // the same on every server, so either one can be asked to remove it.
  it('what one server registers the other lists, and what one removes the other no longer lists', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const { hub, leaf } = await onBothServers();

    const endpoint = newEndpoint('far');
    await register(hub, endpoint);
    const onHub = (await list(hub)).find((s) => s.endpoint === endpoint);
    expect(onHub, 'the hub lists it').toBeDefined();
    const onLeaf = (await listedWhen(leaf, (subs) => subs.some((s) => s.endpoint === endpoint),
      'the leaf lists what the hub registered')).find((s) => s.endpoint === endpoint);
    expect(onLeaf, 'the leaf shows the same id and the same arming time').toEqual(onHub);

    const removed = await webpush(hub, `UNREGISTER ${idOf(endpoint)}`);
    expect(removed.params, removed.raw).toEqual(['UNREGISTER', endpoint]);
    expect((await list(hub)).map((s) => s.endpoint), 'gone on the hub').not.toContain(endpoint);
    await listedWhen(leaf, (subs) => !subs.some((s) => s.endpoint === endpoint),
      'the leaf no longer lists what the hub removed');
  }, 120_000);

  // A removal leaves a marker with its time, and a server refuses a
  // registration no newer than a marker it holds.  A REGISTER in the
  // removal's own second would be armed at that second and refused by every
  // other server, which would also send the refusal back and undo it where
  // it was made; so such a REGISTER is armed one second after the removal.
  // Without that rule the leaf never lists the endpoint again here.
  it('UNREGISTER and REGISTER of one endpoint in the same moment leave it registered on both servers', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const { hub, leaf } = await onBothServers();

    const endpoint = newEndpoint('again');
    await register(hub, endpoint);
    const first = (await listedWhen(leaf, (subs) => subs.some((s) => s.endpoint === endpoint),
      'the leaf lists the first registration')).find((s) => s.endpoint === endpoint);
    expect(first).toBeDefined();
    const firstArmed = first?.armed ?? 0;

    // Both lines in one write, so the server handles them in the same second.
    hub.clearRawBuffer();
    hub.send(`WEBPUSH UNREGISTER ${endpoint}\r\nWEBPUSH REGISTER ${endpoint} ${pushKeys()}`);
    await hub.waitForParsedLine(
      (m) => m.command === 'WEBPUSH' && m.params[0] === 'UNREGISTER' && m.params[1] === endpoint, 20_000);
    const again = await hub.waitForParsedLine(
      (m) => (m.command === 'WEBPUSH' && m.params[0] === 'REGISTER') || (m.command === 'FAIL' && m.params[0] === 'WEBPUSH'),
      20_000);
    expect(again.command, again.raw).toBe('WEBPUSH');

    const onHub = (await list(hub)).find((s) => s.endpoint === endpoint);
    expect(onHub, 'listed on the hub').toBeDefined();
    const rearmed = onHub?.armed ?? 0;
    expect(rearmed, 'armed after the removal, which was no earlier than the first arming').toBeGreaterThan(firstArmed);

    // The leaf listed the endpoint all along with its first arming time; the
    // new time is what shows it applied the removal and then took the new
    // registration.
    await listedWhen(leaf, (subs) => subs.some((s) => s.endpoint === endpoint && s.armed === rearmed),
      'the leaf lists the endpoint with its new arming time');
    // And the hub still lists it, as it was armed.
    expect((await list(hub)).find((s) => s.endpoint === endpoint)?.armed, 'still listed on the hub').toBe(rearmed);
  }, 120_000);
});
