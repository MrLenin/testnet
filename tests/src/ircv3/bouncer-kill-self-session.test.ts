import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  IRC_OPER,
  getTestAccount,
  releaseTestAccount,
  resetPoolAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  runCheck,
  ircOper,
  whoisServer,
  SLOT,
  type CheckBouncerState,
} from '../helpers/index.js';
import { isRunning } from '../helpers/bed-control.js';
import { leafAddress } from '../helpers/webhook-post';

/**
 * A device of a bouncer session KILLs its own session's primary (race
 * survey #8, 2026-11-06).
 *
 * OPER on any device opers the whole session (#14), so every device holds
 * the KILL privilege, and `KILL <its own nick>` names the primary (devices
 * are not in the nick hash).  A KILL ends the whole session (#12): every
 * device, the KILLer among them.  The session's end used to exit the
 * KILLer while its own KILL line was still being handled; the server then
 * read the freed connection and crashed:
 *  - the primary on another server: the relayed KILL's cascade
 *    (exit_one_client(), destroy@exit-active-killed) freed the KILLer, then
 *    parse_client() read it -- SIGSEGV at parse.c:1744;
 *  - the primary on the KILLer's server: m_kill's hook,
 *    bounce_kill_session(), freed it, then exit_client() read it --
 *    SIGSEGV at s_misc.c:998.
 * The KILLer now leaves the session's roster before the end, so no end of
 * the session reaches it, and exits last, after the primary (as BOUNCER
 * RESET's caller does).
 *
 * Each case: the primary P on one fork server, the opered KILLer A on one,
 * a sibling device B on the other.  After A's KILL both fork servers are up
 * and serving; P, A and B are closed, A with an ERROR; neither fork server
 * has a session or a nick X left; X has left the stock slot.
 *
 * On a build without the fix every case crashes the KILLer's server: the
 * leaf cases the leaf (nefarious2), the hub cases the hub.  Bring the bed
 * back before anything else runs (a hub crash also splits the slot and X3
 * from it).
 *
 * The nick-history cases: an oper's KILL of a nick nobody holds goes to
 * whoever held it in the last 15 s (mo_kill -> get_history()), and that
 * can be a device -- a client that changed nick and then joined a session
 * (devices are never in the nick hash, but the history keeps the client).
 * mo_kill now KILLs such a device as its session: the KILL names the
 * session's primary.  J logs in as FOO on the leaf in no session (the
 * account's hold off), P logs in and turns hold on, J changes nick to BAR
 * and sets +b (it joins P's session as a device, under X), and within the
 * history's window FOO is KILLed -- by an outsider oper on the leaf (P on
 * the hub), or by P itself, opered (P on the leaf: the history is the
 * leaf's own).  The KILLer is told "Changed KILL FOO into X"; then the
 * whole session ends: P and J closed, no session or nick X anywhere.  On
 * a build without the fix only J leaves and the session carries on (no
 * crash).
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

interface Where { host: string; port: number; container: 'nefarious' | 'nefarious2'; label: string }

const HUB: Where = { host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port, container: 'nefarious', label: 'hub' };
const LEAF: Where = { ...leafAddress(), container: 'nefarious2', label: 'leaf' };

const closed = (c: RawSocketClient): boolean =>
  (c as unknown as { socketClosed: boolean }).socketClosed;

/** Wait until every client in `cs` is closed (up to `ms`); the ones still open. */
async function allClosed(cs: RawSocketClient[], ms: number): Promise<RawSocketClient[]> {
  const end = Date.now() + ms;
  while (Date.now() < end && cs.some(c => !closed(c))) await sleep(200);
  return cs.filter(c => !closed(c));
}

/** A fresh plain client on `w` registers and answers a PING: the server is up and serving. */
async function serves(w: Where): Promise<boolean> {
  let c: RawSocketClient | null = null;
  try {
    c = await createRawSocketClient(w.host, w.port);
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('ksv'));
    await c.waitForNumeric('001', 30_000);
    await sleep(300);
    const token = `ksv${Date.now()}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG.*${token}`), 10_000);
    return true;
  } catch {
    return false;
  } finally {
    try { c?.send('QUIT'); c?.close(); } catch { /* */ }
  }
}

/** /CHECK of `nick` from `op`, or null when the server knows no such nick. */
async function checkOrNull(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH|no-match|292/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** Whether a line after `mark` on `c` matches `re` within `ms` (works after `c` closed). */
async function lineAfter(c: RawSocketClient, mark: number, re: RegExp, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (c.allLines.slice(mark).some(l => re.test(l))) return true;
    if (Date.now() >= end) return false;
    await sleep(100);
  }
}

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('Bouncer: a device KILLs its own session\'s primary (race survey #8)', () => {
  const clients: RawSocketClient[] = [];
  const accounts: { account: string; password: string; fromPool: boolean }[] = [];
  const nicks: string[] = [];

  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(async () => {
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
    await sleep(1000);
    // Whatever a failed case left holding its nick (a held ghost, a
    // primary): KILL it on every server still up.
    for (const w of [HUB, LEAF, { host: SLOT.host, port: SLOT.port }]) {
      if (!nicks.length) break;
      try {
        const op = await ircOper(w.host, w.port);
        for (const n of nicks) {
          if (await whoisServer(op, n)) { op.send(`KILL ${n} :bouncer-kill-self-session cleanup`); await sleep(300); }
        }
        op.send('QUIT'); op.close();
      } catch { /* server down */ }
    }
    nicks.length = 0;
    for (const a of accounts) {
      await resetPoolAccount(a.account, a.password);
      if (a.fromPool) releaseTestAccount(a.account);
    }
    accounts.length = 0;
  }, 120_000);

  for (const v of [
    { pAt: HUB, aAt: LEAF },
    { pAt: LEAF, aAt: LEAF },
    { pAt: LEAF, aAt: HUB },
    { pAt: HUB, aAt: HUB },
  ]) {
    const bAt = v.aAt === HUB ? LEAF : HUB;
    it(`an opered device on the ${v.aAt.label} KILLs its primary on the ${v.pAt.label} (a sibling on the ${bAt.label}): the whole session ends, the server stays up`, async () => {
      const acc = await getTestAccount();
      accounts.push(acc);
      const X = uniqueNick('kss');
      nicks.push(X);

      // P (hold on, in a channel), then A and B, each attached as a device.
      const rp = await createSaslBouncerClient(acc.account, acc.password, { nick: X, host: v.pAt.host, port: v.pAt.port });
      const p = track(rp.client);
      expect(rp.nick, 'P registered under X (no leftover ghost)').toBe(X);
      expect(await bouncerEnableHold(p), 'hold on').toBe(true);
      p.send(`JOIN #${X}`);
      await sleep(500);
      const ra = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('kssa'), host: v.aAt.host, port: v.aAt.port });
      const a = track(ra.client);
      expect(ra.nick, 'A attached to the session under X').toBe(X);
      const rb = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('kssb'), host: bAt.host, port: bAt.port });
      const b = track(rb.client);
      expect(rb.nick, 'B attached to the session under X').toBe(X);

      // The session has converged on P's server: P is its primary, A and B its devices.
      const pop = track(await ircOper(v.pAt.host, v.pAt.port));
      let before: CheckBouncerState | null = null;
      for (let i = 0; i < 20 && (before?.aliases.length ?? 0) < 2; i++) {
        await sleep(500);
        before = await checkOrNull(pop, X);
      }
      expect(before?.primary?.nick, 'CHECK on P\'s server shows the primary').toBe(X);
      expect(before?.aliases.length, 'CHECK on P\'s server shows both devices').toBe(2);

      // A opers (the session follows, #14) and KILLs its own nick: the primary.
      a.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await a.waitForNumeric('381', 8000);
      await sleep(1500);
      const mark = a.allLines.length;
      a.send(`KILL ${X} :bouncer-kill-self-session ${v.aAt.label}->${v.pAt.label}`);

      // Every member goes; the KILLer is told why.
      expect(await allClosed([p, a, b], 10_000), 'P, A and B all closed').toEqual([]);
      expect(a.allLines.slice(mark).some(l => /^ERROR :Closing Link/.test(l)),
        'the KILLer got an ERROR before its link closed').toBe(true);

      // Neither fork server crashed, and both still serve.
      await sleep(1500);
      expect(isRunning('nefarious'), 'the hub container is running').toBe(true);
      expect(isRunning('nefarious2'), 'the leaf container is running').toBe(true);
      expect(await serves(HUB), 'the hub serves').toBe(true);
      expect(await serves(LEAF), 'the leaf serves').toBe(true);

      // The whole session ended on both fork servers, and X left the slot.
      const hop = track(await ircOper(HUB.host, HUB.port));
      const lop = track(await ircOper(LEAF.host, LEAF.port));
      const sop = track(await ircOper(SLOT.host, SLOT.port));
      expect(await checkOrNull(hop, X), 'no session or nick X on the hub').toBeNull();
      expect(await checkOrNull(lop, X), 'no session or nick X on the leaf').toBeNull();
      let onSlot: string | null = 'unknown';
      for (let i = 0; i < 10 && onSlot !== null; i++) {
        onSlot = await whoisServer(sop, X);
        if (onSlot !== null) await sleep(1000);
      }
      expect(onSlot, 'X has left the stock slot').toBeNull();
    }, 180_000);
  }

  for (const v of [
    { killer: 'outsider', pAt: HUB },
    { killer: 'primary', pAt: LEAF },
  ] as const) {
    const who = v.killer === 'outsider' ? 'an outsider oper on the leaf (P on the hub)' : 'the session\'s own primary (P on the leaf)';
    it(`a KILL of a device's old nick, by the nick history, from ${who}: the whole session ends`, async () => {
      const acc = await getTestAccount();
      accounts.push(acc);
      const X = uniqueNick('ksh');
      const FOO = uniqueNick('kshf');
      const BAR = uniqueNick('kshb');
      nicks.push(X, FOO, BAR);

      // The account's hold off: the logins below start in no session.
      {
        const q = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('kshq') });
        expect(await bouncerDisableHold(q.client), 'hold off').toBe(true);
        q.client.send('QUIT');
        q.client.close();
        await sleep(1500);
      }

      // J as FOO on the leaf, and P (hold on: the session), each in no session first.
      const rj = await createSaslBouncerClient(acc.account, acc.password, { nick: FOO, host: LEAF.host, port: LEAF.port });
      const j = track(rj.client);
      expect(rj.nick, 'J registered as FOO').toBe(FOO);
      expect((await bouncerInfo(j))?.state, 'J is in no session').toBe('none');
      const rp = await createSaslBouncerClient(acc.account, acc.password, { nick: X, host: v.pAt.host, port: v.pAt.port });
      const p = track(rp.client);
      expect(rp.nick, 'P registered as X').toBe(X);
      expect((await bouncerInfo(p))?.state, 'P is in no session').toBe('none');
      expect(await bouncerEnableHold(p), 'P turns hold on').toBe(true);

      // The KILLer, ready before the history's window opens.
      let killer: RawSocketClient;
      if (v.killer === 'outsider') {
        killer = track(await ircOper(LEAF.host, LEAF.port));
      } else {
        p.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
        await p.waitForNumeric('381', 8000);
        killer = p;
      }
      await sleep(1000);

      // FOO -> BAR: the leaf's nick history now names J as FOO.  Then J joins
      // P's session as a device (+b), and leaves the nick hash.
      const mJ = j.allLines.length;
      const nickAt = Date.now();
      j.send(`NICK ${BAR}`);
      expect(await lineAfter(j, mJ, new RegExp(`:${reEscape(FOO)}!\\S+ NICK :?${reEscape(BAR)}`, 'i')),
        'J is BAR').toBe(true);
      j.send(`MODE ${BAR} +b`);
      expect(await lineAfter(j, mJ, / NOTE BOUNCER ALIAS_ATTACHED /), "J joined P's session as a device").toBe(true);
      expect(Date.now() - nickAt, 'still inside the 15 s nick-history window').toBeLessThan(12_000);

      // KILL FOO: nobody holds it; the history names J, a device of P's session.
      const mK = killer.allLines.length;
      const mP = p.allLines.length;
      killer.send(`KILL ${FOO} :bouncer-kill-self-session nick history`);
      expect(await lineAfter(killer, mK, new RegExp(` NOTICE \\S+ :Changed KILL ${reEscape(FOO)} into ${reEscape(X)}`, 'i')),
        'the KILL went by the nick history to the device').toBe(true);

      // The KILL names the session's primary: the whole session ends.
      expect(await allClosed([p, j], 10_000), 'P and J both closed').toEqual([]);
      expect(await lineAfter(p, mP, /^ERROR :Closing Link/, 1000), 'P was KILLed').toBe(true);
      if (v.killer === 'outsider') expect(closed(killer), 'the outsider oper carries on').toBe(false);

      await sleep(1500);
      expect(isRunning('nefarious'), 'the hub container is running').toBe(true);
      expect(isRunning('nefarious2'), 'the leaf container is running').toBe(true);
      expect(await serves(HUB), 'the hub serves').toBe(true);
      expect(await serves(LEAF), 'the leaf serves').toBe(true);
      const hop = track(await ircOper(HUB.host, HUB.port));
      const lop = track(await ircOper(LEAF.host, LEAF.port));
      const sop = track(await ircOper(SLOT.host, SLOT.port));
      expect(await checkOrNull(hop, X), 'no session or nick X on the hub').toBeNull();
      expect(await checkOrNull(lop, X), 'no session or nick X on the leaf').toBeNull();
      let onSlot: string | null = 'unknown';
      for (let i = 0; i < 10 && onSlot !== null; i++) {
        onSlot = await whoisServer(sop, X);
        if (onSlot !== null) await sleep(1000);
      }
      expect(onSlot, 'X has left the stock slot').toBeNull();
    }, 180_000);
  }
});
