import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import tls from 'node:tls';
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
  acrossASplit,
  runCheck,
  disconnectAbruptly,
  recountDrift,
  NO_DRIFT,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A device's channel memberships on the other fork server (W3 Task 12c-3
 * fix round 1, item 6; ruling W3-T12c-3-e).
 *
 * The device's server announces it by one BX C whose channel list
 * (`<chan>@<join msgid>` per channel, the most recent joins first) is cut
 * at the line's length, about 11-25 channels. Channel traffic is routed
 * between servers by membership, alias memberships included, so before
 * the ruling a channel the list left out carried nothing toward the
 * device's server and the device missed its lines (found on the bed: the
 * hub filed the device in 11 of 25 channels).
 *
 * The rule now (W3-T12c-3-e): a remote alias replica's memberships mirror
 * its primary's memberships on THIS server, minus a +Z channel for a
 * plaintext device (FLAG_SSL is a global umode, carried in the BX C's
 * modes) -- at BX C create, at a re-file, at the burst's BX C, and for
 * later JOINs of the primary (bounce_sync_alias_join()).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot) hangs off the hub. P on the hub joins 25 channels, a hub user O
 * joins them too, and the account logs in on the leaf (a device of P). The
 * bed's multi profile also links hub2 to the hub; it is stopped while this
 * file runs.
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const LEAF = leafAddress();
const COUNT = 25;

/** A TLS connection that logs in with SASL PLAIN and registers as `nick`
 * (the shared clients speak plain TCP only). */
interface TlsIrc {
  send: (l: string) => void;
  lines: () => string[];
  waitFor: (re: RegExp, from?: number, ms?: number) => Promise<string>;
  close: () => void;
}

async function tlsSasl(host: string, port: number, account: string, password: string,
  nick: string): Promise<TlsIrc> {
  const lines: string[] = [];
  let buf = '';
  const sock = tls.connect({ host, port, rejectUnauthorized: false });
  const send = (l: string): void => { if (!sock.destroyed) sock.write(l + '\r\n'); };
  sock.on('data', d => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (line.startsWith('PING')) { send('PONG' + line.slice(4)); continue; }
      lines.push(line);
    }
  });
  sock.on('error', () => { /* closed under us */ });
  await new Promise<void>((res, rej) => { sock.once('secureConnect', () => res()); sock.once('error', rej); });
  const waitFor = async (re: RegExp, from = 0, ms = 15_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = lines.slice(from).find(l => re.test(l));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; last: ${JSON.stringify(lines.slice(-6))}`);
  };
  send('CAP REQ :sasl');
  send(`NICK ${nick}`);
  send(`USER ${nick} 0 * :w3cut tls`);
  await waitFor(/ CAP .* ACK /);
  send('AUTHENTICATE PLAIN');
  await waitFor(/^AUTHENTICATE/);
  send('AUTHENTICATE ' + Buffer.from(`${account}\0${account}\0${password}`).toString('base64'));
  await waitFor(/ 903 /);
  send('CAP END');
  await waitFor(/ 001 /);
  await sleep(500);
  return { send, lines: () => lines, waitFor, close: () => { try { send('QUIT'); sock.end(); } catch { /* gone */ } } };
}

describe('bouncer: a device of a primary in many channels', () => {
  const tlsSocks: TlsIrc[] = [];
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

  afterAll(async () => {
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    for (const t of tlsSocks) t.close();
    tlsSocks.length = 0;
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

  /**
   * The lines of the first complete CHECK reply for channel `ch` in `lines`:
   * from its "Information for channel <ch>" (286) to the end of that check
   * (291), or null while no such reply has come in whole. A reply is told
   * by its channel, so a late reply to an earlier CHECK (another channel)
   * is never read as this one's, and a second reply to this channel (a
   * CHECK asked again) is never added to the first.
   */
  function checkReply(lines: string[], ch: string): string[] | null {
    const head = new RegExp(` 286 \\S+ :Information for channel ${reEscape(ch)}\\s*$`, 'i');
    const start = lines.findIndex(l => head.test(l));
    if (start < 0) return null;
    const end = lines.findIndex((l, i) => i > start && / 291 /.test(l));
    return end < 0 ? null : lines.slice(start, end + 1);
  }

  /**
   * How many alias rows of `nick` ("~nick") CHECK of each channel in
   * `chans` lists on `op`'s server. A CHECK the server has not answered in
   * 15 s (a main-loop stall: the chathistory retention purge stalls the hub
   * ~20 s) is asked again, up to three times; one never answered fails the
   * case with "CHECK ... unanswered" rather than reading as 0 rows, which
   * looked like a filing gap (W3 Task 12c-4 round, +Z case).
   */
  async function aliasRowCounts(op: RawSocketClient, chans: string[], nick: string): Promise<number[]> {
    const counts: number[] = [];
    const row = new RegExp(` 287 \\S+ :.*~${reEscape(nick)} `, 'i');
    const TRIES = 3;
    const WAIT = 15_000;
    for (const ch of chans) {
      op.clearRawBuffer();
      const m0 = op.allLines.length;
      let reply: string[] | null = null;
      for (let attempt = 1; attempt <= TRIES && !reply; attempt++) {
        op.send(`CHECK ${ch}`);
        const deadline = Date.now() + WAIT;
        while (!(reply = checkReply(op.allLines.slice(m0), ch)) && Date.now() < deadline) await sleep(200);
      }
      if (!reply) {
        throw new Error(`CHECK ${ch} unanswered: no complete reply in ${TRIES} tries of ${WAIT / 1000} s each `
          + `(a main-loop stall on that server?); not read as 0 rows of ~${nick}`);
      }
      counts.push(reply.filter(l => row.test(l)).length);
    }
    op.clearRawBuffer();
    return counts;
  }

  /** The channels among `chans` whose CHECK on `op`'s server lists an alias row of `nick`. */
  async function aliasRows(op: RawSocketClient, chans: string[], nick: string): Promise<string[]> {
    const counts = await aliasRowCounts(op, chans, nick);
    return chans.filter((_, i) => counts[i] > 0);
  }

  /** JOIN `chans` from `c` in batches; wait for every echo. */
  async function joinAll(c: { send: (l: string) => void }, seen: () => string[], nick: string,
    chans: string[]): Promise<void> {
    const mark = seen().length;
    for (let i = 0; i < chans.length; i += 5) {
      c.send(`JOIN ${chans.slice(i, i + 5).join(',')}`);
      await sleep(1200);
    }
    const re = new RegExp(`^(?:@\\S+ )?:${reEscape(nick)}!\\S+ JOIN :?(\\S+)`, 'i');
    const joined = (): Set<string> => new Set(seen().slice(mark)
      .map(l => re.exec(l)?.[1]?.toLowerCase() ?? '').filter(Boolean));
    const deadline = Date.now() + 30_000;
    while (joined().size < chans.length && Date.now() < deadline) await sleep(300);
    expect(joined().size, `${nick} joined every channel`).toBe(chans.length);
  }

  /** The raw lines of a RawSocketClient. */
  const rawOf = (c: RawSocketClient) => (): string[] => c.allLines;

  /** The common setup for the account `acc` whose primary P is `p` (nick
   * `X`): opers on the hub and the leaf (hub2 not linked), 25 channels, P in
   * all of them, O (a hub oper) in all of them. */
  async function setupWith(acc: { account: string; password: string },
    p: { send: (l: string) => void; lines: () => string[] }, X: string):
    Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; chans: string[]; o: RawSocketClient; O: string }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const leafOp = (await createLeafOperClient(LEAF.host, LEAF.port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const tag = uniqueNick('c').slice(-6);
    const chans = Array.from({ length: COUNT }, (_, i) => `#w3cut-${tag}-${String(i + 1).padStart(2, '0')}`);
    await joinAll(p, p.lines, X, chans);
    // O, the hub user who speaks (an oper).
    const o = await ircOper();
    clients.push(o);
    const O = ((): string => {
      const w = o.allLines.map(l => / 001 (\S+) /.exec(l)).find(m => m);
      return w ? w[1] : '';
    })();
    expect(O, "O's nick").not.toBe('');
    await joinAll(o, rawOf(o), O, chans);
    void acc;
    return { hubOp, leafOp, chans, o, O };
  }

  /** setupWith() for a pool account and a plain-TCP P on the hub (hold on). */
  async function setup(ctx: { skip: () => void }):
    Promise<{ account: string; password: string; hubOp: RawSocketClient; leafOp: RawSocketClient;
      chans: string[]; X: string; o: RawSocketClient; O: string; p: RawSocketClient }> {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    const X = uniqueNick('amp');
    const r = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    const p = r.client;
    clients.push(p);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    const rest = await setupWith(acc, { send: l => p.send(l), lines: rawOf(p) }, X);
    return { account: acc.account, password: acc.password, X, p, ...rest };
  }

  /** A device of the account on the leaf (plain TCP); waits until P's session counts `live`. */
  async function leafDevice(account: string, password: string, p: { send: (l: string) => void; lines: () => string[] } | RawSocketClient,
    live: number): Promise<RawSocketClient> {
    const ra = await createSaslBouncerClient(account, password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('ama') });
    clients.push(ra.client);
    let n = 0;
    for (let i = 0; i < 10 && n !== live; i++) {
      n = (await bouncerInfo(ra.client))?.live ?? 0;
      if (n !== live) await sleep(500);
    }
    expect(n, `the device attached on the leaf (live=${live})`).toBe(live);
    void p;
    await sleep(2000);
    return ra.client;
  }

  /** NAMES `chan` as `c` sees it: the member nicks (status prefixes stripped), lower case. */
  async function names(c: RawSocketClient, chan: string): Promise<string[]> {
    c.clearRawBuffer();
    const mark = c.allParsedLines.length;
    c.send(`NAMES ${chan}`);
    await c.waitForParsedLine(m => m.command === '366', 15_000);
    return c.allParsedLines.slice(mark).filter(m => m.command === '353')
      .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
      .map(n => n.replace(/^[@%+~&!]+/, '').toLowerCase());
  }

  /** O speaks once in each channel (one target per line: the bed sets
   * NOMULTITARGETS; an oper is fake-lagged). Waits until `witness` has
   * heard the last one; returns, for each of `hearers`, the channels whose
   * line it did not hear. */
  async function speakAndMiss(o: RawSocketClient, O: string, chans: string[], witness: () => string[],
    hearers: (() => string[])[]): Promise<string[][]> {
    const marks = hearers.map(h => h().length);
    const wMark = witness().length;
    for (const ch of chans) {
      o.send(`PRIVMSG ${ch} :w3cut hello`);
      await sleep(300);
    }
    const said = (ls: string[], ch: string): boolean =>
      ls.some(l => new RegExp(`^(?:@\\S+ )?:${reEscape(O)}!\\S+ PRIVMSG ${reEscape(ch)} `, 'i').test(l));
    const last = chans[chans.length - 1];
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !said(witness().slice(wMark), last)) await sleep(500);
    await sleep(2000);
    return hearers.map((h, i) => chans.filter(ch => !said(h().slice(marks[i]), ch)));
  }

  it("a device on the leaf of a primary in 25 channels: the hub files it in every one, and it hears every channel's line", async (ctx) => {
    const { account, password, hubOp, leafOp, chans, X, o, O, p } = await setup(ctx);
    const a = await leafDevice(account, password, p!, 2);

    const hubHas = await aliasRows(hubOp, chans, X);
    const leafHas = await aliasRows(leafOp, chans, X);
    expect(leafHas, "the leaf, the device's server, files it in every channel").toEqual(chans);
    const [missed] = await speakAndMiss(o, O, chans, rawOf(p!), [rawOf(a)]);
    console.log(`W3CUT hub files the device in ${hubHas.length}/${chans.length}; the device missed ${missed.length}: ${missed.join(' ')}`);
    // The tripwire of 12c-3 fix 1, flipped (ruling W3-T12c-3-e): the BX C
    // list is still cut at the line's length, but the hub files the device
    // in every channel its primary is in here.
    expect(hubHas, 'the hub files the device in every channel of its primary').toEqual(chans);
    expect(missed, 'channels whose line the device did not hear').toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);

  it('after a split and relink of the hub and the leaf, the session is still filed in all 25 channels on both servers, and both connections hear every line', async (ctx) => {
    const { account, password, hubOp, leafOp, chans, X, o, O, p } = await setup(ctx);
    const a = await leafDevice(account, password, p!, 2);

    // The split hands the session to the device on the leaf's side (its
    // primary left with the hub); the relink merges the two (one primary,
    // one id) and the burst's BX C announces whichever is the alias.
    await acrossASplit(hubOp, LEAF_NAME, async () => { await sleep(1000); });
    await sleep(8000);
    const st = await runCheck(hubOp, X, 15_000);
    console.log(`W3CUT after the relink the primary is on ${st.primary?.server}`);
    expect((await bouncerInfo(p!))?.sessionId, 'P is in a session').toBeTruthy();
    expect((await bouncerInfo(a))?.sessionId, 'the device is in the same session').toBe((await bouncerInfo(p!))?.sessionId);

    const hubCounts = await aliasRowCounts(hubOp, chans, X);
    const leafCounts = await aliasRowCounts(leafOp, chans, X);
    console.log(`W3CUT after the relink: alias rows per channel, hub ${hubCounts.join('')}, leaf ${leafCounts.join('')}`);
    expect(hubCounts, 'the hub files the session\'s alias in all 25 channels, once').toEqual(chans.map(() => 1));
    expect(leafCounts, 'the leaf files the session\'s alias in all 25 channels, once').toEqual(chans.map(() => 1));
    const [missP, missA] = await speakAndMiss(o, O, chans, rawOf(o), [rawOf(p!), rawOf(a)]);
    expect(missP, 'channels whose line P did not hear').toEqual([]);
    expect(missA, 'channels whose line the device did not hear').toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 300_000);

  it('a +Z channel past the cut: the hub files a TLS device in it and never a plaintext one, as the device\'s server does', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc0 = await getTestAccount();
    if (acc0.fromPool) pool.push(acc0.account);
    accounts.push({ account: acc0.account, password: acc0.password });
    // P on the hub over TLS (a primary in a +Z channel must be), then the
    // +Z channel first, so the devices' BX C lists cut it off.
    const P = uniqueNick('amz');
    const pt = await tlsSasl(PRIMARY_SERVER.host, 6697, acc0.account, acc0.password, P);
    tlsSocks.push(pt);
    const tag = uniqueNick('z').slice(-6);
    const zchan = `#w3cutz-${tag}`;
    pt.send(`JOIN ${zchan}`);
    await pt.waitFor(new RegExp(` JOIN :?${reEscape(zchan)}`, 'i'));
    pt.send(`MODE ${zchan} +Z`);
    await pt.waitFor(new RegExp(` MODE ${reEscape(zchan)} \\+Z`, 'i'));
    pt.send('BOUNCER SET HOLD on');
    await sleep(1500);
    const { hubOp, leafOp, chans, o, O } = await setupWith(acc0, pt, P);
    const a = await leafDevice(acc0.account, acc0.password, pt, 2);
    // The plaintext device: the hub files it in the 25, not in the +Z one.
    expect(await aliasRowCounts(hubOp, [zchan], P), `the hub files no plaintext device in ${zchan}`).toEqual([0]);
    expect(await aliasRowCounts(leafOp, [zchan], P), `nor does the leaf`).toEqual([0]);
    // A TLS device on the leaf: both servers file it in the +Z channel.
    const t = await tlsSasl(LEAF.host, 6698, acc0.account, acc0.password, uniqueNick('amt'));
    tlsSocks.push(t);
    await t.waitFor(/ 001 /);
    await sleep(3000);
    expect(await aliasRowCounts(leafOp, [zchan], P), `the leaf files the TLS device in ${zchan}`).toEqual([1]);
    expect(await aliasRowCounts(hubOp, [zchan], P), `the hub files the TLS device in ${zchan}, past the cut`).toEqual([1]);
    expect(await aliasRowCounts(hubOp, chans, P), 'the hub files both devices in the 25').toEqual(chans.map(() => 2));
    const [missed] = await speakAndMiss(o, O, chans, pt.lines, [rawOf(a)]);
    expect(missed, 'channels whose line the plaintext device did not hear').toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 300_000);

  /**
   * A session move with more channels than the cut (W3 Task 12c-3 fix 2,
   * M-b; the Task 12 closing re-review): P, on the hub in 25 channels with
   * hold on, drops; a login on the leaf takes the session over (the hub's
   * BX C receiver promotes the device in place of its held ghost, turning
   * the device's memberships real). The device's memberships are its
   * primary's here (item 6's mirror), not the cut BX C list's, so the hub
   * lists the moved primary in all 25 and the new primary hears every
   * channel's line.
   */
  it('a session move to the leaf of a primary in 25 channels: the hub lists the moved primary in all 25, and it hears every channel\'s line', async (ctx) => {
    const { account, password, hubOp, leafOp, chans, X, o, O, p } = await setup(ctx);

    // P drops: the hub holds the session in its 25 channels.
    await sleep(1000);
    disconnectAbruptly(p);
    let held = '';
    for (let i = 0; i < 10 && !/HOLDING/.test(held); i++) {
      held = (await runCheck(hubOp, X, 15_000)).rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(held)) await sleep(500);
    }
    expect(held, 'the hub holds the session').toMatch(/HOLDING/);

    // A login on the leaf: the session moves there.
    const d = await createSaslBouncerClient(account, password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('amm') });
    clients.push(d.client);
    let server = '';
    for (let i = 0; i < 20 && server !== LEAF_NAME; i++) {
      server = (await runCheck(hubOp, X, 15_000)).primary?.server ?? '';
      if (server !== LEAF_NAME) await sleep(500);
    }
    expect(server, 'the session moved to the leaf').toBe(LEAF_NAME);
    await sleep(2000);

    const unlisted: string[] = [];
    for (const ch of chans) {
      if (!(await names(o, ch)).includes(X.toLowerCase())) unlisted.push(ch);
    }
    expect(unlisted, `channels whose NAMES on the hub do not list ${X}`).toEqual([]);
    const [missed] = await speakAndMiss(o, O, chans, rawOf(o), [rawOf(d.client)]);
    expect(missed, 'channels whose line the moved primary did not hear').toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 300_000);
});
