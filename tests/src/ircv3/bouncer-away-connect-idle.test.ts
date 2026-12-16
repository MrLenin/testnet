import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  authenticateSaslPlain,
  disconnectAbruptly,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  connectSlotClient,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  ircOper,
  linkPresent,
  restoreLinks,
  whoisServer,
  parsedServerLines,
  waitParsedServerLines,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';
import { hub2Away, hub2Back } from '../helpers/bed-control.js';

/**
 * PR #312, the cross-server half: a connection that declared itself away
 * before registration (draft/pre-away) is no activity, and a promotion is
 * never activity, on EVERY fork server (owner, 2026-12-05: the full fix;
 * design (b), no new wire field).
 *
 * The rule under test: the activity clocks (the session's hs_last_active,
 * each device's roster ba_last_active) only grow; only real activity on a
 * connection's own server makes a new value; every other path merges by
 * max and clamps; nothing else writes "now".  The holder restates its time
 * with the existing `BX U <numeric> :la=<ts>`: the promoter behind BX P,
 * the new holder behind the BX P it received, the device's server behind
 * its BX C, the primary's server when a device of another server attaches
 * (fix round 1, I-1), and a withheld connect's comeback (AWAY back to
 * present).  BX P itself is unchanged (T7: the stock slot still sees four
 * parameters).
 *
 * Prod shape: the hub (F1) and the leaf (F2) linked directly, the stock
 * slot behind the hub; hub2's container is stopped while this file runs.
 * The primary P is on the
 * hub, a device D on the leaf, an observer on each fork server.
 *
 * Readings:
 *  - WHOIS idle: `WHOIS X X`.  It is ONE number, the face's server's (the
 *    request is routed there, which answers 317 from the most recent of
 *    every connection).  It is read through both observers only to check
 *    the routing gives the same number; it is asserted once.
 *  - last_present: `METADATA X GET last_present` from each observer.  Each
 *    server answers from its OWN copy of the primary's clock, so these are
 *    two measurements, and both are asserted.
 *
 * Set-up rule: P registers and stays silent (no PRIVMSG; the bed runs with
 * IDLE_FROM_MSG TRUE, so only PRIVMSG/NOTICE count).  Ordinary activity of
 * a primary with no device is not replicated (registered, a separate
 * change), so a PRIVMSG from an alias-less P would make the two servers'
 * baselines differ.  Its creation gives both servers the same t0.
 *
 * Written, not run (2026-12-05): the bed belongs to another session.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB = { host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port };
/** The settle after a change, for the hub, the leaf and the slot behind the hub. */
const SETTLE = 2000;
/** How long P stays silent before the step under test (well above TOL, so
 * the old code's "now" stamps are clearly red). */
const QUIET_S = 12;
/** Seconds of slack for every time comparison (the bed's containers share a clock). */
const TOL = 3;

const nowS = (): number => Math.floor(Date.now() / 1000);

/** WHOIS idle (317's seconds) `c` is shown for `nick` by `WHOIS nick nick`, or null when none. */
async function whoisIdle(c: RawSocketClient, nick: string): Promise<number | null> {
  c.clearRawBuffer();
  const start = c.allParsedLines.length;
  c.send(`WHOIS ${nick} ${nick}`);
  await c.waitForLine(new RegExp(` (318|401|402) \\S+ ${reEscape(nick)} `, 'i'), 10_000);
  const lines = c.allParsedLines.slice(start);
  c.clearRawBuffer();
  const idle = lines.find(m => m.command === '317'
    && (m.params[1] ?? '').toLowerCase() === nick.toLowerCase());
  return idle ? parseInt(idle.params[2] ?? '', 10) : null;
}

/** METADATA <nick> GET last_present on `c`'s server: the epoch seconds, or null. */
async function lastPresent(c: RawSocketClient, nick: string): Promise<number | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${nick} GET last_present`);
  const m = await c.waitForParsedLine(
    x => x.command === '761' || x.command === '766' || x.command === 'FAIL', 5000);
  c.clearRawBuffer();
  if (m.command !== '761') return null;
  return parseInt(m.params[m.params.length - 1] ?? '', 10);
}

/** A plain observer on `at` (METADATA needs draft/metadata-2). */
async function observer(at: { host: string; port: number }): Promise<RawSocketClient> {
  const c = await createRawSocketClient(at.host, at.port);
  await c.capLs();
  await c.capReq(['batch', 'draft/metadata-2']);
  c.capEnd();
  c.register(uniqueNick('aco'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  return c;
}

/** A SASL connection on `at` that says `AWAY <awayArg>` before CAP END (draft/pre-away); null: nothing. */
async function device(account: string, password: string, at: { host: string; port: number },
  awayArg: string | null): Promise<RawSocketClient> {
  if (awayArg === null) {
    return (await createSaslBouncerClient(account, password,
      { ...at, nick: uniqueNick('acd'), extraCaps: ['draft/pre-away'] })).client;
  }
  const c = await createRawSocketClient(at.host, at.port);
  await c.capLs();
  await c.capReq(['sasl', 'away-notify', 'draft/pre-away']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) throw new Error(`SASL failed: ${r.error}`);
  c.send(awayArg === '' ? 'AWAY' : `AWAY ${awayArg}`);
  c.capEnd();
  c.register(uniqueNick('acd'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  return c;
}

/** Wait up to `ms` for `c` to get the numeric `num` after line `mark`. */
async function gotNumeric(c: RawSocketClient, mark: number, num: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (c.allParsedLines.slice(mark).some(m => m.command === num)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

describe('bouncer: a declared-away connect and a promotion are no activity on any server (#312)', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;

  // The cases assert the prod graph of two fork servers: hub2 is stopped
  // while this file runs, and the file ends when the bed is whole again.
  beforeAll(() => { hub2Stopped = hub2Away(); }, 90_000);
  afterAll(async () => { await hub2Back(hub2Stopped); }, 300_000);

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await sleep(1000);
    // Leave the pool account with no session on either server (held
    // sessions hoard channels and accounts).
    for (const a of accounts) {
      for (const where of [HUB, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('acc') });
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
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }, 180_000);

  /** Skip unless the hub and the leaf are up; a pool account. */
  async function twoServers(ctx: { skip: () => void }): Promise<{ account: string; password: string }> {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  /** An oper on the hub (hub2 must not be linked) and an observer on each fork server. */
  async function observers(): Promise<{ hubOp: RawSocketClient; hubObs: RawSocketClient; leafObs: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const hubObs = await observer(HUB);
    clients.push(hubObs);
    const leafObs = await observer(leafAddress());
    clients.push(leafObs);
    return { hubOp, hubObs, leafObs };
  }

  /** P on the hub, hold on, silent.  Returns it, its nick and t0: the
   * session's last_present as the hub has it (the leaf must agree). */
  async function primary(account: string, password: string,
    o: { hubObs: RawSocketClient; leafObs: RawSocketClient }): Promise<{ p: RawSocketClient; X: string; t0: number }> {
    const X = uniqueNick('ac');
    const rp = await createSaslBouncerClient(account, password,
      { ...HUB, nick: X, extraCaps: ['draft/pre-away'] });
    bouncers.push(rp.client);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(rp.client), 'hold on').toBe(true);
    await sleep(SETTLE);
    const tHub = await lastPresent(o.hubObs, X);
    const tLeaf = await lastPresent(o.leafObs, X);
    expect(tHub, 'the hub has a last_present for X').not.toBeNull();
    expect(Math.abs((tLeaf ?? 0) - (tHub ?? 0)) <= TOL,
      `set-up: both servers start at the same t0 (hub ${tHub}, leaf ${tLeaf})`).toBe(true);
    return { p: rp.client, X, t0: tHub as number };
  }

  /** Wait until `c`'s session reports `n` live connections (up to ~5 s); the last count. */
  async function liveCount(c: RawSocketClient, n: number): Promise<number> {
    let live = 0;
    for (let i = 0; i < 10 && live !== n; i++) {
      live = (await bouncerInfo(c))?.live ?? 0;
      if (live !== n) await sleep(500);
    }
    return live;
  }

  /** Wait until `op`'s WHOIS places `nick` on `server` (up to ~6 s). */
  async function faceOn(op: RawSocketClient, nick: string, server: string): Promise<boolean> {
    for (let i = 0; i < 20; i++) {
      if ((await whoisServer(op, nick)) === server) return true;
      await sleep(300);
    }
    return false;
  }

  /** The readings.  `idle` is the face's server's WHOIS idle (read through
   * the hub's observer); `idleRouted` is the same number through the
   * leaf's observer, only to check the routing. */
  async function readings(o: { hubObs: RawSocketClient; leafObs: RawSocketClient }, X: string) {
    return {
      idle: await whoisIdle(o.hubObs, X),
      idleRouted: await whoisIdle(o.leafObs, X),
      lpHub: await lastPresent(o.hubObs, X),
      lpLeaf: await lastPresent(o.leafObs, X),
    };
  }
  type Readings = Awaited<ReturnType<typeof readings>>;

  /** Nothing moved since `since` (the last real activity, epoch s): WHOIS
   * idle is `now - since` and both servers' last_present are `since`. */
  function expectUnmoved(r: Readings, since: number, step: string): void {
    const now = nowS();
    const all = JSON.stringify(r);
    expect(Math.abs((r.idle ?? -1000) - (now - since)) <= TOL,
      `${step}: WHOIS idle (the face's server) is now - ${since} = ${now - since} (${all})`).toBe(true);
    expect(Math.abs((r.idleRouted ?? -1000) - (r.idle ?? 0)) <= 1,
      `${step}: the same WHOIS idle through the leaf's observer (${all})`).toBe(true);
    expect(Math.abs((r.lpHub ?? 0) - since) <= TOL,
      `${step}: the hub's last_present is ${since} (${all})`).toBe(true);
    expect(Math.abs((r.lpLeaf ?? 0) - since) <= TOL,
      `${step}: the leaf's last_present is ${since} (${all})`).toBe(true);
  }

  /** A comeback sent at `sentAt`: WHOIS idle counts from it; with
   * `lp`, both servers' last_present are `sentAt` too. */
  function expectCameBack(r: Readings, sentAt: number, lp: boolean, step: string): void {
    const now = nowS();
    const all = JSON.stringify(r);
    expect((r.idle ?? 1000) <= now - sentAt + 1,
      `${step}: WHOIS idle (the face's server) counts from the AWAY sent at ${sentAt}, now ${now} (${all})`).toBe(true);
    expect(Math.abs((r.idleRouted ?? -1000) - (r.idle ?? 0)) <= 1,
      `${step}: the same WHOIS idle through the leaf's observer (${all})`).toBe(true);
    if (!lp) return;
    expect(Math.abs((r.lpHub ?? 0) - sentAt) <= TOL,
      `${step}: the hub's last_present is the comeback, ${sentAt} (${all})`).toBe(true);
    expect(Math.abs((r.lpLeaf ?? 0) - sentAt) <= TOL,
      `${step}: the leaf's last_present is the comeback, ${sentAt} (${all})`).toBe(true);
  }

  /** `d` says it is present (AWAY with no text), told 305; the time it was sent. */
  async function backPresent(d: RawSocketClient): Promise<number> {
    const m = d.allParsedLines.length;
    const sentAt = nowS();
    d.send('AWAY');
    expect(await gotNumeric(d, m, '305', 5000), 'D told 305').toBe(true);
    await sleep(SETTLE);
    return sentAt;
  }

  /** Held: P's socket goes, the hub keeps its ghost. */
  async function holdP(p: RawSocketClient, op: RawSocketClient, X: string): Promise<void> {
    disconnectAbruptly(p);
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(SETTLE);
    expect(await whoisServer(op, X), 'X is held on the hub').toBe(HUB_NAME);
  }

  it('T1: a live primary on the hub, a declared-away device on the leaf: no server shows activity until the device says it is present', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X, t0 } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);

    const d = await device(account, password, leafAddress(), ':on my way');
    bouncers.push(d);
    expect(await liveCount(p, 2), 'D attached on the leaf (live=2)').toBe(2);
    await sleep(SETTLE);
    // Before: the hub filed D at BX C with its clock at now (idle 0).
    expectUnmoved(await readings(o, X), t0, 'after the attach');

    const sentAt = await backPresent(d);
    // last_present after the device's comeback is NOT asserted: it reads
    // the primary's clock only, and whether a device's activity moves it is
    // the follow-up change's decision (D2).
    expectCameBack(await readings(o, X), sentAt, false, 'after D\'s comeback');
  }, 150_000);

  it('T1b (review I-1): the primary typed while it had no device; a declared-away device attaching on the leaf brings the leaf to the primary\'s time', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);
    // P's one message while it has no device (a 401: nobody hears it).  Not
    // replicated (ordinary activity of a primary with no device): the hub
    // holds t1, the leaf still t0.
    const t1 = nowS();
    p.send(`PRIVMSG ${uniqueNick('nobody')} :x`);
    await sleep(QUIET_S * 1000);

    const d = await device(account, password, leafAddress(), ':on my way');
    bouncers.push(d);
    expect(await liveCount(p, 2), 'D attached on the leaf (live=2)').toBe(2);
    await sleep(SETTLE);
    // Before fix round 1: the leaf kept t0 until P's next message.  Now the
    // hub restates P's clock at the attach (BX U <P> :la=t1).
    expectUnmoved(await readings(o, X), t1, 'after the attach');
  }, 150_000);

  it('T2: a session held on the hub, a declared-away device on the leaf takes it over: no server shows activity; its comeback reaches both', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X, t0 } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);
    await holdP(p, o.hubOp, X);
    const since = new Date(Date.now() - 1000).toISOString();

    const d = await device(account, password, leafAddress(), ':on my way');
    bouncers.push(d);
    expect(await faceOn(o.hubOp, X, LEAF_NAME), 'D took the session over on the leaf').toBe(true);
    await sleep(SETTLE);
    // Before: the promote stamped now on the hub and on the leaf.
    expectUnmoved(await readings(o, X), t0, 'after the move');

    // The la= lines about D before the comeback, as each fork server parsed
    // them: the leaf's behind its BX C and its restatement after the BX P
    // (the hub parses 2), the hub's behind its BX P (the leaf parses 1).
    // More would be a loop.  D's numeric is the one the leaf's BX C names.
    const hubLines = await waitParsedServerLines('nefarious', since,
      ls => ls.some(l => new RegExp(` BX C \\S+ \\S+ ${reEscape(account)} `, 'i').test(l)), 10_000);
    const bxc = hubLines.find(l => new RegExp(` BX C \\S+ \\S+ ${reEscape(account)} `, 'i').test(l)) ?? '';
    const dNum = / BX C \S+ (\S+) /.exec(bxc)?.[1] ?? '';
    expect(dNum, `D's numeric from the leaf's BX C (${bxc})`).toMatch(/^[A-Za-z0-9[\]]{5}$/);
    const laD = new RegExp(` BX U ${reEscape(dNum)} :?la=`);
    const hubLa = parsedServerLines('nefarious', since).filter(l => laD.test(l));
    const leafLa = parsedServerLines('nefarious2', since).filter(l => laD.test(l));
    expect({ hub: hubLa.length, leaf: leafLa.length },
      `BX U ${dNum} :la= lines before the comeback (hub ${JSON.stringify(hubLa)}, leaf ${JSON.stringify(leafLa)})`)
      .toEqual({ hub: 2, leaf: 1 });

    const sentAt = await backPresent(d);
    // Before: the hub stayed stale (a primary's comeback never left the leaf).
    expectCameBack(await readings(o, X), sentAt, true, 'after the comeback');
  }, 150_000);

  it('T3 (control): a session held on the hub, a device on the leaf that declares nothing takes it over: activity on both servers', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);
    await holdP(p, o.hubOp, X);

    // The server stamps the connect when its registration completes,
    // somewhere between these two times (CAP, SASL and the bed's iauth
    // wait lie between).
    const connectedAt = nowS();
    const d = await device(account, password, leafAddress(), null);
    const registeredAt = nowS();
    bouncers.push(d);
    expect(await faceOn(o.hubOp, X, LEAF_NAME), 'D took the session over on the leaf').toBe(true);
    await sleep(SETTLE);
    // An ordinary connect still counts, and its la= behind BX C reaches the
    // hub after the hub's in-handler promote.
    const r = await readings(o, X);
    const now = nowS();
    const all = JSON.stringify(r);
    const inLogin = (t: number | null): boolean =>
      t !== null && t >= connectedAt - 1 && t <= registeredAt + 1;
    expect((r.idle ?? 1000) <= now - connectedAt + 1, `WHOIS idle (the face's server) counts from the connect (${all})`).toBe(true);
    expect(inLogin(r.lpHub), `the hub's last_present is the connect, within [${connectedAt}, ${registeredAt}] (${all})`).toBe(true);
    expect(inLogin(r.lpLeaf), `the leaf's last_present is the connect, within [${connectedAt}, ${registeredAt}] (${all})`).toBe(true);
  }, 150_000);

  it('T4: a declared-away device takes over when the live primary quits: the promotion is no activity on either server', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X, t0 } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);

    const d = await device(account, password, leafAddress(), ':on my way');
    bouncers.push(d);
    expect(await liveCount(p, 2), 'D attached on the leaf (live=2)').toBe(2);
    await sleep(1000);
    p.send('QUIT :ac T4');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(await faceOn(o.hubOp, X, LEAF_NAME), 'D took over on the leaf').toBe(true);
    await sleep(SETTLE);

    expectUnmoved(await readings(o, X), t0, 'after the promote');
  }, 150_000);

  it('T4b: no step back: the primary speaks after the device attached, then quits; both servers keep the primary\'s time', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);

    const d = await device(account, password, leafAddress(), ':on my way');
    bouncers.push(d);
    expect(await liveCount(p, 2), 'D attached on the leaf (live=2)').toBe(2);
    await sleep(2000);
    // P's one message (a 401: nobody hears it).  It need not reach the
    // leaf by itself: the attach restatement set the hub's emit mark to t0,
    // so it goes out only if t1 - t0 is a quiet period (it is not here).
    // The leaf learns t1 from the forced la= behind the promotion's BX P
    // (T = t1 on the hub, no step back).
    const t1 = nowS();
    p.send(`PRIVMSG ${uniqueNick('nobody')} :x`);
    await sleep(QUIET_S * 1000);
    p.send('QUIT :ac T4b');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(await faceOn(o.hubOp, X, LEAF_NAME), 'D took over on the leaf').toBe(true);
    await sleep(SETTLE);

    expectUnmoved(await readings(o, X), t1, 'after the promote');
  }, 150_000);

  it('T5: a declared-away revive on the hub is no activity on the leaf either; its comeback reaches the leaf', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const { p, X, t0 } = await primary(account, password, o);
    await sleep(QUIET_S * 1000);
    await holdP(p, o.hubOp, X);

    const r = await device(account, password, HUB, ':on my way');
    bouncers.push(r);
    expect(await liveCount(r, 1), 'revived on the hub (live=1)').toBe(1);
    expect(await whoisServer(o.hubOp, X), 'X is on the hub').toBe(HUB_NAME);
    await sleep(SETTLE);
    expectUnmoved(await readings(o, X), t0, 'after the revive');

    const sentAt = await backPresent(r);
    // Before: the leaf stayed at t0 (a primary with no device never sent la=).
    expectCameBack(await readings(o, X), sentAt, true, 'after the comeback');
  }, 150_000);

  it('T7 (legacy side): after a declared-away takeover the stock slot still sees the user, and BX P reached it with four parameters and no la=', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const o = await observers();
    const slot = await connectSlotClient('acs');
    clients.push(slot);
    const { p, X } = await primary(account, password, o);
    await sleep(2000);
    await holdP(p, o.hubOp, X);
    const since = new Date(Date.now() - 1000).toISOString();

    const d = await device(account, password, leafAddress(), ':on my way');
    bouncers.push(d);
    expect(await faceOn(o.hubOp, X, LEAF_NAME), 'D took the session over on the leaf').toBe(true);
    await sleep(SETTLE);

    // The slot applied the numeric swap: its WHOIS still finds the user.
    slot.clearRawBuffer();
    const mark = slot.allParsedLines.length;
    slot.send(`WHOIS ${X} ${X}`);
    await slot.waitForLine(new RegExp(` (318|401|402) \\S+ ${reEscape(X)} `, 'i'), 10_000);
    const got311 = slot.allParsedLines.slice(mark).some(m => m.command === '311'
      && (m.params[1] ?? '').toLowerCase() === X.toLowerCase());

    // A line as the slot parsed it, without a leading tag block.
    const words = (l: string): string[] => l.trim().replace(/^@\S+ /, '').split(/\s+/);
    const lines = parsedServerLines('nefarious-upstream', since);
    const bxp = lines.filter(l => / BX P /.test(l)
      && (words(l).pop() ?? '').replace(/^:/, '').toLowerCase() === X.toLowerCase());
    const la = lines.filter(l => / BX U \S+ :?la=/.test(l));
    expect({
      got311,
      bxpSeen: bxp.length > 0,
      // <prefix> BX P <old> <new> <sessid> <nick>: byte-identical to before.
      bxpShapes: bxp.map(l => words(l).length),
      la,
    }, `the slot's view (BX P lines: ${JSON.stringify(bxp)})`).toEqual({
      got311: true,
      bxpSeen: true,
      bxpShapes: bxp.map(() => 7),
      la: [],
    });
  }, 150_000);
});
