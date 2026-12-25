import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  authenticateSaslPlain,
  disconnectAbruptly,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  connectSlotClient,
  LEAF_NAME,
  HUB_NAME,
  ircOper,
  acrossASplit,
  linkPresent,
  restoreLinks,
  SLOT_NAME,
  SLOT,
  type CheckBouncerState,
  type IRCMessage,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';
import { hub2Away, hub2Back } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;
const HUB2_NAME = 'hub2.fractalrealities.net';
/** The settle after a change, for the hub, the leaf and the slot behind the hub. */
const SETTLE = 2000;
/** The split-and-relink cases (B-4..B-7) run only with RUN_RESTART_TESTS=1, alone. */
const RUN_SPLIT = process.env.RUN_RESTART_TESTS === '1';

/**
 * The server holding a session's primary decides the session's away state
 * (W3 Task 16, R13; user decisions 2026-11-07: the holder decides, each
 * device's own text is carried, no recompute after a promote, a held
 * ghost counts as today).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. The session's primary P is on one
 * fork server, a device A of it (an alias) on the other.
 *
 * Before: A's `AWAY *` on the leaf (or its pre-away `AWAY *` at attach)
 * was aggregated on the leaf, which did not count the remote P -- so the
 * leaf sent `A AWAY :*`, the hub set P away, and P, present, showed away
 * on the hub, on L and in X3. It stuck: the hub never updated its record,
 * so when A left the re-aggregation found nothing changed. A device's
 * replicated state (BX U aw=) carried no text, so an away with no text
 * known went out as "back".
 *
 * Now each server reports its own devices' own state (BX U aw=<n> <text>)
 * and answers them 305/306; only the server of the primary aggregates and,
 * on a change, sends AWAY from P to every link and tells its channels.
 *
 * Observers: WHOIS from the hub, the leaf and the slot; a leaf client in
 * the session's channel with away-notify; P's own socket; the virtual
 * metadata key `presence` on both fork servers.
 *
 * Not here: the automatic recompute after a promote (defect d) -- the user
 * ruled it out (no presence change the user did not ask for); 16-d and
 * 16-8 pin that a promote leaves the session's presence as it was, and
 * 16-e that the new face shows what the old one showed (fix round 1, I-1):
 * an away session stays away through a promote, on every server, with no
 * AWAY line anywhere.
 *
 * Fix round 2: the newest explicit AWAY wins (B-1, B-2: a re-sent text
 * shows again; B-3: re-sending what is shown sends nothing), and after a
 * split and relink the holder restates its decision to the link (fix round
 * 4: at the PONG of a PING it sends once both bursts are through, behind
 * every merge line the far side made reading its burst; fix round 5: the
 * merge lines' decisions wait for that PONG and are decided once there), so
 * the two sides converge with the newest event's text and nobody sees an
 * away and back (B-4..B-7, B-5b, B-5c, B-9, behind RUN_RESTART_TESTS=1, run
 * alone).
 *
 * The bed's multi profile also links hub2 (a third fork server) to the
 * hub; the prod graph has two fork servers, so the file stops hub2 while
 * it runs (and starts it again only if it stopped it).
 */

/** The 301 text `c`'s WHOIS shows for `nick`, or null when it shows none. */
async function whoisAway(c: RawSocketClient, nick: string): Promise<string | null> {
  c.clearRawBuffer();
  const start = c.allParsedLines.length;
  c.send(`WHOIS ${nick}`);
  await c.waitForLine(new RegExp(` (318|401) \\S+ ${reEscape(nick)} `, 'i'), 8000);
  const lines = c.allParsedLines.slice(start);
  c.clearRawBuffer();
  const away = lines.find(m => m.command === '301'
    && (m.params[1] ?? '').toLowerCase() === nick.toLowerCase());
  return away ? (away.params[away.params.length - 1] ?? '') : null;
}

/** The server WHOIS from `c` (an oper: a plain client is shown a hidden name) places `nick` on (312), or null. */
async function whoisServer(c: RawSocketClient, nick: string): Promise<string | null> {
  c.clearRawBuffer();
  const start = c.allParsedLines.length;
  c.send(`WHOIS ${nick}`);
  await c.waitForLine(new RegExp(` (318|401) \\S+ ${reEscape(nick)} `, 'i'), 8000);
  const lines = c.allParsedLines.slice(start);
  c.clearRawBuffer();
  const s = lines.find(m => m.command === '312'
    && (m.params[1] ?? '').toLowerCase() === nick.toLowerCase());
  return s ? (s.params[2] ?? '') : null;
}

/** METADATA <nick> GET presence (the session's aggregate): the 761 value, or null. */
async function presence(c: RawSocketClient, nick: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${nick} GET presence`);
  const m = await c.waitForParsedLine(
    x => x.command === '761' || x.command === '766' || x.command === 'FAIL', 5000);
  c.clearRawBuffer();
  if (m.command !== '761') return null;
  return m.params[m.params.length - 1] ?? '';
}

/** The AWAY lines `c` got from `nick` after line `mark`, as their texts ("" = back). */
function awaysSince(c: RawSocketClient, mark: number, nick: string): string[] {
  return c.allParsedLines.slice(mark)
    .filter((m: IRCMessage) => m.command === 'AWAY'
      && (m.source?.nick ?? '').toLowerCase() === nick.toLowerCase())
    .map((m: IRCMessage) => m.params.length > 0 ? (m.params[m.params.length - 1] ?? '') : '');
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

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function tryCheck(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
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

/** A plain client on `at` with `caps`, in `chan` when given. */
async function observer(at: { host: string; port: number }, caps: string[], chan: string | null): Promise<RawSocketClient> {
  const c = await createRawSocketClient(at.host, at.port);
  await c.capLs();
  if (caps.length > 0) await c.capReq(caps);
  c.capEnd();
  c.register(uniqueNick('rpo'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  if (chan) {
    c.send(`JOIN ${chan}`);
    await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  }
  return c;
}

/** A SASL connection on `at` that says `AWAY <awayArg>` before CAP END (draft/pre-away). */
async function preAwayDevice(account: string, password: string, at: { host: string; port: number },
  awayArg: string): Promise<RawSocketClient> {
  const c = await createRawSocketClient(at.host, at.port);
  await c.capLs();
  await c.capReq(['sasl', 'away-notify', 'draft/pre-away']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) throw new Error(`SASL failed: ${r.error}`);
  c.send(awayArg === '' ? 'AWAY' : `AWAY ${awayArg}`);
  c.capEnd();
  c.register(uniqueNick('rpd'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  return c;
}

const HUB = { host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port };

describe('bouncer: the server holding the primary decides the session\'s away state', () => {
  const clients: RawSocketClient[] = [];
  let hub2Stopped = false;

  beforeAll(() => { hub2Stopped = hub2Away(); }, 60_000);
  afterAll(async () => { await hub2Back(hub2Stopped); }, 300_000);
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [HUB, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('rpc') });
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

  /** The observers: an oper on the hub (CHECK; hub2 not linked), WHOIS and
   * METADATA clients on the hub and the leaf (the leaf's in `chan` with
   * away-notify), and a client on the slot. */
  async function observers(chan: string): Promise<{
    hubOp: RawSocketClient; hubObs: RawSocketClient; leafObs: RawSocketClient; slot: RawSocketClient;
  }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const hubObs = await observer(HUB, ['draft/metadata-2'], null);
    clients.push(hubObs);
    const leafObs = await observer(leafAddress(), ['away-notify', 'draft/metadata-2'], chan);
    clients.push(leafObs);
    const slot = await connectSlotClient('rps');
    clients.push(slot);
    return { hubOp, hubObs, leafObs, slot };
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

  /** The numeric of `nick`'s alias on `server`, as `op`'s CHECK lists it. */
  async function aliasOn(op: RawSocketClient, nick: string, server: string): Promise<string> {
    const st = await tryCheck(op, nick);
    return st?.aliases.find(al => al.server === server)?.numeric ?? '';
  }

  /** P on `pOn` (hold on), in `chan`; a device A of it on `aOn`, with a
   * pre-registration `AWAY <aPreAway>` when given. */
  async function session(account: string, password: string, hubOp: RawSocketClient, chan: string,
    pOn: 'hub' | 'leaf', aOn: 'hub' | 'leaf', aPreAway: string | null = null,
    pAway: string | null = null, beforeA: (() => void) | null = null,
  ): Promise<{ p: RawSocketClient; a: RawSocketClient; X: string }> {
    const at = (w: 'hub' | 'leaf') => (w === 'leaf' ? leafAddress() : HUB);
    const X = uniqueNick('rp');
    const rp = await createSaslBouncerClient(account, password,
      { ...at(pOn), nick: X, extraCaps: ['draft/pre-away', 'message-tags'] });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    if (pAway !== null) {
      const mP = p.allParsedLines.length;
      p.send(`AWAY :${pAway}`);
      expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
      await sleep(SETTLE);
    }
    if (beforeA) beforeA();
    let a: RawSocketClient;
    if (aPreAway !== null) {
      a = await preAwayDevice(account, password, at(aOn), aPreAway);
    } else {
      a = (await createSaslBouncerClient(account, password,
        { ...at(aOn), nick: uniqueNick('rpa'), extraCaps: ['draft/pre-away', 'message-tags'] })).client;
    }
    bouncers.push(a);
    expect(await liveCount(p, 2), `A attached on the ${aOn} (live=2)`).toBe(2);
    expect(await aliasOn(hubOp, X, aOn === 'leaf' ? LEAF_NAME : HUB_NAME),
      `A is the session's device on the ${aOn}`).toMatch(NUMERIC);
    return { p, a, X };
  }

  /** What every observer shows for `nick` now. */
  async function views(o: { hubObs: RawSocketClient; leafObs: RawSocketClient; slot: RawSocketClient }, nick: string) {
    return {
      hub: await whoisAway(o.hubObs, nick),
      leaf: await whoisAway(o.leafObs, nick),
      slot: await whoisAway(o.slot, nick),
    };
  }

  it('16-1: a device\'s AWAY * on the leaf leaves a present primary on the hub present everywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);

    const mA = a.allParsedLines.length;
    const mP = p.allParsedLines.length;
    const mL = o.leafObs.allParsedLines.length;
    a.send('AWAY *');
    const aTold = await gotNumeric(a, mA, '306', 5000);
    await sleep(SETTLE);

    expect({
      aTold,
      ...(await views(o, X)),
      leafObsAway: awaysSince(o.leafObs, mL, X),
      pAway: awaysSince(p, mP, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'A is not looking, P is: the session is present on every server').toEqual({
      aTold: true,
      hub: null,
      leaf: null,
      slot: null,
      leafObsAway: [],
      pAway: [],
      hubPresence: 'present',
      leafPresence: 'present',
    });
  }, 120_000);

  it('16-2: a device that attaches on the leaf with a pre-away AWAY * leaves a present primary present everywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const mL = o.leafObs.allParsedLines.length;
    const { p, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf', '*');
    // P's own lines from before the device attached are not this case's.
    const mP = 0;
    await sleep(SETTLE);

    expect({
      ...(await views(o, X)),
      leafObsAway: awaysSince(o.leafObs, mL, X),
      pAway: awaysSince(p, mP, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'the attach changes nothing anyone sees').toEqual({
      hub: null,
      leaf: null,
      slot: null,
      leafObsAway: [],
      pAway: [],
      hubPresence: 'present',
      leafPresence: 'present',
    });
  }, 120_000);

  it('16-3: after the device\'s AWAY * the device leaves, and the primary is still present (it never sticks away)', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    a.send('AWAY *');
    await sleep(SETTLE);
    const duringAway = await views(o, X);

    a.send('QUIT :rp 16-3');
    a.close();
    bouncers.splice(bouncers.indexOf(a), 1);
    expect(await liveCount(p, 1), 'A left (live=1)').toBe(1);
    await sleep(SETTLE);

    expect({
      duringAway,
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'present while A was there and after it left').toEqual({
      duringAway: { hub: null, leaf: null, slot: null },
      after: { hub: null, leaf: null, slot: null },
      hubPresence: 'present',
      leafPresence: 'present',
    });
  }, 120_000);

  it('16-4: the primary away with its own text and the device AWAY *: the session is away with the primary\'s text', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);

    p.send('AWAY :gone');
    await sleep(1000);
    // A is looking: still present.
    const pOnly = await views(o, X);
    const mL = o.leafObs.allParsedLines.length;
    a.send('AWAY *');
    await sleep(SETTLE);

    expect({
      pOnly,
      after: await views(o, X),
      leafObsAway: awaysSince(o.leafObs, mL, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'away with "gone" on every server once nobody is looking').toEqual({
      pOnly: { hub: null, leaf: null, slot: null },
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      leafObsAway: ['gone'],
      hubPresence: 'away',
      leafPresence: 'away',
    });
  }, 120_000);

  it('16-5: the primary away and the device present: present everywhere (guard)', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    const mL = o.leafObs.allParsedLines.length;
    const mP = p.allParsedLines.length;
    p.send('AWAY :gone');
    const pTold = await gotNumeric(p, mP, '306', 5000);
    await sleep(SETTLE);

    expect({
      pTold,
      ...(await views(o, X)),
      leafObsAway: awaysSince(o.leafObs, mL, X),
    }, 'A is looking: present').toEqual({
      pTold: true,
      hub: null,
      leaf: null,
      slot: null,
      leafObsAway: [],
    });
  }, 120_000);

  it('16-6: the primary on the leaf, a device on the hub says AWAY *: present everywhere, the slot included', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'leaf', 'hub');
    await sleep(1000);
    const mA = a.allParsedLines.length;
    const mP = p.allParsedLines.length;
    const mL = o.leafObs.allParsedLines.length;
    a.send('AWAY *');
    const aTold = await gotNumeric(a, mA, '306', 5000);
    await sleep(SETTLE);

    expect({
      aTold,
      ...(await views(o, X)),
      leafObsAway: awaysSince(o.leafObs, mL, X),
      pAway: awaysSince(p, mP, X),
    }, 'A on the hub is not looking, P on the leaf is: present').toEqual({
      aTold: true,
      hub: null,
      leaf: null,
      slot: null,
      leafObsAway: [],
      pAway: [],
    });
  }, 120_000);

  it('16-7: primary AWAY *, the leaf device AWAY :brb, a hub device comes and goes: away with "brb"', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);

    p.send('AWAY *');
    await sleep(1000);
    a.send('AWAY :brb');
    await sleep(SETTLE);
    const beforeD = await views(o, X);

    const d = (await createSaslBouncerClient(account, password,
      { ...HUB, nick: uniqueNick('rpe'), extraCaps: ['draft/pre-away'] })).client;
    bouncers.push(d);
    expect(await liveCount(p, 3), 'D attached on the hub (live=3)').toBe(3);
    await sleep(SETTLE);
    const withD = await views(o, X);

    d.send('QUIT :rp 16-7');
    d.close();
    bouncers.splice(bouncers.indexOf(d), 1);
    expect(await liveCount(p, 2), 'D left (live=2)').toBe(2);
    await sleep(SETTLE);

    expect({
      beforeD,
      withD,
      afterD: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'A\'s own text is the session\'s once nobody else is looking').toEqual({
      beforeD: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      withD: { hub: null, leaf: null, slot: null },
      afterD: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      hubPresence: 'away',
      leafPresence: 'away',
    });
  }, 150_000);

  it('16-8: the leaf device AWAY :brb takes over when the primary quits; a hub device attaching with AWAY * shows "brb"', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    const mA = a.allParsedLines.length;
    a.send('AWAY :brb');
    expect(await gotNumeric(a, mA, '306', 5000), 'A told 306').toBe(true);
    await sleep(1000);

    // P leaves; A, the leaf's device, takes over the session's face.
    p.send('QUIT :rp 16-8');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let at: string | null = null;
    for (let i = 0; i < 20 && at !== LEAF_NAME; i++) {
      at = await whoisServer(o.hubOp, X);
      if (at !== LEAF_NAME) await sleep(300);
    }
    expect(at, 'A took over on the leaf').toBe(LEAF_NAME);
    await sleep(1000);
    // No recompute after a promote (user, 2026-11-07): the session was
    // present (P was looking), and the new face shows what P showed.
    const afterPromote = await views(o, X);
    expect(afterPromote, 'the promote changes nothing anyone sees').toEqual({ hub: null, leaf: null, slot: null });

    const n = await preAwayDevice(account, password, HUB, '*');
    bouncers.push(n);
    expect(await liveCount(a, 2), 'N attached on the hub (live=2)').toBe(2);
    await sleep(SETTLE);

    expect({
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'A\'s own "brb" is the session\'s once N, not looking, attaches').toEqual({
      after: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      hubPresence: 'away',
      leafPresence: 'away',
    });
  }, 150_000);

  it('16-d: a promote does not recompute: a present desktop quits, the AWAY * mobile takes over, the user stays present', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'hub');
    await sleep(1000);
    const mA = a.allParsedLines.length;
    a.send('AWAY *');
    expect(await gotNumeric(a, mA, '306', 5000), 'M told 306').toBe(true);
    await sleep(SETTLE);
    const before = await views(o, X);

    const mL = o.leafObs.allParsedLines.length;
    p.send('QUIT :rp 16-d');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(await liveCount(a, 1), 'M took over (live=1)').toBe(1);
    await sleep(SETTLE);

    expect({
      before,
      after: await views(o, X),
      leafObsAway: awaysSince(o.leafObs, mL, X),
      hubPresence: await presence(o.hubObs, X),
    }, 'the session\'s presence is the user\'s to change, not the promote\'s').toEqual({
      before: { hub: null, leaf: null, slot: null },
      after: { hub: null, leaf: null, slot: null },
      leafObsAway: [],
      hubPresence: 'present',
    });
  }, 120_000);
  /** Clients in `chan` with away-notify on the hub, the leaf and the slot,
   * to count the AWAY lines each server sends its own users.  A stock
   * server (the slot) tells its users of a local user's AWAY only, never a
   * remote one's (stock ms_away has no away-notify): its count would be
   * empty whatever happened, so it is never asserted -- the slot's state is
   * checked by WHOIS, and what reaches L's users is untested here. */
  async function chanObservers(chan: string): Promise<{ hubC: RawSocketClient; leafC: RawSocketClient; slotC: RawSocketClient }> {
    const hubC = await observer(HUB, ['away-notify'], chan);
    clients.push(hubC);
    const leafC = await observer(leafAddress(), ['away-notify'], chan);
    clients.push(leafC);
    const slotC = await observer({ host: SLOT.host, port: SLOT.port }, ['away-notify'], chan);
    clients.push(slotC);
    return { hubC, leafC, slotC };
  }

  it('16-e: an away session stays away through a cross-server promote: the new face shows "gone" everywhere, and nobody is sent an AWAY', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const marks = { hub: 0, leaf: 0 };
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf', '*', 'gone', () => {
      marks.hub = c.hubC.allParsedLines.length;
      marks.leaf = c.leafC.allParsedLines.length;
    });
    await sleep(SETTLE);
    const beforePromote = await views(o, X);

    // P leaves; A, the leaf's device (AWAY *), takes over the session's face.
    p.send('QUIT :rp 16-e');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let at: string | null = null;
    for (let i = 0; i < 20 && at !== LEAF_NAME; i++) {
      at = await whoisServer(o.hubOp, X);
      if (at !== LEAF_NAME) await sleep(300);
    }
    expect(at, 'A took over on the leaf').toBe(LEAF_NAME);
    expect(await liveCount(a, 1), 'A is the session (live=1)').toBe(1);
    await sleep(SETTLE);

    expect({
      beforePromote,
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'the promote changes nothing anyone sees').toEqual({
      beforePromote: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      hubPresence: 'away',
      leafPresence: 'away',
      hubAway: [],
      leafAway: [],
    });
  }, 150_000);

  it('16-e (one server): an away session stays away through a local promote, seen from the hub and the slot', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const marks = { hub: 0, leaf: 0 };
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'hub', '*', 'gone', () => {
      marks.hub = c.hubC.allParsedLines.length;
      marks.leaf = c.leafC.allParsedLines.length;
    });
    await sleep(SETTLE);
    const beforePromote = await views(o, X);

    p.send('QUIT :rp 16-e1');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(await liveCount(a, 1), 'A took over (live=1)').toBe(1);
    await sleep(SETTLE);

    expect({
      beforePromote,
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'the promote changes nothing anyone sees').toEqual({
      beforePromote: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      hubPresence: 'away',
      hubAway: [],
      leafAway: [],
    });
  }, 150_000);

  it('16-iii: a present device attaching on the leaf makes an away session present; when it leaves the text is back', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const X = uniqueNick('rp');
    const p = (await createSaslBouncerClient(account, password,
      { ...HUB, nick: X, extraCaps: ['draft/pre-away', 'message-tags'] })).client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const mP = p.allParsedLines.length;
    p.send('AWAY :gone');
    expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
    await sleep(SETTLE);
    const alone = await views(o, X);

    const mL = o.leafObs.allParsedLines.length;
    const d = (await createSaslBouncerClient(account, password,
      { ...leafAddress(), nick: uniqueNick('rpa'), extraCaps: ['draft/pre-away'] })).client;
    bouncers.push(d);
    expect(await liveCount(p, 2), 'D attached on the leaf (live=2)').toBe(2);
    await sleep(SETTLE);
    const withD = await views(o, X);

    d.send('QUIT :rp 16-iii');
    d.close();
    bouncers.splice(bouncers.indexOf(d), 1);
    expect(await liveCount(p, 1), 'D left (live=1)').toBe(1);
    await sleep(SETTLE);

    expect({
      alone,
      withD,
      afterD: await views(o, X),
      leafObsAway: awaysSince(o.leafObs, mL, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'present while D looks, "gone" again once it leaves').toEqual({
      alone: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      withD: { hub: null, leaf: null, slot: null },
      afterD: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      leafObsAway: ['', 'gone'],
      hubPresence: 'away',
      leafPresence: 'away',
    });
  }, 150_000);

  it('16-iv: a device changes its text while away (P AWAY *): every server shows the new text, the leaf observer sees each once', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    const mP = p.allParsedLines.length;
    p.send('AWAY *');
    expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
    await sleep(1000);

    const mL = o.leafObs.allParsedLines.length;
    a.send('AWAY :brb');
    await sleep(SETTLE);
    const brb = await views(o, X);
    a.send('AWAY :lunch');
    await sleep(SETTLE);

    expect({
      brb,
      lunch: await views(o, X),
      leafObsAway: awaysSince(o.leafObs, mL, X),
    }, 'A\'s new text replaces its old one everywhere, once').toEqual({
      brb: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      lunch: { hub: 'lunch', leaf: 'lunch', slot: 'lunch' },
      leafObsAway: ['brb', 'lunch'],
    });
  }, 150_000);
  it('B-1: a re-sent AWAY is a new event: P "gone", A "brb" (shows "brb"), P "gone" again shows "gone" everywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    const mL = o.leafObs.allParsedLines.length;
    p.send('AWAY :gone');
    await sleep(1000);
    a.send('AWAY :brb');
    await sleep(SETTLE);
    const brb = await views(o, X);
    p.send('AWAY :gone');
    await sleep(SETTLE);

    expect({
      brb,
      gone: await views(o, X),
      leafObsAway: awaysSince(o.leafObs, mL, X),
    }, 'the newest explicit AWAY shows').toEqual({
      brb: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      gone: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      leafObsAway: ['brb', 'gone'],
    });
  }, 150_000);

  it('B-2: the mirror: A "brb", P "gone" (shows "gone"), A "brb" again shows "brb" everywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    const mL = o.leafObs.allParsedLines.length;
    a.send('AWAY :brb');
    await sleep(1000);
    p.send('AWAY :gone');
    await sleep(SETTLE);
    const gone = await views(o, X);
    a.send('AWAY :brb');
    await sleep(SETTLE);

    expect({
      gone,
      brb: await views(o, X),
      leafObsAway: awaysSince(o.leafObs, mL, X),
    }, 'the newest explicit AWAY shows').toEqual({
      gone: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      brb: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      leafObsAway: ['gone', 'brb'],
    });
  }, 150_000);

  it('B-3: re-sending the text already shown sends no AWAY line anywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    p.send('AWAY :gone');
    await sleep(1000);
    a.send('AWAY *');
    await sleep(SETTLE);
    const before = await views(o, X);

    const marks = { hub: c.hubC.allParsedLines.length, leaf: c.leafC.allParsedLines.length,
      a: a.allParsedLines.length };
    const mP = p.allParsedLines.length;
    p.send('AWAY :gone');
    expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
    await sleep(SETTLE);

    expect({
      before,
      after: await views(o, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
      aAway: awaysSince(a, marks.a, X),
    }, 'nothing shown changed, so nothing is sent').toEqual({
      before: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      hubAway: [],
      leafAway: [],
      aAway: [],
    });
  }, 150_000);

  /* Split and relink (RUN_RESTART_TESTS=1, run alone): the hub SQUITs the
   * leaf; P stays on the hub, A on the leaf (where it takes over its side of
   * the session); the leaf links again and the two copies merge. */

  it('B-4: a text changed during a split shows after the relink (the newest event wins)', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    p.send('AWAY :gone');
    await sleep(1000);
    a.send('AWAY :brb');
    await sleep(SETTLE);
    const before = await views(o, X);

    await acrossASplit(o.hubOp, LEAF_NAME, async () => {
      const mA = a.allParsedLines.length;
      a.send('AWAY :lunch');
      await gotNumeric(a, mA, '306', 5000);
      await sleep(1000);
    });
    await sleep(SETTLE * 2);

    expect({
      before,
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'A\'s "lunch", set during the split, is the newest event').toEqual({
      before: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      after: { hub: 'lunch', leaf: 'lunch', slot: 'lunch' },
      hubPresence: 'away',
      leafPresence: 'away',
    });
  }, 240_000);

  it('B-5: the two sides showed different states during the split; they converge after the relink, one line per side', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(SETTLE);
    const marks = { hub: 0, leaf: 0 };
    let during = { hub: null as string | null, slot: null as string | null };

    await acrossASplit(o.hubOp, LEAF_NAME, async () => {
      p.send('AWAY :gone');
      await sleep(1000);
      a.send('AWAY :brb');
      await sleep(SETTLE);
      during = { hub: await whoisAway(o.hubObs, X), slot: await whoisAway(o.slot, X) };
      marks.hub = c.hubC.allParsedLines.length;
      marks.leaf = c.leafC.allParsedLines.length;
    });
    await sleep(SETTLE * 2);

    expect({
      during,
      after: await views(o, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'the newest event ("brb", on the leaf) wins on both sides, each told once at most').toEqual({
      during: { hub: 'gone', slot: 'gone' },
      after: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      hubAway: ['brb'],
      leafAway: [],
    });
  }, 240_000);

  it('B-6: nothing changed during the split: after the relink the text is the same and nobody is sent an AWAY', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    p.send('AWAY :gone');
    await sleep(1000);
    a.send('AWAY *');
    await sleep(SETTLE);
    const before = await views(o, X);
    const marks = { hub: c.hubC.allParsedLines.length, leaf: c.leafC.allParsedLines.length };

    await acrossASplit(o.hubOp, LEAF_NAME, async () => { await sleep(1000); });
    await sleep(SETTLE * 2);

    expect({
      before,
      after: await views(o, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'the relink restates a decision nobody needs told').toEqual({
      before: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      hubAway: [],
      leafAway: [],
    });
  }, 240_000);

  it('B-7: an away session stays away for the leaf\'s users after the leaf relinks (the holder restates it)', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const X = uniqueNick('rp');
    const p = (await createSaslBouncerClient(account, password,
      { ...HUB, nick: X, extraCaps: ['draft/pre-away', 'message-tags'] })).client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const mP = p.allParsedLines.length;
    p.send('AWAY :gone');
    expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
    await sleep(SETTLE);
    const before = await views(o, X);

    await acrossASplit(o.hubOp, LEAF_NAME, async () => { await sleep(1000); });
    await sleep(SETTLE * 2);

    expect({
      before,
      after: await views(o, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'the leaf learned P from the burst (no away in it) and then from the restatement').toEqual({
      before: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      leafPresence: 'away',
    });
  }, 240_000);
  it('B-8: a held session showing "gone"; the device revives saying AWAY (present) before registration: present everywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const X = uniqueNick('rp');
    const p = (await createSaslBouncerClient(account, password,
      { ...HUB, nick: X, extraCaps: ['draft/pre-away', 'message-tags'] })).client;
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const mP = p.allParsedLines.length;
    p.send('AWAY :gone');
    expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
    await sleep(SETTLE);
    disconnectAbruptly(p);
    await sleep(SETTLE);
    const held = await views(o, X);

    const r = await preAwayDevice(account, password, HUB, '');
    bouncers.push(r);
    const nick = r.allParsedLines.find(m => m.command === '001')?.params[0] ?? '';
    await sleep(SETTLE);

    expect({
      revivedAs: nick.toLowerCase(),
      held,
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'the reviving socket\'s declared present is an explicit action').toEqual({
      revivedAs: X.toLowerCase(),
      held: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      after: { hub: null, leaf: null, slot: null },
      hubPresence: 'present',
      leafPresence: 'present',
    });
  }, 150_000);

  it('B-5b: the holder\'s side had the newer event during the split; after the relink the far side never shows the old one first', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(SETTLE);
    const marks = { hub: 0, leaf: 0 };
    let during = { hub: null as string | null, slot: null as string | null };

    await acrossASplit(o.hubOp, LEAF_NAME, async () => {
      a.send('AWAY :gone');
      await sleep(1000);
      p.send('AWAY :brb');
      await sleep(SETTLE);
      during = { hub: await whoisAway(o.hubObs, X), slot: await whoisAway(o.slot, X) };
      marks.hub = c.hubC.allParsedLines.length;
      marks.leaf = c.leafC.allParsedLines.length;
    });
    await sleep(SETTLE * 2);

    expect({
      during,
      after: await views(o, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'the newest event ("brb") wins; no side is shown the pre-merge decision').toEqual({
      during: { hub: 'brb', slot: 'brb' },
      after: { hub: 'brb', leaf: 'brb', slot: 'brb' },
      hubAway: [],
      leafAway: ['brb'],
    });
  }, 240_000);

  it('B-5b (present): a present device on the losing side; after the relink nobody sees an away and back', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const { a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(SETTLE);
    const marks = { hub: 0, leaf: 0 };
    let during = { hub: null as string | null, slot: null as string | null };

    await acrossASplit(o.hubOp, LEAF_NAME, async () => {
      a.send('AWAY :gone');
      await sleep(SETTLE);
      during = { hub: await whoisAway(o.hubObs, X), slot: await whoisAway(o.slot, X) };
      marks.hub = c.hubC.allParsedLines.length;
      marks.leaf = c.leafC.allParsedLines.length;
    });
    await sleep(SETTLE * 2);

    expect({
      during,
      after: await views(o, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'P, looking, keeps the session present; only the leaf, which showed "gone", is told back').toEqual({
      during: { hub: null, slot: null },
      after: { hub: null, leaf: null, slot: null },
      hubAway: [],
      leafAway: [''],
    });
  }, 240_000);

  it('B-5c: a present extra device on the losing side; after the relink the hub, which showed present all along, sees no away and back', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const c = await chanObservers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    // D: a second device on the hub, present (it never says AWAY).
    const d = (await createSaslBouncerClient(account, password,
      { ...HUB, nick: uniqueNick('rpe'), extraCaps: ['draft/pre-away', 'message-tags'] })).client;
    bouncers.push(d);
    expect(await liveCount(p, 3), 'D attached on the hub (live=3)').toBe(3);
    await sleep(SETTLE);
    const marks = { hub: 0, leaf: 0 };
    let during = { hub: null as string | null, slot: null as string | null };

    // The leaf wins D.2 on the bed: the hub's P and D are its merge lines.
    await acrossASplit(o.hubOp, LEAF_NAME, async () => {
      a.send('AWAY :gone');
      await sleep(1000);
      p.send('AWAY :brb');
      await sleep(SETTLE);
      during = { hub: await whoisAway(o.hubObs, X), slot: await whoisAway(o.slot, X) };
      marks.hub = c.hubC.allParsedLines.length;
      marks.leaf = c.leafC.allParsedLines.length;
    });
    await sleep(SETTLE * 2);

    expect({
      during,
      after: await views(o, X),
      hubAway: awaysSince(c.hubC, marks.hub, X),
      leafAway: awaysSince(c.leafC, marks.leaf, X),
    }, 'D, looking, keeps the session present: the hub is told nothing, the leaf ("gone") is told back once').toEqual({
      during: { hub: null, slot: null },
      after: { hub: null, leaf: null, slot: null },
      hubAway: [],
      leafAway: [''],
    });
  }, 240_000);

  it('B-9: the hub keeps (a live primary beats a held ghost): P "gone" on the hub, A held on the leaf through the split; after the relink the leaf shows "gone"', async (ctx) => {
    if (!RUN_SPLIT) { ctx.skip(); return; }
    const { account, password } = await twoServers(ctx);
    const chan = uniqueChannel();
    const o = await observers(chan);
    const { p, a, X } = await session(account, password, o.hubOp, chan, 'hub', 'leaf');
    await sleep(1000);
    const mP = p.allParsedLines.length;
    p.send('AWAY :gone');
    expect(await gotNumeric(p, mP, '306', 5000), 'P told 306').toBe(true);
    await sleep(SETTLE);
    // A is looking: present.
    const before = await views(o, X);
    let during: string | null = 'unread';

    await acrossASplit(o.hubOp, LEAF_NAME, async () => {
      // The leaf took the session over with A; A drops, so the leaf holds
      // its ghost through the relink.
      disconnectAbruptly(a);
      bouncers.splice(bouncers.indexOf(a), 1);
      await sleep(SETTLE);
      during = await whoisAway(o.hubObs, X);
    });
    await sleep(SETTLE * 2);

    expect({
      before,
      during,
      face: await whoisServer(o.hubOp, X),
      after: await views(o, X),
      hubPresence: await presence(o.hubObs, X),
      leafPresence: await presence(o.leafObs, X),
    }, 'the hub\'s live P beat the leaf\'s held ghost; its "gone" is restated to the leaf').toEqual({
      before: { hub: null, leaf: null, slot: null },
      during: 'gone',
      face: HUB_NAME,
      after: { hub: 'gone', leaf: 'gone', slot: 'gone' },
      hubPresence: 'away',
      leafPresence: 'away',
    });
  }, 240_000);
});
