import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  disconnectAbruptly,
  LEAF_NAME,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  linkPresent,
  ownNick,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Another server's device is never filed in this server's local (`&`)
 * channels (W3 Task 12c-3 fix 2, I-1; the Task 12 closing re-review).
 *
 * A local channel exists on one server only. The mirror invariant of item 6
 * (ruling W3-T12c-3-e: a remote alias replica is a member of every channel
 * its primary is in here) filed a device on the leaf into the hub's `&x`
 * as well, and so did bounce_sync_alias_join() at a later JOIN of the
 * primary. Then:
 *  - a hub user's line in `&x` was routed to the device's server, which
 *    has no such channel and answered 403 on every line;
 *  - a session move (the leaf login promoted in place of the hub's held
 *    ghost) turned the device's mirrored memberships real: a client of
 *    the leaf in the hub's `&x` NAMES (a KICK of it then leaves a zombie).
 * A local device of a local primary keeps its `&` channels.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot) hangs off the hub. The bed runs with LOCAL_CHANNELS FALSE (the
 * upstream default is TRUE): this file sets it TRUE on the hub at runtime
 * and restores what it was afterwards. hub2's container is stopped while
 * this file runs (the prod graph has two fork servers).
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const LEAF = leafAddress();

/** `GET <feature>` from `op`: the value its 284 reports ('' when none came). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const line = await op.waitForLine(new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000).catch(() => '');
  return /: (\S+)\s*$/.exec(line)?.[1] ?? '';
}

/** `SET <feature> <value>` from `op`, then `GET` until it reads `value` (10 s); throws otherwise. */
async function setFeature(op: RawSocketClient, name: string, value: string): Promise<void> {
  op.send(`SET ${name} ${value}`);
  for (let i = 0; i < 10; i++) {
    if ((await getFeature(op, name)).toUpperCase() === value.toUpperCase()) return;
    await sleep(1000);
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** The member rows (287) of one complete CHECK reply for channel `ch` on
 * `op`'s server. An unanswered CHECK (a main-loop stall) is asked again,
 * up to three times, then fails the case: it is never read as no rows. */
async function checkChannelRows(op: RawSocketClient, ch: string): Promise<string[]> {
  const head = new RegExp(` 286 \\S+ :Information for channel ${reEscape(ch)}\\s*$`, 'i');
  op.clearRawBuffer();
  const m0 = op.allLines.length;
  for (let attempt = 1; attempt <= 3; attempt++) {
    op.send(`CHECK ${ch}`);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const lines = op.allLines.slice(m0);
      const start = lines.findIndex(l => head.test(l));
      const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && / 291 /.test(l));
      if (end > 0) {
        op.clearRawBuffer();
        return lines.slice(start, end + 1).filter(l => / 287 /.test(l));
      }
      await sleep(200);
    }
  }
  throw new Error(`CHECK ${ch} unanswered: no complete reply in 3 tries of 15 s each`);
}

/** NAMES `chan` as `c` sees it: the member nicks (status prefixes stripped), lower case. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 10_000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .map(n => n.replace(/^[@%+~&!]+/, '').toLowerCase())
    .sort();
}

describe('bouncer: another server\'s device is never filed in a local (&) channel', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;
  let localWas = '';

  beforeAll(async () => {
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
    const op = await ircOper();
    try {
      localWas = await getFeature(op, 'LOCAL_CHANNELS');
      await setFeature(op, 'LOCAL_CHANNELS', 'TRUE');
    } finally {
      try { op.send('QUIT'); op.close(); } catch { /* gone */ }
    }
  }, 90_000);

  afterAll(async () => {
    try {
      const op = await ircOper();
      try {
        await setFeature(op, 'LOCAL_CHANNELS', localWas || 'FALSE');
      } finally {
        try { op.send('QUIT'); op.close(); } catch { /* gone */ }
      }
    } catch (err) {
      console.warn(`could not restore LOCAL_CHANNELS on the hub (${localWas || 'FALSE'}): ${(err as Error).message}`);
    }
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, LEAF]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('alc') });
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

  /** Opers on the hub and the leaf (hub2 not linked), a pool account, its
   * primary P on the hub as `X` (hold on) in the local channel `&x`, and U,
   * a plain hub user, in `&x` too. */
  async function setup(ctx: { skip: () => void }): Promise<{
    account: string; password: string; hubOp: RawSocketClient; leafOp: RawSocketClient;
    X: string; p: RawSocketClient; u: RawSocketClient; U: string; chan: string;
  }> {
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

    const chan = `&w3loc-${uniqueNick('l').slice(-6)}`;
    const X = uniqueNick('alx');
    const r = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    const p = r.client;
    bouncers.push(p);
    expect(r.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);
    p.clearRawBuffer();
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 10_000);

    const u = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    clients.push(u);
    await u.capLs();
    u.capEnd();
    const U = uniqueNick('alu');
    u.register(U);
    await u.waitForNumeric('001', 20_000);
    await sleep(500);
    u.clearRawBuffer();
    u.send(`JOIN ${chan}`);
    await u.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 10_000);
    return { account: acc.account, password: acc.password, hubOp, leafOp, X, p, u, U, chan };
  }

  /** A login of the account on the leaf; waits until `who`'s BOUNCER INFO
   * counts `live` connections of the session. */
  async function leafLogin(account: string, password: string, who: () => RawSocketClient, live: number):
    Promise<{ client: RawSocketClient; nick: string }> {
    const r = await createSaslBouncerClient(account, password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('ald') });
    bouncers.push(r.client);
    let n = 0;
    for (let i = 0; i < 10 && n !== live; i++) {
      n = (await bouncerInfo(who()))?.live ?? 0;
      if (n !== live) await sleep(500);
    }
    expect(n, `the leaf login is in the session (live=${live})`).toBe(live);
    await sleep(2000);
    return { client: r.client, nick: r.nick };
  }

  /** U speaks `n` lines in `chan`; then a round trip through the leaf (U ->
   * leafOp, leafOp -> U) fences them: every 403 the leaf answered to them
   * reached U before leafOp's reply. The 403s U got for `chan`. */
  async function speakAndFence(u: RawSocketClient, U: string, leafOp: RawSocketClient, chan: string, n: number):
    Promise<string[]> {
    const mark = u.allLines.length;
    for (let i = 0; i < n; i++) {
      u.send(`PRIVMSG ${chan} :w3loc ${i}`);
      await sleep(700);
    }
    const fence = `w3locfence-${Date.now()}`;
    leafOp.clearRawBuffer();
    u.send(`PRIVMSG ${ownNick(leafOp)} :${fence}`);
    await leafOp.waitForLine(new RegExp(fence), 15_000);
    leafOp.send(`PRIVMSG ${U} :${fence}-back`);
    const back = new RegExp(`${fence}-back`);
    const deadline = Date.now() + 15_000;
    while (!u.allLines.slice(mark).some(l => back.test(l)) && Date.now() < deadline) await sleep(200);
    expect(u.allLines.slice(mark).some(l => back.test(l)), 'the fence came back through the leaf').toBe(true);
    return u.allLines.slice(mark).filter(l => new RegExp(` 403 \\S+ ${reEscape(chan)} `, 'i').test(l));
  }

  it('a device on the leaf of a primary in a local channel: the hub does not file it there, and a hub user\'s line in it draws no 403', async (ctx) => {
    const { account, password, hubOp, leafOp, X, p, u, U, chan } = await setup(ctx);
    await leafLogin(account, password, () => p, 2);

    const rows = await checkChannelRows(hubOp, chan);
    expect.soft(rows.filter(l => new RegExp(`~${reEscape(X)} `, 'i').test(l)),
      `the hub files no device of ${X} in ${chan}`).toEqual([]);
    expect(rows.filter(l => new RegExp(`[ @%+]${reEscape(X)} `, 'i').test(l)), `P is in ${chan}`).toHaveLength(1);

    const got403 = await speakAndFence(u, U, leafOp, chan, 3);
    expect(got403, `U's lines in ${chan} draw no 403 from the device's server`).toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);

  it('a session move to the leaf: the hub\'s local channel does not list the moved primary', async (ctx) => {
    const { account, password, hubOp, leafOp, X, p, u, U, chan } = await setup(ctx);
    expect(await names(u, chan), `${X} is in ${chan}`).toContain(X.toLowerCase());

    // P drops: the hub holds the session, its ghost in the channel.
    await sleep(1000);
    disconnectAbruptly(p);
    let held = '';
    for (let i = 0; i < 10 && !/HOLDING/.test(held); i++) {
      held = (await check(hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(held)) await sleep(500);
    }
    expect(held, 'the hub holds the session').toMatch(/HOLDING/);

    // A login on the leaf: the session moves there (the leaf's alias is
    // promoted in place of the hub's held ghost).
    const d = await createSaslBouncerClient(account, password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('ald') });
    bouncers.push(d.client);
    let server = '';
    for (let i = 0; i < 20 && server !== LEAF_NAME; i++) {
      server = (await check(hubOp, X))?.primary?.server ?? '';
      if (server !== LEAF_NAME) await sleep(500);
    }
    expect(server, 'the session moved to the leaf').toBe(LEAF_NAME);
    await sleep(2000);

    expect.soft(await names(u, chan), `the hub's ${chan} does not list ${X}, a client of the leaf now`)
      .not.toContain(X.toLowerCase());
    const rows = await checkChannelRows(hubOp, chan);
    expect.soft(rows.filter(l => new RegExp(`${reEscape(X)} `, 'i').test(l)), `no row of ${X} in ${chan}`).toEqual([]);
    const got403 = await speakAndFence(u, U, leafOp, chan, 2);
    expect(got403, `U's lines in ${chan} draw no 403`).toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);

  /**
   * M-4 (W3 Task 11 fix 1): the exception the guards keep. A device of OUR
   * primary is filed in our local channel: P and a device of P both on the
   * hub, P in &x -- CHECK &x lists the device's ~ row, and the device
   * hears a hub user's line in &x.
   */
  it('a device on the hub of a primary on the hub keeps the local channel: CHECK lists its ~ row, and it hears a hub user\'s line there', async (ctx) => {
    const { account, password, hubOp, leafOp, X, p, u, chan } = await setup(ctx);
    const r = await createSaslBouncerClient(account, password, { nick: uniqueNick('ald') });
    bouncers.push(r.client);
    const d = r.client;
    let n = 0;
    for (let i = 0; i < 10 && n !== 2; i++) {
      n = (await bouncerInfo(p))?.live ?? 0;
      if (n !== 2) await sleep(500);
    }
    expect(n, 'the hub login is a device of P (live=2)').toBe(2);
    await sleep(1500);

    const rows = await checkChannelRows(hubOp, chan);
    expect(rows.filter(l => new RegExp(`~${reEscape(X)} `, 'i').test(l)),
      `the hub files the device of ${X} in ${chan}`).toHaveLength(1);
    const tag = `w3locmine-${Date.now()}`;
    const mark = d.allLines.length;
    u.send(`PRIVMSG ${chan} :${tag}`);
    const deadline = Date.now() + 10_000;
    while (!d.allLines.slice(mark).some(l => l.includes(tag)) && Date.now() < deadline) await sleep(200);
    expect(d.allLines.slice(mark).some(l => l.includes(tag)), `the device hears U's line in ${chan}`).toBe(true);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);

  /**
   * Ruling W3-T11-f1a: a device on the hub of a primary on the LEAF cannot
   * join the hub's local channel. Its JOIN is its primary's, and the
   * primary's server has no such channel; the hub answers 403 to the device
   * that asked, as the leaf would. Before the fix the hub put the leaf's
   * primary into &y (a client of another server in a channel only the hub
   * has): a hub user's line in &y was routed to the leaf, which answered 403.
   */
  it('a device on the hub of a primary on the leaf JOINs a local channel of the hub: 403, and nothing of the leaf is filed there', async (ctx) => {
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
    const chan = `&w3locy-${uniqueNick('l').slice(-6)}`;

    // U, a hub user, makes &y.
    const u = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    clients.push(u);
    await u.capLs();
    u.capEnd();
    const U = uniqueNick('alu');
    u.register(U);
    await u.waitForNumeric('001', 20_000);
    await sleep(500);
    u.clearRawBuffer();
    u.send(`JOIN ${chan}`);
    await u.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 10_000);

    // P, the primary, on the leaf (hold on); D, its device, on the hub.
    const X = uniqueNick('alx');
    const rp = await createSaslBouncerClient(acc.account, acc.password, { host: LEAF.host, port: LEAF.port, nick: X });
    bouncers.push(rp.client);
    expect(rp.nick, 'P registered as X on the leaf').toBe(X);
    expect(await bouncerEnableHold(rp.client), 'P turns hold on').toBe(true);
    await sleep(1500);
    const rd = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('ald') });
    bouncers.push(rd.client);
    const d = rd.client;
    let n = 0;
    for (let i = 0; i < 10 && n !== 2; i++) {
      n = (await bouncerInfo(rp.client))?.live ?? 0;
      if (n !== 2) await sleep(500);
    }
    expect(n, 'the hub login is a device of P (live=2)').toBe(2);
    await sleep(1500);

    const mD = d.allLines.length;
    d.send(`JOIN ${chan}`);
    const deadline = Date.now() + 10_000;
    const is403 = new RegExp(` 403 \\S+ ${reEscape(chan)} `, 'i');
    while (!d.allLines.slice(mD).some(l => is403.test(l)) && Date.now() < deadline) await sleep(200);
    expect.soft(d.allLines.slice(mD).filter(l => is403.test(l)), `the device is told 403 for ${chan}`).toHaveLength(1);
    expect.soft(d.allLines.slice(mD).filter(l => new RegExp(` JOIN :?${reEscape(chan)}`, 'i').test(l)),
      `the device is not told it joined ${chan}`).toEqual([]);
    await sleep(1000);

    const rows = await checkChannelRows(hubOp, chan);
    expect.soft(rows.filter(l => new RegExp(`${reEscape(X)} `, 'i').test(l)),
      `the hub files nothing of ${X} in ${chan}`).toEqual([]);
    expect.soft(rows, `${chan} holds U alone`).toHaveLength(1);
    const got403 = await speakAndFence(u, U, leafOp, chan, 2);
    expect(got403, `U's lines in ${chan} draw no 403 from the leaf`).toEqual([]);
    expect(await recountDrift(hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);
});
