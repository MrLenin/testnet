import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync, ChildProcess } from 'node:child_process';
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
  disconnectAbruptly,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  SLOT,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  slotUp,
  whoisServer,
  closedOrKilled,
  linkPresent,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
  type IRCMessage,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { WebSocketTestClient } from '../helpers/websocket-client';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A session primary's dead socket promotes a live device like a clean QUIT
 * does, and a QUIT promotes whatever the hold preference (D3; W3-I, user
 * 2026-10-24).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user's session has its primary
 * on the hub and a second device attached as its alias, on the hub or on
 * the leaf. Every way the primary goes -- a QUIT, a socket that died (EOF,
 * a read error, a sendQ overflow), a ping timeout or a WebSocket close --
 * goes through one
 * rule (bounce_promote_or_hold):
 *  - a live device on the same server takes over at once (BX P); the old
 *    primary's channels are left silently, so nobody sees a QUIT;
 *  - else one on another server takes over at the next tick, after a
 *    hold (a BX X for it that the server has already read is seen first;
 *    one still on the wire can cross the BX P -- narrowed, not closed);
 *  - only with no device does the hold preference decide: hold, or exit.
 *
 * Before the fix a dead socket (EOF, sendQ overflow) held the session even
 * with a live device -- a held ghost whose device was left with a ghost
 * for a primary, for the whole hold -- while a clean QUIT promoted it; and
 * with hold off a QUIT exited the primary and left its device in the
 * session without a primary (an alias no WHOIS or channel saw).
 *
 * A hold keeps the comment the exit would have used ("Quit: <text>" after
 * the channel rules), never the raw QUIT text: a hold that ends with
 * nothing to take over leaves with it.
 *
 * The sendQ overflow is acted on at check_pings' next sweep (the class
 * ping interval, 90 s on the bed), so those cases wait up to two minutes.
 * The ping-timeout case waits out two ping intervals and runs only with
 * RUN_PING_TIMEOUT_TESTS=1.
 * The hold preference is turned off per session (BOUNCER SET SESSION <id>
 * HOLD off): turning the account's hold off ends the session at once.
 *
 * Every case asserts BOUNCER STATUS's counter recount on both servers (no
 * drift). The bed's multi profile also links hub2 (an older third fork
 * server) to the hub; the prod graph has two fork servers, and hub2
 * reconnects on its own every 30 s, so its container is stopped while this
 * file runs (started again at the end).
 */

/** The ping-timeout case waits out two ping intervals (~3-4 min): opt in. */
const RUN_PING_TIMEOUT = process.env.RUN_PING_TIMEOUT_TESTS === '1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STALL = path.resolve(HERE, '../helpers/stall_reader.py');
const HUB2_NAME = 'hub2.fractalrealities.net';
/** A TLS client port of the hub that takes WebSocket connections (6697
 * autodetects them; the dedicated 8443 is not published on the bed). */
const WS_PORT = parseInt(process.env.WS_PORT ?? '6697', 10);
/** hub2's container. */
const HUB2_CONTAINER = 'nefarious3';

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

/** CHECK -b's "Session state" line of a CHECK reading ('' when none). */
function stateOf(st: CheckBouncerState | null): string {
  return st?.rawLines.find(l => /Session state::/.test(l)) ?? '';
}

/** A plain client on `host`:`port` that joined `chan` (and let the JOIN reach the other servers). */
async function channelClient(chan: string, host = PRIMARY_SERVER.host, port = PRIMARY_SERVER.port): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('dpo'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  await sleep(1500);
  return c;
}

/** Start a client that logs in (hold on), joins `channels` and then stops reading. */
function stallReader(nick: string, channels: string, account: string, password: string):
  Promise<{ proc: ChildProcess; nick: string }> {
  const args = [STALL, PRIMARY_SERVER.host, String(PRIMARY_SERVER.port), '4096',
    nick, 'A Real Name', channels, account, password];
  const proc = spawn('python3', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`stall reader not ready: ${out}`)), 20_000);
    proc.stdout!.on('data', d => {
      out += d.toString();
      const m = /READY (\S+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ proc, nick: m[1] }); }
    });
    proc.on('exit', code => { clearTimeout(timer); reject(new Error(`stall reader exited ${code}: ${out}`)); });
  });
}

/** The flooder joins `chan` first (its op) and sets +P: the flood is not stored in chathistory. */
async function flooderClient(chan: string): Promise<RawSocketClient> {
  const c = await channelClient(chan);
  c.send(`MODE ${chan} +P`);
  await c.waitForParsedLine(m => m.command === 'MODE' && m.params[0] === chan
    && /\+[^-]*P/.test(m.params[1] ?? ''), 5000);
  return c;
}

/** Flood `chan` from `c`: enough to overflow a 160000-byte sendQ behind a 4 KB receive window and the kernel's send buffer. */
async function flood(c: RawSocketClient, chan: string, lines = 16000): Promise<void> {
  const text = 'x'.repeat(300);
  for (let i = 0; i < lines; i++) {
    c.send(`PRIVMSG ${chan} :${i} ${text}`);
    if (i % 2000 === 1999)
      await sleep(300);
  }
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

/** The lines of the hub's user log (ircd-user.log) that contain every one of `parts`. */
function hubUserLog(parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', 'nefarious', 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** Send `BOUNCER <args>` from `c`; the NOTE/FAIL it got. */
async function bouncerCmd(c: RawSocketClient, args: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`BOUNCER ${args}`);
  const m = await c.waitForParsedLine(
    x => (x.command === 'NOTE' || x.command === 'FAIL') && x.params[0] === 'BOUNCER', 8000);
  return m.raw;
}

describe('bouncer: a dead socket promotes like a clean QUIT; a QUIT promotes with hold off too', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const procs: ChildProcess[] = [];
  const sockets: WebSocketTestClient[] = [];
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
    for (const p of procs) { try { p.stdin!.end(); p.kill(); } catch { /* gone */ } }
    procs.length = 0;
    for (const w of sockets) { try { w.disconnect(); } catch { /* gone */ } }
    sockets.length = 0;
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await sleep(1000);
    // Leave the pool account with no session on either server (a run
    // without the fix leaves a held ghost behind).
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('dpc') });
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

  /** An oper on the hub and one on the leaf; hub2 is not linked. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const { host, port } = leafAddress();
    const leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    return { hubOp, leafOp };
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

  /** The numeric of `nick`'s alias on `server`, as the hub's CHECK lists it. */
  async function aliasOn(hubOp: RawSocketClient, nick: string, server: string): Promise<string> {
    const st = await tryCheck(hubOp, nick);
    return st?.aliases.find(al => al.server === server)?.numeric ?? '';
  }

  /** Poll `op`'s CHECK of `nick` (every 2 s, `tries` times) until its
   * primary is `numeric`, or it reads HOLDING, or `quit()` saw a QUIT; the
   * last reading. */
  async function untilPromotedOrHeld(op: RawSocketClient, nick: string, numeric: string, tries: number,
    quit: () => boolean): Promise<CheckBouncerState | null> {
    let st: CheckBouncerState | null = null;
    for (let i = 0; i < tries; i++) {
      await sleep(2000);
      if (quit()) break;
      try {
        st = await tryCheck(op, nick);
      } catch {
        continue; // no answer in time (a purge stall): ask again
      }
      if (st?.primary?.numeric === numeric || /HOLDING/.test(stateOf(st))) break;
    }
    return st;
  }

  async function noDrift(hubOp: RawSocketClient, leafOp: RawSocketClient, when: string): Promise<void> {
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  it('a primary whose socket dies by sendQ overflow hands the session to its device on the same server', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    // The flood goes to one channel; the observer shares only a quiet one
    // with the session, so it sees a QUIT without taking the flood.
    const chan = uniqueChannel('w3dp');
    const quiet = uniqueChannel('w3dq');
    const observer = await channelClient(quiet);
    clients.push(observer);
    const flooder = await flooderClient(chan);
    clients.push(flooder);

    // P on the hub (hold on), in both channels, then stops reading; A2
    // attaches on the hub as its alias.
    const { proc, nick: X } = await stallReader(uniqueNick('dpv'), `${chan},${quiet}`, account, password);
    procs.push(proc);
    await sleep(500);
    const r2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('dpa') });
    const a2 = r2.client;
    bouncers.push(a2);
    expect(await liveCount(a2, 2), "A2 attached to P's session (live=2)").toBe(2);
    const sess = (await bouncerInfo(a2))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const a2Num = await aliasOn(hubOp, X, HUB_NAME);
    expect(a2Num, "A2 is the hub session's local alias").toMatch(NUMERIC);
    const pNum = (await tryCheck(hubOp, X))?.primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);

    const mObs = observer.allParsedLines.length;
    const mA2 = a2.allParsedLines.length;
    await flood(flooder, chan);
    // P's sendQ overflows; check_pings acts on the dead socket at its next sweep.
    const st = await untilPromotedOrHeld(hubOp, X, a2Num, 60,
      () => quitOf(observer.allParsedLines.slice(mObs), X) !== undefined);

    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT: the session carries on').toBeUndefined();
    expect(stateOf(st), 'the session is live, not held').toMatch(/ACTIVE/);
    expect(st?.primary?.numeric, "A2 is the session's primary").toBe(a2Num);
    expect(st?.primary?.server, 'on the hub').toBe(HUB_NAME);
    expect(st?.aliases.map(al => al.numeric) ?? [], 'P is gone from the roster').not.toContain(pNum);
    expect((await bouncerInfo(a2))?.sessionId, 'under the session id').toBe(sess);
    expect(closedOrKilled(a2, mA2), 'A2 is not closed').toEqual([]);
    expect(await answers(a2, 'dp-a2'), 'A2 answers').toBe(true);
    expect(await heardFrom(a2, observer, quiet, `dp-a2-${a2Num}`), 'the observer hears A2 as X').toBe(X);
    // The leaf follows the BX P.
    expect((await tryCheck(leafOp, X))?.primary?.numeric, "the leaf's X is A2").toBe(a2Num);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 300_000);

  it('a primary whose socket dies by sendQ overflow hands the session to its device on the other server', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const chan = uniqueChannel('w3dr');
    const quiet = uniqueChannel('w3ds');
    const observer = await channelClient(quiet);
    clients.push(observer);
    const flooder = await flooderClient(chan);
    clients.push(flooder);

    // P on the hub (hold on), then stops reading; A2 attaches on the leaf.
    const { proc, nick: X } = await stallReader(uniqueNick('drv'), `${chan},${quiet}`, account, password);
    procs.push(proc);
    await sleep(500);
    const r2 = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('dra') });
    const a2 = r2.client;
    bouncers.push(a2);
    expect(await liveCount(a2, 2), "A2 attached to P's session on the leaf (live=2)").toBe(2);
    const sess = (await bouncerInfo(a2))?.sessionId ?? '';
    const a2Num = await aliasOn(hubOp, X, LEAF_NAME);
    expect(a2Num, "A2 is the hub session's alias on the leaf").toMatch(NUMERIC);

    const mObs = observer.allParsedLines.length;
    const mA2 = a2.allParsedLines.length;
    await flood(flooder, chan);
    // The dead socket is acted on at check_pings' next sweep: the hub
    // holds for one tick at most, then promotes A2 (BX P), as after a QUIT.
    const st = await untilPromotedOrHeld(leafOp, X, a2Num, 60,
      () => quitOf(observer.allParsedLines.slice(mObs), X) !== undefined);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT: the session carries on').toBeUndefined();
    expect(st?.primary?.numeric, "the leaf's X is A2").toBe(a2Num);
    expect(st?.primary?.server, "the session's primary is on the leaf").toBe(LEAF_NAME);
    // ... and stays there.
    await sleep(5000);
    const leafAfter = await tryCheck(leafOp, X);
    expect(leafAfter?.primary?.server, 'it stays on the leaf').toBe(LEAF_NAME);
    expect(stateOf(leafAfter), "the leaf's record is live").toMatch(/ACTIVE/);
    const hubAfter = await tryCheck(hubOp, X);
    expect(hubAfter?.primary?.numeric, "the hub's X is A2").toBe(a2Num);
    expect(stateOf(hubAfter), "the hub's record is live, not held").toMatch(/ACTIVE/);
    expect((await bouncerInfo(a2))?.sessionId, 'under the session id').toBe(sess);
    expect(closedOrKilled(a2, mA2), 'A2 is not closed').toEqual([]);
    expect(await answers(a2, 'dr-a2'), 'A2 answers').toBe(true);
    expect(await heardFrom(a2, observer, quiet, `dr-a2-${a2Num}`), 'the hub observer hears A2 as X').toBe(X);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 300_000);

  it('a primary with hold off QUITs: its device on the other server takes the session', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('dq');
    const chan = uniqueChannel('w3dt');
    const slotObs = (await slotUp()) ? await ircOper(SLOT.host, SLOT.port) : null;
    if (slotObs) clients.push(slotObs);

    // P on the hub (hold on, so a session), in the channel; A on the leaf.
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const observer = await channelClient(chan);
    clients.push(observer);
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('dqa') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p, 2), 'A attached on the leaf (live=2)').toBe(2);
    const aNum = await aliasOn(hubOp, X, LEAF_NAME);
    expect(aNum, "A is the session's alias on the leaf").toMatch(NUMERIC);

    // The session's hold preference is off: a QUIT with no device to take
    // over would end it.
    expect(await bouncerCmd(p, `SET SESSION ${sess} HOLD off`), 'hold off for the session')
      .toMatch(/SETTINGS_UPDATED/);
    const mObs = observer.allParsedLines.length;
    const mA = a.allParsedLines.length;
    p.send('QUIT :hold-off quit');
    bouncers.splice(bouncers.indexOf(p), 1);

    // A takes the session (the deferred promote at the next tick).
    const st = await untilPromotedOrHeld(leafOp, X, aNum, 8, () => false);
    expect(st?.primary?.numeric, "the leaf's X is A").toBe(aNum);
    expect(st?.primary?.server, 'on the leaf').toBe(LEAF_NAME);
    expect(stateOf(st), "the leaf's record is live").toMatch(/ACTIVE/);
    const hubX = await tryCheck(hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is A").toBe(aNum);
    expect(stateOf(hubX), "the hub's record is live").toMatch(/ACTIVE/);
    expect((await bouncerInfo(a))?.sessionId, 'under the session id').toBe(sess);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT of X in the channel').toBeUndefined();
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await heardFrom(a, observer, chan, `dq-a-${aNum}`), 'the channel hears A as X').toBe(X);
    if (slotObs) expect.soft(await whoisServer(slotObs, X), 'the slot places X on the leaf').toBe(LEAF_NAME);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 240_000);

  it("a primary's dropped TCP socket hands the session to its device on the other server", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('de');
    const chan = uniqueChannel('w3de');

    // P on the hub (hold on), in the channel; A on the leaf.
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const observer = await channelClient(chan);
    clients.push(observer);
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('dea') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p, 2), 'A attached on the leaf (live=2)').toBe(2);
    const aNum = await aliasOn(hubOp, X, LEAF_NAME);
    expect(aNum, "A is the session's alias on the leaf").toMatch(NUMERIC);

    // P's socket drops (no QUIT): the hub reads EOF.
    const mObs = observer.allParsedLines.length;
    const mA = a.allParsedLines.length;
    disconnectAbruptly(p);
    bouncers.splice(bouncers.indexOf(p), 1);

    const st = await untilPromotedOrHeld(leafOp, X, aNum, 8, () => false);
    expect(st?.primary?.numeric, "the leaf's X is A").toBe(aNum);
    expect(st?.primary?.server, 'on the leaf').toBe(LEAF_NAME);
    await sleep(3000);
    const hubX = await tryCheck(hubOp, X);
    expect(hubX?.primary?.numeric, "the hub's X is A").toBe(aNum);
    expect(stateOf(hubX), "the hub's record is live, not held").toMatch(/ACTIVE/);
    expect((await bouncerInfo(a))?.sessionId, 'under the session id').toBe(sess);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT of X in the channel').toBeUndefined();
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await heardFrom(a, observer, chan, `de-a-${aNum}`), 'the channel hears A as X').toBe(X);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 240_000);

  it("a primary with hold off whose socket drops hands the session to its device on the same server", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('dl');
    const chan = uniqueChannel('w3dl');

    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const observer = await channelClient(chan);
    clients.push(observer);
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('dlc') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(p, 2), 'C attached on the hub (live=2)').toBe(2);
    const cNum = await aliasOn(hubOp, X, HUB_NAME);
    expect(cNum, "C is the session's alias on the hub").toMatch(NUMERIC);
    expect(await bouncerCmd(p, `SET SESSION ${sess} HOLD off`), 'hold off for the session')
      .toMatch(/SETTINGS_UPDATED/);

    const mObs = observer.allParsedLines.length;
    const mC = c.allParsedLines.length;
    disconnectAbruptly(p);
    bouncers.splice(bouncers.indexOf(p), 1);

    const st = await untilPromotedOrHeld(hubOp, X, cNum, 8, () => false);
    expect(st?.primary?.numeric, "the hub's X is C").toBe(cNum);
    expect(stateOf(st), 'the session is live').toMatch(/ACTIVE/);
    expect((await bouncerInfo(c))?.sessionId, 'under the session id').toBe(sess);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT of X in the channel').toBeUndefined();
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(await heardFrom(c, observer, chan, `dl-c-${cNum}`), 'the channel hears C as X').toBe(X);
    expect((await tryCheck(leafOp, X))?.primary?.numeric, "the leaf's X is C").toBe(cNum);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 240_000);

  it('a primary on a WebSocket that closes hands the session to its device on the same server', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('dw');
    const chan = uniqueChannel('w3dw');

    // P on the hub over a WebSocket: SASL, hold on, in the channel.
    const ws = new WebSocketTestClient(PRIMARY_SERVER.host, WS_PORT);
    sockets.push(ws);
    await ws.connect();
    ws.send('CAP REQ :sasl');
    ws.send(`NICK ${X}`);
    ws.send(`USER ${X} 0 * :dead-link-promote`);
    await ws.waitForText(/ CAP \S+ ACK /, 8000);
    ws.send('AUTHENTICATE PLAIN');
    await ws.waitForText(/AUTHENTICATE \+/, 8000);
    ws.send(`AUTHENTICATE ${Buffer.from(`${account}\0${account}\0${password}`).toString('base64')}`);
    await ws.waitForText(/ 903 /, 10_000);
    ws.send('CAP END');
    await ws.waitForText(new RegExp(` 001 ${reEscape(X)} `), 10_000);
    await sleep(500);
    ws.send('BOUNCER SET HOLD on');
    await ws.waitForText(/SESSION_CREATED|SETTINGS_UPDATED/, 8000);
    ws.send(`JOIN ${chan}`);
    await ws.waitForText(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const observer = await channelClient(chan);
    clients.push(observer);

    // C attaches on the hub as its alias.
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('dwc') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(c, 2), "C attached to P's session (live=2)").toBe(2);
    const sess = (await bouncerInfo(c))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const cNum = await aliasOn(hubOp, X, HUB_NAME);
    expect(cNum, "C is the session's alias on the hub").toMatch(NUMERIC);

    // The WebSocket closes cleanly (a CLOSE frame, no QUIT).
    const mObs = observer.allParsedLines.length;
    const mC = c.allParsedLines.length;
    ws.close(1000, 'leaving');

    const st = await untilPromotedOrHeld(hubOp, X, cNum, 8, () => false);
    expect(st?.primary?.numeric, "the hub's X is C").toBe(cNum);
    expect(stateOf(st), 'the session is live, not held').toMatch(/ACTIVE/);
    expect((await bouncerInfo(c))?.sessionId, 'under the session id').toBe(sess);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT of X in the channel').toBeUndefined();
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(await heardFrom(c, observer, chan, `dw-c-${cNum}`), 'the channel hears C as X').toBe(X);
    expect((await tryCheck(leafOp, X))?.primary?.numeric, "the leaf's X is C").toBe(cNum);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 240_000);

  it('a held QUIT keeps the comment the QUIT would have left with, never its raw text', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('dk');

    // P on the hub, hold on, no other device: its QUIT holds the session.
    // The hold keeps the QUIT's reason; a hold that ends with nothing to
    // take over (hold off, the device elsewhere gone before the next tick)
    // leaves with it, so it must be the comment the QUIT would have used
    // ("Quit: ..."), not text the user chose to look like a KILL.
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    p.send('QUIT :Killed (x)');
    bouncers.splice(bouncers.indexOf(p), 1);

    let st: CheckBouncerState | null = null;
    for (let i = 0; i < 10 && !/HOLDING/.test(stateOf(st)); i++) {
      await sleep(500);
      st = await tryCheck(hubOp, X);
    }
    expect(stateOf(st), 'the QUIT holds the session').toMatch(/HOLDING/);
    const last = /Last disconnect::\s*(.*)$/.exec(st?.rawLines.find(l => /Last disconnect::/.test(l)) ?? '')?.[1]?.trim();
    expect(last, "the hold keeps the QUIT's own comment").toBe('Quit: Killed (x)');
    await noDrift(hubOp, leafOp, 'with X held');
  }, 120_000);

  (RUN_PING_TIMEOUT ? it : it.skip)('a primary that pings out hands the session to its device on the same server', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const quiet = uniqueChannel('w3dz');
    const observer = await channelClient(quiet);
    clients.push(observer);

    // P on the hub (hold on), in the channel, then answers nothing: no
    // flood, so its socket stays writable and it pings out (two ping
    // intervals, 90 s each on the bed). C attaches on the hub.
    const { proc, nick: X } = await stallReader(uniqueNick('dzv'), quiet, account, password);
    procs.push(proc);
    await sleep(500);
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('dzc') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(c, 2), "C attached to P's session (live=2)").toBe(2);
    const sess = (await bouncerInfo(c))?.sessionId ?? '';
    const cNum = await aliasOn(hubOp, X, HUB_NAME);
    expect(cNum, "C is the session's alias on the hub").toMatch(NUMERIC);

    const mObs = observer.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const st = await untilPromotedOrHeld(hubOp, X, cNum, 130,
      () => quitOf(observer.allParsedLines.slice(mObs), X) !== undefined);
    expect(quitOf(observer.allParsedLines.slice(mObs), X)?.raw, 'no QUIT: the session carries on').toBeUndefined();
    expect(st?.primary?.numeric, "C is the session's primary").toBe(cNum);
    expect(stateOf(st), 'the session is live').toMatch(/ACTIVE/);
    expect(hubUserLog([`${X} (${account}) left (Ping timeout)`, `took over session ${sess}`]),
      'the ping timeout went through the disconnect rule').toHaveLength(1);
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(await heardFrom(c, observer, quiet, `dz-c-${cNum}`), 'the observer hears C as X').toBe(X);
    await noDrift(hubOp, leafOp, 'after the promote');
  }, 360_000);

  it('a primary with hold off and no other device whose socket drops ends the session', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const X = uniqueNick('dn');
    const chan = uniqueChannel('w3dn');

    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p)).toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    p.send(`JOIN ${chan}`);
    await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const observer = await channelClient(chan);
    clients.push(observer);
    expect(await bouncerCmd(p, `SET SESSION ${sess} HOLD off`), 'hold off for the session')
      .toMatch(/SETTINGS_UPDATED/);
    // The leaf mirrors the session.
    let leafState = '';
    for (let i = 0; i < 10 && !/ACTIVE/.test(leafState); i++) {
      leafState = stateOf(await tryCheck(leafOp, X));
      if (!/ACTIVE/.test(leafState)) await sleep(500);
    }
    expect(leafState, 'the leaf mirrors the session').toMatch(/ACTIVE/);

    const mObs = observer.allParsedLines.length;
    disconnectAbruptly(p);
    bouncers.splice(bouncers.indexOf(p), 1);

    // Nothing to take over and hold off: the primary exits, the session ends.
    let quit: IRCMessage | undefined;
    for (let i = 0; i < 16 && !quit; i++) {
      await sleep(500);
      quit = quitOf(observer.allParsedLines.slice(mObs), X);
    }
    expect(quit, 'X quits').toBeDefined();
    expect(await tryCheck(hubOp, X), 'the hub has no X').toBeNull();
    await sleep(1500);
    expect(await tryCheck(leafOp, X), 'the leaf has no X').toBeNull();
    await noDrift(hubOp, leafOp, 'after the exit');
  }, 180_000);
});
