/**
 * evilnet.github.io/metadata-batch before registration: the `before-connect`
 * token (design: .claude/para/projects/2026-11-27-metadata-batch-before-
 * registration-design.md, "The window", "What the server answers").
 *
 * A client that logged in by SASL (it has received 903) and has not sent
 * CAP END may send one metadata batch of SUB and UNSUB lines on `*`.  It is
 * held and applied at its BATCH - as after registration, below
 * METADATA_RATE_LIMIT, and answered the same way: one top-level
 * evilnet.github.io/metadata-batch-sub batch named by the nick the server
 * has accepted for the connection, or `*` while it has accepted none (no
 * NICK yet, or a NICK deferred until registration because the account's
 * own session holds that nick); a labeled batch gets the ordinary labeled response
 * (the label on the lone -sub batch's BATCH +, an ACK when empty).  Nothing
 * before registration sends the connection a metadata notification.
 *
 * Every other opening before registration is refused as before, with one
 * FAIL BATCH METADATA_BATCH_INVALID and nothing subscribed: before 903 (a
 * batch pipelined behind AUTHENTICATE), never logged in, logged in by
 * REGISTER rather than SASL, a target other than `*`, the setting
 * METADATA_BATCH_BEFORE_CONNECT off, after CAP END while registration is
 * still pending.  A SET in the batch fails it (nothing of it applied); a
 * batch still open at CAP END is failed there and registration completes; a
 * second batch inside the cooldown is refused METADATA_BATCH_COOLDOWN; one
 * left open on a connection that never registers is failed TIMEOUT once it
 * has been open CLIENT_BATCH_TIMEOUT, if the registration timeout has not
 * closed the connection first (then it goes with the connection, nothing
 * of it applied).  Inside the window a FAIL METADATA of a SUB line is a
 * reply inside the -sub batch, not a failure of the batch; CAP REQ -
 * of the metadata capability drops the subscriptions and discards an open
 * batch; the setting switched off does not touch a batch already open; a
 * second SASL login keeps the connection's subscriptions.  Before CAP END
 * the connection has no class, so the answer is held to
 * DEFAULTMAXSENDQLENGTH, not the class sendq (the size case below).
 *
 * A revive (a held session's client takes the socket of a connection that
 * logged in to its account) gives the held client the reviving connection's
 * subscriptions and client batch state -- its dead batch reference, the
 * failed batch's window, the BATCH_RATE_LIMIT opens count (one count for
 * multiline and metadata openings) -- and none of the previous socket's:
 * connection-scoped state is per device.  A held client keeps no
 * subscriptions (that free itself is not visible on the wire: what the
 * cases can see is the revived client's list).  The previous socket goes
 * away abruptly; the hold is awaited on the oper's WHO (a held ghost shows
 * G).  Each revive case turns the hold off at its end (no held session is
 * left behind).
 *
 * Each case logs in a fresh Keycloak account (deleted in afterAll).
 * "Nothing subscribed" is read with METADATA * SUBS: before registration
 * (fenced by CAP LIST, which an unregistered connection is answered) or
 * after it (fenced by PING).  METADATA_MAX_SUBS is raised for the 520-key
 * cases and put back; METADATA_BATCH_BEFORE_CONNECT and BATCH_RATE_LIMIT are
 * put back after their cases; all three again in beforeAll and afterAll.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick, IRC_OPER,
  getKeycloakAdminToken, authenticateSaslPlain, authenticateSaslOAuthBearer,
} from '../helpers/index.js';
import { bouncerDisableHold, bouncerEnableHold } from '../helpers/bouncer.js';
import {
  awaitMetadataBatchAnswer, foreignAnswerBatches, METADATA_BATCH_SUB, METADATA_BATCH_SET,
} from '../helpers/metadata-batch-answer.js';

const CAP = 'evilnet.github.io/metadata-batch';
const CAPS = ['batch', 'draft/metadata-2', 'labeled-response', CAP, 'sasl'];
const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const PASSWORD = 'Mdbatchpre!2026';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

type Msg = RawSocketClient['allParsedLines'][number];

describe('evilnet.github.io/metadata-batch before registration (before-connect)', () => {
  const mine: RawSocketClient[] = [];
  const created: string[] = [];
  let oper: RawSocketClient;

  async function kcAdmin(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await getKeycloakAdminToken();
    return fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
  }

  /** A bearer token for @a acct, minted to the public irc-client in this
   * file's realm (getKeycloakUserToken() defaults to another realm). */
  async function userToken(acct: string): Promise<string> {
    const res = await fetch(`${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: 'irc-client', username: acct, password: PASSWORD }),
    });
    if (!res.ok) throw new Error(`token for ${acct}: ${res.status} ${await res.text()}`);
    return (await res.json()).access_token;
  }

  /** A fresh Keycloak account, deleted in afterAll. */
  async function freshAccount(): Promise<string> {
    const acct = `testmbc${uniqueId()}`.slice(0, 15);
    const res = await kcAdmin('/users', {
      method: 'POST',
      body: JSON.stringify({
        username: acct, enabled: true, emailVerified: true, email: `${acct}@example.com`,
        credentials: [{ type: 'password', value: PASSWORD, temporary: false }],
      }),
    });
    if (!res.ok && res.status !== 409) throw new Error(`create ${acct}: ${res.status} ${await res.text()}`);
    created.push(acct);
    return acct;
  }

  function closeAll(list: RawSocketClient[]): void {
    for (const c of list.splice(0)) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* gone */ }
    }
  }

  async function operSync(): Promise<void> {
    const token = `ops${uniqueId().slice(0, 6)}`;
    oper.send(`PING :${token}`);
    await oper.waitForLine(new RegExp(`PONG .*${token}`), 30000);
    await sleep(300);
  }

  async function setting(name: string, value: string): Promise<void> {
    oper.send(`SET ${name} ${value}`);
    await operSync();
  }

  async function reset(name: string): Promise<void> {
    oper.send(`RESET ${name}`);
    await operSync();
  }

  beforeAll(async () => {
    oper = await createClientOnServer(PRIMARY_SERVER);
    await oper.capLs();
    oper.capEnd();
    oper.register(`mbco${uniqueId().slice(0, 6)}`);
    await oper.waitForNumeric('001', 15000);
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    oper.send('RESET METADATA_MAX_SUBS');
    oper.send('RESET METADATA_BATCH_BEFORE_CONNECT');
    oper.send('RESET BATCH_RATE_LIMIT');
    await operSync();
  }, 60000);

  /** Accounts a revive case turned hold on for and has not yet turned it
   * off again (endSession()): afterEach ends their sessions. */
  const holding = new Set<string>();

  afterEach(async () => {
    closeAll(mine);
    // A revive case that failed before its endSession(): its client's QUIT
    // just held the session.  A login of the account revives (or attaches
    // to) it and turns the hold off, which ends it: no held session is left
    // to hoard the account's channels.
    for (const acct of [...holding]) {
      holding.delete(acct);
      try {
        await sleep(1000);
        const { c } = await preregClient({ acct });
        await registerNow(c, false, 'mbrz');
      } catch (e) { console.warn(`[cleanup] hold of ${acct}: ${e}`); }
    }
    closeAll(mine);
  });

  afterAll(async () => {
    closeAll(mine);
    try {
      oper.send('RESET METADATA_MAX_SUBS');
      oper.send('RESET METADATA_BATCH_BEFORE_CONNECT');
      oper.send('RESET BATCH_RATE_LIMIT');
      await operSync();
    } catch (e) { console.warn(`[cleanup] settings: ${e}`); }
    try { oper.send('QUIT'); oper.close(); } catch { /* gone */ }
    for (const a of created) {
      try {
        const res = await kcAdmin(`/users?username=${encodeURIComponent(a)}&exact=true`);
        if (!res.ok) continue;
        const users: Array<{ id: string }> = await res.json();
        for (const u of users) await kcAdmin(`/users/${u.id}`, { method: 'DELETE' });
      } catch (e) { console.warn(`[cleanup] ${a}: ${e}`); }
    }
  });

  /** A connection on the hub that has negotiated CAP 302 with batch,
   * draft/metadata-2, labeled-response, the capability and sasl (and
   * @a opts.caps), logged in by SASL PLAIN as @a opts.acct when given, and,
   * with @a opts.nick, sent NICK and USER (registration then waits for CAP
   * END), on the hub's port @a opts.port when given.  Returns before CAP END
   * (connectPreAway(), pre-away-session.test.ts, the model). */
  async function preregClient(opts: { acct?: string; nick?: string; caps?: string[]; port?: number } = {}): Promise<{ c: RawSocketClient; nick?: string }> {
    const c = opts.port
      ? await createRawSocketClient(PRIMARY_SERVER.host, opts.port)
      : await createClientOnServer(PRIMARY_SERVER);
    mine.push(c);
    const ls = await c.capLs(302);
    expect(ls.get(CAP) ?? '', 'the capability advertises before-connect').toMatch(/(^|,)before-connect$/);
    const r = await c.capReq([...CAPS, ...(opts.caps ?? [])]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    if (opts.acct) {
      const res = await authenticateSaslPlain(c, opts.acct, PASSWORD);
      expect(res.success, `SASL PLAIN ${opts.acct}: ${res.error ?? res.numeric}`).toBe(true);
    }
    let nick: string | undefined;
    if (opts.nick) {
      nick = uniqueNick(opts.nick);
      c.register(nick);
    }
    return { c, nick };
  }

  /** Index of @a m in what @a c received. */
  const at = (c: RawSocketClient, m: Msg): number => c.allParsedLines.indexOf(m);

  /** Everything @a c sent before this has been handled, before registration:
   * CAP LIST is answered to an unregistered connection. */
  async function fencePre(c: RawSocketClient): Promise<void> {
    const mark = c.allParsedLines.length;
    c.send('CAP LIST');
    await c.waitForParsedLine(m => m.command === 'CAP' && m.params[1] === 'LIST' && at(c, m) >= mark, 15000);
  }

  /** The same once registered (PING/PONG). */
  async function fence(c: RawSocketClient): Promise<void> {
    const token = `mbc${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), 15000);
  }

  /** CAP END (and NICK/USER unless @a nickSent), the welcome, hold off. */
  async function registerNow(c: RawSocketClient, nickSent: boolean, prefix = 'mbcr'): Promise<void> {
    c.capEnd();
    if (!nickSent) c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
  }

  /** METADATA * SUBS: the keys listed (772), registered (@a pre false) or not. */
  async function subs(c: RawSocketClient, pre: boolean): Promise<string[]> {
    const mark = c.allParsedLines.length;
    c.send('METADATA * SUBS');
    if (pre) await fencePre(c); else await fence(c);
    return c.allParsedLines.slice(mark).filter(m => m.command === '772')
      .map(m => m.params[m.params.length - 1]);
  }

  const isFailBatch = (m: Msg): boolean => m.command === 'FAIL' && m.params[0] === 'BATCH';
  const newRef = (): string => `b${uniqueId().slice(0, 6)}`;
  /** BATCH +, each line tagged, BATCH - (unless @a open), as separate lines. */
  function sendBatch(c: RawSocketClient, ref: string, target: string, lines: string[],
                     opts: { label?: string; open?: boolean } = {}): void {
    c.send(`${opts.label ? `@label=${opts.label} ` : ''}BATCH +${ref} ${CAP} ${target}`);
    for (const l of lines) c.send(`@batch=${ref} METADATA ${target} ${l}`);
    if (!opts.open) c.send(`BATCH -${ref}`);
  }

  /** The FAIL BATCH and metadata replies @a c got from @a mark on. */
  const failsSince = (c: RawSocketClient, mark: number): string[][] =>
    c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.params.slice(0, 2));
  const repliesSince = (c: RawSocketClient, mark: number): string[] =>
    c.allParsedLines.slice(mark).filter(m => ['761', '770', '771'].includes(m.command)).map(m => m.raw);

  /** One FAIL BATCH METADATA_BATCH_INVALID among what @a c got from @a mark,
   * and no reply of a batch (no 761/770/771, no answer batch). */
  function expectRefusedOnce(c: RawSocketClient, mark: number, what: string): void {
    expect(failsSince(c, mark), `${what}: FAIL BATCH lines`).toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
    expect(repliesSince(c, mark), `${what}: no 761/770/771`).toEqual([]);
    expect(c.allParsedLines.slice(mark).filter(m => m.command === 'BATCH' && m.params[1] === METADATA_BATCH_SUB)
      .map(m => m.raw), `${what}: no -sub batch`).toEqual([]);
  }

  /** 520 keys, 13 to a SUB line: 40 lines. */
  const keys520 = Array.from({ length: 520 }, (_, i) => `mbc.k${String(i).padStart(3, '0')}`);
  const subLines520 = Array.from({ length: 40 }, (_, i) => `SUB ${keys520.slice(i * 13, i * 13 + 13).join(' ')}`);

  it('after 903, before CAP END: 40 SUB lines (520 keys) pipelined are all subscribed; one top-level -sub batch; SUBS after registration lists 520', async () => {
    await setting('METADATA_MAX_SUBS', '600');
    try {
      const { c, nick } = await preregClient({ acct: await freshAccount(), nick: 'mbcf' });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      sendBatch(c, ref, '*', subLines520);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 20000);
      expect(a.children.map(ch => ch.type), 'one -sub batch').toEqual([METADATA_BATCH_SUB]);
      expect(a.children[0].params, 'named by the nick NICK set').toEqual([nick]);
      expect(a.frame, 'top-level: no enclosing batch').toBeUndefined();
      expect(a.children[0].open.tags.batch, 'BATCH +: top-level').toBeUndefined();
      expect(a.children[0].open.tags.label, 'no label').toBeUndefined();
      expect(foreignAnswerBatches(a.all), "no batch of the client's type").toEqual([]);
      expect(a.sub!.filter(m => m.command !== '770').map(m => m.raw), 'nothing but 770').toEqual([]);
      expect(a.sub!.map(m => m.params[m.params.length - 1]), 'a 770 per key, in order').toEqual(keys520);
      expect(a.sub!.map(m => m.params[0]), "every 770's first parameter is the nick").toEqual(keys520.map(() => nick));
      await fencePre(c);
      const since = c.allParsedLines.slice(mark);
      expect(since.filter(m => m.command === 'FAIL').map(m => m.raw), 'no FAIL METADATA RATE_LIMITED, no FAIL BATCH').toEqual([]);
      expect(since.filter(m => m.command === 'BATCH' && m.params[1] === METADATA_BATCH_SUB && m.params[0].startsWith('+')).length,
        'one -sub batch').toBe(1);
      await registerNow(c, true);
      const listed = await subs(c, false);
      expect(listed.length, 'SUBS after registration').toBe(520);
      expect([...listed].sort()).toEqual(keys520);
    } finally {
      await reset('METADATA_MAX_SUBS');
    }
  }, 90000);

  it('BATCH - and CAP END in one write: the answer is whole and comes before 001', async () => {
    const { c } = await preregClient({ acct: await freshAccount(), nick: 'mbcw' });
    const ref = newRef();
    const mark = c.allParsedLines.length;
    sendBatch(c, ref, '*', ['SUB mbc.w1 mbc.w2', 'SUB mbc.w3'], { open: true });
    c.send(`BATCH -${ref}\r\nCAP END`);
    const welcome = await c.waitForNumeric('001', 20000);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
    expect(a.sub!.map(m => `${m.command} ${m.params[m.params.length - 1]}`)).toEqual(['770 mbc.w1', '770 mbc.w2', '770 mbc.w3']);
    expect(a.children[0].close, 'the -sub batch ended').toBeDefined();
    expect(at(c, a.children[0].close!), 'its BATCH - before 001').toBeLessThan(at(c, welcome));
    expect(failsSince(c, mark), 'nothing failed').toEqual([]);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    expect((await subs(c, false)).sort()).toEqual(['mbc.w1', 'mbc.w2', 'mbc.w3']);
  }, 60000);

  it('UNSUB in the same batch is applied', async () => {
    const { c } = await preregClient({ acct: await freshAccount() });
    const mark = c.allParsedLines.length;
    sendBatch(c, newRef(), '*', ['SUB mbc.u1 mbc.u2', 'UNSUB mbc.u2']);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
    expect(a.sub!.map(m => `${m.command} ${m.params[m.params.length - 1]}`)).toEqual(['770 mbc.u1', '770 mbc.u2', '771 mbc.u2']);
    await registerNow(c, false);
    expect(await subs(c, false)).toEqual(['mbc.u1']);
  }, 60000);

  it("a labeled batch before registration: the label is on the -sub batch's BATCH +; empty and labeled: ACK", async () => {
    const { c } = await preregClient({ acct: await freshAccount() });
    const mark = c.allParsedLines.length;
    sendBatch(c, newRef(), '*', ['SUB mbc.l1'], { label: 'lbpre' });
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
    expect(a.frame, 'one batch: no labeled-response batch').toBeUndefined();
    expect(a.children[0].open.tags.label, "the label on the -sub batch's BATCH +").toBe('lbpre');
    expect(a.all.filter(m => m.tags.label !== undefined).map(m => m.raw), 'the label once').toEqual([a.first.raw]);
    expect(a.sub!.map(m => m.command)).toEqual(['770']);

    // Empty and labeled, on a connection of its own (no cooldown from the first).
    const { c: e } = await preregClient({ acct: await freshAccount() });
    const em = e.allParsedLines.length;
    sendBatch(e, newRef(), '*', [], { label: 'lbempty' });
    await fencePre(e);
    const since = e.allParsedLines.slice(em);
    const list = since.findIndex(m => m.command === 'CAP' && m.params[1] === 'LIST');
    expect(since.slice(0, list).map(m => [m.command, m.tags.label]), 'between BATCH + and the fence').toEqual([['ACK', 'lbempty']]);
  }, 60000);

  it('no NICK sent yet: the -sub batch and its 770 lines name *', async () => {
    const { c } = await preregClient({ acct: await freshAccount() });
    const mark = c.allParsedLines.length;
    sendBatch(c, newRef(), '*', ['SUB mbc.s1 mbc.s2']);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
    expect(a.children[0].params, 'the -sub batch').toEqual(['*']);
    expect(a.sub!.map(m => [m.command, m.params[0]]), 'each 770').toEqual([['770', '*'], ['770', '*']]);
  }, 60000);

  describe('refusals: one FAIL BATCH METADATA_BATCH_INVALID, nothing subscribed', () => {
    it('pipelined behind AUTHENTICATE, before 903', async () => {
      const acct = await freshAccount();
      const { c } = await preregClient();
      c.send('AUTHENTICATE PLAIN');
      await c.waitForParsedLine(m => m.command === 'AUTHENTICATE' && m.params[0] === '+', 10000);
      const payload = Buffer.from(`${acct}\0${acct}\0${PASSWORD}`).toString('base64');
      const ref = newRef();
      const mark = c.allParsedLines.length;
      // The credentials and the whole batch in one write: the login is checked
      // asynchronously, so the batch is read before the 903.
      c.send([`AUTHENTICATE ${payload}`, `BATCH +${ref} ${CAP} *`,
        `@batch=${ref} METADATA * SUB mbc.a1`, `BATCH -${ref}`].join('\r\n'));
      const ok = await c.waitForNumeric('903', 20000);
      await fencePre(c);
      const fail = c.allParsedLines.slice(mark).find(isFailBatch);
      expect(fail, 'refused').toBeDefined();
      expect(at(c, fail!), 'refused before the 903').toBeLessThan(at(c, ok));
      expectRefusedOnce(c, mark, 'before 903');
      expect(await subs(c, true)).toEqual([]);
    }, 60000);

    it('never logged in', async () => {
      const { c } = await preregClient();
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbc.n1']);
      await fencePre(c);
      expectRefusedOnce(c, mark, 'never logged in');
      expect(await subs(c, true)).toEqual([]);
    }, 60000);

    it('logged in by REGISTER, not SASL', async () => {
      const { c } = await preregClient({ caps: ['draft/account-registration'] });
      const acct = `testmbc${uniqueId()}`.slice(0, 15);
      c.send(`REGISTER ${acct} * ${PASSWORD}`);
      const ok = await c.waitForParsedLine(m => (m.command === 'REGISTER' && m.params[0] === 'SUCCESS')
        || (m.command === 'FAIL' && m.params[0] === 'REGISTER'), 20000);
      expect(ok.raw, 'REGISTER before registration').toMatch(/ REGISTER SUCCESS /);
      created.push(acct);
      // The login it made (FLAG_REGLOGIN): the account is the connection's.
      expect(ok.params[1]).toBe(acct);
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbc.g1']);
      await fencePre(c);
      expectRefusedOnce(c, mark, 'a REGISTER login');
      expect(await subs(c, true)).toEqual([]);
    }, 60000);

    it('target is the own nick, not *', async () => {
      const { c, nick } = await preregClient({ acct: await freshAccount(), nick: 'mbct' });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), nick!, ['SUB mbc.t1']);
      await fencePre(c);
      expectRefusedOnce(c, mark, 'target the nick');
      expect(await subs(c, true)).toEqual([]);
    }, 60000);

    it('a SET in the batch fails it; the SUBs before it are not applied', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbc.e1', 'SET mbc.e2 :v', 'SUB mbc.e3']);
      await fencePre(c);
      expectRefusedOnce(c, mark, 'a SET in it');
      expect(await subs(c, true)).toEqual([]);
      await registerNow(c, false);
      c.send('METADATA * GET mbc.e2');
      const g = await c.waitForParsedLine(m => (m.command === '761' || m.command === '766') && m.params[2] === 'mbc.e2', 10000);
      expect(g.command, 'the SET was not applied').toBe('766');
    }, 60000);

    it('the setting off', async () => {
      await setting('METADATA_BATCH_BEFORE_CONNECT', 'FALSE');
      try {
        const c = await createClientOnServer(PRIMARY_SERVER);
        mine.push(c);
        await c.capLs(302);
        expect((await c.capReq(CAPS)).nak).toEqual([]);
        const acct = await freshAccount();
        expect((await authenticateSaslPlain(c, acct, PASSWORD)).success).toBe(true);
        const mark = c.allParsedLines.length;
        sendBatch(c, newRef(), '*', ['SUB mbc.o1']);
        await fencePre(c);
        expectRefusedOnce(c, mark, 'the setting off');
        expect(await subs(c, true)).toEqual([]);
      } finally {
        await reset('METADATA_BATCH_BEFORE_CONNECT');
      }
    }, 60000);

    it('still open at CAP END: failed there, registration completes, nothing subscribed', async () => {
      const { c, nick } = await preregClient({ acct: await freshAccount(), nick: 'mbcx' });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      sendBatch(c, ref, '*', ['SUB mbc.x1'], { open: true });
      await fencePre(c);
      expect(failsSince(c, mark), 'open: not failed yet').toEqual([]);
      c.capEnd();
      const welcome = await c.waitForNumeric('001', 20000);
      expect(welcome.params[0].toLowerCase()).toBe(nick!.toLowerCase());
      await c.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      await bouncerDisableHold(c);
      // Its end and a late line after registration: nothing answers them.
      c.send(`@batch=${ref} METADATA * SUB mbc.x2`);
      c.send(`BATCH -${ref}`);
      await fence(c);
      expectRefusedOnce(c, mark, 'open at CAP END');
      const fail = c.allParsedLines.slice(mark).find(isFailBatch)!;
      expect(at(c, fail), 'failed before 001').toBeLessThan(at(c, welcome));
      expect(await subs(c, false)).toEqual([]);
    }, 60000);

    it('opened after CAP END while registration is still pending', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      const mark = c.allParsedLines.length;
      c.capEnd();
      sendBatch(c, newRef(), '*', ['SUB mbc.p1']);
      c.register(uniqueNick('mbcp'));
      const welcome = await c.waitForNumeric('001', 20000);
      await c.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      await bouncerDisableHold(c);
      await fence(c);
      expectRefusedOnce(c, mark, 'after CAP END');
      expect(at(c, c.allParsedLines.slice(mark).find(isFailBatch)!), 'refused before 001').toBeLessThan(at(c, welcome));
      expect(await subs(c, false)).toEqual([]);
    }, 60000);
  });

  it('a second batch before registration inside the cooldown is refused METADATA_BATCH_COOLDOWN', async () => {
    const { c } = await preregClient({ acct: await freshAccount() });
    // About 600 counted bytes: a cooldown of (2 + 4) x 50 / 100 = 3 s.
    const first = Array.from({ length: 6 }, (_, i) =>
      `SUB ${Array.from({ length: 8 }, (_, j) => `mbc.c${i}${j}x`).join(' ')}`);
    const mark = c.allParsedLines.length;
    const r2 = newRef();
    sendBatch(c, newRef(), '*', first);
    sendBatch(c, r2, '*', ['SUB mbc.c99']);
    await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
    await fencePre(c);
    const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
    expect(fails.map(m => m.params.slice(0, 2)), 'the second').toEqual([['BATCH', 'METADATA_BATCH_COOLDOWN']]);
    expect(Number(fails[0].params[2]), 'seconds left').toBeGreaterThan(0);
    const listed = await subs(c, true);
    expect(listed.length, 'the first batch only').toBe(48);
    expect(listed).not.toContain('mbc.c99');
  }, 60000);

  it('left open and never registered, opened well inside the registration timeout: FAIL BATCH TIMEOUT, then the closing ERROR', async () => {
    // The batch is opened a few seconds after the connect, so its
    // CLIENT_BATCH_TIMEOUT (30 s) runs out before the registration timeout
    // (CONNECTTIMEOUT, 60 s by default) closes the connection: it is failed
    // TIMEOUT first.  (One opened less than 30 s before the registration
    // timeout gets only the closing ERROR: check_pings() closes the
    // connection first -- the documents say so; not pinned here.)
    // Counted from before the connection is made: the registration timeout
    // runs from the connect (cli_firsttime), not from the login.
    const t0 = Date.now();
    const { c } = await preregClient({ acct: await freshAccount() });
    // Subscriptions held on the client, and a second batch held open with
    // lines in it: both must go with the connection (the valgrind log).
    const mark = c.allParsedLines.length;
    sendBatch(c, newRef(), '*', ['SUB mbc.v1 mbc.v2']);
    await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
    await sleep(2500);   // the first batch's cooldown: (2 + 0) x 50 / 100 = 1 s
    const ref = newRef();
    sendBatch(c, ref, '*', ['SUB mbc.v3', 'SUB mbc.v4 mbc.v5'], { open: true });
    await fencePre(c);
    expect(failsSince(c, mark), 'the second batch is open').toEqual([]);
    const f = await c.waitForParsedLine(isFailBatch, 90000);
    const after = (Date.now() - t0) / 1000;
    console.log(`[metadata-batch-before-connect] FAIL BATCH TIMEOUT ${after.toFixed(1)} s after the connect`);
    expect(f.params.slice(0, 3)).toEqual(['BATCH', 'TIMEOUT', ref]);
    // A loose bound only: the registration timeout (60 s) from the connect,
    // and 15 s for the periodic check, the client's own clock and a hub run
    // under valgrind.  The pin is the order below.
    expect(after, 'about the registration timeout (60 s from connect) at the latest').toBeLessThanOrEqual(75);
    // The reply comes first, then the connection is closed (ERROR).
    const err = await c.waitForParsedLine(m => m.command === 'ERROR', 30000);
    expect(at(c, f), 'FAIL BATCH TIMEOUT before the closing ERROR').toBeLessThan(at(c, err));
    // A second connection with subscriptions and a batch open goes away
    // abruptly.  Nothing on the wire can show that its held lines and its
    // subscriptions are freed with it: that half rests on the hub's
    // valgrind exit report (read after Task 2's run: no metadata or batch
    // frame in it).  This only makes the close happen.
    const { c: d } = await preregClient({ acct: await freshAccount() });
    const dm = d.allParsedLines.length;
    sendBatch(d, newRef(), '*', ['SUB mbc.d1']);
    await awaitMetadataBatchAnswer(d, dm, [METADATA_BATCH_SUB], 10000);
    await sleep(2500);
    sendBatch(d, newRef(), '*', ['SUB mbc.d2', 'SUB mbc.d3'], { open: true });
    await fencePre(d);
    d.close();
  }, 120000);

  it('a subscribed connection that has not registered receives no metadata notification; a registered one subscribed the same way does', async () => {
    // A PRIVATE key of the account: every subscribed session of the account
    // is told (metadata_notify_subscribers_butone(): self-sessions by
    // account), whoever of them changes it -- the one case in which a
    // connection that shares no channel with the setter is told.  Told, that
    // is, if it is IsUser() and IsAccount() with the account: the
    // unregistered one is neither (its login is applied at registration),
    // so the private-key route is closed to it twice.
    const acct = await freshAccount();
    const { c: pre } = await preregClient({ acct });
    const mark = pre.allParsedLines.length;
    sendBatch(pre, newRef(), '*', ['SUB mbc.z1']);
    const a = await awaitMetadataBatchAnswer(pre, mark, [METADATA_BATCH_SUB], 10000);
    expect(a.sub!.map(m => m.command), 'subscribed').toEqual(['770']);
    // The control: registered, same account, subscribed the ordinary way.
    const { c: ctl } = await preregClient({ acct });
    await registerNow(ctl, false, 'mbcz');
    ctl.send('METADATA * SUB mbc.z1');
    await ctl.waitForParsedLine(m => m.command === '770' && m.params[m.params.length - 1] === 'mbc.z1', 10000);
    // Another connection of the account, registered, sets the key.
    const { c: other } = await preregClient({ acct });
    await registerNow(other, false, 'mbcy');
    other.send('METADATA * SET mbc.z1 private :changed');
    await other.waitForParsedLine(m => m.command === '761' && m.params[2] === 'mbc.z1', 10000);
    const told = await ctl.waitForParsedLine(
      m => m.command === 'METADATA' && m.params[1] === 'mbc.z1', 10000);
    expect(told.params[told.params.length - 1], 'the registered control is notified').toBe('changed');
    await fence(other);
    await fence(ctl);
    await sleep(500);
    await fencePre(pre);
    expect(pre.allParsedLines.slice(mark).filter(m => m.command === 'METADATA').map(m => m.raw),
      'no notification before registration').toEqual([]);
  }, 60000);

  describe('inside the window: what a SUB line can fail, the capability dropped, the setting switched off, a second login', () => {
    /** "770 <key>", "771 <key>" or "FAIL <code> <key>" for each line of a
     * -sub batch. */
    const brief = (m: Msg): string => (m.command === 'FAIL'
      ? `FAIL ${m.params[0]} ${m.params[1]} ${m.params[2]}`
      : `${m.command} ${m.params[m.params.length - 1]}`);

    it('a FAIL METADATA inside the answer before registration: an invalid key gets KEY_INVALID in its place and the line goes on; past METADATA_MAX_SUBS (50) a line stops at TOO_MANY_SUBS for its first key over it; all inside the -sub batch, the batch not failed; SUBS after registration lists exactly the keys answered 770', async () => {
      // METADATA_MAX_SUBS at its default (put back in beforeAll): 50.  Five
      // lines: an invalid key and 12 keys, then 13 + 13 + 13 + 13.  The
      // limit is reached inside the fourth line (12 + 13 + 13 + 12 = 50).
      const keys = Array.from({ length: 64 }, (_, i) => `mbc.f${String(i).padStart(2, '0')}`);
      const bad = 'mbc.bad!key';
      const lines = [
        `SUB ${bad} ${keys.slice(0, 12).join(' ')}`,
        `SUB ${keys.slice(12, 25).join(' ')}`,
        `SUB ${keys.slice(25, 38).join(' ')}`,
        `SUB ${keys.slice(38, 51).join(' ')}`,
        `SUB ${keys.slice(51, 64).join(' ')}`,
      ];
      const { c } = await preregClient({ acct: await freshAccount() });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', lines);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      await fencePre(c);
      expect(a.sub!.map(brief), 'the -sub batch, in order').toEqual([
        `FAIL METADATA KEY_INVALID ${bad}`,
        ...keys.slice(0, 50).map(k => `770 ${k}`),
        `FAIL METADATA TOO_MANY_SUBS ${keys[50]}`,
        `FAIL METADATA TOO_MANY_SUBS ${keys[51]}`,
      ]);
      expect(a.sub!.map(m => m.params[0]), 'each 770 names *; each FAIL is METADATA')
        .toEqual(a.sub!.map(m => (m.command === 'FAIL' ? 'METADATA' : '*')));
      const since = c.allParsedLines.slice(mark);
      expect(since.filter(m => m.command === 'FAIL' && m.tags.batch !== a.children[0].id).map(m => m.raw),
        'no FAIL outside the -sub batch (no FAIL BATCH: the batch did not fail)').toEqual([]);
      expect(await subs(c, true), 'before registration').toHaveLength(50);
      await registerNow(c, false);
      expect((await subs(c, false)).sort(), 'after registration: exactly the keys answered 770')
        .toEqual(keys.slice(0, 50));
    }, 60000);

    it('CAP REQ -draft/metadata-2 inside the window after a batch was applied: the subscriptions are gone (requested again: SUBS lists none, before and after registration)', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbc.cd1 mbc.cd2']);
      await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      expect((await subs(c, true)).sort(), 'subscribed').toEqual(['mbc.cd1', 'mbc.cd2']);
      expect((await c.capReq(['-draft/metadata-2'])).ack, 'dropped').toEqual(['-draft/metadata-2']);
      expect((await c.capReq(['draft/metadata-2'])).ack, 'requested again').toEqual(['draft/metadata-2']);
      expect(await subs(c, true), 'before registration').toEqual([]);
      await registerNow(c, false);
      expect(await subs(c, false), 'after registration').toEqual([]);
    }, 60000);

    it('CAP REQ -draft/metadata-2 inside the window while a batch is open: the batch is discarded (its later BATCH - is not answered, nothing subscribed); a new batch is then taken', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      sendBatch(c, ref, '*', ['SUB mbc.co1', 'SUB mbc.co2'], { open: true });
      await fencePre(c);
      expect(c.allParsedLines.slice(mark).filter(m => m.command === 'FAIL' || m.command === 'BATCH').map(m => m.raw),
        'open: nothing answered yet').toEqual([]);
      expect((await c.capReq(['-draft/metadata-2'])).ack, 'dropped').toEqual(['-draft/metadata-2']);
      expect((await c.capReq(['draft/metadata-2'])).ack, 'requested again').toEqual(['draft/metadata-2']);
      // Its end, with the capability in use again: nothing answers it.
      c.send(`BATCH -${ref}`);
      await fencePre(c);
      const since = c.allParsedLines.slice(mark);
      expect(since.filter(m => m.command === 'BATCH').map(m => m.raw), 'no -sub batch').toEqual([]);
      expect(repliesSince(c, mark), 'no 761/770/771').toEqual([]);
      expect(since.filter(m => m.command === 'FAIL').map(m => m.raw), 'no FAIL: discarded, not failed').toEqual([]);
      expect(await subs(c, true), 'nothing subscribed').toEqual([]);
      // A discarded batch starts no cooldown: the next one is taken.
      const next = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbc.co3']);
      const a = await awaitMetadataBatchAnswer(c, next, [METADATA_BATCH_SUB], 10000);
      expect(a.sub!.map(brief)).toEqual(['770 mbc.co3']);
      expect(await subs(c, true)).toEqual(['mbc.co3']);
    }, 60000);

    it('the setting switched off while a batch is open: the batch still closes and is applied; a new opening is refused', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      sendBatch(c, ref, '*', ['SUB mbc.so1'], { open: true });
      await fencePre(c);
      await setting('METADATA_BATCH_BEFORE_CONNECT', 'FALSE');
      try {
        // A line and the end after the switch.
        c.send(`@batch=${ref} METADATA * SUB mbc.so2`);
        c.send(`BATCH -${ref}`);
        const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
        expect(a.sub!.map(brief), 'applied whole').toEqual(['770 mbc.so1', '770 mbc.so2']);
        await fencePre(c);
        expect(failsSince(c, mark), 'not failed').toEqual([]);
        const m2 = c.allParsedLines.length;
        sendBatch(c, newRef(), '*', ['SUB mbc.so3']);
        await fencePre(c);
        expectRefusedOnce(c, m2, 'a new opening with the setting off');
        expect((await subs(c, true)).sort()).toEqual(['mbc.so1', 'mbc.so2']);
      } finally {
        await reset('METADATA_BATCH_BEFORE_CONNECT');
      }
    }, 60000);

    it('a second SASL login as another account before registration: the subscriptions made under the first stay on the connection', async () => {
      // A SASL 3.2 client that has not registered may start a second
      // exchange and log in as anyone (sasl_restart_mechanism_allowed()):
      // with OAUTHBEARER under every SASL_REAUTH value (the bed: refresh,
      // under which PLAIN is answered 907).  The subscriptions are the
      // connection's, not the account's.
      const firstAcct = await freshAccount();
      const secondAcct = await freshAccount();
      const { c } = await preregClient({ acct: firstAcct });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbc.sl1 mbc.sl2']);
      await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      // The first login's 903 (the PLAIN helper returns at its 900): read
      // here, so the OAUTHBEARER helper's wait does not take it.
      await c.waitForNumeric('903', 5000);
      const m2 = c.allParsedLines.length;
      await authenticateSaslOAuthBearer(c, await userToken(secondAcct));
      const end = await c.waitForParsedLine(m => ['903', '904', '907', '908'].includes(m.command) && at(c, m) >= m2, 15000);
      expect(end.raw, `the second exchange, OAUTHBEARER as ${secondAcct}`).toMatch(/ 903 /);
      const logged = c.allParsedLines.slice(m2).find(m => m.command === '900');
      expect(logged?.params[2], 'logged in as the second account').toBe(secondAcct);
      expect((await subs(c, true)).sort(), 'before registration').toEqual(['mbc.sl1', 'mbc.sl2']);
      await registerNow(c, false);
      expect((await subs(c, false)).sort(), 'after registration').toEqual(['mbc.sl1', 'mbc.sl2']);
    }, 60000);
  });

  describe('a reference that is not valid, inside the window (after 903, before CAP END)', () => {
    it('an invalid reference is answered FAIL BATCH INVALID_REFTAG; the tagged line is ignored, nothing is subscribed', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      // is_valid_batch_reftag(): [A-Za-z0-9_:-]{1,64}, not starting with ':'.
      // Its BATCH - gets no answer either, but that cannot fail here: a
      // swallowed dead reference's end and an ignored unknown end look the
      // same on the wire (mr_batch() answers neither).  What can fail is
      // the tagged SUB: run as an ordinary pre-registration SUB, it would
      // be answered 770 and subscribed.
      const bad = 'bad.ref!';
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${bad} ${CAP} *`);
      c.send(`@batch=${bad} METADATA * SUB mbc.i1`);
      c.send(`BATCH -${bad}`);
      await fencePre(c);
      const fails = c.allParsedLines.slice(mark).filter(m => m.command === 'FAIL');
      expect(fails.map(m => m.params.slice(0, 3)), 'one FAIL, the reference echoed').toEqual([['BATCH', 'INVALID_REFTAG', bad]]);
      expect(repliesSince(c, mark), 'no 761/770/771').toEqual([]);
      expect(c.allParsedLines.slice(mark).filter(m => m.command === 'BATCH').map(m => m.raw), 'no answer batch').toEqual([]);
      expect(await subs(c, true), 'nothing subscribed').toEqual([]);
    }, 60000);

    it('an empty reference is answered 461 (ERR_NEEDMOREPARAMS) as for a registered client; nothing is subscribed', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      const mark = c.allParsedLines.length;
      c.send(`BATCH + ${CAP} *`);
      await fencePre(c);
      const since = c.allParsedLines.slice(mark);
      expect(since.filter(m => m.command === '461').map(m => m.params.slice(1, 2)), 'one 461 BATCH').toEqual([['BATCH']]);
      expect(since.filter(m => m.command === 'FAIL' || m.command === 'BATCH').map(m => m.raw), 'nothing else').toEqual([]);
      expect(await subs(c, true), 'nothing subscribed').toEqual([]);
    }, 60000);
  });

  describe('completing registration clears the metadata batch cooldown', () => {
    /** 48 keys of 40 characters, 8 to a SUB line: about 2000 counted bytes,
     * a batch cooldown of (2 + 13) x 50 / 100 = 7 s -- far longer than the
     * registration that follows, so a cooldown that survived it is seen. */
    const longKeys = Array.from({ length: 48 }, (_, i) => `mbc.long.${String(i).padStart(2, '0')}`.padEnd(40, 'x'));
    const longLines = Array.from({ length: 6 }, (_, i) => `SUB ${longKeys.slice(i * 8, i * 8 + 8).join(' ')}`);

    /** A full SET batch of two keys, sent now, answered by one -set batch. */
    async function expectSetBatchAccepted(c: RawSocketClient, what: string): Promise<void> {
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SET mbc.after1 :one', 'SET mbc.after2 :two']);
      await fence(c);
      expect(failsSince(c, mark), `${what}: no FAIL BATCH (METADATA_BATCH_COOLDOWN)`).toEqual([]);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SET], 15000);
      expect(a.children.map(ch => ch.type), `${what}: one -set batch`).toEqual([METADATA_BATCH_SET]);
      expect(failsSince(c, mark), `${what}: no FAIL BATCH (METADATA_BATCH_COOLDOWN)`).toEqual([]);
    }

    it('fresh: a batch before registration, then a full SET batch right after 001 is accepted at once', async () => {
      const { c } = await preregClient({ acct: await freshAccount(), nick: 'mbcc' });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', longLines);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      expect(a.sub!.length, 'subscribed').toBe(48);
      c.capEnd();
      await c.waitForNumeric('001', 20000);
      // At once: no wait for the 376.  The subscriptions first (a plain
      // SUBS, no batch: it does not touch the cooldown).
      expect((await subs(c, false)).sort(), 'the subscriptions are kept').toEqual([...longKeys].sort());
      await expectSetBatchAccepted(c, 'right after 001');
      await c.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      await bouncerDisableHold(c);
    }, 60000);

    it('attach: a device that subscribed in a batch before registration has those subscriptions after attaching, and its first batch is accepted at once', async () => {
      const acct = await freshAccount();
      const { c: primary, nick } = await preregClient({ acct, nick: 'mbca' });
      primary.capEnd();
      await primary.waitForNumeric('001', 20000);
      await primary.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      expect(await bouncerEnableHold(primary), 'a session to attach to').toBe(true);

      const { c: dev } = await preregClient({ acct });
      const mark = dev.allParsedLines.length;
      sendBatch(dev, newRef(), '*', longLines);
      await awaitMetadataBatchAnswer(dev, mark, [METADATA_BATCH_SUB], 10000);
      dev.capEnd();
      dev.register(nick!);
      const welcome = await dev.waitForNumeric('001', 20000);
      expect(welcome.params[0].toLowerCase(), 'attached: the session nick').toBe(nick!.toLowerCase());
      // The subscriptions (kept: the device's own Client and Connection).
      expect((await subs(dev, false)).sort(), 'the attached device keeps its subscriptions').toEqual([...longKeys].sort());
      await expectSetBatchAccepted(dev, 'the attached device, right after 001');
      await dev.waitForNumeric(['376', '422'], 15000);
      await bouncerDisableHold(primary);
    }, 60000);

    it("the gap: another connection of the account changes a key right after the first one's registration burst; the first, subscribed before registration, is notified", async () => {
      const acct = await freshAccount();
      const { c: other } = await preregClient({ acct });
      await registerNow(other, false, 'mbcg');
      const { c: pre } = await preregClient({ acct, nick: 'mbcp' });
      const mark = pre.allParsedLines.length;
      sendBatch(pre, newRef(), '*', ['SUB mbc.gap1']);
      await awaitMetadataBatchAnswer(pre, mark, [METADATA_BATCH_SUB], 10000);
      pre.capEnd();
      await pre.waitForNumeric('001', 20000);
      await pre.waitForNumeric(['376', '422'], 15000);
      // The burst is over: no wait, no fence.
      other.send('METADATA * SET mbc.gap1 private :late');
      const told = await pre.waitForParsedLine(m => m.command === 'METADATA' && m.params[1] === 'mbc.gap1', 10000);
      expect(told.params[told.params.length - 1]).toBe('late');
    }, 60000);

    it('the same change made before a SUB batch sent after registration is not notified', async () => {
      // The control for the gap: SUB sends no current values (770 only), so
      // a change made before the subscription is never told to it.  The
      // change is acknowledged (761) before the batch is sent: no race.
      const acct = await freshAccount();
      const { c: other } = await preregClient({ acct });
      await registerNow(other, false, 'mbcq');
      const { c: late } = await preregClient({ acct });
      await registerNow(late, false, 'mbcl');
      other.send('METADATA * SET mbc.gap2 private :early');
      await other.waitForParsedLine(m => m.command === '761' && m.params[2] === 'mbc.gap2', 10000);
      const mark = late.allParsedLines.length;
      sendBatch(late, newRef(), '*', ['SUB mbc.gap2']);
      await awaitMetadataBatchAnswer(late, mark, [METADATA_BATCH_SUB], 10000);
      await fence(late);
      await sleep(500);
      expect(late.allParsedLines.slice(mark).filter(m => m.command === 'METADATA').map(m => m.raw),
        'a change before the SUB is not told').toEqual([]);
    }, 60000);
  });

  describe('a revive: the held client takes the reviving connection\'s subscriptions and batch state', () => {
    /** The hub's port whose class has the default fake lag (RequireSASL). */
    const LAG_PORT = 6675;

    /** A registered connection of @a acct with hold on (the primary of its
     * session); @a opts.subs subscribed after registration and listed. */
    async function primaryWithHold(acct: string, opts: { subs?: string[]; caps?: string[] } = {}): Promise<{ c: RawSocketClient; nick: string }> {
      const { c, nick } = await preregClient({ acct, nick: 'mbrv', caps: opts.caps });
      c.capEnd();
      const w = await c.waitForNumeric('001', 20000);
      await c.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      holding.add(acct);
      expect(await bouncerEnableHold(c), 'hold on: a session').toBe(true);
      if (opts.subs?.length) {
        c.send(`METADATA * SUB ${opts.subs.join(' ')}`);
        expect((await subs(c, false)).sort(), 'the previous socket subscribed').toEqual([...opts.subs].sort());
      }
      return { c, nick: w.params[0] || nick! };
    }

    /** The session of @a nick is held: the oper's WHO shows its G flag (a
     * held ghost, whocmds.c; nobody in these cases is away), polled. */
    async function awaitHeld(nick: string): Promise<void> {
      const deadline = Date.now() + 10000;
      for (;;) {
        const mark = oper.allParsedLines.length;
        oper.send(`WHO ${nick}`);
        await oper.waitForParsedLine(m => m.command === '315' && at(oper, m) >= mark, 10000);
        const row = oper.allParsedLines.slice(mark).find(m => m.command === '352');
        if (row && (row.params[6] ?? '').startsWith('G')) return;
        if (Date.now() > deadline) throw new Error(`${nick} not held within 10 s`);
        await sleep(250);
      }
    }

    /** @a c goes away abruptly (no QUIT: its session is held), out of the
     * connections afterEach closes; returns once the session is held. */
    async function dropToHold(c: RawSocketClient, nick: string): Promise<void> {
      const i = mine.indexOf(c);
      if (i >= 0) mine.splice(i, 1);
      c.close();
      await awaitHeld(nick);
    }

    /** The case is over: hold off on @a c (the session ends). */
    async function endSession(c: RawSocketClient, acct: string): Promise<void> {
      expect(await bouncerDisableHold(c), 'hold off').toBe(true);
      holding.delete(acct);
    }

    /** CAP END alone on a reviving connection (NICK and USER were sent
     * before it); the welcome names the session's nick.  Returns after the
     * MOTD end: nothing else is sent in CAP END's write. */
    async function revive(c: RawSocketClient, nick: string): Promise<Msg> {
      c.capEnd();
      const w = await c.waitForNumeric('001', 20000);
      expect(w.params[0].toLowerCase(), 'revived: the session nick').toBe(nick.toLowerCase());
      await c.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      return w;
    }

    it('revive: the revived client has exactly the subscriptions the reviving connection made before registration', async () => {
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct, { subs: ['mbr.a.old1', 'mbr.a.old2'] });
      await dropToHold(first, nick);
      const { c } = await preregClient({ acct, nick: 'mbrn' });
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbr.a.new1 mbr.a.new2']);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      expect(a.sub!.map(m => `${m.command} ${m.params[m.params.length - 1]}`)).toEqual(['770 mbr.a.new1', '770 mbr.a.new2']);
      await revive(c, nick);
      expect((await subs(c, false)).sort(), "exactly the reviving connection's, none of the previous socket's")
        .toEqual(['mbr.a.new1', 'mbr.a.new2']);
      await endSession(c, acct);
    }, 60000);

    it('revive: a reviving connection that subscribed to nothing has none', async () => {
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct, { subs: ['mbr.b.old1'] });
      await dropToHold(first, nick);
      const { c } = await preregClient({ acct, nick: 'mbrn' });
      await revive(c, nick);
      expect(await subs(c, false), "none of the previous socket's").toEqual([]);
      await endSession(c, acct);
    }, 60000);

    it('revive: a reviving connection without the metadata capability leaves no subscriptions', async () => {
      // A pin: the registration check already empties the list of a client
      // that is not metadata-aware.  Seen by negotiating the capability
      // after registration and asking SUBS.
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct, { subs: ['mbr.c.old1'] });
      await dropToHold(first, nick);
      const c = await createClientOnServer(PRIMARY_SERVER);
      mine.push(c);
      await c.capLs(302);
      expect((await c.capReq(['batch', 'labeled-response', 'sasl'])).nak).toEqual([]);
      expect((await authenticateSaslPlain(c, acct, PASSWORD)).success).toBe(true);
      c.register(uniqueNick('mbrn'));
      await revive(c, nick);
      const r = await c.capReq(['draft/metadata-2']);
      expect(r.nak, 'the capability after registration').toEqual([]);
      expect(await subs(c, false), "none of the previous socket's").toEqual([]);
      await endSession(c, acct);
    }, 60000);

    it('revive with NICK deferred: the -sub batch names *, and the subscriptions are on the revived client', async () => {
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct, { subs: ['mbr.d.old1'] });
      await dropToHold(first, nick);
      const { c } = await preregClient({ acct });
      // The held session's nick: NICK is deferred until registration.
      c.register(nick);
      await fencePre(c);
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbr.d.new1 mbr.d.new2']);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      expect(a.children[0].params, 'the -sub batch').toEqual(['*']);
      expect(a.sub!.map(m => [m.command, m.params[0], m.params[m.params.length - 1]]), 'each 770')
        .toEqual([['770', '*', 'mbr.d.new1'], ['770', '*', 'mbr.d.new2']]);
      await revive(c, nick);
      expect((await subs(c, false)).sort(), 'on the revived client').toEqual(['mbr.d.new1', 'mbr.d.new2']);
      await endSession(c, acct);
    }, 60000);

    it('revive: BATCH - and CAP END in one write: the answer is whole and comes before 001', async () => {
      // The answer is written to the reviving connection while it is
      // still the temporary client; the revive then gives its socket and
      // its unflushed send queue to the held client.  Nothing of the
      // answer may be lost or reordered behind the welcome.
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct, { subs: ['mbr.w.old1'] });
      await dropToHold(first, nick);
      const { c, nick: own } = await preregClient({ acct, nick: 'mbrn' });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      sendBatch(c, ref, '*', ['SUB mbr.w.k1 mbr.w.k2', 'SUB mbr.w.k3'], { open: true });
      c.send(`BATCH -${ref}\r\nCAP END`);
      const welcome = await c.waitForNumeric('001', 20000);
      expect(welcome.params[0].toLowerCase(), 'revived: the session nick').toBe(nick.toLowerCase());
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      expect(a.children[0].params, "named by the reviving connection's own NICK (accepted: not the session's)").toEqual([own]);
      expect(a.sub!.map(m => `${m.command} ${m.params[m.params.length - 1]}`))
        .toEqual(['770 mbr.w.k1', '770 mbr.w.k2', '770 mbr.w.k3']);
      expect(a.children[0].close, 'the -sub batch ended').toBeDefined();
      expect(at(c, a.children[0].close!), 'its BATCH - before 001').toBeLessThan(at(c, welcome));
      expect(failsSince(c, mark), 'nothing failed').toEqual([]);
      await c.waitForNumeric(['376', '422'], 15000);
      await sleep(400);
      expect((await subs(c, false)).sort(), 'on the revived client, none of the previous socket\'s')
        .toEqual(['mbr.w.k1', 'mbr.w.k2', 'mbr.w.k3']);
      await endSession(c, acct);
    }, 60000);

    it('revive: a batch processed on the previous socket seconds before does not refuse the first batch after the revive', async () => {
      // A pin since registration clears the cooldown.  48 keys of 40
      // characters, 8 to a SUB line: about 2000 counted bytes, a cooldown of
      // (2 + 13) x 50 / 100 = 7 s on the previous socket.
      const COOLDOWN = 7;
      const keys = Array.from({ length: 48 }, (_, i) => `mbr.e.${String(i).padStart(2, '0')}`.padEnd(40, 'x'));
      const lines = Array.from({ length: 6 }, (_, i) => `SUB ${keys.slice(i * 8, i * 8 + 8).join(' ')}`);
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct);
      const fm = first.allParsedLines.length;
      sendBatch(first, newRef(), '*', lines);
      const fa = await awaitMetadataBatchAnswer(first, fm, [METADATA_BATCH_SUB], 10000);
      expect(fa.sub!.length, 'the previous socket subscribed').toBe(48);
      const appliedAt = Date.now();
      await dropToHold(first, nick);
      const { c } = await preregClient({ acct, nick: 'mbrn' });
      await revive(c, nick);
      const mark = c.allParsedLines.length;
      sendBatch(c, newRef(), '*', ['SUB mbr.e.after']);
      const elapsed = (Date.now() - appliedAt) / 1000;
      console.log(`[metadata-batch-before-connect] first batch after the revive sent ${elapsed.toFixed(1)} s after the previous socket's`);
      expect(elapsed, `inside the previous socket's ${COOLDOWN} s cooldown`).toBeLessThan(COOLDOWN);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SUB], 10000);
      await fence(c);
      expect(failsSince(c, mark), 'no FAIL BATCH (METADATA_BATCH_COOLDOWN)').toEqual([]);
      expect(a.sub!.map(m => `${m.command} ${m.params[m.params.length - 1]}`)).toEqual(['770 mbr.e.after']);
      await endSession(c, acct);
    }, 60000);

    it('revive: a METADATA line tagged with a batch refused before registration, arriving after the revive, is ignored', async () => {
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct);
      await dropToHold(first, nick);
      const { c, nick: own } = await preregClient({ acct, nick: 'mbrn' });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      // Refused at its opening: a target other than *.
      sendBatch(c, ref, own!, ['SUB mbr.f.in']);
      await fencePre(c);
      expectRefusedOnce(c, mark, 'target the nick');
      await revive(c, nick);
      // In a write of its own, after the revive.
      const late = c.allParsedLines.length;
      c.send(`@batch=${ref} METADATA * SUB mbr.f.late`);
      await fence(c);
      expect(c.allParsedLines.slice(late).filter(m => ['770', '771', 'FAIL', 'BATCH'].includes(m.command)).map(m => m.raw),
        'the tagged line is ignored: no 770, no FAIL').toEqual([]);
      expect(await subs(c, false), 'nothing subscribed').toEqual([]);
      await endSession(c, acct);
    }, 60000);

    it('revive: lines tagged with a batch still open at CAP END (failed there), sent after the revive, are ignored and not fake-lagged one by one', async () => {
      // The reviving connection is on the fake-lagged class.  24 lines,
      // charged one by one, would cost at least 24 x 2 s - 10 s (how far a
      // connection may run ahead) - 20 s (POSTREG_GRACE, granted at a revive
      // as at a registration) = 18 s; inside the failed batch's window
      // (max-lines 100 more) they cost none ('lines behind a failed batch',
      // metadata-batch.test.ts, the model).
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct);
      await dropToHold(first, nick);
      const { c } = await preregClient({ acct, nick: 'mbrn', port: LAG_PORT });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      sendBatch(c, ref, '*', ['SUB mbr.h.in'], { open: true });
      await fencePre(c);
      expect(failsSince(c, mark), 'open: not failed yet').toEqual([]);
      const welcome = await revive(c, nick);
      expectRefusedOnce(c, mark, 'open at CAP END');
      expect(at(c, c.allParsedLines.slice(mark).find(isFailBatch)!), 'failed before 001').toBeLessThan(at(c, welcome));
      const late = c.allParsedLines.length;
      const token = `mbrh${uniqueId().slice(0, 6)}`;
      const lines = Array.from({ length: 24 }, (_, i) => `@batch=${ref} METADATA * SUB mbr.h.l${String(i).padStart(2, '0')}`);
      const sentAt = Date.now();
      c.send([...lines, `PING :${token}`].join('\r\n'));
      let pongMs: number | null = null;
      try {
        await c.waitForLine(new RegExp(`PONG .*${token}`), 3000);
        pongMs = Date.now() - sentAt;
      } catch { /* held back */ }
      console.log(`[metadata-batch-before-connect] 24 lines behind the failed batch after the revive: PONG after ${pongMs === null ? '> 3000' : pongMs} ms`);
      // Held back: wait for the PONG (so the session can still be ended
      // in order), then fail.
      if (pongMs === null) await c.waitForLine(new RegExp(`PONG .*${token}`), 90000).catch(() => undefined);
      expect(pongMs, 'PONG within 3 s: the lines were not charged one by one (at least 18 s if they were)').not.toBeNull();
      expect(c.allParsedLines.slice(late).filter(m => ['770', '771', 'FAIL', 'BATCH'].includes(m.command)).map(m => m.raw),
        'the tagged lines are ignored').toEqual([]);
      expect(await subs(c, false), 'nothing subscribed').toEqual([]);
      await endSession(c, acct);
    }, 150000);

    it('a held session\'s client keeps no subscriptions: after two holds, a revive by a connection that subscribed to nothing lists none of the keys either previous socket had', async () => {
      // The free at the hold is not visible on the wire (a held client is
      // sent nothing); what is: no key of a previous socket -- subscribed
      // after registration, or before it and taken over by a revive --
      // reaches a later one.
      const acct = await freshAccount();
      const { c: first, nick } = await primaryWithHold(acct, { subs: ['mbr.g.first'] });
      await dropToHold(first, nick);
      const { c: second } = await preregClient({ acct, nick: 'mbrn' });
      const m2 = second.allParsedLines.length;
      sendBatch(second, newRef(), '*', ['SUB mbr.g.second']);
      await awaitMetadataBatchAnswer(second, m2, [METADATA_BATCH_SUB], 10000);
      await revive(second, nick);
      second.send('METADATA * SUB mbr.g.later');
      expect((await subs(second, false)).sort(), 'the second socket').toEqual(['mbr.g.later', 'mbr.g.second']);
      await dropToHold(second, nick);
      const { c: third } = await preregClient({ acct, nick: 'mbrn' });
      await revive(third, nick);
      expect(await subs(third, false), 'none of either previous socket').toEqual([]);
      await endSession(third, acct);
    }, 90000);

    it('revive: the batch opening count is the reviving connection\'s (a multiline opening is accepted after the previous socket exhausted the limit)', async () => {
      await setting('BATCH_RATE_LIMIT', '2');
      try {
        const acct = await freshAccount();
        const { c: first, nick } = await primaryWithHold(acct, { caps: ['draft/multiline'] });
        // Two openings (the second replaces the first, neither is closed: no
        // multiline cooldown starts); the third is over the limit.
        const fm = first.allParsedLines.length;
        first.send(`BATCH +mra${uniqueId().slice(0, 5)} draft/multiline ${nick}`);
        first.send(`BATCH +mrb${uniqueId().slice(0, 5)} draft/multiline ${nick}`);
        const over = `mrc${uniqueId().slice(0, 5)}`;
        first.send(`BATCH +${over} draft/multiline ${nick}`);
        await fence(first);
        expect(failsSince(first, fm), 'the previous socket exhausted the limit').toEqual([['BATCH', 'RATE_LIMIT_EXCEEDED']]);
        await dropToHold(first, nick);
        const { c } = await preregClient({ acct, nick: 'mbrn', caps: ['draft/multiline'] });
        await revive(c, nick);
        const mark = c.allParsedLines.length;
        const ref = `mrd${uniqueId().slice(0, 5)}`;
        const text = `mbr multiline ${uniqueId().slice(0, 6)}`;
        c.send(`BATCH +${ref} draft/multiline ${nick}`);
        c.send(`@batch=${ref} PRIVMSG ${nick} :${text}`);
        c.send(`BATCH -${ref}`);
        await c.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[m.params.length - 1] === text && at(c, m) >= mark, 10000);
        await fence(c);
        expect(failsSince(c, mark), 'no FAIL BATCH (RATE_LIMIT_EXCEEDED)').toEqual([]);
        await endSession(c, acct);
      } finally {
        await reset('BATCH_RATE_LIMIT');
      }
    }, 60000);

    it('revive: the batch opening count is the reviving connection\'s, not zeroed (its metadata openings before registration use up the limit; its first multiline opening after the revive is refused RATE_LIMIT_EXCEEDED)', async () => {
      // The complement of the case above: a count zeroed at the hold or the
      // revive passes that one, and fails this one.
      await setting('BATCH_RATE_LIMIT', '2');
      try {
        const acct = await freshAccount();
        const { c: first, nick } = await primaryWithHold(acct, { caps: ['draft/multiline'] });
        await dropToHold(first, nick);
        const { c } = await preregClient({ acct, nick: 'mbrn', caps: ['draft/multiline'] });
        // Two counted openings before registration: the first applied (48
        // keys of 40 characters: a 7 s cooldown), the second refused for that
        // cooldown (counted: it got past the BATCH_RATE_LIMIT block); a third
        // is over the limit.
        const keys = Array.from({ length: 48 }, (_, i) => `mbr.k.${String(i).padStart(2, '0')}`.padEnd(40, 'x'));
        const pm = c.allParsedLines.length;
        sendBatch(c, newRef(), '*', Array.from({ length: 6 }, (_, i) => `SUB ${keys.slice(i * 8, i * 8 + 8).join(' ')}`));
        sendBatch(c, newRef(), '*', ['SUB mbr.k.two']);
        const third = newRef();
        sendBatch(c, third, '*', ['SUB mbr.k.three']);
        await awaitMetadataBatchAnswer(c, pm, [METADATA_BATCH_SUB], 10000);
        await fencePre(c);
        expect(failsSince(c, pm), 'before registration: the cooldown refusal, then over the limit')
          .toEqual([['BATCH', 'METADATA_BATCH_COOLDOWN'], ['BATCH', 'RATE_LIMIT_EXCEEDED']]);
        await revive(c, nick);
        const mark = c.allParsedLines.length;
        const ref = `mre${uniqueId().slice(0, 5)}`;
        c.send(`BATCH +${ref} draft/multiline ${nick}`);
        await fence(c);
        const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
        expect(fails.map(m => m.params.slice(0, 3)), "the revived client's first multiline opening")
          .toEqual([['BATCH', 'RATE_LIMIT_EXCEEDED', ref]]);
        await endSession(c, acct);
      } finally {
        await reset('BATCH_RATE_LIMIT');
      }
    }, 60000);
  });

  describe('the answer before registration and the send queue', () => {
    // Before CAP END the connection has no class (attached in
    // check_auth_finished()), so get_sendq() (class.c) gives it
    // DEFAULTMAXSENDQLENGTH (40000 by default; the bed does not set it),
    // not the class sendq (160000 on the bed).  send_buffer() (send.c)
    // checks that limit against what is QUEUED before it adds each line;
    // the queue is written to the socket during the same pass (send_queued()
    // each time another 1 KB has been queued, deliver_it() until a write
    // would block, then nothing more until the event loop), so what counts
    // is how much of the answer leaves while it is written.  On the bed --
    // a client on the host that reads at once, through docker-proxy, a hub
    // under valgrind -- an answer far over 40000 bytes left in time: this
    // case pins that, not every client (a slow network path is not
    // measured).  The sizes measured are in the report and in
    // docs/features/metadata.md ("Send queue").

    it('after 903, before CAP END: 520 keys of 40 characters (44 SUB lines; an answer of about 50 000 bytes, over DEFAULTMAXSENDQLENGTH) -- the -sub batch arrives whole, then 001; SUBS after registration lists 520', async () => {
      const N = 520;
      const LEN = 40;
      // 12 keys of 40 characters to a line: "METADATA * SUB" and 12 x 41
      // bytes is 506, inside a line's 510.
      const keys = Array.from({ length: N }, (_, i) => `mbc.q${String(i).padStart(4, '0')}.`.padEnd(LEN, 'x'));
      const per = Math.min(13, Math.floor((510 - 'METADATA * SUB'.length) / (LEN + 1)));
      const subLines: string[] = [];
      for (let i = 0; i < N; i += per) subLines.push(`SUB ${keys.slice(i, i + per).join(' ')}`);
      expect(subLines.length).toBe(44);
      await setting('METADATA_MAX_SUBS', String(N + 50));
      try {
        const { c, nick } = await preregClient({ acct: await freshAccount(), nick: 'mbcq' });
        const mark = c.allParsedLines.length;
        sendBatch(c, newRef(), '*', subLines);
        c.capEnd();
        const closed = (): boolean => (c as unknown as { socketClosed: boolean }).socketClosed === true;
        // The welcome, or the connection gone (a sendq kill writes no ERROR
        // to the dead socket): polled, at most 30 s.
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline && !closed()
               && !c.allParsedLines.slice(mark).some(m => m.command === '001' || m.command === 'ERROR')) await sleep(100);
        const raw = c.allLines;
        const parsed = c.allParsedLines;
        const open = parsed.findIndex((m, i) => i >= mark && m.command === 'BATCH' && m.params[1] === METADATA_BATCH_SUB);
        const id = open >= 0 ? parsed[open].params[0].slice(1) : '';
        const close = open >= 0 ? parsed.findIndex((m, i) => i > open && m.command === 'BATCH' && m.params[0] === `-${id}`) : -1;
        let bytes = 0;
        for (let i = open; open >= 0 && i <= (close >= 0 ? close : parsed.length - 1); i++) bytes += Buffer.byteLength(raw[i]) + 2;
        const replies = open >= 0 ? parsed.filter(m => m.tags.batch === id && m.command === '770') : [];
        const err = parsed.slice(mark).find(m => m.command === 'ERROR');
        const welcome = parsed.slice(mark).find(m => m.command === '001');
        console.log(`[metadata-batch-before-connect] before registration, ${N} keys of ${LEN} characters in ${subLines.length} SUB lines:`
          + ` -sub batch ${close >= 0 ? 'whole' : 'NOT whole'}, ${replies.length} x 770, ${bytes} bytes (BATCH + to BATCH -, tags and CRLF);`
          + ` 001 ${welcome ? 'yes' : 'no'}; ERROR ${err ? err.params[err.params.length - 1] : 'none'}; socket ${closed() ? 'closed' : 'open'}`);
        expect(err?.raw, 'no closing ERROR (Max sendQ exceeded)').toBeUndefined();
        expect(closed(), 'the connection is not dropped').toBe(false);
        expect(close, 'the -sub batch ended').toBeGreaterThan(open);
        expect(replies.map(m => m.params[m.params.length - 1]), 'a 770 per key, in order').toEqual(keys);
        expect(replies.every(m => m.params[0] === nick), "every 770 names the nick").toBe(true);
        expect(bytes, 'the answer is over DEFAULTMAXSENDQLENGTH (40000): the case means what it says').toBeGreaterThan(40000);
        expect(welcome, '001').toBeDefined();
        expect(close, 'the -sub batch before 001').toBeLessThan(at(c, welcome!));
        await c.waitForNumeric(['376', '422'], 15000);
        await sleep(400);
        await bouncerDisableHold(c);
        expect((await subs(c, false)).length, 'SUBS after registration').toBe(N);
      } finally {
        await reset('METADATA_MAX_SUBS');
      }
    }, 90000);
  });
});
