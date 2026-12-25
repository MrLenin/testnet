import { describe, it, expect, afterEach } from 'vitest';
import * as tls from 'node:tls';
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
 * A fork server that hosts neither copy follows a merge decided upstream
 * (the same-link successor rule).
 *
 * Bed shape: the hub with two fork servers behind it, the leaf and hub2.
 * One session, one nick X, one session id: its primary P on the hub and a
 * device D on the leaf.  The leaf splits away and, having lost the primary,
 * makes D the session's primary there -- same nick, same session id.  At
 * the relink the hub meets both under one nick and merges them: the leaf's
 * client stays the primary, the hub's becomes its device.
 *
 * hub2 hosts neither client.  It hears the leaf client's N from the hub
 * while it still holds the hub's client under that nick.  Before the rule
 * it treated the two as a classic nick collision and KILLed them, and a
 * KILL of any member ends the whole session on every server.  With the rule
 * it sees that both came over the same link, under one account and one
 * session id: the merge was decided upstream, so it kills nobody, keeps the
 * new client beside the old one, and lets the hub's next line settle the
 * pair.  Its users then see what the hub's users see.
 *
 * Every case keeps hub2 linked throughout: it is the server under test.
 *
 * Not here: a held ghost on the hub that meets the leaf's live primary of
 * the same session.  The hub rebinds its ghost to the leaf's client in
 * place and tells no fork server, so no N reaches hub2 and the rule is
 * not reached; hub2 keeps the ghost's numeric (run 2026-12-16; registered
 * with the third-fork-server residue, its own change).
 */

const HUB2 = SERVERS.hub2;
/** The TLS ports as a host-side run reaches them (each server's own 6697). */
const HUB_TLS_PORT = 6697;
const HUB2_TLS_PORT = 6699;

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** runCheck() on a clean wait buffer (a stale CHECK terminator would end the wait early). */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  const st = await runCheck(op, nick, 15_000);
  op.clearRawBuffer();
  return st;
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

/**
 * What `lines` show of `nick` coming, going or changing in `chan`: its
 * JOIN, PART, QUIT, NICK, a KICK or KILL of it, a channel MODE that names
 * it.  Each as "COMMAND params" (no tags, no hostmask, no sender for a
 * KICK or MODE), in the order received.
 */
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
      case 'QUIT': case 'NICK': hit = src === n; break;
      case 'KICK': hit = p0 === ch && (p.params[1] ?? '').toLowerCase() === n; break;
      case 'KILL': hit = p0 === n; break;
      case 'MODE': hit = p0 === ch && p.params.slice(2).some(x => x.toLowerCase() === n); break;
      default: break;
    }
    if (hit) out.push(`${p.cmd} ${p.params.join(' ')}`);
  }
  return out;
}

/** How many of `lines` are `nick` saying `text` to `chan`. */
function heardSay(lines: string[], nick: string, chan: string, text: string): number {
  return lines.map(parse).filter(p => p && p.cmd === 'PRIVMSG'
    && p.src.toLowerCase() === nick.toLowerCase()
    && (p.params[0] ?? '').toLowerCase() === chan.toLowerCase()
    && p.params[1] === text).length;
}

/** The lines that end a connection or say it was killed: ERROR, or a KILL of `nick`. */
function ended(lines: string[], nick: string): string[] {
  return lines.filter(l => /^ERROR /.test(l)
    || new RegExp(`^(?:@\\S+ )?:\\S+ KILL ${reEscape(nick)} `, 'i').test(l));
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

/**
 * The member rows of an oper's CHECK `chan` for `nick`: '~' for an alias
 * membership, '@' or '+' for a real one with that status, ' ' for a plain
 * one, '!' for a zombie (RPL_CHANUSER: "<oplvl> <clones><zombie><status><nick> (...)").
 */
async function chanRows(op: RawSocketClient, chan: string, nick: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${chan}`);
  await op.waitForParsedLine(m => /Total users::/.test(m.params[m.params.length - 1] ?? '')
    || m.command === '292', 8000);
  const re = new RegExp(`([!~@%+ ])${reEscape(nick)} \\(`, 'i');
  return op.allParsedLines.slice(mark).filter(m => m.command === '287')
    .map(m => re.exec(m.params[m.params.length - 1] ?? '')?.[1])
    .filter((s): s is string => s !== undefined)
    .sort();
}

interface TlsClient {
  sock: tls.TLSSocket;
  send: (l: string) => void;
  lines: string[];
  nick: string;
  waitFor: (re: RegExp, from?: number, ms?: number) => Promise<string>;
}

/** A TLS connection to `host:port` logged in with SASL PLAIN; `nick` is the one the server's 001 gave it. */
async function tlsSasl(host: string, port: number, account: string, password: string,
                       nick: string): Promise<TlsClient> {
  const lines: string[] = [];
  let buf = '';
  const sock = tls.connect({ host, port, rejectUnauthorized: false });
  const send = (l: string): void => { sock.write(l + '\r\n'); };
  sock.on('data', d => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (line.startsWith('PING')) { send('PONG' + line.slice(4)); continue; }
      lines.push(line);
    }
  });
  sock.on('error', () => { /* closed by the test */ });
  await new Promise<void>((res, rej) => { sock.once('secureConnect', () => res()); sock.once('error', rej); });
  const waitFor = async (re: RegExp, from = 0, ms = 10_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = lines.slice(from).find(l => re.test(l));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; since ${from}: ${JSON.stringify(lines.slice(from))}`);
  };
  send('CAP REQ :sasl');
  send(`NICK ${nick}`);
  send(`USER ${nick.slice(-8)} 0 * :tls client`);
  await waitFor(/ CAP .* ACK /);
  send('AUTHENTICATE PLAIN');
  await waitFor(/^AUTHENTICATE/);
  send('AUTHENTICATE ' + Buffer.from(`${account}\0${account}\0${password}`).toString('base64'));
  await waitFor(/ 903 /);
  send('CAP END');
  const welcome = await waitFor(/ 001 /, 0, 15_000);
  await sleep(1000);
  return { sock, send, lines, nick: welcome.split(' ')[2] ?? nick, waitFor };
}

/**
 * The server lines hub2 parsed since `sinceIso` that name one of `numerics`
 * (its debug log's "Server Parsing: <line>"), for a failure's message.
 */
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
      if (wanted.some(n => text.includes(n))) out.push(text.slice(0, 160));
    }
  }
  return out.slice(0, 40);
}

/** Poll (<= `ms`) until `op`'s server has `numeric` as the primary of `nick`; the last reading either way. */
async function primaryBecomes(op: RawSocketClient, nick: string, numeric: string, ms: number):
  Promise<CheckBouncerState> {
  // A server that no longer has the nick at all answers 292, which
  // runCheck() throws on: that is a reading too (nobody there).
  const read = async (): Promise<CheckBouncerState> => {
    try {
      return await check(op, nick);
    } catch (err) {
      op.clearRawBuffer();
      return { aliases: [], faces: [], rawLines: [(err as Error).message] };
    }
  };
  const end = Date.now() + ms;
  let st = await read();
  while (st.primary?.numeric !== numeric && Date.now() < end) {
    await sleep(1000);
    st = await read();
  }
  return st;
}

describe('bouncer: a third fork server follows a same-nick merge decided upstream', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const tlsClients: TlsClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of tlsClients) {
      try { c.send('BOUNCER SET HOLD off'); c.send('QUIT'); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await sleep(500);
    for (const c of tlsClients) {
      try { c.sock.destroy(); } catch { /* gone */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    tlsClients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // A split must never leave the leaf (or anything else) off the bed.
    await assertBedLinks();
  });

  /** A pool account, released after the case. */
  async function account(): Promise<{ account: string; password: string }> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    return a;
  }

  /** Opers on the hub, the leaf and hub2. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; hub2Op: RawSocketClient }> {
    const hubOp = await operOn(HUB);
    clients.push(hubOp);
    const leafOp = await operOn(LEAF);
    clients.push(leafOp);
    const hub2Op = await operOn(HUB2);
    clients.push(hub2Op);
    return { hubOp, leafOp, hub2Op };
  }

  /**
   * Split the leaf away until it has made its device the primary of `nick`
   * there, run `during` on the split network, relink.
   * @returns the numeric of the leaf's new primary.
   */
  async function leafPromotesAcrossASplit(hubOp: RawSocketClient, leafOp: RawSocketClient, nick: string,
                                          during: () => Promise<void>): Promise<string> {
    let leafPrimary = '';
    try {
      await acrossLeafSplit(hubOp, async () => {
        const end = Date.now() + 20_000;
        for (;;) {
          const st = await check(leafOp, nick);
          if (st.primary?.locality === 'local') { leafPrimary = st.primary.numeric; break; }
          if (Date.now() >= end) break;
          await sleep(1000);
        }
        expect(leafPrimary, `setup: the leaf made its device the primary of ${nick}`)
          .toMatch(/^[A-Za-z0-9[\]]{5}$/);
        await during();
      });
    } finally {
      await assertBedLinks();
    }
    return leafPrimary;
  }

  it('two live primaries of one session merged on the hub: hub2 kills nobody and keeps one user in the channel, its own device with it', async () => {
    const acc = await account();
    const X = uniqueNick('ss');
    const chan = uniqueChannel('ss');
    const { hubOp, leafOp, hub2Op } = await opers();

    // P, the session's primary, on the hub; it makes the channel.
    const { client: p } = await createSaslBouncerClient(acc.account, acc.password, { nick: X });
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'setup: P turns hold on').toBe(true);
    await join(p, chan);
    const obsHub = await plain(HUB, 'so', ['multi-prefix']);
    clients.push(obsHub);
    await join(obsHub, chan);
    const obsHub2 = await plain(HUB2, 's2', ['multi-prefix']);
    clients.push(obsHub2);
    await join(obsHub2, chan);

    // D, a device on the leaf; E, a device on hub2 itself.
    const { client: d } = await createSaslBouncerClient(acc.account, acc.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('sd') });
    bouncers.push(d);
    const e = await tlsSasl(HUB2.host, HUB2_TLS_PORT, acc.account, acc.password, uniqueNick('se'));
    tlsClients.push(e);
    expect(e.nick, 'setup: the hub2 login attached to the session (its 001 names X)').toBe(X);
    await sleep(1500);

    const before = await check(hub2Op, X);
    const pNum = before.primary?.numeric ?? '';
    expect(before.primary?.locality, 'setup: hub2 has P, a remote user, as the primary').toBe('remote');
    const eNum = before.aliases.find(a => a.locality === 'local')?.numeric ?? '';
    expect(eNum, 'setup: hub2 files its own device under the session').toMatch(/^[A-Za-z0-9[\]]{5}$/);
    expect(before.aliases, 'setup: hub2 knows two devices, the leaf\'s and its own').toHaveLength(2);

    let mP = 0;
    let mD = 0;
    let mE = 0;
    let mHub = 0;
    let mHub2 = 0;
    let sinceIso = '';
    const dNum = await leafPromotesAcrossASplit(hubOp, leafOp, X, async () => {
      mP = p.allLines.length;
      mD = d.allLines.length;
      mE = e.lines.length;
      mHub = obsHub.allLines.length;
      mHub2 = obsHub2.allLines.length;
      sinceIso = new Date().toISOString();
    });
    const after = await primaryBecomes(hub2Op, X, dNum, 20_000);
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(sinceIso, [pNum, dNum, eNum]))}`;

    // Nobody was killed: all three connections of the session are alive.
    expect(ended(p.allLines.slice(mP), X), `P, on the hub, was not killed${heard()}`).toEqual([]);
    expect(ended(d.allLines.slice(mD), X), `D, on the leaf, was not killed${heard()}`).toEqual([]);
    expect(ended(e.lines.slice(mE), X), `E, on hub2, was not killed${heard()}`).toEqual([]);
    expect(await answers(p, 'p-alive'), 'P still answers').toBe(true);
    expect(await answers(d, 'd-alive'), 'D still answers').toBe(true);

    // hub2 holds one session: the leaf's client is its primary, the hub's
    // client and hub2's own device are its devices.
    expect(after.primary?.numeric, `hub2: the leaf's client is the primary${heard()}`).toBe(dNum);
    expect(after.aliases.map(a => a.numeric).sort(), `hub2: the hub's client and its own device are devices${heard()}`)
      .toEqual([pNum, eNum].sort());
    expect.soft(after.aliases.map(a => a.primaryNumeric), 'hub2: both devices are filed under the new primary')
      .toEqual([dNum, dNum]);

    // hub2's users saw what the hub's users saw of X: nothing.
    const hubSaw = eventsOf(obsHub.allLines.slice(mHub), X, chan);
    const hub2Saw = eventsOf(obsHub2.allLines.slice(mHub2), X, chan);
    expect(hub2Saw, `hub2's users saw of X what the hub's users saw${heard()}`).toEqual(hubSaw);
    expect.soft(hub2Saw, 'and that is nothing: no JOIN, QUIT, KICK or MODE').toEqual([]);
    expect((await names(obsHub2, chan)).filter(t => t.replace(/^[@%+]+/, '').toLowerCase() === X.toLowerCase()),
      'hub2 lists X once in the channel, with its op').toEqual([`@${X}`]);
    expect(await chanRows(hub2Op, chan, X), "hub2's member rows for X are the hub's")
      .toEqual(await chanRows(hubOp, chan, X));

    // One user: each connection's line reaches hub2's users once, and a
    // line from hub2 reaches each connection once.
    const m2 = obsHub2.allLines.length;
    const mH = obsHub.allLines.length;
    d.send(`PRIVMSG ${chan} :from the leaf`);
    p.send(`PRIVMSG ${chan} :from the hub`);
    e.send(`PRIVMSG ${chan} :from hub2`);
    const pm = p.allLines.length;
    const dm = d.allLines.length;
    const em = e.lines.length;
    obsHub2.send(`PRIVMSG ${chan} :to the session`);
    await sleep(3000);
    const own2 = obsHub2.allLines.slice(m2);
    expect.soft(heardSay(own2, X, chan, 'from the leaf'), "hub2's user hears the leaf connection once").toBe(1);
    expect.soft(heardSay(own2, X, chan, 'from the hub'), "hub2's user hears the hub connection once").toBe(1);
    expect.soft(heardSay(own2, X, chan, 'from hub2'), "hub2's user hears hub2's device once").toBe(1);
    expect.soft(heardSay(obsHub.allLines.slice(mH), X, chan, 'from hub2'),
      "the hub's user hears hub2's device once").toBe(1);
    const obs2Nick = /:\S+ 001 (\S+) /.exec(obsHub2.allLines.find(l => / 001 /.test(l)) ?? '')?.[1] ?? '';
    expect.soft(heardSay(p.allLines.slice(pm), obs2Nick, chan, 'to the session'), 'P hears hub2 once').toBe(1);
    expect.soft(heardSay(d.allLines.slice(dm), obs2Nick, chan, 'to the session'), 'D hears hub2 once').toBe(1);
    expect.soft(heardSay(e.lines.slice(em), obs2Nick, chan, 'to the session'), 'E hears hub2 once').toBe(1);
  }, 420_000);

  it("a +Z channel the plaintext survivor is not carried into: hub2's users see the one Net Rider KICK the hub's users see", async () => {
    const acc = await account();
    const accHub = await account();
    const accHub2 = await account();
    const X = uniqueNick('sz');
    const chan = uniqueChannel('sz');
    const { hubOp, leafOp, hub2Op } = await opers();

    // P, on TLS on the hub, makes a TLS-only channel; a TLS user of each of
    // the hub and hub2 is in it.
    const p = await tlsSasl(HUB.host, HUB_TLS_PORT, acc.account, acc.password, X);
    tlsClients.push(p);
    expect(p.nick, 'setup: P registered as X').toBe(X);
    p.send('BOUNCER SET HOLD on');
    await sleep(1500);
    p.send(`JOIN ${chan}`);
    await p.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    p.send(`MODE ${chan} +Z`);
    await p.waitFor(new RegExp(` MODE ${reEscape(chan)} \\+Z`, 'i'));
    const obsHub = await tlsSasl(HUB.host, HUB_TLS_PORT, accHub.account, accHub.password, uniqueNick('zh'));
    tlsClients.push(obsHub);
    obsHub.send(`JOIN ${chan}`);
    await obsHub.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    const obsHub2 = await tlsSasl(HUB2.host, HUB2_TLS_PORT, accHub2.account, accHub2.password, uniqueNick('z2'));
    tlsClients.push(obsHub2);
    obsHub2.send(`JOIN ${chan}`);
    await obsHub2.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));

    // D, a plaintext device on the leaf, attaches once the channel is +Z:
    // it is never mirrored into it.
    const { client: d } = await createSaslBouncerClient(acc.account, acc.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('zd') });
    bouncers.push(d);
    await sleep(1500);
    const before = await check(hub2Op, X);
    const pNum = before.primary?.numeric ?? '';
    expect(before.primary?.locality, 'setup: hub2 has P, a remote user, as the primary').toBe('remote');
    expect(await chanRows(hub2Op, chan, X), 'setup: hub2 has X in the channel as its op, and no device of it')
      .toEqual(['@']);

    let mP = 0;
    let mD = 0;
    let mHub = 0;
    let mHub2 = 0;
    let sinceIso = '';
    const dNum = await leafPromotesAcrossASplit(hubOp, leafOp, X, async () => {
      mP = p.lines.length;
      mD = d.allLines.length;
      mHub = obsHub.lines.length;
      mHub2 = obsHub2.lines.length;
      sinceIso = new Date().toISOString();
    });
    const after = await primaryBecomes(hub2Op, X, dNum, 20_000);
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(sinceIso, [pNum, dNum, chan]))}`;

    expect(ended(p.lines.slice(mP), X), `P, on the hub, was not killed${heard()}`).toEqual([]);
    expect(ended(d.allLines.slice(mD), X), `D, on the leaf, was not killed${heard()}`).toEqual([]);
    expect(await answers(d, 'd-alive'), 'D still answers').toBe(true);
    expect(after.primary?.numeric, `hub2: the leaf's client is the primary${heard()}`).toBe(dNum);
    expect(after.aliases.map(a => a.numeric), `hub2: the hub's client is its device${heard()}`).toEqual([pNum]);

    // The plaintext survivor is not handed the TLS-only channel: X leaves it
    // by one Net Rider KICK, on hub2 as on the hub.
    const kick = [`KICK ${chan} ${X} Net Rider`];
    const hubSaw = eventsOf(obsHub.lines.slice(mHub), X, chan);
    const hub2Saw = eventsOf(obsHub2.lines.slice(mHub2), X, chan);
    expect(hub2Saw, `hub2's users saw of X what the hub's users saw${heard()}`).toEqual(hubSaw);
    expect(hub2Saw, `and that is the one Net Rider KICK${heard()}`).toEqual(kick);
    expect(await chanRows(hub2Op, chan, X), `hub2 has X in the channel in no form, no zombie${heard()}`).toEqual([]);
    expect.soft(await chanRows(hubOp, chan, X), 'nor has the hub').toEqual([]);
  }, 420_000);
});
