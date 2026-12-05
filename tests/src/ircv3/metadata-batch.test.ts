/**
 * evilnet.github.io/metadata-batch (docs/specs/metadata-batch.md).
 *
 * The capability and its settings ("Capabilities"):
 *
 *  - CAP LS 302 lists it with `max-lines=<n>,max-bytes=<n>`, the values of
 *    METADATA_BATCH_MAX_LINES and METADATA_BATCH_MAX_BYTES.
 *  - Changing either setting sends cap-notify clients CAP NEW with the new value.
 *  - METADATA_BATCH_MAX_LINES 0 withdraws the capability (CAP DEL, and CAP LS
 *    no longer lists it); setting it back above 0 sends CAP NEW again.
 *  - It is offered only while a metadata capability is: CAP_draft_metadata_2
 *    going off sends one CAP DEL of it (and CAP LS no longer lists it), coming
 *    back one CAP NEW with its value; nothing while it stays withdrawn for
 *    another reason.  Those two cases turn draft/metadata-2 off on the shared
 *    bed for the shortest time they can (a few seconds: the oper's fake lag
 *    between two SETs) and turn it back on in a finally.
 *
 * Runtime settings changes are put back in afterAll.
 *
 * The batch ("Sent by clients", "Sent by servers", "Labeled response"): a
 * batch is opened on the client itself ("*" or its own nick; a channel or
 * anyone else is refused at the opening) and holds one kind of command,
 * fixed by its first member: SETs, or subscriptions (SUB and UNSUB). A
 * member of the other kind, or one naming anything but the client, fails
 * the batch at that member. The METADATA lines tagged with an open batch's
 * reference are held until its BATCH -, then applied in the order sent,
 * each answered as it would be alone at that point (today's
 * draft/metadata-2 replies: 761, 766, 770, 771, FAIL METADATA). The server
 * sends no batch of the client's type: the answer is one batch of the kind
 * -- evilnet.github.io/metadata-batch-set with exactly one reply per SET,
 * or evilnet.github.io/metadata-batch-sub with the replies of the SUBs and
 * UNSUBs -- with the client's nick now as its one parameter, and every
 * reply carries its tag. Unlabeled it is top-level and an empty batch is
 * answered by nothing; labeled, it is the labeled response to the client's
 * BATCH + (the label on its BATCH +, a labeled-response batch around it
 * when another line goes with it, an ACK for an empty batch). No batch of the client's type, and no
 * `metadata` batch, is sent. Every answer is read through one helper
 * (helpers/metadata-batch-answer.ts). Each case logs in a fresh Keycloak
 * account, so its keys start empty; the accounts are deleted in afterAll.
 *
 * Opening a batch needs batch too: a client with the capability and
 * draft/metadata-2 but not batch is refused FAIL BATCH UNKNOWN_TYPE <reference>
 * <type> (the reference as the client-batch framework defines it); METADATA
 * is not available to it (421), so nothing of its batch is set.
 *
 * Failures and cost ("Errors", "Server implementation considerations",
 * "Security considerations"): a batch fails as a whole -- FAIL BATCH
 * METADATA_BATCH_MAX_LINES / _MAX_BYTES / _INVALID_TARGET / _INVALID (a
 * member of the other kind, an opening on a channel, among others), or the
 * client-batch framework's TIMEOUT and RATE_LIMIT_EXCEEDED -- with nothing
 * applied, no -set or -sub batch, and every later line tagged with its
 * reference dropped. A member carrying a tag other than batch fails it. The
 * batch meter judges a batch once, at its BATCH -: each member costs what
 * the same line costs alone (2 s + bytes/120 on the fake-lagged class), and
 * a batch is admitted while the account's (or the connection's) debt plus
 * its price stays within METADATA_BATCH_METER_WINDOW (600; 0 = off), else
 * refused whole with FAIL BATCH METADATA_BATCH_COOLDOWN <seconds>. Its own
 * lines escape per-line fake lag; the lines of a batch that is not
 * collecting are dead lines: dropped, never run, charged by size to the
 * connection's meter, not fake-lagged. A label on the batch's BATCH - and on
 * a dead line each get an ACK; the batch's answer carries the BATCH + label.
 * The fake-lag and meter cases run on port 6675 (class RequireSASL, the
 * default fake lag: 2 s + bytes/120 per line, a 10 s window, POSTREG_GRACE
 * credit); the rest on the default port, whose class has no fake lag. The
 * settings these cases change (BATCH_RATE_LIMIT, CLIENT_BATCH_TIMEOUT, the
 * batch limits, METADATA_BATCH_METER_WINDOW, METADATA_MAX_SUBS) are put back
 * in afterAll. The rate-limit case waits out a minute and the timeout case
 * waits for the server's periodic check: the file takes several minutes.
 *
 * Also pinned: an opening with no target fails as a batch
 * (METADATA_BATCH_INVALID); a BATCH + tagged with the open batch's reference
 * fails it; a setter subscribed to its own keys gets one untagged METADATA
 * notification per changed key besides the answer; a batch applied on the
 * hub is read from the leaf; a mode-synced key's MODE is never in the -set
 * batch (untagged when unlabeled, in the labeled-response batch when
 * labeled), and comes before the SET's 761; a batch pipelined before registration (capabilities
 * acknowledged, before CAP END) is refused whole with one FAIL BATCH
 * METADATA_BATCH_INVALID and none of its keys set, while an untagged SET
 * before registration still is; a batch on the client's own nick follows
 * the connection across a nick change (an oper's line naming its old nick
 * does not reach the client that took that nick; the answer names the
 * nick now).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER, uniqueId,
  uniqueNick, uniqueChannel, IRC_OPER, getKeycloakAdminToken, authenticateSaslPlain,
  createOperClient, OPSERV_NICK,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import {
  MetadataBatchAnswer, awaitMetadataBatchAnswer, answerKinds, foreignAnswerBatches,
  METADATA_BATCH_SET, METADATA_BATCH_SUB,
} from '../helpers/metadata-batch-answer.js';

const CAP = 'evilnet.github.io/metadata-batch';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** What a member costs the batch meter on the fake-lagged class (6675):
 * what the same line costs alone, 2 s + its bytes as sent (tags included,
 * line ending not) / 120, whole seconds.  The one place the file states
 * the price. */
function memberPrice(line: string): number {
  return 2 + Math.floor(Buffer.byteLength(line) / 120);
}

/** An oper is fake-lagged per command: the PONG says what it sent before is done. */
async function operSyncOf(oper: RawSocketClient): Promise<void> {
  const token = `sync${uniqueId().slice(0, 6)}`;
  oper.send(`PING :${token}`);
  await oper.waitForLine(new RegExp(`PONG .*${token}`), 30000);
  await sleep(500);
}

/** Every setting this file changes back to its default, and a moment for
 * the notices. */
async function resetSettings(oper: RawSocketClient): Promise<void> {
  oper.send('RESET METADATA_BATCH_MAX_LINES');
  oper.send('RESET METADATA_BATCH_MAX_BYTES');
  oper.send('RESET METADATA_BATCH_BEFORE_CONNECT');
  oper.send('RESET CAP_evilnet_metadata_batch');
  oper.send('RESET BATCH_RATE_LIMIT');
  oper.send('RESET CLIENT_BATCH_TIMEOUT');
  oper.send('RESET METADATA_BATCH_METER_WINDOW');
  oper.send('RESET METADATA_MAX_SUBS');
  oper.send('RESET MULTILINE_METER_WINDOW');
  await operSyncOf(oper);
}

const clients: RawSocketClient[] = [];

/** A registered client that negotiated CAP 302 (so it has cap-notify). */
async function registered(prefix: string, wantCaps: string[] = []): Promise<{ c: RawSocketClient; ls: Map<string, string | null> }> {
  const c = await createClientOnServer(PRIMARY_SERVER);
  clients.push(c);
  const ls = await c.capLs();
  if (wantCaps.length) await c.capReq(wantCaps);
  c.capEnd();
  c.register(`${prefix}${uniqueId().slice(0, 6)}`);
  await c.waitForNumeric('001', 15000);
  return { c, ls };
}

/** The setting's value, as GET reports it (284).  An earlier SET or RESET
 * is answered with a 284 too: everything the oper received so far is
 * passed over (callers sync first, so no such answer is still on its way). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForParsedLine(
    m => m.command === '284' && m.raw.includes(`value of ${name}: `), 15000);
  return r.raw.slice(r.raw.indexOf(`value of ${name}: `) + `value of ${name}: `.length).trim();
}

describe('evilnet.github.io/metadata-batch capability', () => {
  let oper: RawSocketClient;
  let watcher: RawSocketClient;
  /** CAP_draft_metadata_2 as the bed has it (its configuration sets it on;
   * its default is off, so it is put back with SET, never RESET). */
  let md2Before = '';

  beforeAll(async () => {
    oper = (await registered('mbop')).c;
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    md2Before = await getFeature(oper, 'CAP_draft_metadata_2');
    // A defaulted start, whatever an earlier run left -- before the watcher
    // registers, so a setting put back now sends it no CAP NEW.
    await resetAll();
    watcher = (await registered('mbw', ['cap-notify'])).c;
  }, 90000);

  afterAll(async () => {
    try {
      if (md2Before) oper.send(`SET CAP_draft_metadata_2 ${md2Before}`);
      await resetAll();   // syncs the oper: every SET and RESET answered
      if (md2Before) {
        expect(await getFeature(oper, 'CAP_draft_metadata_2'), 'restore: CAP_draft_metadata_2').toBe(md2Before);
      }
    } catch (e) { console.warn(`[cleanup] settings: ${e}`); }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* gone */ }
    }
  });

  it('is advertised with its limits', async () => {
    const { ls } = await registered('mbls');
    expect(ls.get(CAP)).toBe('max-lines=100,max-bytes=32768,before-connect');
  }, 30000);

  it('follows its settings', async () => {
    // A new value: CAP NEW with it.
    oper.send('SET METADATA_BATCH_MAX_LINES 50');
    const changed = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(changed.params[2]).toBe(`${CAP}=max-lines=50,max-bytes=32768,before-connect`);

    oper.send('SET METADATA_BATCH_MAX_BYTES 4096');
    const bytes = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].includes('max-bytes=4096'), 10000);
    expect(bytes.params[2]).toBe(`${CAP}=max-lines=50,max-bytes=4096,before-connect`);

    // A client connecting now is told the new value.
    expect((await registered('mbls2')).ls.get(CAP)).toBe('max-lines=50,max-bytes=4096,before-connect');

    // 0 lines withdraws it: CAP DEL, and CAP LS no longer lists it.
    oper.send('SET METADATA_BATCH_MAX_LINES 0');
    const del = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'DEL' && m.params[2].includes(CAP), 10000);
    expect(del.params[2]).toBe(CAP);
    expect((await registered('mbls3')).ls.has(CAP)).toBe(false);

    // Back above 0: CAP NEW with the value.
    oper.send('SET METADATA_BATCH_MAX_LINES 100');
    const back = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=4096,before-connect`);

    oper.send('RESET METADATA_BATCH_MAX_BYTES');
    const reset = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].includes('max-bytes=32768'), 10000);
    expect(reset.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768,before-connect`);
    expect((await registered('mbls4')).ls.get(CAP)).toBe('max-lines=100,max-bytes=32768,before-connect');
  }, 90000);

  it('the value carries before-connect while METADATA_BATCH_BEFORE_CONNECT is on', async () => {
    const { ls } = await registered('mbbc');
    expect(ls.get(CAP)).toMatch(/,before-connect$/);
  }, 30000);

  it('switching it off re-announces the value without the token (CAP NEW), on again with it', async () => {
    oper.send('SET METADATA_BATCH_BEFORE_CONNECT FALSE');
    const off = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(off.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768`);
    expect((await registered('mbbc2')).ls.get(CAP)).toBe('max-lines=100,max-bytes=32768');

    oper.send('SET METADATA_BATCH_BEFORE_CONNECT TRUE');
    const on = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(on.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768,before-connect`);
    expect((await registered('mbbc3')).ls.get(CAP)).toBe('max-lines=100,max-bytes=32768,before-connect');
  }, 60000);

  /** Every setting back to its default, and a moment for the notices. */
  async function resetAll(): Promise<void> {
    await resetSettings(oper);
  }

  async function operSync(): Promise<void> {
    await operSyncOf(oper);
  }

  const isNew = (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(CAP);
  const isDel = (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && m.params[1] === 'DEL' && m.params[2].includes(CAP);
  const isAny = (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && (m.params[1] === 'NEW' || m.params[1] === 'DEL') &&
    (m.params[2] ?? '').includes(CAP);

  /** No CAP NEW/DEL of the capability reaches @a c within @a ms. */
  async function expectSilent(c: RawSocketClient, ms: number): Promise<void> {
    let got: string | null = null;
    try {
      got = (await c.waitForParsedLine(isAny, ms)).raw;
    } catch { /* nothing came: what is wanted */ }
    expect(got, 'a CAP line for the capability while withdrawn').toBeNull();
  }

  it('a change while withdrawn is silent', async () => {
    await resetAll();
    const w = (await registered('mbq', ['cap-notify'])).c;
    oper.send('SET METADATA_BATCH_MAX_LINES 0');
    expect((await w.waitForParsedLine(isDel, 10000)).params[2]).toBe(CAP);
    await sleep(500);

    oper.send('SET METADATA_BATCH_MAX_BYTES 20000');
    oper.send('SET METADATA_BATCH_MAX_LINES 0');
    await operSync();
    await expectSilent(w, 2000);

    oper.send('SET METADATA_BATCH_MAX_LINES 40');
    const back = await w.waitForParsedLine(isNew, 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=40,max-bytes=20000,before-connect`);
    await expectSilent(w, 1500);   // exactly one NEW
    await resetAll();
  }, 60000);

  it("the capability's own switch announces once, and is silent while off", async () => {
    await resetAll();
    const w = (await registered('mbs', ['cap-notify'])).c;
    oper.send('SET CAP_evilnet_metadata_batch FALSE');
    expect((await w.waitForParsedLine(isDel, 10000)).params[2]).toBe(CAP);
    await sleep(500);

    oper.send('SET METADATA_BATCH_MAX_BYTES 20000');
    oper.send('SET METADATA_BATCH_MAX_LINES 30');
    await operSync();
    await expectSilent(w, 2000);

    oper.send('SET CAP_evilnet_metadata_batch TRUE');
    const back = await w.waitForParsedLine(isNew, 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=30,max-bytes=20000,before-connect`);
    await expectSilent(w, 1500);
    await resetAll();
  }, 60000);

  /** The metadata capability's own CAP NEW (@a on) or DEL. */
  const isMd2 = (on: boolean) => (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && m.params[1] === (on ? 'NEW' : 'DEL')
    && /^draft\/metadata-2(=|$)/.test(m.params[2] ?? '');

  it('is offered only while the metadata capability is: one CAP DEL when it goes off, one CAP NEW with the value when it is back', async () => {
    expect(md2Before, 'the bed runs with draft/metadata-2 on').toBe('TRUE');
    await resetAll();
    const w = (await registered('mbmd', ['cap-notify'])).c;
    // A connection that has sent nothing yet: its CAP LS is asked while the
    // metadata capability is off.
    const probe = await createClientOnServer(PRIMARY_SERVER);
    clients.push(probe);
    const mark = w.allParsedLines.length;
    let lsOff: Map<string, string | null> | null = null;
    let delErr: unknown = null;
    let tOff = 0;
    try {
      oper.send('SET CAP_draft_metadata_2 FALSE');
      await w.waitForParsedLine(isMd2(false), 10000);
      tOff = Date.now();
      try {
        await w.waitForParsedLine(isDel, 3000);
      } catch (e) { delErr = e; }
      lsOff = await probe.capLs();
    } finally {
      oper.send(`SET CAP_draft_metadata_2 ${md2Before}`);
    }
    await w.waitForParsedLine(isMd2(true), 15000);
    console.log(`[metadata-batch] draft/metadata-2 was off for about ${Date.now() - tOff} ms (CAP DEL to CAP NEW at a client)`);
    let back: { raw: string; params: string[] } | null = null;
    try { back = await w.waitForParsedLine(isNew, 5000); } catch { /* none: asserted below */ }
    await expectSilent(w, 1500);   // nothing more of it
    const seen = w.allParsedLines.slice(mark);
    const off = seen.find(isMd2(false))!;
    const on = seen.find(isMd2(true))!;

    expect(delErr, 'CAP DEL of the batch capability when draft/metadata-2 goes off').toBeNull();
    expect(lsOff!.has('draft/metadata-2'), 'CAP LS while off: draft/metadata-2').toBe(false);
    expect(lsOff!.has(CAP), 'CAP LS while off: the batch capability').toBe(false);
    expect(back, 'CAP NEW of the batch capability when draft/metadata-2 is back').not.toBeNull();
    expect(back!.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768,before-connect`);
    expect(seen.filter(isDel).map(m => m.raw), 'one CAP DEL').toHaveLength(1);
    expect(seen.filter(isNew).map(m => m.raw), 'one CAP NEW').toHaveLength(1);
    // The batch capability's DEL after the metadata capability's, its NEW after.
    expect(seen.indexOf(seen.filter(isDel)[0])).toBeGreaterThan(seen.indexOf(off));
    expect(seen.findIndex(m => m.raw === back!.raw)).toBeGreaterThan(seen.indexOf(on));
    // Offered again: a client connecting now is told it.
    expect((await registered('mbls5')).ls.get(CAP)).toBe('max-lines=100,max-bytes=32768,before-connect');
  }, 60000);

  it('withdrawn by its own switch, it says nothing while the metadata capability goes off and comes back', async () => {
    expect(md2Before, 'the bed runs with draft/metadata-2 on').toBe('TRUE');
    await resetAll();
    const w = (await registered('mbmw', ['cap-notify'])).c;
    oper.send('SET CAP_evilnet_metadata_batch FALSE');
    expect((await w.waitForParsedLine(isDel, 10000)).params[2]).toBe(CAP);
    await operSync();
    const mark = w.allParsedLines.length;
    let tOff = 0;
    try {
      oper.send('SET CAP_draft_metadata_2 FALSE');
      await w.waitForParsedLine(isMd2(false), 10000);
      tOff = Date.now();
    } finally {
      oper.send(`SET CAP_draft_metadata_2 ${md2Before}`);
    }
    await w.waitForParsedLine(isMd2(true), 15000);
    console.log(`[metadata-batch] draft/metadata-2 was off for about ${Date.now() - tOff} ms (CAP DEL to CAP NEW at a client)`);
    await expectSilent(w, 1500);
    expect(w.allParsedLines.slice(mark).filter(isAny).map(m => m.raw), 'nothing of the batch capability').toEqual([]);

    oper.send('SET CAP_evilnet_metadata_batch TRUE');
    const back = await w.waitForParsedLine(isNew, 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768,before-connect`);
    await expectSilent(w, 1500);
    await resetAll();
  }, 60000);
});


/* ------------------------------------------------------------------ */
/* The batch: open, collect, apply at close, answer                    */
/* ------------------------------------------------------------------ */

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const PASSWORD = 'Mdbatch!2026x';
const BATCH_CAPS = ['batch', 'draft/metadata-2', 'labeled-response', CAP, 'sasl'];

type Msg = Awaited<ReturnType<RawSocketClient['waitForParsedLine']>>;

describe('evilnet.github.io/metadata-batch: a batch is applied when it closes', () => {
  /** The connections the running case opened: closed when it ends (afterEach),
   * so the file never holds more than one case's connections from this host --
   * the lag port's class allows 50 per host (data/ircd.conf, maxlinks). */
  const mine: RawSocketClient[] = [];
  /** Connections a beforeAll opens for a whole describe (the oper below):
   * closed in afterAll. */
  const shared: RawSocketClient[] = [];
  const created: string[] = [];   // Keycloak users afterAll deletes

  async function kcAdmin(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await getKeycloakAdminToken();
    return fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
  }

  /** A fresh Keycloak account, deleted in afterAll. */
  async function freshAccount(): Promise<string> {
    const acct = `testmb${uniqueId()}`.slice(0, 15);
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

  afterEach(() => { closeAll(mine); });

  /** Rename @a c (now @a from) to @a to as the server does, with no line
   * from the client: OpServ's SVSNICK (X3, an oper of its own), so a
   * client with a batch open sends nothing while it is open -- a NICK it
   * sent itself would be a line that is not part of the batch, which fails
   * it (the client-batch rule).  Lines @a c sent before are read first:
   * it is on 6667, whose class has no fake lag, so each is parsed in the
   * pass that reads it (milliseconds); 500 ms, and the SVSNICK then still
   * travels through X3 and the stock slot before it reaches the hub.
   * Returns its NICK line. */
  async function serverRenames(c: RawSocketClient, from: string, to: string): Promise<Msg> {
    await sleep(500);
    const x3 = await createOperClient();
    mine.push(x3 as unknown as RawSocketClient);
    x3.send(`PRIVMSG ${OPSERV_NICK} :SVSNICK ${from} ${to}`);
    return c.waitForParsedLine(m => m.command === 'NICK'
      && (m.params[0] ?? '').toLowerCase() === to.toLowerCase(), 20000);
  }

  afterAll(async () => {
    closeAll(mine);
    closeAll(shared);
    for (const a of created) {
      try {
        const res = await kcAdmin(`/users?username=${encodeURIComponent(a)}&exact=true`);
        if (!res.ok) continue;
        const users: Array<{ id: string }> = await res.json();
        for (const u of users) await kcAdmin(`/users/${u.id}`, { method: 'DELETE' });
      } catch (e) { console.warn(`[cleanup] ${a}: ${e}`); }
    }
  });

  /** A connection of @a acct on the hub, logged in by SASL PLAIN, with batch,
   * draft/metadata-2, labeled-response and the capability (and @a opts.caps).
   * @a opts.port another port of the hub (6675: a class with fake lag);
   * @a opts.capVersion the CAP LS version (301: no cap-notify). */
  async function accountClient(acct: string, prefix: string,
                               opts: { port?: number; capVersion?: number; caps?: string[] } = {}): Promise<{ c: RawSocketClient; nick: string }> {
    const c = opts.port
      ? await createRawSocketClient(PRIMARY_SERVER.host, opts.port)
      : await createClientOnServer(PRIMARY_SERVER);
    mine.push(c);
    await c.capLs(opts.capVersion ?? 302);
    const r = await c.capReq([...BATCH_CAPS, ...(opts.caps ?? [])]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    const nick = uniqueNick(prefix);
    c.register(nick);
    const welcome = await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    return { c, nick: welcome.params[0] || nick };
  }

  /** Everything @a c sent before this has been handled (PING/PONG). */
  async function sync(c: RawSocketClient): Promise<void> {
    const token = `mbs${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), 15000);
  }

  /** METADATA <target> GET <key> (@a target "*" by default): the 761 value,
   * or null on 766. */
  async function mdGet(c: RawSocketClient, key: string, target = '*'): Promise<string | null> {
    c.send(`METADATA ${target} GET ${key}`);
    const m = await c.waitForParsedLine(
      x => (x.command === '761' || x.command === '766') && x.params[2] === key, 10000);
    return m.command === '761' ? (m.params[m.params.length - 1] ?? '') : null;
  }

  /** @a c's nickname now: its 001's, followed through its own NICK changes. */
  function currentNick(c: RawSocketClient): string {
    let nick = c.allParsedLines.find(m => m.command === '001')?.params[0] ?? '';
    for (const m of c.allParsedLines)
      if (m.command === 'NICK' && m.source && m.source.nick.toLowerCase() === nick.toLowerCase())
        nick = m.params[0];
    return nick;
  }

  /** Checks every answer gets (runBatch() and the cases that read one
   * themselves): only the batches of @a kinds, each with @a name as its one
   * parameter; no batch of the client's type nor a `metadata` batch among
   * the lines; unlabeled, both top-level (no batch tag on their BATCH lines,
   * no frame); labeled with @a label, the label exactly once, on the
   * answer's first line -- a labeled-response batch's BATCH + when there is
   * a frame, else the lone batch's own -- and nowhere inside. */
  function expectAnswerShape(a: MetadataBatchAnswer, kinds: string[], name: string, label?: string): void {
    expect(a.children.map(ch => ch.type), 'the answer: one batch per kind, -set first').toEqual(kinds);
    for (const ch of a.children) expect(ch.params, `${ch.type} <target>`).toEqual([name]);
    expect(foreignAnswerBatches(a.all), "no batch of the client's type or of type metadata").toEqual([]);
    if (!label) {
      expect(a.frame, 'unlabeled: no enclosing batch').toBeUndefined();
      for (const ch of a.children) {
        expect(ch.open.tags.batch, `${ch.type} BATCH +: top-level`).toBeUndefined();
        expect(ch.close?.tags.batch, `${ch.type} BATCH -: top-level`).toBeUndefined();
        expect(ch.open.tags.label, `${ch.type}: no label`).toBeUndefined();
      }
    } else {
      if (a.frame) {
        expect(a.frame.type, 'the frame: the labeled response').toBe('labeled-response');
        for (const ch of a.children) {
          expect(ch.open.tags.batch, `${ch.type} BATCH +: nested in the labeled response`).toBe(a.frame.id);
          expect(ch.close?.tags.batch, `${ch.type} BATCH -: nested in the labeled response`).toBe(a.frame.id);
        }
      } else {
        expect(a.children.length, 'no frame: one batch alone').toBe(1);
        expect(a.direct, 'no frame: nothing beside it').toEqual([]);
      }
      expect(a.first.tags.label, "the answer's first line carries the label").toBe(label);
      expect(a.all.filter(m => m.tags.label !== undefined).map(m => m.raw), 'the label once').toEqual([a.first.raw]);
    }
  }

  /** Send one metadata batch of @a lines ("SET k :v", "SUB a b", ...) on
   * @a target and read its answer (awaitMetadataBatchAnswer(): it waits for
   * the batches of the kinds sent).  Checked here, for every case: the
   * answer's shape (expectAnswerShape(): the target's name is the client's
   * nick now for "*" or its own nick, else @a target; @a opts.name
   * overrides) and -- unless @a opts.direct (the case reads a.direct
   * itself) -- nothing directly inside an enclosing frame but the batches.
   * @a opts.beforeClose runs after the lines and before BATCH -.  A batch of
   * no lines has no answer to read: see the empty cases. */
  async function runBatch(c: RawSocketClient, target: string, lines: string[],
                          opts: { label?: string; closeLabel?: string; beforeClose?: () => Promise<void>;
                                  direct?: boolean; name?: string } = {}): Promise<MetadataBatchAnswer> {
    const kinds = answerKinds(lines);
    if (!kinds.length) throw new Error('runBatch: an empty batch is answered by nothing to read');
    const ref = `r${uniqueId().slice(0, 6)}`;
    const mark = c.allParsedLines.length;
    c.send(`${opts.label ? `@label=${opts.label} ` : ''}BATCH +${ref} ${CAP} ${target}`);
    for (const l of lines) c.send(`@batch=${ref} METADATA ${target} ${l}`);
    if (opts.beforeClose) await opts.beforeClose();
    c.send(`${opts.closeLabel ? `@label=${opts.closeLabel} ` : ''}BATCH -${ref}`);
    const a = await awaitMetadataBatchAnswer(c, mark, kinds, 10000);
    const self = target === '*' || target.toLowerCase() === currentNick(c).toLowerCase();
    expectAnswerShape(a, kinds, opts.name ?? (self ? currentNick(c) : target), opts.label);
    if (!opts.direct)
      expect(a.direct.map(m => m.raw), 'directly inside the labeled response: only the batches').toEqual([]);
    return a;
  }

  /** The batch types of an answer, in order. */
  const kinds = (a: MetadataBatchAnswer): string[] => a.children.map(ch => ch.type);

  /** "<command> <key>" for each reply: 761/766 key params[2], 770/771 the last
   * parameter, FAIL "FAIL <command> <code> <context>". */
  const shape = (m: Msg): string => {
    if (m.command === '761' || m.command === '766') return `${m.command} ${m.params[2]}`;
    if (m.command === '770' || m.command === '771') return `${m.command} ${m.params[m.params.length - 1]}`;
    if (m.command === 'FAIL') return `FAIL ${m.params[0]} ${m.params[1]}${m.params.length > 3 ? ` ${m.params[2]}` : ''}`;
    return m.raw;
  };

  it('several keys on *: one top-level -set batch named by the nick, three 761 in order; the values are set', async () => {
    const acct = await freshAccount();
    const { c, nick } = await accountClient(acct, 'mbk');
    const a = await runBatch(c, '*', ['SET mb.a :one', 'SET mb.b :two', 'SET mb.c :three']);
    expect(kinds(a), 'a pure-SET batch: one -set batch').toEqual([METADATA_BATCH_SET]);
    expect(a.setChild!.open.params.slice(1), 'BATCH +<id> <type> <nick>').toEqual([METADATA_BATCH_SET, nick]);
    expect(a.set!.map(shape)).toEqual(['761 mb.a', '761 mb.b', '761 mb.c']);
    expect(a.set!.map(m => m.params[m.params.length - 1])).toEqual(['one', 'two', 'three']);
    expect(await mdGet(c, 'mb.a')).toBe('one');
    expect(await mdGet(c, 'mb.b')).toBe('two');
    expect(await mdGet(c, 'mb.c')).toBe('three');
  }, 60000);

  it('a refused key does not stop the rest', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbr');
    const a = await runBatch(c, '*', ['SET mb.a :1', 'SET $bad :x', 'SET mb.b :2']);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    expect(a.set!.map(shape)).toEqual(['761 mb.a', 'FAIL METADATA KEY_INVALID $bad', '761 mb.b']);
    expect(await mdGet(c, 'mb.a')).toBe('1');
    expect(await mdGet(c, 'mb.b')).toBe('2');
  }, 60000);

  it('a delete: SET with no value answers 766 and the key is gone', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbd');
    c.send('METADATA * SET mb.d :there');
    await c.waitForParsedLine(m => m.command === '761' && m.params[2] === 'mb.d', 10000);
    const a = await runBatch(c, '*', ['SET mb.d']);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    expect(a.set!.map(shape)).toEqual(['766 mb.d']);
    expect(await mdGet(c, 'mb.d')).toBeNull();
  }, 60000);

  it('one SUB batch: one -sub batch, no -set batch', async () => {
    const { c } = await accountClient(await freshAccount(), 'mbt2');
    const a = await runBatch(c, '*', ['SUB mb.p1 mb.p2', 'UNSUB mb.p2']);
    expect(kinds(a)).toEqual([METADATA_BATCH_SUB]);
    expect(a.set).toBeNull();
    expect(a.sub!.map(shape)).toEqual(['770 mb.p1', '770 mb.p2', '771 mb.p2']);
  }, 60000);

  it('nothing happens before BATCH -: another connection of the account sees the key only after', async () => {
    const acct = await freshAccount();
    const one = await accountClient(acct, 'mbn');
    const two = await accountClient(acct, 'mbo');
    let before: string | null | undefined;
    await runBatch(one.c, '*', ['SET mb.n :later'], {
      beforeClose: async () => {
        // The SET line has been read by the server.  No fence line: one
        // sent while the batch is open would fail it (the client-batch
        // rule).  This client is on 6667, whose class has no fake lag:
        // every line is parsed in the pass that reads it, a few
        // milliseconds after it is sent on the bed; 2 s leaves the margin
        // for a hub under valgrind.
        await sleep(2000);
        before = await mdGet(two.c, 'mb.n');
      },
    });
    expect(before, 'GET while the batch is open').toBeNull();
    expect(await mdGet(two.c, 'mb.n'), 'GET after the close').toBe('later');
  }, 60000);

  it('a labeled SET-only batch: the lone -set batch carries the label on its own BATCH + (no labeled-response batch); one on BATCH - is answered by its own ACK', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbl');
    const a = await runBatch(c, '*', ['SET mb.l :x', 'SET mb.m :y'], { label: 'lbx', closeLabel: 'lby' });
    // What the labeled-response machinery gives a response that is one batch
    // (as for a labeled METADATA * LIST): the label on that batch's BATCH +.
    expect(a.frame, 'no labeled-response batch around one batch').toBeUndefined();
    expect(a.setChild!.open.tags.label).toBe('lbx');
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    expect(a.set!.map(shape)).toEqual(['761 mb.l', '761 mb.m']);
    expect([...a.children.flatMap(ch => [ch.open, ch.close!]), ...a.replies]
      .filter(m => m !== a.setChild!.open && m.tags.label !== undefined).map(m => m.raw),
      'labels besides the -set BATCH +').toEqual([]);
    await sync(c);   // anything sent for the lines above has arrived
    const later = c.allParsedLines.slice(c.allParsedLines.indexOf(a.first));
    // No path swallows a label (owner, 2026-12-03): the BATCH - line's own
    // label is answered by an ACK of its own, after the batch's answer.
    expect(later.filter(m => m.command === 'ACK').map(m => m.tags.label), 'one ACK: the BATCH - label').toEqual(['lby']);
    expect(later.filter(m => m.tags.label === 'lby').map(m => m.command), 'the BATCH - label').toEqual(['ACK']);
    expect(later.filter(m => m.tags.label === 'lbx').length, 'lbx once').toBe(1);
    // Nothing went out between the BATCH + sent and the answer, not even an ACK.
    expect(a.all.slice(0, a.all.indexOf(a.first)).map(m => m.raw)).toEqual([]);
  }, 60000);

  it('empty, labeled: answered by a labeled ACK, nothing else', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbea');
    const ref = `e${uniqueId().slice(0, 6)}`;
    const mark = c.allParsedLines.length;
    c.send(`@label=lbe BATCH +${ref} ${CAP} *`);
    c.send(`BATCH -${ref}`);
    await sync(c);
    const since = c.allParsedLines.slice(mark);
    const pong = since.findIndex(m => m.command === 'PONG');
    expect(since.slice(0, pong).map(m => [m.command, m.tags.label]), 'between BATCH + and the PONG').toEqual([['ACK', 'lbe']]);
  }, 60000);

  // A batch holds one kind of command, fixed by its first member: one with
  // no member has no kind, and is answered as before -- by nothing, or by
  // the ACK of its BATCH + label.  On the own nick here (the cases around
  // it open on *).
  it('an empty batch is answered as before', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbee');
    const between = (mark: number): Msg[] => {
      const since = c.allParsedLines.slice(mark);
      return since.slice(0, since.findIndex(m => m.command === 'PONG'));
    };
    let ref = `e${uniqueId().slice(0, 6)}`;
    let mark = c.allParsedLines.length;
    c.send(`BATCH +${ref} ${CAP} ${nick}`);
    c.send(`BATCH -${ref}`);
    await sync(c);
    expect(between(mark).map(m => m.raw), 'unlabeled: nothing').toEqual([]);
    ref = `e${uniqueId().slice(0, 6)}`;
    mark = c.allParsedLines.length;
    c.send(`@label=lbee BATCH +${ref} ${CAP} ${nick}`);
    c.send(`BATCH -${ref}`);
    await sync(c);
    expect(between(mark).map(m => [m.command, m.tags.label]), 'labeled: its ACK').toEqual([['ACK', 'lbee']]);
    // The next batch fixes its own kind: subscriptions after an empty batch.
    const a = await runBatch(c, '*', ['SUB mb.ee1', 'UNSUB mb.ee1']);
    expect(a.sub!.map(shape)).toEqual(['770 mb.ee1', '771 mb.ee1']);
  }, 60000);

  it('other devices are told, without the batch tag', async () => {
    const acct = await freshAccount();
    const one = await accountClient(acct, 'mbp');
    const two = await accountClient(acct, 'mbq');
    two.c.send('METADATA * SUB mb.o1 mb.o2');
    await two.c.waitForParsedLine(m => m.command === '770' && m.params[m.params.length - 1] === 'mb.o2', 10000);
    const a = await runBatch(one.c, '*', ['SET mb.o1 :p', 'SET mb.o2 :q']);
    expect(a.set!.map(shape)).toEqual(['761 mb.o1', '761 mb.o2']);
    const t1 = await two.c.waitForParsedLine(m => m.command === 'METADATA' && m.params[1] === 'mb.o1', 10000);
    const t2 = await two.c.waitForParsedLine(m => m.command === 'METADATA' && m.params[1] === 'mb.o2', 10000);
    expect(t1.params[t1.params.length - 1]).toBe('p');
    expect(t2.params[t2.params.length - 1]).toBe('q');
    expect(t1.tags.batch, "no batch tag on another connection's notification").toBeUndefined();
    expect(t2.tags.batch).toBeUndefined();
  }, 60000);

  it('a setter subscribed to the keys it writes: one untagged METADATA notification per changed key, besides the answer', async () => {
    const acct = await freshAccount();
    const { c, nick } = await accountClient(acct, 'mbss');
    c.send('METADATA * SUB mb.s1 mb.s2 mb.s3');
    await c.waitForParsedLine(m => m.command === '770' && m.params[m.params.length - 1] === 'mb.s3', 10000);
    const mark = c.allParsedLines.length;
    const a = await runBatch(c, '*', ['SET mb.s1 :one', 'SET mb.s2 :two', 'SET mb.s3 :three']);
    await sync(c);   // anything the batch caused has arrived
    const since = c.allParsedLines.slice(mark);
    const notes = since.filter(m => m.command === 'METADATA' && (m.params[1] ?? '').startsWith('mb.s'));
    console.log(`[metadata-batch] subscribed setter: ${notes.length} notifications at `
      + `${notes.map(m => since.indexOf(m)).join(',')} (answer ${since.indexOf(a.first)}..${since.indexOf(a.last)}): `
      + notes.map(m => m.raw).join(' | '));
    // The answer is the three 761 only; the notifications are not part of it.
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    expect(a.set!.map(shape)).toEqual(['761 mb.s1', '761 mb.s2', '761 mb.s3']);
    expect(notes.map(m => [m.params[0].toLowerCase(), m.params[1], m.params[m.params.length - 1]]))
      .toEqual([[nick.toLowerCase(), 'mb.s1', 'one'], [nick.toLowerCase(), 'mb.s2', 'two'], [nick.toLowerCase(), 'mb.s3', 'three']]);
    expect(notes.filter(m => m.tags.batch !== undefined).map(m => m.raw), 'notifications with a batch tag').toEqual([]);
  }, 60000);

  it('two servers: a batch applied on the hub, its keys read from a client on the leaf', async (ctx) => {
    let leaf: RawSocketClient;
    try {
      leaf = await createClientOnServer(SECONDARY_SERVER);
    } catch { ctx.skip(); return; }
    mine.push(leaf);
    await leaf.capLs();
    await leaf.capReq(['batch', 'draft/metadata-2']);
    leaf.capEnd();
    leaf.register(uniqueNick('mblf'));
    await leaf.waitForNumeric('001', 15000);
    await leaf.waitForNumeric(['376', '422'], 15000);
    await sleep(300);
    const { c, nick } = await accountClient(await freshAccount(), 'mbhb');
    const a = await runBatch(c, '*', ['SET mb.h1 :one', 'SET mb.h2 :two']);
    expect(a.set!.map(shape)).toEqual(['761 mb.h1', '761 mb.h2']);
    // The leaf has them once the server-to-server lines have crossed.
    const want: Record<string, string> = { 'mb.h1': 'one', 'mb.h2': 'two' };
    const got: Record<string, string | null> = {};
    const deadline = Date.now() + 15000;
    for (const k of Object.keys(want)) {
      do {
        got[k] = await mdGet(leaf, k, nick);
        if (got[k] === want[k]) break;
        await sleep(500);
      } while (Date.now() < deadline);
    }
    expect(got, 'read on the leaf').toEqual(want);
  }, 60000);

  /** The MODE lines for @a nick in @a lines. */
  const modesOf = (lines: Msg[], nick: string): Msg[] =>
    lines.filter(m => m.command === 'MODE' && m.params[0] === nick);

  it('a key kept in step with a user mode, unlabeled: the MODE it causes has no batch tag and comes before its 761; the -set batch holds only the reply', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbui');
    c.send(`MODE ${nick} -i`);
    await sync(c);
    await sleep(500);
    const a = await runBatch(c, '*', ['SET umode.invisible :1']);
    const modes = modesOf(a.all, nick);
    console.log(`[metadata-batch] umode.invisible in an unlabeled batch: ${a.all.map(m => m.raw).join(' | ')}`);
    expect(modes.map(m => m.params[1]), 'MODE lines').toEqual(['+i']);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    expect(modes[0].tags.batch, 'the MODE: no batch tag').toBeUndefined();
    expect(modes[0].tags.label, 'the MODE: no label').toBeUndefined();
    expect(a.set!.map(shape), 'the -set batch: the one reply').toEqual(['761 umode.invisible']);
    const at = (m: Msg): number => a.all.indexOf(m);
    expect(at(modes[0]), "the MODE before the SET's 761").toBeLessThan(at(a.set![0]));
    // Tagged as the same SET alone, without a label, tags its MODE.
    const mark = c.allParsedLines.length;
    c.send('METADATA * SET umode.invisible :0');
    await sync(c);   // its MODE and 761 have arrived
    const alone = modesOf(c.allParsedLines.slice(mark), nick);
    expect(alone.map(m => m.params[1]), 'the SET alone: its MODE').toEqual(['-i']);
    expect(Object.keys(modes[0].tags).sort(), "the MODE's tags: as the SET alone's").toEqual(Object.keys(alone[0].tags).sort());
  }, 60000);

  it('a key kept in step with a user mode, labeled: the MODE carries the labeled-response batch\'s tag, not the -set batch\'s, and no label; the -set batch holds only the reply', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbuj');
    c.send(`MODE ${nick} -i`);
    await sync(c);
    await sleep(500);
    const a = await runBatch(c, '*', ['SET umode.invisible :1'], { label: 'lbm', direct: true });
    const modes = modesOf(a.all, nick);
    console.log(`[metadata-batch] umode.invisible in a labeled batch: ${a.all.map(m => m.raw).join(' | ')}`);
    expect(modes.map(m => m.params[1]), 'MODE lines').toEqual(['+i']);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    // Two messages (the MODE and the -set batch): the labeled-response batch.
    expect(a.frame?.type, 'the labeled response').toBe('labeled-response');
    expect(a.frame!.label).toBe('lbm');
    expect(modes[0].tags.batch, "the MODE: the labeled response's tag").toBe(a.frame!.id);
    expect(modes[0].tags.label, 'the MODE: no label of its own').toBeUndefined();
    expect(a.direct, 'directly in the labeled response: the MODE alone').toEqual([modes[0]]);
    expect(a.set!.map(shape), 'the -set batch: the one reply').toEqual(['761 umode.invisible']);
    const at = (m: Msg): number => a.all.indexOf(m);
    expect(at(modes[0]), "the MODE before the SET's 761").toBeLessThan(at(a.set![0]));
    // As a labeled SET alone: its MODE inside its labeled-response batch.
    const mark = c.allParsedLines.length;
    c.send('@label=lbn METADATA * SET umode.invisible :0');
    const lr = await c.waitForParsedLine(m => m.command === 'BATCH' && m.tags.label === 'lbn', 10000);
    const lrId = lr.params[0].slice(1);
    await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${lrId}`, 10000);
    const since = c.allParsedLines.slice(mark);
    console.log(`[metadata-batch] umode.invisible SET alone, labeled: ${since.map(m => m.raw).join(' | ')}`);
    expect(lr.params[1], 'the SET alone: a labeled-response batch').toBe('labeled-response');
    expect(since.filter(m => m.tags.batch === lrId).map(m => (m.command === 'MODE' ? `MODE ${m.params[1]}` : shape(m))),
      'the SET alone: its labeled response').toEqual(['MODE -i', '761 umode.invisible']);
  }, 60000);

  /* ---------------------------------------------------------------- */
  /* Before registration; a self target across a nick change          */
  /* ---------------------------------------------------------------- */

  // Since the before-connect work (metadata-batch-before-connect.test.ts) the
  // opening here is ACCEPTED (after 903, before CAP END) and the batch is then
  // failed by its SET (metadata_batch_take()); it used to be refused at the
  // opening.  The client sees the same thing: one FAIL BATCH
  // METADATA_BATCH_INVALID, nothing applied.
  it('before registration: a pipelined batch is refused whole with one FAIL BATCH METADATA_BATCH_INVALID; none of its keys is set; an untagged SET before registration still is', async () => {
    const acct = await freshAccount();
    const c = await createClientOnServer(PRIMARY_SERVER);
    mine.push(c);
    await c.capLs(302);
    const r = await c.capReq(BATCH_CAPS);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    const ref = `p${uniqueId().slice(0, 6)}`;
    const keys = ['mb.pre1', 'mb.pre2', 'mb.pre3'];
    const mark = c.allParsedLines.length;
    // All before CAP END, with the capabilities acknowledged.
    c.send('METADATA * SET mb.pre0 :plain');
    c.send(`BATCH +${ref} ${CAP} *`);
    for (const k of keys) c.send(`@batch=${ref} METADATA * SET ${k} :v`);
    c.send(`BATCH -${ref}`);
    c.capEnd();
    c.register(uniqueNick('mbpr'));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    await sync(c);
    const since = c.allParsedLines.slice(mark);
    const fails = since.filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH');
    console.log(`[metadata-batch] before registration: ${since.filter(m => m.command === 'FAIL' || m.command === '761' || m.command === 'BATCH').map(m => m.raw).join(' | ')}`);
    expect(fails.map(m => m.params.slice(0, 2)), 'FAIL BATCH lines').toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
    // (the sign-on's own-metadata batch, type metadata, is not one)
    expect(since.filter(m => m.command === 'BATCH' && (m.params[1] === CAP || m.params[1] === METADATA_BATCH_SET))
      .map(m => m.raw), 'no answer to the batch').toEqual([]);
    for (const k of keys) expect(await mdGet(c, k), k).toBeNull();
    expect(await mdGet(c, 'mb.pre0'), 'the untagged SET before registration').toBe('plain');
  }, 60000);

  /* What this pins: a registered client with the capability and
   * draft/metadata-2 but not batch is not metadata-aware (MetadataAware()
   * requires batch), so MetadataBatchInUse() is false for it and its opening
   * takes the unknown-type path, with its METADATA lines answered 421. It
   * passed before md_batch_open_allowed() tested batch itself
   * (CapOwnHas(sptr, CAP_BATCH)) and cannot detect that test: removing it
   * changes nothing while cli_active mirrors cli_active_own. It fails if
   * MetadataAware() or MetadataBatchInUse() stops requiring batch, or if
   * cli_active becomes a session union (a bouncer device's batch counting
   * for this connection) without the open's own CapOwnHas test. */
  it('without batch: the open is refused FAIL BATCH UNKNOWN_TYPE <reference> <type>; its METADATA lines get 421; no key set, no 761, no answer', async () => {
    const acct = await freshAccount();
    const c = await createClientOnServer(PRIMARY_SERVER);
    mine.push(c);
    await c.capLs(302);
    const r = await c.capReq(['message-tags', 'draft/metadata-2', CAP, 'sasl']);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    c.register(uniqueNick('mbnb'));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    const ref = `b${uniqueId().slice(0, 6)}`;
    const keys = ['mb.nb1', 'mb.nb2', 'mb.nb3'];
    const mark = c.allParsedLines.length;
    c.send(`BATCH +${ref} ${CAP} *`);
    for (const k of keys) c.send(`@batch=${ref} METADATA * SET ${k} :v`);
    c.send(`BATCH -${ref}`);
    await sync(c);
    await sleep(1000);
    const since = c.allParsedLines.slice(mark);
    console.log(`[metadata-batch] without batch: ${since.map(m => m.raw).join(' | ')}`);
    const fails = since.filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH');
    // The client-batch framework's UNKNOWN_TYPE <reference-tag> <type>: the
    // reference as sent, without its '+', then the type, then the description.
    expect(fails.map(m => m.params), 'FAIL BATCH UNKNOWN_TYPE <reference> <type> :<description>')
      .toEqual([['BATCH', 'UNKNOWN_TYPE', ref, CAP, 'Unknown batch type']]);
    expect(since.filter(m => m.command === 'BATCH').map(m => m.raw), 'no answer').toEqual([]);
    expect(since.filter(m => m.command === '761' && keys.includes(m.params[2] ?? '')).map(m => m.raw), '761 for its keys').toEqual([]);
    // METADATA is not available to a registered client without batch.
    expect(since.filter(m => m.command === '421').map(m => m.params[1]), '421 for each METADATA line')
      .toEqual(['METADATA', 'METADATA', 'METADATA']);
    // Read back on another connection of the account that has batch.
    const other = await accountClient(acct, 'mbnc');
    for (const k of keys) expect(await mdGet(other.c, k), k).toBeNull();
  }, 60000);

  it('a nick change cannot redirect a batch on the own nick: services rename an oper (OpServ SVSNICK), another client takes the old nick, the key lands on the oper', async () => {
    const op = await accountClient(await freshAccount(), 'mbno');
    op.c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.c.waitForNumeric('381', 20000);
    const oldNick = op.nick;
    const newNick = uniqueNick('mbnn');
    const ref = `n${uniqueId().slice(0, 6)}`;
    const mark = op.c.allParsedLines.length;
    op.c.send(`BATCH +${ref} ${CAP} ${oldNick}`);
    op.c.send(`@batch=${ref} METADATA ${oldNick} SET mb.self :mine`);
    const renamed = await serverRenames(op.c, oldNick, newNick);   // while the batch is open
    // Someone else takes the old nick before the close.
    const other = await createClientOnServer(PRIMARY_SERVER);
    mine.push(other);
    await other.capLs();
    await other.capReq(['batch', 'draft/metadata-2']);
    other.capEnd();
    other.register(oldNick);
    const welcome = await other.waitForNumeric('001', 15000);
    expect(welcome.params[0].toLowerCase(), 'the other client holds the old nick').toBe(oldNick.toLowerCase());
    await other.waitForNumeric(['376', '422'], 15000);
    op.c.send(`BATCH -${ref}`);
    const a = await awaitMetadataBatchAnswer(op.c, mark, [METADATA_BATCH_SET], 10000);
    const inner = a.set ?? [];
    console.log(`[metadata-batch] oper nick change: ${[a.first, ...a.replies].map(m => m.raw).join(' | ')}`);
    expectAnswerShape(a, [METADATA_BATCH_SET], renamed.params[0]);   // the oper's nick now
    expect(inner.map(shape)).toEqual(['761 mb.self']);
    expect(inner[0].params[1].toLowerCase(), 'the reply names the oper').toBe(newNick.toLowerCase());
    expect(a.setChild!.open.params[2].toLowerCase(), "the -set batch's target: the oper's nick now").toBe(newNick.toLowerCase());
    expect(await mdGet(op.c, 'mb.self'), "the oper's own key").toBe('mine');
    expect(await mdGet(other, 'mb.self'), "the new holder of the old nick: untouched").toBeNull();
  }, 60000);

  it('a nick change during a batch on the own nick: the key lands on the sender under its new nick', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbnp');
    const newNick = uniqueNick('mbnq');
    const ref = `q${uniqueId().slice(0, 6)}`;
    const mark = c.allParsedLines.length;
    c.send(`BATCH +${ref} ${CAP} ${nick}`);
    c.send(`@batch=${ref} METADATA ${nick} SET mb.self2 :mine`);
    const renamed = await serverRenames(c, nick, newNick);   // while the batch is open
    c.send(`BATCH -${ref}`);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SET], 10000);
    const inner = a.set ?? [];
    console.log(`[metadata-batch] nick change: ${[a.first, ...a.replies].map(m => m.raw).join(' | ')}`);
    expectAnswerShape(a, [METADATA_BATCH_SET], renamed.params[0]);   // the nick now
    expect(inner.map(shape)).toEqual(['761 mb.self2']);
    expect(inner[0].params[1].toLowerCase()).toBe(newNick.toLowerCase());
    expect(a.setChild!.open.params[2].toLowerCase(), "the -set batch's target: the nick now").toBe(newNick.toLowerCase());
    expect(await mdGet(c, 'mb.self2')).toBe('mine');
  }, 60000);

  // A member names the client itself by "*", its nick now, or the nick the
  // batch was opened on -- also once that nick has changed: a client that
  // pipelined a batch is not failed by a rename landing in the middle.
  it('a member naming the nick the batch was opened on, sent after a nick change, is carried out with one naming *', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbnr');
    const newNick = uniqueNick('mbns');
    const ref = `o${uniqueId().slice(0, 6)}`;
    const mark = c.allParsedLines.length;
    c.send(`BATCH +${ref} ${CAP} ${nick}`);
    const renamed = await serverRenames(c, nick, newNick);   // while the batch is open
    c.send(`@batch=${ref} METADATA ${nick} SET mb.or1 :old`);   // the old nick, after the rename
    c.send(`@batch=${ref} METADATA * SET mb.or2 :star`);
    c.send(`BATCH -${ref}`);
    await sync(c);   // the batch's answer, or its FAIL, has arrived
    console.log(`[metadata-batch] old-nick member after a rename: ${c.allParsedLines.slice(mark).map(m => m.raw).join(' | ')}`);
    expect(c.allParsedLines.slice(mark).filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH').map(m => m.params.slice(0, 2)), 'no FAIL BATCH').toEqual([]);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SET], 10000);
    expectAnswerShape(a, [METADATA_BATCH_SET], renamed.params[0]);   // the nick now
    expect((a.set ?? []).map(shape)).toEqual(['761 mb.or1', '761 mb.or2']);
    expect(await mdGet(c, 'mb.or1'), 'the old-nick member, on the sender').toBe('old');
    expect(await mdGet(c, 'mb.or2')).toBe('star');
  }, 60000);

  /* ---------------------------------------------------------------- */
  /* Failures as a whole, the meter, the timeout and flood cost        */
  /* ---------------------------------------------------------------- */

  describe('failures and flood accounting', () => {
    /** The hub's port whose class has the default fake lag (RequireSASL). */
    const LAG_PORT = 6675;
    let oper: RawSocketClient;

    beforeAll(async () => {
      oper = await createClientOnServer(PRIMARY_SERVER);
      shared.push(oper);
      await oper.capLs();
      oper.capEnd();
      oper.register(`mbfo${uniqueId().slice(0, 6)}`);
      await oper.waitForNumeric('001', 15000);
      oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await oper.waitForNumeric('381', 20000);
      await resetSettings(oper);
    }, 60000);

    afterAll(async () => {
      try { await resetSettings(oper); } catch { /* gone */ }
    });

    async function setting(name: string, value: string): Promise<void> {
      oper.send(`SET ${name} ${value}`);
      await operSyncOf(oper);
    }

    async function reset(name: string): Promise<void> {
      oper.send(`RESET ${name}`);
      await operSyncOf(oper);
    }

    const isFailBatch = (m: Msg): boolean => m.command === 'FAIL' && m.params[0] === 'BATCH';
    const newRef = (): string => `f${uniqueId().slice(0, 6)}`;

    /** BATCH +<ref> on @a target, then each of @a lines (whole commands)
     * tagged with the reference; BATCH - is not sent. */
    function openWith(c: RawSocketClient, target: string, lines: string[]): string {
      const ref = newRef();
      c.send(`BATCH +${ref} ${CAP} ${target}`);
      for (const l of lines) c.send(`@batch=${ref} ${l}`);
      return ref;
    }

    /** The BATCH lines and FAIL BATCH replies @a c got from @a mark on. */
    const batchLinesSince = (c: RawSocketClient, mark: number): string[] =>
      c.allParsedLines.slice(mark).filter(m => m.command === 'BATCH' || isFailBatch(m)).map(m => m.raw);

    /** BATCH -<ref> of a failed batch: nothing at all comes back for it (a
     * dead BATCH -, dropped quietly).  @a multiline: a client with
     * draft/multiline in use, for which the same holds (no FAIL BATCH
     * NO_ACTIVE_BATCH is sent any more; one would be passed over here). */
    async function closeAnswersNothing(c: RawSocketClient, ref: string, multiline = false): Promise<void> {
      const mark = c.allParsedLines.length;
      c.send(`BATCH -${ref}`);
      await sync(c);
      const got = c.allParsedLines.slice(mark)
        .filter(m => m.command === 'BATCH' || isFailBatch(m))
        .filter(m => !(multiline && isFailBatch(m) && m.params[1] === 'NO_ACTIVE_BATCH'))
        .map(m => m.raw);
      expect(got, `BATCH -${ref} after the failure`).toEqual([]);
    }

    /** A draft/multiline batch of @a texts to @a nick (the client itself). */
    function sendMultiline(c: RawSocketClient, nick: string, texts: string[]): string {
      const ref = `m${uniqueId().slice(0, 6)}`;
      c.send(`BATCH +${ref} draft/multiline ${nick}`);
      for (const t of texts) c.send(`@batch=${ref} PRIVMSG ${nick} :${t}`);
      c.send(`BATCH -${ref}`);
      return ref;
    }

    it('too many lines: FAIL BATCH METADATA_BATCH_MAX_LINES 3; nothing set; BATCH - answers nothing more', async () => {
      await setting('METADATA_BATCH_MAX_LINES', '3');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbfl');
        const keys = ['mb.l1', 'mb.l2', 'mb.l3', 'mb.l4'];
        const ref = openWith(c, '*', keys.map(k => `METADATA * SET ${k} :v`));
        const f = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f.params.slice(0, 3)).toEqual(['BATCH', 'METADATA_BATCH_MAX_LINES', '3']);
        await closeAnswersNothing(c, ref);
        for (const k of keys) expect(await mdGet(c, k), k).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 60000);

    it('with draft/multiline in use too, BATCH - after a failure answers nothing more', async () => {
      await setting('METADATA_BATCH_MAX_LINES', '3');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbfj', { caps: ['draft/multiline'] });
        const keys = ['mb.j1', 'mb.j2', 'mb.j3', 'mb.j4'];
        const mark = c.allParsedLines.length;
        // The whole batch pipelined, its BATCH - included, as a client may send it.
        const ref = openWith(c, '*', keys.map(k => `METADATA * SET ${k} :v`));
        c.send(`BATCH -${ref}`);
        await sync(c);
        await sleep(2000);
        const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
        expect(fails.map(m => m.params.slice(0, 3)), 'FAIL BATCH lines').toEqual([
          ['BATCH', 'METADATA_BATCH_MAX_LINES', '3'],
        ]);
        expect(batchLinesSince(c, mark).filter(l => !/METADATA_BATCH_MAX_LINES/.test(l))).toEqual([]);
        for (const k of keys) expect(await mdGet(c, k), k).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 60000);

    it("multiline control: a failed multiline batch's BATCH - is quiet (a dead BATCH -: no FAIL BATCH NO_ACTIVE_BATCH)", async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfz', { caps: ['draft/multiline'] });
      const ref = `m${uniqueId().slice(0, 6)}`;
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} draft/multiline ${nick}`);
      c.send(`@batch=${ref} PRIVMSG ${nick} :mbz-a`);
      c.send(`@batch=${ref} NOTICE ${nick} :mbz-b`);   // mixed: the batch fails
      c.send(`BATCH -${ref}`);
      await sync(c);
      const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
      expect(fails.map(m => m.params[1])).toEqual(['MULTILINE_INVALID']);
    }, 60000);

    it('too many bytes: FAIL BATCH METADATA_BATCH_MAX_BYTES 200; nothing set', async () => {
      await setting('METADATA_BATCH_MAX_BYTES', '200');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbfb');
        // 71 bytes a line ("METADATA * SET mb.bN " and 50 bytes of value): the third passes 200.
        const keys = ['mb.b1', 'mb.b2', 'mb.b3', 'mb.b4'];
        const ref = openWith(c, '*', keys.map(k => `METADATA * SET ${k} :${'x'.repeat(50)}`));
        const f = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f.params.slice(0, 3)).toEqual(['BATCH', 'METADATA_BATCH_MAX_BYTES', '200']);
        await closeAnswersNothing(c, ref);
        for (const k of keys) expect(await mdGet(c, k), k).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_BYTES');
      }
    }, 60000);

    it('another target: a SET for a channel in a batch on * fails it with METADATA_BATCH_INVALID_TARGET * <channel>', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbft');
      const chan = uniqueChannel('mbt');
      const ref = openWith(c, '*', ['METADATA * SET mb.t1 :1', `METADATA ${chan} SET mb.t2 :2`]);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 4)).toEqual(['BATCH', 'METADATA_BATCH_INVALID_TARGET', '*', chan]);
      await closeAnswersNothing(c, ref);
      expect(await mdGet(c, 'mb.t1')).toBeNull();
    }, 60000);

    /** The METADATA replies (761, 766, 770, 771) and BATCH lines among @a lines. */
    const memberReplies = (lines: Msg[]): string[] =>
      lines.filter(m => ['761', '766', '770', '771', 'BATCH'].includes(m.command)).map(m => m.raw);

    /** The keys METADATA * SUBS lists for @a c now (772). */
    async function subsOf(c: RawSocketClient): Promise<string[]> {
      const mark = c.allParsedLines.length;
      c.send('METADATA * SUBS');
      await sync(c);
      return c.allParsedLines.slice(mark).filter(m => m.command === '772')
        .map(m => m.params[m.params.length - 1]);
    }

    // The client's own metadata only: a channel's keys are not the client's.
    // Refused at the opening -- under its own label, its lines dead -- whether
    // or not the client could set the channel's keys alone (it ops it here).
    it('a batch opened on a channel is refused', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfs');
      const chan = uniqueChannel('mbs');
      c.send(`JOIN ${chan}`);
      await c.waitForNumeric('366', 10000);
      const ref = newRef();
      const mark = c.allParsedLines.length;
      c.send(`@label=lbc BATCH +${ref} ${CAP} ${chan}`);
      c.send(`@batch=${ref} METADATA ${chan} SET mb.s1 :1`);
      c.send(`@batch=${ref} METADATA ${chan} SET mb.s2 :2`);
      await sync(c);
      const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
      expect(fails.map(m => m.params.slice(0, 2)), 'the opening refused').toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
      expect(fails[0].params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      expect(fails[0].tags.label, 'under the BATCH + label').toBe('lbc');
      await closeAnswersNothing(c, ref);
      const since = c.allParsedLines.slice(mark);
      expect(memberReplies(since), 'nothing of it applied or answered').toEqual([]);
      expect(since.filter(m => m.command === 'ACK').map(m => m.raw), 'no ACK: the FAIL answers the label').toEqual([]);
      expect(await mdGet(c, 'mb.s1', chan), "the channel's key").toBeNull();
      expect(await mdGet(c, 'mb.s2', chan), "the channel's key").toBeNull();
    }, 60000);

    // One kind per batch: the first member fixes it.  A member of the other
    // kind fails the batch there and then -- before its BATCH - -- under the
    // BATCH + label; no member of it is applied (members run only at the
    // close), the SETs before the SUB included, and the line after it is dead.
    it('a SUB in a batch of SETs fails the batch at that line and no SET is applied', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfk');
      const ref = newRef();
      const mark = c.allParsedLines.length;
      c.send(`@label=lbk BATCH +${ref} ${CAP} *`);
      c.send(`@batch=${ref} METADATA * SET mb.k1 :1`);
      c.send(`@batch=${ref} METADATA * SET mb.k2 :2`);
      c.send(`@batch=${ref} METADATA * SUB mb.k3`);
      c.send(`@batch=${ref} METADATA * SET mb.k4 :4`);
      await sync(c);
      const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
      expect(fails.map(m => m.params.slice(0, 2)), 'FAIL BATCH at the SUB, before BATCH -').toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
      expect(fails[0].params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      expect(fails[0].tags.label, 'under the BATCH + label').toBe('lbk');
      await closeAnswersNothing(c, ref);
      const since = c.allParsedLines.slice(mark);
      expect(memberReplies(since), 'no member applied or answered').toEqual([]);
      expect(since.filter(m => m.command === 'ACK').map(m => m.raw), 'no ACK: the FAIL answers the label').toEqual([]);
      for (const k of ['mb.k1', 'mb.k2', 'mb.k4']) expect(await mdGet(c, k), k).toBeNull();
      expect(await subsOf(c), 'the SUB not applied').toEqual([]);
    }, 60000);

    it('a SET in a batch of subscriptions fails it', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfu');
      const ref = newRef();
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} ${CAP} *`);
      c.send(`@batch=${ref} METADATA * SUB mb.u1 mb.u2`);
      c.send(`@batch=${ref} METADATA * UNSUB mb.u2`);     // SUB and UNSUB: one kind
      c.send(`@batch=${ref} METADATA * SET mb.u3 :3`);
      c.send(`@batch=${ref} METADATA * SUB mb.u4`);
      await sync(c);
      const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
      expect(fails.map(m => m.params.slice(0, 2)), 'FAIL BATCH at the SET, before BATCH -').toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
      expect(fails[0].params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      await closeAnswersNothing(c, ref);
      expect(memberReplies(c.allParsedLines.slice(mark)), 'no member applied or answered').toEqual([]);
      expect(await mdGet(c, 'mb.u3'), 'the SET').toBeNull();
      expect(await subsOf(c), 'no SUB applied').toEqual([]);
    }, 60000);

    it('a foreign line: METADATA * CLEAR fails it with METADATA_BATCH_INVALID; nothing applied, later lines ignored; the next batch opens at once', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbff');
      const ref = openWith(c, '*', ['METADATA * SET mb.f1 :1', 'METADATA * CLEAR', 'METADATA * SET mb.f2 :2']);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      expect(f.params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      await closeAnswersNothing(c, ref);
      expect(await mdGet(c, 'mb.f1'), 'a line before the failure').toBeNull();
      expect(await mdGet(c, 'mb.f2'), 'a line after the failure, ignored').toBeNull();
      const a = await runBatch(c, '*', ['SET mb.f3 :3']);
      expect(a.set!.map(shape)).toEqual(['761 mb.f3']);
    }, 60000);

    it('a non-METADATA line fails it with METADATA_BATCH_INVALID; no message reaches the channel', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfp');
      const w = await accountClient(await freshAccount(), 'mbfw');
      const chan = uniqueChannel('mbp');
      c.send(`JOIN ${chan}`);
      await c.waitForNumeric('366', 10000);
      w.c.send(`JOIN ${chan}`);
      await w.c.waitForNumeric('366', 10000);
      const ref = openWith(c, '*', ['METADATA * SET mb.p1 :1', `PRIVMSG ${chan} :mbp-in-batch`]);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      // The dead reference: later lines with it are ignored, a PRIVMSG and a METADATA alike.
      c.send(`@batch=${ref} PRIVMSG ${chan} :mbp-after`);
      c.send(`@batch=${ref} METADATA * SET mb.p2 :2`);
      await closeAnswersNothing(c, ref);
      await sync(w.c);
      expect(w.c.allParsedLines.filter(m => m.command === 'PRIVMSG' && /^mbp-/.test(m.params[1] ?? ''))
        .map(m => m.raw), 'messages that reached the channel').toEqual([]);
      expect(await mdGet(c, 'mb.p1')).toBeNull();
      expect(await mdGet(c, 'mb.p2')).toBeNull();
    }, 60000);

    it('a target that is not * or the own nick fails the open with METADATA_BATCH_INVALID', async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfi');
      for (const target of [`not${nick}`, `#${'a'.repeat(250)}`, 'bad,target']) {
        const ref = newRef();
        c.send(`BATCH +${ref} ${CAP} ${target}`);
        const f = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f.params.slice(0, 2), target).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
        c.send(`@batch=${ref} METADATA * SET mb.i :x`);   // ignored: the refused batch is dead
        await closeAnswersNothing(c, ref);
      }
      expect(await mdGet(c, 'mb.i')).toBeNull();
      // The own nick is a target: answered with it.
      const a = await runBatch(c, nick, ['SET mb.i2 :2']);
      expect(a.setChild!.open.params.slice(1)).toEqual([METADATA_BATCH_SET, nick]);
      expect(a.set!.map(shape)).toEqual(['761 mb.i2']);
    }, 60000);

    it('opened with no target: FAIL BATCH METADATA_BATCH_INVALID; its lines are not run; BATCH - answers nothing more', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfg');
      const ref = newRef();
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} ${CAP}`);
      c.send(`@batch=${ref} METADATA * SET mb.g1 :1`);
      c.send(`@batch=${ref} METADATA * SET mb.g2 :2`);
      c.send(`BATCH -${ref}`);
      await sync(c);
      await sleep(1000);
      const got = c.allParsedLines.slice(mark).filter(m => !['PONG', 'PING', 'NOTICE'].includes(m.command));
      expect(got.map(m => m.raw), 'everything answered').toHaveLength(1);
      expect(got[0].command).toBe('FAIL');
      expect(got[0].params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      expect(got[0].params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      expect(await mdGet(c, 'mb.g1')).toBeNull();
      expect(await mdGet(c, 'mb.g2')).toBeNull();
    }, 60000);

    it('opened with no target, draft/multiline in use: the same; a multiline batch with no target is still answered 461', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfh', { caps: ['draft/multiline'] });
      const ref = newRef();
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} ${CAP}`);
      c.send(`@batch=${ref} METADATA * SET mb.h1 :1`);
      c.send(`BATCH -${ref}`);
      await sync(c);
      await sleep(1000);
      const got = c.allParsedLines.slice(mark).filter(m => !['PONG', 'PING', 'NOTICE'].includes(m.command));
      expect(got.map(m => m.raw), 'everything answered').toHaveLength(1);
      expect(got[0].params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      expect(await mdGet(c, 'mb.h1')).toBeNull();
      // Multiline's own answer for a missing target is unchanged.
      c.clearRawBuffer();   // the FAIL above is not this answer
      c.send(`BATCH +m${uniqueId().slice(0, 6)} draft/multiline`);
      const r = await c.waitForParsedLine(m => m.command === '461' || isFailBatch(m), 10000);
      expect(r.command, r.raw).toBe('461');
    }, 60000);

    it('left open: FAIL BATCH TIMEOUT <ref> after the batch timeout; nothing set', async () => {
      await setting('CLIENT_BATCH_TIMEOUT', '3');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbfo');
        const ref = openWith(c, '*', ['METADATA * SET mb.o1 :1', 'METADATA * SET mb.o2 :2']);
        // The timeout is noticed at the server's next periodic client check.
        const f = await c.waitForParsedLine(isFailBatch, 150000);
        expect(f.params.slice(0, 3)).toEqual(['BATCH', 'TIMEOUT', ref]);
        await closeAnswersNothing(c, ref);
        expect(await mdGet(c, 'mb.o1')).toBeNull();
        expect(await mdGet(c, 'mb.o2')).toBeNull();
      } finally {
        await reset('CLIENT_BATCH_TIMEOUT');
      }
    }, 200000);

    it("replaced: opening s2 fails s1 with METADATA_BATCH_INVALID; closing s2 applies only s2's line", async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfr');
      const mark = c.allParsedLines.length;
      const s1 = openWith(c, '*', ['METADATA * SET mb.r1 :1']);
      const a = await runBatch(c, '*', ['SET mb.r2 :2']);
      expect(a.set!.map(shape)).toEqual(['761 mb.r2']);
      const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
      expect(fails.map(m => m.params.slice(0, 2)), 's1 fails when s2 opens')
        .toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
      // The FAIL is s1's: its description names s1 (no context parameter).
      expect(fails[0].params.length, fails[0].raw).toBe(3);
      expect(fails[0].params[2], fails[0].raw).toContain(s1);
      await closeAnswersNothing(c, s1);
      expect(await mdGet(c, 'mb.r1')).toBeNull();
      expect(await mdGet(c, 'mb.r2')).toBe('2');
    }, 60000);

    /* The limit on openings (BATCH_RATE_LIMIT) bounds how many batches a
     * minute can be read and thrown away: every opening of a known type
     * with a valid reference counts, whatever becomes of it. */
    it('failing batches are bounded: with BATCH_RATE_LIMIT 3 the fourth open in the minute is refused RATE_LIMIT_EXCEEDED; a minute later a batch opens', async () => {
      await setting('BATCH_RATE_LIMIT', '3');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbfn');
        const t0 = Date.now();
        for (let i = 0; i < 3; i++) {
          const r = openWith(c, '*', ['METADATA * CLEAR']);
          const f = await c.waitForParsedLine(isFailBatch, 10000);
          expect(f.params.slice(0, 2), `batch ${i + 1}`).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
          await closeAnswersNothing(c, r);
        }
        const r4 = openWith(c, '*', ['METADATA * SET mb.n1 :x']);
        const f4 = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f4.params.slice(0, 3)).toEqual(['BATCH', 'RATE_LIMIT_EXCEEDED', r4]);
        await closeAnswersNothing(c, r4);
        expect(await mdGet(c, 'mb.n1'), "the refused batch's line, ignored").toBeNull();
        // A minute after the first open: a batch opens at once.
        await sleep(Math.max(0, t0 + 61500 - Date.now()));
        const mark = c.allParsedLines.length;
        const a = await runBatch(c, '*', ['SET mb.n2 :2']);
        expect(a.set!.map(shape)).toEqual(['761 mb.n2']);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw)).toEqual([]);
      } finally {
        await reset('BATCH_RATE_LIMIT');
      }
    }, 120000);

    /** BATCH +<ref>, then @a lines tagged with it, then BATCH -<ref> and a
     * PING, all at once; the first FAIL BATCH that comes back and how many
     * ms after the send the PONG came (null: not within @a withinMs). */
    async function pipelineBehind(c: RawSocketClient, lines: string[], withinMs: number):
        Promise<{ f: Msg; ref: string; pongMs: number | null; mark: number }> {
      const ref = newRef();
      const token = `mbpl${uniqueId().slice(0, 6)}`;
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} ${CAP} *`);
      for (const l of lines) c.send(`@batch=${ref} METADATA * ${l}`);
      c.send(`BATCH -${ref}`);
      const sentAt = Date.now();
      c.send(`PING :${token}`);
      const f = await c.waitForParsedLine(m => isFailBatch(m) && c.allParsedLines.indexOf(m) >= mark, 15000);
      let pongMs: number | null = null;
      try {
        await c.waitForLine(new RegExp(`PONG .*${token}`), withinMs);
        pongMs = Date.now() - sentAt;
      } catch { /* held back */ }
      return { f, ref, pongMs, mark };
    }

    /* What this pins (owed from an earlier review): client-batch forbids a
     * batch inside a client batch.  A BATCH + tagged with the open metadata
     * batch's reference is a line the batch may not hold
     * (md_batch_foreign_line(), parse.c): the batch fails with
     * METADATA_BATCH_INVALID and the line is not run, so the nested opening
     * opens nothing; nothing of the open batch is applied. */
    it('(7) a BATCH + tagged with the open batch\'s reference fails it with METADATA_BATCH_INVALID; the nested BATCH opens nothing; nothing applied', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbpn');
      const outer = newRef();
      const inner = newRef();
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${outer} ${CAP} *`);
      c.send(`@batch=${outer} METADATA * SET mb.n1 :1`);
      c.send(`@batch=${outer} BATCH +${inner} ${CAP} *`);
      c.send(`@batch=${outer} METADATA * SET mb.n2 :2`);
      c.send(`BATCH -${inner}`);
      c.send(`BATCH -${outer}`);
      await sync(c);
      await sleep(1000);
      const since = c.allParsedLines.slice(mark);
      const fails = since.filter(isFailBatch);
      expect(fails.map(m => m.params.slice(0, 2)), 'FAIL BATCH lines').toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
      expect(since.filter(m => m.command === 'BATCH' || m.command === '761').map(m => m.raw), 'no answer, no batch opened').toEqual([]);
      expect(await mdGet(c, 'mb.n1'), 'held before the nested line').toBeNull();
      expect(await mdGet(c, 'mb.n2'), 'after it, ignored').toBeNull();
      // The nested opening opened nothing: a batch opened now is accepted at once.
      const a = await runBatch(c, '*', ['SET mb.n3 :3']);
      expect(a.set!.map(shape)).toEqual(['761 mb.n3']);
    }, 60000);

    it('flood: 20 untagged METADATA SETs sent while a batch is open are held back as with none open', async () => {
      /** Send 20 untagged SETs at once; count those answered within 2 s. */
      async function answeredAtOnce(c: RawSocketClient): Promise<number> {
        const mark = c.allParsedLines.length;
        for (let i = 0; i < 20; i++) c.send(`METADATA * SET mb.u${i % 5} :u${i}`);
        await sleep(2000);
        return c.allParsedLines.slice(mark)
          .filter(m => m.command === '761' || (m.command === 'FAIL' && m.params[0] === 'METADATA')).length;
      }
      const open = await accountClient(await freshAccount(), 'mbfu', { port: LAG_PORT });
      open.c.send(`BATCH +${newRef()} ${CAP} *`);
      const during = await answeredAtOnce(open.c);
      const none = await accountClient(await freshAccount(), 'mbfv', { port: LAG_PORT });
      const without = await answeredAtOnce(none.c);
      expect(during, 'answered at once while a batch is open').toBeLessThan(20);
      expect(during, `while open (${during}) vs with none open (${without})`).toBeLessThanOrEqual(without + 1);
    }, 90000);

    it("a labeled batch with a refused key: the FAIL METADATA carries the -set batch's tag and no label; one -set batch, carrying the label", async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfk');
      const mark = c.allParsedLines.length;
      const a = await runBatch(c, '*', ['SET mb.k1 :1', 'SET $bad :x'], { label: 'lbk' });
      expect(a.first.tags.label).toBe('lbk');
      expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
      expect(a.set!.map(shape)).toEqual(['761 mb.k1', 'FAIL METADATA KEY_INVALID $bad']);
      const fail = a.set![1];
      expect(fail.tags.batch).toBe(a.children[0].id);
      expect(fail.tags.label).toBeUndefined();
      await sync(c);
      const opens = c.allParsedLines.slice(mark).filter(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+'));
      expect(opens.map(m => m.params[1]), 'batches sent').toEqual([METADATA_BATCH_SET]);
    }, 60000);

    it('an open while the capability is withdrawn (held from before, no cap-notify) is answered FAIL BATCH UNKNOWN_TYPE', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfx', { capVersion: 301 });
      await setting('METADATA_BATCH_MAX_LINES', '0');
      try {
        const ref = newRef();
        c.send(`BATCH +${ref} ${CAP} *`);
        const f = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f.params, 'FAIL BATCH UNKNOWN_TYPE <reference> <type> :<description>')
          .toEqual(['BATCH', 'UNKNOWN_TYPE', ref, CAP, 'Unknown batch type']);
        c.send(`@batch=${ref} METADATA * SET mb.x :x`);   // ignored: the refused batch is dead
        await closeAnswersNothing(c, ref);
        expect(await mdGet(c, 'mb.x')).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 60000);

    /** Everything @a c got from @a mark on that is a FAIL BATCH, as raw lines,
     * after a PING/PONG sync and 2 s more. */
    async function failBatchesSince(c: RawSocketClient, mark: number): Promise<string[]> {
      await sync(c);
      await sleep(2000);
      return c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw);
    }

    it('with draft/multiline in use, a pipelined open refused UNKNOWN_TYPE (capability withdrawn) gets one FAIL BATCH, none for its BATCH -', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfy', { capVersion: 301, caps: ['draft/multiline'] });
      await setting('METADATA_BATCH_MAX_LINES', '0');
      try {
        const ref = newRef();
        const mark = c.allParsedLines.length;
        c.send(`BATCH +${ref} ${CAP} *`);
        c.send(`@batch=${ref} METADATA * SET mb.y :y`);
        c.send(`BATCH -${ref}`);
        const fails = await failBatchesSince(c, mark);
        expect(fails.length, `FAIL BATCH lines: ${JSON.stringify(fails)}`).toBe(1);
        expect(fails[0]).toMatch(new RegExp(` FAIL BATCH UNKNOWN_TYPE ${ref} ${CAP.replace(/\./g, '\\.')} :Unknown batch type$`));
        expect(await mdGet(c, 'mb.y')).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 60000);

    it('with draft/multiline in use, a pipelined open refused INVALID_REFTAG gets one FAIL BATCH, none for its BATCH -', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfq', { caps: ['draft/multiline'] });
      const ref = `bad.${uniqueId().slice(0, 4)}`;   // '.' is not a reference tag character
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} ${CAP} *`);
      c.send(`@batch=${ref} METADATA * SET mb.r :r`);
      c.send(`BATCH -${ref}`);
      const fails = await failBatchesSince(c, mark);
      expect(fails.length, `FAIL BATCH lines: ${JSON.stringify(fails)}`).toBe(1);
      expect(fails[0]).toContain(` FAIL BATCH INVALID_REFTAG ${ref} `);
      expect(await mdGet(c, 'mb.r')).toBeNull();
    }, 60000);

    /* A reference may not start with ':' (it would be read as the trailing
     * parameter): the opening is refused INVALID_REFTAG, the reference not
     * echoed ('*' in its place), no batch is open under it. */
    it('an open whose reference starts with \':\' is refused INVALID_REFTAG *; a tagged SET sets nothing; its BATCH - answers nothing', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfc');
      const mark = c.allParsedLines.length;
      c.send(`BATCH +:x ${CAP} *`);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params, 'FAIL BATCH INVALID_REFTAG * :<description>')
        .toEqual(['BATCH', 'INVALID_REFTAG', '*', 'Invalid batch reference tag']);
      c.send('@batch=:x METADATA * SET mb.c :c');
      await closeAnswersNothing(c, ':x');
      expect(await mdGet(c, 'mb.c')).toBeNull();
      expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'FAIL BATCH lines').toHaveLength(1);
    }, 60000);

    /* ---------------------------------------------------------------- */
    /* The batch meter (batch_meter.h): judged once, at the BATCH -      */
    /* ---------------------------------------------------------------- */

    /** A SET line on @a key with a 280-byte value: as sent in a batch
     * ("@batch=rXXXXXX METADATA * " in front) about 315 bytes, a price of
     * 2 + 315/120 = 4 s on the fake-lagged class. */
    const bigSet = (key: string): string => `SET ${key} :${'v'.repeat(280)}`;
    /** What @a lines cost the meter, sent in a batch with a 7-character
     * reference (runBatch(), openWith()) on "*". */
    const batchPrice = (lines: string[]): number =>
      lines.reduce((n, l) => n + memberPrice(`@batch=r000000 METADATA * ${l}`), 0);

    it('the meter: two metadata batches back to back are both applied', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbm1', { port: LAG_PORT });
      const first = ['mb.m1a', 'mb.m1b', 'mb.m1c', 'mb.m1d'].map(bigSet);
      const second = ['mb.m1e', 'mb.m1f', 'mb.m1g', 'mb.m1h'].map(bigSet);
      expect(batchPrice([...first, ...second]), 'both within the default window (600)').toBeLessThanOrEqual(600);
      const mark = c.allParsedLines.length;
      const a1 = await runBatch(c, '*', first);
      const a2 = await runBatch(c, '*', second);   // at once, no wait
      expect(a1.set!.map(m => m.command)).toEqual(['761', '761', '761', '761']);
      expect(a2.set!.map(m => m.command)).toEqual(['761', '761', '761', '761']);
      await sync(c);
      expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
    }, 60000);

    it('the meter: a batch that does not fit is refused at its close with the wait and none of its SETs is applied; the same batch after the wait is applied', async () => {
      const acct = await freshAccount();
      await setting('METADATA_BATCH_METER_WINDOW', '20');
      try {
        const { c } = await accountClient(acct, 'mbm2', { port: LAG_PORT });
        const other = await accountClient(acct, 'mbm3');   // reads, without fake lag
        const fill = ['mb.m2a', 'mb.m2b', 'mb.m2c', 'mb.m2d', 'mb.m2e'].map(bigSet);
        expect(batchPrice(fill), 'the first batch fills the window').toBe(20);
        await runBatch(c, '*', fill);
        const lines = ['mb.m2f', 'mb.m2g'].map(bigSet);
        const cost = batchPrice(lines);
        expect(cost, "the second batch's price").toBe(8);
        // The refusal is at the close, not at the opening.  No line may
        // fence the open batch (one that is not part of it fails it: the
        // client-batch rule): the fence is a PING before the opening, then
        // time.  On 6675 (2 s + bytes/120 a line; lines wait while the
        // fake-lag clock is 10 s or more ahead; the 2-second process timer
        // looks again): the fence PING is taken under 10 s ahead and adds 2,
        // so the clock is at most 11 s ahead when the opening arrives, under
        // 10 at most 2 s later, and the timer comes back within 2 s of the
        // read that left the opening waiting (one more second for the
        // one-second clock): the opening is taken within 3 s of the PONG.
        // 5 s leaves 2 s for a slow hub.  (The refusal needs the debt from
        // the first batch, 20 - e, plus 8 over the window of 20: e under 8 s
        // between the two closes: the fence PING plus the 5 s, about 5 s
        // when its PONG comes at once, as it does on the bed, where this
        // client's clock is far under the gate.)
        const ref = newRef();
        await sync(c);
        const mark = c.allParsedLines.length;
        c.send(`BATCH +${ref} ${CAP} *`);
        for (const l of lines) c.send(`@batch=${ref} METADATA * ${l}`);
        await sleep(5000);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'nothing refused before BATCH -').toEqual([]);
        c.send(`BATCH -${ref}`);
        const f = await c.waitForParsedLine(m => isFailBatch(m) && c.allParsedLines.indexOf(m) >= mark, 10000);
        expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
        const n = Number(f.params[2]);
        console.log(`[metadata-batch] refused at its close: ${f.raw}`);
        expect(Number.isInteger(n) && n >= 1 && n <= cost, `the wait ${f.params[2]}: at least 1, at most the batch's price ${cost}`).toBe(true);
        await sync(c);
        expect(c.allParsedLines.slice(mark).filter(m => m.command === '761' || m.command === 'BATCH').map(m => m.raw),
          'none of its SETs applied, no answer batch').toEqual([]);
        for (const k of ['mb.m2f', 'mb.m2g']) expect(await mdGet(other.c, k), k).toBeNull();
        // The same batch, after the wait: applied.
        await sleep(n * 1000 + 1100);
        const a = await runBatch(c, '*', lines);
        expect(a.set!.map(shape)).toEqual(['761 mb.m2f', '761 mb.m2g']);
      } finally {
        await reset('METADATA_BATCH_METER_WINDOW');
      }
    }, 90000);

    it('the meter: a first sync fits the default window: 130 SETs in two batches, then a 500-key SUB in 42 lines', async () => {
      await setting('METADATA_MAX_SUBS', '600');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbm4', { port: LAG_PORT });
        const sets = Array.from({ length: 130 }, (_, i) => `SET mb.sync${i % 10} :${String(i).padStart(3, '0')}${'s'.repeat(57)}`);
        const keys = Array.from({ length: 500 }, (_, i) => `mb.k${String(i).padStart(3, '0')}`);
        const subs = Array.from({ length: 42 }, (_, i) => `SUB ${keys.slice(i * 12, i * 12 + 12).join(' ')}`);
        expect(subs.filter(l => l !== 'SUB ').length, '42 lines').toBe(42);
        const total = batchPrice(sets) + batchPrice(subs);
        console.log(`[metadata-batch] a first sync costs ${total} s of the 600-second window`);
        expect(total, 'within the default window').toBeLessThanOrEqual(600);
        const mark = c.allParsedLines.length;
        let closed = 0;
        const a1 = await runBatch(c, '*', sets.slice(0, 100), { beforeClose: async () => { closed = Date.now(); } });
        expect(Date.now() - closed, 'a batch of 100 SETs answered within 5 s of its close').toBeLessThanOrEqual(5000);
        const a2 = await runBatch(c, '*', sets.slice(100));
        const a3 = await runBatch(c, '*', subs);
        expect(a1.set!.length + a2.set!.length, 'one reply per SET').toBe(130);
        expect(a3.sub!.filter(m => m.command === '770').map(m => m.params[m.params.length - 1]), 'a 770 per key').toEqual(keys);
        await sync(c);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
      } finally {
        await reset('METADATA_MAX_SUBS');
      }
    }, 90000);

    it("the meter: the debt is the account's -- a second connection of the account is refused", async () => {
      const acct = await freshAccount();
      await setting('METADATA_BATCH_METER_WINDOW', '20');
      try {
        const one = await accountClient(acct, 'mbm5', { port: LAG_PORT });
        const two = await accountClient(acct, 'mbm6', { port: LAG_PORT });
        // A batch costing twice the window: admitted on an empty meter, it
        // leaves the account 40 s in debt.
        const big = Array.from({ length: 10 }, (_, i) => bigSet(`mb.m5${i}`));
        expect(batchPrice(big)).toBe(40);
        await runBatch(one.c, '*', big);
        const ref = newRef();
        const mark = two.c.allParsedLines.length;
        two.c.send(`BATCH +${ref} ${CAP} *`);
        two.c.send(`@batch=${ref} METADATA * SET mb.m6 :x`);
        two.c.send(`BATCH -${ref}`);
        const f = await two.c.waitForParsedLine(m => isFailBatch(m) && two.c.allParsedLines.indexOf(m) >= mark, 10000);
        expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
        expect(Number(f.params[2]), `the wait ${f.params[2]}: the account's debt`).toBeGreaterThanOrEqual(10);
        expect(await mdGet(one.c, 'mb.m6'), 'nothing applied').toBeNull();
      } finally {
        await reset('METADATA_BATCH_METER_WINDOW');
      }
    }, 90000);

    it('the meter: lines of a failed batch are dropped, charge no fake lag, and the next batch that fits is admitted', async () => {
      await setting('METADATA_BATCH_MAX_LINES', '5');
      try {
        const acct = await freshAccount();
        const { c } = await accountClient(acct, 'mbm7', { port: LAG_PORT });
        const other = await accountClient(acct, 'mbm8');
        // 5 held, the 6th fails the batch, 54 more behind it, its BATCH -
        // and a PING, all at once: charged one by one they would hold the
        // connection back about 2 minutes (2 s a line on this class).
        const lines = Array.from({ length: 60 }, (_, i) => `SET mb.d${i} :x`);
        const { f, pongMs, mark } = await pipelineBehind(c, lines, 5000);
        expect(f.params.slice(0, 3), f.raw).toEqual(['BATCH', 'METADATA_BATCH_MAX_LINES', '5']);
        console.log(`[metadata-batch] 54 lines behind a failed batch: PONG after ${pongMs === null ? '> 5000' : pongMs} ms`);
        expect(pongMs, 'PONG within 5 s: the lines behind the failure were not fake-lagged').not.toBeNull();
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'FAIL BATCH lines').toHaveLength(1);
        expect(c.allParsedLines.slice(mark).filter(m => m.command === '761').map(m => m.raw), 'none run').toEqual([]);
        for (const k of ['mb.d0', 'mb.d5', 'mb.d59']) expect(await mdGet(other.c, k), k).toBeNull();
        const a = await runBatch(c, '*', ['SET mb.d :next']);
        expect(a.set!.map(shape)).toEqual(['761 mb.d']);
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 90000);

    it("the meter: lines tagged with a replaced batch's reference are not run", async () => {
      const { c } = await accountClient(await freshAccount(), 'mbm9');
      const s1 = newRef();
      const s2 = newRef();
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${s1} ${CAP} *`);
      c.send(`@batch=${s1} METADATA * SET mb.rp1 :1`);
      c.send(`BATCH +${s2} ${CAP} *`);                     // replaces s1
      c.send(`@batch=${s2} METADATA * SET mb.rp3 :3`);
      c.send(`BATCH -${s2}`);
      const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SET], 10000);
      expect(a.set!.map(shape)).toEqual(['761 mb.rp3']);
      // s1's, after it was replaced -- sent once s2 is closed: a line of
      // another batch sent while s2 is open would fail s2 (the client-batch
      // rule: a line that is not part of the open batch).
      c.send(`@batch=${s1} METADATA * SET mb.rp2 :2`);
      await sync(c);
      const since = c.allParsedLines.slice(mark);
      expect(since.filter(isFailBatch).map(m => m.params.slice(0, 2)), 'the replaced batch fails').toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
      expect(since.filter(m => m.command === '761').map(shape), 'only the open batch ran').toEqual(['761 mb.rp3']);
      expect(await mdGet(c, 'mb.rp1')).toBeNull();
      expect(await mdGet(c, 'mb.rp2')).toBeNull();
      expect(await mdGet(c, 'mb.rp3')).toBe('3');
    }, 60000);

    it("the meter: a multiline charge does not hold the metadata meter (the kinds' clocks are apart)", async () => {
      // Both windows 20 s.  A multiline batch of 8 lines of about 340 bytes
      // (4 s each, 32 s) is admitted on an empty meter and leaves the
      // multiline clock past its window: a second multiline batch at once
      // is refused MULTILINE_COOLDOWN.  A metadata batch priced 16 s, sent
      // right after, is admitted: on one clock for both kinds, 32 + 16 > 20
      // would refuse it.
      await setting('MULTILINE_METER_WINDOW', '20');
      await setting('METADATA_BATCH_METER_WINDOW', '20');
      try {
        const { c, nick } = await accountClient(await freshAccount(), 'mbmk', { port: LAG_PORT, caps: ['draft/multiline'] });
        const texts = Array.from({ length: 8 }, (_, i) => `mk-${i} ${'t'.repeat(300)}`);
        const mlPrice = texts.reduce((n, t) => n + memberPrice(`@batch=m000000 PRIVMSG ${nick} :${t}`), 0);
        expect(mlPrice, 'the multiline batch costs more than its window').toBeGreaterThan(20);
        let mark = c.allParsedLines.length;
        sendMultiline(c, nick, texts);
        await sync(c);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'the multiline batch admitted').toEqual([]);
        expect(c.allParsedLines.slice(mark).some(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('mk-7 ')),
          'and delivered').toBe(true);
        // The multiline meter is past its window now.
        mark = c.allParsedLines.length;
        const again = sendMultiline(c, nick, ['mk-again']);
        const f = await c.waitForParsedLine(m => isFailBatch(m) && c.allParsedLines.indexOf(m) >= mark, 10000);
        expect(f.params.slice(0, 2), `${again}: ${f.raw}`).toEqual(['BATCH', 'MULTILINE_COOLDOWN']);
        // The metadata meter is not.
        const lines = ['mb.mk1', 'mb.mk2', 'mb.mk3', 'mb.mk4'].map(bigSet);
        expect(batchPrice(lines), "the metadata batch's price").toBe(16);
        mark = c.allParsedLines.length;
        const a = await runBatch(c, '*', lines);
        expect(a.set!.map(shape)).toEqual(['761 mb.mk1', '761 mb.mk2', '761 mb.mk3', '761 mb.mk4']);
        await sync(c);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'no FAIL BATCH for the metadata batch').toEqual([]);
      } finally {
        await reset('MULTILINE_METER_WINDOW');
        await reset('METADATA_BATCH_METER_WINDOW');
      }
    }, 90000);

    it('the meter: window 0 turns the meter off', async () => {
      await setting('METADATA_BATCH_METER_WINDOW', '0');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbma', { port: LAG_PORT });
        const batches = Array.from({ length: 4 }, (_, b) =>
          Array.from({ length: 100 }, (_, i) => `SET mb.w${i % 10} :${b}-${i}`));
        const total = batches.reduce((n, l) => n + batchPrice(l), 0);
        expect(total, 'more than the default window (600) allows in a row').toBeGreaterThan(600);
        const mark = c.allParsedLines.length;
        for (const [b, lines] of batches.entries()) {
          const a = await runBatch(c, '*', lines);
          expect(a.set!.filter(m => m.command === '761').length, `batch ${b + 1}`).toBe(100);
        }
        await sync(c);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
      } finally {
        await reset('METADATA_BATCH_METER_WINDOW');
      }
    }, 90000);

    it('the meter: a member carrying a tag other than batch fails the batch (a label, a +client tag, an unknown tag)', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbmb', { caps: ['message-tags'] });
      const variants = [
        { name: 'a label', tag: 'label=mlb' },
        { name: 'a +client tag', tag: '+example.com/x=1' },
        { name: 'an unknown tag', tag: 'foo=bar' },
      ];
      for (const [i, v] of variants.entries()) {
        const ref = newRef();
        const keys = [`mb.t${i}a`, `mb.t${i}b`, `mb.t${i}c`];
        const mark = c.allParsedLines.length;
        c.send(`@label=lbt${i} BATCH +${ref} ${CAP} *`);
        c.send(`@batch=${ref} METADATA * SET ${keys[0]} :1`);
        c.send(`@batch=${ref};${v.tag} METADATA * SET ${keys[1]} :2`);
        c.send(`@batch=${ref} METADATA * SET ${keys[2]} :3`);
        c.send(`BATCH -${ref}`);
        await sync(c);
        const since = c.allParsedLines.slice(mark);
        const fails = since.filter(isFailBatch);
        expect(fails.map(m => m.params.slice(0, 2)), `${v.name}: FAIL BATCH`).toEqual([['BATCH', 'METADATA_BATCH_INVALID']]);
        expect(fails[0].tags.label, `${v.name}: under the BATCH + label`).toBe(`lbt${i}`);
        expect(since.filter(m => m.command === 'BATCH' || m.command === '761').map(m => m.raw), `${v.name}: no member applied`).toEqual([]);
        if (v.tag.startsWith('label='))
          expect(since.filter(m => m.command === 'ACK').map(m => m.tags.label), "the member's own label: ACK").toEqual(['mlb']);
        for (const k of keys) expect(await mdGet(c, k), `${v.name}: ${k}`).toBeNull();
      }
    }, 60000);

    it("the meter: a label on the batch's BATCH - and on a dead line each draw one ACK (the batch's reply carries the BATCH + label)", async () => {
      const { c } = await accountClient(await freshAccount(), 'mbmc');
      const a = await runBatch(c, '*', ['SET mb.lq :1'], { label: 'lbp', closeLabel: 'lbq' });
      expect(a.first.tags.label, "the batch's reply: the BATCH + label").toBe('lbp');
      await sync(c);
      const later = c.allParsedLines.slice(c.allParsedLines.indexOf(a.first));
      expect(later.filter(m => m.command === 'ACK').map(m => m.tags.label), 'the BATCH - label: one ACK').toEqual(['lbq']);
      expect(later.filter(m => m.tags.label === 'lbp').length, 'lbp once').toBe(1);
      // A dead line: a METADATA line tagged with a reference no batch is open under.
      const mark = c.allParsedLines.length;
      c.send(`@label=lbd;batch=gone${uniqueId().slice(0, 4)} METADATA * SET mb.ld :x`);
      await sync(c);
      const since = c.allParsedLines.slice(mark);
      expect(since.filter(m => m.command === 'ACK').map(m => m.tags.label), 'the dead line: one ACK').toEqual(['lbd']);
      expect(since.filter(m => m.command === '761' || m.command === 'FAIL').map(m => m.raw), 'not run').toEqual([]);
      expect(await mdGet(c, 'mb.ld')).toBeNull();
    }, 60000);

    it('empty, unlabeled: BATCH + then BATCH - is answered by nothing', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbe');
      const ref = `e${uniqueId().slice(0, 6)}`;
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} ${CAP} *`);
      c.send(`BATCH -${ref}`);
      await sync(c);   // the PING after it is answered: anything for the batch came before
      const pong = c.allParsedLines.slice(mark).findIndex(m => m.command === 'PONG');
      expect(c.allParsedLines.slice(mark, mark + pong).map(m => m.raw), 'between BATCH - and the PONG').toEqual([]);
    }, 60000);
  });
});
