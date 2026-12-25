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
  lastNick,
  linkPresent,
  waitLink,
  type CheckBouncerState,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * One session, held on one fork server and live on the other: the live
 * copy wins (user decision 2026-10-24).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user's session can be held as
 * a ghost on the hub (its socket dropped during a split, or the hub
 * restarted and restored it) while the same session is live on the leaf
 * (an alias there was promoted when the hub left). When the user changed
 * nick on the leaf meanwhile, nothing meets at N time; at the relink the
 * leaf announces the session live (BS C "active") and the hub, holding a
 * ghost of it, yields: the ghost leaves (a Q toward the slot, BX X toward
 * the leaf) and the hub's record follows the live primary. The leaf's own
 * record keeps it: the hub's burst (its ghost, a BS A for it) never
 * replaces the leaf's live primary, and the leaf's post-burst reconcile
 * never demotes it into the departing ghost.
 *
 * Before the fix the hub yielded only to the server its record named as
 * the session's origin -- itself -- so it kept the ghost: two faces of
 * one session on every server (the old nick held on the hub, the new one
 * live on the leaf), and the hub's hold expiry later ended the session
 * under the live user.
 *
 * The bed's multi profile also links hub2 (an older third fork server)
 * to the hub; the prod graph has two fork servers, so each case takes
 * hub2 off while it runs. The restart case runs only with
 * RUN_RESTART_TESTS=1: it restarts the hub's container. Since a clean
 * shutdown keeps only what a disconnect would hold (2026-11-06, bouncer
 * crash restore M3), a session with a device on the leaf is not kept by
 * the hub's clean stop at all: the restart case asserts that the hub
 * restores nothing of it, and that the leaf's live copy carries on with
 * one face; the restored-ghost-yields half it used to cover no longer
 * arises from a restart (a held ghost meeting its live copy is covered by
 * the split cases above).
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

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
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

/** Poll sessionState() until it matches `re` (up to ~15 s); the last reading. */
async function waitSessionState(op: RawSocketClient, nick: string, re: RegExp): Promise<string> {
  let s = '';
  for (let i = 0; i < 10 && !re.test(s); i++) s = await sessionState(op, nick);
  return s;
}

/** The record's own primary slot ("BouncerSession:: <sessid> <state> <hs_client|->"). */
function sessionSlot(st: CheckBouncerState): string | undefined {
  const line = st.rawLines.find(l => /^BouncerSession::/.test(l));
  return line ? line.trim().split(/\s+/)[3] : undefined;
}

/** The id of the bouncer session CHECK -b files `nick` under ('' when none). */
async function checkSessionId(op: RawSocketClient, nick: string): Promise<string> {
  const st = await check(op, nick);
  const from = st.rawLines.findIndex(l => /Bouncer Session::/.test(l));
  const line = from < 0 ? '' : st.rawLines.slice(from).find(l => /Session ID::/.test(l)) ?? '';
  return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
}

/**
 * The leaf's record of the session keeps A, its own live primary, through
 * the relink: live, A in its primary slot, A not on its alias roster; A
 * was told of no rename since line `mark` and still carries `nick`.
 */
async function leafRecordKeeps(leafOper: RawSocketClient, a: RawSocketClient, nick: string,
  aNum: string, mark: number, sess: string): Promise<void> {
  const leafSt = await check(leafOper, nick);
  expect(leafSt.rawLines.find(l => /Session state::/.test(l)) ?? '', "the leaf's record is live").toMatch(/ACTIVE/);
  expect(sessionSlot(leafSt), "the leaf's record has A in its primary slot").toBe(aNum);
  expect(leafSt.primary?.numeric, "the leaf's nick is A").toBe(aNum);
  expect(leafSt.aliases.map(al => al.numeric), 'A is not demoted to an alias').not.toContain(aNum);
  expect(await checkSessionId(leafOper, nick), 'under the session id').toBe(sess);
  const renames = a.allParsedLines.slice(mark).filter(m => m.command === 'NICK');
  expect(renames.map(m => m.raw), 'A was told of no rename').toEqual([]);
  expect(lastNick(a).toLowerCase(), 'A still carries its nick').toBe(nick.toLowerCase());
  const info = await bouncerInfo(a);
  expect(info?.state, "A's session is live").toBe('active');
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

/** Wait until `c` answers a PING. */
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

/** Move `c` to `nick` and wait for its echo. */
async function renick(c: RawSocketClient, nick: string): Promise<void> {
  c.send(`NICK ${nick}`);
  await c.waitForLine(new RegExp(` NICK :?${reEscape(nick)}`, 'i'), 8000);
}

describe('bouncer: one session held on one server and live on the other: the live copy wins', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const ghosts: { on: 'hub' | 'leaf'; nick: string }[] = [];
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
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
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
        try { op?.send(`KILL ${g.nick} :live-wins cleanup`); } catch { /* gone */ }
      }
      await sleep(1500);
      for (const op of [hubOp, leafOp]) {
        try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
      }
    }
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('lwc') });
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
  }, 150_000);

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

  /** P1 on the hub as `nick` (hold on, in `chan`), and an alias of it on the leaf. */
  async function sessionOnBoth(account: string, password: string, nick: string, chan: string,
    slotObs: RawSocketClient | null): Promise<{ p1: RawSocketClient; a: RawSocketClient; sess: string }> {
    const { host: leafHost, port: leafPort } = leafAddress();
    const r1 = await createSaslBouncerClient(account, password, { nick });
    const p1 = r1.client;
    bouncers.push(p1);
    expect(r1.nick, 'P1 registered as X on the hub').toBe(nick);
    expect(await bouncerEnableHold(p1)).toBe(true);
    const sess = (await bouncerInfo(p1))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    p1.send(`JOIN ${chan}`);
    if (slotObs) {
      await slotObs.waitForLine(new RegExp(`^(?:@\\S+ )?:${reEscape(nick)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);
    } else {
      await sleep(1000);
    }
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('lw') });
    const a = ra.client;
    bouncers.push(a);
    let live = 0;
    for (let i = 0; i < 10 && live < 2; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 2) await sleep(500);
    }
    expect(live, 'A attached to the session on the leaf (live=2)').toBe(2);
    return { p1, a, sess };
  }

  it('one session held on the hub and live on the leaf under another nick: the held ghost yields at the relink', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('lv');
    const Y = uniqueNick('ly');
    const chan = uniqueChannel('w3lv');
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

    const { p1, a, sess } = await sessionOnBoth(account, password, X, chan, slotObs);
    ghosts.push({ on: 'hub', nick: X });

    let ghostNum = '';
    let aNum = '';
    let mA = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P1's socket drops: the hub holds the session. The leaf promoted A
      // when the hub left; A takes another nick there.
      disconnectAbruptly(p1);
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session').toMatch(/HOLDING/);
      ghostNum = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(ghostNum, "the hub's ghost").toMatch(NUMERIC);
      expect(await whoisServer(leafOper, X), 'the leaf promoted A').toBe(LEAF_NAME);
      await renick(a, Y);
      aNum = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(aNum, "A is the leaf's primary, as Y").toMatch(NUMERIC);
      expect((await bouncerInfo(a))?.sessionId, 'A keeps the session id').toBe(sess);
      if (hub2WasLinked) await dropHub2(hubOper);
      mA = a.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // Nothing ends the live device.
    const ended = closedOrKilled(a, mA);
    expect(ended, `A is not closed (${ended.join(' | ')})`).toEqual([]);
    expect(await answers(a, 'live-wins-a'), 'A answers').toBe(true);

    // One face: the held ghost left; the user is Y on the leaf everywhere.
    expect(await whoisServer(hubOper, X), "the hub's held ghost yielded").toBeNull();
    expect(await whoisServer(leafOper, X), 'the leaf has no X').toBeNull();
    expect(await whoisServer(slotObs, X), 'the slot has no X').toBeNull();
    expect(await whoisServer(hubOper, Y), 'the hub places Y on the leaf').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, Y), 'the slot places Y on the leaf').toBe(LEAF_NAME);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), 'X3 has no X').toBeNull();
    expect(await x3Numnick(o3, Y), "X3 holds A's numeric for Y").toBe(aNum);

    // The hub's record of the session follows the live primary.
    const hubY = await check(hubOper, Y);
    expect(hubY.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record is live").toMatch(/ACTIVE/);
    expect(sessionSlot(hubY), "the hub's record has A in its primary slot").toBe(aNum);
    expect(await checkSessionId(hubOper, Y), 'under the same session id').toBe(sess);
    expect((await bouncerInfo(a))?.sessionId, "A's session id").toBe(sess);
    // The leaf's record keeps A, its own live primary. The hub's burst (not
    // gated: nothing of it was restored) carries a BS A for its ghost, which
    // does not replace A; and the leaf's post-burst reconcile reads the
    // ghost as the hub's held copy (the hub announced the session holding),
    // which yields there: A is not demoted into it, nor renamed.
    await leafRecordKeeps(leafOper, a, Y, aNum, mA, sess);

    // The slot heard the ghost leave once and nothing kill A; the leaf
    // heard it leave without a Q.
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso,
      ls => quitsOf(ls, ghostNum).length > 0, 8000);
    expect(quitsOf(slotLines, ghostNum), 'one Q from the ghost reached the slot').toHaveLength(1);
    expect(killsOf(slotLines, [aNum]), 'no KILL of A reached the slot').toEqual([]);
    const leafLines = parsedServerLines('nefarious2', sinceIso);
    expect(quitsOf(leafLines, ghostNum), 'the leaf got no Q from the ghost').toEqual([]);
    expect(killsOf(leafLines, [aNum]), 'the leaf got no KILL of A').toEqual([]);
  }, 300_000);

  // RETIRED (W3 Task 10, 2026-10-27): needs the hub's copy held with its
  // own device C live (P1's socket dropped with C attached) when it yields
  // at the relink. A dropped socket now goes through the disconnect rule a
  // QUIT does (bounce_promote_or_hold): C takes the hub's copy over at
  // once, and a held ghost of ours with a live device of its own copy
  // lasts one event-loop tick at most, by any route (a later login revives
  // the ghost, or elsewhere takes the session by the BX C session move; a
  // restart restores ghosts with no devices). The same steps now meet two
  // live copies of one id under two nicks at the relink, which
  // bouncer-squit-promote-by-location covers ("an alias promoted at a
  // split takes another nick, then meets its old primary"). The rename of
  // the aliases a yield re-points has no other way in on two servers.
  it.skip("the held ghost's own live alias follows the live primary: renamed to its nick, filed under it", async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('la');
    const Y = uniqueNick('lb');
    const chan = uniqueChannel('w3la');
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

    // P1 on the hub (hold on) with A, its alias on the leaf; then C, a
    // second alias, on the hub itself.
    const { p1, a, sess } = await sessionOnBoth(account, password, X, chan, slotObs);
    ghosts.push({ on: 'hub', nick: X });
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('lc') });
    const c = rc.client;
    bouncers.push(c);
    let live = 0;
    for (let i = 0; i < 10 && live < 3; i++) {
      live = (await bouncerInfo(p1))?.live ?? 0;
      if (live < 3) await sleep(500);
    }
    expect(live, 'C attached to the session on the hub (live=3)').toBe(3);
    const cNum = (await check(hubOper, X)).aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(cNum, "C is the hub session's local alias").toMatch(NUMERIC);

    let ghostNum = '';
    let aNum = '';
    let mA = 0;
    let mC = 0;
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // P1's socket drops: the hub holds the session, C still live (a
      // dropped socket holds; it does not promote a live alias). The leaf
      // promoted A when the hub left; A takes another nick there.
      disconnectAbruptly(p1);
      bouncers.splice(bouncers.indexOf(p1), 1);
      expect(await waitSessionState(hubOper, X, /HOLDING/), 'the hub holds the session, C live').toMatch(/HOLDING/);
      ghostNum = (await check(hubOper, X)).primary?.numeric ?? '';
      expect(ghostNum, "the hub's ghost").toMatch(NUMERIC);
      expect(await whoisServer(leafOper, X), 'the leaf promoted A').toBe(LEAF_NAME);
      await renick(a, Y);
      aNum = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(aNum, "A is the leaf's primary, as Y").toMatch(NUMERIC);
      if (hub2WasLinked) await dropHub2(hubOper);
      mA = a.allParsedLines.length;
      mC = c.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });
    await sleep(5000);

    // Nothing ends a live device.
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(closedOrKilled(c, mC), 'C is not closed').toEqual([]);
    expect(await answers(a, 'follow-a'), 'A answers').toBe(true);
    expect(await answers(c, 'follow-c'), 'C answers').toBe(true);

    // C follows the live primary: it takes the primary's nick, and its
    // own socket is told (an alias carries its primary's nick).
    const renamed = c.allParsedLines.slice(mC)
      .filter(m => m.command === 'NICK' && (m.params[0] ?? m.trailing ?? '').toLowerCase() === Y.toLowerCase());
    expect(renamed.map(m => m.raw), 'C was told its nick is now Y').toHaveLength(1);
    // ... by the nick it had (":X!user@host NICK Y"): a client reads a NICK
    // as its own rename only from its current nick.
    expect(renamed[0]?.raw ?? '', "the echo's source is X").toMatch(new RegExp(`^(?:@\\S+ )?:${reEscape(X)}!`, 'i'));
    const hubY = await check(hubOper, Y);
    expect(hubY.primary?.numeric, "the hub's Y is A").toBe(aNum);
    expect(sessionSlot(hubY), "the hub's record has A in its primary slot").toBe(aNum);
    const cRow = hubY.aliases.find(al => al.numeric === cNum);
    expect(cRow?.primaryNumeric, 'the hub files C as an alias of A').toBe(aNum);
    expect(cRow?.nick, "C's nick on the hub").toBe(Y);
    expect(await checkSessionId(hubOper, Y), 'under the same session id').toBe(sess);

    // The leaf keeps A in its record (the hub's ghost had a live alias, so
    // its N read live; the hub announced the session holding, and its copy
    // yielded), and files C, announced by the yield, as A's alias.
    await leafRecordKeeps(leafOper, a, Y, aNum, mA, sess);
    const leafC = (await check(leafOper, Y)).aliases.find(al => al.numeric === cNum);
    expect(leafC?.primaryNumeric, 'the leaf files C as an alias of A').toBe(aNum);

    // The slot heard the ghost leave once and never C.
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso,
      ls => quitsOf(ls, ghostNum).length > 0, 8000);
    expect(quitsOf(slotLines, ghostNum), 'one Q from the ghost reached the slot').toHaveLength(1);
    expect(killsOf(slotLines, [aNum, cNum]), 'no KILL of A or C reached the slot').toEqual([]);
  }, 300_000);

  (RUN_RESTART ? it : it.skip)('the hub restarts while the user changes nick on the leaf: no session ends, one face', async (ctx) => {
    const { account, password } = await prodGraph(ctx);
    const X = uniqueNick('lr');
    const Y = uniqueNick('lz');
    const chan = uniqueChannel('w3lr');
    const { host: leafHost, port: leafPort } = leafAddress();

    let hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);

    const { p1, a, sess } = await sessionOnBoth(account, password, X, chan, null);
    ghosts.push({ on: 'hub', nick: X });
    // The hub's record is written (the persist tick is 5 s).
    await sleep(8000);
    hubOper.close();
    clients.splice(clients.indexOf(hubOper), 1);

    // The hub goes down cleanly (SIGTERM): with A on the leaf a disconnect
    // would not hold the session here, so its clean shutdown deletes the
    // record (M3). The leaf promotes A, which takes another nick.
    execFileSync('docker', ['stop', 'nefarious'], { encoding: 'utf8' });
    bouncers.splice(bouncers.indexOf(p1), 1);
    let aNum = '';
    let mA = 0;
    const sinceIso = new Date().toISOString();
    try {
      let where: string | null = null;
      for (let i = 0; i < 20 && where !== LEAF_NAME; i++) {
        where = await whoisServer(leafOper, X);
        if (where !== LEAF_NAME) await sleep(500);
      }
      expect(where, 'the leaf promoted A').toBe(LEAF_NAME);
      await renick(a, Y);
      aNum = (await check(leafOper, Y)).primary?.numeric ?? '';
      expect(aNum, "A is the leaf's primary, as Y").toMatch(NUMERIC);
      mA = a.allParsedLines.length;
    } finally {
      execFileSync('docker', ['start', 'nefarious'], { encoding: 'utf8' });
    }
    const bootIso = new Date(Date.now() - 1000).toISOString();
    await waitIrcdReady('nefarious', PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    // The hub restored nothing of the session (its clean shutdown did not
    // keep it). ircd.log is the container's stdout: read through docker logs.
    {
      let bootLog = '';
      try {
        bootLog = execFileSync('docker', ['logs', '--since', bootIso, 'nefarious'],
          { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch { /* no log */ }
      expect(bootLog.split('\n').filter(l => l.includes(`restored session ${sess} `)),
        'the hub restored no ghost of the session (M3: a device on the leaf)').toEqual([]);
    }
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
    hubOper = await ircOper();
    clients.push(hubOper);
    if (hub2WasLinked) await dropHub2(hubOper);
    // The same pad as before (a restored session would hold the hub's
    // bursts back while it settles, up to 30 s; other tests' may).
    await sleep(35_000);
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);

    const ended = closedOrKilled(a, mA);
    expect(ended, `A is not closed (${ended.join(' | ')})`).toEqual([]);
    expect(await answers(a, 'live-wins-restart'), 'A answers').toBe(true);

    // One face on every server: Y on the leaf; no X anywhere (the hub
    // restored no ghost of it, above).
    expect(await whoisServer(hubOper, X), 'the hub has no X').toBeNull();
    expect(await whoisServer(leafOper, X), 'the leaf has no X').toBeNull();
    expect(await whoisServer(slotObs, X), 'the slot has no X').toBeNull();
    expect(await whoisServer(hubOper, Y), 'the hub places Y on the leaf').toBe(LEAF_NAME);
    expect(await whoisServer(slotObs, Y), 'the slot places Y on the leaf').toBe(LEAF_NAME);
    const o3 = await createOperClient();
    clients.push(o3 as unknown as RawSocketClient);
    expect(await x3Numnick(o3, X), 'X3 has no X').toBeNull();
    expect(await x3Numnick(o3, Y), "X3 holds A's numeric for Y").toBe(aNum);

    // No session ended: A's session is live on the leaf, and the hub's
    // record of it follows A under the same id.
    const infoA = await bouncerInfo(a);
    expect(infoA?.state, "A's session is live").toBe('active');
    expect(infoA?.sessionId, 'under its id').toBe(sess);
    const hubY = await check(hubOper, Y);
    expect(hubY.rawLines.find(l => /Session state::/.test(l)) ?? '', "the hub's record is live").toMatch(/ACTIVE/);
    expect(sessionSlot(hubY), "the hub's record has A in its primary slot").toBe(aNum);
    expect(await checkSessionId(hubOper, Y), 'the hub keeps the session id').toBe(sess);
    // The leaf's record keeps A: the hub's burst carries no ghost of the
    // session, and its record is the leaf's copy, learnt at the relink.
    await leafRecordKeeps(leafOper, a, Y, aNum, mA, sess);

    // The slot's wire: A introduced once, no KILL of it.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(nickIntros(slotLines, Y).filter(l => introNumeric(l) === aNum), 'one N for A reached the slot')
      .toHaveLength(1);
    // The hub restored no ghost, so the slot heard no X after the restart.
    expect(nickIntros(slotLines, X), 'no N for X reached the slot after the restart').toEqual([]);
    expect(killsOf(slotLines, [aNum]), 'no KILL of A reached the slot').toEqual([]);
    expect(killsOf(parsedServerLines('nefarious2', sinceIso), [aNum]), 'the leaf got no KILL of A').toEqual([]);
  }, 400_000);
});
