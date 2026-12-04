import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, authenticateSaslPlain,
  getTestAccount, releaseTestAccount, IRCMessage,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { setFeature } from '../helpers/trim-stats.js';
import { awaitMetadataBatchAnswer, METADATA_BATCH_SUB } from '../helpers/metadata-batch-answer.js';
import * as tls from 'node:tls';

/**
 * Excess Flood: room for one client batch in flight -- the metadata batch
 * (evilnet.github.io/metadata-batch).  batch-flood-room.test.ts holds the
 * draft/multiline cases this file mirrors; the account pool (ten accounts,
 * a lagged sender keeps its own until afterAll) does not fit both in one
 * file.
 *
 * A client is dropped with "Excess Flood" when its unparsed input passes
 * its receive queue's normal size (9,727 bytes on the bed), decided on
 * every read BEFORE the lines are parsed.  A connection that may send a
 * metadata batch gets room for ONE such batch on top of that, only while
 * one is in flight -- open, its opening waiting in the unparsed queue
 * (found by one scan; what is queued ahead of it is held to the normal
 * size), or just stopped with its lines still arriving (its tail):
 * batch_meter_room_metadata(), max-lines members at their largest -- 586
 * bytes: "@batch=<64-byte reference> " in front of a 512-byte body, and
 * CR LF -- plus 210 for an untagged opening line (its target the client's
 * own nick, at most 30 bytes, or "*") and the closing line: 100 x 586 +
 * 210 = 58,810 bytes; with the normal size, 68,537.  Before registration
 * the same room is given inside the before-connect window only (after a
 * SASL login's 903, before CAP END), where the server takes a batch.  A
 * member longer than a member can be (584 bytes without its line ending)
 * fails the batch, FAIL BATCH METADATA_BATCH_INVALID.  Whatever is in
 * flight, the room is one batch's of the larger kind the client may send
 * (case 8: a multiline batch behind an open metadata batch gets the
 * multiline room), never the sum (case 7: both kinds in flight at once).
 *
 * Members are padded to size with a source prefix, which a client's line
 * may carry and which max-bytes does not count (nor tags, additional
 * spaces, the colon or the line ending); every SUB names the same key, so
 * it takes one subscription however many lines there are.  Every batch
 * is written with ONE socket write (oneWrite()).  Cases about lag use
 * port 6675 (class RequireSASL, fake lag 2 and 120, logged in by SASL):
 * lines wait unparsed behind the 10-second gate there.  The rest send
 * from 6667 (no fake lag, not logged in), except the case before
 * registration (6697, TLS, logged in by SASL: a TLS record is read whole,
 * so one read brings more than the normal size).
 */

const LAG_PORT = 6675;
const MD_CAP = 'evilnet.github.io/metadata-batch';
const MD_CAPS = ['batch', 'draft/metadata-2', 'message-tags', MD_CAP];
const NORMAL = 9727;
const MD_ROOM = 100 * 586 + 210;      // 58,810
const ML_ROOM = 100 * 609 + 363;      // 61,263
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const newRef = (): string => `bm${uniqueId().slice(0, 6)}`;
const ref64 = (tag: string): string => `${tag}${uniqueId()}`.padEnd(64, 'r');

/** `@batch=<ref> [:<pad> ]METADATA * SUB <key>`, @a size bytes as sent
 * (without the line ending), padded with a source prefix. */
function mdMember(ref: string, key: string, size: number): string {
  const tags = `@batch=${ref} `;
  const cmd = `METADATA * SUB ${key}`;
  const pad = size - tags.length - cmd.length - 2;   // ':' and the space after the prefix
  if (pad < 1) throw new Error(`a member of ${size} bytes cannot be padded`);
  return `${tags}:${'p'.repeat(pad)} ${cmd}`;
}

/** A whole metadata batch on @a target: its opening, @a lines, its end. */
function mdBatch(ref: string, target: string, lines: string[]): string[] {
  return [`BATCH +${ref} ${MD_CAP} ${target}`, ...lines, `BATCH -${ref}`];
}

/** `@batch=<ref> PRIVMSG <target> :<tag>-<i> xxx...`, each @a size bytes. */
function mlMembers(ref: string, target: string, tag: string, n: number, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const head = `@batch=${ref} PRIVMSG ${target} :${tag}-${String(i).padStart(2, '0')} `;
    out.push(head + 'x'.repeat(Math.max(1, size - head.length)));
  }
  return out;
}

const bytes = (lines: string[]): number => lines.reduce((n, l) => n + Buffer.byteLength(l) + 2, 0);

const TLS_PORT = Number(process.env.IRC_TLS_PORT || 6697);

/** A bare IRC connection over TLS (the shared clients speak plain TCP):
 * every line kept, PINGs answered.  The bed serves a self-signed chain;
 * the server's identity is not what is tested (as cert-client.ts). */
class TlsLines {
  readonly lines: string[] = [];
  private sock: tls.TLSSocket | null = null;
  private buf = '';

  async connect(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.sock = tls.connect({ host, port, rejectUnauthorized: false }, () => resolve());
      this.sock.once('error', reject);
      this.sock.on('data', (d: Buffer) => this.onData(d.toString()));
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      const ping = /^PING :?(\S+)/.exec(line);
      if (ping) { this.send(`PONG :${ping[1]}`); continue; }
      this.lines.push(line);
    }
  }

  /** @a data as it is, in one socket write. */
  write(data: string): void { this.sock?.write(data); }
  send(line: string): void { this.write(`${line}\r\n`); }

  /** The first line from index @a from on matching @a re. */
  async waitFor(re: RegExp, from: number, timeout: number): Promise<string> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const hit = this.lines.slice(from).find(l => re.test(l));
      if (hit) return hit;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${re}; saw:\n${this.lines.slice(-8).join('\n')}`);
  }

  close(): void {
    try { this.send('QUIT'); this.sock?.end(); } catch { /* gone */ }
  }
}

describe('Excess Flood: room for one metadata batch in flight', () => {
  let oper: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const tlsClients: TlsLines[] = [];
  const accounts: string[] = [];

  async function sync(c: RawSocketClient, timeout = 30000): Promise<void> {
    const token = `bms${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), timeout);
  }

  /** Is a PING sent now answered within @a ms? */
  async function pongWithin(c: RawSocketClient, ms: number): Promise<boolean> {
    const token = `bmp${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    try {
      await c.waitForLine(new RegExp(`PONG .*${token}`), ms);
      return true;
    } catch {
      return false;
    }
  }

  /** Push @a s's fake-lag clock to the 10-second gate (as
   * batch-flood-room.test.ts): PINGs one at a time until one is not
   * answered within 1.5 s; that one waits behind the gate.  At most 30. */
  async function closeGate(s: RawSocketClient): Promise<number> {
    let sent = 0;
    let gated = false;
    for (; sent < 30 && !gated; sent++)
      gated = !(await pongWithin(s, 1500));
    expect(gated, `the gate closed after ${sent} PINGs`).toBe(true);
    return sent;
  }

  /** @a lines in ONE socket write. */
  function oneWrite(c: RawSocketClient, lines: string[]): void {
    c.send(lines.join('\r\n'));
  }

  /** Run @a body with the setting @a name at @a value; RESET in every outcome. */
  async function withSetting(name: string, value: number, body: () => Promise<void>): Promise<void> {
    try {
      await setFeature(oper, name, value);
      await sync(oper);
      await body();
    } finally {
      oper.send(`RESET ${name}`);
      await sync(oper);
    }
  }

  /** A sender on the lagged port, logged in by SASL with an account of its
   * own (held until afterAll), using the metadata batch (and draft/multiline
   * with @a multiline), in @a chan when given. */
  async function lagged(prefix: string, opts: { chan?: string; multiline?: boolean } = {}): Promise<RawSocketClient> {
    const acc = await getTestAccount();
    if (acc.fromPool) accounts.push(acc.account);
    const c = await createRawSocketClient(PRIMARY_SERVER.host, LAG_PORT);
    clients.push(c);
    await c.capLs(302);
    const r = await c.capReq(['sasl', ...MD_CAPS, ...(opts.multiline ? ['draft/multiline'] : [])]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acc.account, acc.password);
    expect(res.success, `SASL PLAIN ${acc.account}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    if (opts.chan) {
      c.send(`JOIN ${opts.chan}`);
      await c.waitForJoin(opts.chan, undefined, 10000);
    }
    return c;
  }

  /** A client on 6667 (no fake lag), not logged in, using the metadata batch. */
  async function plain(prefix: string): Promise<RawSocketClient> {
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    await c.capLs(302);
    const r = await c.capReq(MD_CAPS);
    expect(r.nak, 'CAP REQ').toEqual([]);
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 15000);
    await c.waitForNumeric(['376', '422'], 15000);
    return c;
  }

  const errors = (c: RawSocketClient): string[] => c.allLines.filter(l => /^ERROR /.test(l));

  /** Whichever comes first within @a ms: @a s is dropped ("killed (<the
   * reason its ERROR line gives>)"), or @a done settles ("done"); else
   * "timeout". */
  function killedOr(s: RawSocketClient, done: Promise<unknown>, ms: number): Promise<string> {
    return Promise.race([
      s.waitForLine(/^ERROR /, ms).then(l => `killed (${l.replace(/^.*\(([^()]*)\)\s*$/, '$1')})`,
                                        () => 'timeout'),
      done.then(() => 'done', () => 'timeout'),
    ]);
  }

  /** A PING sent now, and its PONG: everything sent before it was read. */
  function pingPong(s: RawSocketClient, ms: number): Promise<string> {
    const token = `bmq${uniqueId().slice(0, 6)}`;
    s.send(`PING :${token}`);
    return s.waitForLine(new RegExp(`PONG .*${token}`), ms);
  }
  const failsBatch = (c: RawSocketClient, from: number): IRCMessage[] =>
    c.allParsedLines.slice(from).filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH');
  /** The 770s @a c received from @a from on for @a key. */
  const subOks = (c: RawSocketClient, from: number, key: string): IRCMessage[] =>
    c.allParsedLines.slice(from).filter(m => m.command === '770' && m.params[m.params.length - 1] === key);
  /** The -sub answer batches @a c was sent from @a from on. */
  const subAnswers = (c: RawSocketClient, from: number): string[] =>
    c.allParsedLines.slice(from).filter(m => m.command === 'BATCH' && m.params[1] === METADATA_BATCH_SUB
      && (m.params[0] ?? '').startsWith('+')).map(m => m.raw);

  beforeAll(async () => {
    oper = await createClientOnServer(PRIMARY_SERVER);
    await oper.capLs();
    oper.capEnd();
    oper.register(`bmop${uniqueId().slice(0, 5)}`);
    await oper.waitForNumeric('001', 15000);
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    oper.send('RESET METADATA_BATCH_METER_WINDOW');
    oper.send('RESET MULTILINE_METER_WINDOW');
    oper.send('RESET BATCH_RATE_LIMIT');
    oper.send('RESET CLIENT_BATCH_TIMEOUT');
    oper.send('RESET METADATA_BATCH_MAX_LINES');
    await sync(oper);
  }, 60000);

  afterEach(() => {
    for (const c of clients) {
      try { c.send('QUIT'); c.close(); } catch { /* gone */ }
    }
    clients.length = 0;
    for (const c of tlsClients.splice(0)) c.close();
  });

  afterAll(async () => {
    try {
      oper.send('RESET METADATA_BATCH_METER_WINDOW');
      oper.send('RESET MULTILINE_METER_WINDOW');
      oper.send('RESET BATCH_RATE_LIMIT');
      oper.send('RESET CLIENT_BATCH_TIMEOUT');
      oper.send('RESET METADATA_BATCH_MAX_LINES');
      await sync(oper);
    } catch (e) { console.warn(`[cleanup] settings: ${e}`); }
    try { oper.send('QUIT'); oper.close(); } catch { /* gone */ }
    for (const a of accounts) releaseTestAccount(a);
    accounts.length = 0;
  });

  it('1 a full metadata batch written at once is taken, not killed', async () => {
    // 100 SUB members of 300 bytes: about 30.4 KB on the wire with its
    // opening and end, over the 9,727 a connection may hold unparsed.  RED
    // only when a read brings more than the normal size at once (no fake
    // lag here: what a read brings is parsed at once); case 3 is the
    // deterministic proof of the room.
    const s = await plain('bm1s');
    const ref = newRef();
    const key = 'bfm1.k';
    const lines = mdBatch(ref, '*', Array.from({ length: 100 }, () => mdMember(ref, key, 300)));
    expect(bytes(lines)).toBeGreaterThan(3 * NORMAL);
    const mark = s.allParsedLines.length;
    oneWrite(s, lines);
    const outcome = await killedOr(s, awaitMetadataBatchAnswer(s, mark, [METADATA_BATCH_SUB], 20000), 20000);
    expect(outcome, 'answered, not killed').toBe('done');
    expect(subOks(s, mark, key).length, 'a 770 per member').toBe(100);
    expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
    expect(await pongWithin(s, 5000), 'the sender is still here').toBe(true);
    expect(errors(s), 'no ERROR').toEqual([]);
  }, 60000);

  it('2 the lines of a failed metadata batch arriving at once do not kill the client', async () => {
    // The room of the metadata batch's TAIL: its opening is refused by the
    // limit on openings (BATCH_RATE_LIMIT 1, the minute's one opening taken
    // by a first batch) and its lines are still arriving.  Behind a closed
    // gate: the refused opening is reached only once the gate opens; its own
    // ordinary charge (2 s) closes the gate again, and its 60 lines (250
    // bytes: 2 s each as dead ones, absorbed by the thrown-away clock's
    // window of 600) and its end wait, about 15.2 KB over the normal size,
    // while no batch is open and no opening waits: only the tail gives them
    // room.  The process timer (every 2 s) and a PING sent after them make
    // the check run while they wait.
    await withSetting('BATCH_RATE_LIMIT', 1, async () => {
      const s = await lagged('bm2s');
      const first = newRef();
      let mark = s.allParsedLines.length;
      oneWrite(s, mdBatch(first, '*', [mdMember(first, 'bfm2.a', 80), mdMember(first, 'bfm2.a', 80)]));
      await awaitMetadataBatchAnswer(s, mark, [METADATA_BATCH_SUB], 15000);
      await closeGate(s);
      mark = s.allParsedLines.length;
      const ref = newRef();
      const lines = mdBatch(ref, '*', Array.from({ length: 60 }, () => mdMember(ref, 'bfm2.dead', 250)));
      expect(bytes(lines) - Buffer.byteLength(lines[0]) - 2, 'what follows the opening').toBeGreaterThan(NORMAL);
      oneWrite(s, lines);
      const outcome = await killedOr(s, pingPong(s, 30000), 30000);
      expect(outcome, 'a PING after them is answered, the client not killed').toBe('done');
      expect(errors(s), 'no ERROR').toEqual([]);
      const fails = failsBatch(s, mark);
      expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
      expect(fails[0].params.slice(1, 3), fails[0].raw).toEqual(['RATE_LIMIT_EXCEEDED', ref]);
      expect(subOks(s, mark, 'bfm2.dead'), 'nothing of the refused batch').toEqual([]);
      expect(subAnswers(s, mark), 'no -sub answer').toEqual([]);
    });
  }, 150000);

  it('3 a metadata batch of members at their largest fits the room itself, with the normal size queued ahead of it', async () => {
    // The room holds max-lines members at their largest by construction:
    // each member here is 584 bytes as sent (586 with CR LF): a 64-byte
    // reference and a 512-byte body padded with a source prefix.  100 of
    // them with the opening (on "*") and the end: 58,781 bytes.  Ahead of
    // the opening, about 9.5 KB of ordinary lines (three PINGs carrying a
    // client-only tag; 2 s of fake lag each), all written at once behind a
    // closed gate, so everything waits unparsed together (deterministic,
    // whatever the reads): the queue is within 200 bytes of the normal size
    // plus the room, so it is the room itself that is proved, not the
    // normal size plus it.  The meter is off for the case (the batch's
    // price, about 10 min, would stay on the pool account).
    await withSetting('METADATA_BATCH_METER_WINDOW', 0, async () => {
      const s = await lagged('bm3s');
      const ref = ref64('bm3');
      const key = 'bfm3.k';
      const mem = Array.from({ length: 100 }, () => mdMember(ref, key, 584));
      expect(mem.every(l => Buffer.byteLength(l) === 584), 'each member 584 bytes').toBe(true);
      const lines = mdBatch(ref, '*', mem);
      expect(bytes(lines), 'the batch').toBe(58781);
      // The ordinary lines ahead: 9,560 bytes with their line endings.
      const ahead: string[] = [];
      const pongs: string[] = [];
      for (const size of [4000, 4000, 1554]) {
        const tok = `bm3a${uniqueId().slice(0, 6)}`;
        pongs.push(tok);
        const body = ` PING :${tok}`;
        ahead.push(`@+bfpad=${'q'.repeat(size - '@+bfpad='.length - body.length)}${body}`);
      }
      expect(bytes(ahead), 'queued ahead of the opening').toBe(9560);
      await closeGate(s);
      // What may wait: the PING the gate stopped (at most 20 bytes).
      expect(bytes(ahead) + 20, 'the opening starts within the normal size').toBeLessThan(NORMAL - 108);
      expect(bytes(ahead) + 20 + bytes(lines), 'within the normal size plus the room').toBeLessThanOrEqual(NORMAL + MD_ROOM);
      expect(bytes(ahead) + bytes(lines) + 200, 'within 200 bytes of it').toBeGreaterThan(NORMAL + MD_ROOM);
      const mark = s.allParsedLines.length;
      oneWrite(s, [...ahead, ...lines]);
      const outcome = await killedOr(s, awaitMetadataBatchAnswer(s, mark, [METADATA_BATCH_SUB], 40000), 40000);
      expect(outcome, 'answered, not killed').toBe('done');
      expect(subOks(s, mark, key).length, 'a 770 per member').toBe(100);
      for (const tok of pongs)
        expect(s.allLines.some(l => new RegExp(`PONG .*${tok}`).test(l)), `PONG ${tok}`).toBe(true);
      expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
      expect(errors(s), 'no ERROR').toEqual([]);
    });
  }, 150000);

  it('4 a full subscription batch arriving in one read before registration is taken', async () => {
    // Logged in by SASL (903), NICK and USER sent, no CAP END: the window
    // where the server takes a batch before registration.  100 SUB members
    // at their largest (584 bytes), 58,781 bytes, in one write over TLS: the
    // server reads a TLS record at a time, 16 KB, so one read brings more
    // than the normal size, as a TLS client's batch does (fake lag is off
    // before registration: what a read brings is parsed at once, so only a
    // read that large is over the normal size; over plain TCP the bed's
    // reads come smaller).  The meter is off for the case: the batch is
    // priced at the default fake lag against the SASL account, about
    // 10 min, which would stay on the pool account.
    await withSetting('METADATA_BATCH_METER_WINDOW', 0, async () => {
      const acc = await getTestAccount();
      if (acc.fromPool) accounts.push(acc.account);
      const c = new TlsLines();
      tlsClients.push(c);
      await c.connect(PRIMARY_SERVER.host, TLS_PORT);
      c.send('CAP LS 302');
      await c.waitFor(/ CAP \S+ LS :/, 0, 10000);
      const capLine = c.lines.find(l => / CAP \S+ LS /.test(l) && l.includes(`${MD_CAP}=`)) ?? '';
      expect(capLine, 'the capability advertises before-connect').toMatch(
        new RegExp(`${MD_CAP.replace(/\./g, '\\.')}=\\S*before-connect(\\s|$)`));
      let from = c.lines.length;
      c.send(`CAP REQ :sasl ${MD_CAPS.join(' ')}`);
      expect(await c.waitFor(/ CAP \S+ (ACK|NAK) /, from, 10000), 'CAP REQ').toMatch(/ ACK /);
      from = c.lines.length;
      c.send('AUTHENTICATE PLAIN');
      await c.waitFor(/(^|\s)AUTHENTICATE \+$/, from, 10000);
      from = c.lines.length;
      c.send(`AUTHENTICATE ${Buffer.from(`${acc.account}\0${acc.account}\0${acc.password}`).toString('base64')}`);
      expect(await c.waitFor(/ (903|904|905) /, from, 20000), `SASL PLAIN ${acc.account}`).toMatch(/ 903 /);
      const nick = uniqueNick('bm4c');
      c.send(`NICK ${nick}`);
      c.send(`USER ${nick} 0 * :batch flood room`);
      const ref = ref64('bm4');
      const key = 'bfm4.k';
      const lines = mdBatch(ref, '*', Array.from({ length: 100 }, () => mdMember(ref, key, 584)));
      expect(bytes(lines)).toBe(58781);
      from = c.lines.length;
      c.write(lines.map(l => `${l}\r\n`).join(''));
      const answered = (async (): Promise<void> => {
        const open = await c.waitFor(new RegExp(`BATCH \\+(\\S+) ${METADATA_BATCH_SUB.replace(/\./g, '\\.')}( |$)`), from, 20000);
        const id = /BATCH \+(\S+)/.exec(open)![1];
        await c.waitFor(new RegExp(`BATCH -${id}$`), from, 20000);
      })();
      const outcome = await Promise.race([
        c.waitFor(/^ERROR /, from, 20000).then(l => `killed (${l.replace(/^.*\(([^()]*)\)\s*$/, '$1')})`, () => 'timeout'),
        answered.then(() => 'done', () => 'timeout'),
      ]);
      expect(outcome, 'answered before registration, not killed').toBe('done');
      const since = c.lines.slice(from);
      expect(since.filter(l => new RegExp(` 770 \\S+ :?${key.replace(/\./g, '\\.')}( |$)`).test(l)).length,
        'a 770 per member').toBe(100);
      expect(since.filter(l => / FAIL BATCH /.test(l)), 'no FAIL BATCH').toEqual([]);
      expect(since.filter(l => / 001 /.test(l)), 'not registered yet').toEqual([]);
      c.send('CAP END');
      await c.waitFor(/ 001 /, from, 20000);
      await c.waitFor(/ (376|422) /, from, 15000);
      await sleep(400);
      const holdFrom = c.lines.length;
      c.send('BOUNCER SET HOLD off');
      await c.waitFor(/ NOTE | FAIL |BOUNCER.*SETTINGS_UPDATED/, holdFrom, 5000).catch(() => '');
      expect(c.lines.filter(l => /^ERROR /.test(l)), 'no ERROR').toEqual([]);
    });
  }, 90000);

  it('5 a member longer than a member can be fails the metadata batch', async () => {
    // 585 bytes as sent, one more than a member can be: "batch" given twice
    // (both naming the batch: the tag rule checks keys only) in front of a
    // body padded with a source prefix.  The batch fails with FAIL BATCH
    // METADATA_BATCH_INVALID, no context parameter, the description naming
    // the reference; nothing of it is subscribed.
    const s = await plain('bm5s');
    const ref = ref64('bm5');
    const tags = `@batch=${ref};batch=${ref} `;
    const cmd = 'METADATA * SUB bfm5.k2';
    const long = `${tags}:${'p'.repeat(585 - tags.length - 2 - cmd.length)} ${cmd}`;
    expect(Buffer.byteLength(long)).toBe(585);
    const mark = s.allParsedLines.length;
    oneWrite(s, mdBatch(ref, '*', [`@batch=${ref} METADATA * SUB bfm5.k1`, long]));
    const outcome = await killedOr(s, pingPong(s, 15000), 15000);
    expect(outcome, 'a PING after the batch is answered').toBe('done');
    const fails = failsBatch(s, mark);
    expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
    expect(fails[0].params.slice(0, 2), fails[0].raw).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
    expect(fails[0].params.length, `no context parameter: ${fails[0].raw}`).toBe(3);
    expect(fails[0].params[2], fails[0].raw).toContain(ref);
    expect(subAnswers(s, mark), 'no -sub answer').toEqual([]);
    const listMark = s.allParsedLines.length;
    s.send('METADATA * SUBS');
    await sync(s);
    expect(s.allParsedLines.slice(listMark).filter(m => m.command === '772').map(m => m.raw),
      'nothing subscribed').toEqual([]);
    expect(errors(s), 'no ERROR').toEqual([]);
  }, 60000);

  it('6 a full metadata batch and a full multiline batch written at once behind a closed gate are an Excess Flood', async () => {
    // A guard that two batches written at once are not given room each.  A
    // metadata batch of 100 members of 400 bytes and a multiline batch of
    // 100 members of 400 bytes (about 40.3 KB each, 80.7 KB both) wait
    // unparsed together behind a closed gate: either alone is within the
    // normal size plus its own room, the two pass the normal size plus the
    // larger room (70,990), and the client is dropped for Excess Flood.
    // Nothing of either is parsed, so only the first opening is in flight
    // (the scan remembers one): a build that summed the rooms of the kinds
    // in flight would drop it too.  The proof of "never the sum" is case 7.
    // Both meters off for the case.
    await withSetting('METADATA_BATCH_METER_WINDOW', 0, async () => {
      await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
        const chan = uniqueChannel('bm6');
        const s = await lagged('bm6s', { chan, multiline: true });
        const mdRef = newRef();
        const md = mdBatch(mdRef, '*', Array.from({ length: 100 }, () => mdMember(mdRef, 'bfm6.k', 400)));
        const mlRef = newRef();
        const ml = [`BATCH +${mlRef} draft/multiline ${chan}`, ...mlMembers(mlRef, chan, 'g6', 100, 400), `BATCH -${mlRef}`];
        expect(bytes(md) + 100, 'the metadata batch alone (and a waiting PING) fits').toBeLessThan(NORMAL + MD_ROOM);
        expect(bytes(ml) + 100, 'the multiline batch alone fits').toBeLessThan(NORMAL + ML_ROOM);
        expect(bytes(md) + bytes(ml), 'the two do not fit one room').toBeGreaterThan(NORMAL + ML_ROOM);
        expect(bytes(md) + bytes(ml), 'they would fit both rooms').toBeLessThan(NORMAL + MD_ROOM + ML_ROOM);
        await closeGate(s);
        oneWrite(s, [...md, ...ml]);
        const outcome = await killedOr(s, pingPong(s, 30000), 30000);
        expect(outcome, 'dropped for Excess Flood').toBe('killed (Excess Flood)');
      });
    });
  }, 150000);

  it('7 a metadata batch open and a multiline tail live at once: the room is one batch\'s, never the sum', async () => {
    // Both kinds in flight on purpose: a metadata batch is OPEN and a
    // multiline opening behind it is refused by the limit on openings
    // (BATCH_RATE_LIMIT 1, the minute's one opening taken by the metadata
    // batch; the limit is checked before the replace, so the metadata batch
    // stays open), which starts the multiline TAIL.  Both are set up with
    // the gate open; then the gate is closed inside the open batch (PINGs,
    // 2 s each, with CLIENT_BATCH_TIMEOUT raised to 120 so neither the open
    // batch nor the tail ends meanwhile), and the refused batch's dead
    // lines and the open batch's members are written at once: 76,180 bytes
    // waiting unparsed together, over the normal size plus the larger room
    // (70,990) and within the normal size plus both rooms (129,800).  A
    // server giving one batch's room drops the client for Excess Flood; one
    // summing the kinds' rooms keeps it (RED against a throwaway build whose
    // batch_room() returns the sum).  It does not tell the larger room from
    // the smaller (either drops the client): case 8 does.  No batch is
    // closed: the meters take nothing.
    await withSetting('BATCH_RATE_LIMIT', 1, async () => {
      await withSetting('CLIENT_BATCH_TIMEOUT', 120, async () => {
        const chan = uniqueChannel('bm7');
        const s = await lagged('bm7s', { chan, multiline: true });
        // 64-byte references: every line below is 584 bytes as sent, a
        // 512-byte body (a longer body would be cut to 512 as it is read,
        // recv_clip(), and the queue would hold less than was written).
        const mdRef = ref64('bm7d');
        const mlRef = ref64('bm7m');
        const mark = s.allParsedLines.length;
        s.send(`BATCH +${mdRef} ${MD_CAP} *`);
        s.send(`BATCH +${mlRef} draft/multiline ${chan}`);
        await sync(s);
        const fails = failsBatch(s, mark);
        expect(fails.map(m => m.params.slice(1, 3)), `the multiline opening refused, nothing else: ${fails.map(m => m.raw).join(' | ')}`)
          .toEqual([['RATE_LIMIT_EXCEEDED', mlRef]]);
        await closeGate(s);
        const dead = mlMembers(mlRef, chan, 'g7', 60, 584);
        const mem = Array.from({ length: 70 }, () => mdMember(mdRef, 'bfm7.k', 584));
        expect([...dead, ...mem].every(l => Buffer.byteLength(l) === 584), 'every line 584 bytes').toBe(true);
        const both = bytes(dead) + bytes(mem);
        console.log(`[batch-flood-room-metadata] 7: ${bytes(dead)} dead multiline + ${bytes(mem)} metadata members = ${both} bytes`);
        expect(both, 'over the normal size plus the larger room').toBeGreaterThan(NORMAL + Math.max(MD_ROOM, ML_ROOM) + 3000);
        expect(both + 100, 'within the normal size plus both rooms').toBeLessThan(NORMAL + MD_ROOM + ML_ROOM);
        expect(bytes(dead) + 100, 'the dead lines alone fit the tail\'s room').toBeLessThan(NORMAL + ML_ROOM);
        expect(bytes(mem) + 100, 'the members alone fit the open batch\'s room').toBeLessThan(NORMAL + MD_ROOM);
        oneWrite(s, [...dead, ...mem]);
        const outcome = await killedOr(s, pingPong(s, 30000), 30000);
        expect(outcome, 'dropped for Excess Flood').toBe('killed (Excess Flood)');
      });
    });
  }, 150000);

  it('8 a multiline batch waiting behind an open metadata batch gets the larger room: both taken', async () => {
    // METADATA_BATCH_MAX_LINES 20: the metadata room is 20 x 586 + 210 =
    // 11,930 (21,657 with the normal size), the multiline room stays 61,263
    // (70,990).  A metadata batch is OPENED with the gate open; then the
    // gate is closed inside it (CLIENT_BATCH_TIMEOUT 120, so it does not
    // time out meanwhile), and its members, its end and a whole multiline
    // batch of 50 members are written at once: about 30 KB waiting unparsed
    // together, over the normal size plus the metadata room and within the
    // normal size plus the multiline room.  The room while a batch is in
    // flight is the larger over every kind the client may send, so both
    // are taken.  (A server giving the open batch's own kind's room drops
    // the client for Excess Flood: the unit truth table,
    // batch_meter_cmocka test_room_in_flight, is the RED.)  Multiline
    // members are padded with a source prefix (max-bytes counts the text
    // only).  Both meters off for the case.
    const MD_LINES = 20;
    const mdRoom20 = MD_LINES * 586 + 210;
    await withSetting('METADATA_BATCH_MAX_LINES', MD_LINES, async () => {
      await withSetting('CLIENT_BATCH_TIMEOUT', 120, async () => {
        await withSetting('METADATA_BATCH_METER_WINDOW', 0, async () => {
          await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
            const chan = uniqueChannel('bm8');
            const w = await createClientOnServer(PRIMARY_SERVER);
            clients.push(w);
            await w.capLs(302);
            const wr = await w.capReq(['batch', 'draft/multiline', 'message-tags']);
            expect(wr.nak, 'CAP REQ').toEqual([]);
            w.capEnd();
            w.register(uniqueNick('bm8w'));
            await w.waitForNumeric('001', 15000);
            await w.waitForNumeric(['376', '422'], 15000);
            w.send(`JOIN ${chan}`);
            await w.waitForJoin(chan, undefined, 10000);
            const s = await lagged('bm8s', { chan, multiline: true });
            const mdRef = ref64('bm8d');
            const mlRef = ref64('bm8m');
            const key = 'bfm8.k';
            let mark = s.allParsedLines.length;
            s.send(`BATCH +${mdRef} ${MD_CAP} *`);
            await sync(s);
            expect(failsBatch(s, mark).map(m => m.raw), 'the metadata batch is open').toEqual([]);
            await closeGate(s);
            const md = [mdMember(mdRef, key, 100), mdMember(mdRef, key, 100), `BATCH -${mdRef}`];
            const mlMem: string[] = [];
            for (let i = 0; i < 50; i++) {
              const tail = ` PRIVMSG ${chan} :g8-${String(i).padStart(2, '0')} text`;
              const head = `@batch=${mlRef} :`;
              mlMem.push(`${head}${'p'.repeat(584 - head.length - tail.length)}${tail}`);
            }
            expect(mlMem.every(l => Buffer.byteLength(l) === 584), 'every multiline member 584 bytes').toBe(true);
            const ml = [`BATCH +${mlRef} draft/multiline ${chan}`, ...mlMem, `BATCH -${mlRef}`];
            const all = bytes(md) + bytes(ml);
            console.log(`[batch-flood-room-metadata] 8: ${bytes(md)} metadata + ${bytes(ml)} multiline = ${all} bytes`);
            expect(all, 'over the normal size plus the metadata room').toBeGreaterThan(NORMAL + mdRoom20 + 3000);
            expect(all + 100, 'within the normal size plus the multiline room').toBeLessThan(NORMAL + ML_ROOM);
            mark = s.allParsedLines.length;
            oneWrite(s, [...md, ...ml]);
            const done = (async (): Promise<void> => {
              await awaitMetadataBatchAnswer(s, mark, [METADATA_BATCH_SUB], 40000);
              await w.waitForParsedLine(m => m.command === 'PRIVMSG'
                && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
                && (m.params[1] ?? '').startsWith('g8-49 '), 40000);
            })();
            const outcome = await killedOr(s, done, 40000);
            expect(outcome, 'both taken, not killed').toBe('done');
            expect(subOks(s, mark, key).length, 'a 770 per metadata member').toBe(2);
            expect(w.allParsedLines.filter(m => m.command === 'PRIVMSG'
              && (m.params[1] ?? '').startsWith('g8-')).length, 'all 50 multiline lines delivered').toBe(50);
            expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
            expect(errors(s), 'no ERROR').toEqual([]);
          });
        });
      });
    });
  }, 180000);
});
