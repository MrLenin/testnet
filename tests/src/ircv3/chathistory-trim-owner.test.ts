/**
 * Chathistory trim, Task 5: every stored row is indexed under its OWNER
 * (the by_owner index the cap's fair eviction reads), and the owner totals
 * are readable with `STATS chathistory <server> <owner|me>`.
 *
 * Owner keys (plan, Global Constraints): `a:<folded account>` for an
 * authenticated sender; `i:<hex>` (IPv4 /32, IPv6 /64) for an
 * unauthenticated user with a usable IP; else `s:<folded server>`.  CH W
 * rows: the account when the forwarder gave one, else `s:<the server that
 * sent CH W>`.
 *
 *  1. A SASL account's rows land in its `a:` bucket.
 *  2. Unauthenticated clones on one IP, and a reconnect under a new nick,
 *     share ONE `i:` bucket: the bucket is the IP, never the nick or the
 *     session.  The asking oper is unauthenticated and connects from the
 *     same test host, so `me` names that same bucket.
 *  3. CH W rows from the fake P10 leaf (Connect block fuzz.fractalrealities.net
 *     in data/ircd.conf): `a:<account>` when the forward names one, else
 *     `s:fuzz.fractalrealities.net`.
 *
 * The thresholds are deliberately loose (each stored row accounts well over
 * 100 bytes: key, value, both index keys, the owner and a fixed 48).
 *
 * Isolation (Task 7): age-out, and later the cap, subtract from the totals
 * while they run, and the IP bucket and the fake server's `s:` bucket are
 * shared with every other test's rows (the stall test's 10000 `s:` rows
 * age out on the bed hours later).  So each growth is measured in a window
 * no counted delete fell into -- the hub's `Deleted:` counters (all but the
 * backfill's, which never touch a total) read the same before and after
 * it -- and measured again when one did.  The CH W account is unique per
 * run, a bucket with no rows but this test's.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick,
  getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import { createSaslBouncerClient } from '../helpers/bouncer.js';
import { connectClient, createIrcOper } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import {
  ownerBytes, ownerLine, waitTrim, trimStats, countedDeletes, chW, setFeature,
} from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

describe('chathistory trim: rows land in their owner bucket', () => {
  let op: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  let fake: FakeServer | null = null;

  beforeAll(async () => {
    op = await createIrcOper(PRIMARY_SERVER);
    /* After a redeploy both a still-running backfill and the boot
     * accounting scan re-read at the slice budget's rate: minutes to
     * tens of minutes under valgrind at the default 15 ms.  Raise the
     * budget for this wait only, as the stall/fairness/coverage files do
     * (bed-only speedup); restore it before any test runs, and again in
     * afterAll in case the wait itself throws. */
    await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 200);
    try {
      await waitTrim(op, s => s.acctLoaded && s.backfillDone, 1_800_000,
        'backfill done, accounting loaded');
    } finally {
      await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15);
    }
  }, 1_900_000);

  afterEach(async () => {
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* */ }
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    if (fake) {
      try { await fake.squit(); } catch { /* */ }
      fake = null;
    }
  });

  afterAll(async () => {
    try { await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15); } catch { /* */ }
    try { op?.send('QUIT'); op?.close(); } catch { /* */ }
  });

  /** How much `owner` grew over `write(attempt)`, in a window no counted
   * trim delete fell into (see the file comment); up to 3 attempts. */
  async function growthOver(owner: string, write: (attempt: number) => Promise<void>): Promise<number> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const d0 = countedDeletes(await trimStats(op));
      const b0 = await ownerBytes(op, owner);
      await write(attempt);
      const b1 = await ownerBytes(op, owner);
      const d1 = countedDeletes(await trimStats(op));
      if (d0 === undefined || d1 === undefined)
        throw new Error('STATS chathistory has no Deleted: line');
      if (d1 === d0)
        return b1 - b0;
      console.log(`${owner}: ${d1 - d0} counted trim deletes during attempt ${attempt + 1}; measuring again`);
    }
    throw new Error(`${owner}: no window without counted trim deletes in 3 attempts`);
  }

  /** PRIVMSG `text` to `chan` and wait for its echo-message copy. */
  async function say(c: RawSocketClient, chan: string, text: string): Promise<void> {
    c.send(`PRIVMSG ${chan} :${text}`);
    await c.waitForParsedLine(
      m => m.command === 'PRIVMSG' && m.params[0] === chan && m.params[1] === text, 20_000);
  }

  it('rows of a SASL account land in its a: bucket', async () => {
    /* A pool account: getTestAccount({ requireFresh: true }) only mints a
     * name (SASL then fails "bad credentials"), and a fresh registration
     * scrapes its activation cookie within 5 s, which a busy valgrind hub
     * misses ("Could not find activation cookie").  growthOver's window
     * keeps the pool account's older rows out of the delta: they can only
     * leave the bucket through a counted delete. */
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const owner = `a:${acc.account.toLowerCase()}`;
    const { client } = await createSaslBouncerClient(acc.account, acc.password, {
      nick: uniqueNick('trown'), extraCaps: ['echo-message', 'message-tags'],
    });
    clients.push(client);

    const chan = `#trimown-${uniqueId()}`;
    client.send(`JOIN ${chan}`);
    await client.waitForJoin(chan, undefined, 20_000);
    const grew = await growthOver(owner, async () => {
      for (let i = 0; i < 3; i++)
        await say(client, chan, `owner row ${i} ${uniqueId()}`);
      await sleep(500);
    });
    expect(grew, `${owner} grew ${grew}`).toBeGreaterThanOrEqual(300);
  }, 300_000);

  it('unauthenticated clones and a reconnect share one IP bucket', async () => {
    /* `me` is the asking oper's own bucket: unauthenticated, on the test
     * host's address. */
    const me = await ownerLine(op, 'me');
    expect(me.key, 'the asker\'s bucket is an IP bucket').toMatch(/^i:([0-9a-f]{8}|[0-9a-f]{16})$/);

    const grew = await growthOver('me', async (attempt) => {
      const chan = `#trimip-${uniqueId()}`;
      const c1 = await connectClient(PRIMARY_SERVER, 'trip1', ['echo-message', 'message-tags']);
      clients.push(c1);
      const c2 = await connectClient(PRIMARY_SERVER, 'trip2', ['echo-message', 'message-tags']);
      clients.push(c2);
      for (const c of [c1, c2]) {
        c.send(`JOIN ${chan}`);
        await c.waitForJoin(chan, undefined, 20_000);
      }
      for (let i = 0; i < 5; i++) {
        await say(c1, chan, `clone one ${i} ${attempt} ${uniqueId()}`);
        await say(c2, chan, `clone two ${i} ${attempt} ${uniqueId()}`);
        await sleep(600);
      }

      c1.send('QUIT :reconnecting');
      await sleep(500);
      const c3 = await connectClient(PRIMARY_SERVER, 'trip3', ['echo-message', 'message-tags']);
      clients.push(c3);
      c3.send(`JOIN ${chan}`);
      await c3.waitForJoin(chan, undefined, 20_000);
      for (let i = 0; i < 5; i++) {
        await say(c3, chan, `reconnected ${i} ${attempt} ${uniqueId()}`);
        await sleep(600);
      }
      await sleep(500);
    });
    expect(grew, `the test host's IP bucket ${me.key} grew ${grew}`).toBeGreaterThanOrEqual(1500);
  }, 600_000);

  it('CH W rows: the account when one is given, else the forwarding server', async () => {
    const id = uniqueId();
    const acctOwner = `a:cw${id}`;
    const srvOwner = 's:fuzz.fractalrealities.net';
    fake = await linkFakeServer();
    const f = fake;
    const chan = `#trimcw-${id}`;

    const grewAcct = await growthOver(acctOwner, async (attempt) => {
      for (let i = 0; i < 3; i++)
        chW(f, chan, f.msgid(attempt * 16 + i), Date.now(), `cw${id}`, 'hello');
      await f.roundTrip(30_000);
    });
    const grewSrv = await growthOver(srvOwner, async (attempt) => {
      for (let i = 3; i < 6; i++)
        chW(f, chan, f.msgid(attempt * 16 + i), Date.now(), '*', 'hello');
      await f.roundTrip(30_000);
    });
    expect(grewAcct, `${acctOwner} grew ${grewAcct}`).toBeGreaterThanOrEqual(300);
    expect(grewSrv, `${srvOwner} grew ${grewSrv}`).toBeGreaterThanOrEqual(300);
  }, 300_000);

  /* Task 11: the format check.  The regexes below match what
   * history_report_stats ACTUALLY prints as of this task (verified
   * against ircd/history.c and the parser in trim-stats.ts), not the
   * Task 5-era format: `Last slice:` carries a breakdown (`Max slice:`
   * is its own line), the phases now include cleanup/incarnation/tsweep/
   * emergency, and `Logical size:`/`Top owners:`/`Coverage:`/`Trim:`
   * replace the retired `State:`/`Watermarks:`/`Last eviction` lines. */
  it('STATS chathistory reports the trim state', async () => {
    const lines = (await trimStats(op)).raw.join('\n');
    for (const re of [
      /Trim: backfill (done|running \(\d+ rows\)), accounting (loaded|scanning)/,
      /Logical size: \d+ bytes of cap \d+ bytes \(\d+%\), high=\d+% low=\d+%, eviction (idle|draining)/,
      /Backlog: age-out (yes|no), oldest indexed row (\d+|unknown)s old/,
      /Last slice: \d+ ms \(\w+\), max \d+ ms/,
      /Deleted: ageout=\d+ owner=\d+ oldest=\d+ emergency=\d+ backfill=\d+ incarnation=\d+/,
      /Coverage: \d+ days advertised \(configured \d+, floor (\d+s old|none)\)/,
      /Top owners:/,
      /Trim index: by_time ~\d+ keys, by_owner ~\d+ keys/,
    ])
      expect(lines).toMatch(re);
    expect(lines).not.toMatch(/utilization|Watermarks:|Last eviction/);
  });
});
