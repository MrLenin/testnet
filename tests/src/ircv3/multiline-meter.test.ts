import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel, IRC_OPER, authenticateSaslPlain,
  getTestAccount, releaseTestAccount, IRCMessage,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { setFeature } from '../helpers/trim-stats.js';

/**
 * draft/multiline: a batch is admitted or refused once, at its BATCH -, by
 * the multiline meter (MULTILINE_METER_WINDOW, default 360 s; 0 = off).
 *
 * The meter keeps a debt clock per account and per connection; a batch is
 * judged against the larger.  Its price is what its members cost alone as
 * ordinary lines: 2 + bytes/120 whole seconds each on the bed's lagged
 * port, bytes = the member line as sent (`@batch=<ref> PRIVMSG #chan :...`,
 * tags included, no CR LF).  Admitted when there is no debt or debt + price
 * <= window, and then charged to both clocks; else refused whole with
 * `FAIL BATCH MULTILINE_COOLDOWN <wait>` under the batch's label, nothing
 * delivered.  A refused batch is charged by its SIZE (one second per 120
 * bytes of each member as sent, at least one) to the connection's clock,
 * that charge made before the wait is named, so the wait includes it.  No
 * refusal for rate at BATCH +.
 *
 * Every sender is on port 6675 (class RequireSASL, the default fake lag
 * 2 and 120) logged in by SASL: port 6667's class has no fake lag, so
 * every price there is 0 and the meter never refuses.  The watcher (the
 * other channel member) is on 6667.  Every member here is kept under 120
 * bytes, so each costs 2 s (memberCost() checks it); each case states its
 * batches' costs.
 *
 * Each case uses its own account (held until afterAll): the debt is the
 * account's and outlives the connection.
 */

const LAG_PORT = 6675;
const DEFAULT_WINDOW = 360;
const MEMBER_BYTES = 100;           // each member line as sent: under 120, so 2 s
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** What one member line costs alone on the lagged port: 2 + bytes/120. */
function memberCost(line: string): number {
  return 2 + Math.floor(Buffer.byteLength(line) / 120);
}

/** A batch's member lines: `@batch=<ref> PRIVMSG <chan> :<tag>-<i> xxx...`,
 * each MEMBER_BYTES long. */
function members(ref: string, chan: string, tag: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const head = `@batch=${ref} PRIVMSG ${chan} :${tag}-${String(i).padStart(2, '0')} `;
    out.push(head + 'x'.repeat(Math.max(1, MEMBER_BYTES - head.length)));
  }
  return out;
}

/** The batch's price: the sum of its members' costs. */
function batchCost(lines: string[]): number {
  return lines.reduce((n, l) => n + memberCost(l), 0);
}

/** What a batch that is thrown away costs: its members' size, one second
 * per 120 bytes of each, at least one. */
function batchSize(lines: string[]): number {
  return lines.reduce((n, l) => n + Math.max(1, Math.floor(Buffer.byteLength(l) / 120)), 0);
}

const newRef = (): string => `mm${uniqueId().slice(0, 6)}`;

describe('draft/multiline: the meter judges a batch at its close', () => {
  let oper: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const accounts: string[] = [];

  /** Everything @a c sent before this has been handled (PING/PONG). */
  async function sync(c: RawSocketClient): Promise<void> {
    const token = `mms${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), 30000);
  }

  /** Is a PING sent now answered within @a ms? */
  async function pongWithin(c: RawSocketClient, ms: number): Promise<boolean> {
    const token = `mmp${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    try {
      await c.waitForLine(new RegExp(`PONG .*${token}`), ms);
      return true;
    } catch {
      return false;
    }
  }

  /** The setting's value as GET reports it, or null when the server has
   * no such setting (493). */
  async function getFeature(name: string): Promise<string | null> {
    oper.clearRawBuffer();
    oper.send(`GET ${name}`);
    const r = await oper.waitForParsedLine(
      m => (m.command === '284' && m.raw.includes(`value of ${name}: `))
        || (m.command === '493' && m.raw.includes(name)), 15000);
    if (r.command === '493') return null;
    return r.raw.slice(r.raw.indexOf(`value of ${name}: `) + `value of ${name}: `.length).trim();
  }

  /** Run @a body with MULTILINE_METER_WINDOW at @a window; the default is
   * put back in every outcome.  The setting is checked after the body, so a
   * server without it fails on the behaviour first. */
  async function withWindow(window: number, body: () => Promise<void>): Promise<void> {
    try {
      await setFeature(oper, 'MULTILINE_METER_WINDOW', window);
      await sync(oper);
      await body();
      expect(await getFeature('MULTILINE_METER_WINDOW'), 'the window in force').toBe(String(window));
    } finally {
      oper.send('RESET MULTILINE_METER_WINDOW');
      await sync(oper);
    }
  }

  /** A client on the lagged port, logged in by SASL as @a account, hold
   * off (its QUIT ends its session). */
  async function login(account: string, password: string, prefix: string,
                       extraCaps: string[] = []): Promise<{ c: RawSocketClient; nick: string }> {
    const c = await createRawSocketClient(PRIMARY_SERVER.host, LAG_PORT);
    clients.push(c);
    await c.capLs();
    const r = await c.capReq(['sasl', 'batch', 'draft/multiline', 'message-tags', ...extraCaps]);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, account, password);
    expect(res.success, `SASL PLAIN ${account}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    const nick = uniqueNick(prefix);
    c.register(nick);
    const welcome = await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 15000);
    await sleep(400);
    await bouncerDisableHold(c);
    return { c, nick: welcome.params[0] || nick };
  }

  /** A fresh account of its own (held until afterAll). */
  async function account(): Promise<{ account: string; password: string }> {
    const acc = await getTestAccount();
    if (acc.fromPool) accounts.push(acc.account);
    return { account: acc.account, password: acc.password };
  }

  /** A sender on the lagged port, in @a chan. */
  async function sender(chan: string, prefix: string, extraCaps: string[] = [],
                        acc?: { account: string; password: string }) {
    const a = acc ?? await account();
    const s = await login(a.account, a.password, prefix, extraCaps);
    s.c.send(`JOIN ${chan}`);
    await s.c.waitForJoin(chan, undefined, 10000);
    return { ...s, ...a };
  }

  /** The other member, on 6667 with draft/multiline: it creates @a chan
   * (and is its op). */
  async function watcher(chan: string): Promise<RawSocketClient> {
    const w = await createClientOnServer(PRIMARY_SERVER);
    clients.push(w);
    await w.capLs();
    await w.capReq(['batch', 'draft/multiline', 'message-tags']);
    w.capEnd();
    w.register(uniqueNick('mmw'));
    await w.waitForNumeric('001', 15000);
    w.send(`JOIN ${chan}`);
    await w.waitForJoin(chan, undefined, 10000);
    return w;
  }

  /** The lines of @a tag's batch @a w has received in @a chan. */
  function received(w: RawSocketClient, chan: string, tag: string): IRCMessage[] {
    return w.allParsedLines.filter(m => m.command === 'PRIVMSG'
      && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
      && (m.params[1] ?? '').startsWith(`${tag}-`));
  }

  /** @a w receives all @a n lines of @a tag's batch. */
  async function expectDelivered(w: RawSocketClient, chan: string, tag: string, n: number): Promise<void> {
    const last = `${tag}-${String(n - 1).padStart(2, '0')} `;
    await w.waitForParsedLine(m => m.command === 'PRIVMSG' && (m.params[1] ?? '').startsWith(last), 10000);
    expect(received(w, chan, tag).length, `${tag}: every line delivered`).toBe(n);
  }

  /** Send a whole batch at once.  Returns its price. */
  function sendBatch(c: RawSocketClient, chan: string, tag: string, n: number,
                     label?: string): { ref: string; cost: number } {
    const ref = newRef();
    const lines = members(ref, chan, tag, n);
    c.send(`${label ? `@label=${label} ` : ''}BATCH +${ref} draft/multiline ${chan}`);
    for (const l of lines) c.send(l);
    c.send(`BATCH -${ref}`);
    return { ref, cost: batchCost(lines) };
  }

  /** Send a batch's BATCH + and members, check nothing refused it yet, then
   * its BATCH -: the MULTILINE_COOLDOWN FAIL must come after the close.
   * No line may fence the open batch (any line that is not part of it fails
   * it: the client-batch rule), so the fence is a PING BEFORE the opening
   * -- its PONG says the fake-lag gate let it through -- and then time.
   * On 6675 (class RequireSASL: 2 s + bytes/120 a line, lines wait while
   * the fake-lag
   * clock is 10 s or more ahead, the queue looked at again by the 2-second
   * process timer): the fence PING is taken with the clock under 10 s
   * ahead and adds 2 (a short PING: 2 + 0), so the clock is at most 11 s
   * ahead (whole seconds) when the opening arrives; it is under 10 again
   * at most 2 s later, and the timer comes back within 2 s of the read
   * that left the opening waiting (one more second for the one-second
   * clock): the opening is taken within 3 s of the PONG.  5 s leaves 2 s
   * for a slow hub.
   * A refusal at the opening would have come within that time.
   * Returns the FAIL and the batch's price. */
  async function expectRefusedAtClose(c: RawSocketClient, chan: string, tag: string, n: number,
                                      label?: string): Promise<{ fail: IRCMessage; cost: number; size: number; wait: number; closed: number; seen: number }> {
    const ref = newRef();
    const lines = members(ref, chan, tag, n);
    await sync(c);
    const mark = c.allParsedLines.length;
    c.send(`${label ? `@label=${label} ` : ''}BATCH +${ref} draft/multiline ${chan}`);
    for (const l of lines) c.send(l);
    await sleep(5000);
    const early = c.allParsedLines.slice(mark).filter(m => m.command === 'FAIL');
    expect(early.map(m => m.raw), `${tag}: nothing refused the batch before its BATCH -`).toEqual([]);
    const closed = Date.now();
    c.send(`BATCH -${ref}`);
    const fail = await c.waitForParsedLine(m => m.command === 'FAIL' && m.params[0] === 'BATCH', 10000);
    const seen = Date.now();
    expect(fail.params[1], `${tag}: ${fail.raw}`).toBe('MULTILINE_COOLDOWN');
    return { fail, cost: batchCost(lines), size: batchSize(lines), wait: parseInt(fail.params[2], 10), closed, seen };
  }

  beforeAll(async () => {
    oper = await createClientOnServer(PRIMARY_SERVER);
    await oper.capLs();
    oper.capEnd();
    oper.register(`mmop${uniqueId().slice(0, 5)}`);
    await oper.waitForNumeric('001', 15000);
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    oper.send('RESET MULTILINE_METER_WINDOW');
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
      oper.send('RESET MULTILINE_COOLDOWN_DISCOUNT');
      await sync(oper);
    } catch (e) { console.warn(`[cleanup] settings: ${e}`); }
    try { oper.send('QUIT'); oper.close(); } catch { /* gone */ }
    for (const a of accounts) releaseTestAccount(a);
    accounts.length = 0;
  });

  it('two batches back to back are both delivered', async () => {
    await withWindow(DEFAULT_WINDOW, async () => {
      const chan = uniqueChannel('mm1');
      const w = await watcher(chan);
      const s = await sender(chan, 'mm1s');
      // 5 members x 2 s = 10 each: 0 + 10 and 10 + 10 are within 360.
      const a = sendBatch(s.c, chan, 'm1a', 5);
      const b = sendBatch(s.c, chan, 'm1b', 5);
      expect([a.cost, b.cost]).toEqual([10, 10]);
      await expectDelivered(w, chan, 'm1a', 5);
      await expectDelivered(w, chan, 'm1b', 5);
      await sync(s.c);
      const fails = s.c.allParsedLines.filter(m => m.command === 'FAIL').map(m => m.raw);
      expect(fails, 'no refusal').toEqual([]);
    });
  }, 90000);

  it('a batch that does not fit is refused at its close with the wait, and nothing of it is delivered', async () => {
    await withWindow(40, async () => {
      const chan = uniqueChannel('mm2');
      const w = await watcher(chan);
      const s = await sender(chan, 'mm2s');
      // 10 members x 2 s = 20: fits an empty meter (0 + 20 <= 40), charged
      // to both clocks at its close (t0).
      const sentFirst = Date.now();
      const first = sendBatch(s.c, chan, 'm2a', 10);
      expect(first.cost).toBe(20);
      await expectDelivered(w, chan, 'm2a', 10);
      const firstSeen = Date.now();
      // 15 members x 2 s = 30, size 15 (1 s each).  At its close (e whole
      // seconds after t0) the debt is 20 - e and 20 - e + 30 > 40: refused.
      // Its size is charged first, to the connection's clock: 20 - e + 15 =
      // 35 - e (under the window), so the wait is 35 - e + 30 - 40 = 25 - e.
      const r = await expectRefusedAtClose(s.c, chan, 'm2b', 15);
      expect([r.cost, r.size]).toEqual([30, 15]);
      // e is at least the whole seconds between the first batch's delivery
      // and this close, at most those between its sending and the FAIL.
      const eLow = Math.floor(Math.max(0, r.closed - firstSeen) / 1000);
      const eHigh = Math.ceil((r.seen - sentFirst) / 1000);
      expect(r.wait, `${r.fail.raw} (e in ${eLow}..${eHigh})`).toBeGreaterThanOrEqual(20 + 15 + 30 - 40 - eHigh);
      expect(r.wait, `${r.fail.raw} (e in ${eLow}..${eHigh})`).toBeLessThanOrEqual(20 + 15 + 30 - 40 - eLow);
      await sleep(3000);
      expect(received(w, chan, 'm2b').map(m => m.raw), 'nothing of the refused batch').toEqual([]);
      // The same batch, sent once the wait has passed, is delivered (the
      // debt is then 35 - e - (26 - e) = 9: 9 + 30 <= 40).
      await sleep(Math.max(0, (r.wait + 1) * 1000 - (Date.now() - r.seen)));
      const again = sendBatch(s.c, chan, 'm2c', 15);
      expect(again.cost).toBe(30);
      await expectDelivered(w, chan, 'm2c', 15);
    });
  }, 120000);

  it('a batch that costs more than the window is delivered when the meter is empty', async () => {
    await withWindow(10, async () => {
      const chan = uniqueChannel('mm3');
      const w = await watcher(chan);
      const s = await sender(chan, 'mm3s');
      // 20 members x 2 s = 40, more than the window of 10: no debt, so admitted.
      const big = sendBatch(s.c, chan, 'm3a', 20);
      expect(big.cost).toBe(40);
      await expectDelivered(w, chan, 'm3a', 20);
      // It was charged: a 1-member batch (2 s) at once meets a debt of about
      // 40 and is refused at its close (wait about 40 + 2 - 10 = 32).
      const r = await expectRefusedAtClose(s.c, chan, 'm3b', 1);
      expect(r.cost).toBe(2);
      expect(r.wait, r.fail.raw).toBeGreaterThanOrEqual(1);
    });
  }, 90000);

  it('the debt is the account\'s: a reconnect does not clear it, another account is not held', async () => {
    await withWindow(40, async () => {
      const chan = uniqueChannel('mm4');
      const w = await watcher(chan);
      const accX = await account();
      const x = await sender(chan, 'mm4x', [], accX);
      // 20 members x 2 s = 40: fills the window (0 + 40 <= 40).
      const fill = sendBatch(x.c, chan, 'm4a', 20);
      expect(fill.cost).toBe(40);
      await expectDelivered(w, chan, 'm4a', 20);
      x.c.send('QUIT :reconnecting');
      await x.c.waitForLine(/^ERROR /, 10000).catch(() => undefined);
      x.c.close();
      // X again, a new connection (its own clock empty); the account's debt
      // is about 40 less the seconds the reconnect took.  5 members x 2 s =
      // 10: refused (wait about debt + 10 - 40 >= 1).
      const x2 = await sender(chan, 'mm4x', [], accX);
      const r = await expectRefusedAtClose(x2.c, chan, 'm4b', 5);
      expect(r.cost).toBe(10);
      expect(r.wait, r.fail.raw).toBeGreaterThanOrEqual(1);
      // Y, another account, sends the same batch: delivered.
      const y = await sender(chan, 'mm4y');
      const yb = sendBatch(y.c, chan, 'm4c', 5);
      expect(yb.cost).toBe(10);
      await expectDelivered(w, chan, 'm4c', 5);
      expect(received(w, chan, 'm4b').map(m => m.raw), 'nothing of X\'s refused batch').toEqual([]);
    });
  }, 120000);

  it('window 0 turns the meter off', async () => {
    await withWindow(0, async () => {
      const chan = uniqueChannel('mm5');
      const w = await watcher(chan);
      const s = await sender(chan, 'mm5s');
      // 20 members x 2 s = 40 each, 120 in all: no meter, all delivered.
      for (const tag of ['m5a', 'm5b', 'm5c']) expect(sendBatch(s.c, chan, tag, 20).cost).toBe(40);
      for (const tag of ['m5a', 'm5b', 'm5c']) await expectDelivered(w, chan, tag, 20);
      await sync(s.c);
      expect(s.c.allParsedLines.filter(m => m.command === 'FAIL').map(m => m.raw), 'no refusal').toEqual([]);
    });
  }, 90000);

  it('a batch the channel refuses is not charged', async () => {
    // Window 33.  A 10-member batch costs 20 (10 x 2 s); its size alone is
    // 10 s (one per member), what a refused batch is charged, to the
    // connection's clock.  So the second batch fits, 10 + 20 <= 33.  Had the
    // refused batch been charged its 20, the second would meet 20 + 20 - t
    // > 33 (t, the seconds between the two, under 7) and be refused.
    await withWindow(33, async () => {
      const chan = uniqueChannel('mm6');
      const w = await watcher(chan);
      w.send(`MODE ${chan} +m`);
      await w.waitForMode(chan, '+m', 10000);
      const s = await sender(chan, 'mm6s');
      const t0 = Date.now();
      const refused = sendBatch(s.c, chan, 'm6a', 10);
      expect(refused.cost).toBe(20);
      const no = await s.c.waitForParsedLine(m => m.command === '404'
        || (m.command === 'FAIL' && m.params[0] === 'BATCH'), 10000);
      expect(no.command, `refused by the channel: ${no.raw}`).toBe('404');
      w.send(`MODE ${chan} -m`);
      await s.c.waitForMode(chan, '-m', 10000);
      const second = sendBatch(s.c, chan, 'm6b', 10);
      expect(second.cost).toBe(20);
      await expectDelivered(w, chan, 'm6b', 10);
      expect(Date.now() - t0, 'the two batches within 6 s').toBeLessThan(6000);
      expect(received(w, chan, 'm6a').map(m => m.raw), 'nothing of the refused batch').toEqual([]);
      // The meter is live: a third 10-member batch at once meets the second's
      // 20 (on the connection's clock, after the refused batch's 10 of size)
      // and is refused at its close.
      const r = await expectRefusedAtClose(s.c, chan, 'm6c', 10);
      expect(r.wait, r.fail.raw).toBeGreaterThanOrEqual(1);
    });
  }, 90000);

  it('the refusal is the batch\'s answer', async () => {
    await withWindow(40, async () => {
      const chan = uniqueChannel('mm7');
      const w = await watcher(chan);
      const s = await sender(chan, 'mm7s', ['labeled-response']);
      // 20 members x 2 s = 40 fills the window; 5 more (10) do not fit.
      const fill = sendBatch(s.c, chan, 'm7a', 20);
      expect(fill.cost).toBe(40);
      await expectDelivered(w, chan, 'm7a', 20);
      const label = `mm7${uniqueId().slice(0, 4)}`;
      const mark = s.c.allParsedLines.length;
      const r = await expectRefusedAtClose(s.c, chan, 'm7b', 5, label);
      expect(r.cost).toBe(10);
      // Its size is the first input thrown away: absorbed whole, nothing
      // on the ordinary clock, though the meter is full of delivered input.
      expect(await pongWithin(s.c, 3000), 'not lagged by the refusal').toBe(true);
      expect(r.fail.tags.label, r.fail.raw).toBe(label);
      await sync(s.c);
      const labelled = s.c.allParsedLines.slice(mark).filter(m => m.tags.label === label).map(m => m.raw);
      expect(labelled, 'the FAIL is the label\'s one answer').toEqual([r.fail.raw]);
      await sync(w);   // anything delivered of the refused batch has reached the watcher
      expect(received(w, chan, 'm7b').map(m => m.raw), 'nothing of the refused batch').toEqual([]);
    });
  }, 90000);

  it('the meter is judged before the channel\'s own refusals', async () => {
    await withWindow(40, async () => {
      const chan = uniqueChannel('mm8');
      const w = await watcher(chan);
      const s = await sender(chan, 'mm8s');
      // 20 members x 2 s = 40 fills the window.
      const fill = sendBatch(s.c, chan, 'm8a', 20);
      expect(fill.cost).toBe(40);
      await expectDelivered(w, chan, 'm8a', 20);
      // +m: the channel would refuse the next batch too (404).  It does not
      // fit the meter either (about 40 + 10 > 40): the meter's refusal is
      // the one sent.
      w.send(`MODE ${chan} +m`);
      await s.c.waitForMode(chan, '+m', 10000);
      const mark = s.c.allParsedLines.length;
      const r = await expectRefusedAtClose(s.c, chan, 'm8b', 5);
      expect(r.cost).toBe(10);
      expect(await pongWithin(s.c, 3000), 'not lagged by the refusal').toBe(true);
      await sync(s.c);
      expect(s.c.allParsedLines.slice(mark).filter(m => m.command === '404').map(m => m.raw),
        'no channel refusal').toEqual([]);
      await sync(w);
      expect(received(w, chan, 'm8b').map(m => m.raw), 'nothing of the refused batch').toEqual([]);
    });
  }, 90000);

  it('MULTILINE_COOLDOWN_DISCOUNT is still an accepted setting name', async () => {
    try {
      const mark = oper.allParsedLines.length;
      await setFeature(oper, 'MULTILINE_COOLDOWN_DISCOUNT', 40);
      await sync(oper);
      const refused = oper.allParsedLines.slice(mark)
        .filter(m => m.command === '493' || m.command === '494').map(m => m.raw);
      expect(refused, 'no "No such feature"').toEqual([]);
      expect(await getFeature('MULTILINE_COOLDOWN_DISCOUNT')).toBe('40');
    } finally {
      oper.send('RESET MULTILINE_COOLDOWN_DISCOUNT');
      await sync(oper);
    }
  }, 60000);
});
