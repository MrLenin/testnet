import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  runCheck,
  type CheckBouncerState,
} from '../helpers/index.js';
import { HUB, LEAF, acrossLeafSplit, operOn, plain, sleep } from '../helpers/chathistory-bed.js';
import { assertBedLinks } from '../helpers/bed-control.js';

/**
 * A ghost rebind keeps the user's host hidden.
 *
 * One session, one nick X: its primary P on the hub, hidden (+x), and a
 * device D on the leaf.  The leaf splits away and makes D the session's
 * primary there.  P's socket then dies and the hub holds the session as a
 * ghost.  At the relink the hub meets the leaf's live primary of its
 * ghost's own session and REBINDS: it keeps its ghost's client and makes
 * it the leaf's client in place, from the leaf's N.
 *
 * An N carries the client's REAL host.  The hub used to store it as the
 * host everyone is shown: after the rebind every user of the hub saw the
 * real host of a user the leaf (and every other server) showed hidden.
 *
 * This is the everyday failover: a connection drops, the user is (or logs
 * in) on another server, the two servers link again.
 */

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
}

/** check(), or a reading with no primary when the server has no such nick (292). */
async function read(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  try {
    return await check(op, nick);
  } catch (err) {
    op.clearRawBuffer();
    return { aliases: [], faces: [], rawLines: [(err as Error).message] };
  }
}

/** "ACTIVE" or "HOLDING" from CHECK's "BouncerSession:: <sessid> <state> <numeric>" row, or ''. */
function sessionState(st: CheckBouncerState): string {
  for (const l of st.rawLines) {
    const m = /^BouncerSession::\s+\S+\s+(ACTIVE|HOLDING)\b/.exec(l);
    if (m) return m[1];
  }
  return '';
}

/** One client line: who it is from (nick or server), the command, its parameters. */
function parse(line: string): { src: string; cmd: string; params: string[] } | undefined {
  const m = /^(?:@\S+ )?:([^ !]+)(?:![^ ]*)? (\S+)(?: (.*))?$/.exec(line);
  if (!m) return undefined;
  const rest = m[3] ?? '';
  const i = rest.startsWith(':') ? 0 : rest.indexOf(' :');
  const params = (i < 0 ? rest : rest.slice(0, i)).split(' ').filter(Boolean);
  if (i >= 0) params.push(rest.slice(i === 0 ? 1 : i + 2));
  return { src: m[1], cmd: m[2].toUpperCase(), params };
}

/** What `lines` show of `nick` coming, going or changing its face, as "COMMAND params". */
function faceEventsOf(lines: string[], nick: string): string[] {
  const n = nick.toLowerCase();
  const out: string[] = [];
  for (const line of lines) {
    const p = parse(line);
    if (!p || p.src.toLowerCase() !== n) continue;
    if (['JOIN', 'PART', 'QUIT', 'NICK', 'CHGHOST'].includes(p.cmd)) out.push(`${p.cmd} ${p.params.join(' ')}`);
  }
  return out;
}

/** JOIN `chan` and wait for the server's own JOIN line. */
async function join(c: RawSocketClient, chan: string): Promise<void> {
  c.send(`JOIN ${chan}`);
  await c.waitForParsedLine(m => m.command === 'JOIN'
    && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase(), 10_000);
}

/**
 * WHOIS `nick` as `c` sees it: the user@host everyone is shown (311) and, for
 * an oper asking about a hidden user, the real host (338).  '' where the
 * server sent no such row.
 */
async function whois(c: RawSocketClient, nick: string): Promise<{ shown: string; real: string }> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`WHOIS ${nick}`);
  await c.waitForParsedLine(m => m.command === '318', 8000).catch(() => undefined);
  const rows = c.allParsedLines.slice(mark);
  const shown = rows.find(m => m.command === '311');
  const actual = rows.find(m => m.command === '338');
  c.clearRawBuffer();
  return {
    shown: shown ? `${shown.params[2] ?? ''}@${shown.params[3] ?? ''}` : '',
    real: actual ? (actual.params[2] ?? '').replace(/^[^@]*@/, '') : '',
  };
}

/** Poll (<= `ms`) until `op`'s server has `numeric` as the primary of `nick`; the last reading either way. */
async function primaryBecomes(op: RawSocketClient, nick: string, numeric: string, ms: number):
  Promise<CheckBouncerState> {
  const end = Date.now() + ms;
  let st = await read(op, nick);
  while (st.primary?.numeric !== numeric && Date.now() < end) {
    await sleep(1000);
    st = await read(op, nick);
  }
  return st;
}

describe('bouncer: a ghost rebind keeps the host hidden', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await sleep(500);
    bouncers.length = 0;
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // A split must never leave the leaf (or anything else) off the bed.
    await assertBedLinks();
  });

  it("the hub rebinds its held ghost to the leaf's primary and still shows the hidden host", async () => {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    const X = uniqueNick('rh');
    const chan = uniqueChannel('rh');
    const hubOp = await operOn(HUB);
    clients.push(hubOp);
    const leafOp = await operOn(LEAF);
    clients.push(leafOp);

    // P, the session's primary, on the hub, hidden; it makes the channel.
    const { client: p } = await createSaslBouncerClient(a.account, a.password, { nick: X });
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'setup: P turns hold on').toBe(true);
    p.send(`MODE ${X} +x`);
    await sleep(1000);
    await join(p, chan);
    // Two ordinary users on the hub in the channel: one that is told of a
    // changed user@host (chghost), one that is not.
    const obsHub = await plain(HUB, 'ho', ['multi-prefix']);
    clients.push(obsHub);
    await join(obsHub, chan);
    const obsChg = await plain(HUB, 'hc', ['multi-prefix', 'chghost']);
    clients.push(obsChg);
    await join(obsChg, chan);
    const obsLeaf = await plain(LEAF, 'hl', ['multi-prefix']);
    clients.push(obsLeaf);
    await join(obsLeaf, chan);

    // D, a device on the leaf.
    const { client: d } = await createSaslBouncerClient(a.account, a.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('rd') });
    bouncers.push(d);
    await sleep(1500);

    const hiddenHost = (await whois(obsHub, X)).shown.replace(/^[^@]*@/, '');
    const realBefore = (await whois(hubOp, X)).real;
    expect(realBefore, 'setup: the hub tells an oper the real host of X (338): X is hidden').not.toBe('');
    expect(hiddenHost, 'setup: the hub shows an ordinary user a host for X').not.toBe('');
    expect(hiddenHost, 'setup: and it is not the real one').not.toBe(realBefore);

    // The leaf splits away and makes D the primary there.  P's socket then
    // dies: the hub holds the session's ghost.  Relink: the hub rebinds.
    let dNum = '';
    let mHub = 0;
    let mChg = 0;
    let heldOnHub = '';
    try {
      await acrossLeafSplit(hubOp, async () => {
        const end = Date.now() + 20_000;
        for (;;) {
          const st = await check(leafOp, X);
          if (st.primary?.locality === 'local') { dNum = st.primary.numeric; break; }
          if (Date.now() >= end) break;
          await sleep(1000);
        }
        expect(dNum, 'setup: the leaf made its device the primary of X').toMatch(/^[A-Za-z0-9[\]]{5}$/);
        mHub = obsHub.allLines.length;
        mChg = obsChg.allLines.length;
        p.close();                           // no QUIT: a dead socket
        bouncers.splice(bouncers.indexOf(p), 1);
        for (let i = 0; i < 15 && heldOnHub !== 'HOLDING'; i++) {
          await sleep(1000);
          heldOnHub = sessionState(await read(hubOp, X));
        }
        expect(heldOnHub, "setup: the hub holds the session after P's socket died").toBe('HOLDING');
      });
    } finally {
      await assertBedLinks();
    }
    const hubAfter = await primaryBecomes(hubOp, X, dNum, 20_000);

    // The hub rebound: its user is the leaf's client now, the session is live.
    expect(hubAfter.primary?.numeric, "the hub: the leaf's client is the primary").toBe(dNum);
    expect(sessionState(hubAfter), 'the hub: the session is active').toBe('ACTIVE');

    // The leaf is the client's own server: what it shows is what everyone
    // is to see, and the real host it tells an oper is the N's.
    const onLeaf = await whois(obsLeaf, X);
    const realOnLeaf = (await whois(leafOp, X)).real;
    expect(onLeaf.shown.replace(/^[^@]*@/, ''), 'the leaf shows the hidden host').toBe(hiddenHost);
    expect(realOnLeaf, 'the leaf tells an oper the real host of its client').not.toBe('');

    // The hub shows what the leaf shows, the user name included, and never
    // the real host; an oper is told the real host the N carried.
    const onHub = await whois(obsHub, X);
    expect(onHub.shown, 'the hub shows X as the leaf does after the rebind').toBe(onLeaf.shown);
    expect(onHub.shown.replace(/^[^@]*@/, ''), 'the hub does not show the real host').not.toBe(realOnLeaf);
    expect((await whois(hubOp, X)).real, "the hub tells an oper the leaf client's real host").toBe(realOnLeaf);

    // What the hub's users were sent about X: nobody a QUIT or a JOIN; a
    // user with chghost at most one CHGHOST (the user name can differ
    // between the two connections), naming the hidden host; no line with
    // the real host in it.
    const plainSaw = faceEventsOf(obsHub.allLines.slice(mHub), X);
    const chgSaw = faceEventsOf(obsChg.allLines.slice(mChg), X);
    expect(plainSaw, 'a hub user without chghost was sent nothing about X').toEqual([]);
    expect(chgSaw.filter(e => !e.startsWith('CHGHOST ')), 'a hub user with chghost saw no QUIT, JOIN or NICK').toEqual([]);
    expect(chgSaw.length, 'and at most one CHGHOST').toBeLessThanOrEqual(1);
    for (const e of chgSaw)
      expect(e, 'which names the user@host the leaf shows').toBe(`CHGHOST ${onLeaf.shown.replace('@', ' ')}`);
    // (Only X's own lines: every client of this bed connects from one
    // address, so another user's prefix carries the same string.)
    for (const [c, mark] of [[obsHub, mHub], [obsChg, mChg]] as const)
      expect(c.allLines.slice(mark).filter(l => parse(l)?.src.toLowerCase() === X.toLowerCase()
        && l.includes(realOnLeaf)), "no line of X's to a hub user carries the real host").toEqual([]);
  }, 420_000);
});
