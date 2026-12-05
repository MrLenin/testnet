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
 * Excess Flood: room for one client batch in flight.
 *
 * A client is dropped with "Excess Flood" when its unparsed input passes
 * its class's receive queue plus one full message (9,727 bytes on the
 * bed), decided on every read BEFORE the lines are parsed.  A legal
 * draft/multiline batch can be about 61 KB as sent.  A connection using
 * draft/multiline gets room for ONE batch (batch_meter_room_multiline():
 * max-lines members at their largest, 609 bytes -- a 512-byte body with
 * "@batch=<64-byte reference>;draft/multiline-concat " in front and CR LF
 * -- plus 363 for an untagged opening and closing line: 100 x 609 + 363 =
 * 61,263 bytes; with the normal size, 70,990) on top of that, only while
 * a batch is in flight: one is open, or its opening line waits in the
 * unparsed queue (found by one scan of the queue; input queued ahead of it
 * is held to the normal size), or a batch just stopped and its lines are
 * still arriving (its tail).  With no batch in flight the normal size
 * applies, capability or not.  There is no limit on a batch's total size
 * as sent beyond max-lines and the draft's max-bytes (text only); a
 * single member longer than a member can be (607 bytes without its line
 * ending) fails the batch, FAIL BATCH MULTILINE_INVALID.
 *
 * Every batch here is written with ONE socket write (oneWrite()), so the
 * server may read it in one go, as TLS hands it over.  Cases 2-6 need
 * fake lag (port 6675, class RequireSASL, 2 and 120, logged in by SASL),
 * and case 8: the lines wait unparsed behind the 10-second gate there.
 * Case 9 is case 1 over TLS (6697) from a client registered and logged
 * in by SASL.  Seven pool accounts in all.  The others send from 6667 (no
 * fake lag, not logged in): the account pool holds ten accounts and a
 * lagged sender keeps its own until afterAll.
 */

const LAG_PORT = 6675;
const MD_CAP = 'evilnet.github.io/metadata-batch';
const NORMAL = 9727;
const MD_ROOM = 100 * 586 + 210;      // 58,810: the metadata batch's room, the smaller
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const newRef = (): string => `bf${uniqueId().slice(0, 6)}`;

/** `@batch=<ref> PRIVMSG <target> :<tag>-<i> xxx...`, each @a size bytes
 * long as sent (without the line ending). */
function members(ref: string, target: string, tag: string, n: number, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const head = `@batch=${ref} PRIVMSG ${target} :${tag}-${String(i).padStart(2, '0')} `;
    out.push(head + 'x'.repeat(Math.max(1, size - head.length)));
  }
  return out;
}

/** A whole batch: its opening, @a lines, its end. */
function batch(ref: string, target: string, lines: string[]): string[] {
  return [`BATCH +${ref} draft/multiline ${target}`, ...lines, `BATCH -${ref}`];
}

const bytes = (lines: string[]): number => lines.reduce((n, l) => n + Buffer.byteLength(l) + 2, 0);

const TLS_PORT = Number(process.env.IRC_TLS_PORT || 6697);

/** A bare IRC connection over TLS (the shared clients speak plain TCP):
 * every line kept, PINGs answered.  The bed serves a self-signed chain;
 * the server's identity is not what is tested.  A copy of
 * batch-flood-room-metadata.test.ts's (the shared helper files hold other
 * work). */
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

describe('Excess Flood: room for one batch in flight', () => {
  let oper: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const tlsClients: TlsLines[] = [];
  const accounts: string[] = [];

  async function sync(c: RawSocketClient, timeout = 30000): Promise<void> {
    const token = `bfs${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), timeout);
  }

  /** Is a PING sent now answered within @a ms? */
  async function pongWithin(c: RawSocketClient, ms: number): Promise<boolean> {
    const token = `bfp${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    try {
      await c.waitForLine(new RegExp(`PONG .*${token}`), ms);
      return true;
    } catch {
      return false;
    }
  }

  /** Push @a s's fake-lag clock to the 10-second gate: PINGs (2 s each)
   * one at a time, each answered at once, until one is not answered within
   * 1.5 s -- that one then waits behind the gate.  How many depends on the
   * 20 s post-registration credit left after the commands of the set-up
   * (about 8 PINGs to spend it), then 5 more to put the clock 10 s ahead.
   * At most 30.
   * @return How many PINGs were sent. */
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
   * own (held until afterAll), in @a chan when given, with @a extraCaps. */
  async function lagged(prefix: string, chan?: string, nick = uniqueNick(prefix),
                        extraCaps: string[] = []): Promise<RawSocketClient> {
    const acc = await getTestAccount();
    if (acc.fromPool) accounts.push(acc.account);
    const c = await createRawSocketClient(PRIMARY_SERVER.host, LAG_PORT);
    clients.push(c);
    await c.capLs();
    const r = await c.capReq(['sasl', 'batch', 'draft/multiline', 'message-tags', ...extraCaps]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acc.account, acc.password);
    expect(res.success, `SASL PLAIN ${acc.account}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    c.register(nick);
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    if (chan) {
      c.send(`JOIN ${chan}`);
      await c.waitForJoin(chan, undefined, 10000);
    }
    return c;
  }

  /** A client on 6667 (no fake lag), not logged in, using draft/multiline,
   * in @a chan. */
  async function plain(prefix: string, chan: string, extraCaps: string[] = []): Promise<RawSocketClient> {
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    await c.capLs();
    const r = await c.capReq(['batch', 'draft/multiline', 'message-tags', ...extraCaps]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 15000);
    await c.waitForNumeric(['376', '422'], 15000);
    c.send(`JOIN ${chan}`);
    await c.waitForJoin(chan, undefined, 10000);
    return c;
  }

  /** The lines @a w received in @a chan whose text starts with @a tag. */
  function received(w: RawSocketClient, chan: string, tag: string): string[] {
    return w.allParsedLines.filter(m => (m.command === 'PRIVMSG' || m.command === 'NOTICE')
      && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
      && (m.params[1] ?? '').startsWith(`${tag}-`)).map(m => m.raw);
  }

  /** @a w has received the line of @a chan whose text starts "<tag>-<i> ". */
  async function receivedLine(w: RawSocketClient, chan: string, tag: string, i: number,
                              timeout: number): Promise<void> {
    const head = `${tag}-${String(i).padStart(2, '0')} `;
    await w.waitForParsedLine(m => m.command === 'PRIVMSG'
      && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
      && (m.params[1] ?? '').startsWith(head), timeout);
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
    const token = `bfq${uniqueId().slice(0, 6)}`;
    s.send(`PING :${token}`);
    return s.waitForLine(new RegExp(`PONG .*${token}`), ms);
  }
  const failsBatch = (c: RawSocketClient, from: number): IRCMessage[] =>
    c.allParsedLines.slice(from).filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH');

  beforeAll(async () => {
    oper = await createClientOnServer(PRIMARY_SERVER);
    await oper.capLs();
    oper.capEnd();
    oper.register(`bfop${uniqueId().slice(0, 5)}`);
    await oper.waitForNumeric('001', 15000);
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    oper.send('RESET MULTILINE_METER_WINDOW');
    oper.send('RESET METADATA_BATCH_METER_WINDOW');
    oper.send('RESET BATCH_RATE_LIMIT');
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
      oper.send('RESET MULTILINE_METER_WINDOW');
      oper.send('RESET METADATA_BATCH_METER_WINDOW');
      oper.send('RESET BATCH_RATE_LIMIT');
      await sync(oper);
    } catch (e) { console.warn(`[cleanup] settings: ${e}`); }
    try { oper.send('QUIT'); oper.close(); } catch { /* gone */ }
    for (const a of accounts) releaseTestAccount(a);
    accounts.length = 0;
  });

  it('1 a full batch written at once is delivered, not killed', async () => {
    // 60 members of 250 bytes: about 15.6 KB of text (under max-bytes,
    // 16,384), about 15.2 KB on the wire with its opening and end: over the
    // 9,727 a connection may hold unparsed.  RED only when the whole write
    // is one read (no fake lag here: what a read brings is parsed at once);
    // case 2 is the deterministic proof of the room.
    const chan = uniqueChannel('bf1');
    const w = await plain('bf1w', chan);
    const s = await plain('bf1s', chan);
    const ref = newRef();
    const lines = batch(ref, chan, members(ref, chan, 'f1', 60, 250));
    expect(bytes(lines)).toBeGreaterThan(9727);
    oneWrite(s, lines);
    await receivedLine(w, chan, 'f1', 59, 15000);
    expect(received(w, chan, 'f1').length, 'all 60 lines delivered').toBe(60);
    expect(await pongWithin(s, 5000), 'the sender is still here').toBe(true);
    expect(errors(s), 'no ERROR').toEqual([]);
  }, 60000);

  it('2 a batch sent while the fake-lag clock is ten seconds ahead waits and is delivered', async () => {
    // The meter off for this case (MULTILINE_METER_WINDOW 0): this batch's
    // price (about 4 min) would otherwise stay on the pool account after the
    // file.  The meter is not what this case is about: members of the open
    // batch add nothing to the fake-lag clock either way.
    await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
      const chan = uniqueChannel('bf2');
      const w = await plain('bf2w', chan);
      const s = await lagged('bf2s', chan);
      await closeGate(s);
      // One more PING waits behind it, so the clock is still past the gate
      // when the batch arrives; then the whole batch in one write.
      s.send('PING :bf2-ahead');
      const ref = newRef();
      const lines = batch(ref, chan, members(ref, chan, 'f2', 60, 250));
      expect(bytes(lines)).toBeGreaterThan(9727);
      oneWrite(s, lines);
      const outcome = await killedOr(s, receivedLine(w, chan, 'f2', 59, 30000), 30000);
      expect(outcome, 'delivered within 30 s, not killed').toBe('done');
      expect(received(w, chan, 'f2').length, 'all 60 lines delivered').toBe(60);
      expect(errors(s), 'no ERROR').toEqual([]);
      await sync(s);
    });
  }, 120000);

  it('3 the lines of a failed batch arriving at once do not kill the client', async () => {
    // The room of a batch's TAIL: a batch has stopped (here its opening is
    // refused by the limit on openings) and its lines are still arriving.
    // Behind a closed gate: the refused opening is reached only once the
    // gate opens; its own ordinary charge (2 s) closes the gate again, and
    // its 60 lines (250 bytes: 2 s each as dead ones, all absorbed by the
    // thrown-away clock's window of 360) and its end wait, about 15.3 KB
    // over the normal size, while no batch is open and no opening waits:
    // only the tail gives them room.  The process timer (every 2 s) and a
    // PING sent after them make the check run while they wait.  Without
    // the tail's room the client is dropped for Excess Flood there.
    await withSetting('BATCH_RATE_LIMIT', 1, async () => {
      const chan = uniqueChannel('bf3');
      const w = await plain('bf3w', chan);
      const s = await lagged('bf3s', chan);
      // The one opening the minute allows.
      const first = newRef();
      oneWrite(s, batch(first, chan, members(first, chan, 'f3a', 2, 100)));
      await receivedLine(w, chan, 'f3a', 1, 10000);
      await closeGate(s);
      const mark = s.allParsedLines.length;
      const ref = newRef();
      const lines = batch(ref, chan, members(ref, chan, 'f3b', 60, 250));
      expect(bytes(lines) - Buffer.byteLength(lines[0]) - 2, 'what follows the opening').toBeGreaterThan(9727);
      oneWrite(s, lines);
      const outcome = await killedOr(s, pingPong(s, 30000), 30000);
      expect(outcome, 'a PING after them is answered, the client not killed').toBe('done');
      expect(errors(s), 'no ERROR').toEqual([]);
      const fails = failsBatch(s, mark);
      expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
      expect(fails[0].params.slice(1, 3), fails[0].raw).toEqual(['RATE_LIMIT_EXCEEDED', ref]);
      const ctl = `ctl${uniqueId().slice(0, 6)}`;
      s.send(`PRIVMSG ${chan} :${ctl}`);
      await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '') === ctl, 30000);
      expect(received(w, chan, 'f3b'), 'nothing of the refused batch').toEqual([]);
    });
  }, 150000);

  it('4 without a batch the normal size still applies', async () => {
    // draft/multiline negotiated, no batch: 50 PRIVMSGs of 400 bytes to
    // itself (20 KB) in one write.  Each is charged (5 s): the credit goes
    // after a few, the gate closes after a few more, and the rest wait
    // unparsed -- if the write is not already one read over the size.
    const nick = uniqueNick('bf4s');
    const s = await lagged('bf4s', undefined, nick);
    const lines: string[] = [];
    for (let i = 0; i < 50; i++) {
      const head = `PRIVMSG ${nick} :f4-${String(i).padStart(2, '0')} `;
      lines.push(head + 'y'.repeat(400 - head.length));
    }
    expect(bytes(lines)).toBeGreaterThan(20000);
    oneWrite(s, lines);
    const err = await s.waitForLine(/^ERROR /, 20000);
    expect(err).toMatch(/Excess Flood/);
  }, 60000);

  it('5 a batch of members at their largest, queued whole, fits the room and is delivered', async () => {
    // The room holds max-lines members at their largest by construction.
    // Every member here is 607 bytes as sent (609 with CR LF): a 64-byte
    // reference, draft/multiline-concat, and a 512-byte body padded with an
    // (ignored) source prefix, 20 bytes of text.  100 of them with the
    // opening and the end: about 61.1 KB, written at once behind a closed
    // gate, so the whole batch waits unparsed together (deterministic,
    // whatever the reads).  The meter is off for the case (its price,
    // about 12 min, would stay on the pool account).
    await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
      const chan = uniqueChannel('bf5');
      const w = await plain('bf5w', chan);
      const s = await lagged('bf5s', chan);
      const ref = `bf5${uniqueId()}`.padEnd(64, 'r');
      const mem: string[] = [];
      for (let i = 0; i < 100; i++) {
        const text = `f5-${String(i).padStart(2, '0')} ${'z'.repeat(14)}`;   // 20 bytes
        const tail = ` PRIVMSG ${chan} :${text}`;
        const body = `:${'p'.repeat(512 - 1 - tail.length)}${tail}`;          // 512 bytes
        mem.push(`@batch=${ref};draft/multiline-concat ${body}`);
      }
      expect(mem.every(l => Buffer.byteLength(l) === 607), 'each member 607 bytes').toBe(true);
      const lines = batch(ref, chan, mem);
      expect(bytes(lines), 'over the normal size, within the room').toBeGreaterThan(61000);
      await closeGate(s);
      const mark = s.allParsedLines.length;
      oneWrite(s, lines);
      const outcome = await killedOr(s, receivedLine(w, chan, 'f5', 99, 30000), 30000);
      expect(outcome, 'delivered, not killed').toBe('done');
      expect(received(w, chan, 'f5').length, 'all 100 lines delivered').toBe(100);
      expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
      expect(errors(s), 'no ERROR').toEqual([]);
    });
  }, 120000);

  it('6 two full batches written at once behind a closed gate are an Excess Flood', async () => {
    // Room for ONE batch (option A).  Two batches of 100 members of 400
    // bytes (about 40.3 KB each, 80.6 KB both) wait unparsed together
    // behind a closed gate: either alone is far within the normal size plus
    // the room (70,990), the two pass it, and the client is dropped for
    // Excess Flood.  The meter is off for the case.
    await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
      const chan = uniqueChannel('bf6');
      await plain('bf6w', chan);
      const s = await lagged('bf6s', chan);
      const all: string[][] = [];
      for (const tag of ['g1', 'g2']) {
        const ref = newRef();
        all.push(batch(ref, chan, members(ref, chan, tag, 100, 400)));
      }
      const one = Math.max(bytes(all[0]), bytes(all[1]));
      const both = bytes(all[0]) + bytes(all[1]);
      expect(one + 100, 'either batch alone (and a waiting PING) fits').toBeLessThan(70990);
      expect(both, 'the two do not').toBeGreaterThan(70990);
      await closeGate(s);
      oneWrite(s, [...all[0], ...all[1]]);
      const outcome = await killedOr(s, pingPong(s, 30000), 30000);
      expect(outcome, 'dropped for Excess Flood').toBe('killed (Excess Flood)');
    });
  }, 120000);

  it('7 a member longer than a member can be fails the batch', async () => {
    // 608 bytes as sent, one more than a member can be: "batch" given twice
    // (both naming the batch: the tag rule checks keys only) in front of a
    // 465-byte body.  The batch fails with FAIL BATCH MULTILINE_INVALID, no
    // context parameter, the description naming the reference; nothing of
    // it is delivered.
    const chan = uniqueChannel('bf7');
    const w = await plain('bf7w', chan);
    const s = await plain('bf7s', chan);
    const ref = `bf7${uniqueId()}`.padEnd(64, 'r');
    const tags = `@batch=${ref};batch=${ref} `;
    const text = 'f7-01 long';
    const tail = ` PRIVMSG ${chan} :${text}`;
    const long = `${tags}:${'p'.repeat(608 - tags.length - 1 - tail.length)}${tail}`;
    expect(Buffer.byteLength(long)).toBe(608);
    const mark = s.allParsedLines.length;
    oneWrite(s, batch(ref, chan, [`@batch=${ref} PRIVMSG ${chan} :f7-00 short`, long]));
    const outcome = await killedOr(s, pingPong(s, 15000), 15000);
    expect(outcome, 'a PING after the batch is answered').toBe('done');
    const fails = failsBatch(s, mark);
    expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
    expect(fails[0].params.slice(0, 2), fails[0].raw).toEqual(['BATCH', 'MULTILINE_INVALID']);
    expect(fails[0].params.length, `no context parameter: ${fails[0].raw}`).toBe(3);
    expect(fails[0].params[2], fails[0].raw).toContain(ref);
    const ctl = `ctl${uniqueId().slice(0, 6)}`;
    s.send(`PRIVMSG ${chan} :${ctl}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '') === ctl, 10000);
    expect(received(w, chan, 'f7'), 'nothing of the failed batch').toEqual([]);
    expect(errors(s), 'no ERROR').toEqual([]);
  }, 60000);

  it('8 a multiline batch and a metadata batch written back to back within one batch of room are both taken', async () => {
    // A guard that two batches of two kinds written back to back are both
    // carried out: a multiline batch and then a metadata batch, about
    // 56.6 KB together, written at once behind a closed gate so both wait
    // unparsed together.  The whole write is queued under the room the
    // multiline opening, found waiting first, gives before anything is
    // parsed (one batch's room of the larger kind the client may send), so
    // the metadata room is not what this case tests: a build without a
    // metadata room passes it too.  (The larger room given behind a metadata
    // batch in flight is batch-flood-room-metadata.test.ts case 8.)  Sized
    // under the smaller room (58,810) so that it holds whichever kind's
    // room counts.  Members are padded with a source prefix (not counted
    // by either kind's max-bytes; every SUB names one key).  Both meters
    // off for the case (the two prices, 288 s each, would stay on the pool
    // account).
    await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
      await withSetting('METADATA_BATCH_METER_WINDOW', 0, async () => {
        const chan = uniqueChannel('bf8');
        const w = await plain('bf8w', chan);
        const s = await lagged('bf8s', chan, uniqueNick('bf8s'), ['draft/metadata-2', MD_CAP]);
        // 64-byte references; every member 584 bytes as sent: the tag
        // "@batch=<64> " (72) in front of a 512-byte body.
        const mlRef = `bf8m${uniqueId()}`.padEnd(64, 'r');
        const mlMem: string[] = [];
        for (let i = 0; i < 48; i++) {
          const tail = ` PRIVMSG ${chan} :f8-${String(i).padStart(2, '0')} text`;
          mlMem.push(`@batch=${mlRef} :${'p'.repeat(584 - `@batch=${mlRef} :`.length - tail.length)}${tail}`);
        }
        const ml = batch(mlRef, chan, mlMem);
        const mdRef = `bf8d${uniqueId()}`.padEnd(64, 'r');
        const key = 'bf8.k';
        const mdMem: string[] = [];
        for (let i = 0; i < 48; i++) {
          const tags = `@batch=${mdRef} `;
          const cmd = `METADATA * SUB ${key}`;
          mdMem.push(`${tags}:${'p'.repeat(584 - tags.length - cmd.length - 2)} ${cmd}`);
        }
        const md = [`BATCH +${mdRef} ${MD_CAP} *`, ...mdMem, `BATCH -${mdRef}`];
        expect([...mlMem, ...mdMem].every(l => Buffer.byteLength(l) === 584), 'every member 584 bytes').toBe(true);
        const both = bytes(ml) + bytes(md);
        console.log(`[batch-flood-room] 8: ${bytes(ml)} multiline + ${bytes(md)} metadata = ${both} bytes`);
        expect(both, 'far over the normal size').toBeGreaterThan(5 * NORMAL);
        expect(both + 100, 'both (and a waiting PING) within one metadata room').toBeLessThan(MD_ROOM);
        await closeGate(s);
        const mark = s.allParsedLines.length;
        oneWrite(s, [...ml, ...md]);
        const done = (async (): Promise<void> => {
          await receivedLine(w, chan, 'f8', 47, 40000);
          await awaitMetadataBatchAnswer(s, mark, [METADATA_BATCH_SUB], 40000);
        })();
        const outcome = await killedOr(s, done, 40000);
        expect(outcome, 'both taken, not killed').toBe('done');
        expect(received(w, chan, 'f8').length, 'all 48 multiline lines delivered').toBe(48);
        expect(s.allParsedLines.slice(mark).filter(m => m.command === '770'
          && m.params[m.params.length - 1] === key).length, 'a 770 per metadata member').toBe(48);
        expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
        expect(errors(s), 'no ERROR').toEqual([]);
      });
    });
  }, 150000);

  it('9 a full batch written at once over TLS by a registered client is delivered, not killed', async () => {
    // Case 1 over TLS (6697, class Bouncer: fake lag 2 and 120), from a
    // client registered and logged in by SASL, as production clients
    // connect: 60 members of 250 bytes, about 15.2 KB on the wire, in one
    // write.  The server reads TLS a record at a time (up to 16 KB) and
    // keeps reading while OpenSSL holds decrypted data, so the whole write
    // can be queued in one go, over the 9,727 a connection may hold
    // unparsed: the batch's opening, found waiting, gives it room.
    const chan = uniqueChannel('bf9');
    const w = await plain('bf9w', chan);
    const acc = await getTestAccount();
    if (acc.fromPool) accounts.push(acc.account);
    const c = new TlsLines();
    tlsClients.push(c);
    await c.connect(PRIMARY_SERVER.host, TLS_PORT);
    c.send('CAP LS 302');
    await c.waitFor(/ CAP \S+ LS :/, 0, 10000);
    let from = c.lines.length;
    c.send('CAP REQ :sasl batch draft/multiline message-tags');
    expect(await c.waitFor(/ CAP \S+ (ACK|NAK) /, from, 10000), 'CAP REQ').toMatch(/ ACK /);
    from = c.lines.length;
    c.send('AUTHENTICATE PLAIN');
    await c.waitFor(/(^|\s)AUTHENTICATE \+$/, from, 10000);
    from = c.lines.length;
    c.send(`AUTHENTICATE ${Buffer.from(`${acc.account}\0${acc.account}\0${acc.password}`).toString('base64')}`);
    expect(await c.waitFor(/ (903|904|905) /, from, 20000), `SASL PLAIN ${acc.account}`).toMatch(/ 903 /);
    const nick = uniqueNick('bf9s');
    c.send(`NICK ${nick}`);
    c.send(`USER ${nick} 0 * :batch flood room over TLS`);
    c.send('CAP END');
    await c.waitFor(/ 001 /, from, 20000);
    await c.waitFor(/ (376|422) /, from, 15000);
    await sleep(400);
    from = c.lines.length;
    c.send('BOUNCER SET HOLD off');
    await c.waitFor(/ NOTE | FAIL |BOUNCER.*SETTINGS_UPDATED/, from, 5000).catch(() => '');
    from = c.lines.length;
    c.send(`JOIN ${chan}`);
    await c.waitFor(new RegExp(` JOIN :?${chan.replace(/[#.]/g, m => `\\${m}`)}( |$)`, 'i'), from, 10000);
    const ref = newRef();
    const lines = batch(ref, chan, members(ref, chan, 'f9', 60, 250));
    expect(bytes(lines)).toBeGreaterThan(NORMAL);
    from = c.lines.length;
    c.write(lines.map(l => `${l}\r\n`).join(''));
    const outcome = await Promise.race([
      c.waitFor(/^ERROR /, from, 20000).then(l => `killed (${l.replace(/^.*\(([^()]*)\)\s*$/, '$1')})`, () => 'timeout'),
      receivedLine(w, chan, 'f9', 59, 20000).then(() => 'done', () => 'timeout'),
    ]);
    expect(outcome, 'delivered, not killed').toBe('done');
    expect(received(w, chan, 'f9').length, 'all 60 lines delivered').toBe(60);
    const since = c.lines.slice(from);
    expect(since.filter(l => / FAIL BATCH /.test(l)), 'no FAIL BATCH').toEqual([]);
    const tok = `bf9p${uniqueId().slice(0, 6)}`;
    c.send(`PING :${tok}`);
    await c.waitFor(new RegExp(`PONG .*${tok}`), from, 10000);
    expect(c.lines.filter(l => /^ERROR /.test(l)), 'no ERROR').toEqual([]);
  }, 90000);
});
