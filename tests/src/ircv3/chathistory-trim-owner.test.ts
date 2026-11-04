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
 * 100 bytes: key, value, both index keys, the owner and a fixed 48), and
 * only ever grow under concurrent bed traffic: nothing subtracts from the
 * totals until the trimmer deletes (Tasks 7-8).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick,
  getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import { createSaslBouncerClient } from '../helpers/bouncer.js';
import { connectClient, createIrcOper } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import { ownerBytes, waitTrim, chW } from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

describe('chathistory trim: rows land in their owner bucket', () => {
  let op: RawSocketClient;
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  let fake: FakeServer | null = null;

  beforeAll(async () => {
    op = await createIrcOper(PRIMARY_SERVER);
    await waitTrim(op, s => s.acctLoaded, 60_000, 'accounting loaded');
  }, 120_000);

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

  afterAll(() => {
    try { op?.send('QUIT'); op?.close(); } catch { /* */ }
  });

  /** PRIVMSG `text` to `chan` and wait for its echo-message copy. */
  async function say(c: RawSocketClient, chan: string, text: string): Promise<void> {
    c.send(`PRIVMSG ${chan} :${text}`);
    await c.waitForParsedLine(
      m => m.command === 'PRIVMSG' && m.params[0] === chan && m.params[1] === text, 20_000);
  }

  it('rows of a SASL account land in its a: bucket', async () => {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const owner = `a:${acc.account.toLowerCase()}`;
    const { client } = await createSaslBouncerClient(acc.account, acc.password, {
      nick: uniqueNick('trown'), extraCaps: ['echo-message', 'message-tags'],
    });
    clients.push(client);

    const b0 = await ownerBytes(op, owner);
    const chan = `#trimown-${uniqueId()}`;
    client.send(`JOIN ${chan}`);
    await client.waitForJoin(chan, undefined, 20_000);
    for (let i = 0; i < 3; i++)
      await say(client, chan, `owner row ${i} ${uniqueId()}`);
    await sleep(500);

    const b1 = await ownerBytes(op, owner);
    expect(b1 - b0, `${owner} grew ${b0} -> ${b1}`).toBeGreaterThanOrEqual(300);
  }, 120_000);

  it('unauthenticated clones and a reconnect share one IP bucket', async () => {
    const b0 = await ownerBytes(op, 'me');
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
      await say(c1, chan, `clone one ${i} ${uniqueId()}`);
      await say(c2, chan, `clone two ${i} ${uniqueId()}`);
      await sleep(600);
    }

    c1.send('QUIT :reconnecting');
    await sleep(500);
    const c3 = await connectClient(PRIMARY_SERVER, 'trip3', ['echo-message', 'message-tags']);
    clients.push(c3);
    c3.send(`JOIN ${chan}`);
    await c3.waitForJoin(chan, undefined, 20_000);
    for (let i = 0; i < 5; i++) {
      await say(c3, chan, `reconnected ${i} ${uniqueId()}`);
      await sleep(600);
    }
    await sleep(500);

    const b1 = await ownerBytes(op, 'me');
    expect(b1 - b0, `the test host's IP bucket grew ${b0} -> ${b1}`).toBeGreaterThanOrEqual(1500);
  }, 180_000);

  it('CH W rows: the account when one is given, else the forwarding server', async () => {
    const id = uniqueId();
    const acctOwner = `a:cw${id}`;
    const srvOwner = 's:fuzz.fractalrealities.net';
    fake = await linkFakeServer();

    const a0 = await ownerBytes(op, acctOwner);
    const s0 = await ownerBytes(op, srvOwner);
    const chan = `#trimcw-${id}`;
    for (let i = 0; i < 3; i++)
      chW(fake, chan, fake.msgid(i), Date.now(), `cw${id}`, 'hello');
    for (let i = 3; i < 6; i++)
      chW(fake, chan, fake.msgid(i), Date.now(), '*', 'hello');
    await fake.roundTrip(30_000);

    const a1 = await ownerBytes(op, acctOwner);
    const s1 = await ownerBytes(op, srvOwner);
    expect(a1 - a0, `${acctOwner} grew ${a0} -> ${a1}`).toBeGreaterThanOrEqual(300);
    expect(s1 - s0, `${srvOwner} grew ${s0} -> ${s1}`).toBeGreaterThanOrEqual(300);
  }, 120_000);
});
