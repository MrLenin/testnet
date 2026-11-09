/**
 * CHATHISTORY TARGETS lists the requester's OWN targets with BETWEEN's
 * semantics (W5 Task 11; ircv3/ircv3-specifications#604; user decisions
 * 2026-11-08, task-11-addendum.md).
 *
 * The spec (extensions/chathistory.md): TARGETS' "parameters have the same
 * semantics as BETWEEN ... they match against the latest message stored for
 * the target" (:119); BETWEEN's results are "counted starting from and
 * excluding the first message selector, while finishing on and excluding
 * the second. This may be forwards or backwards in time" (:111); rows go in
 * ascending time order (:126).  So both bounds are exclusive, the limit
 * counts from the FIRST argument, and the argument order is the direction:
 *   - TARGETS <older> <newer> N  pages forwards: the N oldest after <older>;
 *   - TARGETS <newer> <older> N  pages backwards: the N newest before <newer>.
 *
 * Before: the server walked every target it held in key order, stopped after
 * min(3 x limit, 500) matches, and sent the newest `limit` of that slice,
 * newest first, whatever the argument order; every +H channel was listed to
 * everyone; the federated peers were skipped whenever the local walk filled
 * the page; and the responder resolved the requester by its numeric alone.
 *
 * Cases:
 *   1. backwards, more than three times the limit: the newest two;
 *   2. backwards from a target's own time: the two before it, ascending;
 *   3. an unjoined +H channel is not listed; a joined one is;
 *   4. PM conversations, whichever half of the pair key the requester is;
 *   5. a PM conversation only the leaf holds, listed on the hub as the newest
 *      (at the leaf's stamp: the hub holds no row of that message);
 *   6. goguma's forward paging loop lists every target and stops;
 *   7. a backwards single page (gamja; Seance since evilnet/seance#217);
 * RUN_RESTART_TESTS=1 (fake link, leaf SQUIT; run alone):
 *   8. a requester token that does not name the client is answered E 0 U;
 *   9. while a storage peer is split the page is partial and has no end tag.
 *
 * Accounts come from the pool; every authed client's hold is turned off
 * before it QUITs.  `from` is 1 s before a case starts, FUTURE 60 s ahead.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  bouncerDisableHold,
  uniqueId,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_MSG_CAPS,
  authed,
  operOn,
  splitLeaf,
  healLeaf,
  sleep,
  tagOf,
  LEAF_NAME,
} from '../helpers/chathistory-bed.js';
import { restoreLinks } from '../helpers/topology.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';
const PARTIAL = 'evilnet.github.io/chathistory-partial';

interface Page {
  rows: string[];
  times: string[];
  end: boolean;
  partial: boolean;
  dump: string;
}

/** CHATHISTORY TARGETS <a> <b> <limit>: the rows in order, the opener's tags. */
async function targets(c: RawSocketClient, a: string, b: string, limit: number): Promise<Page> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY TARGETS timestamp=${a} timestamp=${b} ${limit}`);
  const deadline = Date.now() + 12_000;
  let opener = '';
  let id = '';
  for (;;) {
    const lines = c.allLines.slice(start);
    if (!opener) {
      opener = lines.find((l) => / BATCH \+\S+ draft\/chathistory-targets/.test(l)) ?? '';
      if (opener) id = / BATCH \+(\S+) /.exec(opener)![1];
    }
    if (id && lines.some((l) => new RegExp(` BATCH -${id}\\s*$`).test(l))) break;
    if (lines.some((l) => / FAIL CHATHISTORY /.test(l))) throw new Error(`FAIL: ${lines.join(' | ')}`);
    if (Date.now() > deadline) throw new Error(`no TARGETS batch close: ${lines.join(' | ')}`);
    await sleep(100);
  }
  const lines = c.allLines.slice(start);
  const rowLines = lines.filter((l) => / CHATHISTORY TARGETS \S+ \S+/.test(l));
  const tags = opener.startsWith('@') ? opener.slice(1).split(' ', 1)[0].split(';') : [];
  return {
    rows: rowLines.map((l) => / CHATHISTORY TARGETS (\S+) /.exec(l)![1]),
    times: rowLines.map((l) => / CHATHISTORY TARGETS \S+ (\S+)/.exec(l)![1]),
    end: tags.includes('draft/chathistory-end'),
    partial: tags.includes(PARTIAL),
    dump: lines.filter((l) => /BATCH|TARGETS/.test(l)).join('\n'),
  };
}

/** Say `text` to `target` and return the echo's time tag. */
async function sayAt(c: RawSocketClient, target: string, text: string): Promise<string> {
  const start = c.allLines.length;
  c.send(`PRIVMSG ${target} :${text}`);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await sleep(50);
    const echo = c.allLines.slice(start).find((l) => / PRIVMSG /.test(l) && l.includes(text));
    if (echo) {
      const t = tagOf(echo, 'time');
      expect(t, `echo carries a time:\n${echo}`).toBeTruthy();
      return t!;
    }
  }
  throw new Error(`no echo for "${text}"`);
}

const iso = (ms: number): string => new Date(ms).toISOString();
const lc = (xs: string[]): string[] => xs.map((x) => x.toLowerCase());

describe('CHATHISTORY TARGETS: the requester\'s own targets, BETWEEN semantics (W5 Task 11)', () => {
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T, hold = true): T => {
    clients.push(c);
    if (hold) holds.push(c);
    return c;
  };

  afterEach(async () => {
    for (const h of holds) {
      try {
        await bouncerDisableHold(h);
      } catch {
        /* best effort */
      }
    }
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    holds.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await sleep(500);
  });

  /** `me` (pool, HUB) in eight fresh channels -a .. -h. */
  async function eightChannels(prefix: string): Promise<{ me: RawSocketClient; chans: string[] }> {
    const me = track(await authed(HUB, prefix, pool, undefined, CH_MSG_CAPS));
    const tag = uniqueId().slice(0, 6).toLowerCase();
    const chans = 'abcdefgh'.split('').map((x) => `#w5own-${tag}-${x}`);
    for (const ch of chans) {
      me.send(`JOIN ${ch}`);
      await me.waitForJoin(ch);
    }
    await sleep(300);
    return { me, chans };
  }

  it('backwards: the newest targets when the requester has more than three times the limit', async () => {
    const from = iso(Date.now() - 1000);
    const { me, chans } = await eightChannels('wo1');
    for (const ch of chans) await sayAt(me, ch, `one-${ch}`);   // a first, h last
    await sleep(800);
    const r = await targets(me, iso(Date.now() + 60_000), from, 2);
    // Before: [f, e] -- the walk stopped after a..f in key order, newest first.
    expect(lc(r.rows), r.dump).toEqual([chans[6], chans[7]]);
    expect(r.end, `more lies beyond the page:\n${r.dump}`).toBe(false);
  }, 90_000);

  it('backwards from a target\'s own time: the two before it, ascending', async () => {
    const from = iso(Date.now() - 1000);
    const { me, chans } = await eightChannels('wo2');
    const at: Record<string, string> = {};
    for (const ch of [...chans].reverse()) at[ch] = await sayAt(me, ch, `one-${ch}`);   // h first, a last
    await sleep(800);
    const r = await targets(me, at[chans[5]], from, 2);
    // Exclusive: f itself is not listed; g and h are older than f.
    expect(lc(r.rows), r.dump).toEqual([chans[7], chans[6]]);
    expect(r.times[0] < r.times[1], `ascending: ${r.times.join(' ')}`).toBe(true);
  }, 90_000);

  it('an unjoined +H channel is not listed; a joined one is', async () => {
    const from = iso(Date.now() - 1000);
    const tag = uniqueId().slice(0, 6).toLowerCase();
    const pubOut = `#w5own-${tag}-out`;
    const pubIn = `#w5own-${tag}-in`;
    const mine = `#w5own-${tag}-mine`;
    const other = track(await authed(HUB, 'woo', pool, undefined, CH_MSG_CAPS));
    for (const ch of [pubOut, pubIn]) {
      other.send(`JOIN ${ch}`);
      await other.waitForJoin(ch);
      other.send(`MODE ${ch} +H`);
      await other.waitForLine(new RegExp(` MODE ${ch} \\+H`), 5000);
      await sayAt(other, ch, `public-${ch}`);
    }
    const me = track(await authed(HUB, 'wom', pool, undefined, CH_MSG_CAPS));
    for (const ch of [pubIn, mine]) {
      me.send(`JOIN ${ch}`);
      await me.waitForJoin(ch);
    }
    await sayAt(me, mine, 'mine');
    await sleep(800);
    const r = await targets(me, from, iso(Date.now() + 60_000), 10);
    // Before: pubOut was listed too (every +H channel, to everyone).
    expect(lc(r.rows).sort(), r.dump).toEqual([mine, pubIn].sort());
  }, 90_000);

  it('PM conversations are listed whichever half of the pair key the requester is', async () => {
    const from = iso(Date.now() - 1000);
    const accts = [];
    for (let i = 0; i < 3; i++) {
      const a = await getTestAccount();
      if (a.fromPool) pool.push(a.account);
      accts.push({ account: a.account, password: a.password });
    }
    // Sorted by name: lo < me < hi, so the pair keys are "lo:me" and "me:hi".
    accts.sort((x, y) => (x.account.toLowerCase() < y.account.toLowerCase() ? -1 : 1));
    const lo = track(await authed(HUB, 'wpl', pool, accts[0], CH_MSG_CAPS));
    const me = track(await authed(HUB, 'wpm', pool, accts[1], CH_MSG_CAPS));
    const hi = track(await authed(HUB, 'wph', pool, accts[2], CH_MSG_CAPS));
    const nick = async (c: RawSocketClient): Promise<string> => {
      const w = c.allLines.find((l) => / 001 /.test(l))!;
      return / 001 (\S+) /.exec(w)![1];
    };
    const loNick = await nick(lo);
    const meNick = await nick(me);
    const hiNick = await nick(hi);
    await sayAt(lo, meNick, `lo-to-me-${uniqueId()}`);
    await sleep(300);
    await sayAt(me, hiNick, `me-to-hi-${uniqueId()}`);
    await sleep(800);
    const r = await targets(me, from, iso(Date.now() + 60_000), 10);
    // Ascending: the conversation with lo is the older one.
    expect(lc(r.rows), r.dump).toEqual(lc([loNick, hiNick]));
  }, 90_000);

  it('a PM conversation only the leaf holds is listed on the hub when it is the newest', async () => {
    const from = iso(Date.now() - 1000);
    const tag = uniqueId().slice(0, 6).toLowerCase();
    const chan = `#w5own-${tag}-r`;
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    const acctR = { account: a.account, password: a.password };

    const r1 = await authed(HUB, 'wr1', pool, acctR, CH_MSG_CAPS);
    clients.push(r1);
    r1.send(`JOIN ${chan}`);
    await r1.waitForJoin(chan);
    await sayAt(r1, chan, 'hub-side');
    expect(await bouncerDisableHold(r1), 'r1 hold off').toBe(true);
    r1.send('QUIT');
    await sleep(1500);

    const pAcct = await getTestAccount();
    if (pAcct.fromPool) pool.push(pAcct.account);
    const p = track(await authed(LEAF, 'wrp', pool, { account: pAcct.account, password: pAcct.password }, CH_MSG_CAPS));
    const pNick = / 001 (\S+) /.exec(p.allLines.find((l) => / 001 /.test(l))!)![1];
    const r2 = await authed(LEAF, 'wr2', pool, acctR, CH_MSG_CAPS);
    clients.push(r2);
    const leafAt = await sayAt(r2, pNick, `leaf-only-${uniqueId()}`);
    expect(await bouncerDisableHold(r2), 'r2 hold off').toBe(true);
    r2.send('QUIT');
    await sleep(1500);

    const r3 = track(await authed(HUB, 'wr3', pool, acctR, CH_MSG_CAPS));
    r3.send(`JOIN ${chan}`);
    await r3.waitForJoin(chan);
    await sleep(800);
    const r = await targets(r3, iso(Date.now() + 60_000), from, 1);
    // Before: [chan] -- the local page was full, so no peer was asked.
    // The row is the conversation at the leaf-only message's own time (the
    // stamp only the leaf holds).  Its name: p's account when the hub holds
    // none of the pair's rows (Finding 12); pool accounts are reused, so the
    // hub can hold older rows of this pair from earlier tests and name it
    // after the nick those carry (test-writing: PM pair-key contamination).
    expect(r.rows.length, r.dump).toBe(1);
    expect(r.rows[0].toLowerCase(), r.dump).not.toBe(chan);
    expect(r.times[0], `the leaf's stamp:\n${r.dump}`).toBe(leafAt);
  }, 120_000);

  it('goguma\'s forward paging loop lists every target and stops', async () => {
    const from = iso(Date.now() - 1000);
    const { me, chans } = await eightChannels('wog');
    for (const ch of chans) await sayAt(me, ch, `one-${ch}`);
    await sleep(800);
    const future = iso(Date.now() + 60_000);
    // lib/client_controller.dart _fetchAllChatHistoryTargets, limit 3.
    const seen = new Set<string>();
    let t1 = from;
    let pages = 0;
    let stopped = false;
    const log: string[] = [];
    while (pages < 12) {
      const page = await targets(me, t1, future, 3);
      pages++;
      log.push(`${t1}: ${page.rows.join(',')}`);
      for (const x of page.rows) seen.add(x.toLowerCase());
      if (page.rows.length < 3) {
        stopped = true;
        break;
      }
      const lastTs = page.times[page.times.length - 1];
      const others = page.times.filter((t) => t !== lastTs);
      t1 = others.length ? others[others.length - 1] : lastTs;
    }
    expect(stopped, `the loop never stopped:\n${log.join('\n')}`).toBe(true);
    expect([...seen].sort(), log.join('\n')).toEqual([...chans].sort());
  }, 120_000);

  it('backwards single page (gamja; Seance since seance#217): every target, ascending, final', async () => {
    const from = iso(Date.now() - 1000);
    const { me, chans } = await eightChannels('wob');
    for (const ch of chans.slice(0, 3)) await sayAt(me, ch, `one-${ch}`);
    await sleep(800);
    const r = await targets(me, iso(Date.now() + 60_000), from, 100);
    expect(lc(r.rows), r.dump).toEqual(chans.slice(0, 3));
    expect(r.end, `nothing lies beyond, and the leaf answered:\n${r.dump}`).toBe(true);
    expect(r.partial, r.dump).toBe(false);
  }, 90_000);
});

describe.skipIf(!RUN_RESTART)('CHATHISTORY TARGETS on the wire and across a split (W5 Task 11)', () => {
  let fake: FakeServer | undefined;
  let me: RawSocketClient;
  let opHub: RawSocketClient;
  let meNum = '';
  let meAccount = '';
  let chan = '';
  const pool: string[] = [];

  beforeAll(async () => {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    meAccount = a.account;
    me = await authed(HUB, 'wow', pool, { account: a.account, password: a.password }, CH_MSG_CAPS);
    opHub = await operOn(HUB);
    chan = `#w5own-${uniqueId().slice(0, 6).toLowerCase()}-w`;
    me.send(`JOIN ${chan}`);
    await me.waitForJoin(chan);
    await sayAt(me, chan, 'on the wire');
    const meNick = / 001 (\S+) /.exec(me.allLines.find((l) => / 001 /.test(l))!)![1];
    fake = await linkFakeServer({ flags: 'v' });
    const n = fake.lines
      .map((l) => new RegExp(` N ${meNick} \\d+ .* (\\S{5}) :`).exec(l))
      .find((m) => m);
    if (!n) throw new Error(`the hub's burst named no ${meNick}: ${fake.lines.slice(0, 30).join(' | ')}`);
    meNum = n[1];
  }, 120_000);

  afterAll(async () => {
    if (fake) await fake.squit('targets wire done');
    try {
      await bouncerDisableHold(me);
    } catch {
      /* best effort */
    }
    for (const c of [me, opHub]) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* gone */
      }
    }
    for (const x of pool) releaseTestAccount(x);
  }, 60_000);

  const reply = (body: string): RegExp => new RegExp(`^(?:@\\S+ )?\\S+ CH ${body}`);

  it('a requester token that does not name the client is answered E 0 U', async () => {
    const f = fake!;
    const num = f.numeric;
    const span = `${iso(Date.now() - 600_000)},${iso(Date.now() + 60_000)}`;
    // Before: the responder ignored the token, resolved P<yxx> alone, and listed the targets.
    let from = f.mark();
    f.send(`${num} CH Q * T ${span} 10 ${num}1 ${f.hubNumeric} * P${meNum} 0 Anot-${meAccount}`);
    const e = await f.waitFor((l) => reply(`E ${num}1 `).test(l), 15_000, from);
    expect(f.lines.slice(from).filter((l) => reply(`T ${num}1 `).test(l)), 'no row').toEqual([]);
    expect(e).toMatch(reply(`E ${num}1 :?0 :?U\\s*$`));

    // The matching token: the requester's own targets.
    from = f.mark();
    f.send(`${num} CH Q * T ${span} 10 ${num}2 ${f.hubNumeric} * P${meNum} 0 A${meAccount}`);
    await f.waitFor((l) => reply(`E ${num}2 `).test(l), 15_000, from);
    const rows = f.lines.slice(from).filter((l) => reply(`T ${num}2 `).test(l));
    expect(rows.some((l) => l.toLowerCase().includes(` ${chan} `)), rows.join(' | ')).toBe(true);

    // No token (an older origin): resolved by the numeric, as before.
    from = f.mark();
    f.send(`${num} CH Q * T ${span} 10 ${num}3 ${f.hubNumeric} * P${meNum}`);
    await f.waitFor((l) => reply(`E ${num}3 `).test(l), 15_000, from);
    const old = f.lines.slice(from).filter((l) => reply(`T ${num}3 `).test(l));
    expect(old.some((l) => l.toLowerCase().includes(` ${chan} `)), old.join(' | ')).toBe(true);
  }, 60_000);

  it('while a storage peer is split the page is partial and carries no end tag', async () => {
    const from = iso(Date.now() - 600_000);
    let linked = true;
    try {
      await splitLeaf(opHub);
      linked = false;
      await sleep(1000);
      const r = await targets(me, iso(Date.now() + 60_000), from, 100);
      expect(lc(r.rows), r.dump).toContain(chan);
      // Before: no storage peer linked -> "complete", end tag, no partial tag.
      expect(r.partial, `the leaf's answer is missing:\n${r.dump}`).toBe(true);
      expect(r.end, r.dump).toBe(false);
      await healLeaf(opHub);
      linked = true;
    } finally {
      if (!linked) await restoreLinks([LEAF_NAME]);
    }
    // After the heal (once the leaf's burst has ended) the page is whole again.
    const deadline = Date.now() + 60_000;
    let after = await targets(me, iso(Date.now() + 60_000), from, 100);
    while (after.partial && Date.now() < deadline) {
      await sleep(2000);
      after = await targets(me, iso(Date.now() + 60_000), from, 100);
    }
    expect(after.partial, after.dump).toBe(false);
    expect(after.end, after.dump).toBe(true);
  }, 180_000);
});
