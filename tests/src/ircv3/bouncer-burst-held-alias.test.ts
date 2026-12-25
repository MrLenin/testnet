import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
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
  parsedServerLines,
  LEAF_NAME,
  HUB_NAME,
  SLOT,
  SLOT_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  closedOrKilled,
  lastNick,
  linkPresent,
  waitLink,
  recountDrift,
  NO_DRIFT,
  createOperClient,
  x3Numnick,
  type CheckBouncerState,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { netemOffAll, loginRace } from '../helpers/netem.js';
import { IRC_OPER } from '../helpers/x3-client';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * The link burst announces a held session's live aliases.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. On the hub a user's primary drops
 * its socket while a second device is attached as its alias: the session
 * holds, the alias still live. A server that links to the hub now (the
 * leaf, after a split or for the first time) learns the held ghost by its
 * burst N, and the live alias only if the burst announces it (BX C, naming
 * the ghost as its primary).
 *
 * Before the fix the burst announced only an ACTIVE session's aliases, so
 * the leaf never learned the alias: its lines toward the leaf were dropped
 * (unknown source), the leaf's CHECK did not list it, and when the hub's
 * hold ran out and the hub promoted the alias (BX P ghost -> alias), the
 * leaf kept the ghost as a phantom and KILLed the promoted device at its
 * first NICK (an unknown numeric), which ended the whole session.
 *
 *  - The plan's case: the burst announces the alias; its PRIVMSG reaches a
 *    leaf user; the leaf's CHECK files it under the ghost; at the hold's
 *    end the leaf follows the promote, and the device's NICK is not KILLed.
 *  - A known alias is re-filed: the leaf learned the hub's alias from the
 *    burst as an alias of the hub's ghost; the hub's held copy then yields
 *    to the leaf's live primary under another nick and announces the alias
 *    as that primary's. The leaf files it there and renames its replica
 *    (BX C carries no nick).
 *  - Prevention: when a session kept apart on the hub ends, the leaf
 *    announces its own session to the hub again; that announcement carries
 *    the session's aliases, and the hub, which knew the leaf's alias but
 *    filed it nowhere (the id was kept apart), files it into its new
 *    record of the session, under the primary's current nick.
 *
 *  - Another copy's device is never promoted: one session held on both
 *    servers under two nicks, the hub's copy with a live device. The leaf
 *    learns the device from the burst, but when the leaf's hold runs out
 *    first its copy ends (BS X, its ghost's Q); it does not move the
 *    session onto the hub's device under the leaf's nick. The hub's own
 *    expiry later promotes it, under the hub's nick, everywhere.
 *
 * Every case asserts BOUNCER STATUS's counter recount on both servers (no
 * drift). The bed's multi profile also links hub2 (an older third fork
 * server) to the hub; the prod graph has two fork servers. hub2 reconnects
 * on its own every 30 s, and a link burst it starts holds back the hub's
 * burst toward the leaf, so its container is stopped while this file runs
 * (started again at the end); each case also checks it is absent.
 *
 * RETIRED (W3 Task 10, 2026-10-27): the state every case starts from no
 * longer exists. Each builds its held session by dropping the primary's
 * socket while a second device of the session is live on the same server.
 * A dead socket now goes through the disconnect rule a QUIT does
 * (bounce_promote_or_hold; D3): that device takes the session over at
 * once, and nothing is held. A held ghost of ours with a live device of
 * its own copy lasts one event-loop tick at most, by every route:
 *  - the primary's socket dies or it QUITs: a device here is promoted at
 *    once, one on another server at the next tick (hold on or off);
 *  - a login that comes after the hold revives the ghost here, or, on
 *    another server, attaches and is promoted by the BX C session move;
 *  - a restart restores held ghosts with no devices; a split prunes the
 *    devices behind the departing server.
 * The state is made on the session's holder, from the holder's own
 * disconnect, and every subject retired here is holder-side code: a peer
 * on another version (prod F2 is not deployed in lockstep with F1) does
 * not bring it back. The first three cases cannot be re-derived on
 * another route. The last one can: a pair kept apart still forms from
 * two logins on the hub and the leaf within one round trip (accepted,
 * user 2026-10-27), and injected link latency (netem) makes that
 * reproducible; its re-announce also reaches the BX C re-file receiver.
 * W3 Task 12 owns that harness. All four are kept, skipped, for their
 * reasons (each case says what it needed). The burst code they covered still runs
 * for a HOLDING session's aliases within that tick, and skips another
 * copy's devices (session_alias_is_own); the re-file and the re-announce
 * keep their CMocka (bouncer_wire_cmocka known_alias_*,
 * bouncer_converge_cmocka bsx_reannounce_needs_every_fact).
 *
 * REVIVED (W3 Task 12c-3, design item 15 / register row 345): the last
 * case (prevention: the re-announce after a kept-apart session ends),
 * re-derived with injected link latency (helpers/netem.ts, loginRace):
 * two logins of the account on the hub and the leaf within one round trip
 * (1.5 s each way) make the kept-apart pair directly, both live; the hub's
 * session ends by a KILL of its primary. Its re-announce also reaches the
 * BX C re-file receiver for the leaf's alias the hub knew but filed
 * nowhere. The first three stay retired: each needs a copy held with a
 * live device of its own copy (cases 1 and 2 on the hub; case 3 on the hub
 * while the leaf's copy holds), and that state is the holder's own, one
 * event-loop tick long whatever the latency -- a delay does not stop the
 * holder's own promote (test-writing skill) and the state is never sent
 * on the wire, so no ordering of lines between the servers builds it.
 * Re-file receiver coverage now also comes, prod-shape and without netem,
 * from 12c-1's D.2 swap test (bouncer-split-merge-legacy-swap).
 */
const HUB2_NAME = 'hub2.fractalrealities.net';
/** The hub's hold while the plan's case runs: long enough for the relink
 * and the checks, short enough to wait out (the hold is earned and decayed
 * from this base: about 60-80 s for a session of two connections). */
const SHORT_HOLD_SECS = 60;
const DEFAULT_HOLD_SECS = 14400;
/** hub2's container. */
const HUB2_CONTAINER = 'nefarious3';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** The id of the bouncer session CHECK -b files `nick` under ('' when none). */
async function checkSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const from = st.rawLines.findIndex(l => /Bouncer Session::/.test(l));
  const line = from < 0 ? '' : st.rawLines.slice(from).find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/** CHECK -b's "Session state" line for `nick` ('' when none, or no such nick). */
async function sessionState(op: RawSocketClient, nick: string): Promise<string> {
  let st: CheckBouncerState;
  try {
    st = await check(op, nick);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return '';
    throw err;
  }
  return st.rawLines.find(t => /Session state::/.test(t)) ?? '';
}

/** Poll sessionState() until it matches `re` (up to ~15 s); the last reading. */
async function waitSessionState(op: RawSocketClient, nick: string, re: RegExp): Promise<string> {
  let s = '';
  for (let i = 0; i < 10 && !re.test(s); i++) s = await sessionState(op, nick);
  return s;
}

/**
 * A plain (non-oper) client on `host`:`port` that joined `chan`, once its
 * JOIN had time to reach the other servers (a line from a member elsewhere
 * that crosses the JOIN on the wire is not sent to it).
 */
async function channelObserver(host: string, port: number, chan: string): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('bho'));
  await c.waitForNumeric('001', 20_000);
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  await sleep(1500);
  return c;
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

/** BX C lines among `lines` that announce `alias` (any primary). */
function bxcOf(lines: string[], alias: string): string[] {
  const re = new RegExp(`^(?:@\\S+ )?\\S+ BX C \\S+ ${reEscape(alias)} `);
  return lines.filter(l => re.test(l));
}

/** The primary a BX C line names. */
const bxcPrimary = (line: string): string => line.replace(/^@\S+ /, '').split(/\s+/)[3] ?? '';

/** P10 KILL (D) lines among `lines` that name any of `numerics`. */
function killsOf(lines: string[], numerics: string[]): string[] {
  const re = new RegExp(`^(?:@\\S+ )?\\S+ D (?:${numerics.map(reEscape).join('|')})(?: |$)`);
  return lines.filter(l => re.test(l));
}

/** Set `oper`'s server's BOUNCER_SESSION_HOLD and read it back. */
async function setHold(oper: RawSocketClient, secs: number): Promise<string> {
  oper.send(`SET BOUNCER_SESSION_HOLD ${secs}`);
  oper.clearRawBuffer();
  oper.send('GET BOUNCER_SESSION_HOLD');
  return oper.waitForLine(/ 284 .*BOUNCER_SESSION_HOLD/, 8000).catch(() => '');
}

/** The lines of a fork server's user log (ircd-user.log) that contain every one of `parts`. */
function userLogLines(container: 'nefarious' | 'nefarious2', parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** An oper on the hub that may write account metadata (draft/metadata-2). */
async function metadataOper(): Promise<RawSocketClient> {
  const op = await createRawSocketClient();
  await op.capLs();
  await op.capReq(['draft/metadata-2']);
  op.capEnd();
  op.register(uniqueNick('bmo'));
  await op.waitForNumeric('001', 10_000);
  await sleep(500);
  op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await op.waitForNumeric('381', 5000);
  return op;
}

/** `account`'s hold preference, written as an oper (relayed to every server). */
async function holdPref(op: RawSocketClient, account: string, on: boolean): Promise<void> {
  op.send(`METADATA *${account} SET draft/persistence/hold private :${on ? 1 : 0}`);
  const r = await op.waitForParsedLine(m => m.command === '761' || m.command === 'FAIL', 8000);
  expect(r.command, `setup: ${account}'s hold preference is ${on ? 'on' : 'off'} (${r.raw})`).toBe('761');
  await sleep(500);
}

/** Rename `c` to `nick` and wait for its echo. */
async function renick(c: RawSocketClient, nick: string): Promise<void> {
  c.send(`NICK ${nick}`);
  await c.waitForLine(new RegExp(` NICK :?${reEscape(nick)}`, 'i'), 8000);
}

// Cases 1-3 RETIRED (W3 Task 10), case 4 REVIVED (W3 Task 12c-3): see the
// end of the header above.
describe('bouncer: the link burst announces a held session\'s live aliases', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const ghosts: { on: 'hub' | 'leaf'; nick: string }[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;
  let hubHoldShort = false;
  let leafHoldShort = false;
  let hub2Stopped = false;

  beforeAll(() => {
    netemOffAll();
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
    netemOffAll();
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    netemOffAll();
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
    for (const [short, where] of [[hubHoldShort, 'hub'], [leafHoldShort, 'leaf']] as const) {
      if (!short) continue;
      try {
        const op = where === 'hub'
          ? await ircOper()
          : (await createLeafOperClient(leafAddress().host, leafAddress().port)) as unknown as RawSocketClient;
        for (let i = 0; i < 3; i++) {
          const got = await setHold(op, DEFAULT_HOLD_SECS);
          if (new RegExp(`: ${DEFAULT_HOLD_SECS}$`).test(got)) break;
          if (i === 2) console.warn(`the ${where}'s BOUNCER_SESSION_HOLD is not back at ${DEFAULT_HOLD_SECS}: ${got}`);
        }
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not reset the ${where}'s BOUNCER_SESSION_HOLD: ${(err as Error).message}`);
      }
    }
    hubHoldShort = false;
    leafHoldShort = false;
    if (ghosts.length > 0) {
      await sleep(1000);
      let hubOp: RawSocketClient | null = null;
      let leafOp: RawSocketClient | null = null;
      try { hubOp = await ircOper(); } catch { /* hub down */ }
      try {
        const { host, port } = leafAddress();
        leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
      } catch { /* leaf down */ }
      for (const g of ghosts) {
        const op = g.on === 'hub' ? hubOp : leafOp;
        try { op?.send(`KILL ${g.nick} :burst-held-alias cleanup`); } catch { /* gone */ }
      }
      await sleep(1500);
      for (const op of [hubOp, leafOp]) {
        try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
      }
    }
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('bhc') });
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
    ghosts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  }, 180_000);

  /** Skip unless the prod graph (hub + leaf + slot) is up; a pool account. */
  async function prodGraph(ctx: { skip: () => void }): Promise<{ account: string; password: string }> {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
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

  // RETIRED (W3 Task 10): needs P1 held on the hub with A2, a hub device,
  // live through a relink and until the hold runs out. P1's dropped socket
  // now hands the session to A2 at once: the relink finds A2 a live
  // primary, and no device is left for a hold-expiry promote to take.
  it.skip("the burst announces a held session's live alias: its lines reach the leaf, and its promote at the hold's end is not KILLed there", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('ba');
    const X2 = uniqueNick('bb');
    const chan = uniqueChannel('w3ba');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // The hub's hold is short, so the case can wait for it to run out.
    hubHoldShort = true;
    expect(await setHold(hubOper, SHORT_HOLD_SECS), "the hub's hold is short")
      .toMatch(new RegExp(`: ${SHORT_HOLD_SECS}$`));

    // P1 on the hub (hold on, in the channel); A2 attaches on the hub as
    // its alias; P1's socket drops: the session holds with A2 live.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    ghosts.push({ on: 'hub', nick: X });
    p1.send(`JOIN ${chan}`);
    await p1.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
    const r2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('bc') });
    const a2 = r2.client;
    bouncers.push(a2);
    expect(await liveCount(p1, 2), "A2 attached to P1's session (live=2)").toBe(2);
    const sess = (await bouncerInfo(a2))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    disconnectAbruptly(p1);
    bouncers.splice(bouncers.indexOf(p1), 1);
    let state = '';
    for (let i = 0; i < 10 && state !== 'holding'; i++) {
      await sleep(500);
      state = (await bouncerInfo(a2))?.state ?? '';
    }
    expect(state, 'the hub session holds with A2 live').toBe('holding');
    const hubX = await check(hubOper, X);
    const gNum = hubX.primary?.numeric ?? '';
    const a2Num = hubX.aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(gNum, "the hub's held ghost").toMatch(NUMERIC);
    expect(a2Num, "A2 is the hub session's alias").toMatch(NUMERIC);

    // The leaf links again: it learns the ghost by its burst N, and A2 from
    // the same burst.
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      if (hub2WasLinked) await dropHub2(hubOper);
      sinceIso = new Date().toISOString();
    });
    await sleep(2000);
    expect((await bouncerInfo(a2))?.state, 'the hub session still holds (the relink came first)').toBe('holding');

    // (Soft up to the hold's end: a run without the fix still reaches the
    // promote and the NICK below.)
    // The burst's BX C for A2 names the ghost as its primary.
    const leafWire = parsedServerLines('nefarious2', sinceIso);
    const bxc = bxcOf(leafWire, a2Num);
    expect.soft(bxc.map(bxcPrimary), "the leaf was told of A2, as an alias of the ghost").toContain(gNum);

    // A leaf user in the channel hears A2. (A line of an alias of a local
    // primary goes out under the primary's numeric, here the ghost's, so
    // this holds without the announcement too.)
    const leafObs = await channelObserver(leafHost, leafPort, chan);
    clients.push(leafObs);
    expect.soft(await heardFrom(a2, leafObs, chan, `held-alias-${a2Num}`), "a leaf user hears A2 (as X)")
      .toBe(X);

    // The leaf's CHECK files A2 under the ghost, in the session the hub
    // announced.
    const leafX = await check(leafOper, X);
    expect.soft(leafX.primary?.numeric, "the leaf's X is the hub's ghost").toBe(gNum);
    const leafA2 = leafX.aliases.find(al => al.numeric === a2Num);
    expect.soft(leafA2?.primaryNumeric, "the leaf files A2 as the ghost's alias").toBe(gNum);
    expect.soft(leafA2?.nick, "with the ghost's nick").toBe(X);
    expect.soft(await checkSessionId(leafOper, X), 'under the session id').toBe(sess);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the relink").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the relink").toEqual(NO_DRIFT);

    // The hub's hold runs out: it promotes A2 (BX P ghost -> A2) and the
    // ghost leaves. The leaf follows: A2 is X's primary there too.
    const mA2 = a2.allParsedLines.length;
    let hubPrimary = '';
    for (let i = 0; i < 30 && hubPrimary !== a2Num; i++) {
      await sleep(5000);
      try {
        hubPrimary = (await check(hubOper, X)).primary?.numeric ?? '';
      } catch {
        hubPrimary = ''; // no answer in time (a purge stall): ask again
      }
    }
    expect(hubPrimary, "the hub promoted A2 when its hold ran out").toBe(a2Num);
    expect(await linkPresent(hubOper, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    await sleep(2000);
    let leafPrimary = '';
    for (let i = 0; i < 5 && leafPrimary !== a2Num; i++) {
      leafPrimary = (await check(leafOper, X)).primary?.numeric ?? '';
      if (leafPrimary !== a2Num) await sleep(1000);
    }
    expect.soft(leafPrimary, "the leaf's X is A2: no phantom of the ghost").toBe(a2Num);

    // A2's first NICK as the primary: the leaf knows its numeric and
    // follows; nobody KILLs it.
    await renick(a2, X2);
    await sleep(3000);
    const ended = closedOrKilled(a2, mA2);
    expect(ended, `A2 is not killed (${ended.join(' | ')})`).toEqual([]);
    expect(await answers(a2, 'promoted-a2'), 'A2 answers').toBe(true);
    expect(await whoisServer(leafOper, X2), 'the leaf places X2 on the hub').toBe(HUB_NAME);
    expect(await whoisServer(slotObs, X2), 'the slot places X2 on the hub').toBe(HUB_NAME);
    expect(await whoisServer(leafOper, X), 'the leaf has no X').toBeNull();
    expect(killsOf(parsedServerLines('nefarious2', sinceIso), [a2Num]), 'the leaf parsed no KILL of A2')
      .toEqual([]);
    expect(killsOf(parsedServerLines('nefarious', sinceIso), [a2Num]), 'the hub parsed no KILL of A2')
      .toEqual([]);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);
  }, 360_000);

  // RETIRED (W3 Task 10): needs the hub's copy held with C, a hub device,
  // live, so that at the relink it yields to the leaf's A and announces C
  // again. P1's dropped socket now hands the hub's copy to C at once: the
  // relink meets two live copies of one id under two nicks, the case
  // bouncer-squit-promote-by-location covers ("an alias promoted at a
  // split takes another nick, then meets its old primary").
  it.skip('a known alias is re-filed under the primary its session now follows, and its replica takes that nick', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('bd');
    const Y = uniqueNick('be');
    const chan = uniqueChannel('w3bd');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P1 on the hub (hold on, in the channel), A its alias on the leaf, C a
    // second alias on the hub.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    ghosts.push({ on: 'hub', nick: X });
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    p1.send(`JOIN ${chan}`);
    await p1.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('bf') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p1, 2), 'A attached on the leaf (live=2)').toBe(2);
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('bg') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(p1, 3), 'C attached on the hub (live=3)').toBe(3);
    const cNum = (await check(hubOper, X)).aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(cNum, "C is the hub session's local alias").toMatch(NUMERIC);

    // A split: the leaf promotes A, which takes Y; P1's socket drops, so the
    // hub holds the session with C live.
    let ghostNum = '';
    let aNum = '';
    let mC = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      disconnectAbruptly(p1);
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session, C live').toMatch(/HOLDING/);
      ghostNum = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(ghostNum, "the hub's ghost").toMatch(NUMERIC);
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      await renick(a, Y);
      aNum = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(aNum, "A is the leaf's primary, as Y").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
      mC = c.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // The relink: the hub's burst announced C as the ghost's alias, then
    // the hub's held copy yielded to A and announced C as A's alias. (With
    // hub2 off nothing holds the hub's burst back past the yield.)
    expect(await linkPresent(hubOper, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const leafWire = parsedServerLines('nefarious2', sinceIso);
    const bxc = bxcOf(leafWire, cNum).map(bxcPrimary);
    expect(bxc[0], "the leaf was told of C first as the ghost's alias (the burst)").toBe(ghostNum);
    expect(bxc[bxc.length - 1], "and last as A's (the yield)").toBe(aNum);
    // So the second BX C named an alias the leaf knew: it re-filed it.
    expect(userLogLines('nefarious2', [`re-files alias ${cNum} `, `as an alias of ${aNum} `, ` in ${sess}`]),
      "the leaf's log names the re-file of C under A").toHaveLength(1);

    // C, the hub's device, follows A: renamed to Y (its own socket told).
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(lastNick(c).toLowerCase(), 'C carries Y').toBe(Y.toLowerCase());

    // The leaf re-files the known C under A, and its replica takes Y.
    const leafY = await check(leafOper, Y);
    expect(leafY.primary?.numeric, "the leaf's Y is A").toBe(aNum);
    const leafC = leafY.aliases.find(al => al.numeric === cNum);
    expect(leafC?.primaryNumeric, 'the leaf files C as an alias of A').toBe(aNum);
    expect(leafC?.nick, "C's replica on the leaf carries Y").toBe(Y);
    expect(leafY.aliases.filter(al => al.numeric === cNum), 'filed once').toHaveLength(1);
    expect(leafY.aliases.filter(al => al.primaryNumeric === '-').map(al => al.numeric),
      'no alias the leaf files is left without a primary').toEqual([]);
    expect(await checkSessionId(leafOper, Y), 'under the session id').toBe(sess);

    // A leaf user in the channel hears C as Y.
    const leafObs = await channelObserver(leafHost, leafPort, chan);
    clients.push(leafObs);
    expect(await heardFrom(c, leafObs, chan, `refiled-${cNum}`), 'a leaf user hears C as Y').toBe(Y);
    expect(await answers(c, 'refile-c'), 'C answers').toBe(true);
    expect(await answers(a, 'refile-a'), 'A answers').toBe(true);
    expect.soft(await recountDrift(hubOper), "the hub's recount").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 300_000);

  // RETIRED (W3 Task 10): needs one session held on both servers, the
  // hub's copy with its device C live. P's dropped socket now hands the
  // hub's copy to C at once, so the hub's copy is live, and the leaf's
  // held copy yields to it at the relink (bouncer-same-session-live-wins).
  // A held copy whose roster lists only another copy's device needs the
  // other copy held with that device live, which nothing produces. (The
  // precondition assertion asked for here, that the leaf learned C before
  // its expiry, goes with the case.)
  it.skip("a copy held on the leaf whose only live device is the hub's ends at its hold's end: that device is never moved under the leaf's nick", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('bn');
    const Y = uniqueNick('bo');
    const chan = uniqueChannel('w3bn');
    const { host: leafHost, port: leafPort } = leafAddress();
    // The leaf's hold runs out well before the hub's.
    const LEAF_HOLD_SECS = 45;
    const HUB_HOLD_SECS = 90;

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    hubHoldShort = true;
    leafHoldShort = true;
    expect(await setHold(hubOper, HUB_HOLD_SECS), "the hub's hold is short").toMatch(new RegExp(`: ${HUB_HOLD_SECS}$`));
    expect(await setHold(leafOper, LEAF_HOLD_SECS), "the leaf's hold is shorter").toMatch(new RegExp(`: ${LEAF_HOLD_SECS}$`));

    // P on the hub (hold on, in the channel), A its alias on the leaf, C a
    // second alias on the hub.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    ghosts.push({ on: 'hub', nick: X }, { on: 'leaf', nick: Y });
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    p1.send(`JOIN ${chan}`);
    await p1.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('bp') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p1, 2), 'A attached on the leaf (live=2)').toBe(2);
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('bq') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(p1, 3), 'C attached on the hub (live=3)').toBe(3);
    const cNum = (await check(hubOper, X)).aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(cNum, "C is the hub session's local alias").toMatch(NUMERIC);

    // A split: the leaf promotes A, which takes Y, and A's socket drops (the
    // leaf holds the session as Y); P's socket drops (the hub holds it as
    // X, C live). One session, held on both servers under two nicks.
    let hubGhost = '';
    let leafGhost = '';
    let mC = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      let where: string | null = null;
      for (let i = 0; i < 10 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      await renick(a, Y);
      disconnectAbruptly(a);
      bouncers.splice(bouncers.indexOf(a), 1);
      expect(await waitSessionState(leafOper, Y, /HOLDING/), 'the leaf holds the session as Y').toMatch(/HOLDING/);
      leafGhost = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(leafGhost, "the leaf's ghost").toMatch(NUMERIC);
      disconnectAbruptly(p1);
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session as X, C live').toMatch(/HOLDING/);
      hubGhost = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(hubGhost, "the hub's ghost").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
      mC = c.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(3000);
    expect(await sessionState(leafOper, Y), "the leaf's copy still holds (the relink came first)").toMatch(/HOLDING/);

    // The leaf's hold runs out: Y leaves.
    let leafY: string | null = '?';
    for (let i = 0; i < 30 && leafY !== null; i++) {
      await sleep(5000);
      try {
        leafY = await whoisServer(leafOper, Y);
      } catch {
        leafY = '?'; // no answer in time (a purge stall): ask again
      }
    }
    expect(leafY, "the leaf's ghost Y left when its hold ran out").toBeNull();
    await sleep(2000);
    expect(await linkPresent(hubOper, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);

    // Its copy ended there: no server was told to make C the face of the
    // leaf's ghost, and C is not KILLed.
    const bxpYC = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(leafGhost)} ${reEscape(cNum)} `);
    for (const ctr of ['nefarious', 'nefarious2', 'nefarious-upstream'] as const) {
      expect(parsedServerLines(ctr, sinceIso).filter(l => bxpYC.test(l)),
        `no BX P of the leaf's ghost to C reached ${ctr}`).toEqual([]);
    }
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(await answers(c, 'leaf-end-c'), 'C answers').toBe(true);
    // The slot holds the hub's X and no Y.
    expect(await whoisServer(slotObs, X), 'the slot places X on the hub').toBe(HUB_NAME);
    expect(await whoisServer(slotObs, Y), 'the slot has no Y').toBeNull();
    // The hub's copy is untouched: its ghost holds X, C its alias.
    const hubX = await check(hubOper, X);
    expect(hubX.primary?.numeric, "the hub's X is still its held ghost").toBe(hubGhost);
    expect(hubX.aliases.find(al => al.numeric === cNum)?.primaryNumeric, "C is still the ghost's alias")
      .toBe(hubGhost);
    expect(await checkSessionId(hubOper, X), 'under the session id').toBe(sess);
    expect.soft(await recountDrift(hubOper), "the hub's recount after the leaf's end").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the leaf's end").toEqual(NO_DRIFT);

    // The hub's hold runs out: it promotes C, its own device, under X.
    let hubPrimary = '';
    for (let i = 0; i < 40 && hubPrimary !== cNum; i++) {
      await sleep(5000);
      try {
        hubPrimary = (await check(hubOper, X)).primary?.numeric ?? '';
      } catch {
        hubPrimary = ''; // no answer in time (a purge stall): ask again
      }
    }
    expect(hubPrimary, 'the hub promoted C when its hold ran out').toBe(cNum);
    await sleep(2000);
    expect(lastNick(c).toLowerCase(), 'C carries X').toBe(X.toLowerCase());
    expect(await whoisServer(hubOper, X), 'the hub places X on itself').toBe(HUB_NAME);
    expect(await whoisServer(leafOper, X), 'the leaf places X on the hub').toBe(HUB_NAME);
    expect(await whoisServer(slotObs, X), 'the slot places X on the hub').toBe(HUB_NAME);
    expect(await whoisServer(leafOper, Y), 'the leaf has no Y').toBeNull();
    expect(await whoisServer(slotObs, Y), 'the slot has no Y').toBeNull();
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds C's numeric for X").toBe(cNum);
    expect(closedOrKilled(c, mC), 'C is never closed').toEqual([]);
    expect(await answers(c, 'hub-end-c'), 'C answers').toBe(true);
    for (const ctr of ['nefarious', 'nefarious2', 'nefarious-upstream'] as const) {
      expect(killsOf(parsedServerLines(ctr, sinceIso), [cNum]), `no KILL of C reached ${ctr}`).toEqual([]);
    }
    expect.soft(await recountDrift(hubOper), "the hub's recount after the promote").toEqual(NO_DRIFT);
    expect.soft(await recountDrift(leafOper), "the leaf's recount after the promote").toEqual(NO_DRIFT);
  }, 480_000);

  // REVIVED (W3 Task 12c-3). Retired in W3 Task 10: its pair of sessions
  // kept apart at a link burst came only from a held copy with a live
  // device (the hub's P1 dropped with A2 live), which P1's drop no longer
  // leaves. Two sessions are still kept apart when both are made outside a
  // burst within one round trip (accepted, user 2026-10-27): reachable in
  // prod, and built here with injected link latency (loginRace, 1.5 s each
  // way). The hub's session ends by a KILL of its primary.
  it("the re-announce after a kept-apart session ends carries the session's aliases: the peer files them under the primary's nick", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('bh');
    const Y = uniqueNick('bi');
    const Y2 = uniqueNick('bj');
    const chan = uniqueChannel('w3bh');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const mo = await metadataOper();
    clients.push(mo);
    await holdPref(mo, account, true);

    // The kept-apart pair: P1 (X) on the hub and P3 (Y) on the leaf log in
    // within one round trip; each makes a session of its own.
    const race = await loginRace(account, password, X, Y);
    const p1 = race.hub;
    const p3 = race.leaf;
    bouncers.push(p1, p3);
    const sessHub = (await bouncerInfo(p1))?.sessionId ?? '';
    const sessLeaf = (await bouncerInfo(p3))?.sessionId ?? '';
    expect(sessHub, 'setup: the hub login made a session').not.toBe('');
    expect(sessLeaf, 'setup: the leaf login made a session of its own (else the race was lost)').not.toBe('');
    expect(sessLeaf, 'setup: two sessions').not.toBe(sessHub);
    expect(userLogLines('nefarious', [`new session ${sessLeaf} of ${account} stays apart from ours ${sessHub}`]).length,
      "the hub keeps the leaf's session apart").toBeGreaterThan(0);
    expect(userLogLines('nefarious2', [`new session ${sessHub} of ${account} stays apart from ours ${sessLeaf}`]).length,
      "the leaf keeps the hub's session apart").toBeGreaterThan(0);
    const p3Num = (await check(leafOper, Y)).primary?.numeric ?? '';
    expect(p3Num, "P3 is the leaf session's primary").toMatch(NUMERIC);
    p3.send(`JOIN ${chan}`);
    await p3.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);

    // L2 attaches on the leaf as P3's alias: the hub learns it (BX C) but
    // files it nowhere -- the leaf's id is kept apart there. P3 then takes
    // Y2; the hub's copy of L2, filed nowhere, keeps Y.
    const rl = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('bl') });
    const l2 = rl.client;
    bouncers.push(l2);
    expect(await liveCount(p3, 2), "L2 attached to the leaf's session (live=2)").toBe(2);
    const l2Num = (await check(leafOper, Y)).aliases.find(al => al.server === LEAF_NAME)?.numeric ?? '';
    expect(l2Num, "L2 is the leaf session's alias").toMatch(NUMERIC);
    expect((await check(hubOper, X)).aliases.map(al => al.numeric), "the hub files L2 nowhere in its own").not.toContain(l2Num);
    await sleep(1500);
    await renick(p3, Y2);
    await sleep(1500);

    // The hub's session ends (a KILL of its primary).
    expect(await linkPresent(hubOper, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const sinceIso = new Date().toISOString();
    const mP1 = p1.allParsedLines.length;
    hubOper.send(`KILL ${X} :burst-held-alias: end the hub's session`);
    let gone: string[] = [];
    for (let i = 0; i < 16 && gone.length === 0; i++) {
      await sleep(500);
      gone = closedOrKilled(p1, mP1);
    }
    expect(gone.length, "the hub's session ended, P1 with it").toBeGreaterThan(0);
    bouncers.splice(bouncers.indexOf(p1), 1);
    await sleep(2000);

    // The leaf announced its session to the hub again, L2 with it.
    const hubWire = parsedServerLines('nefarious', sinceIso);
    expect(bxcOf(hubWire, l2Num).map(bxcPrimary), "the re-announce told the hub of L2, P3's alias")
      .toContain(p3Num);

    // The hub's new record of the leaf's session lists L2, under Y2.
    const hubY2 = await check(hubOper, Y2);
    expect(hubY2.primary?.numeric, "the hub's Y2 is P3").toBe(p3Num);
    expect(await checkSessionId(hubOper, Y2), "the hub mirrors the leaf's session").toBe(sessLeaf);
    const hubL2 = hubY2.aliases.find(al => al.numeric === l2Num);
    expect(hubL2?.primaryNumeric, "the hub files L2 as P3's alias").toBe(p3Num);
    expect(hubL2?.nick, "the hub's copy of L2 carries Y2").toBe(Y2);
    // ...and holds its alias membership in P3's channel (W3 12c-3 fix 1,
    // M-3): CHECK of the channel lists L2's row as "~Y2".
    hubOper.clearRawBuffer();
    const mChan = hubOper.allLines.length;
    hubOper.send(`CHECK ${chan}`);
    await hubOper.waitForLine(/Total users::/, 10_000);
    expect(hubOper.allLines.slice(mChan).filter(l => new RegExp(` 287 \\S+ :.*~${reEscape(Y2)} `, 'i').test(l)).length,
      `the hub holds L2's alias membership in ${chan}`).toBe(1);
    hubOper.clearRawBuffer();

    // A hub user in the channel hears L2 as Y2. (A remote alias's line is
    // delivered under its primary, so this holds with a stale copy too.)
    const hubObs = await channelObserver(PRIMARY_SERVER.host, PRIMARY_SERVER.port, chan);
    clients.push(hubObs);
    expect(await heardFrom(l2, hubObs, chan, `reannounced-${l2Num}`), 'a hub user hears L2 as Y2').toBe(Y2);

    // A fresh hub login attaches to the leaf's session: three live
    // devices, L2 counted.
    const rf = await createSaslBouncerClient(account, password, { nick: uniqueNick('bm') });
    const pf = rf.client;
    bouncers.push(pf);
    let pfInfo = await bouncerInfo(pf);
    for (let i = 0; i < 10 && (pfInfo?.live ?? 0) < 3; i++) {
      await sleep(500);
      pfInfo = await bouncerInfo(pf);
    }
    expect(pfInfo?.sessionId, "the fresh hub login is in the leaf's session").toBe(sessLeaf);
    expect(pfInfo?.live, 'three live devices: P3, L2 and the hub login').toBe(3);
    expect(lastNick(pf).toLowerCase(), "the hub login carries P3's nick").toBe(Y2.toLowerCase());
    for (const [cl, t] of [[p3, 'bhp3'], [l2, 'bhl2'], [pf, 'bhpf']] as const) {
      expect(await answers(cl, t), `${t} answers`).toBe(true);
    }
    expect(await recountDrift(hubOper), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 300_000);
});
