/**
 * evilnet.github.io/chathistory-partial and its companions (2026-09-08).
 * Contract: docs/features/chathistory.md, "Completeness".
 *
 *  1. While a storage server the origin has seen is SPLIT, an answer whose
 *     span overlaps the absence carries the partial tag and no end tag.
 *  2. After the heal, a query over the split window is complete, and it
 *     fans out even though the local page is full, so the other side's
 *     rows appear (same channel incarnation on both sides).
 *  3. A channel RECREATED on the split side (new creation timestamp; the
 *     burst wipes it on relink) is a different incarnation: its rows never
 *     reach a main-side member's page.
 *  4. Storage follows the retrieval policy: with CHATHISTORY_REQUIRE_AUTH on
 *     and no authenticated member present, the row is not stored.
 *  5. (W5 Push F, I-1; RUN_RESTART_TESTS=1) A span this server never
 *     received, read while the storage peer that may hold it cannot be
 *     asked -- split away, or not linked yet after this server restarted --
 *     is partial; once the peer is back the page fans out and is complete.
 *
 * Linked bed, SQUIT/CONNECT of the leaf as in channel-redirect-reset.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createRawSocketClient, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER, IRC_OPER,
  uniqueChannel, uniqueNick, getTestAccount, releaseTestAccount, authenticateSaslPlain,
} from '../helpers/index.js';
import { execFileSync } from 'node:child_process';
import * as bed from '../helpers/chathistory-bed.js';
import { uniqueId, bouncerDisableHold } from '../helpers/index.js';
import { restoreLinks, SLOT_NAME } from '../helpers/topology.js';

const CH = ['draft/chathistory', 'batch', 'server-time', 'message-tags', 'echo-message', 'sasl'];
const PARTIAL = 'evilnet.github.io/chathistory-partial';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface Reply { opener: string; rows: string[]; partial: boolean; end: boolean }
async function query(c: RawSocketClient, cmd: string): Promise<Reply> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY ${cmd}`);
  await c.waitForLine(/:\S+ BATCH -hist\d+\s*$|FAIL CHATHISTORY/, 12000);
  const lines = c.allLines.slice(start);
  const opener = lines.find(l => /BATCH \+hist\d+ chathistory/.test(l)) ?? '';
  const rows = lines.filter(l => /^@[^ ]*batch=hist/.test(l) && / PRIVMSG /.test(l)).map(l => l.replace(/^.* PRIVMSG \S+ :/, ''));
  const tags = opener.startsWith('@') ? opener.slice(1).split(' ')[0] : '';
  return { opener, rows, partial: tags.split(';').includes(PARTIAL), end: tags.split(';').includes('draft/chathistory-end') };
}

async function authed(server: typeof PRIMARY_SERVER, prefix: string, pool: string[]) {
  const acc = await getTestAccount(); if (acc.fromPool) pool.push(acc.account);
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs(); await c.capReq(CH);
  const r = await authenticateSaslPlain(c, acc.account, acc.password);
  if (!r.success) throw new Error(`SASL failed: ${r.error}`);
  c.capEnd(); c.register(uniqueNick(prefix));
  await c.waitForNumeric('001'); await sleep(300);
  return c;
}
async function plain(server: typeof PRIMARY_SERVER, prefix: string) {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs(); await c.capReq(CH.filter(x => x !== 'sasl')); c.capEnd();
  c.register(uniqueNick(prefix));
  await c.waitForNumeric('001'); await sleep(300);
  return c;
}
async function operOn(server: typeof PRIMARY_SERVER) {
  const c = await plain(server, 'pop');
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 8000);
  return c;
}
async function splitLeaf(operP: RawSocketClient, operS: RawSocketClient) {
  operP.send('SQUIT leaf.fractalrealities.net :partial test');
  let seen = false;
  for (let i = 0; i < 20; i++) {
    await sleep(1000); operS.clearRawBuffer(); operS.send('LINKS');
    try { await operS.waitForLine(/testnet\.fractalrealities\.net/i, 1500); } catch { seen = true; break; }
  }
  expect(seen, 'leaf never saw the split').toBe(true);
}
async function healLeaf(operP: RawSocketClient) {
  operP.send('CONNECT leaf.fractalrealities.net');
  let healed = false;
  for (let i = 0; i < 20; i++) {
    await sleep(1000); operP.clearRawBuffer(); operP.send('LINKS');
    try { await operP.waitForLine(/leaf\.fractalrealities\.net/i, 1500); healed = true; break; } catch { /* */ }
  }
  expect(healed, 'link did not heal').toBe(true);
  await sleep(3000);   // burst + ad re-flood
}

describe('chathistory-partial: split windows', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  afterEach(async () => {
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } } clients.length = 0;
    for (const a of pool) releaseTestAccount(a); pool.length = 0;
  });

  it('partial while a known store is split; complete and fanned out after the heal (same incarnation)', async () => {
    const chan = uniqueChannel('part');
    const operP = await operOn(PRIMARY_SERVER); const operS = await operOn(SECONDARY_SERVER);
    clients.push(operP, operS);
    const p = await authed(PRIMARY_SERVER, 'pa', pool); const s = await authed(SECONDARY_SERVER, 'sb', pool);
    clients.push(p, s);
    p.send(`JOIN ${chan}`); await p.waitForJoin(chan);
    s.send(`JOIN ${chan}`); await s.waitForJoin(chan);
    await sleep(500);
    for (let i = 0; i < 3; i++) { p.send(`PRIVMSG ${chan} :pre${i}`); await sleep(60); }
    await sleep(800);

    await splitLeaf(operP, operS);
    let healed = false;
    try {
      // Both sides keep the channel (a member on each): same incarnation.
      s.send(`PRIVMSG ${chan} :leaf-only-1`); await sleep(60);
      s.send(`PRIVMSG ${chan} :leaf-only-2`); await sleep(60);
      p.send(`PRIVMSG ${chan} :hub-during`); await sleep(1000);

      // 1. During the split: the leaf is a known storage server, absent.
      const during = await query(p, `LATEST ${chan} * 3`);
      expect(during.partial, 'partial while the leaf is split').toBe(true);
      expect(during.end, 'no end tag on a partial page').toBe(false);
      expect(during.rows).toEqual(['pre1', 'pre2', 'hub-during']);

      await healLeaf(operP); healed = true;
    } finally {
      if (!healed) await healLeaf(operP);
    }

    // 2. After the heal: the local page is full (3 local rows newer than the
    //    window start), yet the answer fans out because the span overlaps
    //    the leaf's absence, and the leaf-only rows are merged in.  The
    //    absence closes when the leaf's storage ad arrives at END_OF_BURST,
    //    which lags the link under valgrind: poll until the page is not
    //    partial (that window is partial by contract).
    let after = await query(p, `LATEST ${chan} * 3`);
    for (let i = 0; i < 20 && after.partial; i++) { await sleep(1000); after = await query(p, `LATEST ${chan} * 3`); }
    expect(after.partial, 'complete once the leaf advertises again').toBe(false);
    expect(after.rows, 'leaf rows merged although the local page was full').toEqual(['leaf-only-1', 'leaf-only-2', 'hub-during']);
    expect(after.end, 'a full page is not the end').toBe(false);
  });

  it('a channel recreated on the split side is a different incarnation: its rows never surface', async () => {
    const chan = uniqueChannel('inc');
    const operP = await operOn(PRIMARY_SERVER); const operS = await operOn(SECONDARY_SERVER);
    clients.push(operP, operS);
    const p = await authed(PRIMARY_SERVER, 'ia', pool);
    clients.push(p);
    p.send(`JOIN ${chan}`); await p.waitForJoin(chan);   // exists on the hub only
    p.send(`PRIVMSG ${chan} :hub-before`); await sleep(800);

    await splitLeaf(operP, operS);
    let healed = false;
    try {
      // On the leaf the channel does not exist: an outsider creates it fresh.
      const bad = await authed(SECONDARY_SERVER, 'bad', pool); clients.push(bad);
      bad.send(`JOIN ${chan}`); await bad.waitForJoin(chan);
      bad.send(`PRIVMSG ${chan} :BAD-THINGS-1`); await sleep(60);
      bad.send(`PRIVMSG ${chan} :BAD-THINGS-2`); await sleep(60);
      p.send(`PRIVMSG ${chan} :hub-during`); await sleep(1000);
      await healLeaf(operP); healed = true;
    } finally {
      if (!healed) await healLeaf(operP);
    }
    // The burst wiped the leaf's incarnation.  A hub member, present the whole
    // time, pages the split window: complete, and free of the outsider's rows.
    const r = await query(p, `LATEST ${chan} * 20`);
    expect(r.partial, 'complete after the heal').toBe(false);
    expect(r.rows.some(t => t.startsWith('BAD-THINGS')), 'losing-incarnation rows excluded').toBe(false);
    expect(r.rows).toEqual(['hub-before', 'hub-during']);
    p.send(`PRIVMSG ${chan} :hub-after`); await sleep(800);
    const r2 = await query(p, `LATEST ${chan} * 20`);
    expect(r2.rows).toEqual(['hub-before', 'hub-during', 'hub-after']);

    // The leaf itself PRUNED the losing incarnation at the burst: a member on
    // the leaf, joined after the heal, pages the channel and sees only the
    // surviving history (including the hub's split-window row via fan-out).
    const l = await authed(SECONDARY_SERVER, 'lf', pool); clients.push(l);
    l.send(`JOIN ${chan}`); await l.waitForJoin(chan);
    l.send(`PRIVMSG ${chan} :leaf-after`); await sleep(800);
    const rl = await query(l, `LATEST ${chan} * 20`);
    expect(rl.rows.some(t => t.startsWith('BAD-THINGS')), 'pruned on the losing side').toBe(false);
    expect(rl.rows, 'leaf sees its own post-heal row').toContain('leaf-after');
  });
});

describe('chathistory-partial: storage follows the retrieval policy', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  afterEach(async () => {
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } } clients.length = 0;
    for (const a of pool) releaseTestAccount(a); pool.length = 0;
  });

  it('with CHATHISTORY_REQUIRE_AUTH on, a row with no authenticated member present is not stored', async () => {
    const chan = uniqueChannel('gate');
    const oper = await operOn(PRIMARY_SERVER); clients.push(oper);
    // Restore the bed's own values afterwards: leaving STRICT_PRESENCE
    // flipped broke later suites (2026-09-08).
    const prior = async (name: string) => {
      oper.send(`GET ${name}`);
      const r = await oper.waitForNumeric('284', 5000);
      return /: TRUE/.test(r.raw) ? 'TRUE' : 'FALSE';
    };
    const priorAuth = await prior('CHATHISTORY_REQUIRE_AUTH');
    const priorPresence = await prior('CHATHISTORY_STRICT_PRESENCE');
    oper.send('SET CHATHISTORY_REQUIRE_AUTH TRUE');
    oper.send('SET CHATHISTORY_STRICT_PRESENCE FALSE');
    await sleep(400);
    try {
      const u1 = await plain(PRIMARY_SERVER, 'un1'); const u2 = await plain(PRIMARY_SERVER, 'un2');
      clients.push(u1, u2);
      u1.send(`JOIN ${chan}`); await u1.waitForJoin(chan);
      u2.send(`JOIN ${chan}`); await u2.waitForJoin(chan);
      u1.send(`PRIVMSG ${chan} :nobody-can-fetch-this`); await sleep(500);
      // An authenticated member arrives; from now on rows have an audience.
      const a = await authed(PRIMARY_SERVER, 'au', pool); clients.push(a);
      a.send(`JOIN ${chan}`); await a.waitForJoin(chan);
      u1.send(`PRIVMSG ${chan} :fetchable`); await sleep(1000);
      const r = await query(a, `LATEST ${chan} * 20`);
      expect(r.rows, 'the unretrievable row was never stored').toEqual(['fetchable']);
    } finally {
      oper.send(`SET CHATHISTORY_REQUIRE_AUTH ${priorAuth}`);
      oper.send(`SET CHATHISTORY_STRICT_PRESENCE ${priorPresence}`);
      await sleep(300);
    }
  });
});

/*
 * W5 Push F, I-1: a page over a span this server never received, when the
 * storage peer that could hold it cannot be asked, is not complete.
 *
 * Before Push F such a page fanned out (W5 Task 9: the receive windows did
 * not cover its span), found no storage peer to ask, and was answered from
 * the local rows alone -- with draft/chathistory-end when it was short.
 * TARGETS said partial in the same state (Task 11, I6), so pages and TARGETS
 * disagreed.  Now:
 *   (a) a span only the leaf had members for, read on the hub while the
 *       leaf is split away (an open absence that does not overlap the
 *       page's own span), is partial with no end tag; after the heal the
 *       same page fans out and is complete;
 *   (b) after a hub restart, before the leaf links (the absence table is
 *       memory-only and the receive windows have not opened), a page is
 *       partial with no end tag: the hub remembers, on disk, that it has had
 *       a storage peer.  Once the leaf links, the same page fans out and is
 *       complete.
 * Both run alone under RUN_RESTART_TESTS=1: (a) splits the leaf, (b) pauses
 * the leaf and restarts the hub.
 */

const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

/** Run a program with an argument array (no shell). */
function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The hub's container is healthy and a client can register on it. */
async function waitHubReady(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (docker('inspect', '-f', '{{.State.Health.Status}}', 'nefarious').trim() === 'healthy') return;
    } catch { /* mid-restart */ }
    await sleep(1000);
  }
  throw new Error(`the hub was not healthy within ${timeoutMs} ms`);
}

/** A plain client on the hub, retried: right after a restart the hub can
 * drop a new connection just after 001 (its restore window). */
async function hubClient(prefix: string, tries = 12): Promise<RawSocketClient> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const c = await bed.plain(bed.HUB, prefix, bed.CH_MSG_CAPS);
      await sleep(2000);
      c.send('PING :alive');
      await c.waitForLine(/ PONG .*alive/, 5000);
      return c;
    } catch (e) {
      last = e;
      await sleep(5000);
    }
  }
  throw new Error(`no hub client after ${tries} tries: ${String(last)}`);
}

describe('chathistory-partial: a span never received here, with no peer to ask (W5 Push F, I-1)', () => {
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };
  afterEach(async () => {
    for (const c of holds) { try { await bouncerDisableHold(c); } catch { /* */ } }
    holds.length = 0;
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  (RUN_RESTART ? it : it.skip)('(a) a leaf-only span read on the hub while the leaf is split is partial; after the heal it fans out and is complete', async () => {
    const chan = uniqueChannel('pnr');
    const id = uniqueId();
    const opHub = track(await bed.operOn(bed.HUB));
    // Only the leaf has a member while lo1/lo2 are said: the hub never receives them.
    const l = track(await bed.authed(bed.LEAF, 'pnl', pool, undefined, bed.CH_MSG_CAPS));
    holds.push(l);
    l.send(`JOIN ${chan}`); await l.waitForJoin(chan);
    await sleep(500);
    await bed.say(l, chan, `lo1-${id}`);
    await bed.say(l, chan, `lo2-${id}`);
    await sleep(1100);
    const tEnd = new Date().toISOString();
    await sleep(1100);
    const p = track(await bed.plain(bed.HUB, 'pnp', bed.CH_MSG_CAPS));
    p.send(`JOIN ${chan}`); await p.waitForJoin(chan);
    await sleep(500);

    // The leaf leaves after tEnd: its absence does not overlap [creation, tEnd].
    await bed.splitLeaf(opHub);
    let healed = false;
    try {
      const during = await bed.history(p, `BEFORE ${chan} timestamp=${tEnd} 10`);
      expect(during.partial, 'partial: the span was never received here and the leaf, which may hold it, is away').toBe(true);
      expect(during.end, 'no end tag on a partial page').toBe(false);
      await bed.healLeaf(opHub);
      healed = true;
    } finally {
      if (!healed) await bed.healLeaf(opHub);
    }

    // After the heal the page fans out to the leaf: its rows, complete.
    let after = await bed.history(p, `BEFORE ${chan} timestamp=${tEnd} 10`);
    for (let i = 0; i < 30 && (after.partial || after.rows.length < 2); i++) {
      await sleep(1000);
      after = await bed.history(p, `BEFORE ${chan} timestamp=${tEnd} 10`);
    }
    expect(after.partial, 'complete once the leaf is back').toBe(false);
    expect(after.rows.map(r => r.text)).toEqual([`lo1-${id}`, `lo2-${id}`]);
    expect(after.end, 'a short page from both stores is the end').toBe(true);
  }, 180_000);

  (RUN_RESTART ? it : it.skip)('(b) a hub restart paged before the leaf links is partial; once the leaf links the same page fans out and is complete', async () => {
    const chan = uniqueChannel('prs');
    const id = uniqueId();
    // The channel lives on the leaf (an authenticated member there), with one row.
    const l = track(await bed.authed(bed.LEAF, 'prl', pool, undefined, bed.CH_MSG_CAPS));
    holds.push(l);
    l.send(`JOIN ${chan}`); await l.waitForJoin(chan);
    await sleep(500);
    await bed.say(l, chan, `rs1-${id}`);
    await sleep(1000);

    let paused = false;
    try {
      // The leaf cannot link while it is paused; the hub restarts meanwhile.
      docker('pause', 'nefarious2');
      paused = true;
      docker('restart', 'nefarious');
      await waitHubReady(240_000);
      await sleep(30_000);   // the hub's restore window under valgrind
      const p = track(await hubClient('prp'));
      p.send(`JOIN ${chan}`); await p.waitForJoin(chan, undefined, 15000);
      await sleep(500);

      const before = await bed.history(p, `LATEST ${chan} * 10`);
      expect(before.partial, 'partial: nothing since the restart was received, and the hub has had a storage peer that is not back yet').toBe(true);
      expect(before.end, 'no end tag on a partial page').toBe(false);

      docker('unpause', 'nefarious2');
      paused = false;
      const op = track(await bed.operOn(bed.HUB));
      op.send(`CONNECT ${bed.LEAF_NAME}`);
      expect(await bed.waitLink(op, bed.LEAF_NAME, true, 120_000), 'the leaf linked').toBe(true);

      let after = await bed.history(p, `LATEST ${chan} * 10`);
      for (let i = 0; i < 40 && (after.partial || !after.rows.some(r => r.text === `rs1-${id}`)); i++) {
        await sleep(1500);
        after = await bed.history(p, `LATEST ${chan} * 10`);
      }
      expect(after.partial, 'complete once the leaf is back').toBe(false);
      expect(after.rows.map(r => r.text), 'the leaf\'s row, by fan-out').toContain(`rs1-${id}`);
      expect(after.end, 'a short page from both stores is the end').toBe(true);
    } finally {
      if (paused) {
        try { docker('unpause', 'nefarious2'); } catch { /* */ }
      }
      await restoreLinks([bed.LEAF_NAME, SLOT_NAME]);
    }
  }, 600_000);
});
