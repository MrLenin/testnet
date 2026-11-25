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
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick,
  uniqueChannel, IRC_OPER, getKeycloakAdminToken, authenticateSaslPlain,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';

const CAP = 'evilnet.github.io/metadata-batch';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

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
      oper.send('RESET METADATA_BATCH_MAX_LINES');
      oper.send('RESET METADATA_BATCH_MAX_BYTES');
      oper.send('RESET CAP_evilnet_metadata_batch');
      await operSync();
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
    oper.send('RESET METADATA_BATCH_MAX_LINES');
    oper.send('RESET METADATA_BATCH_MAX_BYTES');
    oper.send('RESET CAP_evilnet_metadata_batch');
    await operSync();
  }

  /** An oper is fake-lagged per command: the PONG says what it sent before is done. */
  async function operSync(): Promise<void> {
    const token = `sync${uniqueId().slice(0, 6)}`;
    oper.send(`PING :${token}`);
    await oper.waitForLine(new RegExp(`PONG .*${token}`), 30000);
    await sleep(500);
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
   * draft/metadata-2, labeled-response and the capability. */
  async function accountClient(acct: string, prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
    const c = await createClientOnServer(PRIMARY_SERVER);
    mine.push(c);
    await c.capLs();
    const r = await c.capReq(BATCH_CAPS);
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
});
