import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  LEAF_NAME,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  linkPresent,
  recountDrift,
  NO_DRIFT,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A device attached in steady state to a primary in many channels (W3 Task
 * 12c-3 fix round 1, item 6).
 *
 * The device's server announces it by one BX C whose channel list
 * (`<chan>@<join msgid>` per channel) is cut at the line's length, about
 * 20-25 channels. The other fork server files the device's alias
 * memberships from that list. Channel traffic is routed between servers by
 * membership, alias memberships included, so a channel the list left out
 * would carry nothing toward the device's server while the primary's own
 * server holds the only members there.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot) hangs off the hub. P on the hub joins 25 channels, a hub user O
 * joins them too, then the account logs in on the leaf (a device of P). O
 * speaks in each channel.
 *
 * Found on the bed (W3 12c-3 fix round 1; NEEDS_CONTEXT, register row "The
 * BX C channel-list cut also limits the receiver's ADD side"): the hub
 * files the device only in the channels the BX C listed (the last 11 of 25
 * joined), and the device misses every other channel's line. Today's state
 * is pinned by an INTERIM TRIPWIRE: flip it with the fix (the hub files the
 * device in all 25, and it hears all 25). The bed's multi profile also
 * links hub2 to the hub; it is stopped while this file runs.
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const LEAF = leafAddress();
const COUNT = 25;

describe('bouncer: a device of a primary in many channels', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;

  beforeAll(() => {
    try {
      const running = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', HUB2_CONTAINER],
        { encoding: 'utf8' }).trim();
      if (running === 'true') {
        execFileSync('docker', ['stop', HUB2_CONTAINER], { encoding: 'utf8' });
        hub2Stopped = true;
      }
    } catch (err) {
      console.warn(`could not stop hub2 (${HUB2_CONTAINER}): ${(err as Error).message}`);
    }
  }, 60_000);

  afterAll(() => {
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
  }, 60_000);

  afterEach(async () => {
    for (const c of clients) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    clients.length = 0;
    await sleep(1000);
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, LEAF]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('amc') });
          await bouncerDisableHold(r.client);
          const left = (await bouncerInfo(r.client))?.sessionId;
          if (left) {
            r.client.send(`BOUNCER RESET ${left}`);
            await sleep(1000);
          }
          try { r.client.send('QUIT'); } catch { /* reset closed it */ }
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }, 180_000);

  /** The channels among `chans` whose CHECK on `op`'s server lists an alias row of `nick` ("~nick"). */
  async function aliasRows(op: RawSocketClient, chans: string[], nick: string): Promise<string[]> {
    const have: string[] = [];
    const row = new RegExp(` 287 \\S+ :.*~${reEscape(nick)} `, 'i');
    for (const ch of chans) {
      op.clearRawBuffer();
      const m0 = op.allLines.length;
      op.send(`CHECK ${ch}`);
      await op.waitForLine(/Total users::/, 8000).catch(() => '');
      if (op.allLines.slice(m0).some(l => row.test(l))) have.push(ch);
    }
    op.clearRawBuffer();
    return have;
  }

  /** JOIN `chans` from `c` in batches; wait for every echo. */
  async function joinAll(c: RawSocketClient, nick: string, chans: string[]): Promise<void> {
    const mark = c.allParsedLines.length;
    for (let i = 0; i < chans.length; i += 5) {
      c.send(`JOIN ${chans.slice(i, i + 5).join(',')}`);
      await sleep(1200);
    }
    const deadline = Date.now() + 30_000;
    const joined = (): Set<string> => new Set(c.allParsedLines.slice(mark)
      .filter(m => m.command === 'JOIN' && m.source?.nick?.toLowerCase() === nick.toLowerCase())
      .map(m => (m.params[0] ?? '').toLowerCase()));
    while (joined().size < chans.length && Date.now() < deadline) await sleep(300);
    expect(joined().size, `${nick} joined every channel`).toBe(chans.length);
  }

  it('a device on the leaf of a primary in 25 channels: the hub files it only in the channels its BX C listed (INTERIM tripwire)', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const leafOp = (await createLeafOperClient(LEAF.host, LEAF.port)) as unknown as RawSocketClient;
    clients.push(leafOp);

    const tag = uniqueNick('c').slice(-6);
    const chans = Array.from({ length: COUNT }, (_, i) => `#w3cut-${tag}-${String(i + 1).padStart(2, '0')}`);
    const X = uniqueNick('amp');
    const r = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    const p = r.client;
    clients.push(p);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    await joinAll(p, X, chans);

    // O, the hub user who speaks (an oper).
    const o = await ircOper();
    clients.push(o);
    const O = ((): string => {
      const w = o.allLines.map(l => / 001 (\S+) /.exec(l)).find(m => m);
      return w ? w[1] : '';
    })();
    expect(O, "O's nick").not.toBe('');
    await joinAll(o, O, chans);

    // The device on the leaf, attached in steady state.
    const ra = await createSaslBouncerClient(acc.account, acc.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('ama') });
    const a = ra.client;
    clients.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live !== 2; i++) {
      live = (await bouncerInfo(p))?.live ?? 0;
      if (live !== 2) await sleep(500);
    }
    expect(live, 'the device attached on the leaf (live=2)').toBe(2);
    await sleep(2000);

    // Where each server files the device: CHECK of each channel, its
    // alias row ("~<nick>").
    const hubHas = await aliasRows(hubOp, chans, X);
    const leafHas = await aliasRows(leafOp, chans, X);
    expect(leafHas, "the leaf, the device's server, files it in every channel").toEqual(chans);

    // The hub user speaks in each channel, one target per line (the bed
    // sets NOMULTITARGETS). An oper is fake-lagged: wait until P, in every
    // channel on the hub, has heard the last line.
    const mA = a.allParsedLines.length;
    const mP = p.allParsedLines.length;
    for (const ch of chans) {
      o.send(`PRIVMSG ${ch} :w3cut hello`);
      await sleep(300);
    }
    const last = chans[chans.length - 1].toLowerCase();
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !p.allParsedLines.slice(mP).some(m => m.command === 'PRIVMSG'
      && (m.params[0] ?? '').toLowerCase() === last)) await sleep(500);
    await sleep(2000);
    const heard = new Set(a.allParsedLines.slice(mA)
      .filter(m => m.command === 'PRIVMSG' && m.source?.nick?.toLowerCase() === O.toLowerCase())
      .map(m => (m.params[0] ?? '').toLowerCase()));
    const missed = chans.filter(c => !heard.has(c.toLowerCase()));
    console.log(`W3CUT hub files the device in ${hubHas.length}/${chans.length}; the device missed ${missed.length}: ${missed.join(' ')}`);

    // Every channel where the hub files the device carries the line to it.
    expect(missed.filter(c => hubHas.includes(c)), 'a channel the hub files the device in, whose line it missed').toEqual([]);
    // INTERIM TRIPWIRE (W3 12c-3 fix round 1, item 6; NEEDS_CONTEXT): the
    // device's BX C channel list is cut at the line's length, and the hub
    // files the device only in the listed channels (the most recently
    // joined, here 11-13 of 25): the hub routes the others nowhere toward
    // the leaf, and the device misses their lines until the next link
    // burst. Pinned as it is today; with the fix, flip both to `chans` and
    // `[]`.
    expect(hubHas.length, 'INTERIM: the hub files the device in fewer channels than its primary is in').toBeLessThan(chans.length);
    expect(missed, 'INTERIM: the device misses exactly the channels the hub does not file it in')
      .toEqual(chans.filter(c => !hubHas.includes(c)));
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);
});
