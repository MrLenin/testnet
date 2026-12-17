import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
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
import { assertBedLinks, HUB2_CONTAINER } from '../helpers/bed-control.js';
import { SERVERS } from '../helpers/multiserver.js';

/**
 * A ghost rebind is told to the other fork servers.
 *
 * Bed shape: the hub with two fork servers behind it, the leaf and hub2.
 * One session, one nick X: its primary P on the hub (hidden host, +x) and a
 * device D on the leaf.  The leaf splits away and makes D the session's
 * primary there.  P's socket then dies and the hub holds
 * the session as a ghost.  At the relink the hub meets the leaf's live
 * primary of its ghost's own session and REBINDS: it keeps its ghost's
 * client and renumbers it in place to the leaf's client.  Nobody on the hub
 * sees a QUIT or a JOIN.
 *
 * This is the everyday failover: the user's connection drops, they are
 * (or log in) on another server, the two servers link again.
 *
 * hub2 hosts neither client.  The rebind used to be told to legacy links
 * only, so hub2 kept the ghost's numeric as the user: the real user's
 * lines were unknown there.  Now the hub tells its other fork links
 * (`BX B <old> <sessid> <L|H> :<the N as it arrived>`), and hub2 renumbers
 * its copy in place as the hub did.
 *
 * Not run here: a rebind to a client that is itself held on its server
 * (H), a receiver's own legacy links and devices, and the refusals --
 * those are unit cases (session_identity_cmocka, `a_rebind_told_*`).
 *
 * hub2 stays linked throughout: it is the server under test.  It has no
 * device of the session: a device anywhere on the hub's side would take the
 * session over when P's socket dies, and nothing would be held.
 */

const HUB2 = SERVERS.hub2;

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

/** What `lines` show of `nick` coming, going or changing in `chan`, as "COMMAND params". */
function eventsOf(lines: string[], nick: string, chan: string): string[] {
  const n = nick.toLowerCase();
  const ch = chan.toLowerCase();
  const out: string[] = [];
  for (const line of lines) {
    const p = parse(line);
    if (!p) continue;
    const src = p.src.toLowerCase();
    const p0 = (p.params[0] ?? '').toLowerCase();
    let hit = false;
    switch (p.cmd) {
      case 'JOIN': case 'PART': hit = src === n && p0 === ch; break;
      case 'QUIT': case 'NICK': case 'CHGHOST': hit = src === n; break;
      case 'KICK': hit = p0 === ch && (p.params[1] ?? '').toLowerCase() === n; break;
      case 'KILL': hit = p0 === n; break;
      case 'MODE': hit = p0 === ch && p.params.slice(2).some(x => x.toLowerCase() === n); break;
      default: break;
    }
    if (hit) out.push(`${p.cmd} ${p.params.join(' ')}`);
  }
  return out;
}

/** How many of `lines` are `nick` saying `text` to `target`. */
function heardSay(lines: string[], nick: string, target: string, text: string): number {
  return lines.map(parse).filter(p => p && p.cmd === 'PRIVMSG'
    && p.src.toLowerCase() === nick.toLowerCase()
    && (p.params[0] ?? '').toLowerCase() === target.toLowerCase()
    && p.params[1] === text).length;
}

/** The lines that end a connection or say it was killed: ERROR, or a KILL of `nick`. */
function ended(lines: string[], nick: string): string[] {
  return lines.filter(l => /^ERROR /.test(l)
    || new RegExp(`^(?:@\\S+ )?:\\S+ KILL ${reEscape(nick)} `, 'i').test(l));
}

/** JOIN `chan` and wait for the server's own JOIN line. */
async function join(c: RawSocketClient, chan: string): Promise<void> {
  c.send(`JOIN ${chan}`);
  await c.waitForParsedLine(m => m.command === 'JOIN'
    && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase(), 10_000);
}

/** NAMES `chan` as `c` sees it: the member tokens ("@nick", "nick"), sorted. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine(m => m.command === '366', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '353')
    .flatMap(m => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .sort();
}

/** The user@host an ordinary user's WHOIS of `nick` shows (311), or '' when there is no such nick. */
async function whoisHost(c: RawSocketClient, nick: string): Promise<string> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`WHOIS ${nick}`);
  await c.waitForParsedLine(m => m.command === '318', 8000).catch(() => undefined);
  const row = c.allParsedLines.slice(mark).find(m => m.command === '311');
  c.clearRawBuffer();
  return row ? `${row.params[2] ?? ''}@${row.params[3] ?? ''}` : '';
}

/** The server lines hub2 parsed since `sinceIso` that name one of `numerics`, for a failure's message. */
function hub2Heard(sinceIso: string, numerics: string[]): string[] {
  const r = spawnSync('docker', ['logs', '--since', sinceIso, HUB2_CONTAINER],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const marker = 'Server Parsing: ';
  const wanted = numerics.filter(Boolean);
  const out: string[] = [];
  for (const chunk of [r.stdout ?? '', r.stderr ?? '']) {
    for (const line of chunk.split('\n')) {
      const i = line.indexOf(marker);
      if (i < 0) continue;
      const text = line.slice(i + marker.length);
      if (wanted.some(n => text.includes(n))) out.push(text.slice(0, 320));
    }
  }
  return out.slice(0, 40);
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

describe('bouncer: a ghost rebind is told to the other fork servers', () => {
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

  it("the hub rebinds its held ghost to the leaf's primary: hub2 follows it, its users see nothing, and the host stays hidden", async () => {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    const X = uniqueNick('rb');
    const chan = uniqueChannel('rb');
    const hubOp = await operOn(HUB);
    clients.push(hubOp);
    const leafOp = await operOn(LEAF);
    clients.push(leafOp);
    const hub2Op = await operOn(HUB2);
    clients.push(hub2Op);

    // P, the session's primary, on the hub, with a hidden host; it makes
    // the channel.
    const { client: p } = await createSaslBouncerClient(a.account, a.password, { nick: X });
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'setup: P turns hold on').toBe(true);
    p.send(`MODE ${X} +x`);
    await sleep(1000);
    await join(p, chan);
    const obsHub = await plain(HUB, 'ro', ['multi-prefix']);
    clients.push(obsHub);
    await join(obsHub, chan);
    const obsHub2 = await plain(HUB2, 'r2', ['multi-prefix']);
    clients.push(obsHub2);
    await join(obsHub2, chan);
    const obsLeaf = await plain(LEAF, 'rl', ['multi-prefix']);
    clients.push(obsLeaf);
    await join(obsLeaf, chan);

    // D, a device on the leaf.
    const { client: d } = await createSaslBouncerClient(a.account, a.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('rd') });
    bouncers.push(d);
    await sleep(1500);

    const before = await check(hub2Op, X);
    const pNum = before.primary?.numeric ?? '';
    expect(before.primary?.locality, 'setup: hub2 has P, a remote user, as the primary').toBe('remote');
    const hidden = await whoisHost(obsHub, X);
    expect(hidden, 'setup: the hub shows X to an ordinary user').toMatch(/@\S+/);
    expect(await whoisHost(obsHub2, X), 'setup: hub2 shows the same hidden host').toBe(hidden);

    // The leaf splits away and makes D the primary there.  P's socket then
    // dies: the hub holds the session's ghost.  Relink: the hub rebinds.
    let dNum = '';
    let mD = 0;
    let mHub = 0;
    let mHub2 = 0;
    let sinceIso = '';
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
        mHub2 = obsHub2.allLines.length;
        p.close();                           // no QUIT: a dead socket
        bouncers.splice(bouncers.indexOf(p), 1);
        for (let i = 0; i < 15 && heldOnHub !== 'HOLDING'; i++) {
          await sleep(1000);
          heldOnHub = sessionState(await read(hubOp, X));
        }
        expect(heldOnHub, 'setup: the hub holds the session after P\'s socket died').toBe('HOLDING');
        expect(sessionState(await read(hub2Op, X)), 'setup: hub2 knows the session is held').toBe('HOLDING');
        mD = d.allLines.length;
        sinceIso = new Date().toISOString();
      });
    } finally {
      await assertBedLinks();
    }
    const hubAfter = await primaryBecomes(hubOp, X, dNum, 20_000);
    const after = await primaryBecomes(hub2Op, X, dNum, 20_000);
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(sinceIso, [pNum, dNum]))}`;

    // The hub rebound: its user is the leaf's client now, the session is live.
    expect(hubAfter.primary?.numeric, "the hub: the leaf's client is the primary").toBe(dNum);
    expect(sessionState(hubAfter), 'the hub: the session is active').toBe('ACTIVE');
    expect(ended(d.allLines.slice(mD), X), `D, on the leaf, was not killed${heard()}`).toEqual([]);

    // The host an ordinary user sees is still the hidden one, on every
    // server: the rebind takes the new connection's real host for the
    // record, never for show.
    const leafShows = await whoisHost(obsLeaf, X);
    expect.soft(leafShows, "the leaf, the client's own server, shows the hidden host").toBe(hidden);
    expect.soft(await whoisHost(obsHub, X), 'the hub shows the hidden host after the rebind').toBe(leafShows);

    // hub2 was told: one BX B that names the ghost's numeric, says the
    // client is live (L) and carries the leaf's N, the new numeric in it.
    const told = hub2Heard(sinceIso, [pNum]).filter(l => / BX B /.test(l));
    expect.soft(told.length, `hub2 was told of the rebind once${heard()}`).toBe(1);
    expect.soft(told[0] ?? '', 'the line: the old numeric, the session, live, and the N with the new numeric')
      .toMatch(new RegExp(` BX B ${reEscape(pNum)} \\S+ L :${reEscape(X)} \\d+ \\d+ .* ${reEscape(dNum)} :`));

    // hub2 followed the rebind: the leaf's client is the session's primary
    // there too, and the session is live.
    expect(after.primary?.numeric, `hub2: the leaf's client is the primary${heard()}`).toBe(dNum);
    expect.soft(sessionState(after), 'hub2: the session is active').toBe('ACTIVE');
    expect.soft(await whoisHost(obsHub2, X), 'hub2 shows the hidden host after the rebind').toBe(leafShows);

    // hub2's users saw what the hub's users saw of X: nothing.
    const hubSaw = eventsOf(obsHub.allLines.slice(mHub), X, chan);
    const hub2Saw = eventsOf(obsHub2.allLines.slice(mHub2), X, chan);
    expect.soft(hub2Saw, `hub2's users saw of X what the hub's users saw${heard()}`).toEqual(hubSaw);
    expect.soft(hub2Saw, 'and that is nothing: no JOIN, QUIT, CHGHOST, KICK or MODE').toEqual([]);
    expect.soft((await names(obsHub2, chan)).filter(t => t.replace(/^[@%+]+/, '').toLowerCase() === X.toLowerCase()),
      'hub2 lists X once in the channel, with its op').toEqual([`@${X}`]);

    // One user on every server: D's line reaches hub2's users, and a line
    // from hub2 to the nick reaches D.
    const m2 = obsHub2.allLines.length;
    const dm = d.allLines.length;
    d.send(`PRIVMSG ${chan} :from the leaf`);
    const obs2Nick = /:\S+ 001 (\S+) /.exec(obsHub2.allLines.find(l => / 001 /.test(l)) ?? '')?.[1] ?? '';
    obsHub2.send(`PRIVMSG ${X} :to the user`);
    await sleep(3000);
    expect.soft(heardSay(obsHub2.allLines.slice(m2), X, chan, 'from the leaf'),
      "hub2's user hears the leaf connection once").toBe(1);
    expect.soft(heardSay(d.allLines.slice(dm), obs2Nick, X, 'to the user'),
      "D gets hub2's private message once").toBe(1);
  }, 420_000);
});
