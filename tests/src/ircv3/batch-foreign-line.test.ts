import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, authenticateSaslPlain,
  getTestAccount, releaseTestAccount, IRCMessage,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { setFeature } from '../helpers/trim-stats.js';
import {
  awaitMetadataBatchAnswer, METADATA_BATCH_SET, METADATA_BATCH_SUB,
} from '../helpers/metadata-batch-answer.js';

/**
 * Lines that are not part of an open client batch.
 *
 * The client-batch draft: "Once a client has opened a batch, it MUST NOT
 * send any messages that are not part of the batch, until it is closed
 * (with BATCH -reference-tag)", and no BATCH command may carry a batch
 * tag.  The draft names no server action.  This server:
 *
 *  1. fails the open batch at such a line -- FAIL BATCH MULTILINE_INVALID
 *     or METADATA_BATCH_INVALID, no context parameter, under the label of
 *     the batch's BATCH +, one FAIL a batch -- and then handles the line as
 *     it would with no batch open (an ordinary command runs and answers its
 *     own label; a dead line stays dead).  No exemption for PING or PONG.
 *     Before registration, inside the before-connect window, the same for
 *     a metadata batch (registration still completes).
 *  2. drops a client with "Excess Flood" for an ordinary line (not the
 *     batch's own, not a dead line, not a BATCH command) taken while a
 *     batch is in flight (open, or its tail live) with more than the
 *     receive queue's normal size (9,727 bytes on 6675) still behind it.
 *     The room for one batch (61,263 for multiline at the defaults; normal
 *     plus room 70,990) is unchanged: it holds the batch, not ordinary
 *     commands queued under it.
 *
 * Cases 1-3 send from 6667 (no fake lag, not logged in).  Cases 5-7 need
 * the 10-second fake-lag gate (6675, class RequireSASL, 2 and 120, logged
 * in by SASL), case 4 a SASL login before registration: four pool
 * accounts.  The settings a case changes are put back in every outcome.
 */

const LAG_PORT = 6675;
const MD_CAP = 'evilnet.github.io/metadata-batch';
const NORMAL = 9727;
const ML_ROOM = 100 * 609 + 363;      // 61,263
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const newRef = (): string => `fl${uniqueId().slice(0, 6)}`;
const bytes = (lines: string[]): number => lines.reduce((n, l) => n + Buffer.byteLength(l) + 2, 0);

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

/** A whole multiline batch: its opening, @a lines, its end. */
function batch(ref: string, target: string, lines: string[]): string[] {
  return [`BATCH +${ref} draft/multiline ${target}`, ...lines, `BATCH -${ref}`];
}

describe('lines that are not part of an open client batch', () => {
  let oper: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const accounts: string[] = [];

  async function sync(c: RawSocketClient, timeout = 30000): Promise<void> {
    const token = `fls${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), timeout);
  }

  /** Is a PING sent now answered within @a ms? */
  async function pongWithin(c: RawSocketClient, ms: number): Promise<boolean> {
    const token = `flp${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    try {
      await c.waitForLine(new RegExp(`PONG .*${token}`), ms);
      return true;
    } catch {
      return false;
    }
  }

  /** Push @a s's fake-lag clock to the 10-second gate (as in
   * batch-flood-room.test.ts): PINGs one at a time, each answered at once,
   * until one is not answered within 1.5 s -- that one then waits behind
   * the gate.  At most 30. */
  async function closeGate(s: RawSocketClient): Promise<void> {
    let gated = false;
    for (let sent = 0; sent < 30 && !gated; sent++)
      gated = !(await pongWithin(s, 1500));
    expect(gated, 'the gate closed').toBe(true);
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

  /** A client on 6667 (no fake lag), not logged in, with @a caps, in
   * @a chan when given. */
  async function plain(prefix: string, caps: string[], chan?: string): Promise<RawSocketClient> {
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    await c.capLs();
    const r = await c.capReq(caps);
    expect(r.nak, 'CAP REQ').toEqual([]);
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 15000);
    await c.waitForNumeric(['376', '422'], 15000);
    if (chan) {
      c.send(`JOIN ${chan}`);
      await c.waitForJoin(chan, undefined, 10000);
    }
    return c;
  }

  /** A multiline sender on the lagged port, logged in by SASL with an
   * account of its own (held until afterAll), in @a chan. */
  async function lagged(prefix: string, chan: string, nick = uniqueNick(prefix)): Promise<RawSocketClient> {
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
  const failsBatch = (c: RawSocketClient, from: number): IRCMessage[] =>
    c.allParsedLines.slice(from).filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH');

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
    const token = `flq${uniqueId().slice(0, 6)}`;
    s.send(`PING :${token}`);
    return s.waitForLine(new RegExp(`PONG .*${token}`), ms);
  }

  /** What @a c got from @a mark on, server PINGs left out. */
  const since = (c: RawSocketClient, mark: number): IRCMessage[] =>
    c.allParsedLines.slice(mark).filter(m => m.command !== 'PING');

  beforeAll(async () => {
    oper = await createClientOnServer(PRIMARY_SERVER);
    await oper.capLs();
    oper.capEnd();
    oper.register(`flop${uniqueId().slice(0, 5)}`);
    await oper.waitForNumeric('001', 15000);
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    oper.send('RESET MULTILINE_METER_WINDOW');
    oper.send('RESET METADATA_BATCH_METER_WINDOW');
    oper.send('RESET BATCH_RATE_LIMIT');
    oper.send('RESET METADATA_BATCH_BEFORE_CONNECT');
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
      oper.send('RESET METADATA_BATCH_METER_WINDOW');
      oper.send('RESET BATCH_RATE_LIMIT');
      oper.send('RESET METADATA_BATCH_BEFORE_CONNECT');
      await sync(oper);
    } catch (e) { console.warn(`[cleanup] settings: ${e}`); }
    try { oper.send('QUIT'); oper.close(); } catch { /* gone */ }
    for (const a of accounts) releaseTestAccount(a);
    accounts.length = 0;
  });

  it('1 a PING inside a multiline batch fails it; the PONG comes, nothing is delivered, the next batch is', async () => {
    const chan = uniqueChannel('fl1');
    const w = await plain('fl1w', ['batch', 'draft/multiline', 'message-tags'], chan);
    const s = await plain('fl1s', ['batch', 'draft/multiline', 'message-tags'], chan);
    const ref = newRef();
    const mark = s.allParsedLines.length;
    oneWrite(s, [
      `BATCH +${ref} draft/multiline ${chan}`,
      `@batch=${ref} PRIVMSG ${chan} :fa-00 first`,
      'PING :fl1inside',
      `@batch=${ref} PRIVMSG ${chan} :fa-01 second`,
      `BATCH -${ref}`,
    ]);
    await s.waitForLine(/PONG .*fl1inside/, 10000);
    await sync(s);
    const fails = failsBatch(s, mark);
    expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
    expect(fails[0].params.slice(0, 2), fails[0].raw).toEqual(['BATCH', 'MULTILINE_INVALID']);
    expect(fails[0].params.length, `no context parameter: ${fails[0].raw}`).toBe(3);
    expect(fails[0].params[2], fails[0].raw).toContain(ref);
    // The rest is quiet: the FAIL and the two PONGs, nothing else.
    const other = since(s, mark).filter(m => !(m.command === 'FAIL' && m.params[0] === 'BATCH')
      && m.command !== 'PONG');
    expect(other.map(m => m.raw), 'nothing else').toEqual([]);
    // The next batch, correct, is delivered; nothing of the failed one.
    const next = newRef();
    oneWrite(s, batch(next, chan, members(next, chan, 'fb', 2, 60)));
    await receivedLine(w, chan, 'fb', 1, 10000);
    expect(received(w, chan, 'fa'), 'nothing of the failed batch').toEqual([]);
    expect(received(w, chan, 'fb').length, 'the next batch whole').toBe(2);
    expect(failsBatch(s, mark).length, 'still one FAIL BATCH').toBe(1);
    expect(errors(s), 'connected').toEqual([]);
  }, 60000);

  it('2 a PING inside a metadata batch fails it; the PONG comes, no SET is applied, the next batch is', async () => {
    const s = await plain('fl2s', ['batch', 'draft/metadata-2', MD_CAP, 'message-tags']);
    const k = `fl2.${uniqueId().slice(0, 5)}`;
    const ref = newRef();
    const mark = s.allParsedLines.length;
    oneWrite(s, [
      `BATCH +${ref} ${MD_CAP} *`,
      `@batch=${ref} METADATA * SET ${k}a :one`,
      'PING :fl2inside',
      `@batch=${ref} METADATA * SET ${k}b :two`,
      `BATCH -${ref}`,
    ]);
    await s.waitForLine(/PONG .*fl2inside/, 10000);
    await sync(s);
    const fails = failsBatch(s, mark);
    expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
    expect(fails[0].params.slice(0, 2), fails[0].raw).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
    expect(fails[0].params.length, `no context parameter: ${fails[0].raw}`).toBe(3);
    const other = since(s, mark).filter(m => !(m.command === 'FAIL' && m.params[0] === 'BATCH')
      && m.command !== 'PONG');
    expect(other.map(m => m.raw), 'nothing else: no -set batch, no 761').toEqual([]);
    // The next batch, correct, is applied.
    const next = newRef();
    const mark2 = s.allParsedLines.length;
    oneWrite(s, [`BATCH +${next} ${MD_CAP} *`, `@batch=${next} METADATA * SET ${k}c :three`, `BATCH -${next}`]);
    const a = await awaitMetadataBatchAnswer(s, mark2, [METADATA_BATCH_SET], 15000);
    expect(a.set?.map(m => m.command), 'one 761').toEqual(['761']);
    // Only that key is set.
    const mark3 = s.allParsedLines.length;
    s.send(`METADATA * GET ${k}a ${k}b ${k}c`);
    await sync(s);
    const got = s.allParsedLines.slice(mark3).filter(m => m.command === '761')
      .map(m => m.params[2]);
    expect(got, 'the failed batch set nothing').toEqual([`${k}c`]);
    expect(failsBatch(s, mark).length, 'one FAIL BATCH in all').toBe(1);
    expect(errors(s), 'connected').toEqual([]);
  }, 60000);

  it('3 the FAIL goes under the BATCH + label, the PONG under the PING label', async () => {
    const chan = uniqueChannel('fl3');
    const w = await plain('fl3w', ['batch', 'draft/multiline', 'message-tags'], chan);
    const s = await plain('fl3s', ['batch', 'draft/multiline', 'message-tags', 'labeled-response'], chan);
    const ref = newRef();
    const mark = s.allParsedLines.length;
    oneWrite(s, [
      `@label=fb3 BATCH +${ref} draft/multiline ${chan}`,
      `@batch=${ref} PRIVMSG ${chan} :fc-00 first`,
      '@label=fp3 PING :fl3inside',
      `@batch=${ref} PRIVMSG ${chan} :fc-01 second`,
      `BATCH -${ref}`,
    ]);
    const pong = await s.waitForParsedLine(m => m.command === 'PONG'
      && (m.params[m.params.length - 1] ?? '') === 'fl3inside', 10000);
    await sync(s);
    expect(pong.tags.label, `the PONG under its own label: ${pong.raw}`).toBe('fp3');
    const fails = failsBatch(s, mark);
    expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
    expect(fails[0].params[1], fails[0].raw).toBe('MULTILINE_INVALID');
    expect(fails[0].tags.label, `the FAIL under the BATCH + label: ${fails[0].raw}`).toBe('fb3');
    expect(s.allParsedLines.indexOf(fails[0]), 'the FAIL before the PONG')
      .toBeLessThan(s.allParsedLines.indexOf(pong));
    // Each label answered once: the FAIL and the two PONGs (the labelled
    // one, and the fence's), nothing else -- no ACK under either label.
    const other = since(s, mark).filter(m => !(m.command === 'FAIL' && m.params[0] === 'BATCH')
      && m.command !== 'PONG');
    expect(other.map(m => m.raw), 'nothing else').toEqual([]);
    expect(since(s, mark).filter(m => m.tags.label === 'fb3').length, 'fb3 answered once').toBe(1);
    expect(since(s, mark).filter(m => m.tags.label === 'fp3').length, 'fp3 answered once').toBe(1);
    expect(received(w, chan, 'fc'), 'nothing delivered').toEqual([]);
  }, 60000);

  it('4 before registration, a PING inside the metadata batch fails it; registration completes', async () => {
    const acc = await getTestAccount();
    if (acc.fromPool) accounts.push(acc.account);
    const c = await createClientOnServer(PRIMARY_SERVER);
    clients.push(c);
    const ls = await c.capLs(302);
    expect(ls.get(MD_CAP) ?? '', 'before-connect advertised').toMatch(/(^|,)before-connect$/);
    const r = await c.capReq(['batch', 'draft/metadata-2', MD_CAP, 'sasl']);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acc.account, acc.password);
    expect(res.success, `SASL PLAIN ${acc.account}: ${res.error ?? res.numeric}`).toBe(true);
    const k = `fl4.${uniqueId().slice(0, 5)}`;
    const ref = newRef();
    const mark = c.allParsedLines.length;
    oneWrite(c, [
      `BATCH +${ref} ${MD_CAP} *`,
      `@batch=${ref} METADATA * SUB ${k}`,
      'PING :fl4inside',
      `@batch=${ref} METADATA * SUB ${k}x`,
      `BATCH -${ref}`,
    ]);
    await c.waitForLine(/PONG .*fl4inside/, 10000);
    // A fence before registration: CAP LIST is answered to an unregistered
    // connection.
    const fenceMark = c.allParsedLines.length;
    c.send('CAP LIST');
    await c.waitForParsedLine(m => m.command === 'CAP' && m.params[1] === 'LIST'
      && c.allParsedLines.indexOf(m) >= fenceMark, 15000);
    const fails = failsBatch(c, mark);
    expect(fails.length, `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
    expect(fails[0].params.slice(0, 2), fails[0].raw).toEqual(['BATCH', 'METADATA_BATCH_INVALID']);
    expect(c.allParsedLines.slice(mark).filter(m => m.command === 'BATCH'
      && m.params[1] === METADATA_BATCH_SUB).map(m => m.raw), 'no -sub batch').toEqual([]);
    expect(c.allParsedLines.slice(mark).filter(m => m.command === '770').map(m => m.raw),
      'nothing subscribed').toEqual([]);
    // Registration completes.
    c.capEnd();
    c.register(uniqueNick('fl4s'));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    const mark2 = c.allParsedLines.length;
    c.send('METADATA * SUBS');
    await sync(c);
    expect(c.allParsedLines.slice(mark2).filter(m => m.command === '772')
      .map(m => m.params[m.params.length - 1]), 'no subscription of the failed batch').toEqual([]);
    expect(failsBatch(c, mark).length, 'one FAIL BATCH in all').toBe(1);
  }, 60000);

  it('5 ordinary lines queued under an open batch beyond the normal size are an Excess Flood', async () => {
    // Behind a closed gate (6675): an opening, then 75 PRIVMSGs of 400
    // bytes to the client itself, about 30.2 KB, in one write.  Over the
    // normal size (9,727), within the normal size plus the multiline room
    // (70,990): the read check keeps it (the opening waits at the queue's
    // head), and the lines wait unparsed together.  The opening is taken
    // (the batch is open), then the first PRIVMSG: an ordinary line, with
    // about 29.8 KB still behind it -- the client is dropped.
    const chan = uniqueChannel('fl5');
    const nick = uniqueNick('fl5s');
    const s = await lagged('fl5s', chan, nick);
    const ref = newRef();
    const ordinary: string[] = [];
    for (let i = 0; i < 75; i++) {
      const head = `PRIVMSG ${nick} :fe-${String(i).padStart(2, '0')} `;
      ordinary.push(head + 'y'.repeat(400 - head.length));
    }
    const lines = [`BATCH +${ref} draft/multiline ${chan}`, ...ordinary];
    const behind = bytes(ordinary.slice(1));
    console.log(`[batch-foreign-line] 5: ${bytes(lines)} bytes written, ${behind} behind the first PRIVMSG`);
    expect(behind, 'behind the first ordinary line: over the normal size').toBeGreaterThan(NORMAL);
    expect(bytes(lines) + 200, 'the whole write (and a waiting PING): within normal + room')
      .toBeLessThan(NORMAL + ML_ROOM);
    await closeGate(s);
    const mark = s.allParsedLines.length;
    oneWrite(s, lines);
    const outcome = await killedOr(s, pingPong(s, 40000), 40000);
    expect(outcome, 'dropped for Excess Flood').toBe('killed (Excess Flood)');
    const fails = failsBatch(s, mark);
    expect(fails.map(m => m.params[1]), 'the batch failed first (rule 1)').toEqual(['MULTILINE_INVALID']);
  }, 120000);

  it('6 guard: ordinary lines within the normal size ahead of a full batch are all taken', async () => {
    // Behind a closed gate: three PINGs of 300 bytes, then a batch of 60
    // members of 250 bytes (about 15.2 KB), in one write.  Each PING is
    // taken with more than the normal size behind it, but no batch is in
    // flight then (an opening waiting in the queue does not count): all
    // three are answered and the batch is delivered.  The meter is off for
    // the case (the batch's price would stay on the pool account).
    await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
      const chan = uniqueChannel('fl6');
      const w = await plain('fl6w', ['batch', 'draft/multiline', 'message-tags'], chan);
      const s = await lagged('fl6s', chan);
      const pings = ['a', 'b', 'c'].map(t => {
        const head = `PING :fl6${t}`;
        return head + 'q'.repeat(300 - head.length);
      });
      const ref = newRef();
      const full = batch(ref, chan, members(ref, chan, 'ff', 60, 250));
      expect(bytes(pings), 'the lines ahead: within the normal size').toBeLessThan(NORMAL);
      expect(bytes(full), 'behind each of them: over the normal size').toBeGreaterThan(NORMAL);
      await closeGate(s);
      const mark = s.allParsedLines.length;
      oneWrite(s, [...pings, ...full]);
      const done = (async (): Promise<void> => {
        for (const t of ['a', 'b', 'c'])
          await s.waitForLine(new RegExp(`PONG .*fl6${t}q`), 40000);
        await receivedLine(w, chan, 'ff', 59, 40000);
      })();
      const outcome = await killedOr(s, done, 45000);
      expect(outcome, 'all three PONGs and the batch, not killed').toBe('done');
      expect(received(w, chan, 'ff').length, 'all 60 lines delivered').toBe(60);
      expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
      expect(errors(s), 'no ERROR').toEqual([]);
    });
  }, 120000);

  it('7 guard: a PING after a batch that failed and was closed, with a full batch behind it, is answered', async () => {
    // Behind a closed gate, in one write: a batch that fails at its second
    // member (another target: MULTILINE_INVALID_TARGET), its third member
    // and its BATCH - (dead lines; the dead BATCH - ends its tail), a PING,
    // then a second batch of 60 members of 250 bytes (about 15.2 KB, over
    // the normal size behind the PING).  The whole is within normal + room.
    // When the PING is taken no batch is in flight: it is answered, and
    // the second batch is delivered.  The meter is off for the case.
    await withSetting('MULTILINE_METER_WINDOW', 0, async () => {
      const chan = uniqueChannel('fl7');
      const other = uniqueChannel('fl7o');
      const w = await plain('fl7w', ['batch', 'draft/multiline', 'message-tags'], chan);
      const s = await lagged('fl7s', chan);
      const r1 = newRef();
      const failed = [
        `BATCH +${r1} draft/multiline ${chan}`,
        `@batch=${r1} PRIVMSG ${chan} :fg-00 first`,
        `@batch=${r1} PRIVMSG ${other} :fg-01 another target`,
        `@batch=${r1} PRIVMSG ${chan} :fg-02 third`,
        `BATCH -${r1}`,
      ];
      const r2 = newRef();
      const full = batch(r2, chan, members(r2, chan, 'fh', 60, 250));
      const all = [...failed, 'PING :fl7after', ...full];
      expect(bytes(full), 'behind the PING: over the normal size').toBeGreaterThan(NORMAL);
      expect(bytes(all) + 200, 'the whole: within normal + room').toBeLessThan(NORMAL + ML_ROOM);
      await closeGate(s);
      const mark = s.allParsedLines.length;
      oneWrite(s, all);
      const done = (async (): Promise<void> => {
        await s.waitForLine(/PONG .*fl7after/, 40000);
        await receivedLine(w, chan, 'fh', 59, 40000);
      })();
      const outcome = await killedOr(s, done, 45000);
      expect(outcome, 'the PONG and the second batch, not killed').toBe('done');
      const fails = failsBatch(s, mark);
      expect(fails.map(m => m.params[1]), `one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`)
        .toEqual(['MULTILINE_INVALID_TARGET']);
      expect(received(w, chan, 'fg'), 'nothing of the failed batch').toEqual([]);
      expect(received(w, chan, 'fh').length, 'all 60 lines delivered').toBe(60);
      expect(errors(s), 'no ERROR').toEqual([]);
    });
  }, 120000);
});
