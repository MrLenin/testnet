/**
 * evilnet.github.io/metadata-batch before registration: the `before-connect`
 * token (design: .claude/para/projects/2026-11-27-metadata-batch-before-
 * registration-design.md, "The window", "What the server answers").
 *
 * A client that logged in by SASL (it has received 903) and has not sent
 * CAP END may send one metadata batch of SUB and UNSUB lines on `*`.  It is
 * held and applied at its BATCH - as after registration, below
 * METADATA_RATE_LIMIT, and answered the same way: one top-level
 * evilnet.github.io/metadata-batch-sub batch named by the nick, or `*` when
 * no NICK was sent yet; a labeled batch gets the ordinary labeled response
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
 * left open on a connection that never registers is failed TIMEOUT no later
 * than the registration timeout.
 *
 * Each case logs in a fresh Keycloak account (deleted in afterAll).
 * "Nothing subscribed" is read with METADATA * SUBS: before registration
 * (fenced by CAP LIST, which an unregistered connection is answered) or
 * after it (fenced by PING).  METADATA_MAX_SUBS is raised for the 520-key
 * cases and put back; METADATA_BATCH_BEFORE_CONNECT is put back after its
 * case; both again in afterAll.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick, IRC_OPER,
  getKeycloakAdminToken, authenticateSaslPlain,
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
    await operSync();
  }, 60000);

  afterEach(() => { closeAll(mine); });

  afterAll(async () => {
    closeAll(mine);
    try {
      oper.send('RESET METADATA_MAX_SUBS');
      oper.send('RESET METADATA_BATCH_BEFORE_CONNECT');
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
   * END).  Returns before CAP END (connectPreAway(), pre-away-session.test.ts,
   * the model). */
  async function preregClient(opts: { acct?: string; nick?: string; caps?: string[] } = {}): Promise<{ c: RawSocketClient; nick?: string }> {
    const c = await createClientOnServer(PRIMARY_SERVER);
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

  it('left open and never registered: FAIL BATCH TIMEOUT no later than the registration timeout', async () => {
    // CONNECTTIMEOUT (the bed: 60 s) bounds when the unregistered socket's
    // batch timeout (CLIENT_BATCH_TIMEOUT, 30 s) is noticed.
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
    // The registration timeout (CONNECTTIMEOUT, 60 s) from the connect, and
    // 3 s for the timer and the client's own clock.
    expect(after, 'no later than the registration timeout (60 s from connect)').toBeLessThanOrEqual(63);
    // The reply comes first, then the connection is closed (ERROR).
    const err = await c.waitForParsedLine(m => m.command === 'ERROR', 30000);
    expect(at(c, f), 'FAIL BATCH TIMEOUT before the closing ERROR').toBeLessThan(at(c, err));
    // A second connection with a batch open goes away abruptly.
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
    // is, if it is IsUser(): the unregistered one is not.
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

  describe('a reference that is not valid, inside the window (after 903, before CAP END)', () => {
    it('an invalid reference is answered FAIL BATCH INVALID_REFTAG, nothing is subscribed, its BATCH - is swallowed', async () => {
      const { c } = await preregClient({ acct: await freshAccount() });
      // is_valid_batch_reftag(): [A-Za-z0-9_:-]{1,64}, not starting with ':'.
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
});
