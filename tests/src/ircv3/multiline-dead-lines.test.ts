import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, authenticateSaslPlain,
  getTestAccount, releaseTestAccount, IRCMessage,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { setFeature } from '../helpers/trim-stats.js';

/**
 * draft/multiline: the lines of a batch that is NOT collecting are dead
 * lines.  For a client using draft/multiline, a PRIVMSG or NOTICE whose
 * `batch` tag names anything but the open multiline batch, and a `BATCH -`
 * that does not name it, are dropped: never run, never delivered.  Each is
 * charged by its SIZE (one second per 120 bytes as sent, at least one) to
 * the connection's multiline meter clock (it delays the connection's own
 * next batch), not the ordinary fake-lag clock -- until one window's worth
 * of input has been read and thrown away, which the connection's separate
 * clock for thrown-away input counts (delivered batches never count toward
 * it); past that point, thrown-away input lands on the ordinary clock and
 * the client is lagged like any flooder.  A batch that ends
 * without being delivered (failed, timed out, replaced, dropped with its
 * capability, refused at its close -- by the meter too) is charged the
 * same way, once, and its FAIL is its answer.  A labelled line with no
 * output is answered ACK.
 *
 * Every sender in a case about price, refusal or lag is on port 6675
 * (class RequireSASL, fake lag 2 and 120) logged in by SASL: port 6667 has
 * no fake lag, so neither freezing nor the meter shows there.  The others
 * (6, 12-15) send from 6667.  The watcher (the other channel member) is on
 * 6667.  Every line here is under 120 bytes: a member costs 2 s as an
 * ordinary line, 1 s as a dead one.
 */

const LAG_PORT = 6675;
const MEMBER_BYTES = 100;
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const newRef = (): string => `dl${uniqueId().slice(0, 6)}`;

/** `@batch=<ref>[;<more>] PRIVMSG <chan> :<tag>-<i> xxx...`, each about
 * @a size bytes long (MEMBER_BYTES: under 120). */
function members(ref: string, chan: string, tag: string, n: number, more = '',
                 size = MEMBER_BYTES): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const head = `@batch=${ref}${more} PRIVMSG ${chan} :${tag}-${String(i).padStart(2, '0')} `;
    out.push(head + 'x'.repeat(Math.max(1, size - head.length)));
  }
  return out;
}

const memberCost = (line: string): number => 2 + Math.floor(Buffer.byteLength(line) / 120);
const deadCost = (line: string): number => Math.max(1, Math.floor(Buffer.byteLength(line) / 120));

describe('draft/multiline: dead lines', () => {
  let oper: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const accounts: string[] = [];

  async function sync(c: RawSocketClient, timeout = 30000): Promise<void> {
    const token = `dls${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), timeout);
  }

  /** Is a PING sent now answered within @a ms? */
  async function pongWithin(c: RawSocketClient, ms: number): Promise<boolean> {
    const token = `dlp${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    try {
      await c.waitForLine(new RegExp(`PONG .*${token}`), ms);
      return true;
    } catch {
      return false;
    }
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
   * own (held until afterAll), in @a chan. */
  async function sender(chan: string, prefix: string, extraCaps: string[] = []): Promise<RawSocketClient> {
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
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    c.send(`JOIN ${chan}`);
    await c.waitForJoin(chan, undefined, 10000);
    return c;
  }

  /** A sender on 6667 (no fake lag), not logged in, in @a chan: for the
   * cases that are not about price, refusal or lag -- the account pool
   * holds ten accounts, and the lagged cases need one each. */
  async function plainSender(chan: string, prefix: string, extraCaps: string[] = []): Promise<RawSocketClient> {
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

  /** The other member, on 6667: it creates @a chan. */
  async function watcher(chan: string): Promise<RawSocketClient> {
    const w = await createClientOnServer(PRIMARY_SERVER);
    clients.push(w);
    await w.capLs();
    await w.capReq(['batch', 'draft/multiline', 'message-tags']);
    w.capEnd();
    w.register(uniqueNick('dlw'));
    await w.waitForNumeric('001', 15000);
    w.send(`JOIN ${chan}`);
    await w.waitForJoin(chan, undefined, 10000);
    return w;
  }

  /** The lines @a w received in @a chan whose text starts with @a tag. */
  function received(w: RawSocketClient, chan: string, tag: string): string[] {
    return w.allParsedLines.filter(m => (m.command === 'PRIVMSG' || m.command === 'NOTICE')
      && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
      && (m.params[1] ?? '').startsWith(`${tag}-`)).map(m => m.raw);
  }

  /** @a s sends a plain control line; @a w receives it (everything @a s
   * sent before it has been handled and anything delivered of it has
   * reached @a w). */
  async function control(s: RawSocketClient, w: RawSocketClient, chan: string, timeout = 10000): Promise<void> {
    const id = `ctl${uniqueId().slice(0, 6)}`;
    s.send(`PRIVMSG ${chan} :${id}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '') === id, timeout);
  }

  const failsBatch = (c: RawSocketClient, from: number): IRCMessage[] =>
    c.allParsedLines.slice(from).filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH');

  /** `FAIL BATCH MULTILINE_INVALID :<description>` -- the draft's form, no
   * context parameter -- whose description names @a ref. */
  function expectInvalidNaming(m: IRCMessage, ref: string): void {
    expect(m.params.slice(0, 2), m.raw).toEqual(['BATCH', 'MULTILINE_INVALID']);
    expect(m.params.length, `no context parameter: ${m.raw}`).toBe(3);
    expect(m.params[2], `the description names ${ref}: ${m.raw}`).toContain(ref);
  }

  beforeAll(async () => {
    oper = await createClientOnServer(PRIMARY_SERVER);
    await oper.capLs();
    oper.capEnd();
    oper.register(`dlop${uniqueId().slice(0, 5)}`);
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

  it('1 lines behind an opening refused by the opening limit are not delivered and cost no fake lag', async () => {
    await withSetting('BATCH_RATE_LIMIT', 1, async () => {
      const chan = uniqueChannel('dl1');
      const w = await watcher(chan);
      const s = await sender(chan, 'dl1s');
      const first = newRef();
      s.send(`BATCH +${first} draft/multiline ${chan}`);
      for (const l of members(first, chan, 'd1a', 2)) s.send(l);
      s.send(`BATCH -${first}`);
      await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d1a-01 '), 10000);
      await sleep(3000);   // a pause only: no cooldown follows a batch (the meter judges each at its close)

      const mark = s.allParsedLines.length;
      const ref = newRef();
      s.send(`BATCH +${ref} draft/multiline ${chan}`);
      const refused = await s.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
      expect(refused.params.slice(1, 3), refused.raw).toEqual(['RATE_LIMIT_EXCEEDED', ref]);
      // 20 lines of 100 bytes: 40 s of ordinary fake lag were they charged
      // as plain lines, 20 s on the meter's connection clock (window 360).
      for (const l of members(ref, chan, 'd1b', 20)) s.send(l);
      s.send(`BATCH -${ref}`);
      expect(await pongWithin(s, 3000), 'a PING right after is answered within 3 s').toBe(true);
      await control(s, w, chan);
      expect(received(w, chan, 'd1b'), 'nothing behind the refused opening').toEqual([]);
      expect(failsBatch(s, mark).map(m => m.raw), 'the only FAIL is the opening\'s; its BATCH - draws none')
        .toEqual([refused.raw]);
    });
  }, 90000);

  it('2 lines of a batch replaced by another opening are not delivered', async () => {
    const chan = uniqueChannel('dl2');
    const w = await watcher(chan);
    const s = await sender(chan, 'dl2s');
    const a = newRef();
    const b = newRef();
    const mark = s.allParsedLines.length;
    s.send(`BATCH +${a} draft/multiline ${chan}`);
    s.send(members(a, chan, 'd2a', 1)[0]);
    s.send(`BATCH +${b} draft/multiline ${chan}`);
    const fail = await s.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
    expectInvalidNaming(fail, a);
    s.send(members(b, chan, 'd2b', 1)[0]);
    s.send(`BATCH -${b}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d2b-00 '), 10000);
    // Two more lines tagged with the replaced batch's reference, and its end.
    for (const l of members(a, chan, 'd2c', 2)) s.send(l);
    s.send(`BATCH -${a}`);
    await control(s, w, chan);
    expect(received(w, chan, 'd2a'), 'the replaced batch\'s first line').toEqual([]);
    expect(received(w, chan, 'd2c'), 'the replaced batch\'s later lines').toEqual([]);
    expect(failsBatch(s, mark).map(m => m.raw), 'every FAIL BATCH').toEqual([fail.raw]);
  }, 60000);

  it('3 lines tagged with a reference the server never saw are not delivered', async () => {
    const chan = uniqueChannel('dl3');
    const w = await watcher(chan);
    const s = await sender(chan, 'dl3s');
    const mark = s.allParsedLines.length;
    for (const l of members(newRef(), chan, 'd3a', 3)) s.send(l);
    await control(s, w, chan);
    expect(received(w, chan, 'd3a')).toEqual([]);
    expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL').toEqual([]);
  }, 60000);

  it('4 after a batch fails part-way its remaining lines are dropped and the client is neither killed nor frozen', async () => {
    const chan = uniqueChannel('dl4');
    const other = uniqueChannel('dl4o');
    const w = await watcher(chan);
    const s = await sender(chan, 'dl4s');
    const ref = newRef();
    s.send(`BATCH +${ref} draft/multiline ${chan}`);
    s.send(members(ref, chan, 'd4a', 1)[0]);
    s.send(members(ref, other, 'd4x', 1)[0]);          // another target: fails the batch
    const fail = await s.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
    expect(fail.params[1], fail.raw).toBe('MULTILINE_INVALID_TARGET');
    // 100 more lines: 200 s of ordinary fake lag as plain lines; 100 s on
    // the meter's connection clock (window 360).  Short ones (about 45
    // bytes): all 100 must fit the recvQ at once, which is not what this
    // case is about.
    for (const l of members(ref, chan, 'd4b', 100, '', 45)) s.send(l);
    s.send(`BATCH -${ref}`);
    expect(await pongWithin(s, 3000), 'a PING after them is answered within 3 s').toBe(true);
    expect(s.allParsedLines.filter(m => m.command === 'ERROR').map(m => m.raw), 'no ERROR').toEqual([]);
    await control(s, w, chan);
    expect(received(w, chan, 'd4a')).toEqual([]);
    expect(received(w, chan, 'd4b')).toEqual([]);
  }, 60000);

  it('5 a capability dropped mid-batch fails the batch before the CAP ACK', async () => {
    const chan = uniqueChannel('dl5');
    const w = await watcher(chan);
    const s = await sender(chan, 'dl5s');
    const ref = newRef();
    const mark = s.allParsedLines.length;
    s.send(`BATCH +${ref} draft/multiline ${chan}`);
    s.send(members(ref, chan, 'd5a', 1)[0]);
    s.send('CAP REQ :-draft/multiline');
    await s.waitForLine(/ CAP \S+ ACK :-draft\/multiline/, 10000);
    // Two lines tagged with that reference right after the ACK.
    for (const l of members(ref, chan, 'd5b', 2)) s.send(l);
    s.send(`BATCH -${ref}`);
    await control(s, w, chan);
    const seen = s.allParsedLines.slice(mark)
      .filter(m => (m.command === 'FAIL' && m.params[0] === 'BATCH') || m.command === 'CAP')
      .map(m => (m.command === 'CAP' ? `CAP ${m.params.slice(1).join(' ')}` : `FAIL ${m.params.slice(0, 2).join(' ')}`));
    expect(seen, 'the FAIL, then the CAP ACK').toEqual([
      'FAIL BATCH MULTILINE_INVALID',
      'CAP ACK -draft/multiline',
    ]);
    expectInvalidNaming(failsBatch(s, mark)[0], ref);
    expect(received(w, chan, 'd5a')).toEqual([]);
    expect(received(w, chan, 'd5b'), 'the lines behind the dropped capability').toEqual([]);
  }, 60000);

  it('6 an untagged PRIVMSG while no batch is open is an ordinary message', async () => {
    const chan = uniqueChannel('dl6');
    const w = await watcher(chan);
    const s = await plainSender(chan, 'dl6s');
    const id = `d6-${uniqueId().slice(0, 6)}`;
    s.send(`PRIVMSG ${chan} :${id}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '') === id, 10000);
  }, 60000);

  it('7 every labelled line is answered', async () => {
    const chan = uniqueChannel('dl7');
    const w = await watcher(chan);
    const s = await sender(chan, 'dl7s', ['labeled-response']);
    const labelled = (from: number, label: string): IRCMessage[] =>
      s.allParsedLines.slice(from).filter(m => m.tags.label === label);
    const mark = s.allParsedLines.length;

    // A dead line (a reference never opened), labelled: ACK, not delivered.
    const l1 = `d7a${uniqueId().slice(0, 4)}`;
    s.send(`@label=${l1};batch=${newRef()} PRIVMSG ${chan} :d7a-00 dead`);
    // A dead batch's BATCH -, labelled: ACK, no FAIL.
    const l2 = `d7b${uniqueId().slice(0, 4)}`;
    s.send(`@label=${l2} BATCH -${newRef()}`);
    // A delivered batch's BATCH -, labelled: answered (no echo-message: ACK).
    const l3 = `d7c${uniqueId().slice(0, 4)}`;
    const ref = newRef();
    s.send(`BATCH +${ref} draft/multiline ${chan}`);
    s.send(members(ref, chan, 'd7c', 1)[0]);
    s.send(`@label=${l3} BATCH -${ref}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d7c-00 '), 10000);
    await sync(s);
    await control(s, w, chan);

    expect(labelled(mark, l1).map(m => m.command), `${l1}: one ACK`).toEqual(['ACK']);
    expect(received(w, chan, 'd7a'), 'the dead line was not delivered').toEqual([]);
    expect(labelled(mark, l2).map(m => m.command), `${l2}: one ACK`).toEqual(['ACK']);
    expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL BATCH').toEqual([]);
    expect(labelled(mark, l3).length, `${l3}: answered once: ${labelled(mark, l3).map(m => m.raw).join(' | ')}`).toBe(1);
  }, 60000);

  it('8 a member carrying a tag other than batch and draft/multiline-concat fails the batch', async () => {
    const chan = uniqueChannel('dl8');
    const w = await watcher(chan);
    const s = await sender(chan, 'dl8s', ['labeled-response']);
    const cases: Array<[string, string]> = [
      ['label', `;label=d8l${uniqueId().slice(0, 4)}`],
      ['client-only tag', ';+example.org/dl8=1'],
      ['unknown tag', ';dl8unknown=1'],
    ];
    for (const [name, more] of cases) {
      const ref = newRef();
      const tag = `d8${name[0]}`;
      const mark = s.allParsedLines.length;
      s.send(`BATCH +${ref} draft/multiline ${chan}`);
      s.send(members(ref, chan, tag, 1)[0]);
      s.send(members(ref, chan, tag, 2, more)[1]);
      s.send(members(ref, chan, `${tag}z`, 1)[0]);
      s.send(`BATCH -${ref}`);
      await sync(s);
      await control(s, w, chan);
      const fails = failsBatch(s, mark);
      expect(fails.length, `${name}: one FAIL BATCH: ${fails.map(m => m.raw).join(' | ')}`).toBe(1);
      expectInvalidNaming(fails[0], ref);
      expect(received(w, chan, tag), `${name}: nothing delivered`).toEqual([]);
      expect(received(w, chan, `${tag}z`), `${name}: nothing delivered`).toEqual([]);
      if (name === 'label') {
        const label = more.slice(';label='.length);
        const answers = s.allParsedLines.slice(mark).filter(m => m.tags.label === label);
        expect(answers.map(m => m.command), 'the member\'s label: one ACK').toEqual(['ACK']);
      }
    }
    // draft/multiline-concat is a member's own tag: accepted, delivered.
    const ref = newRef();
    const mark = s.allParsedLines.length;
    s.send(`BATCH +${ref} draft/multiline ${chan}`);
    s.send(`@batch=${ref} PRIVMSG ${chan} :d8c-00 first`);
    s.send(`@batch=${ref};draft/multiline-concat PRIVMSG ${chan} : and more`);
    s.send(`BATCH -${ref}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d8c-00 '), 10000);
    expect(failsBatch(s, mark).map(m => m.raw), 'no FAIL').toEqual([]);
  }, 90000);

  it('9 a batch the meter refuses is charged by size and the wait says so', async () => {
    await withSetting('MULTILINE_METER_WINDOW', 40, async () => {
      const chan = uniqueChannel('dl9');
      const w = await watcher(chan);
      const s = await sender(chan, 'dl9s');
      // The fill: 15 members x 2 s = 30, admitted (empty meter), charged to
      // both clocks: debt 30 at its close (t0).
      const fillRef = newRef();
      const fill = members(fillRef, chan, 'd9a', 15);
      const sentFill = Date.now();
      s.send(`BATCH +${fillRef} draft/multiline ${chan}`);
      for (const l of fill) s.send(l);
      s.send(`BATCH -${fillRef}`);
      await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d9a-14 '), 10000);
      const fillSeen = Date.now();
      expect(fill.reduce((n, l) => n + memberCost(l), 0)).toBe(30);

      // 10 members: cost 20, size 10 (1 s each).  At its close (t1, e = t1
      // - t0 whole seconds) the debt is 30 - e; 30 - e + 20 > 40: refused.
      //   Without the size charge: wait = 30 - e + 20 - 40 = 10 - e.
      //   With it, made first: the connection's clock is min(30 - e + 10,
      //   40) = 40 - e, so wait = 40 - e + 20 - 40 = 20 - e: 10 more.
      const ref = newRef();
      const lines = members(ref, chan, 'd9b', 10);
      expect(lines.reduce((n, l) => n + memberCost(l), 0)).toBe(20);
      expect(lines.reduce((n, l) => n + deadCost(l), 0)).toBe(10);
      s.send(`BATCH +${ref} draft/multiline ${chan}`);
      for (const l of lines) s.send(l);
      const sentClose = Date.now();
      s.send(`BATCH -${ref}`);
      const fail = await s.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
      const failSeen = Date.now();
      expect(fail.params[1], fail.raw).toBe('MULTILINE_COOLDOWN');
      const n = parseInt(fail.params[2], 10);
      // e is at least the whole seconds between the fill's delivery and this
      // close, at most those between the fill's sending and the FAIL.
      const eLow = Math.floor(Math.max(0, sentClose - fillSeen) / 1000);
      const eHigh = Math.ceil((failSeen - sentFill) / 1000);
      expect(n, `${fail.raw} (e in ${eLow}..${eHigh})`).toBeGreaterThanOrEqual(20 - eHigh);
      expect(n, `${fail.raw} (e in ${eLow}..${eHigh})`).toBeLessThanOrEqual(20 - eLow);
      // The largest wait the same batch could have had without the charge
      // is 10 - eLow: n is 10 more, less what the clock reading cannot tell.
      expect(n - (10 - eLow), fail.raw).toBeGreaterThanOrEqual(10 - (eHigh - eLow));
      await control(s, w, chan);
      expect(received(w, chan, 'd9b'), 'nothing of the refused batch').toEqual([]);

      // The same batch n + 1 s after the FAIL fits: n included the charge.
      await sleep(Math.max(0, (n + 1) * 1000 - (Date.now() - failSeen)));
      const again = newRef();
      const mark = s.allParsedLines.length;
      s.send(`BATCH +${again} draft/multiline ${chan}`);
      for (const l of members(again, chan, 'd9c', 10)) s.send(l);
      s.send(`BATCH -${again}`);
      await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d9c-09 '), 10000);
      expect(received(w, chan, 'd9c').length).toBe(10);
      expect(failsBatch(s, mark).map(m => m.raw), 'not refused').toEqual([]);
    });
  }, 120000);

  it('10 past one window of thrown-away input the client is lagged like a flooder', async () => {
    await withSetting('MULTILINE_METER_WINDOW', 20, async () => {
      const chan = uniqueChannel('dl10');
      const w = await watcher(chan);
      const s = await sender(chan, 'dl10s');
      // The fill: 5 members x 2 s = 10, admitted: the meter clock at 10.
      // Delivered input is NOT thrown away: the waste clock stays empty.
      const fillRef = newRef();
      s.send(`BATCH +${fillRef} draft/multiline ${chan}`);
      for (const l of members(fillRef, chan, 'dXa', 5)) s.send(l);
      s.send(`BATCH -${fillRef}`);
      await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('dXa-04 '), 10000);

      // A refused batch of n members: cost 2n, size n (1 s each).
      const refused = (tag: string, n: number): void => {
        const ref = newRef();
        s.send(`BATCH +${ref} draft/multiline ${chan}`);
        for (const l of members(ref, chan, tag, n)) s.send(l);
        s.send(`BATCH -${ref}`);
      };
      // The first: 6 members, cost 12: 10 + 12 > 20, refused.  6 s thrown
      // away: the waste clock at 6, under the window -- all absorbed.
      const mark = s.allParsedLines.length;
      refused('dXb', 6);
      await s.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
      expect(failsBatch(s, mark).map(m => m.params[1])).toEqual(['MULTILINE_COOLDOWN']);
      expect(await pongWithin(s, 3000), 'before the point: a PING is answered within 3 s').toBe(true);

      // The last: 30 members, cost 60, size 30, refused.  Thrown away in
      // all: 6 + 30 = 36 against a window of 20.  Only 20 - (6 - e) = 14 + e
      // of it fits (e >= 0, the seconds since); the rest, 16 - e, is over
      // one window's worth, and that share of its ordinary price -- 60 x
      // (16 - e) / 30, about 32 - 2e s -- lands on the ordinary clock.
      // Unless e passed 11 s (it does not: a few seconds) that is over 10 s:
      // the client is held like a flooder and a PING sent after it is not
      // answered within 5 s.
      refused('dXc', 30);
      expect(await pongWithin(s, 5000), 'past the point: a PING is not answered within 5 s').toBe(false);
      expect(s.allParsedLines.filter(m => m.command === 'ERROR').map(m => m.raw), 'no ERROR yet').toEqual([]);
      expect(received(w, chan, 'dXb').concat(received(w, chan, 'dXc')),
        'nothing of the refused batches').toEqual([]);
    });
  }, 120000);

  it('11 a client at the top of its meter from delivered batches is not lagged by its first refusal', async () => {
    await withSetting('MULTILINE_METER_WINDOW', 40, async () => {
      const chan = uniqueChannel('dl11');
      const w = await watcher(chan);
      const s = await sender(chan, 'dl11s');
      // Two delivered batches of 10 members (20 each): 0 + 20 and 20 + 20
      // fit the window of 40 -- the meter is full, nothing thrown away.
      for (const tag of ['dYa', 'dYb']) {
        const ref = newRef();
        s.send(`BATCH +${ref} draft/multiline ${chan}`);
        for (const l of members(ref, chan, tag, 10)) s.send(l);
        s.send(`BATCH -${ref}`);
        await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith(`${tag}-09 `), 10000);
      }
      // One more, 20 members (cost 40, size 20): refused.  Its 20 s of size
      // are the first thrown-away input: absorbed whole, nothing on the
      // ordinary clock -- were the bound read off the meter clock (full),
      // about 40 s would land there and the PING would wait.
      const ref = newRef();
      const mark = s.allParsedLines.length;
      s.send(`BATCH +${ref} draft/multiline ${chan}`);
      for (const l of members(ref, chan, 'dYc', 20)) s.send(l);
      s.send(`BATCH -${ref}`);
      const fail = await s.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
      expect(fail.params[1], fail.raw).toBe('MULTILINE_COOLDOWN');
      expect(await pongWithin(s, 3000), 'a PING right after the refusal is answered within 3 s').toBe(true);
      expect(failsBatch(s, mark).map(m => m.raw)).toEqual([fail.raw]);
      await control(s, w, chan);
      expect(received(w, chan, 'dYc'), 'nothing of the refused batch').toEqual([]);
    });
  }, 120000);

  it('12 the labels of a batch\'s BATCH + and BATCH - lines are each answered', async () => {
    const chan = uniqueChannel('dl12');
    const w = await watcher(chan);
    const s = await plainSender(chan, 'dl12s', ['labeled-response']);
    w.send(`MODE ${chan} +m`);
    await w.waitForMode(chan, '+m', 10000);
    w.send(`MODE ${chan} +v ${s.allParsedLines.find(m => m.command === '001')?.params[0] ?? ''}`);
    await s.waitForParsedLine(m => m.command === 'MODE' && (m.params[1] ?? '') === '+v', 10000);
    const lab = (p: string): string => `${p}${uniqueId().slice(0, 4)}`;
    const answers = (from: number, label: string): IRCMessage[] =>
      s.allParsedLines.slice(from).filter(m => m.tags.label === label);

    // (a) an empty batch, labelled BATCH +, closed at once: one ACK.
    let mark = s.allParsedLines.length;
    const a = lab('d12a');
    let ref = newRef();
    s.send(`@label=${a} BATCH +${ref} draft/multiline ${chan}`);
    s.send(`BATCH -${ref}`);
    await sync(s);
    expect(answers(mark, a).map(m => m.command), `${a}: one ACK`).toEqual(['ACK']);

    // (b) BATCH + labelled A, BATCH - labelled B, delivered (no
    // echo-message: the batch's answer is an ACK): an ACK under B and the
    // batch's answer under A.
    mark = s.allParsedLines.length;
    const bA = lab('d12bA');
    const bB = lab('d12bB');
    ref = newRef();
    s.send(`@label=${bA} BATCH +${ref} draft/multiline ${chan}`);
    s.send(members(ref, chan, 'd12b', 1)[0]);
    s.send(`@label=${bB} BATCH -${ref}`);
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d12b-00 '), 10000);
    await sync(s);
    expect(answers(mark, bB).map(m => m.command), `${bB}: one ACK`).toEqual(['ACK']);
    expect(answers(mark, bA).length, `${bA}: answered once: ${answers(mark, bA).map(m => m.raw).join(' | ')}`).toBe(1);

    // (c) the same, refused (the sender is devoiced in the +m channel):
    // an ACK under B, the refusal under A.
    w.send(`MODE ${chan} -v ${s.allParsedLines.find(m => m.command === '001')?.params[0] ?? ''}`);
    await s.waitForParsedLine(m => m.command === 'MODE' && (m.params[1] ?? '') === '-v', 10000);
    mark = s.allParsedLines.length;
    const cA = lab('d12cA');
    const cB = lab('d12cB');
    ref = newRef();
    s.send(`@label=${cA} BATCH +${ref} draft/multiline ${chan}`);
    s.send(members(ref, chan, 'd12c', 1)[0]);
    s.send(`@label=${cB} BATCH -${ref}`);
    await sync(s);
    await sync(w);   // anything delivered of it has reached the watcher
    expect(answers(mark, cB).map(m => m.command), `${cB}: one ACK`).toEqual(['ACK']);
    expect(answers(mark, cA).map(m => m.command), `${cA}: the refusal`).toEqual(['404']);
    expect(received(w, chan, 'd12c')).toEqual([]);
  }, 90000);

  it('13 a member with no target fails the batch with MULTILINE_INVALID_TARGET', async () => {
    const chan = uniqueChannel('dl13');
    const w = await watcher(chan);
    const s = await plainSender(chan, 'dl13s');
    const ref = newRef();
    const mark = s.allParsedLines.length;
    s.send(`BATCH +${ref} draft/multiline ${chan}`);
    s.send(members(ref, chan, 'd13a', 1)[0]);
    s.send(`@batch=${ref} PRIVMSG`);                  // no target
    s.send(members(ref, chan, 'd13b', 1)[0]);
    s.send(`BATCH -${ref}`);
    await sync(s);
    await control(s, w, chan);
    expect(failsBatch(s, mark).map(m => m.params[1]), 'the batch fails').toEqual(['MULTILINE_INVALID_TARGET']);
    expect(s.allParsedLines.slice(mark).filter(m => m.command === '411').map(m => m.raw), 'no 411').toEqual([]);
    expect(received(w, chan, 'd13a').concat(received(w, chan, 'd13b')), 'nothing delivered').toEqual([]);
  }, 60000);

  it('14 an oper\'s batch keeps its blank line', async () => {
    const chan = uniqueChannel('dl14');
    const w = await watcher(chan);
    const o = await createClientOnServer(PRIMARY_SERVER);
    clients.push(o);
    await o.capLs();
    await o.capReq(['batch', 'draft/multiline', 'message-tags']);
    o.capEnd();
    o.register(uniqueNick('dl14o'));
    await o.waitForNumeric('001', 15000);
    o.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await o.waitForNumeric('381', 20000);
    o.send(`JOIN ${chan}`);
    await o.waitForJoin(chan, undefined, 10000);
    const ref = newRef();
    const mark = o.allParsedLines.length;
    o.send(`BATCH +${ref} draft/multiline ${chan}`);
    o.send(`@batch=${ref} PRIVMSG ${chan} :d14-00 first`);
    o.send(`@batch=${ref} PRIVMSG ${chan} :`);
    o.send(`@batch=${ref} PRIVMSG ${chan} :d14-01 third`);
    o.send(`BATCH -${ref}`);
    const end = await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith('d14-01 '), 10000);
    const inner = w.allParsedLines.filter(m => m.command === 'PRIVMSG' && m.tags.batch && m.tags.batch === end.tags.batch);
    expect(inner.map(m => m.params[1]), 'the three lines, the blank one included').toEqual(['d14-00 first', '', 'd14-01 third']);
    expect(o.allParsedLines.slice(mark).filter(m => m.command === '412' || m.command === 'FAIL').map(m => m.raw), 'no 412, no FAIL').toEqual([]);
  }, 60000);

  it('15 the server withdrawing draft/multiline fails an open batch before its CAP DEL', async () => {
    const chan = uniqueChannel('dl15');
    const w = await watcher(chan);
    const s = await plainSender(chan, 'dl15s', ['cap-notify']);
    const ref = newRef();
    const mark = s.allParsedLines.length;
    try {
      s.send(`BATCH +${ref} draft/multiline ${chan}`);
      s.send(members(ref, chan, 'd15a', 1)[0]);
      await sync(s);
      oper.send('SET CAP_draft_multiline FALSE');
      await s.waitForLine(/ CAP \S+ DEL :.*draft\/multiline/, 10000);
      for (const l of members(ref, chan, 'd15b', 2)) s.send(l);
      s.send(`BATCH -${ref}`);
      await control(s, w, chan);
    } finally {
      oper.send('RESET CAP_draft_multiline');
      await sync(oper);
    }
    const seen = s.allParsedLines.slice(mark)
      .filter(m => (m.command === 'FAIL' && m.params[0] === 'BATCH') || (m.command === 'CAP' && m.params[1] === 'DEL'))
      .map(m => (m.command === 'CAP' ? 'CAP DEL' : `FAIL ${m.params[1]}`));
    expect(seen, 'the FAIL, then the CAP DEL').toEqual(['FAIL MULTILINE_INVALID', 'CAP DEL']);
    expectInvalidNaming(failsBatch(s, mark)[0], ref);
    expect(received(w, chan, 'd15a').concat(received(w, chan, 'd15b')), 'nothing delivered').toEqual([]);
  }, 60000);
});
