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
 * The batch ("Sent by clients", "Sent by servers", "Labeled response"): the
 * METADATA lines tagged with an open batch's reference are held until its
 * BATCH -, then applied in two passes -- every SET in the order sent, then
 * every SUB and UNSUB in the order sent -- each answered as it would be
 * alone at that point (today's draft/metadata-2 replies: 761, 766, 770, 771,
 * FAIL METADATA). The server sends no batch of the client's type: the answer
 * is an evilnet.github.io/metadata-batch-set batch with exactly one reply per
 * SET, when the batch held a SET, then an evilnet.github.io/metadata-batch-sub
 * batch with the replies of the SUBs and UNSUBs, when it held one; each has
 * the target as the replies name it as its one parameter (the client's nick
 * now for a self target, the channel), and every reply carries its batch's
 * tag. Unlabeled they are top-level and an empty batch is answered by
 * nothing; labeled, they are the labeled response to the client's BATCH +
 * (a labeled-response batch around them, the label on a lone batch's
 * BATCH +, an ACK for an empty batch). No batch of the client's type, and no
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
 * METADATA_BATCH_MAX_LINES / _MAX_BYTES / _INVALID_TARGET / _INVALID /
 * _COOLDOWN, or the client-batch framework's TIMEOUT and RATE_LIMIT_EXCEEDED
 * -- with nothing applied, no -set or -sub batch, and every later line tagged
 * with its reference ignored. An applied batch starts the metadata batch's
 * own cooldown (not multiline's, nor multiline's this one). Its own lines
 * escape per-line fake lag, and so do, after a batch fails, the METADATA
 * lines tagged with its reference -- up to its max-lines and max-bytes more
 * -- and its BATCH - once, when its opening got past the BATCH_RATE_LIMIT
 * block (an accepted batch that failed, an opening refused for the cooldown
 * or its target); the failure is priced instead as a cooldown
 * (failCooldownSeconds(): the later of what was left and the price of the
 * batch's bytes and those lines' from the failure). Lines past that bound,
 * those of a batch that ended, those behind a refusal before the count
 * (RATE_LIMIT_EXCEEDED), and every other line are charged.
 * The fake-lag cases run on port 6675 (class RequireSASL, the default fake
 * lag: 2 s + bytes/120 per line, a 10 s window, POSTREG_GRACE credit); the
 * rest on the default port, whose class has no fake lag. The settings these
 * cases change (BATCH_RATE_LIMIT, CLIENT_BATCH_TIMEOUT, the batch limits)
 * are put back in afterAll. The rate-limit case waits out a minute and the
 * timeout case waits for the server's periodic check: the file takes
 * several minutes.
 *
 * Also pinned: an opening with no target fails as a batch
 * (METADATA_BATCH_INVALID); a whole batch pipelined behind an opening the
 * cooldown refuses is ignored and its lines are not fake-lagged (the
 * cooldown grows by their price instead); a BATCH + tagged with the open
 * batch's reference fails it; a setter subscribed to its own keys gets one untagged METADATA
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
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import {
  MetadataBatchAnswer, awaitMetadataBatchAnswer, answerKinds, foreignAnswerBatches,
  METADATA_BATCH_SET, METADATA_BATCH_SUB,
} from '../helpers/metadata-batch-answer.js';

const CAP = 'evilnet.github.io/metadata-batch';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The metadata batch cooldown, as multiline prices a batch: (2 + 1 s per
 * 128 bytes) x METADATA_BATCH_COOLDOWN_DISCOUNT / 100, integer division
 * at both steps; the discount (default 50) is held to 0-100.  The one place
 * the file states the formula: every value a case pins or waits out comes
 * from here. */
const COOLDOWN_BASE = 2;
const COOLDOWN_BYTES_PER_SEC = 128;
const DEFAULT_DISCOUNT = 50;
function cooldownSeconds(bytes: number, discount: number = DEFAULT_DISCOUNT): number {
  const d = Math.max(0, Math.min(100, discount));
  return Math.floor(((COOLDOWN_BASE + Math.floor(bytes / COOLDOWN_BYTES_PER_SEC)) * d) / 100);
}

/** The price of a FAILED batch: the same formula at
 * METADATA_BATCH_FAIL_COOLDOWN_DISCOUNT (default 10), on the bytes the batch
 * held plus those of the lines sent behind it free, counted from the
 * failure; the cooldown becomes the later of what was left and that. */
const FAIL_DEFAULT_DISCOUNT = 10;
function failCooldownSeconds(bytes: number, discount: number = FAIL_DEFAULT_DISCOUNT): number {
  return cooldownSeconds(bytes, discount);
}

/** What @a lines ("SET k :v", ...) on @a target add to max-bytes: "METADATA"
 * plus 1 and the length of each parameter, the ':' before the last
 * parameter not counted. */
function countedBytes(lines: string[], target = '*'): number {
  return lines.reduce((n, l) => n + `METADATA ${target} ${l}`.replace(' :', ' ').length, 0);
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
  oper.send('RESET METADATA_BATCH_COOLDOWN_DISCOUNT');
  oper.send('RESET METADATA_BATCH_FAIL_COOLDOWN_DISCOUNT');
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

  it('mixed with SUB and UNSUB: the SET in the -set batch, the SUB and UNSUB after it in the -sub batch, in their order', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbm');
    const a = await runBatch(c, '*', ['SUB mb.a mb.b', 'SET mb.a :1', 'UNSUB mb.b']);
    expect(kinds(a), 'batches').toEqual([METADATA_BATCH_SET, METADATA_BATCH_SUB]);
    expect(a.set!.map(shape)).toEqual(['761 mb.a']);
    // SUB and UNSUB answer one 770/771 per key, as outside a batch, in the order sent.
    expect(a.sub!.map(shape)).toEqual(['770 mb.a', '770 mb.b', '771 mb.b']);
    const mark = c.allParsedLines.length;
    c.send('METADATA * SUBS');
    await sync(c);
    const subs = c.allParsedLines.slice(mark).filter(m => m.command === '772')
      .map(m => m.params[m.params.length - 1]);
    expect(subs, 'METADATA SUBS after the batch').toEqual(['mb.a']);
  }, 60000);

  it('unlabeled mixed batch: exactly two top-level batches, -set then -sub, each named by the nick; each reply in its own kind, in the order sent', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbt1');
    const a = await runBatch(c, '*', ['SUB mb.t1a $bad', 'SET $bad :x', 'SET mb.theme :dark', 'UNSUB mb.zz']);
    console.log(`[metadata-batch] mixed: ${a.all.slice(a.all.indexOf(a.first)).map(m => m.raw).join(' | ')}`);
    expect(kinds(a), 'two batches, in order').toEqual([METADATA_BATCH_SET, METADATA_BATCH_SUB]);
    for (const ch of a.children) {
      expect(ch.open.params.slice(1), `${ch.type}: BATCH +<id> <type> <nick>`).toEqual([ch.type, nick]);
      expect(ch.open.tags.batch, `${ch.type} BATCH +: top-level`).toBeUndefined();
      expect(ch.close?.tags.batch, `${ch.type} BATCH -: top-level`).toBeUndefined();
      expect(ch.open.tags.label, `${ch.type}: no label`).toBeUndefined();
    }
    // Between the first BATCH + and the last BATCH -: the two batches' lines only.
    const span = a.all.slice(a.all.indexOf(a.first), a.all.indexOf(a.last) + 1);
    expect(span.filter(m => !a.children.some(ch => ch.open === m || ch.close === m || ch.lines.includes(m)))
      .map(m => m.raw), 'nothing else among the answer\'s lines').toEqual([]);
    // One reply per SET, in SET order.
    expect(a.set!.map(shape)).toEqual(['FAIL METADATA KEY_INVALID $bad', '761 mb.theme']);
    // The SUB's key by key; UNSUB of a key not subscribed answers nothing.
    expect(a.sub!.map(shape)).toEqual(['770 mb.t1a', 'FAIL METADATA KEY_INVALID $bad']);
    for (const m of a.set!) expect(m.tags.batch, m.raw).toBe(a.children[0].id);
    for (const m of a.sub!) expect(m.tags.batch, m.raw).toBe(a.children[1].id);
    // In order: the -set batch ends before the -sub batch opens.
    expect(a.all.indexOf(a.children[0].close!)).toBeLessThan(a.all.indexOf(a.children[1].open));
  }, 60000);

  it('one SUB batch: one -sub batch, no -set batch', async () => {
    const { c } = await accountClient(await freshAccount(), 'mbt2');
    const a = await runBatch(c, '*', ['SUB mb.p1 mb.p2', 'UNSUB mb.p2']);
    expect(kinds(a)).toEqual([METADATA_BATCH_SUB]);
    expect(a.set).toBeNull();
    expect(a.sub!.map(shape)).toEqual(['770 mb.p1', '770 mb.p2', '771 mb.p2']);
  }, 60000);

  it('SUB k and SET k in one batch from a client not subscribed to k: the SET runs first -- 761 in -set, 770 in -sub, no notification of its own SET', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbt3');
    const ref = `r${uniqueId().slice(0, 6)}`;
    const mark = c.allParsedLines.length;
    c.send(`BATCH +${ref} ${CAP} *`);
    c.send(`@batch=${ref} METADATA * SUB mb.t3`);
    c.send(`@batch=${ref} METADATA * SET mb.t3 :v3`);
    c.send(`BATCH -${ref}`);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SET, METADATA_BATCH_SUB], 10000);
    expectAnswerShape(a, [METADATA_BATCH_SET, METADATA_BATCH_SUB], nick);
    await sync(c);
    await sleep(1000);   // a notification, if any, has arrived
    const notes = c.allParsedLines.slice(mark).filter(m => m.command === 'METADATA' && m.params[1] === 'mb.t3');
    console.log(`[metadata-batch] SUB k + SET k: ${c.allParsedLines.slice(mark).map(m => m.raw).join(' | ')}`);
    expect(notes.map(m => m.raw), 'METADATA notifications of mb.t3 to the setter').toEqual([]);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET, METADATA_BATCH_SUB]);
    expect(a.set!.map(shape)).toEqual(['761 mb.t3']);
    expect(a.sub!.map(shape)).toEqual(['770 mb.t3']);
    expect(a.direct.map(m => m.raw)).toEqual([]);
  }, 60000);

  it('UNSUB k and SET k in one batch from a client subscribed to k: the SET runs first, while still subscribed -- one notification, then 771', async () => {
    const { c, nick } = await accountClient(await freshAccount(), 'mbt5');
    c.send('METADATA * SUB mb.t5');
    await c.waitForParsedLine(m => m.command === '770' && m.params[m.params.length - 1] === 'mb.t5', 10000);
    const mark = c.allParsedLines.length;
    const a = await runBatch(c, '*', ['UNSUB mb.t5', 'SET mb.t5 :v5']);
    await sync(c);
    await sleep(1000);
    const notes = c.allParsedLines.slice(mark).filter(m => m.command === 'METADATA' && m.params[1] === 'mb.t5');
    console.log(`[metadata-batch] UNSUB k + SET k: ${c.allParsedLines.slice(mark).map(m => m.raw).join(' | ')}`);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET, METADATA_BATCH_SUB]);
    expect(a.set!.map(shape)).toEqual(['761 mb.t5']);
    expect(a.sub!.map(shape)).toEqual(['771 mb.t5']);
    expect(notes.map(m => [m.params[0].toLowerCase(), m.params[m.params.length - 1], m.tags.batch]),
      'one untagged notification of the own SET').toEqual([[nick.toLowerCase(), 'v5', undefined]]);
  }, 60000);

  it('a labeled mixed batch: a labeled-response batch carrying the label, the -set and -sub batches nested in it; the label nowhere else', async () => {
    const { c } = await accountClient(await freshAccount(), 'mbt4');
    const a = await runBatch(c, '*', ['SUB mb.l4', 'SET mb.l4 :x', 'SET $bad :y'], { label: 'lb4' });
    expect(a.frame, 'the labeled response').toBeDefined();
    expect(a.frame!.type).toBe('labeled-response');
    expect(a.frame!.label).toBe('lb4');
    expect(kinds(a)).toEqual([METADATA_BATCH_SET, METADATA_BATCH_SUB]);
    for (const ch of a.children) expect(ch.open.tags.batch, `${ch.type}: nested in it`).toBe(a.frame!.id);
    expect(a.set!.map(shape)).toEqual(['761 mb.l4', 'FAIL METADATA KEY_INVALID $bad']);
    expect(a.sub!.map(shape)).toEqual(['770 mb.l4']);
    expect([...a.children.flatMap(ch => [ch.open, ch.close!]), ...a.replies, a.frame!.close!]
      .filter(m => m.tags.label !== undefined).map(m => m.raw), 'labels besides the BATCH +').toEqual([]);
    await sync(c);
    const later = c.allParsedLines.slice(c.allParsedLines.indexOf(a.first));
    expect(later.filter(m => m.command === 'ACK').map(m => m.raw), 'no ACK').toEqual([]);
    expect(later.filter(m => m.tags.label === 'lb4').length, 'lb4 once').toBe(1);
  }, 60000);

  it('nothing happens before BATCH -: another connection of the account sees the key only after', async () => {
    const acct = await freshAccount();
    const one = await accountClient(acct, 'mbn');
    const two = await accountClient(acct, 'mbo');
    let before: string | null | undefined;
    await runBatch(one.c, '*', ['SET mb.n :later'], {
      beforeClose: async () => {
        await sync(one.c);   // the SET line has been read by the server
        before = await mdGet(two.c, 'mb.n');
      },
    });
    expect(before, 'GET while the batch is open').toBeNull();
    expect(await mdGet(two.c, 'mb.n'), 'GET after the close').toBe('later');
  }, 60000);

  it('a labeled SET-only batch: the lone -set batch carries the label on its own BATCH + (no labeled-response batch); one on BATCH - is ignored', async () => {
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
    expect(later.filter(m => m.command === 'ACK').map(m => m.raw), 'no ACK').toEqual([]);
    expect(later.filter(m => m.tags.label === 'lby').map(m => m.raw), 'the BATCH - label').toEqual([]);
    expect(later.filter(m => m.tags.label === 'lbx').length, 'lbx once').toBe(1);
    // Nothing went out between the BATCH + sent and the answer, not even an ACK.
    expect(a.all.slice(0, a.all.indexOf(a.first)).map(m => m.raw)).toEqual([]);
  }, 60000);

  it('channel target: SETs on a channel the client ops, answered in a -set batch named by the channel', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbc');
    const chan = uniqueChannel('mbc');
    c.send(`JOIN ${chan}`);
    await c.waitForNumeric('366', 10000);
    const a = await runBatch(c, chan, ['SET mb.c1 :one', 'SET mb.c2 :two']);
    expect(a.setChild!.open.params.slice(1)).toEqual([METADATA_BATCH_SET, chan]);
    expect(kinds(a)).toEqual([METADATA_BATCH_SET]);
    expect(a.set!.map(shape)).toEqual(['761 mb.c1', '761 mb.c2']);
    expect(a.set!.map(m => m.params[1].toLowerCase())).toEqual([chan.toLowerCase(), chan.toLowerCase()]);
  }, 60000);

  it('channel spelled differently: the -set batch is named as BATCH + spelled the channel, each 761 as its own line spelled it (a pin: the server already does this)', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbs');
    const chan = uniqueChannel('mbs').toLowerCase();
    const opened = `#${chan.slice(1).toUpperCase()}`;
    expect(opened, 'two spellings').not.toBe(chan);
    c.send(`JOIN ${chan}`);
    await c.waitForNumeric('366', 10000);
    const ref = `s${uniqueId().slice(0, 6)}`;
    const mark = c.allParsedLines.length;
    c.send(`BATCH +${ref} ${CAP} ${opened}`);
    c.send(`@batch=${ref} METADATA ${chan} SET mb.sp :1`);
    c.send(`BATCH -${ref}`);
    const a = await awaitMetadataBatchAnswer(c, mark, [METADATA_BATCH_SET], 10000);
    expectAnswerShape(a, [METADATA_BATCH_SET], opened);
    expect(a.setChild!.open.params.slice(1), 'the batch parameter: the BATCH + spelling').toEqual([METADATA_BATCH_SET, opened]);
    expect(a.set!.map(shape)).toEqual(['761 mb.sp']);
    expect(a.set![0].params[1], 'the reply: its own line\'s spelling').toBe(chan);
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

  it('a nick change cannot redirect a batch on the own nick: an oper renames, another client takes the old nick, the key lands on the oper', async () => {
    const op = await accountClient(await freshAccount(), 'mbno');
    op.c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.c.waitForNumeric('381', 20000);
    const oldNick = op.nick;
    const newNick = uniqueNick('mbnn');
    const ref = `n${uniqueId().slice(0, 6)}`;
    const mark = op.c.allParsedLines.length;
    op.c.send(`BATCH +${ref} ${CAP} ${oldNick}`);
    op.c.send(`@batch=${ref} METADATA ${oldNick} SET mb.self :mine`);
    op.c.send(`NICK ${newNick}`);   // untagged, while the batch is open
    const renamed = await op.c.waitForParsedLine(m => m.command === 'NICK' && (m.params[0] ?? '').toLowerCase() === newNick.toLowerCase(), 10000);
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
    c.send(`NICK ${newNick}`);
    const renamed = await c.waitForParsedLine(m => m.command === 'NICK' && (m.params[0] ?? '').toLowerCase() === newNick.toLowerCase(), 10000);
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

  /* ---------------------------------------------------------------- */
  /* Failures as a whole, the cooldown, the timeout and flood cost     */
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

    /** BATCH -<ref> of a failed batch: nothing at all comes back for it.
     * A client with draft/multiline in use (@a multiline) gets what
     * multiline answers the end of a batch that is not open, FAIL BATCH
     * NO_ACTIVE_BATCH, and nothing else. */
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

    it("multiline control: a failed multiline batch's BATCH - still gets FAIL BATCH NO_ACTIVE_BATCH", async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfz', { caps: ['draft/multiline'] });
      const ref = `m${uniqueId().slice(0, 6)}`;
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${ref} draft/multiline ${nick}`);
      c.send(`@batch=${ref} PRIVMSG ${nick} :mbz-a`);
      c.send(`@batch=${ref} NOTICE ${nick} :mbz-b`);   // mixed: the batch fails
      c.send(`BATCH -${ref}`);
      await sync(c);
      const fails = c.allParsedLines.slice(mark).filter(isFailBatch);
      expect(fails.map(m => m.params[1])).toEqual(['MULTILINE_INVALID', 'NO_ACTIVE_BATCH']);
      expect(fails[1].params[2]).toBe(ref);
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

    it('SUB in a channel batch fails it with METADATA_BATCH_INVALID_TARGET', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfs');
      const chan = uniqueChannel('mbs');
      c.send(`JOIN ${chan}`);
      await c.waitForNumeric('366', 10000);
      const ref = openWith(c, chan, [`METADATA ${chan} SET mb.s1 :1`, `METADATA ${chan} SUB mb.s2`]);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 4)).toEqual(['BATCH', 'METADATA_BATCH_INVALID_TARGET', chan, chan]);
      await closeAnswersNothing(c, ref);
    }, 60000);

    it('a foreign line: METADATA * CLEAR fails it with METADATA_BATCH_INVALID; nothing applied, later lines ignored; the failure price of its 44 bytes is 0 s', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbff');
      const ref = openWith(c, '*', ['METADATA * SET mb.f1 :1', 'METADATA * CLEAR', 'METADATA * SET mb.f2 :2']);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      expect(f.params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      await closeAnswersNothing(c, ref);
      expect(await mdGet(c, 'mb.f1'), 'a line before the failure').toBeNull();
      expect(await mdGet(c, 'mb.f2'), 'a line after the failure, ignored').toBeNull();
      // The failure is priced on the bytes the batch held (SET mb.f1) and
      // those of the line taken free after it (SET mb.f2): 44 bytes, 0 s at
      // the default failure discount -- the next one opens at once.
      const held = countedBytes(['SET mb.f1 :1', 'SET mb.f2 :2']);
      expect(held, 'held + taken free').toBe(44);
      expect(failCooldownSeconds(held), '(2 + 0) x 10 / 100').toBe(0);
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

    it('a target that is not *, the own nick or a valid channel name fails the open with METADATA_BATCH_INVALID', async () => {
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

    /** @a n SET lines of 280-byte values on @a key plus the line's number,
     * each counting 8 + 2 + 4 + (1 + 6) + 281 = 301 bytes. */
    function pricedLines(n: number, key: string): string[] {
      return Array.from({ length: n }, (_, i) => `SET ${key}${i} :${String(i).repeat(280)}`);
    }

    /** A batch of @a lines is applied, then an opening is refused: the
     * seconds that FAIL BATCH METADATA_BATCH_COOLDOWN reports. */
    async function refusedSeconds(c: RawSocketClient, lines: string[]): Promise<number> {
      await runBatch(c, '*', lines);
      const mark = c.allParsedLines.length;
      c.send(`BATCH +${newRef()} ${CAP} *`);
      const f = await c.waitForParsedLine(m => isFailBatch(m) && c.allParsedLines.indexOf(m) >= mark, 10000);
      expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
      return Number(f.params[2]);
    }

    it('the price of a known batch at the default discount: 1204 counted bytes start a 5 s cooldown, and FAIL BATCH METADATA_BATCH_COOLDOWN reports what is left of it', async () => {
      const lines = pricedLines(4, 'mb.p');
      const bytes = countedBytes(lines);
      expect(bytes).toBe(1204);
      expect(cooldownSeconds(bytes), '(2 + 9) x 50 / 100').toBe(5);
      expect(await getFeature(oper, 'METADATA_BATCH_COOLDOWN_DISCOUNT'), 'the default discount').toBe('50');
      const { c } = await accountClient(await freshAccount(), 'mbpr');
      const n = await refusedSeconds(c, lines);
      expect(n, 'seconds left, at most the price').toBeLessThanOrEqual(5);
      expect(n, 'seconds left, at least the price less the time it took').toBeGreaterThanOrEqual(3);
    }, 60000);

    it('the discount setting: 100 doubles the cooldown a given batch starts; back at the default it is the default again; 0 starts none', async () => {
      const lines = pricedLines(4, 'mb.p');
      const bytes = countedBytes(lines);
      try {
        await setting('METADATA_BATCH_COOLDOWN_DISCOUNT', '100');
        const full = await refusedSeconds((await accountClient(await freshAccount(), 'mbd1')).c, lines);
        expect(cooldownSeconds(bytes, 100), '(2 + 9) x 100 / 100').toBe(11);
        expect(full, 'at 100').toBeGreaterThanOrEqual(9);
        expect(full, 'at 100').toBeLessThanOrEqual(11);
        await setting('METADATA_BATCH_COOLDOWN_DISCOUNT', '0');
        const { c } = await accountClient(await freshAccount(), 'mbd0');
        await runBatch(c, '*', lines);
        const again = await runBatch(c, '*', ['SET mb.p9 :9']);   // opens at once: no cooldown at 0
        expect(again.set!.map(shape)).toEqual(['761 mb.p9']);
      } finally {
        await reset('METADATA_BATCH_COOLDOWN_DISCOUNT');
      }
      expect(await getFeature(oper, 'METADATA_BATCH_COOLDOWN_DISCOUNT'), 'back at the default').toBe('50');
      const back = await refusedSeconds((await accountClient(await freshAccount(), 'mbd2')).c, lines);
      expect(back, 'at the default again').toBeLessThanOrEqual(cooldownSeconds(bytes));
      expect(back, 'at the default again: half of what 100 gave').toBeGreaterThanOrEqual(cooldownSeconds(bytes) - 2);
    }, 120000);

    it('empty, unlabeled: BATCH + then BATCH - is answered by nothing; it is still processed and charged (its cooldown is seen)', async () => {
      // An empty batch costs (2 + 0) x discount / 100: 1 s at the default, a
      // value on a whole-second clock that a PING fence can outlast.  At 100
      // it is 2 s, and what FAIL reports must be within the formula's.
      try {
        await setting('METADATA_BATCH_COOLDOWN_DISCOUNT', '100');
        expect(await getFeature(oper, 'METADATA_BATCH_COOLDOWN_DISCOUNT'), 'the discount is set').toBe('100');
        const acct = await freshAccount();
        const { c } = await accountClient(acct, 'mbe');
        const ref = `e${uniqueId().slice(0, 6)}`;
        const mark = c.allParsedLines.length;
        c.send(`BATCH +${ref} ${CAP} *`);
        c.send(`BATCH -${ref}`);
        await sync(c);   // the PING after it is answered: anything for the batch came before
        const pong = c.allParsedLines.slice(mark).findIndex(m => m.command === 'PONG');
        expect(c.allParsedLines.slice(mark, mark + pong).map(m => m.raw), 'between BATCH - and the PONG').toEqual([]);
        // Processed: the metadata batch cooldown has started.
        c.send(`BATCH +${ref}x ${CAP} *`);
        const f = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
        const n = Number(f.params[2]);
        expect(cooldownSeconds(0, 100), '2 x 100 / 100').toBe(2);
        expect(n >= 1 && n <= cooldownSeconds(0, 100), `seconds: ${f.params[2]}`).toBe(true);
        expect(cooldownSeconds(0), 'at the default').toBe(1);
      } finally {
        await reset('METADATA_BATCH_COOLDOWN_DISCOUNT');
      }
    }, 60000);

    it('cooldown: an applied batch refuses the next for n s (METADATA_BATCH_COOLDOWN n); a multiline batch is accepted meanwhile', async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfc', { caps: ['draft/multiline'] });
      // A batch big enough that its cooldown is several seconds at the
      // default discount, so the refusal does not depend on the clock tick.
      const lines = pricedLines(4, 'mb.c1');
      const total = cooldownSeconds(countedBytes(lines));
      expect(total, 'the formula for this batch').toBeGreaterThanOrEqual(4);
      await runBatch(c, '*', lines);
      const ref = newRef();
      c.send(`BATCH +${ref} ${CAP} *`);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
      const n = Number(f.params[2]);
      expect(Number.isInteger(n) && n >= total - 2 && n <= total, `seconds: ${f.params[2]}, the batch's cooldown ${total}`).toBe(true);
      c.send(`@batch=${ref} METADATA * SET mb.c2 :x`);   // ignored: the refused batch is dead
      await closeAnswersNothing(c, ref, true);
      // A multiline batch at that moment: the metadata cooldown is not multiline's.
      const mark = c.allParsedLines.length;
      sendMultiline(c, nick, ['mbc-hello']);
      await c.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'mbc-hello', 10000);
      await sync(c);
      expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw)).toEqual([]);
      expect(await mdGet(c, 'mb.c2')).toBeNull();
      // After n seconds a metadata batch is accepted.
      await sleep(n * 1000 + 1100);
      const a = await runBatch(c, '*', ['SET mb.c3 :3']);
      expect(a.set!.map(shape)).toEqual(['761 mb.c3']);
    }, 60000);

    it('cooldown, the other way: during a multiline cooldown a metadata batch is accepted, and the multiline cooldown still runs', async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfm', { caps: ['draft/multiline'] });
      // 20 lines of 200 bytes: a multiline cooldown of about 16 s.
      sendMultiline(c, nick, Array.from({ length: 20 }, (_, i) => `mbm${i}-${'x'.repeat(200)}`));
      await c.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('mbm19-'), 10000);
      const a = await runBatch(c, '*', ['SET mb.m1 :1']);
      expect(a.set!.map(shape)).toEqual(['761 mb.m1']);
      // The multiline meter judges a batch at its BATCH -, never at its
      // BATCH + (and this port's class has no fake lag: no price, no
      // refusal): the opening is not refused.
      const mlMark = c.allParsedLines.length;
      c.send(`BATCH +m${uniqueId().slice(0, 6)} draft/multiline ${nick}`);
      await sync(c);
      expect(c.allParsedLines.slice(mlMark).filter(isFailBatch).map(m => m.raw)).toEqual([]);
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

    it("replaced: opening s2 discards s1; closing s2 applies only s2's line", async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfr');
      const s1 = openWith(c, '*', ['METADATA * SET mb.r1 :1']);
      const a = await runBatch(c, '*', ['SET mb.r2 :2']);
      expect(a.set!.map(shape)).toEqual(['761 mb.r2']);
      await closeAnswersNothing(c, s1);
      expect(await mdGet(c, 'mb.r1')).toBeNull();
      expect(await mdGet(c, 'mb.r2')).toBe('2');
    }, 60000);

    /* Each failure here holds no bytes and has none taken free after it
     * (the CLEAR that fails the batch is not held, and BATCH - adds
     * nothing): failCooldownSeconds(0) is 0, so the failures start no
     * cooldown. */
    it('failing batches are bounded: with BATCH_RATE_LIMIT 3 the fourth open in the minute is refused; the failures, of 0 bytes, start no cooldown', async () => {
      await setting('BATCH_RATE_LIMIT', '3');
      try {
        expect(failCooldownSeconds(0), 'a failure of 0 bytes').toBe(0);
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

    it('lines after a failure are taken free: ignored, and not held back by fake lag as 20 commands would be', async () => {
      const acct = await freshAccount();
      const { c } = await accountClient(acct, 'mbfa', { port: LAG_PORT });
      const other = await accountClient(acct, 'mbfb');   // the same account, without fake lag
      const ref = openWith(c, '*', ['METADATA * CLEAR']);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      const keys = Array.from({ length: 20 }, (_, i) => `mb.a${i}`);
      for (const k of keys) c.send(`@batch=${ref} METADATA * SET ${k} :x`);
      const token = `mbl${uniqueId().slice(0, 6)}`;
      c.send(`PING :${token}`);
      // 20 charged lines are about 40 s of fake lag (the "past the bound"
      // case below sees it); inside the failed batch's window they cost none.
      await c.waitForLine(new RegExp(`PONG .*${token}`), 3000);
      for (const k of [keys[0], keys[10], keys[19]]) expect(await mdGet(other.c, k), k).toBeNull();
    }, 60000);

    /* A client cannot know the cooldown an applied batch starts (at least
     * 2 s) except by being refused.  One that sends its next batch whole --
     * BATCH +, its lines, BATCH - -- is refused at BATCH +.  Its lines are
     * then ignored, never applied, and -- inside the failed batch's window
     * (up to max-lines and max-bytes more after the failure, and its
     * BATCH - once) -- not charged fake lag one by one: charged, a full
     * batch of 100 lines would hold the connection back for 200 s or more
     * (2 s a line on this class, less its 10 s allowance), or end it with
     * "Excess Flood".  The failure is priced instead as the metadata batch
     * cooldown (failCooldownSeconds()).  Pinned on the fake-lagged class. */

    /** @a n SET lines of 120-byte values, each counting
     * 8 + 2 + 4 + (1 + 6) + 121 = 142 bytes. */
    function pipelinedLines(n: number, key: string): string[] {
      return Array.from({ length: n }, (_, i) => `SET ${key}${String(i).padStart(2, '0')} :${'q'.repeat(120)}`);
    }

    /** A first batch, applied: 1204 bytes, a 5 s cooldown at the default
     * discount, so the next opening certainly falls inside it. */
    async function startCooldown(c: RawSocketClient): Promise<number> {
      const first = pricedLines(4, 'mb.w');
      const a = await runBatch(c, '*', first);
      expect(a.set!.filter(m => m.command === '761').length, 'the first batch applied').toBe(4);
      return cooldownSeconds(countedBytes(first));
    }

    /** BATCH +<ref>, then @a lines tagged with it, then BATCH -<ref> and a
     * PING, all at once; the FAIL BATCH that answers the opening and how many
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

    it('(1) a full batch of 100 lines pipelined behind an opening refused METADATA_BATCH_COOLDOWN: one FAIL BATCH, nothing set, and a PING after it answered within 5 s', async () => {
      const acct = await freshAccount();
      const { c } = await accountClient(acct, 'mbpl', { port: LAG_PORT });
      const other = await accountClient(acct, 'mbpm');   // the same account, without fake lag
      const left = await startCooldown(c);
      const lines = pipelinedLines(100, 'mb.q');
      // What fake lag would have cost, a true lower bound: at least the
      // class's 2 s minimum a line (each of these lines is charged 2 + 134/120
      // = 3 s), less the 10 s a connection may run ahead and the 20 s
      // POSTREG_GRACE credit a new registration starts with (the bed sets no
      // FAKELAG_POOL to borrow from): 100 x 2 - 10 - 20 = 170 s.
      const POSTREG_GRACE = 20;
      const wouldCost = lines.length * 2 - 10 - POSTREG_GRACE;
      const { f, pongMs, mark } = await pipelineBehind(c, lines, 5000);
      expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
      expect(Number(f.params[2]), `seconds: ${f.params[2]}`).toBeLessThanOrEqual(left);
      expect(Number(f.params[2]), `seconds: ${f.params[2]}, at least the first batch's ${left} s less the time it took`).toBeGreaterThanOrEqual(left - 3);
      console.log(`[metadata-batch] 100 lines behind a refused open: the PING after them answered after `
        + `${pongMs === null ? '> 5000' : pongMs} ms (charged one by one: at least ${wouldCost} s)`);
      expect(pongMs, `PONG within 5 s (charged one by one, fake lag would have cost at least ${wouldCost} s: `
        + `${lines.length} lines x 2 s minimum - 10 s window - ${POSTREG_GRACE} s POSTREG_GRACE)`).not.toBeNull();
      const after = c.allParsedLines.slice(mark);
      expect(after.filter(isFailBatch).map(m => m.raw), 'FAIL BATCH lines').toHaveLength(1);
      expect(after.filter(m => m.command === 'BATCH' || m.command === '761' || m.command === 'ERROR').map(m => m.raw)).toEqual([]);
      for (const k of ['mb.q00', 'mb.q50', 'mb.q99']) expect(await mdGet(other.c, k), k).toBeNull();
    }, 90000);

    it('(2) after them the cooldown is the later of what was left and their failure price from the failure; a batch opened when it ends is accepted', async () => {
      expect(await getFeature(oper, 'METADATA_BATCH_FAIL_COOLDOWN_DISCOUNT'), 'the default failure discount').toBe(String(FAIL_DEFAULT_DISCOUNT));
      const { c } = await accountClient(await freshAccount(), 'mbpk', { port: LAG_PORT });
      const left = await startCooldown(c);
      const lines = pipelinedLines(100, 'mb.k');
      const bytes = countedBytes(lines);
      expect(bytes, '100 lines of 142 bytes').toBe(14200);
      const price = failCooldownSeconds(bytes);
      expect(price, '(2 + 110) x 10 / 100').toBe(11);
      expect(left, 'what the applied batch left: (2 + 9) x 50 / 100').toBe(5);
      const failedAt = Date.now();
      const { f, pongMs } = await pipelineBehind(c, lines, 5000);
      expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
      const before = Number(f.params[2]);
      expect(pongMs, 'the lines were not fake-lagged').not.toBeNull();
      // The next opening reports the later of the two: the price, from the failure.
      c.send(`BATCH +${newRef()} ${CAP} *`);
      const g = await c.waitForParsedLine(m => isFailBatch(m) && m !== f, 10000);
      expect(g.params.slice(0, 2), g.raw).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
      const n = Number(g.params[2]);
      const elapsed = Math.ceil((Date.now() - failedAt) / 1000);
      const want = Math.max(before, price);
      console.log(`[metadata-batch] cooldown before the pipelined lines ${before} s, failure price ${price} s, reported after ${elapsed} s: ${n} s`);
      // The failure price is the larger of the two (from the helpers, so no
      // clock is raced); what is reported is the price counted from the
      // failure, never more than the larger of the two.
      expect(price, `the failure price ${price} s is longer than what the applied batch left (${before} s)`).toBeGreaterThan(before);
      expect(n, `at most max(${before}, ${price})`).toBeLessThanOrEqual(want);
      expect(n, `at least the price less the time since the failure (${elapsed} s)`).toBeGreaterThanOrEqual(price - elapsed - 1);
      await sleep(n * 1000 + 1100);
      const a = await runBatch(c, '*', ['SET mb.k :after']);
      expect(a.set!.map(shape)).toEqual(['761 mb.k']);
    }, 90000);

    it('(3) a batch that fails mid-way (METADATA_BATCH_MAX_LINES 50 of 100 pipelined): the lines after the failure are not fake-lagged; nothing is set', async () => {
      await setting('METADATA_BATCH_MAX_LINES', '50');
      try {
        const acct = await freshAccount();
        const { c } = await accountClient(acct, 'mbpf', { port: LAG_PORT });
        const other = await accountClient(acct, 'mbpg');
        const lines = Array.from({ length: 100 }, (_, i) => `SET mb.h${i} :x`);
        const { f, pongMs, mark } = await pipelineBehind(c, lines, 5000);
        expect(f.params.slice(0, 3), f.raw).toEqual(['BATCH', 'METADATA_BATCH_MAX_LINES', '50']);
        expect(pongMs, 'PONG within 5 s: the 49 lines after the failure were not charged (about 98 s if they were)').not.toBeNull();
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw), 'FAIL BATCH lines').toHaveLength(1);
        for (const k of ['mb.h0', 'mb.h49', 'mb.h50', 'mb.h99']) expect(await mdGet(other.c, k), k).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 90000);

    it('(4) the bound: lines with a failed reference past max-lines more after the failure ARE fake-lagged (METADATA_BATCH_MAX_LINES 5)', async () => {
      await setting('METADATA_BATCH_MAX_LINES', '5');
      try {
        const acct = await freshAccount();
        const { c } = await accountClient(acct, 'mbpb', { port: LAG_PORT });
        const other = await accountClient(acct, 'mbpc');
        // 5 held, the 6th fails the batch, 5 more free, then 20 past the bound.
        const lines = Array.from({ length: 6 + 5 + 20 }, (_, i) => `SET mb.b${i} :x`);
        const { f, pongMs } = await pipelineBehind(c, lines, 3000);
        expect(f.params.slice(0, 3), f.raw).toEqual(['BATCH', 'METADATA_BATCH_MAX_LINES', '5']);
        expect(pongMs, 'no PONG within 3 s: the 20 lines past the bound were charged').toBeNull();
        const token = `mbpb${uniqueId().slice(0, 6)}`;
        c.send(`PING :${token}`);
        await c.waitForLine(new RegExp(`PONG .*${token}`), 90000);
        for (const k of ['mb.b0', 'mb.b10', 'mb.b30']) expect(await mdGet(other.c, k), k).toBeNull();
      } finally {
        await reset('METADATA_BATCH_MAX_LINES');
      }
    }, 150000);

    it('(5) lines tagged with the reference of a batch that ENDED and was applied are charged as ordinary lines (and ignored)', async () => {
      const acct = await freshAccount();
      const { c } = await accountClient(acct, 'mbpe', { port: LAG_PORT });
      const other = await accountClient(acct, 'mbpd');
      const ref = newRef();
      c.send(`BATCH +${ref} ${CAP} *`);
      c.send(`@batch=${ref} METADATA * SET mb.e :applied`);
      c.send(`BATCH -${ref}`);
      await c.waitForParsedLine(m => m.command === '761' && m.params[2] === 'mb.e', 10000);
      const token = `mbpe${uniqueId().slice(0, 6)}`;
      for (let i = 0; i < 20; i++) c.send(`@batch=${ref} METADATA * SET mb.e${i} :x`);
      c.send(`PING :${token}`);
      let early: string | null = null;
      try { early = await c.waitForLine(new RegExp(`PONG .*${token}`), 3000); } catch { /* held back */ }
      expect(early, 'no PONG within 3 s: the 20 lines of an ended batch were charged').toBeNull();
      await c.waitForLine(new RegExp(`PONG .*${token}`), 90000);
      expect(await mdGet(other.c, 'mb.e'), 'the batch itself').toBe('applied');
      for (const k of ['mb.e0', 'mb.e19']) expect(await mdGet(other.c, k), k).toBeNull();
    }, 150000);

    it('(6) METADATA_BATCH_FAIL_COOLDOWN_DISCOUNT 0: no cooldown after a failed batch with lines behind it; the lines still not fake-lagged', async () => {
      const lines = pipelinedLines(60, 'mb.z');
      expect(countedBytes(lines), '60 lines of 142 bytes').toBe(8520);
      expect(failCooldownSeconds(countedBytes(lines)), 'at the default: (2 + 66) x 10 / 100').toBe(6);
      expect(failCooldownSeconds(countedBytes(lines), 0), 'at 0').toBe(0);
      await setting('METADATA_BATCH_FAIL_COOLDOWN_DISCOUNT', '0');
      try {
        const { c } = await accountClient(await freshAccount(), 'mbpz', { port: LAG_PORT });
        // A batch that fails at its first line (a CLEAR), the 60 lines behind it.
        const { f, pongMs } = await pipelineBehind(c, ['CLEAR', ...lines], 5000);
        expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
        expect(pongMs, 'PONG within 5 s: the lines were not charged').not.toBeNull();
        const a = await runBatch(c, '*', ['SET mb.z :next']);   // opens at once: no cooldown
        expect(a.set!.map(shape)).toEqual(['761 mb.z']);
      } finally {
        await reset('METADATA_BATCH_FAIL_COOLDOWN_DISCOUNT');
      }
    }, 90000);

    it('a refusal before the BATCH_RATE_LIMIT count (RATE_LIMIT_EXCEEDED) still charges the lines behind it as ordinary lines', async () => {
      await setting('BATCH_RATE_LIMIT', '1');
      try {
        const acct = await freshAccount();
        const { c } = await accountClient(acct, 'mbpr', { port: LAG_PORT });
        const other = await accountClient(acct, 'mbps');
        await runBatch(c, '*', ['SET mb.rl0 :0']);   // the one batch of the minute
        const lines = Array.from({ length: 20 }, (_, i) => `SET mb.rl${i + 1} :x`);
        const { f, pongMs } = await pipelineBehind(c, lines, 3000);
        expect(f.params.slice(0, 2), f.raw).toEqual(['BATCH', 'RATE_LIMIT_EXCEEDED']);
        expect(pongMs, 'no PONG within 3 s: the 20 lines were charged').toBeNull();
        const token = `mbpr${uniqueId().slice(0, 6)}`;
        c.send(`PING :${token}`);
        await c.waitForLine(new RegExp(`PONG .*${token}`), 90000);
        for (const k of ['mb.rl1', 'mb.rl20']) expect(await mdGet(other.c, k), k).toBeNull();
      } finally {
        await reset('BATCH_RATE_LIMIT');
      }
    }, 150000);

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

    it('flood: on a fake-lagged class a batch of 100 SETs is answered within 5 s of its close; five in a row, each after the cooldown of the one before, within four cooldowns and five answers', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfd', { port: LAG_PORT });
      const lines = Array.from({ length: 100 }, (_, i) => `SET mb.d${i % 10} :v${i}`);
      // What this case proves is not the price: the discount is lowered so
      // that the waits between the five batches are short (at the default
      // they would be cooldownSeconds(bytes) of about 10 s each).
      const discount = 10;
      const cooldown = cooldownSeconds(countedBytes(lines), discount);
      expect(cooldown, 'a cooldown to wait out at this discount').toBeGreaterThanOrEqual(1);
      try {
        await setting('METADATA_BATCH_COOLDOWN_DISCOUNT', String(discount));
        const start = Date.now();
        for (let i = 0; i < 5; i++) {
          let closed = 0;
          const a = await runBatch(c, '*', lines, { beforeClose: async () => { closed = Date.now(); } });
          expect(Date.now() - closed, `batch ${i + 1}: answered within 5 s of its close`).toBeLessThanOrEqual(5000);
          expect(a.set!.filter(m => m.command === '761').length, `batch ${i + 1}`).toBe(100);
          if (i < 4) await sleep(cooldown * 1000 + 1100);
        }
        // Four waits of cooldown + 1.1 s, five answers of at most 5 s, and 5 s of slack.
        expect(Date.now() - start, 'five batches').toBeLessThanOrEqual(4 * (cooldown * 1000 + 1100) + 5 * 5000 + 5000);
      } finally {
        await reset('METADATA_BATCH_COOLDOWN_DISCOUNT');
      }
    }, 120000);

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
  });
});
