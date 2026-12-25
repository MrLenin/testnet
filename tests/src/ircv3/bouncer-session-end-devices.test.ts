import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  SLOT,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  whoisServer,
  closedOrKilled,
  linkPresent,
  parsedServerLines,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type IRCMessage,
} from '../helpers/index.js';
import { createOperClient } from '../helpers/x3-client';
import {
  createLeafOperClient,
  leafAddress,
  postWebhook,
  accountDisabledEvent,
} from '../helpers/webhook-post';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A session's end reaches every device of the session, on every server.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user's session has its primary
 * on the hub and a second device attached as its alias, on the leaf (or
 * on the hub). An alias has no nick of its own on the network: it shares
 * the primary's, and is out of the nick hash. Left connected with no
 * primary it is a zombie -- WHOIS, channels and KILL cannot see it, and
 * nothing ever ends it.
 *
 *  - The holder's session end (KILL, RESET, the hold turned off, an
 *    expiry) reaches a device on the other server: by its BX X, which now
 *    tells the device's socket why (an ERROR line, "Bouncer session
 *    ended") before it closes; or by its BS X, which now ends the
 *    session's devices there (they used to stay, with no session).
 *  - A device whose primary goes with no session end reaching it (after a
 *    deauth) is found by the orphan sweep within a few seconds and leaves
 *    with "Bouncer session ended". The hold turned off ends every device of
 *    the session at once, the holder's own too.
 *  - Bans and other enforcement end the whole session (user, 2026-10-27);
 *    connection faults hand it to another device (Excess Flood).
 *  - A promote that crosses its device's own exit (user, 2026-10-27:
 *    clean up and accept the loss): the device's server keeps the old
 *    face until the holder decides, which hands the session to another
 *    device (a BX P the device's server follows from the old face) or
 *    ends it (BS X): every fork server's users then see the user quit, and
 *    no phantom stays anywhere. The crossing is made deterministic two
 *    ways: by pausing the leaf's container (the hub's BX P is queued to
 *    the leaf first, the device's QUIT second, and the leaf's event loop
 *    handles the later-ready socket first -- engine_epoll walks its events
 *    from the end), and by delaying one direction of the server link
 *    (scripts/netem-link.sh), which also gives the mirrored shape (primary
 *    on the leaf, device on the hub, L behind the device's server) and
 *    the race of a holder's end with a device's attach still in flight.
 *
 * Every case asserts BOUNCER STATUS's counter recount on both servers (no
 * drift). The bed's multi profile also links hub2 (an older third fork
 * server) to the hub; the prod graph has two fork servers, and hub2
 * reconnects on its own every 30 s, so its container is stopped while this
 * file runs (started again at the end).
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const LEAF_CONTAINER = 'nefarious2';
const HUB_CONTAINER = 'nefarious';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NETEM = path.resolve(HERE, '../../../scripts/netem-link.sh');

/** Delay the packets `src` sends to `dst` by `ms` (scripts/netem-link.sh). */
function netemOn(ms: number, src = LEAF_CONTAINER, dst = HUB_CONTAINER): void {
  execFileSync(NETEM, ['on', String(ms), src, dst], { encoding: 'utf8' });
}

/** Clear every delay on both fork servers (never leave one behind). */
function netemOff(): void {
  for (const c of [LEAF_CONTAINER, HUB_CONTAINER]) {
    try { execFileSync(NETEM, ['off', c], { encoding: 'utf8' }); } catch { /* best effort */ }
  }
}

/** Unpause the leaf if a run left it paused. */
function leafUnpaused(): void {
  try {
    const paused = execFileSync('docker', ['inspect', '-f', '{{.State.Paused}}', LEAF_CONTAINER],
      { encoding: 'utf8' }).trim();
    if (paused === 'true') execFileSync('docker', ['unpause', LEAF_CONTAINER], { encoding: 'utf8' });
  } catch { /* best effort */ }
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

/** A plain client on `host`:`port` that joined `chan` (and let the JOIN reach the other servers). */
async function channelClient(chan: string, host = PRIMARY_SERVER.host, port = PRIMARY_SERVER.port): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('seo'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  await sleep(1500);
  return c;
}

function quitOf(lines: IRCMessage[], nick: string): IRCMessage | undefined {
  return lines.find(m => m.command === 'QUIT' && (m.source?.nick ?? '').toLowerCase() === nick.toLowerCase());
}

/** Whether `c` answers a PING within 8 s. */
async function answers(c: RawSocketClient, token: string): Promise<boolean> {
  c.send(`PING :${token}`);
  try {
    await c.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === token, 8000);
    return true;
  } catch {
    return false;
  }
}

/** `from` says `text` in `chan`; the nick `obs` saw it from, or null when it never arrived (8 s). */
async function heardFrom(from: RawSocketClient, obs: RawSocketClient, chan: string, text: string): Promise<string | null> {
  from.send(`PRIVMSG ${chan} :${text}`);
  try {
    const m = await obs.waitForParsedLine(
      p => p.command === 'PRIVMSG' && (p.params[p.params.length - 1] ?? p.trailing ?? '') === text, 8000);
    return m.source?.nick ?? '';
  } catch {
    return null;
  }
}

/** The ERROR line `c` got after line `mark`, waiting up to `ms`; '' when none came. */
async function errorLine(c: RawSocketClient, mark: number, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const e = c.allParsedLines.slice(mark).find(m => m.command === 'ERROR');
    if (e) return e.raw;
    if (Date.now() >= deadline) return '';
    await sleep(200);
  }
}

/** The lines of a server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: string, parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server that name `sessid`. */
async function sessionRows(op: RawSocketClient, sessid: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  return rows.filter(r => r.includes(sessid));
}

/** Send `BOUNCER <args>` from `c`; the NOTE/FAIL it got. */
async function bouncerCmd(c: RawSocketClient, args: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`BOUNCER ${args}`);
  const m = await c.waitForParsedLine(
    x => (x.command === 'NOTE' || x.command === 'FAIL') && x.params[0] === 'BOUNCER', 8000);
  return m.raw;
}

/** The "user@ip" an oper's WHOIS shows for `nick` (338, its real ident and IP). */
async function actualUserHost(op: RawSocketClient, nick: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`WHOIS ${nick} ${nick}`);
  const m = await op.waitForParsedLine(x => x.command === '338', 8000);
  op.clearRawBuffer();
  return m.params[2] ?? '';
}

describe('bouncer: a session\'s end reaches every device; bans end it, faults hand it on; a crossed promote leaves no phantom', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  const glines: string[] = [];
  let hub2Stopped = false;
  let leafPaused = false;

  beforeAll(() => {
    // A run that died mid-case may have left the leaf paused or a delay on a link.
    leafUnpaused();
    netemOff();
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
    if (leafPaused) {
      try { execFileSync('docker', ['unpause', LEAF_CONTAINER], { encoding: 'utf8' }); } catch { /* not paused */ }
      leafPaused = false;
    }
    netemOff();
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    if (leafPaused) {
      try { execFileSync('docker', ['unpause', LEAF_CONTAINER], { encoding: 'utf8' }); } catch { /* not paused */ }
      leafPaused = false;
    }
    netemOff();
    if (glines.length) {
      try {
        const o3 = await createOperClient();
        for (const g of glines) {
          try { await o3.ungline(g); } catch { /* gone */ }
        }
        o3.close();
      } catch { /* best effort */ }
      glines.length = 0;
    }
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
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('sec') });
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

  /** An oper on the hub, one on the leaf and one on the slot; hub2 is not linked. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; slotOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const { host, port } = leafAddress();
    const leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const slotOp = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotOp);
    return { hubOp, leafOp, slotOp };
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

  async function noDrift(hubOp: RawSocketClient, leafOp: RawSocketClient, when: string): Promise<void> {
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  /** P on the hub (hold on) in `chan`, A on the leaf as its alias. */
  async function hubPrimaryLeafDevice(account: string, password: string, hubOp: RawSocketClient,
    chan: string | null): Promise<{ p: RawSocketClient; a: RawSocketClient; X: string; sess: string; aNum: string }> {
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('se');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    if (chan) {
      p.send(`JOIN ${chan}`);
      await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    }
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('sa') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p, 2), 'A attached on the leaf (live=2)').toBe(2);
    const aNum = await aliasOn(hubOp, X, LEAF_NAME);
    expect(aNum, "A is the hub session's alias on the leaf").toMatch(NUMERIC);
    return { p, a, X, sess, aNum };
  }

  /** The session is gone everywhere: no X on the hub, the leaf or the slot, no record of `sess` on either fork server. */
  async function goneEverywhere(ops: { hubOp: RawSocketClient; leafOp: RawSocketClient; slotOp: RawSocketClient },
    X: string, sess: string, when: string): Promise<void> {
    expect(await whoisServer(ops.hubOp, X), `X is gone from the hub ${when}`).toBeNull();
    expect(await whoisServer(ops.leafOp, X), `X is gone from the leaf (no phantom) ${when}`).toBeNull();
    expect(await whoisServer(ops.slotOp, X), `X is gone from the slot ${when}`).toBeNull();
    expect(await sessionRows(ops.hubOp, sess), `the hub has no record of the session ${when}`).toEqual([]);
    expect(await sessionRows(ops.leafOp, sess), `the leaf has no record of the session ${when}`).toEqual([]);
  }

  it("an oper's KILL of the primary on the hub ends its device on the leaf, which is told why", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { a, X, sess } = await hubPrimaryLeafDevice(account, password, ops.hubOp, null);

    const mA = a.allParsedLines.length;
    ops.hubOp.send(`KILL ${X} :w3 t12a kill`);
    const err = await errorLine(a, mA, 8000);
    expect(err, "A, the leaf's device, got an ERROR naming the session's end").toMatch(/Bouncer session ended/);
    expect(await answers(a, 'se-kill-a'), 'A is gone').toBe(false);
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(1500);
    await goneEverywhere(ops, X, sess, 'after the KILL');
    await noDrift(ops.hubOp, ops.leafOp, 'after the KILL');
  }, 120_000);

  it('BOUNCER RESET on the hub ends its device on the leaf, which is told why', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { p, a, X, sess } = await hubPrimaryLeafDevice(account, password, ops.hubOp, null);

    const mA = a.allParsedLines.length;
    p.send(`BOUNCER RESET ${sess}`);
    const err = await errorLine(a, mA, 8000);
    expect(err, "A, the leaf's device, got an ERROR naming the session's end").toMatch(/Bouncer session ended/);
    expect(await answers(a, 'se-reset-a'), 'A is gone').toBe(false);
    bouncers.splice(bouncers.indexOf(a), 1);
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(1500);
    await goneEverywhere(ops, X, sess, 'after the RESET');
    await noDrift(ops.hubOp, ops.leafOp, 'after the RESET');
  }, 120_000);

  it('after a deauth on the hub the primary quits: its device on the leaf leaves within seconds, told why (no zombie)', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { p, a, X, sess } = await hubPrimaryLeafDevice(account, password, ops.hubOp, null);

    // The deauth (an account disable: connections stay, the session goes).
    expect(await postWebhook(accountDisabledEvent(account), 'nefarious')).toBe(200);
    await sleep(2500);
    expect(await sessionRows(ops.hubOp, sess), "the hub's record went with the account").toEqual([]);
    expect(await sessionRows(ops.leafOp, sess), "the leaf's record went with the account").toEqual([]);
    expect(await answers(a, 'se-deauth-a1'), 'A is still connected after the deauth').toBe(true);

    // P leaves: A has no primary and no session.
    const mA = a.allParsedLines.length;
    p.send('QUIT :w3 t12a after deauth');
    bouncers.splice(bouncers.indexOf(p), 1);
    const err = await errorLine(a, mA, 6000);
    expect(err, 'A got an ERROR naming the session\'s end within seconds').toMatch(/Bouncer session ended/);
    expect(await answers(a, 'se-deauth-a2'), 'A is gone').toBe(false);
    bouncers.splice(bouncers.indexOf(a), 1);
    expect(userLog(LEAF_CONTAINER, ['had no primary and its session', 'it leaves']).length,
      "the leaf's orphan sweep ended A").toBeGreaterThan(0);
    await goneEverywhere(ops, X, sess, 'after the quit');
    await noDrift(ops.hubOp, ops.leafOp, 'after the quit');
  }, 120_000);

  // The plan's case (P on the hub sets hold off, then QUITs: A gets ERROR
  // "Bouncer session ended" within 5 s), re-derived under the disconnect
  // rule: a QUIT now promotes a device whatever the preference, so the
  // session is ended by the hold-off itself. BOUNCER SET HOLD off ends it
  // at once, on the holder: every device with it -- its BS X ends the
  // leaf's device A, and the hub ends C, its own device (a device cannot
  // carry on outside a session); the primary carries on outside it.
  it("the plan's case: hold off ends the session -- every device at once, the hub's own too; the primary carries on", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const chan = uniqueChannel('w3se');
    const observer = await channelClient(chan);
    clients.push(observer);
    const { p, a, X, sess } = await hubPrimaryLeafDevice(account, password, ops.hubOp, chan);
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('sc') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(p, 3), 'C attached on the hub (live=3)').toBe(3);
    const cNum = await aliasOn(ops.hubOp, X, HUB_NAME);
    expect(cNum, "C is the hub session's local alias").toMatch(NUMERIC);

    const mA = a.allParsedLines.length;
    const mC = c.allParsedLines.length;
    expect(await bouncerCmd(p, 'SET HOLD off'), 'hold off').toMatch(/SETTINGS_UPDATED/);
    const errA = await errorLine(a, mA, 6000);
    expect(errA, "A, the leaf's device, got an ERROR naming the session's end").toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(a), 1);
    // The holder's own device ends with the session too.
    const errC = await errorLine(c, mC, 6000);
    expect(errC, "C, the hub's device, got an ERROR naming the session's end").toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(c), 1);
    expect(userLog('nefarious', [`session ${sess}`, cNum.slice(2), 'ends with it']).length,
      'the hub ended C with the session').toBeGreaterThan(0);
    // The primary carries on, outside the session.
    expect(await answers(p, 'se-plan-p1'), 'P answers').toBe(true);
    expect((await bouncerInfo(p))?.state, 'P is in no session').toBe('none');

    p.send('QUIT :w3 t12a plan');
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(1500);
    await goneEverywhere(ops, X, sess, 'after the quit');
    await noDrift(ops.hubOp, ops.leafOp, 'after the quit');
  }, 120_000);

  it('a G-line of the primary ends the whole session on both servers, with no phantom and no KILL', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    const { p, a, X, sess } = await hubPrimaryLeafDevice(account, password, ops.hubOp, null);
    const pNum = (await tryCheck(ops.hubOp, X))?.primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    // The bed's opers may not G-line (their class says so); X3 can, and
    // its G-line is network-wide. The mask is P's ident and IP; A, its
    // device, carries P's ident too, so the leaf may G-line it itself.
    const userHost = await actualUserHost(ops.hubOp, X);
    expect(userHost, "P's ident@ip").toMatch(/^[^@\s]+@\S+$/);

    const mP = p.allParsedLines.length;
    const mA = a.allParsedLines.length;
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    glines.push(userHost);
    const res = await o3.gline(userHost, '2m', 'w3 t12a gline');
    expect(res.lines.some(l => /G-line issued|added/i.test(l)),
      `X3 G-lined ${userHost}: ${res.lines.join(' | ')}`).toBe(true);

    expect(await errorLine(p, mP, 8000), 'P was G-lined, with the ban\'s reason')
      .toMatch(/G-lined \(<[^>]+> w3 t12a gline\)/);
    expect(await errorLine(a, mA, 8000), 'A, the leaf\'s device, was ended with it').toMatch(/ERROR/);
    bouncers.splice(bouncers.indexOf(p), 1);
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(2000);
    await goneEverywhere(ops, X, sess, 'after the G-line');
    // The primary left with a QUIT (the KILL way of ending a session, with
    // no FLAG_KILLED that would suppress the QUIT): the slot saw it go.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${reEscape(pNum)} Q `).test(l)).length,
      'the slot got a QUIT from P').toBeGreaterThan(0);
    expect(slotLines.filter(l => new RegExp(` D ${reEscape(pNum)} `).test(l)), 'no KILL of P reached the slot').toEqual([]);
    await noDrift(ops.hubOp, ops.leafOp, 'after the G-line');
  }, 120_000);

  it('an Excess Flood of the primary hands the session to its device on the hub, with no QUIT', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const chan = uniqueChannel('w3sf');
    const observer = await channelClient(chan);
    clients.push(observer);
    const X = uniqueNick('sf');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('sfc') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(p, 2), 'C attached on the hub (live=2)').toBe(2);
    const cNum = await aliasOn(ops.hubOp, X, HUB_NAME);
    expect(cNum, "C is the hub session's local alias").toMatch(NUMERIC);
    await sleep(1000);

    const mObs = observer.allParsedLines.length;
    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    // One line that does not end within 65536 bytes: "Excess Flood: line too
    // long", a fault of the connection.  A line that is merely over 512 bytes
    // is cut and answered 417 since nefarious 6271a3ad, and the client stays
    // (recvq-flood.test.ts has that case).
    p.send(`PRIVMSG ${chan} :${'x'.repeat(66_000)}`);
    expect(await errorLine(p, mP, 8000), 'P was dropped for the flood').toMatch(/Excess Flood/);
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(2000);

    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT: the session carries on').toBeUndefined();
    const st = await tryCheck(ops.hubOp, X);
    expect(st?.primary?.numeric, "C is the session's primary").toBe(cNum);
    expect(st?.primary?.server, 'on the hub').toBe(HUB_NAME);
    expect((await bouncerInfo(c))?.sessionId, 'under the session id').toBe(sess);
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(await answers(c, 'se-flood-c'), 'C answers').toBe(true);
    expect(await heardFrom(c, observer, chan, `se-flood-${cNum}`), 'the observer hears C as X').toBe(X);
    expect((await tryCheck(ops.leafOp, X))?.primary?.numeric, "the leaf's X is C").toBe(cNum);
    expect(userLog('nefarious', ['left (Excess Flood', `here took over session ${sess}`]).length,
      'the hub handed the session to C at the flood').toBeGreaterThan(0);
    await noDrift(ops.hubOp, ops.leafOp, 'after the flood');
  }, 120_000);

  /** Pause the leaf, run `during`, unpause it. */
  async function withLeafPaused(during: () => Promise<void>): Promise<void> {
    execFileSync('docker', ['pause', LEAF_CONTAINER], { encoding: 'utf8' });
    leafPaused = true;
    try {
      await during();
    } finally {
      execFileSync('docker', ['unpause', LEAF_CONTAINER], { encoding: 'utf8' });
      leafPaused = false;
    }
  }

  /** A plain client on `host`:`port` that MONITORs `nick` and was told it is online (730). */
  async function monitorWatcher(nick: string, host: string, port: number): Promise<RawSocketClient> {
    const c = await createRawSocketClient(host, port);
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('sem'));
    await c.waitForNumeric('001', 20_000);
    await sleep(300);
    c.send(`MONITOR + ${nick}`);
    await c.waitForParsedLine(m => m.command === '730', 8000);
    return c;
  }

  /** The last MONITOR verdict (730 online / 731 offline) `c` got for `nick` after line `mark`; '' when none. */
  function lastMonitor(c: RawSocketClient, mark: number, nick: string): string {
    const hits = c.allParsedLines.slice(mark).filter(m => (m.command === '730' || m.command === '731')
      && (m.params[m.params.length - 1] ?? '').toLowerCase().split(',')
        .some(t => t.split('!')[0] === nick.toLowerCase()));
    return hits.length ? hits[hits.length - 1].command : '';
  }

  it("a promote that crosses its device's exit: the session ends, every fork server's users see X quit, no phantom", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const chan = uniqueChannel('w3sy');
    const hubObs = await channelClient(chan);
    clients.push(hubObs);
    const leafObs = await channelClient(chan, leafHost, leafPort);
    clients.push(leafObs);
    const { p, a, X, sess, aNum } = await hubPrimaryLeafDevice(account, password, ops.hubOp, chan);
    const pNum = (await tryCheck(ops.hubOp, X))?.primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    await sleep(1000);

    // The leaf is paused: P's QUIT holds the session on the hub, which
    // promotes A at the next tick and queues the BX P to the leaf; then
    // A's QUIT reaches the leaf's socket. Unpaused, the leaf reads A's
    // QUIT first (an alias's exit: BX X) and the BX P after it.
    const mHub = hubObs.allParsedLines.length;
    const mLeaf = leafObs.allParsedLines.length;
    await withLeafPaused(async () => {
      p.send('QUIT :w3 t12a crossed');
      bouncers.splice(bouncers.indexOf(p), 1);
      await sleep(1500);
      a.send('QUIT :w3 t12a crossed device');
      bouncers.splice(bouncers.indexOf(a), 1);
      await sleep(800);
    });
    await sleep(4000);

    expect(quitOf(hubObs.allParsedLines.slice(mHub), X)?.raw ?? '', 'a hub user saw X quit')
      .toMatch(/Bouncer session ended/);
    expect(quitOf(leafObs.allParsedLines.slice(mLeaf), X)?.raw ?? '', 'a leaf user saw X quit')
      .toMatch(/Bouncer session ended/);
    await goneEverywhere(ops, X, sess, 'after the crossed promote');
    await noDrift(ops.hubOp, ops.leafOp, 'after the crossed promote');
    expect(userLog(LEAF_CONTAINER, [`names ${aNum} as the new face of ${pNum}`, 'already left here',
      "until the session's holder decides"]).length,
    'the promote crossed the device\'s exit; the leaf kept the old face for the holder').toBeGreaterThan(0);
    expect(userLog('nefarious', [`removes ${aNum}`, 'crossed the promote', 'the session ends']).length,
      'the hub ended the session').toBeGreaterThan(0);
  }, 120_000);

  it('a promote that crosses its device\'s exit, with another device on the leaf: that device takes over', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const chan = uniqueChannel('w3sx');
    const observer = await channelClient(chan);
    clients.push(observer);
    const leafObs = await channelClient(chan, leafHost, leafPort);
    clients.push(leafObs);
    const X = uniqueNick('sx');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    // B first, then A: the hub's promote picks the device with the latest
    // activity, which for a device on another server is when it attached.
    const rb = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('sxb') });
    const b = rb.client;
    bouncers.push(b);
    expect(await liveCount(p, 2), 'B attached on the leaf (live=2)').toBe(2);
    await sleep(2500);
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('sxa') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p, 3), 'A attached on the leaf (live=3)').toBe(3);
    const st0 = await tryCheck(ops.hubOp, X);
    const leafAliases = (st0?.aliases ?? []).filter(al => al.server === LEAF_NAME).map(al => al.numeric);
    expect(leafAliases.length, 'two devices on the leaf').toBe(2);
    const pNum = st0?.primary?.numeric ?? '';
    const bNum = leafAliases[0];
    const aNum = leafAliases[1];
    const watcher = await monitorWatcher(X, leafHost, leafPort);
    clients.push(watcher);
    await sleep(1000);

    const mB = b.allParsedLines.length;
    const mObs = observer.allParsedLines.length;
    const mLeaf = leafObs.allParsedLines.length;
    const mW = watcher.allParsedLines.length;
    await withLeafPaused(async () => {
      p.send('QUIT :w3 t12a crossed');
      bouncers.splice(bouncers.indexOf(p), 1);
      await sleep(1500);
      a.send('QUIT :w3 t12a crossed device');
      bouncers.splice(bouncers.indexOf(a), 1);
      await sleep(800);
    });
    await sleep(4000);

    expect(closedOrKilled(b, mB), 'B is not closed').toEqual([]);
    expect(await answers(b, 'se-cross-b'), 'B answers').toBe(true);
    const hubX = await tryCheck(ops.hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is B").toBe(bNum);
    expect(hubX?.primary?.server, 'on the leaf').toBe(LEAF_NAME);
    const leafX = await tryCheck(ops.leafOp, X);
    expect(leafX?.primary?.numeric, "the leaf's X is B").toBe(bNum);
    expect(await whoisServer(ops.slotOp, X), 'the slot has X on the leaf').toBe(LEAF_NAME);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT of X on the hub').toBeUndefined();
    expect(quitOf(leafObs.allParsedLines.slice(mLeaf), X)?.raw, 'no QUIT of X on the leaf').toBeUndefined();
    expect(lastMonitor(watcher, mW, X), 'a leaf MONITOR of X was never left offline').not.toBe('731');
    expect(await heardFrom(b, observer, chan, `se-cross-${bNum}`), 'the observer hears B as X').toBe(X);
    expect((await bouncerInfo(b))?.sessionId, 'under the session id').toBe(sess);
    await noDrift(ops.hubOp, ops.leafOp, 'after the crossed promote');
    expect(userLog(LEAF_CONTAINER, [`names ${aNum} as the new face of ${pNum}`, 'already left here',
      "until the session's holder decides"]).length,
    'the promote crossed A\'s exit; the leaf kept the old face for the holder').toBeGreaterThan(0);
    expect(userLog('nefarious', [`removes ${aNum}`, 'crossed the promote', 'takes over']).length,
      'the hub handed the session to another device').toBeGreaterThan(0);
  }, 120_000);

  // The R2 race (injected latency, leaf -> hub): the hub ends the session
  // while the BX C of a device that just attached on the leaf is still on
  // its way. The hub never learns that device; the leaf learns of the end
  // from the hub's BS X, which ends the device there and then.
  it("the holder ends the session while its new device's attach is still on its way: the device ends with it, never a zombie", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('sr');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    await sleep(1500);   // the leaf mirrors the session

    netemOn(2000);       // every line leaf -> hub now takes 2 s
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('sra') });
    const a = ra.client;
    bouncers.push(a);
    const mA = a.allParsedLines.length;
    // A attached on the leaf; its BX C has not reached the hub yet.
    expect((await tryCheck(ops.hubOp, X))?.aliases.length ?? 0, 'the hub does not know A yet').toBe(0);
    ops.hubOp.send(`BOUNCER ORESET ${account} ${sess}`);
    const err = await errorLine(a, mA, 8000);
    netemOff();
    await sleep(5000);
    bouncers.splice(bouncers.indexOf(p), 1);

    expect(err, 'A, the device whose attach was on its way, got an ERROR naming the session\'s end')
      .toMatch(/Bouncer session ended/);
    expect(await answers(a, 'se-race-a'), 'A is gone').toBe(false);
    bouncers.splice(bouncers.indexOf(a), 1);
    await goneEverywhere(ops, X, sess, 'after the end');
    await noDrift(ops.hubOp, ops.leafOp, 'after the end');
    const ended = userLog(LEAF_CONTAINER, [`ended ${account}'s session ${sess}`, 'here ends with it']);
    expect(ended.length, "the leaf ended A at the holder's BS X").toBeGreaterThan(0);
    const aNum = /its device (\S+) \(/.exec(ended[ended.length - 1])?.[1] ?? '';
    expect(aNum, "A's numeric, from that line").toMatch(NUMERIC);
    expect(userLog(LEAF_CONTAINER, [`alias ${aNum} `, 'it leaves']), 'not by the orphan sweep').toEqual([]);
  }, 120_000);

  /** The mirrored shape: P on the leaf (hold on) in `chan`, `devices` attached on the hub in order, `gap` ms apart. */
  async function leafPrimaryHubDevices(account: string, password: string, leafOp: RawSocketClient,
    chan: string, devices: number, gap: number): Promise<{ p: RawSocketClient; ds: RawSocketClient[]; X: string; sess: string; pNum: string; dNums: string[] }> {
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('sm');
    const rp = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const ds: RawSocketClient[] = [];
    for (let i = 0; i < devices; i++) {
      if (i) await sleep(gap);
      const r = await createSaslBouncerClient(account, password, { nick: uniqueNick('smd') });
      bouncers.push(r.client);
      ds.push(r.client);
      expect(await liveCount(p, i + 2), `device ${i + 1} attached on the hub`).toBe(i + 2);
    }
    const st = await tryCheck(leafOp, X);
    const pNum = st?.primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    const dNums = (st?.aliases ?? []).filter(al => al.server === HUB_NAME).map(al => al.numeric);
    expect(dNums.length, 'the devices on the hub').toBe(devices);
    return { p, ds, X, sess, pNum, dNums };
  }

  // The mirrored shape (injected latency, hub -> leaf): the leaf holds the
  // session, its device A is on the hub, and L hangs off the hub -- the
  // device's server. A's exit reaches the leaf 1.5 s late, after the
  // leaf's promote of A: the hub keeps the old face for the holder and
  // passes the BX P on to L (which renumbers its face to A); the leaf's
  // end (BS X) then retracts that face toward L, and both fork servers'
  // users see X quit.
  it('the mirrored shape: a crossed promote ends the session; L loses the face it was renumbered to, no phantom anywhere', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const chan = uniqueChannel('w3sm');
    const hubObs = await channelClient(chan);
    clients.push(hubObs);
    const leafObs = await channelClient(chan, leafHost, leafPort);
    clients.push(leafObs);
    const { p, ds, X, sess, pNum, dNums } = await leafPrimaryHubDevices(account, password, ops.leafOp, chan, 1, 0);
    const a = ds[0];
    const aNum = dNums[0];
    await sleep(1000);

    const sinceIso = new Date(Date.now() - 1000).toISOString();
    const mHub = hubObs.allParsedLines.length;
    const mLeaf = leafObs.allParsedLines.length;
    netemOn(1500, HUB_CONTAINER, LEAF_CONTAINER);
    a.send('QUIT :w3 t12a mirrored device');
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(300);
    p.send('QUIT :w3 t12a mirrored');
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(4000);
    netemOff();
    await sleep(2000);

    expect(quitOf(hubObs.allParsedLines.slice(mHub), X)?.raw ?? '', 'a hub user saw X quit')
      .toMatch(/Bouncer session ended/);
    expect(quitOf(leafObs.allParsedLines.slice(mLeaf), X)?.raw ?? '', 'a leaf user saw X quit')
      .toMatch(/Bouncer session ended/);
    await goneEverywhere(ops, X, sess, 'after the crossed promote');
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    const swap = slotLines.findIndex(l => new RegExp(` BX P ${reEscape(pNum)} ${reEscape(aNum)} `).test(l));
    const quit = slotLines.findIndex(l => new RegExp(`^(?:@\\S+ )?${reEscape(aNum)} Q `).test(l));
    expect(swap, `the slot renumbered P to A (BX P ${pNum} ${aNum})`).toBeGreaterThanOrEqual(0);
    expect(quit, `then lost A (${aNum} Q)`).toBeGreaterThan(swap);
    await noDrift(ops.hubOp, ops.leafOp, 'after the crossed promote');
    expect(userLog('nefarious', [`names ${aNum} as the new face of ${pNum}`, "until the session's holder decides"]).length,
      'the hub kept the old face for the holder').toBeGreaterThan(0);
    expect(userLog(LEAF_CONTAINER, [`removes ${aNum}`, 'crossed the promote', 'the session ends']).length,
      'the leaf ended the session').toBeGreaterThan(0);
  }, 120_000);

  it('the mirrored shape with a second device on the hub: it takes over, and L renumbers its face to it', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const chan = uniqueChannel('w3sn');
    const hubObs = await channelClient(chan);
    clients.push(hubObs);
    const leafObs = await channelClient(chan, leafHost, leafPort);
    clients.push(leafObs);
    // B first, then A: the leaf's promote picks the latest attach.
    const { p, ds, X, sess, pNum, dNums } = await leafPrimaryHubDevices(account, password, ops.leafOp, chan, 2, 2500);
    const [b, a] = ds;
    const [bNum, aNum] = dNums;
    const watcher = await monitorWatcher(X, PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    clients.push(watcher);
    await sleep(1000);

    const sinceIso = new Date(Date.now() - 1000).toISOString();
    const mB = b.allParsedLines.length;
    const mHub = hubObs.allParsedLines.length;
    const mLeaf = leafObs.allParsedLines.length;
    const mW = watcher.allParsedLines.length;
    netemOn(1500, HUB_CONTAINER, LEAF_CONTAINER);
    a.send('QUIT :w3 t12a mirrored device');
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(300);
    p.send('QUIT :w3 t12a mirrored');
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(4000);
    netemOff();
    await sleep(2000);

    expect(closedOrKilled(b, mB), 'B is not closed').toEqual([]);
    expect(await answers(b, 'se-mirror-b'), 'B answers').toBe(true);
    const hubX = await tryCheck(ops.hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is B").toBe(bNum);
    expect(hubX?.primary?.server, 'on the hub').toBe(HUB_NAME);
    expect((await tryCheck(ops.leafOp, X))?.primary?.numeric, "the leaf's X is B").toBe(bNum);
    expect(await whoisServer(ops.slotOp, X), 'the slot has X on the hub').toBe(HUB_NAME);
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    const swap1 = slotLines.findIndex(l => new RegExp(` BX P ${reEscape(pNum)} ${reEscape(aNum)} `).test(l));
    const swap2 = slotLines.findIndex(l => new RegExp(` BX P ${reEscape(aNum)} ${reEscape(bNum)} `).test(l));
    expect(swap1, `the slot renumbered P to A (BX P ${pNum} ${aNum})`).toBeGreaterThanOrEqual(0);
    expect(swap2, `then A to B (BX P ${aNum} ${bNum})`).toBeGreaterThan(swap1);
    expect(quitOf(hubObs.allParsedLines.slice(mHub), X)?.raw, 'no QUIT of X on the hub').toBeUndefined();
    expect(quitOf(leafObs.allParsedLines.slice(mLeaf), X)?.raw, 'no QUIT of X on the leaf').toBeUndefined();
    expect(lastMonitor(watcher, mW, X), 'a hub MONITOR of X was never left offline').not.toBe('731');
    expect(await heardFrom(b, leafObs, chan, `se-mirror-${bNum}`), 'a leaf user hears B as X').toBe(X);
    expect((await bouncerInfo(b))?.sessionId, 'under the session id').toBe(sess);
    await noDrift(ops.hubOp, ops.leafOp, 'after the crossed promote');
    expect(userLog(LEAF_CONTAINER, [`removes ${aNum}`, 'crossed the promote', 'takes over']).length,
      'the leaf handed the session to B').toBeGreaterThan(0);
  }, 120_000);

  // N1 (injected latency, hub -> leaf; the mirrored shape): the hub has
  // kept the old face P for the holder (the leaf) and noted the face A its
  // legacy links were renumbered to, when the leaf splits off inside the
  // window. The hub's split promote hands the session to B, its own
  // device: its BX P must renumber L from the noted face A (L knows no P
  // any more), and the noted state must go with it, or the backstop would
  // end the live session 10 s later.
  it('the mirrored shape, split inside the window: the split promote renumbers L from the noted face, and the live session outlasts the backstop', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const chan = uniqueChannel('w3ss');
    const hubObs = await channelClient(chan);
    clients.push(hubObs);
    // B first, then A: the leaf's promote picks the latest attach.
    const { p, ds, X, sess, pNum, dNums } = await leafPrimaryHubDevices(account, password, ops.leafOp, chan, 2, 2500);
    const [b, a] = ds;
    const [bNum, aNum] = dNums;
    await sleep(1000);

    const sinceIso = new Date(Date.now() - 1000).toISOString();
    const mB = b.allParsedLines.length;
    const mHub = hubObs.allParsedLines.length;
    netemOn(1500, HUB_CONTAINER, LEAF_CONTAINER);
    a.send('QUIT :w3 t12a split device');
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(300);
    p.send('QUIT :w3 t12a split');
    bouncers.splice(bouncers.indexOf(p), 1);
    // The leaf promoted A; its BX P reached the hub, which keeps P. A's exit
    // reaches the leaf only at +1.5 s: the leaf splits off before then.
    await sleep(500);
    ops.hubOp.send(`SQUIT ${LEAF_NAME} :w3 t12a split inside the window`);
    await sleep(1500);
    netemOff();
    await sleep(11_000);   // past the backstop (10 s)

    expect(closedOrKilled(b, mB), 'B is not closed').toEqual([]);
    expect(await answers(b, 'se-split-b'), 'B answers').toBe(true);
    const hubX = await tryCheck(ops.hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is B").toBe(bNum);
    expect(await sessionRows(ops.hubOp, sess), "the hub's record of the session lives on").toHaveLength(1);
    expect(quitOf(hubObs.allParsedLines.slice(mHub), X)?.raw, 'no QUIT of X on the hub').toBeUndefined();
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    const swap1 = slotLines.findIndex(l => new RegExp(` BX P ${reEscape(pNum)} ${reEscape(aNum)} `).test(l));
    const swap2 = slotLines.findIndex(l => new RegExp(` BX P ${reEscape(aNum)} ${reEscape(bNum)} `).test(l));
    expect(swap1, `the slot renumbered P to A (BX P ${pNum} ${aNum})`).toBeGreaterThanOrEqual(0);
    expect(swap2, `then, at the split, A to B (BX P ${aNum} ${bNum})`).toBeGreaterThan(swap1);
    expect(await whoisServer(ops.slotOp, X), 'the slot has X on the hub').toBe(HUB_NAME);
    expect(await recountDrift(ops.hubOp), "the hub's recount").toEqual(NO_DRIFT);
    expect(userLog('nefarious', [`names ${aNum} as the new face of ${pNum}`, "until the session's holder decides"]).length,
      'the split came inside the window: the hub kept the old face').toBeGreaterThan(0);
    expect(userLog('nefarious', ['did not decide within', sess]), 'the backstop did not end the live session').toEqual([]);

    // The leaf comes back: one face, no drift.
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
    await sleep(5000);
    expect(await answers(b, 'se-split-b2'), 'B answers after the relink').toBe(true);
    expect(await whoisServer(ops.slotOp, X), 'the slot still has X on the hub').toBe(HUB_NAME);
    await noDrift(ops.hubOp, ops.leafOp, 'after the relink');
  }, 150_000);

  // The backstop (injected latency, leaf -> hub 12 s, longer than its
  // 10 s): the leaf keeps the old face for the hub, which decides only
  // when A's exit reaches it 12 s later. The leaf ends its copy itself
  // at 10 s -- what a holder that never decides (an older build) gets --
  // and the hub's end follows: both servers' users see X quit once.
  it("a crossed promote whose holder decides only after 12 s: the device's server ends its copy at 10 s, both servers' users see X quit", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const chan = uniqueChannel('w3sb');
    const hubObs = await channelClient(chan);
    clients.push(hubObs);
    const leafObs = await channelClient(chan, leafHost, leafPort);
    clients.push(leafObs);
    const { p, a, X, sess, aNum } = await hubPrimaryLeafDevice(account, password, ops.hubOp, chan);
    const pNum = (await tryCheck(ops.hubOp, X))?.primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    await sleep(1000);

    const mHub = hubObs.allParsedLines.length;
    const mLeaf = leafObs.allParsedLines.length;
    netemOn(12_000);   // leaf -> hub
    a.send('QUIT :w3 t12a backstop device');
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(300);
    p.send('QUIT :w3 t12a backstop');
    bouncers.splice(bouncers.indexOf(p), 1);
    await sleep(11_500);   // the leaf's backstop (10 s after it kept the old face)
    expect(userLog(LEAF_CONTAINER, [`names ${aNum} as the new face of ${pNum}`, "until the session's holder decides"]).length,
      'the leaf kept the old face for the holder').toBeGreaterThan(0);
    expect(userLog(LEAF_CONTAINER, [`session ${sess}: its holder did not decide within`]).length,
      "the leaf's backstop ended its copy").toBeGreaterThan(0);
    expect(quitOf(leafObs.allParsedLines.slice(mLeaf), X)?.raw ?? '', 'a leaf user saw X quit')
      .toMatch(/Bouncer session ended/);
    await sleep(3500);     // A's exit reaches the hub at 12 s or later: the hub ends the session
    netemOff();
    // Under a 12 s one-way delay the leaf's TCP backs off its
    // retransmissions, so A's exit can reach the hub well after 12 s: wait.
    let hubQuit = '';
    for (let i = 0; i < 40 && !hubQuit; i++) {
      hubQuit = quitOf(hubObs.allParsedLines.slice(mHub), X)?.raw ?? '';
      if (!hubQuit) await sleep(1000);
    }
    await sleep(2000);

    expect(hubQuit, 'a hub user saw X quit').toMatch(/Bouncer session ended/);
    expect(leafObs.allParsedLines.slice(mLeaf).filter(m => m.command === 'QUIT'
      && (m.source?.nick ?? '').toLowerCase() === X.toLowerCase()), 'the leaf user saw X quit once').toHaveLength(1);
    await goneEverywhere(ops, X, sess, 'after the hub ended it too');
    await noDrift(ops.hubOp, ops.leafOp, 'after the end');
  }, 180_000);
});
