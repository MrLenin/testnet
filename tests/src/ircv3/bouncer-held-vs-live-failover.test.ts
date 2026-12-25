import { describe, it, expect, afterEach } from 'vitest';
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
  createOperClient,
  runCheck,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  SLOT,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  x3Numnick,
  nickIntros,
  closedOrKilled,
  linkPresent,
  waitLink,
  type CheckBouncerState,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Same-nick held-vs-live meetings resolve at N time (audit 0.3a).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user can be held as a ghost on
 * one fork server while a client of the same account and nick is live, or
 * held, on the other. At the relink each server reads the other's N and
 * its hold mark (,H: h held, p live session primary, n live outside any
 * session) and both compute one verdict from the same facts: one side
 * keeps its client and refuses the incoming N, the other yields.
 *
 *  - held vs a live member of ANOTHER session: the held session ends
 *    (retire), its ghost leaves with a Q toward L before the live one's N
 *    is relayed there; the live side keeps.
 *  - held vs held of different sessions: the lexicographically lower
 *    session id keeps; the other session ends; nobody is KILLed.
 *  - held vs held of ONE session: the lower full numeric keeps; the other
 *    ghost silently becomes that server's record of the keeper (no QUIT or
 *    JOIN anywhere; L is told with one BX P).
 *  - held vs a live login in no session: not decided (D-LH); the classic
 *    rules decide, as they always have: the older nick wins.
 *  - a held ghost whose session still has a live device reads as live
 *    (the mark is p): two live primaries, the older nick keeps and the
 *    newer is demoted into it (a held ghost that loses is never demoted:
 *    it yields, its live devices following the incoming primary). When
 *    the ghost keeps, the login demoted into its session is then handed
 *    the session (an alias attaching to a held ghost is promoted). Nothing
 *    ends a device. RETIRED (W3 Task 10): that ghost no longer exists --
 *    a dropped primary's live device takes the session over at once --
 *    so these two cases are skipped; see each.
 *
 * Before the fix the classic collision decided every one of these and
 * KILLed a live user, or (one session held on both sides) each server
 * rebound its ghost onto the other's, leaving no client anywhere.
 *
 * Every case asserts the slot's view (WHOIS, no stray Q or KILL on its
 * wire) and X3's numnick. The bed's multi profile also links hub2 (an
 * older third fork server) to the hub; the prod graph has two fork
 * servers, so each case takes hub2 off while it runs.
 *
 * Restart cases (a hub restart, a simultaneous hub + leaf restart) run
 * only with RUN_RESTART_TESTS=1: they restart bed containers.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';
const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/**
 * runCheck() on a clean wait buffer: it waits for the CHECK terminator with
 * waitForLine(), which would take a terminator an earlier CHECK on the same
 * client left behind. Up to 15 s: an oper that just polled LINKS carries
 * fake lag, and its CHECK is answered late.
 */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** CHECK -b's "Session state" line for `nick` from `op` ('' when none, or no such nick). */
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

/**
 * The session record's own primary slot as CHECK -b prints it
 * ("BouncerSession:: <sessid> <state> <hs_client|->"): the numeric, '-'
 * for an empty slot, undefined when CHECK printed no such line.
 */
function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
}

/** The session id of the record CHECK -b printed ("BouncerSession:: <sessid> ..."), or ''. */
function recordId(st: CheckBouncerState): string {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[1] : '';
}

/** Whether `op`'s server has a record of session `sessid` (BOUNCER LISTSESSIONS *):
 * a reading that does not depend on a nick being there to CHECK.  Only the
 * retired case 5 uses it here (dead code while that case is skipped); the
 * same reading runs live in bouncer-session-end-devices (goneEverywhere). */
async function hasRecord(op: RawSocketClient, sessid: string): Promise<boolean> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780');
  op.clearRawBuffer();
  return rows.some(m => m.raw.includes(sessid));
}

/** Poll sessionState() until it matches `re` (up to ~15 s); the last reading. */
async function waitSessionState(op: RawSocketClient, nick: string, re: RegExp): Promise<string> {
  let s = '';
  for (let i = 0; i < 10 && !re.test(s); i++) s = await sessionState(op, nick);
  return s;
}

/**
 * The id of the bouncer session CHECK -b files `nick` under ('' when
 * none): the "Session ID" of its "Bouncer Session" section (the client's
 * own id is printed earlier under the same label).
 */
async function checkSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const from = st.rawLines.findIndex(l => /Bouncer Session::/.test(l));
  const line = from < 0 ? '' : st.rawLines.slice(from).find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/**
 * LUSERS 255 ("I have N clients": live local sockets) and 265 ("Current
 * local users": local N-announced identities, held ghosts included) from
 * `oper`'s own server.
 */
async function lusers(oper: RawSocketClient): Promise<{ localClients: number; localAnnounced: number }> {
  oper.clearRawBuffer();
  const start = oper.allLines.length;
  oper.send('LUSERS');
  await oper.waitForLine(/ 265 /, 8000);
  await sleep(150);
  let localClients = -1;
  let localAnnounced = -1;
  for (const line of oper.allLines.slice(start)) {
    const m255 = / 255 \S+ :I have (\d+) clients/.exec(line);
    if (m255) localClients = parseInt(m255[1], 10);
    const m265 = / 265 \S+ :Current local users: (\d+) /.exec(line);
    if (m265) localAnnounced = parseInt(m265[1], 10);
  }
  return { localClients, localAnnounced };
}

/** The per-server client counts `oper`'s MAP shows ("name [N clients]"). */
async function mapCounts(oper: RawSocketClient): Promise<Map<string, number>> {
  oper.clearRawBuffer();
  const start = oper.allLines.length;
  oper.send('MAP');
  await oper.waitForLine(/ 017 /, 8000);
  await sleep(150);
  const out = new Map<string, number>();
  for (const line of oper.allLines.slice(start)) {
    if (!/ 015 /.test(line)) continue;
    // ":<server> 015 <nick> :|-leaf.example.net (0s) [1 clients]": the
    // trailing text only (the line's own prefix is a server name too).
    const trailing = line.slice(line.indexOf(' :', line.indexOf(' 015 ')) + 2);
    const name = trailing.replace(/^[\s|`*-]+/, '').split(/\s/)[0];
    const count = /\[(\d+) clients?\]/.exec(trailing);
    if (name && count) out.set(name.toLowerCase(), parseInt(count[1], 10));
  }
  return out;
}

/** P10 KILL (D) lines among `lines` that name any of `numerics`. */
function killsOf(lines: string[], numerics: string[]): string[] {
  const re = new RegExp(`^(?:@\\S+ )?\\S+ D (?:${numerics.map(reEscape).join('|')})(?: |$)`);
  return lines.filter(l => re.test(l));
}

/** P10 QUIT (Q) lines among `lines` sourced from `numeric`. */
function quitsOf(lines: string[], numeric: string): string[] {
  const re = new RegExp(`^(?:@\\S+ )?${reEscape(numeric)} Q(?: |$)`);
  return lines.filter(l => re.test(l));
}

/** The full numeric (YYXXX) a P10 N introduction gives its user: the last word before the realname. */
const introNumeric = (line: string): string => {
  const words = line.split(' :')[0].trim().split(/\s+/);
  return words[words.length - 1];
};

/** QUIT or JOIN of `nick` an observer saw after line index `mark`. */
function quitJoinOf(obs: RawSocketClient, mark: number, nick: string): string[] {
  return obs.allParsedLines.slice(mark)
    .filter(m => (m.command === 'QUIT' || m.command === 'JOIN')
      && m.source?.nick?.toLowerCase() === nick.toLowerCase())
    .map(m => m.raw);
}

/** Wait until `host`'s ircd container answers CAP LS (it is back after a restart). */
async function waitIrcdReady(container: 'nefarious' | 'nefarious2', host: string, port: number,
  timeoutMs = 90_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const status = execFileSync('docker', ['inspect', '-f', '{{.State.Health.Status}}', container],
        { encoding: 'utf8' }).trim();
      if (status === 'healthy') {
        let probe: RawSocketClient | null = null;
        try {
          probe = await createRawSocketClient(host, port);
          await Promise.race([
            probe.capLs(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('cap ls timeout')), 3000)),
          ]);
          probe.capEnd();
          probe.send('QUIT');
          probe.close();
          return;
        } catch {
          if (probe) probe.close();
        }
      }
    } catch { /* mid-restart */ }
    await sleep(500);
  }
  throw new Error(`${container} did not become ready within ${timeoutMs} ms`);
}

/** A plain (non-oper) client on `host`:`port` that joined `chan`. */
async function channelObserver(host: string, port: number, chan: string): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('hvo'));
  await c.waitForNumeric('001', 20_000);
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  return c;
}

describe('bouncer: same-nick held vs live resolves at N time', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  /** Nicks a held ghost of the case may still hold, per server, KILLed in cleanup. */
  const ghosts: { on: 'hub' | 'leaf'; nick: string }[] = [];
  /** The case's account, reset on both servers in cleanup. */
  const accounts: { account: string; password: string }[] = [];
  let hub2WasLinked = false;

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    // A held ghost of the case must not outlive it (the pool account is
    // reused): KILL whatever still holds the case's nicks.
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
        try { op?.send(`KILL ${g.nick} :held-vs-live cleanup`); } catch { /* gone */ }
      }
      await sleep(1500);
      for (const op of [hubOp, leafOp]) {
        try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
      }
    }
    // Leave the pool account with no session on either server (a failed
    // case can leave a replica or an orphan the next case's login would
    // attach to): log in on each, turn hold off (which ends the session the
    // login reached), reset any session still shown (an orphan replica the
    // login did not reach), quit.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('hvc') });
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
  }, 120_000);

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

  it("a live user on the leaf survives the hub's held ghost of the same nick", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hv');
    const chan = uniqueChannel('w3hv');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    slotObs.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // A on the hub: hold on, in the channel the slot observer watches.
    const a = await createSaslBouncerClient(account, password, { nick: X });
    bouncers.push(a.client);
    expect(a.nick, 'A registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(a.client)).toBe(true);
    const sessHub = (await bouncerInfo(a.client))?.sessionId ?? '';
    a.client.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
    ghosts.push({ on: 'hub', nick: X });

    let b!: RawSocketClient;
    let ghostNum = '';
    let bNum = '';
    let bMark = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // A's socket drops: the hub holds its session.
      disconnectAbruptly(a.client);
      bouncers.splice(bouncers.indexOf(a.client), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'A is held on the hub').toMatch(/HOLDING/);
      ghostNum = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(ghostNum, "the hub's ghost of A").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // B on the leaf, cut off from the hub: same account, same nick, its
      // own session.
      const rb = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      b = rb.client;
      bouncers.push(b);
      expect(rb.nick, 'B registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(b)).toBe(true);
      const infoB = await bouncerInfo(b);
      expect(infoB?.state, 'B has a live session on the leaf').toBe('active');
      expect(infoB?.sessionId, 'B is in a session of its own').not.toBe(sessHub);
      bNum = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(bNum, "B is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      if (hub2WasLinked) await dropHub2(hubOper);
      bMark = b.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });                   // relink: the hub's held session ends, B is kept
    await sleep(5000);

    const ended = closedOrKilled(b, bMark);
    expect(ended, `B is not killed (${ended.join(' | ')})`).toEqual([]);
    expect(await whoisServer(hubOper, X), 'the hub routes X to the leaf').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, X), 'the slot routes X to the leaf').toBe(LEAF_NAME);
    expect((await bouncerInfo(b))?.state, "B's session is live").toBe('active');
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds B's numeric").toBe(bNum);

    // The slot heard the ghost leave (one Q) before it heard B (one N):
    // the ghost's Q goes out before the incoming N is relayed.
    const nB = new RegExp(`^(?:@\\S+ )?\\S+ N ${reEscape(X)} \\d+ \\d+ .* ${reEscape(bNum)} :`);
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso, ls => ls.some(l => nB.test(l)));
    const gQ = quitsOf(slotLines, ghostNum);
    const bIntros = nickIntros(slotLines, X).filter(l => introNumeric(l) === bNum);
    expect(gQ, "exactly one Q from the hub's ghost reached the slot").toHaveLength(1);
    expect(bIntros, 'exactly one N introducing B reached the slot').toHaveLength(1);
    expect(slotLines.indexOf(gQ[0]), "the ghost's Q reached the slot before B's N")
      .toBeLessThan(slotLines.indexOf(bIntros[0]));
    expect(quitsOf(slotLines, bNum), 'no Q from B reached the slot').toEqual([]);
    expect(killsOf(slotLines, [ghostNum, bNum]), 'no KILL of B or the ghost reached the slot').toEqual([]);
    // The leaf heard the ghost leave as BX X, never a Q (aware links), and
    // no KILL of B.
    const leafLines = parsedServerLines('nefarious2', sinceIso);
    expect(quitsOf(leafLines, ghostNum), 'the leaf got no Q from the ghost').toEqual([]);
    expect(killsOf(leafLines, [bNum]), 'the leaf got no KILL of B').toEqual([]);
  }, 240_000);

  it('two held ghosts of one nick, one per session: one keeps the nick, nobody is KILLed', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hw');
    const chan = uniqueChannel('w3hw');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    const a = await createSaslBouncerClient(account, password, { nick: X });
    bouncers.push(a.client);
    expect(a.nick, 'A registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(a.client)).toBe(true);
    const sessHub = (await bouncerInfo(a.client))?.sessionId ?? '';
    expect(sessHub, "the hub session's id").not.toBe('');
    a.client.send(`JOIN ${chan}`);
    await sleep(1000);
    ghosts.push({ on: 'hub', nick: X });

    let hubGhost = '';
    let leafGhost = '';
    let sessLeaf = '';
    let leafObs!: RawSocketClient;
    let obsMark = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      disconnectAbruptly(a.client);
      bouncers.splice(bouncers.indexOf(a.client), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'A is held on the hub').toMatch(/HOLDING/);
      hubGhost = (await check(hubOper, X)).primary?.numeric ?? '';

      // B on the leaf: its own session, in the channel, then its socket
      // drops too: held on the leaf.
      leafObs = await channelObserver(leafHost, leafPort, chan);
      clients.push(leafObs);
      const rb = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      expect(rb.nick, 'B registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(rb.client)).toBe(true);
      sessLeaf = (await bouncerInfo(rb.client))?.sessionId ?? '';
      expect(sessLeaf, 'B is in a session of its own').not.toBe(sessHub);
      rb.client.send(`JOIN ${chan}`);
      await leafObs.waitForLine(new RegExp(`:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
      disconnectAbruptly(rb.client);
      ghosts.push({ on: 'leaf', nick: X });
      expect(await waitSessionState(leafOper, X, /HOLDING/), 'B is held on the leaf').toMatch(/HOLDING/);
      leafGhost = (await check(leafOper, X)).primary?.numeric ?? '';
      if (hub2WasLinked) await dropHub2(hubOper);
      obsMark = leafObs.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // The lower session id keeps the nick (both servers compare the same
    // two ids); the other session ends.
    const hubKeeps = sessHub < sessLeaf;
    const keeper = hubKeeps ? HUB_NAME : LEAF_NAME;
    const keptGhost = hubKeeps ? hubGhost : leafGhost;

    for (const [name, c] of [['hub', 'nefarious'], ['leaf', 'nefarious2'], ['slot', SLOT.container]] as const) {
      expect(killsOf(parsedServerLines(c, sinceIso), [hubGhost, leafGhost]),
        `no KILL of either ghost reached the ${name}`).toEqual([]);
    }
    const killedQuits = leafObs.allParsedLines.slice(obsMark)
      .filter(m => m.command === 'QUIT' && /Killed/.test(m.params[0] ?? m.trailing ?? ''))
      .map(m => m.raw);
    expect(killedQuits, 'the leaf observer saw no Killed quit').toEqual([]);
    expect(await whoisServer(hubOper, X), 'the hub places X on the keeper').toBe(keeper);
    expect(await whoisServer(leafOper, X), 'the leaf places X on the keeper').toBe(keeper);
    expect(await whoisServer(slotObs, X), 'the slot places X on the keeper').toBe(keeper);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds the keeper's numeric").toBe(keptGhost);
    expect(await sessionState(hubKeeps ? hubOper : leafOper, X), 'the kept ghost still holds').toMatch(/HOLDING/);
  }, 240_000);

  it('one session held on both sides: one face, no QUIT or JOIN anywhere', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hx');
    const chan = uniqueChannel('w3hx');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    slotObs.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const hubObs = await channelObserver(PRIMARY_SERVER.host, PRIMARY_SERVER.port, chan);
    clients.push(hubObs);
    const leafObs = await channelObserver(leafHost, leafPort, chan);
    clients.push(leafObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // Counters before the user exists anywhere.
    const lusersBefore = await lusers(hubOper);
    const hubMapBefore = await mapCounts(hubOper);

    // P1 on the hub (hold on, in the channel); A on the leaf attaches as
    // its alias: one session across both servers.
    const p1 = await createSaslBouncerClient(account, password, { nick: X });
    bouncers.push(p1.client);
    expect(p1.nick, 'P1 registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(p1.client)).toBe(true);
    const sess = (await bouncerInfo(p1.client))?.sessionId ?? '';
    expect(sess, 'the session has an id').not.toBe('');
    p1.client.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const a = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('hy') });
    bouncers.push(a.client);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1.client))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session (live=2)').toBe(2);
    ghosts.push({ on: 'hub', nick: X }, { on: 'leaf', nick: X });

    let hubGhost = '';
    let leafGhost = '';
    let sinceIso = '';
    const marks = { hub: 0, leaf: 0, slot: 0 };
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // The leaf promotes A (its primary is gone); then both sockets drop:
      // the one session is held on both servers.
      let leafPrimary = '';
      for (let i = 0; i < 10 && !leafPrimary; i++) {
        const st = await check(leafOper, X);
        if (st.primary?.locality === 'local') leafPrimary = st.primary.numeric;
        else await sleep(500);
      }
      expect(leafPrimary, 'the leaf promoted A to primary').toMatch(/^[A-Za-z0-9[\]]{5}$/);
      disconnectAbruptly(p1.client);
      disconnectAbruptly(a.client);
      bouncers.length = 0;
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'held on the hub').toMatch(/HOLDING/);
      expect(await waitSessionState(leafOper, X, /HOLDING/), 'held on the leaf').toMatch(/HOLDING/);
      hubGhost = (await check(hubOper, X)).primary?.numeric ?? '';
      leafGhost = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(await checkSessionId(hubOper, X), "the hub's ghost is in the session").toBe(sess);
      expect(await checkSessionId(leafOper, X), "the leaf's ghost is in the same session").toBe(sess);
      if (hub2WasLinked) await dropHub2(hubOper);
      marks.hub = hubObs.allParsedLines.length;
      marks.leaf = leafObs.allParsedLines.length;
      marks.slot = slotObs.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // The lower full numeric keeps; the other server's ghost becomes its
    // record of the keeper.
    const leafKeeps = leafGhost < hubGhost;
    const keeper = leafKeeps ? LEAF_NAME : HUB_NAME;
    const kept = leafKeeps ? leafGhost : hubGhost;
    const dropped = leafKeeps ? hubGhost : leafGhost;

    // One face everywhere.
    expect(await whoisServer(hubOper, X), 'the hub places X on the keeper').toBe(keeper);
    expect(await whoisServer(leafOper, X), 'the leaf places X on the keeper').toBe(keeper);
    expect(await whoisServer(slotObs, X), 'the slot places X on the keeper').toBe(keeper);
    expect((await check(hubOper, X)).primary?.numeric, "the hub's X is the keeper's ghost").toBe(kept);
    expect((await check(leafOper, X)).primary?.numeric, "the leaf's X is the keeper's ghost").toBe(kept);
    // Still one held session, under its id, on both servers.
    expect(await sessionState(hubOper, X), 'the session still holds (hub)').toMatch(/HOLDING/);
    expect(await sessionState(leafOper, X), 'the session still holds (leaf)').toMatch(/HOLDING/);
    expect(await checkSessionId(hubOper, X), 'the hub keeps the session id').toBe(sess);
    expect(await checkSessionId(leafOper, X), 'the leaf keeps the session id').toBe(sess);

    // Counters, read before any new hub client: the ghost that became a
    // record of the keeper left the local domain of its server and is
    // counted behind the keeper's link.
    const lusersAfter = await lusers(hubOper);
    const hubMapAfter = await mapCounts(hubOper);
    const leafKey = LEAF_NAME.toLowerCase();
    expect(lusersAfter.localAnnounced, 'local announced users (265) on the hub')
      .toBe(lusersBefore.localAnnounced + (leafKeeps ? 0 : 1));
    expect(lusersAfter.localClients, 'local clients (255) on the hub back at baseline')
      .toBe(lusersBefore.localClients);
    expect(hubMapAfter.get(leafKey), "the hub counts the leaf's clients")
      .toBe((hubMapBefore.get(leafKey) ?? 0) + (leafKeeps ? 1 : 0));

    // X3 (its oper client is a hub client: closed again before the end
    // counters).
    const o3 = await createOperClient();
    expect(await x3Numnick(o3, X), "X3 holds the keeper's numeric").toBe(kept);
    try { o3.send('QUIT'); o3.close(); } catch { /* gone */ }

    // No QUIT or JOIN of X for any observer.
    expect(quitJoinOf(hubObs, marks.hub, X), 'the hub observer saw no QUIT/JOIN of X').toEqual([]);
    expect(quitJoinOf(leafObs, marks.leaf, X), 'the leaf observer saw no QUIT/JOIN of X').toEqual([]);
    expect(quitJoinOf(slotObs, marks.slot, X), 'the slot observer saw no QUIT/JOIN of X').toEqual([]);

    // The slot: no Q, no KILL; when the hub's ghost was the one dropped, one
    // BX P from it to the keeper and no N for the keeper.
    const slotLines = leafKeeps
      ? await waitParsedServerLines(SLOT.container, sinceIso,
        ls => ls.some(l => new RegExp(` BX P ${reEscape(hubGhost)} ${reEscape(leafGhost)} `).test(l)))
      : parsedServerLines(SLOT.container, sinceIso);
    expect(quitsOf(slotLines, hubGhost), 'no Q from the hub ghost reached the slot').toEqual([]);
    expect(killsOf(slotLines, [hubGhost, leafGhost]), 'no KILL reached the slot').toEqual([]);
    if (leafKeeps) {
      const swaps = slotLines.filter(l => new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(hubGhost)} ${reEscape(leafGhost)} `).test(l));
      expect(swaps, "exactly one BX P from the hub's ghost to the keeper reached the slot").toHaveLength(1);
      expect(nickIntros(slotLines, X).filter(l => introNumeric(l) === leafGhost),
        "no N for the keeper reached the slot").toEqual([]);
    }
    for (const [name, c] of [['hub', 'nefarious'], ['leaf', 'nefarious2']] as const) {
      expect(killsOf(parsedServerLines(c, sinceIso), [hubGhost, leafGhost]),
        `no KILL reached the ${name}`).toEqual([]);
    }

    // A network KILL ends it everywhere, and every count returns to where
    // it was before the user existed. Sent from the server whose ghost was
    // dropped: there the user is now the remote record the drop made, and
    // that record must leave through the remote exit path, which releases
    // the keeper's count. (A KILL on the keeper's own server reaches the
    // other server as BX X, whose removal skips that count for any held
    // ghost a burst introduced: a separate, known gap, not this path.)
    (leafKeeps ? hubOper : leafOper).send(`KILL ${X} :w3 held-vs-held cleanup`);
    await sleep(3000);
    expect(await whoisServer(hubOper, X), 'X is gone from the hub').toBeNull();
    const lusersEnd = await lusers(hubOper);
    const hubMapEnd = await mapCounts(hubOper);
    expect(lusersEnd.localAnnounced, 'local announced users (265) back at baseline').toBe(lusersBefore.localAnnounced);
    expect(hubMapEnd.get(leafKey), "the hub's count of the leaf's clients back at baseline")
      .toBe(hubMapBefore.get(leafKey) ?? 0);
    expect(dropped, 'the dropped ghost differs from the kept one').not.toBe(kept);
  }, 240_000);

  it('a live login in no session meets the hub\'s held ghost: the classic rules decide (D-LH open)', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hz');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    const g = await createSaslBouncerClient(account, password, { nick: X });
    bouncers.push(g.client);
    expect(g.nick, 'G registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(g.client)).toBe(true);
    ghosts.push({ on: 'hub', nick: X });

    let gNum = '';
    let c!: RawSocketClient;
    let cMark = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      disconnectAbruptly(g.client);
      bouncers.splice(bouncers.indexOf(g.client), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'G is held on the hub').toMatch(/HOLDING/);
      gNum = (await check(hubOper, X)).primary?.numeric ?? '';

      // C on the leaf: the same account with hold off (the leaf's own
      // preference; the hub never hears it while split), in no session.
      const c0 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('hz0') });
      expect(await bouncerDisableHold(c0.client), 'hold off on the leaf').toBe(true);
      c0.client.send('QUIT');
      c0.client.close();
      await sleep(1500);
      const rc = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      c = rc.client;
      clients.push(c);
      expect(rc.nick, 'C registered as X on the leaf').toBe(X);
      expect((await bouncerInfo(c))?.state, 'C is in no session').toBe('none');
      if (hub2WasLinked) await dropHub2(hubOper);
      cMark = c.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // C is KILLed (the older nick, G's, wins), once.
    const ended = closedOrKilled(c, cMark);
    expect(ended.length, 'C is killed').toBeGreaterThan(0);
    const killsSeen = c.allParsedLines.slice(cMark).filter(m => m.command === 'KILL').length;
    const errorsSeen = c.allParsedLines.slice(cMark).filter(m => m.command === 'ERROR').length;
    expect(killsSeen, 'C is told of one KILL at most').toBeLessThanOrEqual(1);
    expect(errorsSeen, 'C is closed once').toBe(1);
    // G survives everywhere: never "C killed and G gone".
    expect(await sessionState(hubOper, X), 'G still holds on the hub').toMatch(/HOLDING/);
    expect((await check(hubOper, X)).primary?.numeric, "the hub's X is G").toBe(gNum);
    expect(await whoisServer(hubOper, X), 'the hub places X on itself').toBe(HUB_NAME);
    expect(await whoisServer(leafOper, X), 'the leaf places X on the hub').toBe(HUB_NAME);
    expect(await whoisServer(slotObs, X), 'the slot places X on the hub').toBe(HUB_NAME);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds G's numeric").toBe(gNum);
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(killsOf(slotLines, [gNum]), 'no KILL of G reached the slot').toEqual([]);
    expect(quitsOf(slotLines, gNum), 'no Q from G reached the slot').toEqual([]);
  }, 240_000);

  // RETIRED (W3 Task 10): needs the hub's ghost held with A2, a hub
  // device, live at the relink (a ,Hp ghost). A dropped socket now goes
  // through the disconnect rule a QUIT does: P1's drop hands the session to
  // A2 at once, and a held ghost of ours with a live device of its own
  // copy lasts one tick at most, by any route (a later login revives the
  // ghost or, elsewhere, takes the session by the BX C session move; a
  // restart restores ghosts with no devices). The same steps now meet two
  // live primaries of one nick (A2 older, P3 newer, two sessions): the
  // same-nick merge (D.2), as bouncer-split-merge-legacy-swap covers it.
  it.skip('a held ghost with a live device meets a newer login of the nick: the login joins its session, nobody is killed', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('ha');
    const chan = uniqueChannel('w3ha');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P1 on the hub, hold on; A2 attaches as its alias; P1's socket drops:
    // held, with A2 live.
    const r1 = await createSaslBouncerClient(account, password, { nick: X });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X').toBe(X);
    expect(await bouncerEnableHold(p1)).toBe(true);
    ghosts.push({ on: 'hub', nick: X });
    // In a channel, which A2 then shares.
    p1.send(`JOIN ${chan}`);
    await p1.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1500);
    const r2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('hb') });
    const a2 = r2.client;
    bouncers.push(a2);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A2 attached to P1's session (live=2)").toBe(2);
    const sessHub = (await bouncerInfo(a2))?.sessionId ?? '';
    p1.close();
    bouncers.splice(bouncers.indexOf(p1), 1);
    let state = '';
    for (let i = 0; i < 10 && state !== 'holding'; i++) {
      await sleep(500);
      state = (await bouncerInfo(a2))?.state ?? '';
    }
    expect(state, 'the hub session holds with A2 live').toBe('holding');
    const gNum = (await check(hubOper, X)).primary?.numeric ?? '';
    const a2Num = (await check(hubOper, X)).aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(a2Num, "A2 is the hub session's alias").toMatch(/^[A-Za-z0-9[\]]{5}$/);

    let p3!: RawSocketClient;
    let p3Num = '';
    let m2 = 0;
    let m3 = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P3 on the leaf takes nick X (newer than the ghost's): its own session.
      await sleep(1500);
      const r3 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      p3 = r3.client;
      bouncers.push(p3);
      expect(r3.nick, 'P3 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p3)).toBe(true);
      const info3 = await bouncerInfo(p3);
      expect(info3?.state, 'P3 has a live session on the leaf').toBe('active');
      expect(info3?.sessionId, 'the leaf made a session of its own').not.toBe(sessHub);
      p3Num = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(p3Num, "P3 is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      if (hub2WasLinked) await dropHub2(hubOper);
      m2 = a2.allParsedLines.length;
      m3 = p3.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // Nothing ends a live device: A2 and P3 both stay connected.
    const end2 = closedOrKilled(a2, m2);
    const end3 = closedOrKilled(p3, m3);
    expect(end3, `P3 is not killed (${end3.join(' | ')})`).toEqual([]);
    expect(end2, `A2 is not closed (${end2.join(' | ')})`).toEqual([]);
    p3.send('PING :held-live-p3');
    expect((await p3.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'held-live-p3', 8000)).command,
    'P3 is still connected').toBe('PONG');

    // The ghost's nick is older: at N time the hub keeps it and the leaf
    // makes P3 an alias of it, filed under the hub's own session. A held
    // ghost an alias attaches to then hands that alias the session (the
    // cross-server session move): P3 is the session's primary everywhere,
    // A2 its alias, the ghost gone. Nothing was killed; one face.
    expect(await whoisServer(hubOper, X), 'the hub places X on the leaf (P3)').toBe(LEAF_NAME);
    expect(await whoisServer(leafOper, X), 'the leaf places X on itself (P3)').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, X), 'the slot places X on the leaf (P3)').toBe(LEAF_NAME);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds P3's numeric").toBe(p3Num);
    const hubState = await check(hubOper, X);
    expect(hubState.primary?.numeric, "the hub's X is P3").toBe(p3Num);
    expect(await checkSessionId(hubOper, X), "the hub files P3 under its own session").toBe(sessHub);
    expect(hubState.aliases.map(al => al.numeric), "A2 stays in that session").toContain(a2Num);
    expect(hubState.aliases.filter(al => al.numeric !== a2Num).map(al => al.numeric),
      'the hub files no other device').toEqual([]);
    const leafState = await check(leafOper, X);
    expect(leafState.primary?.numeric, "the leaf's X is P3").toBe(p3Num);
    // One session, one id: the leaf's record, which the merge made follow
    // the hub's ghost, takes the hub's session id (the hub keeps it), so
    // every later BS A / BS D / BX P / BS X of either server names a record
    // the other has.
    expect(await checkSessionId(leafOper, X), "the leaf's record takes the hub's session id").toBe(sessHub);
    // The hub's session-move BX P names that id: the leaf puts P3 in its
    // primary slot and takes P3 off its alias roster. (Soft: one run shows
    // each of these and the hold below.)
    expect.soft(sessionSlot(leafState), "the leaf's record has P3 in its primary slot").toBe(p3Num);
    expect.soft(leafState.aliases.map(al => al.numeric), 'the leaf does not list P3 as its own alias')
      .not.toContain(p3Num);
    // Neither server files a device of anyone else.
    expect(leafState.aliases.filter(al => al.numeric !== a2Num && al.numeric !== p3Num).map(al => al.numeric),
      'the leaf files no other device').toEqual([]);
    // The link burst told the leaf of A2, the live alias of the hub's held
    // session (BX C naming the ghost); the leaf files it in the record
    // that follows the hub's session, and the session move's BX P points it
    // at P3.
    const a2Row = leafState.aliases.find(al => al.numeric === a2Num);
    expect(a2Row?.primaryNumeric, "the leaf was told of the hub's live alias A2: P3's alias there").toBe(p3Num);
    // A2's lines reach the leaf: an alias of a primary on another server
    // speaks under its own numeric toward that server, which must know it.
    const leafObs = await channelObserver(leafHost, leafPort, chan);
    clients.push(leafObs);
    await sleep(1500);    // its JOIN reaches the hub first
    a2.send(`PRIVMSG ${chan} :held-live-a2-${a2Num}`);
    const heard = await leafObs.waitForParsedLine(
      m => m.command === 'PRIVMSG' && (m.params[m.params.length - 1] ?? '') === `held-live-a2-${a2Num}`, 8000)
      .catch(() => null);
    expect(heard?.source?.nick ?? null, "a leaf user hears A2 (as X)").toBe(X);

    // The slot: no KILL, no Q of either, and P3 never introduced.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(killsOf(slotLines, [gNum, p3Num]), 'no KILL reached the slot').toEqual([]);
    expect(quitsOf(slotLines, gNum), 'no Q from the ghost reached the slot').toEqual([]);
    expect(nickIntros(slotLines, X).filter(l => introNumeric(l) === p3Num), 'no N for P3 reached the slot').toEqual([]);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(gNum)} ${reEscape(p3Num)} `).test(l)),
      "the slot swapped the ghost's face to P3 once").toHaveLength(1);

    // P3 is the primary of the leaf's record, so its dropped socket holds
    // the session there.
    disconnectAbruptly(p3);
    bouncers.splice(bouncers.indexOf(p3), 1);
    ghosts.push({ on: 'leaf', nick: X });
    expect(await waitSessionState(leafOper, X, /HOLDING/), "P3's socket dropped: the leaf holds the session")
      .toMatch(/HOLDING/);
    const heldState = await check(leafOper, X);
    const leafRecord = recordId(heldState);
    expect(leafRecord, "the leaf's record's id (CHECK)").not.toBe('');
    expect(sessionSlot(heldState), "the leaf's record still has P3's ghost in its primary slot").toBe(p3Num);
    expect(heldState.aliases.map(al => al.numeric), 'and not on its roster').not.toContain(p3Num);

    // A leaf oper KILLs it: the leaf ends its record and stays up (a client
    // both in the primary slot and on the roster would be exited twice).
    leafOper.send(`KILL ${X} :w3 held-vs-live kill`);
    await sleep(3000);
    leafOper.send('PING :leaf-alive');
    expect((await leafOper.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'leaf-alive', 8000)).command,
    'the leaf is still up').toBe('PONG');
    expect(await linkPresent(hubOper, LEAF_NAME, 8000), 'the leaf is still linked').toBe(true);
    // By the record's id, not by the nick: CHECK of a vanished nick reads
    // the same as a deleted record.
    expect(await hasRecord(leafOper, leafRecord), "the leaf's record is gone").toBe(false);
    expect(await whoisServer(hubOper, X), 'X is gone from the hub').toBeNull();
    expect(await whoisServer(leafOper, X), 'X is gone from the leaf').toBeNull();
    expect(await whoisServer(slotObs, X), 'X is gone from the slot').toBeNull();
    // The KILL ends the whole session (#12): the leaf knows A2 (the link
    // burst told it), so its session teardown exits A2 too, and the hub
    // closes it on the BX X -- its socket, with no ERROR line (a BX X for
    // an alias of ours closes the connection), so A2 stops answering.
    a2.send('PING :after-leaf-kill');
    const a2Pong = await a2.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'after-leaf-kill', 5000)
      .catch(() => null);
    expect(a2Pong, "the KILL on the leaf ends A2, the hub's alias, too").toBeNull();
    bouncers.splice(bouncers.indexOf(a2), 1);
  }, 240_000);

  // RETIRED (W3 Task 10): needs the hub's ghost held with A2 live under
  // the newer nick at the relink. P1's dropped socket now hands the session
  // to A2 at once (see the case above), so the relink meets two live
  // primaries of one nick, the older (P3) keeping: the same-nick merge the
  // hub loses, which bouncer-split-merge-legacy-swap covers (one BX P of
  // the hub's face to the leaf user on the slot, no Q, no KILL).
  it.skip('a held ghost with a live device whose nick is newer yields: its device follows the older login', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hy');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // P1 on the hub under another nick, hold on; A2 attaches as its alias.
    const r1 = await createSaslBouncerClient(account, password, { nick: uniqueNick('hz') });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(await bouncerEnableHold(p1)).toBe(true);
    await sleep(1500);
    const r2 = await createSaslBouncerClient(account, password, { nick: uniqueNick('hb') });
    const a2 = r2.client;
    bouncers.push(a2);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, "A2 attached to P1's session (live=2)").toBe(2);
    const sessHub = (await bouncerInfo(a2))?.sessionId ?? '';

    let p3!: RawSocketClient;
    let p3Num = '';
    let gNum = '';
    let a2Num = '';
    let sessLeaf = '';
    let m2 = 0;
    let m3 = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P3 on the leaf takes X first: its nick is the older one.
      const r3 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      p3 = r3.client;
      bouncers.push(p3);
      expect(r3.nick, 'P3 registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(p3)).toBe(true);
      const info3 = await bouncerInfo(p3);
      sessLeaf = info3?.sessionId ?? '';
      expect(sessLeaf, 'the leaf made a session of its own').not.toBe(sessHub);
      p3Num = (await check(leafOper, X)).primary?.numeric ?? '';
      expect(p3Num, "P3 is the leaf session's primary").toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // Then P1 takes X on the hub (lastnick has 1 s resolution) and its
      // socket drops: held, with A2 live, under the newer nick.
      await sleep(1500);
      p1.send(`NICK ${X}`);
      await p1.waitForLine(new RegExp(` NICK :?${reEscape(X)}`, 'i'), 8000);
      await sleep(1000);
      p1.close();
      bouncers.splice(bouncers.indexOf(p1), 1);
      let state = '';
      for (let i = 0; i < 10 && state !== 'holding'; i++) {
        await sleep(500);
        state = (await bouncerInfo(a2))?.state ?? '';
      }
      expect(state, 'the hub session holds with A2 live').toBe('holding');
      ghosts.push({ on: 'hub', nick: X });
      const hubState = await check(hubOper, X);
      gNum = hubState.primary?.numeric ?? '';
      a2Num = hubState.aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
      expect(a2Num, "A2 is the hub session's alias").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      if (hub2WasLinked) await dropHub2(hubOper);
      m2 = a2.allParsedLines.length;
      m3 = p3.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // Nothing ends a live device.
    const end2 = closedOrKilled(a2, m2);
    const end3 = closedOrKilled(p3, m3);
    expect(end2, `A2 is not closed (${end2.join(' | ')})`).toEqual([]);
    expect(end3, `P3 is not killed (${end3.join(' | ')})`).toEqual([]);
    a2.send('PING :yield-a2');
    expect((await a2.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === 'yield-a2', 8000)).command,
    'A2 is still connected').toBe('PONG');

    // P3's nick is older: it keeps X. The hub's ghost yields: it leaves,
    // and its session -- A2 with it -- follows P3 under P3's session id.
    expect(await whoisServer(hubOper, X), 'the hub places X on the leaf (P3)').toBe(LEAF_NAME);
    expect(await whoisServer(leafOper, X), 'the leaf places X on itself (P3)').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, X), 'the slot places X on the leaf (P3)').toBe(LEAF_NAME);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds P3's numeric").toBe(p3Num);
    const hubState = await check(hubOper, X);
    expect(hubState.primary?.numeric, "the hub's X is P3").toBe(p3Num);
    expect(await checkSessionId(hubOper, X), "the hub's session takes P3's session id").toBe(sessLeaf);
    expect(hubState.aliases.map(al => al.numeric), 'A2 follows P3 on the hub').toContain(a2Num);
    expect(hubState.aliases.filter(al => al.numeric !== a2Num).map(al => al.numeric),
      'the hub files no other device').toEqual([]);
    const leafState = await check(leafOper, X);
    expect(leafState.primary?.numeric, "the leaf's X is P3").toBe(p3Num);
    expect(leafState.aliases.map(al => al.numeric), 'the leaf files A2 under P3 (announced at the yield)').toContain(a2Num);
    expect(leafState.aliases.filter(al => al.numeric !== a2Num).map(al => al.numeric),
      'the leaf files no other device').toEqual([]);

    // The slot: the ghost's face swapped to P3 once, no Q, no KILL, and no N
    // for P3 (it would collide with the swapped face).
    const swap = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(gNum)} ${reEscape(p3Num)} `);
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso, ls => ls.some(l => swap.test(l)));
    expect(slotLines.filter(l => swap.test(l)), "the slot swapped the ghost's face to P3 once").toHaveLength(1);
    expect(quitsOf(slotLines, gNum), 'no Q from the ghost reached the slot').toEqual([]);
    expect(killsOf(slotLines, [gNum, p3Num]), 'no KILL reached the slot').toEqual([]);
    expect(nickIntros(slotLines, X).filter(l => introNumeric(l) === p3Num), 'no N for P3 reached the slot').toEqual([]);
    // The leaf learned the ghost left without a Q.
    expect(quitsOf(parsedServerLines('nefarious2', sinceIso), gNum), 'the leaf got no Q from the ghost').toEqual([]);
  }, 240_000);

  (RUN_RESTART ? it : it.skip)('a user who failed over during a hub restart is not killed', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hr');
    const { host: leafHost, port: leafPort } = leafAddress();

    let hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);

    // A on the hub, held; its record persists (the persist tick is 5 s).
    const a = await createSaslBouncerClient(account, password, { nick: X });
    expect(a.nick, 'A registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(a.client)).toBe(true);
    ghosts.push({ on: 'hub', nick: X });
    await sleep(1000);
    disconnectAbruptly(a.client);
    expect(await waitSessionState(hubOper, X, /HOLDING/), 'A is held on the hub').toMatch(/HOLDING/);
    await sleep(8000);
    hubOper.close();
    clients.splice(clients.indexOf(hubOper), 1);

    // The hub goes down; B logs in on the leaf meanwhile.
    execFileSync('docker', ['stop', 'nefarious'], { encoding: 'utf8' });
    let b!: RawSocketClient;
    let bNum = '';
    let bMark = 0;
    const sinceIso = new Date().toISOString();
    try {
      const rb = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: X });
      b = rb.client;
      bouncers.push(b);
      expect(rb.nick, 'B registered as X on the leaf').toBe(X);
      expect(await bouncerEnableHold(b)).toBe(true);
      const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
      clients.push(leafOper);
      bNum = (await check(leafOper, X)).primary?.numeric ?? '';
      bMark = b.allParsedLines.length;
    } finally {
      execFileSync('docker', ['start', 'nefarious'], { encoding: 'utf8' });
    }
    await waitIrcdReady('nefarious', PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
    hubOper = await ircOper();
    clients.push(hubOper);
    if (hub2WasLinked) await dropHub2(hubOper);
    // The restored ghost's burst is gated while it settles (up to 30 s).
    await sleep(35_000);

    const ended = closedOrKilled(b, bMark);
    expect(ended, `B is not killed (${ended.join(' | ')})`).toEqual([]);
    expect(await whoisServer(hubOper, X), 'the hub routes X to the leaf').toBe(LEAF_NAME);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    expect(await whoisServer(slotObs, X), 'the slot routes X to the leaf').toBe(LEAF_NAME);
    expect((await bouncerInfo(b))?.state, "B's session is live").toBe('active');
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds B's numeric").toBe(bNum);
    expect(killsOf(parsedServerLines('nefarious2', sinceIso), [bNum]), 'the leaf got no KILL of B').toEqual([]);
    // The slot's wire: B introduced once, no KILL of it, no Q from it.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(nickIntros(slotLines, X).filter(l => introNumeric(l) === bNum), 'one N for B reached the slot')
      .toHaveLength(1);
    expect(killsOf(slotLines, [bNum]), 'no KILL of B reached the slot').toEqual([]);
    expect(quitsOf(slotLines, bNum), 'no Q from B reached the slot').toEqual([]);
  }, 400_000);

  (RUN_RESTART ? it : it.skip)('one session held on both sides across a simultaneous restart: one face, no QUIT or JOIN', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('hq');
    const chan = uniqueChannel('w3hq');
    const { host: leafHost, port: leafPort } = leafAddress();

    let hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    slotObs.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    let leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    // One session on both servers: P1 on the hub, A its alias on the leaf.
    const p1 = await createSaslBouncerClient(account, password, { nick: X });
    expect(p1.nick, 'P1 registered as X on the hub').toBe(X);
    expect(await bouncerEnableHold(p1.client)).toBe(true);
    const sess = (await bouncerInfo(p1.client))?.sessionId ?? '';
    p1.client.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const a = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('hk') });
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1.client))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session (live=2)').toBe(2);
    ghosts.push({ on: 'hub', nick: X }, { on: 'leaf', nick: X });

    // Split; the leaf promotes A; both sockets drop: held on both servers,
    // and both records persist.
    hubOper.send(`SQUIT ${LEAF_NAME} :hard-mode restart case`);
    expect(await waitLink(hubOper, LEAF_NAME, false, 20_000), 'the leaf split').toBe(true);
    await sleep(3000);
    disconnectAbruptly(p1.client);
    disconnectAbruptly(a.client);
    expect(await waitSessionState(hubOper, X, /HOLDING/), 'held on the hub').toMatch(/HOLDING/);
    expect(await waitSessionState(leafOper, X, /HOLDING/), 'held on the leaf').toMatch(/HOLDING/);
    expect(await checkSessionId(leafOper, X), "the leaf's ghost is in the session").toBe(sess);
    await sleep(8000);
    for (const c of [hubOper, leafOper]) { try { c.close(); } catch { /* */ } }
    clients.splice(clients.indexOf(hubOper), 1);
    clients.splice(clients.indexOf(leafOper), 1);
    const slotMark = slotObs.allParsedLines.length;

    // Both restart at once; each restores a ghost for the session.
    execFileSync('docker', ['restart', 'nefarious', 'nefarious2'], { encoding: 'utf8' });
    await waitIrcdReady('nefarious', PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    await waitIrcdReady('nefarious2', leafHost, leafPort);
    // Observers join the channel while the restored ghosts' bursts are
    // still gated (they settle for up to 30 s).
    const hubObs = await channelObserver(PRIMARY_SERVER.host, PRIMARY_SERVER.port, chan);
    clients.push(hubObs);
    const leafObs = await channelObserver(leafHost, leafPort, chan);
    clients.push(leafObs);
    const hubMark = hubObs.allParsedLines.length;
    const leafMark = leafObs.allParsedLines.length;
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
    hubOper = await ircOper();
    clients.push(hubOper);
    if (hub2WasLinked) await dropHub2(hubOper);
    leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    await sleep(40_000);

    // One face on every server, still one held session under its id.
    const hubX = (await check(hubOper, X)).primary?.numeric ?? '';
    const leafX = (await check(leafOper, X)).primary?.numeric ?? '';
    expect(hubX, 'the hub and the leaf agree on X').toBe(leafX);
    const keeper = await whoisServer(hubOper, X);
    expect(keeper, 'X exists').not.toBeNull();
    expect(await whoisServer(leafOper, X), 'the leaf places X where the hub does').toBe(keeper);
    expect(await whoisServer(slotObs, X), 'the slot places X where the hub does').toBe(keeper);
    expect(await sessionState(hubOper, X), 'the session holds (hub)').toMatch(/HOLDING/);
    expect(await sessionState(leafOper, X), 'the session holds (leaf)').toMatch(/HOLDING/);
    expect(await checkSessionId(hubOper, X), 'the hub keeps the session id').toBe(sess);
    expect(await checkSessionId(leafOper, X), 'the leaf keeps the session id').toBe(sess);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), "X3 holds the face's numeric").toBe(hubX);

    // No QUIT or JOIN of X for the fork observers; the slot saw X come back
    // once (the hub's restart split it) and nothing after.
    expect(quitJoinOf(hubObs, hubMark, X), 'the hub observer saw no QUIT/JOIN of X').toEqual([]);
    expect(quitJoinOf(leafObs, leafMark, X), 'the leaf observer saw no QUIT/JOIN of X').toEqual([]);
    const slotSeen = quitJoinOf(slotObs, slotMark, X);
    const lastQuit = slotSeen.map(l => / QUIT /.test(l)).lastIndexOf(true);
    const after = slotSeen.slice(lastQuit + 1);
    expect(after.filter(l => / JOIN /.test(l)), 'the slot saw X rejoin once after the restart').toHaveLength(1);
  }, 400_000);
});
