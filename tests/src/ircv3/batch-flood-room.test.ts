import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, authenticateSaslPlain,
  getTestAccount, releaseTestAccount, IRCMessage,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { setFeature } from '../helpers/trim-stats.js';

/**
 * Excess Flood: room for one client batch in flight.
 *
 * A client is dropped with "Excess Flood" when its unparsed input passes
 * its class's receive queue plus one full message (9,727 bytes on the
 * bed), decided on every read BEFORE the lines are parsed.  A legal
 * draft/multiline batch can be about 47 KB as sent.  A connection using
 * draft/multiline gets room for ONE batch (batch_meter_room_multiline():
 * 100 x 307 + 16,384 + 362 = 47,446 bytes) on top of that, only while a
 * batch is in flight: one is open, or its opening line waits in the
 * unparsed queue (found by one scan of the queue; input queued ahead of it
 * is held to the normal size), or a batch just stopped and its lines are
 * still arriving (its tail).  With no batch in flight the normal size
 * applies, capability or not.  The same figure bounds a batch: members
 * whose size as sent passes it fail it, FAIL BATCH MULTILINE_MAX_BYTES.
 *
 * Every batch here is written with ONE socket write (oneWrite()), so the
 * server may read it in one go, as TLS hands it over.  Cases 2, 3 and 4
 * need fake lag (port 6675, class RequireSASL, 2 and 120, logged in by
 * SASL): the lines wait unparsed behind the 10-second gate there.  The
 * others send from 6667 (no fake lag, not logged in): the account pool
 * holds ten accounts and a lagged sender keeps its own until afterAll.
 */

const LAG_PORT = 6675;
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

describe('Excess Flood: room for one batch in flight', () => {
  let oper: RawSocketClient;
  const clients: RawSocketClient[] = [];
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
   * own (held until afterAll), in @a chan when given. */
  async function lagged(prefix: string, chan?: string, nick = uniqueNick(prefix)): Promise<RawSocketClient> {
    const acc = await getTestAccount();
    if (acc.fromPool) accounts.push(acc.account);
    const c = await createRawSocketClient(PRIMARY_SERVER.host, LAG_PORT);
    clients.push(c);
    await c.capLs();
    const r = await c.capReq(['sasl', 'batch', 'draft/multiline', 'message-tags']);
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
  async function plain(prefix: string, chan: string): Promise<RawSocketClient> {
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    await c.capLs();
    const r = await c.capReq(['batch', 'draft/multiline', 'message-tags']);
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
    oper.send('RESET BATCH_RATE_LIMIT');
    await sync(oper);
  }, 60000);

  afterEach(() => {
    for (const c of clients) {
      try { c.send('QUIT'); c.close(); } catch { /* gone */ }
    }
    clients.length = 0;
  });

  afterAll(async () => {
    try {
      oper.send('RESET MULTILINE_METER_WINDOW');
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
      // Push the clock to the 10-second gate: PINGs (2 s each) one at a
      // time, each answered at once, until one is not answered within 1.5 s.
      // How many depends on the 20 s post-registration credit left after
      // the hold command and the JOIN (about 8 PINGs to spend it), then 5
      // more to put the clock 10 s ahead.  At most 30.
      let sent = 0;
      let gated = false;
      for (; sent < 30 && !gated; sent++)
        gated = !(await pongWithin(s, 1500));
      expect(gated, `the gate closed after ${sent} PINGs`).toBe(true);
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
    await withSetting('BATCH_RATE_LIMIT', 1, async () => {
      const chan = uniqueChannel('bf3');
      const w = await plain('bf3w', chan);
      const s = await lagged('bf3s', chan);
      // The one opening the minute allows.
      const first = newRef();
      oneWrite(s, batch(first, chan, members(first, chan, 'f3a', 2, 100)));
      await receivedLine(w, chan, 'f3a', 1, 10000);
      await sleep(3000);   // past the cooldown an older build puts after a batch
      // The next opening is refused by the limit; its 60 lines (250 bytes:
      // 4 s each as ordinary lines, 2 s each as dead ones) and its end come
      // in the same write: about 15.4 KB unparsed.
      const mark = s.allParsedLines.length;
      const ref = newRef();
      const lines = batch(ref, chan, members(ref, chan, 'f3b', 60, 250));
      expect(bytes(lines)).toBeGreaterThan(9727);
      oneWrite(s, lines);
      const outcome = await killedOr(s, pingPong(s, 15000), 15000);
      expect(outcome, 'a PING after them is answered, the client not killed').toBe('done');
      expect(errors(s), 'no ERROR').toEqual([]);
      const fails = failsBatch(s, mark);
      expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
      const refused = fails[0];
      expect(refused.params.slice(1, 3), refused.raw).toEqual(['RATE_LIMIT_EXCEEDED', ref]);
      const ctl = `ctl${uniqueId().slice(0, 6)}`;
      s.send(`PRIVMSG ${chan} :${ctl}`);
      await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '') === ctl, 10000);
      expect(received(w, chan, 'f3b'), 'nothing of the refused batch').toEqual([]);
    });
  }, 120000);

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

  it('5 members padded past the batch\'s wire size fail it', async () => {
    // A tag other than batch and draft/multiline-concat fails a batch by
    // itself, so the padding is a long source prefix (a client's is
    // ignored): 100 members of 516 bytes as sent, 20 bytes of text each
    // (2,099 of max-bytes), 51.6 KB in all against a room of 47,446: the
    // 92nd crosses it.  Written in pieces under the normal size, a short
    // pause between them (no fake lag here: each is parsed as it comes):
    // the limit is the batch's own, not the receive queue's.
    const chan = uniqueChannel('bf5');
    const w = await plain('bf5w', chan);
    const s = await plain('bf5s', chan);
    const ref = newRef();
    const mem: string[] = [];
    for (let i = 0; i < 100; i++) {
      const text = `f5-${String(i).padStart(2, '0')} ${'z'.repeat(14)}`;   // 20 bytes
      const tail = ` PRIVMSG ${chan} :${text}`;
      const body = `:${'p'.repeat(500 - 1 - tail.length)}${tail}`;          // 500 bytes
      mem.push(`@batch=${ref} ${body}`);
    }
    expect(mem.every(l => Buffer.byteLength(l) === 516), 'each member 516 bytes').toBe(true);
    const lines = batch(ref, chan, mem);
    const mark = s.allParsedLines.length;
    for (let i = 0; i < lines.length; i += 15) {
      oneWrite(s, lines.slice(i, i + 15));          // about 7.8 KB
      await sleep(150);
    }
    const outcome = await killedOr(s, pingPong(s, 15000), 15000);
    expect(outcome, 'a PING after the batch is answered, the client not killed').toBe('done');
    expect(errors(s), 'no ERROR').toEqual([]);
    const fails = failsBatch(s, mark);
    expect(fails.map(m => m.params.slice(1, 3)), `the batch fails: ${fails.map(m => m.raw).join(' | ')}`)
      .toEqual([['MULTILINE_MAX_BYTES', '16384']]);
    const ctl = `ctl${uniqueId().slice(0, 6)}`;
    s.send(`PRIVMSG ${chan} :${ctl}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '') === ctl, 10000);
    expect(received(w, chan, 'f5'), 'nothing of the failed batch').toEqual([]);
  }, 60000);

  it('6 two full batches written at once', async () => {
    // Room for ONE batch (option A).  Each batch is as large as a legal
    // batch gets on the wire here: 100 members to a 190-byte channel with a
    // 63-byte reference, 162 bytes of text each (16,299 of max-bytes): about
    // 43.6 KB each, 87 KB both, written at once.  (63, not the 64 a
    // reference may have: the server keeps only 63 bytes of the open
    // batch's reference -- m_batch.c, ircd_strncpy() with sizeof - 1 -- so a
    // 64-byte one matches none of its members' tags.)  A read takes at most
    // 61,440 bytes.  If one read brings more than the normal size plus one
    // batch (57,173), the client is killed, and then for Excess Flood;
    // otherwise both batches are answered (delivered, or a FAIL).  The
    // outcome is logged.
    const chan = `#bf6-${uniqueId()}-`.padEnd(190, 'c');
    expect(chan.length).toBe(190);
    const w = await plain('bf6w', chan);
    const s = await plain('bf6s', chan);
    const mkRef = (k: string): string => `${k}${uniqueId()}`.padEnd(63, 'r');
    const all: string[] = [];
    for (const tag of ['g1', 'g2']) {
      const ref = mkRef(tag);
      const mem = members(ref, chan, tag, 100, 7 + 63 + 1 + 8 + 190 + 2 + 162);
      expect(mem.every(l => Buffer.byteLength(l) === 433)).toBe(true);
      all.push(...batch(ref, chan, mem));
    }
    expect(bytes(all)).toBeGreaterThan(61440);
    const mark = s.allParsedLines.length;
    oneWrite(s, all);
    // Whichever comes first: the ERROR, or every line read (a PING behind
    // them answered) with the second batch's last line delivered or a FAIL.
    const outcome = await killedOr(s, (async () => {
      await pingPong(s, 30000);
      if (failsBatch(s, mark).length === 0)
        await receivedLine(w, chan, 'g2', 99, 10000);
    })(), 40000);
    const fails = failsBatch(s, mark).map(m => m.raw);
    console.log(`[case 6] two full batches at once: ${outcome}; g1 ${received(w, chan, 'g1').length}/100, `
      + `g2 ${received(w, chan, 'g2').length}/100 delivered; FAIL BATCH: ${fails.join(' | ') || 'none'}`);
    expect(outcome, 'killed or answered').not.toBe('timeout');
    if (outcome.startsWith('killed')) {
      expect(outcome).toMatch(/Excess Flood/);
    } else {
      // Each batch answered: delivered whole, or a FAIL BATCH.
      for (const t of ['g1', 'g2'])
        expect(received(w, chan, t).length === 100 || fails.length > 0, `${t} delivered whole or failed`).toBe(true);
      expect(errors(s), 'no ERROR').toEqual([]);
    }
  }, 90000);
});
