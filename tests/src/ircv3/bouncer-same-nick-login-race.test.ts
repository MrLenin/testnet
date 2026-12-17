import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  IRC_OPER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  slotUp,
  closedOrKilled,
  lastNick,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
} from '../helpers/index.js';
import { leafAddress, createLeafOperClient } from '../helpers/webhook-post';
import { netemOffAll, loginRace } from '../helpers/netem.js';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A same-nick login race on the two fork servers makes ONE session under
 * ONE id (W3 final fix wave, I-1).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. One account logs in on the hub
 * and on the leaf within one link round trip (helpers/netem.ts,
 * loginRace), both under the nick X: each server makes a session of its
 * own (S1 on the hub, S2 on the leaf), and each one's BS C reaches the
 * other outside a burst while the receiver's own session is live, so the
 * two stay apart. Then the two N lines collide on X. The hub's login is
 * the older (it connects first, more than a second before the leaf's):
 * the hub keeps its primary and refuses the leaf's N; the leaf swaps its
 * primary into an alias of the hub's (D.2, BNA_SWAP).
 *
 * Before the fix the swap kept the leaf's own record S2 for the merged
 * session: one primary, two ids -- the hub holds S1, the leaf S2. A carried
 * end from the leaf's device (BS E S2) was dropped at the hub ("no record
 * of it here; dropped") after the device had been told it succeeded, and
 * the hub's end of S1 (BS X S1) missed the leaf's device.
 *
 * After the fix the swap, outside a burst, takes the incoming session's id
 * before it demotes, as a held ghost's yield does (BOUNCE_YIELD_TAKE_ID):
 * the leaf's record becomes S1, its device carries S1, and the BX C names
 * S1. Both cases check one id on both servers, then end the session once
 * from each side:
 *  - the leaf's device turns persistence off: the hub ends the session,
 *    the device with it, and the hub's primary carries on outside it;
 *  - the hub's primary turns -b: the leaf's device ends with the session.
 * Neither server logs a dropped end; recount drift stays 0.
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so the file stops hub2
 * while it runs (and starts it again only if it stopped it).
 */
const HUB2_CONTAINER = 'nefarious3';

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The lines of a fork server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: 'nefarious' | 'nefarious2', parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** The session ids `BOUNCER LISTSESSIONS *` on `op`'s server lists for `account`. */
async function accountSessions(op: RawSocketClient, account: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  const out: string[] = [];
  for (const r of rows) {
    // ":<server> 780 <me> <account> <sessid> <name> <state> ..."
    const f = r.split(' ');
    const at = f.indexOf(account);
    if (at > 2 && f[at + 1]) out.push(f[at + 1]);
  }
  return out.sort();
}

/** An oper on the hub that may write account metadata (draft/metadata-2). */
async function metadataOper(): Promise<RawSocketClient> {
  const op = await createRawSocketClient();
  await op.capLs();
  await op.capReq(['draft/metadata-2']);
  op.capEnd();
  op.register(uniqueNick('smo'));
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

/** Send `line` from `c`; the first line `done` accepts (8 s); '' when none came. */
async function reply(c: RawSocketClient, line: string, done: (raw: string) => boolean): Promise<string> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(line);
  const deadline = Date.now() + 8000;
  for (;;) {
    const m = c.allParsedLines.slice(mark).find(x => done(x.raw));
    if (m) return m.raw;
    if (Date.now() >= deadline) return '';
    await sleep(100);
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

/** Does `c` answer a PING? */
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

describe('bouncer: a same-nick login race on the hub and the leaf makes one session under one id', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const nicks: string[] = [];
  let hub2Stopped = false;

  beforeAll(() => {
    // A run that died mid-case may have left a delay on a link. hub2 is
    // not in the prod graph: stopped for the file.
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
    // Whatever still holds the case's nick on the hub (a held ghost) goes:
    // the pool account is reused.
    if (nicks.length > 0) {
      await sleep(1000);
      let op: RawSocketClient | null = null;
      try { op = await ircOper(); } catch { /* hub down */ }
      for (const n of nicks) {
        try { op?.send(`KILL ${n} :same-nick-login-race cleanup`); } catch { /* gone */ }
      }
      await sleep(1000);
      try { op?.send('QUIT'); op?.close(); } catch { /* gone */ }
    }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    nicks.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }, 120_000);

  /**
   * The race under one nick X: H on the hub (older), J on the leaf. Checks
   * the setup (the leaf swapped, the hub kept) and the one-id outcome.
   */
  async function sameNickRace(ctx: { skip: () => void }): Promise<{
    account: string; h: RawSocketClient; j: RawSocketClient; X: string; sess: string; leafOwn: string;
    hub: RawSocketClient; leafOper: RawSocketClient; hNum: string;
  }> {
    if (!(await isSecondaryServerAvailable()) || !(await slotUp())) {
      console.warn('SKIPPED: needs the leaf and the slot');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;
    const X = uniqueNick('sx');
    nicks.push(X);
    const { host: leafHost, port: leafPort } = leafAddress();

    const hub = await ircOper();
    clients.push(hub);
    const leafOper = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOper);
    const mo = await metadataOper();
    clients.push(mo);
    await holdPref(mo, account, true);

    const swapLine = [`account ${account}: demote, swap`];
    const keepLine = [`account ${account}: keep, refuse`];
    const swaps0 = userLog('nefarious2', swapLine).length;
    const keeps0 = userLog('nefarious', keepLine).length;

    // Both log in under X within one round trip; the hub's login connects
    // more than a second first, so it is the older nick.
    const race = await loginRace(account, password, X, X, 1500, 1100);
    const h = race.hub;
    const j = race.leaf;
    bouncers.push(h, j);

    const sess = (await bouncerInfo(h))?.sessionId ?? '';
    expect(sess, "setup: the hub's login made a session").not.toBe('');
    // The leaf's own session, as the hub kept it apart (BS C outside a burst).
    const apart = userLog('nefarious', [`of ${account} stays apart from ours ${sess}`]);
    const leafOwn = /new session (\S+) of /.exec(apart[apart.length - 1] ?? '')?.[1] ?? '';
    expect(leafOwn, "setup: the leaf's login made a session of its own, kept apart on the hub (else the race was lost)")
      .not.toBe('');
    expect(leafOwn, 'setup: two sessions').not.toBe(sess);
    expect(userLog('nefarious2', swapLine).length - swaps0,
      'setup: the leaf swapped its primary into an alias of the hub\'s (D.2)').toBe(1);
    expect(userLog('nefarious', keepLine).length - keeps0,
      "setup: the hub kept its primary and refused the leaf's N").toBe(1);

    const hubSt = await check(hub, X);
    const hNum = hubSt.primary?.numeric ?? '';
    expect(hNum, "H is the hub's primary").toMatch(NUMERIC);
    expect(lastNick(j).toLowerCase(), 'J carries X').toBe(X.toLowerCase());

    // One session, one id: BOUNCER INFO answers the same id on both servers.
    const hInfo = await bouncerInfo(h);
    const jInfo = await bouncerInfo(j);
    expect(hInfo?.state, "H's session is live").toBe('active');
    // Soft: the case goes on to the end either way, so a split id also
    // shows what it breaks (a dropped end, a device the end misses).
    expect.soft(jInfo?.sessionId, "J, now the leaf's device, is in the hub's session: one id on both servers").toBe(sess);
    expect.soft(hInfo?.live, 'two live connections: H and J').toBe(2);
    expect.soft(await accountSessions(hub, account), 'one session on the hub').toEqual([sess]);
    expect.soft(await accountSessions(leafOper, account), 'one session on the leaf, under the same id').toEqual([sess]);
    const leafSt = await check(leafOper, X);
    expect(leafSt.primary?.numeric, "the leaf's record follows H").toBe(hNum);
    expect(hubSt.aliases.filter(al => al.server === LEAF_NAME).length, 'the hub files J as H\'s device').toBe(1);
    expect(await recountDrift(hub), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
    return { account, h, j, X, sess, leafOwn, hub, leafOper, hNum };
  }

  /** Neither fork server logged a carried end of `ids` as dropped for want of a record. */
  function noDroppedEnd(ids: string[]): void {
    for (const ctr of ['nefarious', 'nefarious2'] as const)
      for (const id of ids)
        expect(userLog(ctr, [`session ${id} `, 'no record of it here; dropped']),
          `${ctr} dropped no end of ${id}`).toEqual([]);
  }

  it("the leaf's device turns persistence off: the hub ends the session, the device with it; the hub's primary carries on", async (ctx) => {
    const { h, j, sess, leafOwn, hub, leafOper } = await sameNickRace(ctx);

    const mH = h.allParsedLines.length;
    const mJ = j.allParsedLines.length;
    // A SET is answered with the STATUS. The fork's `PERSISTENCE SET OFF`
    // line before it goes only to a connection with
    // evilnet.github.io/persistence (since 2026-11-17), which the race's
    // logins do not ask for.
    const r = await reply(j, 'PERSISTENCE SET OFF', x => / PERSISTENCE STATUS /.test(x) || / FAIL PERSISTENCE /.test(x));
    expect(r, 'the leaf took the PERSISTENCE SET OFF').toMatch(/ PERSISTENCE STATUS OFF OFF/);

    expect(await errorLine(j, mJ, 8000), "J, the leaf's device, ended with the session").toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(j), 1);
    expect(userLog('nefarious', [LEAF_NAME, `session ${sess} `, 'it ends here']).length,
      'the hub (the holder) ended it at the leaf\'s request').toBeGreaterThan(0);
    noDroppedEnd([sess, leafOwn]);
    expect(closedOrKilled(h, mH), 'H is not closed').toEqual([]);
    expect(await answers(h, 'snr-h'), 'H answers').toBe(true);
    expect((await bouncerInfo(h))?.state, 'H carries on in no session').toBe('none');
    await sleep(1000);
    expect(await recountDrift(hub), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);

  it("the hub's primary turns -b: the session ends on both servers, the leaf's device with it", async (ctx) => {
    const { account, h, j, X, sess, leafOwn, hub, leafOper } = await sameNickRace(ctx);

    // The session came from the account's preference: H turns its own
    // hold on (+b), so its -b is a change.
    expect(await bouncerEnableHold(h), 'H turns hold on (+b)').toBe(true);
    await sleep(1000);
    const mH = h.allParsedLines.length;
    const mJ = j.allParsedLines.length;
    const r = await reply(h, `MODE ${X} -b`, x => new RegExp(` MODE ${reEscape(X)} :?-b`, 'i').test(x) || / 50[12] /.test(x));
    expect(r, "the hub took H's -b").toMatch(/-b/);

    expect(await errorLine(j, mJ, 8000), "J, the leaf's device, ended with the session").toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(j), 1);
    noDroppedEnd([sess, leafOwn]);
    expect(closedOrKilled(h, mH), 'H is not closed').toEqual([]);
    expect(await answers(h, 'snr-h2'), 'H answers').toBe(true);
    expect((await bouncerInfo(h))?.state, 'H carries on in no session').toBe('none');
    await sleep(1000);
    expect(await accountSessions(hub, account), 'the hub keeps no record').toEqual([]);
    expect(await accountSessions(leafOper, account), 'the leaf keeps no record').toEqual([]);
    expect(await recountDrift(hub), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOper), "the leaf's recount").toEqual(NO_DRIFT);
  }, 240_000);
});
