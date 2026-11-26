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
 *
 * Runtime settings changes are put back in afterAll.
 *
 * The batch ("Sent by clients", "Sent by servers", "Labeled response"): the
 * METADATA lines tagged with an open batch's reference are held until its
 * BATCH -, then applied in the order sent, each answered as it would be
 * alone (today's draft/metadata-2 replies: 761, 766, 770, 771, FAIL
 * METADATA), inside one answering batch of the same type whose parameter is
 * the client's target. Each case logs in a fresh Keycloak account, so its
 * keys start empty; the accounts are deleted in afterAll.
 *
 * Failures and cost ("Errors", "Server implementation considerations",
 * "Security considerations"): a batch fails as a whole -- FAIL BATCH
 * METADATA_BATCH_MAX_LINES / _MAX_BYTES / _INVALID_TARGET / _INVALID /
 * _COOLDOWN, or the client-batch framework's TIMEOUT and RATE_LIMIT_EXCEEDED
 * -- with nothing applied, no answering batch, and every later line tagged
 * with its reference ignored. An applied batch starts the metadata batch's
 * own cooldown (not multiline's, nor multiline's this one); a failed one
 * starts none. Its own lines escape per-line fake lag; nothing else does.
 * The fake-lag cases run on port 6675 (class RequireSASL, the default fake
 * lag: 2 s + bytes/120 per line, a 10 s window, POSTREG_GRACE credit); the
 * rest on the default port, whose class has no fake lag. The settings these
 * cases change (BATCH_RATE_LIMIT, CLIENT_BATCH_TIMEOUT, the batch limits)
 * are put back in afterAll. The rate-limit case waits out a minute and the
 * timeout case waits for the server's periodic check: the file takes
 * several minutes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER, uniqueId,
  uniqueNick, uniqueChannel, IRC_OPER, getKeycloakAdminToken, authenticateSaslPlain,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';

const CAP = 'evilnet.github.io/metadata-batch';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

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
  oper.send('RESET CAP_evilnet_metadata_batch');
  oper.send('RESET BATCH_RATE_LIMIT');
  oper.send('RESET CLIENT_BATCH_TIMEOUT');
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

describe('evilnet.github.io/metadata-batch capability', () => {
  let oper: RawSocketClient;
  let watcher: RawSocketClient;

  beforeAll(async () => {
    oper = (await registered('mbop')).c;
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    // A defaulted start, whatever an earlier run left -- before the watcher
    // registers, so a setting put back now sends it no CAP NEW.
    await resetAll();
    watcher = (await registered('mbw', ['cap-notify'])).c;
  }, 90000);

  afterAll(async () => {
    try {
      await resetAll();
    } catch { /* gone */ }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* gone */ }
    }
  });

  it('is advertised with its limits', async () => {
    const { ls } = await registered('mbls');
    expect(ls.get(CAP)).toBe('max-lines=100,max-bytes=32768');
  }, 30000);

  it('follows its settings', async () => {
    // A new value: CAP NEW with it.
    oper.send('SET METADATA_BATCH_MAX_LINES 50');
    const changed = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(changed.params[2]).toBe(`${CAP}=max-lines=50,max-bytes=32768`);

    oper.send('SET METADATA_BATCH_MAX_BYTES 4096');
    const bytes = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].includes('max-bytes=4096'), 10000);
    expect(bytes.params[2]).toBe(`${CAP}=max-lines=50,max-bytes=4096`);

    // A client connecting now is told the new value.
    expect((await registered('mbls2')).ls.get(CAP)).toBe('max-lines=50,max-bytes=4096');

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
    expect(back.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=4096`);

    oper.send('RESET METADATA_BATCH_MAX_BYTES');
    const reset = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].includes('max-bytes=32768'), 10000);
    expect(reset.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768`);
    expect((await registered('mbls4')).ls.get(CAP)).toBe('max-lines=100,max-bytes=32768');
  }, 90000);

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
    expect(back.params[2]).toBe(`${CAP}=max-lines=40,max-bytes=20000`);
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
    expect(back.params[2]).toBe(`${CAP}=max-lines=30,max-bytes=20000`);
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
  const mine: RawSocketClient[] = [];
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

  afterAll(async () => {
    for (const c of mine) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* gone */ }
    }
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

  /** METADATA * GET <key>: the 761 value, or null on 766. */
  async function mdGet(c: RawSocketClient, key: string): Promise<string | null> {
    c.send(`METADATA * GET ${key}`);
    const m = await c.waitForParsedLine(
      x => (x.command === '761' || x.command === '766') && x.params[2] === key, 10000);
    return m.command === '761' ? (m.params[m.params.length - 1] ?? '') : null;
  }

  interface Answer {
    /** The answering BATCH + line. */
    open: Msg;
    /** Its reference. */
    id: string;
    /** The lines inside it, in order (its BATCH lines left out). */
    inner: Msg[];
    /** Every line @a c received from the BATCH + it sent to the answer's end. */
    all: Msg[];
  }

  /** Send one metadata batch of @a lines ("SET k :v", "SUB a b", ...) on
   * @a target and read its answer. @a opts.beforeClose runs after the lines
   * and before BATCH -. */
  async function runBatch(c: RawSocketClient, target: string, lines: string[],
                          opts: { label?: string; closeLabel?: string; beforeClose?: () => Promise<void> } = {}): Promise<Answer> {
    const ref = `r${uniqueId().slice(0, 6)}`;
    const mark = c.allLines.length;
    c.send(`${opts.label ? `@label=${opts.label} ` : ''}BATCH +${ref} ${CAP} ${target}`);
    for (const l of lines) c.send(`@batch=${ref} METADATA ${target} ${l}`);
    if (opts.beforeClose) await opts.beforeClose();
    c.send(`${opts.closeLabel ? `@label=${opts.closeLabel} ` : ''}BATCH -${ref}`);
    const open = await c.waitForParsedLine(
      m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === CAP, 10000);
    const id = open.params[0].slice(1);
    await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${id}`, 10000);
    const all = c.allParsedLines.slice(mark);
    return { open, id, all, inner: all.filter(m => m.tags.batch === id && m.command !== 'BATCH') };
  }

  /** "<command> <key>" for each reply: 761/766 key params[2], 770/771 the last
   * parameter, FAIL "FAIL <code>". */
  const shape = (m: Msg): string => {
    if (m.command === '761' || m.command === '766') return `${m.command} ${m.params[2]}`;
    if (m.command === '770' || m.command === '771') return `${m.command} ${m.params[m.params.length - 1]}`;
    if (m.command === 'FAIL') return `FAIL ${m.params[0]} ${m.params[1]}`;
    return m.raw;
  };

  it('several keys: one answering batch on *, three 761 in order; the values are set', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbk');
    const a = await runBatch(c, '*', ['SET mb.a :one', 'SET mb.b :two', 'SET mb.c :three']);
    expect(a.open.params.slice(1), 'BATCH +<id> <type> <target>').toEqual([CAP, '*']);
    expect(a.inner.map(shape)).toEqual(['761 mb.a', '761 mb.b', '761 mb.c']);
    expect(a.inner.map(m => m.params[m.params.length - 1])).toEqual(['one', 'two', 'three']);
    expect(await mdGet(c, 'mb.a')).toBe('one');
    expect(await mdGet(c, 'mb.b')).toBe('two');
    expect(await mdGet(c, 'mb.c')).toBe('three');
  }, 60000);

  it('a refused key does not stop the rest', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbr');
    const a = await runBatch(c, '*', ['SET mb.a :1', 'SET $bad :x', 'SET mb.b :2']);
    expect(a.inner.map(shape)).toEqual(['761 mb.a', 'FAIL METADATA KEY_INVALID', '761 mb.b']);
    expect(await mdGet(c, 'mb.a')).toBe('1');
    expect(await mdGet(c, 'mb.b')).toBe('2');
  }, 60000);

  it('a delete: SET with no value answers 766 and the key is gone', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbd');
    c.send('METADATA * SET mb.d :there');
    await c.waitForParsedLine(m => m.command === '761' && m.params[2] === 'mb.d', 10000);
    const a = await runBatch(c, '*', ['SET mb.d']);
    expect(a.inner.map(shape)).toEqual(['766 mb.d']);
    expect(await mdGet(c, 'mb.d')).toBeNull();
  }, 60000);

  it('mixed with SUB and UNSUB: each answered in order, as alone', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbm');
    const a = await runBatch(c, '*', ['SET mb.a :1', 'SUB mb.a mb.b', 'UNSUB mb.b']);
    // SUB and UNSUB answer one 770/771 per key, as outside a batch.
    expect(a.inner.map(shape)).toEqual(['761 mb.a', '770 mb.a', '770 mb.b', '771 mb.b']);
    const mark = c.allParsedLines.length;
    c.send('METADATA * SUBS');
    await sync(c);
    const subs = c.allParsedLines.slice(mark).filter(m => m.command === '772')
      .map(m => m.params[m.params.length - 1]);
    expect(subs, 'METADATA SUBS after the batch').toEqual(['mb.a']);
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

  it('label: the label of BATCH + is on the answering BATCH + only; one on BATCH - is ignored', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbl');
    const a = await runBatch(c, '*', ['SET mb.l :x', 'SET mb.m :y'], { label: 'lbx', closeLabel: 'lby' });
    expect(a.open.tags.label).toBe('lbx');
    expect(a.inner.map(shape)).toEqual(['761 mb.l', '761 mb.m']);
    expect(a.inner.filter(m => m.tags.label !== undefined).map(m => m.raw), 'labels inside').toEqual([]);
    await sync(c);   // anything sent for the lines above has arrived
    const later = c.allParsedLines.slice(c.allParsedLines.indexOf(a.open));
    expect(later.filter(m => m.command === 'ACK').map(m => m.raw), 'no ACK').toEqual([]);
    expect(later.filter(m => m.tags.label === 'lby').map(m => m.raw), 'the BATCH - label').toEqual([]);
    expect(later.filter(m => m.tags.label === 'lbx').length, 'lbx once').toBe(1);
    // Nothing went out between the BATCH + sent and the answer, not even an ACK.
    expect(a.all.slice(0, a.all.indexOf(a.open)).map(m => m.raw)).toEqual([]);
  }, 60000);

  it('channel target: SETs on a channel the client ops, answered with the channel as target', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbc');
    const chan = uniqueChannel('mbc');
    c.send(`JOIN ${chan}`);
    await c.waitForNumeric('366', 10000);
    const a = await runBatch(c, chan, ['SET mb.c1 :one', 'SET mb.c2 :two']);
    expect(a.open.params.slice(1)).toEqual([CAP, chan]);
    expect(a.inner.map(shape)).toEqual(['761 mb.c1', '761 mb.c2']);
    expect(a.inner.map(m => m.params[1].toLowerCase())).toEqual([chan.toLowerCase(), chan.toLowerCase()]);
  }, 60000);

  it('empty: BATCH + then BATCH - answers an empty batch', async () => {
    const acct = await freshAccount();
    const { c } = await accountClient(acct, 'mbe');
    const a = await runBatch(c, '*', []);
    expect(a.open.params.slice(1)).toEqual([CAP, '*']);
    expect(a.inner).toEqual([]);
  }, 60000);

  it('other devices are told, without the batch tag', async () => {
    const acct = await freshAccount();
    const one = await accountClient(acct, 'mbp');
    const two = await accountClient(acct, 'mbq');
    two.c.send('METADATA * SUB mb.o1 mb.o2');
    await two.c.waitForParsedLine(m => m.command === '770' && m.params[m.params.length - 1] === 'mb.o2', 10000);
    const a = await runBatch(one.c, '*', ['SET mb.o1 :p', 'SET mb.o2 :q']);
    expect(a.inner.map(shape)).toEqual(['761 mb.o1', '761 mb.o2']);
    const t1 = await two.c.waitForParsedLine(m => m.command === 'METADATA' && m.params[1] === 'mb.o1', 10000);
    const t2 = await two.c.waitForParsedLine(m => m.command === 'METADATA' && m.params[1] === 'mb.o2', 10000);
    expect(t1.params[t1.params.length - 1]).toBe('p');
    expect(t2.params[t2.params.length - 1]).toBe('q');
    expect(t1.tags.batch, "no batch tag on another connection's notification").toBeUndefined();
    expect(t2.tags.batch).toBeUndefined();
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
      mine.push(oper);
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

    it('a foreign line: METADATA * CLEAR fails it with METADATA_BATCH_INVALID; nothing applied, later lines ignored, no cooldown', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbff');
      const ref = openWith(c, '*', ['METADATA * SET mb.f1 :1', 'METADATA * CLEAR', 'METADATA * SET mb.f2 :2']);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
      expect(f.params.length, 'no context: FAIL BATCH METADATA_BATCH_INVALID :<description>').toBe(3);
      await closeAnswersNothing(c, ref);
      expect(await mdGet(c, 'mb.f1'), 'a line before the failure').toBeNull();
      expect(await mdGet(c, 'mb.f2'), 'a line after the failure, ignored').toBeNull();
      // A failed batch starts no cooldown: the next one opens at once.
      const a = await runBatch(c, '*', ['SET mb.f3 :3']);
      expect(a.inner.map(shape)).toEqual(['761 mb.f3']);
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
      expect(a.open.params.slice(1)).toEqual([CAP, nick]);
      expect(a.inner.map(shape)).toEqual(['761 mb.i2']);
    }, 60000);

    it('cooldown: an applied batch refuses the next for n s (METADATA_BATCH_COOLDOWN n); a multiline batch is accepted meanwhile', async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfc', { caps: ['draft/multiline'] });
      await runBatch(c, '*', ['SET mb.c1 :1']);
      const ref = newRef();
      c.send(`BATCH +${ref} ${CAP} *`);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params.slice(0, 2)).toEqual(['BATCH', 'METADATA_BATCH_COOLDOWN']);
      const n = Number(f.params[2]);
      expect(Number.isInteger(n) && n >= 1, `seconds: ${f.params[2]}`).toBe(true);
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
      expect(a.inner.map(shape)).toEqual(['761 mb.c3']);
    }, 60000);

    it('cooldown, the other way: during a multiline cooldown a metadata batch is accepted, and the multiline cooldown still runs', async () => {
      const { c, nick } = await accountClient(await freshAccount(), 'mbfm', { caps: ['draft/multiline'] });
      // 20 lines of 200 bytes: a multiline cooldown of about 16 s.
      sendMultiline(c, nick, Array.from({ length: 20 }, (_, i) => `mbm${i}-${'x'.repeat(200)}`));
      await c.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('mbm19-'), 10000);
      const a = await runBatch(c, '*', ['SET mb.m1 :1']);
      expect(a.inner.map(shape)).toEqual(['761 mb.m1']);
      c.send(`BATCH +m${uniqueId().slice(0, 6)} draft/multiline ${nick}`);
      const f = await c.waitForParsedLine(isFailBatch, 10000);
      expect(f.params[1]).toBe('MULTILINE_COOLDOWN');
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
      expect(a.inner.map(shape)).toEqual(['761 mb.r2']);
      await closeAnswersNothing(c, s1);
      expect(await mdGet(c, 'mb.r1')).toBeNull();
      expect(await mdGet(c, 'mb.r2')).toBe('2');
    }, 60000);

    it('failing batches are bounded: with BATCH_RATE_LIMIT 3 the fourth open in the minute is refused; the failures start no cooldown', async () => {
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
        expect(a.inner.map(shape)).toEqual(['761 mb.n2']);
        expect(c.allParsedLines.slice(mark).filter(isFailBatch).map(m => m.raw)).toEqual([]);
      } finally {
        await reset('BATCH_RATE_LIMIT');
      }
    }, 120000);

    it('lines after a failure are ordinary: ignored, and held back by fake lag like any 20 commands', async () => {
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
      let early: string | null = null;
      try { early = await c.waitForLine(new RegExp(`PONG .*${token}`), 3000); } catch { /* held back */ }
      expect(early, 'PONG within 3 s: the 20 ignored lines were not charged').toBeNull();
      await c.waitForLine(new RegExp(`PONG .*${token}`), 90000);
      for (const k of [keys[0], keys[10], keys[19]]) expect(await mdGet(other.c, k), k).toBeNull();
    }, 150000);

    it('flood: on a fake-lagged class a batch of 100 SETs is answered within 5 s of its close; five in a row within 60 s', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfd', { port: LAG_PORT });
      const lines = Array.from({ length: 100 }, (_, i) => `SET mb.d${i % 10} :v${i}`);
      // max-bytes counts "METADATA <params>" without the trailing parameter's ':'.
      const bytes = lines.reduce((n, l) => n + `METADATA * ${l}`.replace(' :', ' ').length, 0);
      const cooldown = 2 + Math.floor(bytes / 1024);
      const start = Date.now();
      for (let i = 0; i < 5; i++) {
        let closed = 0;
        const a = await runBatch(c, '*', lines, { beforeClose: async () => { closed = Date.now(); } });
        expect(Date.now() - closed, `batch ${i + 1}: answered within 5 s of its close`).toBeLessThanOrEqual(5000);
        expect(a.inner.filter(m => m.command === '761').length, `batch ${i + 1}`).toBe(100);
        if (i < 4) await sleep(cooldown * 1000 + 1100);
      }
      expect(Date.now() - start, 'five batches').toBeLessThanOrEqual(60000);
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

    it('a labeled batch with a refused key: the FAIL METADATA carries the batch tag and no label; one answering batch', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfk');
      const mark = c.allParsedLines.length;
      const a = await runBatch(c, '*', ['SET mb.k1 :1', 'SET $bad :x'], { label: 'lbk' });
      expect(a.open.tags.label).toBe('lbk');
      expect(a.inner.map(shape)).toEqual(['761 mb.k1', 'FAIL METADATA KEY_INVALID']);
      const fail = a.inner[1];
      expect(fail.tags.batch).toBe(a.id);
      expect(fail.tags.label).toBeUndefined();
      await sync(c);
      const opens = c.allParsedLines.slice(mark).filter(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+'));
      expect(opens.length, 'answering batches').toBe(1);
    }, 60000);

    it('an open while the capability is withdrawn (held from before, no cap-notify) is answered FAIL BATCH UNKNOWN_TYPE', async () => {
      const { c } = await accountClient(await freshAccount(), 'mbfx', { capVersion: 301 });
      await setting('METADATA_BATCH_MAX_LINES', '0');
      try {
        const ref = newRef();
        c.send(`BATCH +${ref} ${CAP} *`);
        const f = await c.waitForParsedLine(isFailBatch, 10000);
        expect(f.params.slice(0, 3)).toEqual(['BATCH', 'UNKNOWN_TYPE', CAP]);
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
        expect(fails[0]).toMatch(new RegExp(` FAIL BATCH UNKNOWN_TYPE ${CAP.replace(/\./g, '\\.')} `));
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
  });
});
