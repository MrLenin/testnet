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
import { HUB, operOn, plain, sleep } from '../helpers/chathistory-bed.js';
import { assertBedLinks, HUB2_CONTAINER, run } from '../helpers/bed-control.js';
import { SERVERS, SERVER_NAMES } from '../helpers/multiserver.js';
import { acrossASplit, waitLink } from '../helpers/topology.js';

/**
 * Two copies of one session meet at a fork server that stands BETWEEN their
 * servers (the relay case).
 *
 * Bed shape: hub -- hub2 -- { leaf2, leaf3 }, all fork servers.  One
 * session, one nick X, one session id: its primary P on one leaf and a
 * device D on the other.  One leaf splits away from hub2; the device's
 * server, having lost the primary, makes D the session's primary on its
 * side -- same nick, same nick time, same session id.  At the relink hub2
 * holds one side's client under X (a remote client behind that leaf's link)
 * and hears the other leaf's N for X over the other link.
 *
 * hub2 hosts neither client and the two came over different links, so the
 * same-link successor rule does not apply.  One user must come out of it:
 * nobody is killed, the session keeps one primary on every server, the
 * other connection (if it is live) is its device, and nobody in a channel
 * sees the user leave, join or change.
 *
 * Two halves, by what the pure verdict says about the client hub2 holds:
 *
 *  - it KEEPS (it is live against a held ghost, or of two live primaries
 *    the one with the lower numeric: leaf2's): hub2 declines the N and the
 *    arriving client's own server yields.  The relay rule; these cases
 *    pass.
 *  - it does NOT keep (two live primaries where hub2 has the higher
 *    numeric, a held ghost at hub2 against a live client arriving, a held
 *    ghost arriving against hub2's live client with the higher numeric):
 *    over a link where both ends announce the SERVER flag letter `Y`,
 *    hub2 declines the N all the same, and the linking server yields its
 *    live primary (it becomes the other's device) or rebinds its ghost.
 *    Where the other is a held ghost, its server hands the session back to
 *    the live client; the linking server asks that server (a PING behind
 *    its lines) and states the channel status and its devices only once
 *    the answer names the new primary.  An operator who goes under a ghost
 *    that is no operator comes back without it (accepted, 2026-12-20): no
 *    case here asserts oper status.
 *
 * A decline trusts the other server to answer with lines that name the
 * client hub2 kept, one for each client of its copy.  The last two cases
 * take that client away before the answer arrives (the link to leaf3 is
 * delayed for them): its server splits away, or it hands over to a device
 * of its own while leaf3's copy has two clients.  hub2 must then end what
 * it can no longer file, or leaf3 keeps a user hub2 never heard of.
 *
 * Every case keeps hub2 and the hub linked throughout.
 *
 * hub2 declines only while every fork server it knows of announces the
 * SERVER flag letter `K` (the relay rules; a server announces it only with
 * P10_MESSAGE_TAGS on), and the cases where hub2's client does not keep
 * need `Y` at both ends of the link the N comes over.  With one fork
 * server of the bed on an older build, or with that setting off, hub2
 * declines nothing: the relay cases then end the session as the classic
 * rules do and the cases that delay a link stop at their setup check.
 * With only the link's two ends older than `Y`, the 2a cases still pass
 * and the others end the session.  That is the rule, not a fault of the
 * test.
 */

type Server = typeof HUB;
/** A leaf of the bed; `tlsPort` is the host port its TLS client listener is published on. */
interface Leaf { key: string; server: Server; name: string; tlsPort: number }
const LEAF2: Leaf = { key: 'leaf2', server: SERVERS.leaf2, name: SERVER_NAMES.leaf2, tlsPort: 6700 };
const LEAF3: Leaf = { key: 'leaf3', server: SERVERS.leaf3, name: SERVER_NAMES.leaf3, tlsPort: 6702 };
const LEAF5: Leaf = { key: 'leaf5', server: SERVERS.leaf5, name: SERVER_NAMES.leaf5, tlsPort: 6704 };

/** Every fork server on the bed, by the name its reading is reported under. */
const FORK_SERVERS: Record<string, Server> = {
  hub: HUB,
  leaf1: SERVERS.leaf1,
  hub2: SERVERS.hub2,
  leaf2: SERVERS.leaf2,
  leaf3: SERVERS.leaf3,
  leaf4: SERVERS.leaf4,
  leaf5: SERVERS.leaf5,
};

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** runCheck() on a clean wait buffer; a server that no longer has the nick is a reading too. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    return { aliases: [], faces: [], rawLines: [(err as Error).message] };
  } finally {
    op.clearRawBuffer();
  }
}

/** The lines that end a connection or say it was killed: ERROR, or a KILL of `nick`. */
function ended(lines: string[], nick: string): string[] {
  return lines.filter(l => /^ERROR /.test(l)
    || new RegExp(`^(?:@\\S+ )?:\\S+ KILL ${reEscape(nick)} `, 'i').test(l));
}

/**
 * What a channel-mate was shown of `nick`: every JOIN, PART, QUIT, NICK,
 * KICK, KILL or MODE line that `nick` sent or that names it.
 */
function shownOf(lines: string[], nick: string): string[] {
  const want = nick.toLowerCase();
  return lines.filter((raw) => {
    const line = raw.replace(/^@\S+ /, '');
    if (!line.startsWith(':')) return false;
    const head = line.split(' :')[0].split(' ');
    const source = head[0].slice(1).split('!')[0].toLowerCase();
    const command = (head[1] ?? '').toUpperCase();
    if (!['JOIN', 'PART', 'QUIT', 'NICK', 'KICK', 'KILL', 'MODE'].includes(command)) return false;
    return source === want || head.slice(2).some(p => p.toLowerCase() === want);
  });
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
      if (wanted.some(n => text.includes(n))) out.push(text.slice(0, 170));
    }
  }
  return out.slice(0, 40);
}

/** One server's reading of the session: "primary <numeric> + devices <numerics>", or what CHECK said instead. */
function reading(st: CheckBouncerState): string {
  if (!st.primary) return `no primary (${st.rawLines.slice(0, 2).join(' | ').slice(0, 120)})`;
  return `primary ${st.primary.numeric} + devices ${st.aliases.map(a => a.numeric).sort().join(',') || 'none'}`;
}

/** Whether CHECK shows the session held. */
const holding = (st: CheckBouncerState): boolean =>
  st.rawLines.some(l => /BouncerSession::\s+\S+\s+HOLDING\b/.test(l));

/** A session's two connections after a split and relink, and what was watching. */
interface Scene {
  X: string;
  ops: Record<string, RawSocketClient>;
  p: RawSocketClient;
  d: RawSocketClient;
  /** The primary's numeric before the split. */
  pNum: string;
  /** The device's numeric, the primary on its own side of the split. */
  dNum: string;
  /** Line counts taken on the split network, once both sides had settled. */
  mark: { p: number; d: number; onHub2: number; onHub: number };
  onHub2: RawSocketClient;
  onHub: RawSocketClient;
  sinceIso: string;
}

describe('bouncer: two copies of one session meet at a fork server between their servers', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const used: { account: string; password: string }[] = [];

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
    // A killed connection could not turn hold off: a fresh login does, so
    // the account is not handed back with a held session.
    for (const a of used) {
      try {
        const { client } = await createSaslBouncerClient(a.account, a.password, { nick: uniqueNick('rc') });
        try { await bouncerDisableHold(client); } catch { /* no session */ }
        client.send('QUIT');
        client.close();
      } catch { /* best effort */ }
    }
    used.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // A split must never leave a leaf (or anything else) off the bed.
    await assertBedLinks();
  });

  /** A pool account, released after the case. */
  async function account(): Promise<{ account: string; password: string }> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    used.push({ account: a.account, password: a.password });
    return a;
  }

  /**
   * One session with its primary P on `primaryOn` (hold on, in a channel)
   * and its device D on `deviceOn`, an oper on every fork server, and a
   * channel-mate on hub2 and on the hub.  Nothing is split yet.  P always
   * connects in plain text; D over TLS with `deviceTls`.
   */
  async function oneSession(tag: string, primaryOn: Leaf, deviceOn: Leaf,
                            opts: { deviceTls?: boolean } = {}): Promise<Scene> {
    const X = uniqueNick(tag);
    const chan = uniqueChannel(tag);
    const ops: Record<string, RawSocketClient> = {};
    for (const [name, server] of Object.entries(FORK_SERVERS)) {
      ops[name] = await operOn(server);
      clients.push(ops[name]);
    }
    const acc = await account();
    const { client: p } = await createSaslBouncerClient(acc.account, acc.password,
      { host: primaryOn.server.host, port: primaryOn.server.port, nick: X });
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'setup: P turns hold on').toBe(true);
    await join(p, chan);
    // D logs in only once its server knows P's session: two logins inside
    // one propagation delay start two sessions, which is another problem.
    const known = Date.now() + 15_000;
    let seen = await check(ops[deviceOn.key], X);
    while (seen.primary?.locality !== 'remote' && Date.now() < known) {
      await sleep(500);
      seen = await check(ops[deviceOn.key], X);
    }
    expect(seen.primary?.locality, `setup: ${deviceOn.key} knows P's session (${reading(seen)})`).toBe('remote');
    const { client: d } = await createSaslBouncerClient(acc.account, acc.password, {
      host: deviceOn.server.host,
      port: opts.deviceTls ? deviceOn.tlsPort : deviceOn.server.port,
      tls: opts.deviceTls ?? false,
      nick: uniqueNick('rd'),
    });
    bouncers.push(d);
    await sleep(1500);
    const before = await check(ops.hub2, X);
    expect(before.primary?.locality, `setup: hub2 has P, a remote user, as the primary (${reading(before)})`)
      .toBe('remote');
    expect(before.aliases, `setup: hub2 knows one device, ${deviceOn.key}'s`).toHaveLength(1);
    const pNum = before.primary?.numeric ?? '';

    const onHub2 = await plain(SERVERS.hub2, 'r2', ['multi-prefix']);
    const onHub = await plain(HUB, 'r1', ['multi-prefix']);
    clients.push(onHub2, onHub);
    await join(onHub2, chan);
    await join(onHub, chan);

    return { X, ops, p, d, pNum, dNum: '', mark: { p: 0, d: 0, onHub2: 0, onHub: 0 }, onHub2, onHub, sinceIso: '' };
  }

  /**
   * While one leaf is away from hub2: wait until D's server has made D the
   * session's primary on its side; with `primaryDrops`, P's socket closes
   * meanwhile, so its server holds a ghost.  Then the marks are taken.
   */
  async function onceSplit(s: Scene, primaryOn: Leaf, deviceOn: Leaf, primaryDrops: boolean): Promise<void> {
    const end = Date.now() + 20_000;
    for (;;) {
      const st = await check(s.ops[deviceOn.key], s.X);
      if (st.primary?.locality === 'local') { s.dNum = st.primary.numeric; break; }
      if (Date.now() >= end) break;
      await sleep(1000);
    }
    expect(s.dNum, `setup: ${deviceOn.key} made its device the primary of ${s.X}`)
      .toMatch(/^[A-Za-z0-9[\]]{5}$/);
    let own = await check(s.ops[primaryOn.key], s.X);
    expect(own.primary?.locality, `setup: ${primaryOn.key} still has P as its own primary (${reading(own)})`)
      .toBe('local');
    if (primaryDrops) {
      // P's socket drops while the leaf is away: P's server holds the session.
      s.p.close();
      const held = Date.now() + 15_000;
      own = await check(s.ops[primaryOn.key], s.X);
      while (!holding(own) && Date.now() < held) {
        await sleep(1000);
        own = await check(s.ops[primaryOn.key], s.X);
      }
      expect(holding(own),
        `setup: ${primaryOn.key} holds the session (${own.rawLines.filter(l => /BouncerSession/.test(l)).join(' | ')})`)
        .toBe(true);
      expect(own.primary?.numeric, `setup: ${primaryOn.key} keeps P's client as the held ghost (${reading(own)})`)
        .toBe(s.pNum);
    }
    // Whatever the split itself showed of X is not the relink's doing.
    await sleep(1000);
    s.mark.p = s.p.allLines.length;
    s.mark.d = s.d.allLines.length;
    s.mark.onHub2 = s.onHub2.allLines.length;
    s.mark.onHub = s.onHub.allLines.length;
    s.sinceIso = new Date().toISOString();
  }

  /**
   * oneSession(), then `split` leaves hub2 until D's server has made D the
   * primary on its side (onceSplit()).  Then the relink.
   */
  async function meetAtHub2(tag: string, primaryOn: Leaf, deviceOn: Leaf, split: Leaf,
                            primaryDrops: boolean): Promise<Scene> {
    const s = await oneSession(tag, primaryOn, deviceOn);
    try {
      await acrossASplit(s.ops.hub2, split.name, () => onceSplit(s, primaryOn, deviceOn, primaryDrops));
    } finally {
      await assertBedLinks();
    }
    return s;
  }

  /** Poll (<= `ms`) until `op`'s server has one of `numerics` as primary and the rest as devices. */
  async function settles(op: RawSocketClient, nick: string, numerics: string[], ms: number):
    Promise<CheckBouncerState> {
    const want = [...numerics].sort().join(',');
    const end = Date.now() + ms;
    for (;;) {
      const st = await check(op, nick);
      const have = [st.primary?.numeric ?? '', ...st.aliases.map(a => a.numeric)].sort().join(',');
      if ((st.primary && have === want) || Date.now() >= end) return st;
      await sleep(1000);
    }
  }

  /** Every fork server's reading of the session, hub2's first (it gets the long wait). */
  async function readings(s: Scene, numerics: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    out.hub2 = reading(await settles(s.ops.hub2, s.X, numerics, 25_000));
    for (const name of Object.keys(FORK_SERVERS)) {
      if (name !== 'hub2') out[name] = reading(await settles(s.ops[name], s.X, numerics, 10_000));
    }
    return out;
  }

  /** `want` on every fork server. */
  const everywhere = (want: string): Record<string, string> =>
    Object.fromEntries(Object.keys(FORK_SERVERS).map(name => [name, want]));

  /**
   * Both connections were live when the servers met: nobody is killed,
   * every server has one of the two as the primary and the other as its
   * device, and the channel saw nothing of it.
   */
  async function bothLiveMergeIntoOne(s: Scene): Promise<void> {
    const both = [s.pNum, s.dNum];
    const got = await readings(s, both);
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(s.sinceIso, both))}`;

    expect.soft(ended(s.p.allLines.slice(s.mark.p), s.X), `P was not killed${heard()}`).toEqual([]);
    expect.soft(ended(s.d.allLines.slice(s.mark.d), s.X), 'D was not killed').toEqual([]);
    expect.soft(await answers(s.p, 'p-alive'), 'P still answers').toBe(true);
    expect.soft(await answers(s.d, 'd-alive'), 'D still answers').toBe(true);

    expect.soft(shownOf(s.onHub2.allLines.slice(s.mark.onHub2), s.X),
      'a channel-mate on hub2 was shown nothing of the user').toEqual([]);
    expect.soft(shownOf(s.onHub.allLines.slice(s.mark.onHub), s.X),
      'a channel-mate on the hub was shown nothing of the user').toEqual([]);

    expect([`primary ${s.pNum} + devices ${s.dNum}`, `primary ${s.dNum} + devices ${s.pNum}`],
      `hub2 has one of the two as the primary and the other as its device${heard()}`).toContain(got.hub2);
    expect(got, 'every fork server has the same primary and the same device').toEqual(everywhere(got.hub2));
  }

  /**
   * P's server held a ghost and D was live when the servers met: D is not
   * killed, every server has D's client as the only one of the session,
   * and the channel saw nothing of it.
   */
  async function theLiveOneStays(s: Scene): Promise<void> {
    const got = await readings(s, [s.dNum]);
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(s.sinceIso, [s.pNum, s.dNum]))}`;

    expect.soft(ended(s.d.allLines.slice(s.mark.d), s.X), `D was not killed${heard()}`).toEqual([]);
    expect.soft(await answers(s.d, 'd-alive'), 'D still answers').toBe(true);

    expect.soft(shownOf(s.onHub2.allLines.slice(s.mark.onHub2), s.X),
      'a channel-mate on hub2 was shown nothing of the user').toEqual([]);
    expect.soft(shownOf(s.onHub.allLines.slice(s.mark.onHub), s.X),
      'a channel-mate on the hub was shown nothing of the user').toEqual([]);

    // The ghost is gone: no server keeps the old numeric as the user.
    expect(got, `every fork server has the live client as the only one of the session${heard()}`)
      .toEqual(everywhere(`primary ${s.dNum} + devices none`));
  }

  // ---- hub2's client keeps: the relay rule -------------------------------

  it('two live primaries, hub2 has the one that keeps: nobody is killed and every server ends with one primary', async () => {
    // leaf3 splits: hub2 keeps leaf2's P and hears leaf3's N for D.  Of two
    // live primaries with one nick time the lower numeric keeps: leaf2's.
    await bothLiveMergeIntoOne(await meetAtHub2('rl', LEAF2, LEAF3, LEAF3, false));
  }, 300_000);

  it('a live primary at hub2 and a held ghost arriving: the live one stays and no server keeps the ghost', async () => {
    // P on leaf3, D on leaf2.  leaf3 splits and P's socket drops there, so
    // leaf3 holds a ghost; leaf2 has made D the live primary.  hub2 has D
    // and hears leaf3's N for the ghost: live keeps against held.
    await theLiveOneStays(await meetAtHub2('rh', LEAF3, LEAF2, LEAF3, true));
  }, 300_000);

  // ---- hub2's client does not keep: the linking server yields (`Y`) ------

  it('two live primaries, hub2 has the one with the higher numeric: nobody is killed and every server ends with one primary', async () => {
    // leaf2 splits instead: hub2 keeps leaf3's D and hears leaf2's N for P,
    // the lower numeric.  leaf2 yields all the same.
    await bothLiveMergeIntoOne(await meetAtHub2('rm', LEAF2, LEAF3, LEAF2, false));
  }, 300_000);

  it('a held ghost at hub2 and a live primary arriving: the live one stays and no server keeps the ghost', async () => {
    // P on leaf2, D on leaf3.  leaf3 splits and makes D the primary; P's
    // socket drops, so leaf2 holds a ghost that hub2 knows.  hub2 hears
    // leaf3's N for the live D: leaf3 makes D the ghost's device, and
    // leaf2 hands the session back to D.
    await theLiveOneStays(await meetAtHub2('rg', LEAF2, LEAF3, LEAF3, true));
  }, 300_000);

  it('a live primary at hub2 with the higher numeric and a held ghost arriving: the live one stays and no server keeps the ghost', async () => {
    // P on leaf2, D on leaf3.  leaf2 splits; leaf3 makes D the primary and
    // P's socket drops, so leaf2 holds a ghost.  hub2 has D and hears
    // leaf2's N for the ghost: leaf2 rebinds its ghost to D.
    await theLiveOneStays(await meetAtHub2('r3', LEAF2, LEAF3, LEAF2, true));
  }, 300_000);

  // What the ghost case above must also keep.  With only the server
  // between changed (run 2026-12-18) the case above passed and these did
  // not: the arriving client goes under the ghost and is handed the
  // session back one round trip later, and what its server said in
  // between still named the ghost, which the ghost's own server had
  // retired by then.  The linking server now states its devices and the
  // channel status only once the ghost's server has answered.

  /** A scene whose linking side has one more connection (`other`, on `d2`). */
  interface SceneOfTwo extends Scene { other: string; d2: RawSocketClient; mark2: number }

  /**
   * As the ghost case, with a second connection in the copy that links:
   * P on leaf2 (held at the relink), D on leaf3 and one more device on
   * `otherOn`, which splits away with leaf3.  D speaks last before the
   * split, so both servers of that side make D the primary.
   */
  async function ghostMeetsACopyOfTwo(tag: string, otherOn: Leaf): Promise<SceneOfTwo> {
    const s = await oneSession(tag, LEAF2, LEAF3);
    const acc = used[used.length - 1];
    const { client: d2 } = await createSaslBouncerClient(acc.account, acc.password,
      { host: otherOn.server.host, port: otherOn.server.port, nick: uniqueNick('re') });
    bouncers.push(d2);
    const known = Date.now() + 15_000;
    let seen = await check(s.ops.hub2, s.X);
    while (seen.aliases.length !== 2 && Date.now() < known) {
      await sleep(500);
      seen = await check(s.ops.hub2, s.X);
    }
    expect(seen.aliases, `setup: hub2 knows both devices (${reading(seen)})`).toHaveLength(2);
    // D is the connection that spoke last: the one a promotion picks.
    await sleep(1500);
    s.d.send(`PRIVMSG ${s.X} :last to speak`);
    await sleep(1500);

    let other = '';
    let mark2 = 0;
    try {
      await acrossASplit(s.ops.hub2, LEAF3.name, async () => {
        await onceSplit(s, LEAF2, LEAF3, true);
        const own = await check(s.ops.leaf3, s.X);
        other = own.aliases.map(a => a.numeric).join(',');
        mark2 = d2.allLines.length;
      });
    } finally {
      await assertBedLinks();
    }
    expect(other, `setup: leaf3 has the other connection as D's device (D is ${s.dNum})`)
      .toMatch(/^[A-Za-z0-9[\]]{5}$/);
    return { ...s, other, d2, mark2 };
  }

  /**
   * Neither connection is killed, and every server ends with D as the
   * primary and the other connection as its device: the handover on the
   * ghost's server renumbers the primary that the other device's line
   * names.
   */
  async function bothConnectionsStay(s: SceneOfTwo): Promise<void> {
    const both = [s.dNum, s.other];
    const got = await readings(s, both);
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(s.sinceIso, [s.pNum, ...both]))}`;

    expect.soft(ended(s.d.allLines.slice(s.mark.d), s.X), `D was not killed${heard()}`).toEqual([]);
    expect.soft(ended(s.d2.allLines.slice(s.mark2), s.X), 'the other connection was not killed').toEqual([]);
    expect.soft(await answers(s.d, 'd-alive'), 'D still answers').toBe(true);
    expect.soft(await answers(s.d2, 'd2-alive'), 'the other connection still answers').toBe(true);
    expect.soft(shownOf(s.onHub2.allLines.slice(s.mark.onHub2), s.X),
      'a channel-mate on hub2 was shown nothing of the user').toEqual([]);
    expect.soft(shownOf(s.onHub.allLines.slice(s.mark.onHub), s.X),
      'a channel-mate on the hub was shown nothing of the user').toEqual([]);

    expect(got, `every fork server has D as the primary and the other connection as its device; `
      + `the servers have: ${JSON.stringify(got)}${heard()}`)
      .toEqual(everywhere(`primary ${s.dNum} + devices ${s.other}`));
  }

  it('a held ghost at hub2 and a live primary with a second device on its server arriving: every server ends with both connections', async () => {
    await bothConnectionsStay(await ghostMeetsACopyOfTwo('rv', LEAF3));
  }, 300_000);

  it('a held ghost at hub2 and a live primary with a device on a server behind its own arriving: every server ends with both connections', async () => {
    await bothConnectionsStay(await ghostMeetsACopyOfTwo('rw', LEAF5));
  }, 300_000);

  /**
   * What `op`'s server shows of `nick` in `chan`: '@' for a channel
   * operator, '+' for a voice, 'member' for neither, 'absent' when its WHO
   * lists no such member.  Polled (<= `ms`) until it reads `want`.
   */
  async function statusIn(op: RawSocketClient, chan: string, nick: string, want: string, ms: number):
    Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      const from = op.allLines.length;
      op.send(`WHO ${chan} %nf`);
      try {
        await op.waitForParsedLine(m => m.command === '315', 8000);
      } catch { /* read what came */ }
      let got = 'absent';
      for (const raw of op.allLines.slice(from)) {
        const m = /^(?:@\S+ )?:\S+ 354 \S+ (\S+) (\S+)/.exec(raw);
        if (!m || m[1].toLowerCase() !== nick.toLowerCase()) continue;
        got = m[2].includes('@') ? '@' : m[2].includes('+') ? '+' : 'member';
      }
      op.clearRawBuffer();
      if (got === want || Date.now() >= end) return got;
      await sleep(1000);
    }
  }

  /** A scene in which D made the channel `made` while its leaf was away (TLS-only with `tlsOnly`). */
  interface SceneWithChannel extends Scene { made: string; tlsOnly?: boolean }

  /**
   * As the ghost case; while leaf3 is away D makes a channel there, so D
   * is its operator and the ghost on leaf2 was never in it.
   */
  async function ghostMeetsAnOperator(tag: string, opts: { tlsOnly?: boolean } = {}): Promise<SceneWithChannel> {
    const s = await oneSession(tag, LEAF2, LEAF3, { deviceTls: opts.tlsOnly });
    const made = uniqueChannel(tag);
    try {
      await acrossASplit(s.ops.hub2, LEAF3.name, async () => {
        await onceSplit(s, LEAF2, LEAF3, true);
        await join(s.d, made);
        expect(await statusIn(s.ops.leaf3, made, s.X, '@', 10_000),
          'setup: on leaf3 D is the operator of the channel it made').toBe('@');
        if (opts.tlsOnly) {
          s.d.send(`MODE ${made} +Z`);
          expect(await modesOf(s.ops.leaf3, made, 'Z', 10_000),
            'setup: on leaf3 the channel D made is TLS-only').toContain('Z');
        }
        s.mark.d = s.d.allLines.length;
      });
    } finally {
      await assertBedLinks();
    }
    return { ...s, made, tlsOnly: opts.tlsOnly ?? false };
  }

  /** The mode letters `op`'s server shows for `chan`, polled (<= `ms`) until they include `want`. */
  async function modesOf(op: RawSocketClient, chan: string, want: string, ms: number): Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      op.clearRawBuffer();
      op.send(`MODE ${chan}`);
      let got = '';
      try {
        const m = await op.waitForParsedLine(l => l.command === '324'
          && (l.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 8000);
        got = (m.params[2] ?? '').replace(/^\+/, '');
      } catch { /* none came */ }
      op.clearRawBuffer();
      if (got.includes(want) || Date.now() >= end) return got;
      await sleep(1000);
    }
  }

  /**
   * The live one stays, and every server shows it as an operator of the
   * channel it made: its server gives the channel to the ghost when it
   * makes D the ghost's device, and states D's status only once the
   * ghost's server has answered, naming the client that answer made the
   * primary (D).  In a TLS-only channel the ghost's plain-text connection
   * does not count against D: the judgment waits for the same answer.
   */
  async function theLiveOneKeepsItsStatus(s: SceneWithChannel): Promise<void> {
    await theLiveOneStays(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], s.made, s.X, '@', 15_000);
    }
    expect(got, `every fork server shows ${s.X} as an operator of the channel it made while split; `
      + `the servers show: ${JSON.stringify(got)}`)
      .toEqual(everywhere('@'));
    // And D's own socket was never told it left or lost it.
    expect(shownOf(s.d.allLines.slice(s.mark.d), s.X)
      .filter(l => l.toLowerCase().includes(s.made.toLowerCase())),
      'D was shown nothing of itself in that channel').toEqual([]);
    if (s.tlsOnly) {
      // The case means something only while the channel stays TLS-only.
      const modes: Record<string, string> = {};
      for (const name of Object.keys(FORK_SERVERS)) {
        modes[name] = (await modesOf(s.ops[name], s.made, 'Z', 10_000)).includes('Z') ? 'Z' : 'no Z';
      }
      expect(modes, 'every fork server keeps the channel TLS-only').toEqual(everywhere('Z'));
    }
  }

  it('a held ghost at hub2 and a live primary that is an operator of a channel it made while split: every server shows it as that', async () => {
    await theLiveOneKeepsItsStatus(await ghostMeetsAnOperator('ro'));
  }, 300_000);

  it('the same where the channel is TLS-only, D connects over TLS and the ghost did not: every server shows D as its operator', async () => {
    // Judged against the ghost, a plain-text connection, D would be kicked
    // "Net Rider" from its own channel when the ghost's server answers.
    await theLiveOneKeepsItsStatus(await ghostMeetsAnOperator('rz', { tlsOnly: true }));
  }, 300_000);

  // ---- the two nick times differ: every server must end with one answer ---

  /** One server's answer to "who is `nick`": the session's primary and devices, or nobody. */
  const who = (st: CheckBouncerState): string => (st.primary ? reading(st) : 'nobody');

  it('a held ghost behind hub2 and a later login on the leaf that links: every server ends with the same user', async () => {
    // P on leaf2, no device.  leaf3 splits; P's socket drops, so leaf2
    // holds a ghost under X with P's nick time.  On leaf3, which no longer
    // has P, the user logs in again under X: a live client with a NEWER
    // nick time.  At the relink hub2 has the ghost behind leaf2's link and
    // hears leaf3's N for the login.
    //
    // Which of the two survives is not this case's business.  What it
    // pins: every fork server ends with the SAME answer, and leaf3 never
    // ends not knowing a nick that hub2 still has (a leaf in that state
    // lets a later login under the nick be introduced, and hub2 kills it).
    //
    // As run on 2026-12-17, on the build before the relay rule and on the
    // builds with it: the login on leaf3 starts a session of its own
    // (leaf3 no longer has P's), so at the relink leaf2 ends its held
    // session for the login's live one, while hub2 ends the login by the
    // older nick.  Every server answers "nobody": the user loses both.
    // This case guards that the servers agree; it does not say that
    // outcome is right.
    const X = uniqueNick('rn');
    const chan = uniqueChannel('rn');
    const ops: Record<string, RawSocketClient> = {};
    for (const [name, server] of Object.entries(FORK_SERVERS)) {
      ops[name] = await operOn(server);
      clients.push(ops[name]);
    }
    const acc = await account();
    const { client: p } = await createSaslBouncerClient(acc.account, acc.password,
      { host: LEAF2.server.host, port: LEAF2.server.port, nick: X });
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'setup: P turns hold on').toBe(true);
    await join(p, chan);
    const known = Date.now() + 15_000;
    let seen = await check(ops.leaf3, X);
    while (seen.primary?.locality !== 'remote' && Date.now() < known) {
      await sleep(500);
      seen = await check(ops.leaf3, X);
    }
    expect(seen.primary?.locality, `setup: leaf3 knows P's session (${reading(seen)})`).toBe('remote');
    const pNum = seen.primary?.numeric ?? '';

    let l1: RawSocketClient | undefined;
    let lNum = '';
    let sinceIso = '';
    try {
      await acrossASplit(ops.hub2, LEAF3.name, async () => {
        p.close();                           // no QUIT: a dead socket
        const held = Date.now() + 15_000;
        let own = await check(ops.leaf2, X);
        while (!holding(own) && Date.now() < held) {
          await sleep(1000);
          own = await check(ops.leaf2, X);
        }
        expect(holding(own), `setup: leaf2 holds the session (${reading(own)})`).toBe(true);
        expect(own.primary?.numeric, 'setup: leaf2 keeps P as the held ghost').toBe(pNum);
        expect(holding(await check(ops.hub2, X)), 'setup: hub2 knows the session is held').toBe(true);
        // A nick time is whole seconds: the login's must be later than P's.
        await sleep(2500);
        expect(who(await check(ops.leaf3, X)), 'setup: leaf3, split away, no longer has P').toBe('nobody');
        ({ client: l1 } = await createSaslBouncerClient(acc.account, acc.password,
          { host: LEAF3.server.host, port: LEAF3.server.port, nick: X }));
        bouncers.push(l1);
        const there = await check(ops.leaf3, X);
        expect(there.primary?.locality, `setup: the login is leaf3's own user under ${X} (${reading(there)})`)
          .toBe('local');
        lNum = there.primary?.numeric ?? '';
        await sleep(1000);
        sinceIso = new Date().toISOString();
      });
    } finally {
      await assertBedLinks();
    }
    const heard = (): string => `; hub2 heard: ${JSON.stringify(hub2Heard(sinceIso, [pNum, lNum]))}`;

    // Let the bursts and whatever each side sends after them settle.
    await sleep(8000);
    const after: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) after[name] = who(await check(ops[name], X));
    // Which outcome it was goes in the run's log: the assertions below
    // only ask that the servers agree.
    console.log(`differing nick times, after the relink (ghost ${pNum}, login ${lNum}): ${JSON.stringify(after)}`);
    expect.soft(after, `after the relink every fork server gives the same answer for ${X}${heard()}`)
      .toEqual(everywhere(after.hub2));
    expect.soft(after.leaf3 === 'nobody' && after.hub2 !== 'nobody',
      `leaf3 does not know a nick that hub2 has (leaf3: ${after.leaf3}; hub2: ${after.hub2})`).toBe(false);

    // The user comes back on leaf3 under the same nick.  It must stay: a
    // leaf that knows who holds the nick attaches the login to that
    // session or refuses the nick; one that does not introduces a second
    // X and hub2 kills it.
    let l2: RawSocketClient | undefined;
    try {
      ({ client: l2 } = await createSaslBouncerClient(acc.account, acc.password,
        { host: LEAF3.server.host, port: LEAF3.server.port, nick: X }));
      bouncers.push(l2);
    } catch (err) {
      // Refused at registration: nothing was introduced, nothing to kill.
      console.log(`the next login on leaf3 did not register under ${X}: ${(err as Error).message}`);
    }
    if (l2) {
      await sleep(6000);
      expect.soft(ended(l2.allLines, X), `the user's next login on leaf3 is not killed${heard()}`).toEqual([]);
      expect.soft(await answers(l2, 'l2-alive'), "the user's next login on leaf3 still answers").toBe(true);
    }
    const later: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) later[name] = who(await check(ops[name], X));
    expect(later, `with that login every fork server gives the same answer for ${X}${heard()}`)
      .toEqual(everywhere(later.hub2));
  }, 300_000);

  // ---- the kept client leaves before the other server has answered -------

  /** An image with tc(8), run in hub2's network namespace to delay one link. */
  const NET_TOOLS_IMAGE = 'nicolaka/netshoot:latest';
  const LEAF3_CONTAINER = 'nefarious5';
  /** How long each packet from hub2 to leaf3 is held back. */
  const DELAY_MS = 4000;

  /** Run `script` with NET_ADMIN in `container`'s network namespace. */
  function inNetworkOf(container: string, script: string): { ok: boolean; out: string } {
    const r = spawnSync('docker', ['run', '--rm', '--cap-add', 'NET_ADMIN', '--net', `container:${container}`,
      NET_TOOLS_IMAGE, 'sh', '-c', script], { encoding: 'utf8', timeout: 60_000 });
    return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().slice(0, 400) };
  }

  /** hub2's log lines since `sinceIso` that match `re`. */
  function hub2Logged(sinceIso: string, re: RegExp): string[] {
    const r = spawnSync('docker', ['logs', '--since', sinceIso, HUB2_CONTAINER],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter(l => re.test(l)).map(l => l.slice(0, 220));
  }

  /** Poll hub2's log (<= `ms`) until it has `count` lines matching `re` since `sinceIso`. */
  async function hub2LoggedAtLeast(sinceIso: string, re: RegExp, count: number, ms: number): Promise<string[]> {
    const end = Date.now() + ms;
    for (;;) {
      const got = hub2Logged(sinceIso, re);
      if (got.length >= count || Date.now() >= end) return got;
      await sleep(1000);
    }
  }

  /** The nick `c` registered under, from its 001. */
  function nickOf(c: RawSocketClient): string {
    for (const l of c.allLines) {
      const m = /^(?:@\S+ )?:\S+ 001 (\S+) /.exec(l);
      if (m) return m[1];
    }
    return '';
  }

  /**
   * Wait (<= `ms`) until `to`'s server has read everything `from`'s server
   * had queued for it when this was called: a line from one oper to the
   * other travels the same link, behind all of it.
   */
  async function readUpTo(from: RawSocketClient, to: RawSocketClient, ms: number): Promise<boolean> {
    const nick = nickOf(to);
    if (!nick) return false;
    const token = `read-up-to-${Date.now().toString(36)}`;
    const start = to.allLines.length;
    from.send(`PRIVMSG ${nick} :${token}`);
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (to.allLines.slice(start).some(l => l.includes(token))) return true;
      await sleep(200);
    }
    return false;
  }

  /**
   * Each named server's answer for the session's nick, read again (<= `ms`)
   * until all of them give hub2's: what one server did on a line takes a
   * moment to reach the others.  `names` includes hub2.
   */
  async function onceAgreed(s: Scene, names: string[], ms: number): Promise<Record<string, string>> {
    const end = Date.now() + ms;
    for (;;) {
      const got: Record<string, string> = {};
      for (const name of names) got[name] = who(await check(s.ops[name], s.X));
      if (names.every(name => got[name] === got.hub2) || Date.now() >= end) return got;
      await sleep(1000);
    }
  }

  /**
   * Leave `leaf` linked to hub2 (CONNECT it if hub2's LINKS lacks it); never
   * throws.  With `liftJupe`, hub2's local jupe of it is lifted first
   * (harmless when there is none).
   */
  async function backOnHub2(leaf: Leaf, liftJupe = false): Promise<void> {
    let op: RawSocketClient | undefined;
    try {
      op = await operOn(SERVERS.hub2);
      if (liftJupe) {
        op.send(`JUPE -${leaf.name} 1 :relay race test over`);
        await sleep(500);
      }
      if (!(await waitLink(op, leaf.name, true, 4000))) {
        op.send(`CONNECT ${leaf.name}`);
        if (!(await waitLink(op, leaf.name, true, 90_000))) {
          console.warn(`backOnHub2: ${leaf.name} is still not linked to hub2`);
        }
      }
    } catch (err) {
      console.warn(`backOnHub2: could not relink ${leaf.name}: ${(err as Error).message}`);
    } finally {
      if (op) {
        try { op.send('QUIT'); op.close(); } catch { /* gone */ }
      }
    }
  }

  it("the kept client's server splits away before the other server answered: no server keeps a user the others never heard of", async (ctx) => {
    // P on leaf2 (the lower numeric: it keeps), D on leaf3.  leaf3 splits,
    // makes D the primary on its side and links again: hub2 declines
    // leaf3's N for D, and leaf3, reading hub2's N for P, makes D P's
    // device and says so (BX C).  Here that answer is still on its way --
    // every packet from hub2 to leaf3 is held back, so leaf3 reads hub2's
    // burst late -- when leaf2 leaves hub2 and takes P with it.
    //
    // The BX C then names a primary hub2 no longer has, and leaf3, losing
    // the primary too, makes D the primary again: a live user that hub2
    // and every server behind it were never told of, whose lines are
    // dropped there with no error.  That must not be: hub2 ends the client
    // it declined toward its own server, so the user sees the loss and
    // reconnects, as when the two were KILLed at the N.
    //
    // hub2 must be the one that connects: when leaf3 connects by itself
    // its N and its answer leave together and there is no window.  The
    // case fails in its setup then, saying so.
    if (spawnSync('docker', ['image', 'inspect', NET_TOOLS_IMAGE], { encoding: 'utf8' }).status !== 0) {
      console.warn(`skipped: needs the ${NET_TOOLS_IMAGE} image to delay a link (docker pull ${NET_TOOLS_IMAGE})`);
      ctx.skip();
      return;
    }
    const s = await oneSession('rk', LEAF2, LEAF3);
    const racer = await operOn(SERVERS.hub2);   // reads hub2's notices, cuts leaf2 off
    clients.push(racer);
    const leaf3Addr = run('docker', ['inspect', '-f',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', LEAF3_CONTAINER]).trim();
    expect(leaf3Addr, 'setup: the address hub2 reaches leaf3 at').toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    const linked = ['hub', 'leaf1', 'hub2', 'leaf3', 'leaf5'];
    let got: Record<string, string> = {};
    let away = '';
    let pAnswers = false;
    let leaf2StayedAway = false;
    let answerMissedP: string[] = [];
    let leaf3ReadAll = false;
    let delayed = false;
    const heard = (): string =>
      `; hub2 heard: ${JSON.stringify(hub2Heard(s.sinceIso, [s.pNum, s.dNum]))}`;
    try {
      s.ops.hub2.send(`SQUIT ${LEAF3.name} :relay race test`);
      expect(await waitLink(s.ops.hub2, LEAF3.name, false, 20_000), 'setup: leaf3 left hub2').toBe(true);
      // No settle sleep: leaf3 connects back by itself some tens of
      // seconds after a SQUIT, and hub2 must be first (onceSplit() polls).
      await onceSplit(s, LEAF2, LEAF3, false);

      // A fourth band that only the filter feeds, so nothing else of
      // hub2's is delayed.
      const set = inNetworkOf(HUB2_CONTAINER, [
        'tc qdisc add dev eth0 root handle 1: prio bands 4',
        `tc qdisc add dev eth0 parent 1:4 handle 40: netem delay ${DELAY_MS}ms limit 10000`,
        `tc filter add dev eth0 protocol ip parent 1:0 prio 1 u32 match ip dst ${leaf3Addr}/32 flowid 1:4`,
      ].join(' && '));
      delayed = true;
      expect(set.ok, `setup: hub2's packets to leaf3 are delayed (${set.out})`).toBe(true);

      const from = racer.allLines.length;
      const declined = new RegExp(
        `Bouncer same-nick: ${reEscape(s.pNum)} .* keeps against ${reEscape(s.dNum)} .*declined here`);
      const seenDecline = (): boolean => racer.allLines.slice(from).some(l => declined.test(l));
      s.ops.hub2.send(`CONNECT ${LEAF3.name}`);
      const by = Date.now() + 90_000;
      while (!seenDecline() && Date.now() < by) await sleep(40);
      expect(seenDecline(), `setup: hub2 declined leaf3's N for D${heard()}`).toBe(true);
      // The kept client's server leaves hub2, the answer still on its way,
      // and stays away until the servers were read: a local jupe on hub2.
      // (After a plain SQUIT leaf2 connects again by itself in about 30 s,
      // which is inside the time the readings can take.)
      racer.send(`JUPE +${LEAF2.name} 300 :relay race test`);
      expect(await waitLink(s.ops.hub2, LEAF2.name, false, 20_000), 'setup: leaf2 left hub2').toBe(true);
      // leaf3 reads hub2's burst DELAY_MS after it was sent, and its
      // answer comes back at once.  No fixed wait covers what follows: the
      // delayed link carries a burst at the pace of the delay.  So wait for
      // the answer in hub2's log, then for leaf3 to have read all hub2 sent
      // it, and only then lift the delay (lifting it drops the packets it
      // holds, and each of those costs a retransmission timeout).
      answerMissedP = await hub2LoggedAtLeast(s.sinceIso,
        new RegExp(`BX C: primary ${reEscape(s.pNum)} not found`), 1, DELAY_MS + 45_000);
      leaf3ReadAll = await readUpTo(racer, s.ops.leaf3, 120_000);
      inNetworkOf(HUB2_CONTAINER, 'tc qdisc del dev eth0 root');
      delayed = false;

      got = await onceAgreed(s, linked, 20_000);
      away = who(await check(s.ops.leaf2, s.X));
      pAnswers = await answers(s.p, 'p-alive');
      leaf2StayedAway = await waitLink(s.ops.hub2, LEAF2.name, false, 4000);
    } finally {
      if (delayed) inNetworkOf(HUB2_CONTAINER, 'tc qdisc del dev eth0 root');
      await backOnHub2(LEAF3);
      await backOnHub2(LEAF2, true);
      await sleep(3000);
      await assertBedLinks();
    }

    expect(answerMissedP,
      `setup: leaf3's answer reached hub2 after P had left it (hub2 must connect to leaf3, and the delay must hold)${heard()}`)
      .not.toEqual([]);
    expect(leaf3ReadAll, 'setup: leaf3 read all hub2 had sent it before the servers were read').toBe(true);
    expect(leaf2StayedAway, 'setup: leaf2 stayed away from hub2 while the servers were read').toBe(true);

    expect.soft(away, 'leaf2, split away, still has P as its own live primary')
      .toBe(`primary ${s.pNum} + devices none`);
    expect.soft(pAnswers, 'P still answers').toBe(true);
    expect.soft(got.hub2, `hub2 has nobody under the nick: P left with its server${heard()}`).toBe('nobody');
    // The case's point: leaf3 does not keep a user hub2 was never told of.
    expect(got, `every server still linked to hub2 gives the same answer for ${s.X}; answers: ${JSON.stringify(got)}${heard()}`)
      .toEqual(Object.fromEntries(linked.map(name => [name, got.hub2])));
    expect(ended(s.d.allLines.slice(s.mark.d), s.X), 'D was told it was ended').not.toEqual([]);

    // leaf2 is back: P is the session's only client, on every server.
    const after = await readings(s, [s.pNum]);
    expect(after, `after leaf2 links again every fork server has P alone${heard()}`)
      .toEqual(everywhere(`primary ${s.pNum} + devices none`));
  }, 420_000);

  it("the kept client hands over to its own device before the other server answered: no device of the other copy is left that hub2 never heard of", async (ctx) => {
    // P and its device P2 on leaf2 (the lower numeric: P keeps), D and D2
    // on leaf3.  leaf3 splits, makes one of its two the primary on its
    // side and links again: hub2 declines leaf3's N, and leaf3, reading
    // hub2's N for P, makes both of its clients P's devices and says so
    // (one BX C each).  That answer is still on its way -- hub2's packets
    // to leaf3 are held back -- when P's socket closes and leaf2 makes P2
    // the primary (BX P): hub2 has P2 in P's place.
    //
    // Both BX C then name a primary hub2 no longer has and file nothing.
    // hub2 ends the client it declined; the other one must not stay on
    // leaf3 as P2's device, live there and unknown to hub2 and every
    // server behind it, its lines dropped with no error.  It is ended
    // toward leaf3 as well, so the user sees it and reconnects.
    if (spawnSync('docker', ['image', 'inspect', NET_TOOLS_IMAGE], { encoding: 'utf8' }).status !== 0) {
      console.warn(`skipped: needs the ${NET_TOOLS_IMAGE} image to delay a link (docker pull ${NET_TOOLS_IMAGE})`);
      ctx.skip();
      return;
    }
    /** Longer than the other case's: P's handover must reach hub2 inside it. */
    const HANDOVER_DELAY_MS = 7000;
    const s = await oneSession('rs', LEAF2, LEAF3);
    const acc = used[used.length - 1];
    const { client: p2 } = await createSaslBouncerClient(acc.account, acc.password,
      { host: LEAF2.server.host, port: LEAF2.server.port, nick: uniqueNick('rq') });
    bouncers.push(p2);
    const { client: d2 } = await createSaslBouncerClient(acc.account, acc.password,
      { host: LEAF3.server.host, port: LEAF3.server.port, nick: uniqueNick('re') });
    bouncers.push(d2);
    const three = Date.now() + 15_000;
    let whole = await check(s.ops.hub2, s.X);
    while (whole.aliases.length !== 3 && Date.now() < three) {
      await sleep(500);
      whole = await check(s.ops.hub2, s.X);
    }
    expect(whole.aliases, `setup: hub2 knows three devices of P (${reading(whole)})`).toHaveLength(3);

    const racer = await operOn(SERVERS.hub2);   // reads hub2's notices
    clients.push(racer);
    const leaf3Addr = run('docker', ['inspect', '-f',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', LEAF3_CONTAINER]).trim();
    expect(leaf3Addr, 'setup: the address hub2 reaches leaf3 at').toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    let got: Record<string, string> = {};
    let p2Num = '';
    let siblingNum = '';
    let handedOver = '';
    let answerMissedP: string[] = [];
    let leaf3ReadAll = false;
    let p2Answers = false;
    let marks = { d: 0, d2: 0, p2: 0 };
    let delayed = false;
    const heard = (): string =>
      `; hub2 heard: ${JSON.stringify(hub2Heard(s.sinceIso, [s.pNum, s.dNum, siblingNum].filter(Boolean)))}`;
    try {
      s.ops.hub2.send(`SQUIT ${LEAF3.name} :relay race test`);
      expect(await waitLink(s.ops.hub2, LEAF3.name, false, 20_000), 'setup: leaf3 left hub2').toBe(true);
      await onceSplit(s, LEAF2, LEAF3, false);
      const far = await check(s.ops.leaf3, s.X);
      expect(far.aliases, `setup: leaf3 has its other client as the new primary's device (${reading(far)})`)
        .toHaveLength(1);
      siblingNum = far.aliases[0]?.numeric ?? '';
      const near = await check(s.ops.leaf2, s.X);
      expect(near.aliases, `setup: leaf2 has P2 as P's only device now (${reading(near)})`).toHaveLength(1);
      p2Num = near.aliases[0]?.numeric ?? '';
      marks = { d: s.d.allLines.length, d2: d2.allLines.length, p2: p2.allLines.length };

      const set = inNetworkOf(HUB2_CONTAINER, [
        'tc qdisc add dev eth0 root handle 1: prio bands 4',
        `tc qdisc add dev eth0 parent 1:4 handle 40: netem delay ${HANDOVER_DELAY_MS}ms limit 10000`,
        `tc filter add dev eth0 protocol ip parent 1:0 prio 1 u32 match ip dst ${leaf3Addr}/32 flowid 1:4`,
      ].join(' && '));
      delayed = true;
      expect(set.ok, `setup: hub2's packets to leaf3 are delayed (${set.out})`).toBe(true);

      const from = racer.allLines.length;
      const declined = new RegExp(
        `Bouncer same-nick: ${reEscape(s.pNum)} .* keeps against ${reEscape(s.dNum)} .*declined here`);
      const seenDecline = (): boolean => racer.allLines.slice(from).some(l => declined.test(l));
      s.ops.hub2.send(`CONNECT ${LEAF3.name}`);
      const by = Date.now() + 90_000;
      while (!seenDecline() && Date.now() < by) await sleep(40);
      expect(seenDecline(), `setup: hub2 declined leaf3's N for its primary${heard()}`).toBe(true);
      // P's socket closes, the answer still on its way: leaf2 hands the
      // session to P2, and hub2 hears of it at once.
      s.p.close();
      const over = Date.now() + 4000;
      let now = await check(s.ops.hub2, s.X);
      while (now.primary?.numeric !== p2Num && Date.now() < over) {
        await sleep(100);
        now = await check(s.ops.hub2, s.X);
      }
      handedOver = reading(now);
      // One answer for each of leaf3's two clients; then leaf3 must have
      // read all hub2 sent on them, and only then is the delay lifted (see
      // the case above).
      answerMissedP = await hub2LoggedAtLeast(s.sinceIso,
        new RegExp(`BX C: primary ${reEscape(s.pNum)} not found`), 2, HANDOVER_DELAY_MS + 45_000);
      leaf3ReadAll = await readUpTo(racer, s.ops.leaf3, 120_000);
      inNetworkOf(HUB2_CONTAINER, 'tc qdisc del dev eth0 root');
      delayed = false;

      got = await onceAgreed(s, Object.keys(FORK_SERVERS), 20_000);
      p2Answers = await answers(p2, 'p2-alive');
    } finally {
      if (delayed) inNetworkOf(HUB2_CONTAINER, 'tc qdisc del dev eth0 root');
      await backOnHub2(LEAF3);
      await sleep(3000);
      await assertBedLinks();
    }

    expect(handedOver, `setup: hub2 had P2 in P's place before leaf3's answer${heard()}`)
      .toMatch(new RegExp(`^primary ${reEscape(p2Num)} `));
    expect(answerMissedP.length,
      `setup: both of leaf3's answers reached hub2 after P had left it (hub2 must connect to leaf3, and the delay must hold)${heard()}`)
      .toBeGreaterThanOrEqual(2);
    expect(leaf3ReadAll, 'setup: leaf3 read all hub2 had sent it before the servers were read').toBe(true);

    expect.soft(ended(p2.allLines.slice(marks.p2), s.X), `P2 was not killed${heard()}`).toEqual([]);
    expect.soft(p2Answers, 'P2 still answers').toBe(true);
    // The case's point: leaf3 keeps no client hub2 was never told of.
    expect(got, `every fork server gives hub2's answer for ${s.X}; answers: ${JSON.stringify(got)}${heard()}`)
      .toEqual(everywhere(got.hub2));
    expect.soft(got.hub2, `hub2 has P2 alone: neither of leaf3's two was filed${heard()}`)
      .toBe(`primary ${p2Num} + devices none`);
    expect.soft(ended(s.d.allLines.slice(marks.d), s.X), "leaf3's first client was told it was ended").not.toEqual([]);
    expect.soft(ended(d2.allLines.slice(marks.d2), s.X), "leaf3's second client was told it was ended").not.toEqual([]);
  }, 420_000);

  // ---- the yielding side's channels: told to every server, held-back burst or not ----

  const LEAF5_CONTAINER = 'nefarious7';
  /**
   * How long each packet from leaf5 to leaf3 is held back.  leaf3 has
   * leaf5 "in burst" from leaf5's SERVER line until its burst's end, which
   * arrives one delay later; hub2 must link to leaf3 inside that time.
   */
  const GATE_DELAY_MS = 8000;

  /** `container`'s log lines since `sinceIso` that match `re`. */
  function containerLogged(container: string, sinceIso: string, re: RegExp): string[] {
    const r = spawnSync('docker', ['logs', '--since', sinceIso, container],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter(l => re.test(l)).map(l => l.slice(0, 220));
  }

  /** Poll `container`'s log (<= `ms`) until it has a line matching `re` since `sinceIso`. */
  async function containerLoggedWithin(container: string, sinceIso: string, re: RegExp, ms: number):
    Promise<string[]> {
    const end = Date.now() + ms;
    for (;;) {
      const got = containerLogged(container, sinceIso, re);
      if (got.length > 0 || Date.now() >= end) return got;
      await sleep(1000);
    }
  }

  /** Leave leaf5 linked to leaf3 (CONNECT from leaf5 if leaf3's LINKS lacks it); never throws. */
  async function leaf5BackOnLeaf3(): Promise<void> {
    let op3: RawSocketClient | undefined;
    let op5: RawSocketClient | undefined;
    try {
      op3 = await operOn(SERVERS.leaf3);
      if (!(await waitLink(op3, LEAF5.name, true, 4000))) {
        op5 = await operOn(SERVERS.leaf5);
        op5.send(`CONNECT ${LEAF3.name}`);
        if (!(await waitLink(op3, LEAF5.name, true, 120_000))) {
          console.warn('leaf5BackOnLeaf3: leaf5 is still not linked to leaf3');
        }
      }
    } catch (err) {
      console.warn(`leaf5BackOnLeaf3: could not relink leaf5: ${(err as Error).message}`);
    } finally {
      for (const op of [op3, op5]) {
        if (op) {
          try { op.send('QUIT'); op.close(); } catch { /* gone */ }
        }
      }
    }
  }

  /**
   * Both connections were live when the servers met (bothLiveMergeIntoOne),
   * and the channel the yielding one made while its server was away went to
   * the session's primary with its status: every server shows the user as
   * an operator of it, and the primary's own socket was told it joined.
   */
  async function theChannelMadeWhileSplitFollows(s: SceneWithChannel): Promise<void> {
    await bothLiveMergeIntoOne(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], s.made, s.X, '@', 15_000);
    }
    expect(got, `every fork server shows ${s.X} as an operator of the channel its connection on leaf3 made while split; `
      + `the servers show: ${JSON.stringify(got)}`)
      .toEqual(everywhere('@'));
    const made = s.made.toLowerCase();
    expect.soft(s.p.allLines.slice(s.mark.p)
      .some(l => /^(?:@\S+ )?:\S+ JOIN /.test(l) && l.toLowerCase().includes(made)),
      "P's own socket was told it joined that channel").toBe(true);
    expect.soft(shownOf(s.d.allLines.slice(s.mark.d), s.X).filter(l => l.toLowerCase().includes(made)),
      'D was shown nothing of itself in that channel').toEqual([]);
  }

  it('two live primaries, the one that yields made a channel while split: every server shows the user in it', async () => {
    // As the first case; while leaf3 is away D makes a channel there.  At
    // the relink leaf3 makes D P's device and hands P the channel, with
    // D's status: it says so to hub2 (a JOIN, the channel's modes, the
    // status), and hub2 passes it on.
    const s = await oneSession('rm', LEAF2, LEAF3);
    const made = uniqueChannel('rm');
    try {
      await acrossASplit(s.ops.hub2, LEAF3.name, async () => {
        await onceSplit(s, LEAF2, LEAF3, false);
        await join(s.d, made);
        expect(await statusIn(s.ops.leaf3, made, s.X, '@', 10_000),
          'setup: on leaf3 D is the operator of the channel it made').toBe('@');
        s.mark.p = s.p.allLines.length;
        s.mark.d = s.d.allLines.length;
      });
    } finally {
      await assertBedLinks();
    }
    await theChannelMadeWhileSplitFollows({ ...s, made });
  }, 300_000);

  /** Whether a link can be delayed here; says why not when it cannot. */
  function canDelayALink(): boolean {
    if (spawnSync('docker', ['image', 'inspect', NET_TOOLS_IMAGE], { encoding: 'utf8' }).status === 0) return true;
    console.warn(`skipped: needs the ${NET_TOOLS_IMAGE} image to delay a link (docker pull ${NET_TOOLS_IMAGE})`);
    return false;
  }

  /**
   * leaf3 leaves hub2 and is kept away, `whileAway` runs, and hub2 links to
   * leaf3 again while leaf3 holds its burst to hub2 back.
   *
   * A server that has sessions of its own holds its burst to a new link
   * back while another of its links is still in its burst.  Here leaf5 is
   * linking to leaf3 at that moment (leaf5's packets to leaf3 are delayed,
   * so its burst is slow to end).  hub2's burst is read at once, under the
   * held-back burst.
   *
   * Returns once the held-back burst has gone out and both ends have read
   * all of it, and fails when the setup did not hold.  The bed's links are
   * put back whatever happened.
   */
  async function healBehindAHeldBackBurst(s: Scene, racer: RawSocketClient,
                                          whileAway: () => Promise<void>): Promise<void> {
    const leaf3Addr = run('docker', ['inspect', '-f',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', LEAF3_CONTAINER]).trim();
    expect(leaf3Addr, 'setup: the address leaf5 reaches leaf3 at').toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    const hub2Name = reEscape(SERVER_NAMES.hub2);
    let heldBack: string[] = [];
    let released: string[] = [];
    let leaf5Linked = false;
    let hub2Linked = false;
    let leaf3ReadLeaf5 = false;
    let hub2ReadLeaf3 = false;
    let delayed = false;
    try {
      // leaf3 leaves hub2 and stays away (it connects again by itself
      // otherwise): a jupe on hub2, lifted when leaf3 is to link.
      racer.send(`JUPE +${LEAF3.name} 600 :held-back burst test`);
      expect(await waitLink(s.ops.hub2, LEAF3.name, false, 20_000), 'setup: leaf3 left hub2').toBe(true);
      await whileAway();
      s.mark.p = s.p.allLines.length;
      s.mark.d = s.d.allLines.length;
      s.sinceIso = new Date().toISOString();

      // leaf5 leaves leaf3 and links again, every packet it sends leaf3
      // held back: leaf3 has it "in burst" for one delay.
      const set = inNetworkOf(LEAF5_CONTAINER, [
        'tc qdisc add dev eth0 root handle 1: prio bands 4',
        `tc qdisc add dev eth0 parent 1:4 handle 40: netem delay ${GATE_DELAY_MS}ms limit 10000`,
        `tc filter add dev eth0 protocol ip parent 1:0 prio 1 u32 match ip dst ${leaf3Addr}/32 flowid 1:4`,
      ].join(' && '));
      delayed = true;
      expect(set.ok, `setup: leaf5's packets to leaf3 are delayed (${set.out})`).toBe(true);
      s.ops.leaf3.send(`SQUIT ${LEAF5.name} :held-back burst test`);
      expect(await waitLink(s.ops.leaf3, LEAF5.name, false, 20_000), 'setup: leaf5 left leaf3').toBe(true);
      s.ops.leaf5.send(`CONNECT ${LEAF3.name}`);
      // The link's handshake crosses the delay several times.
      leaf5Linked = await waitLink(s.ops.leaf3, LEAF5.name, true, 6 * GATE_DELAY_MS + 60_000);
      expect(leaf5Linked, 'setup: leaf5 linked to leaf3 again').toBe(true);

      // Now, inside one delay: hub2 links to leaf3.
      racer.send(`JUPE -${LEAF3.name} 1 :held-back burst test over`);
      await sleep(200);
      racer.send(`CONNECT ${LEAF3.name}`);
      hub2Linked = await waitLink(s.ops.hub2, LEAF3.name, true, 60_000);
      heldBack = containerLogged(LEAF3_CONTAINER, s.sinceIso,
        new RegExp(`Bouncer: gating peer ${hub2Name} burst until`));
      // The burst goes out when leaf5's ends.  Then everything on its way
      // is read before the delay is lifted (lifting it drops the packets
      // it holds, and each of those costs a retransmission timeout).
      released = await containerLoggedWithin(LEAF3_CONTAINER, s.sinceIso,
        new RegExp(`releasing gate on ${hub2Name}|burst gate expired for ${hub2Name}`), GATE_DELAY_MS + 60_000);
      leaf3ReadLeaf5 = await readUpTo(s.ops.leaf5, s.ops.leaf3, 120_000);
      inNetworkOf(LEAF5_CONTAINER, 'tc qdisc del dev eth0 root');
      delayed = false;
      hub2ReadLeaf3 = await readUpTo(s.ops.leaf3, racer, 60_000);
    } finally {
      if (delayed) inNetworkOf(LEAF5_CONTAINER, 'tc qdisc del dev eth0 root');
      await backOnHub2(LEAF3, true);
      await leaf5BackOnLeaf3();
      await sleep(3000);
      await assertBedLinks();
    }

    expect(hub2Linked, 'setup: hub2 linked to leaf3').toBe(true);
    expect(heldBack, 'setup: leaf3 held its burst to hub2 back (hub2 must link while leaf5 is still in its burst)')
      .not.toEqual([]);
    expect(released, 'setup: leaf3 let its burst to hub2 go').not.toEqual([]);
    expect(leaf3ReadLeaf5, 'setup: leaf3 read all leaf5 had sent it').toBe(true);
    expect(hub2ReadLeaf3, 'setup: hub2 read all leaf3 had sent it').toBe(true);
  }

  it('the same while the yielding server holds its burst to hub2 back: every server still shows the user in the channel', async (ctx) => {
    // hub2's burst is read at once: leaf3 makes D P's device under the
    // held-back burst and hands P the channel D made.  What it then says
    // of the channel must reach hub2 too, when the burst goes out or
    // before; a link that is skipped while it is held back and never told
    // afterwards leaves hub2 and every server behind it without the user
    // in that channel.
    if (!canDelayALink()) {
      ctx.skip();
      return;
    }
    const s = await oneSession('rg', LEAF2, LEAF3);
    const made = uniqueChannel('rg');
    const racer = await operOn(SERVERS.hub2);   // keeps leaf3 away, then lets it back
    clients.push(racer);

    await healBehindAHeldBackBurst(s, racer, async () => {
      await onceSplit(s, LEAF2, LEAF3, false);
      await join(s.d, made);
      expect(await statusIn(s.ops.leaf3, made, s.X, '@', 10_000),
        'setup: on leaf3 D is the operator of the channel it made').toBe('@');
    });

    await theChannelMadeWhileSplitFollows({ ...s, made });
  }, 480_000);

  it('the same held-back heal where the other side has an older channel of that name: the user is a plain member of it everywhere', async (ctx) => {
    // The channel was made twice while the servers were apart.  On P's
    // side it is the older one, and P is a plain member of it; on leaf3 D
    // made a younger one and is its operator.  When the servers meet the
    // older channel stands and everything the younger one gave is void.
    // leaf3 hands P the channel with D's status under its held-back burst,
    // then reads hub2's BURST of the older channel, which names P as a
    // plain member.  An op from the channel that lost must not stay with P
    // on leaf3, and must not travel with what leaf3's burst says of the
    // channel when it goes out.
    if (!canDelayALink()) {
      ctx.skip();
      return;
    }
    const s = await oneSession('rv', LEAF2, LEAF3);
    const made = uniqueChannel('rv');
    const racer = await operOn(SERVERS.hub2);   // keeps leaf3 away, and makes the older channel
    clients.push(racer);

    await healBehindAHeldBackBurst(s, racer, async () => {
      await onceSplit(s, LEAF2, LEAF3, false);
      await join(racer, made);
      await join(s.p, made);
      expect(await statusIn(s.ops.leaf2, made, s.X, 'member', 10_000),
        'setup: on leaf2 P is a plain member of the channel hub2\'s oper made').toBe('member');
      await sleep(2500);   // a channel's timestamp is in whole seconds
      await join(s.d, made);
      expect(await statusIn(s.ops.leaf3, made, s.X, '@', 10_000),
        'setup: on leaf3 D is the operator of the younger channel it made').toBe('@');
    });

    await bothLiveMergeIntoOne(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], made, s.X, 'member', 15_000);
    }
    expect(got, `every fork server shows ${s.X} as a plain member of the older channel; `
      + `the servers show: ${JSON.stringify(got)}`)
      .toEqual(everywhere('member'));
    const chan = made.toLowerCase();
    expect.soft(s.p.allLines.slice(s.mark.p)
      .filter(l => /^(?:@\S+ )?:\S+ MODE /.test(l) && l.toLowerCase().includes(chan)),
      "P's own socket was shown no change of status in that channel").toEqual([]);
  }, 480_000);

  it('two live primaries where the other side has an older channel of that name, no burst held back: the user is a plain member of it everywhere', async () => {
    // As the case before, with nothing held back: leaf3 says the channel
    // it handed P at once, with D's status, and has sent its burst's end
    // by then.  hub2 has the older channel with P as a plain member in
    // it: it refuses the status and says so to leaf3.  leaf3 reads hub2's
    // BURST of the older channel, which names P, and passes it to leaf5.
    // Every server must end with a plain member -- leaf5 too, which only
    // ever hears of this through leaf3, whatever build leaf3 or leaf5 runs.
    const s = await oneSession('ru', LEAF2, LEAF3);
    const made = uniqueChannel('ru');
    const racer = await operOn(SERVERS.hub2);   // makes the older channel
    clients.push(racer);
    try {
      await acrossASplit(s.ops.hub2, LEAF3.name, async () => {
        await onceSplit(s, LEAF2, LEAF3, false);
        await join(racer, made);
        await join(s.p, made);
        expect(await statusIn(s.ops.leaf2, made, s.X, 'member', 10_000),
          'setup: on leaf2 P is a plain member of the channel hub2\'s oper made').toBe('member');
        await sleep(2500);   // a channel's timestamp is in whole seconds
        await join(s.d, made);
        expect(await statusIn(s.ops.leaf3, made, s.X, '@', 10_000),
          'setup: on leaf3 D is the operator of the younger channel it made').toBe('@');
        s.mark.p = s.p.allLines.length;
        s.mark.d = s.d.allLines.length;
      });
    } finally {
      await assertBedLinks();
    }

    await bothLiveMergeIntoOne(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], made, s.X, 'member', 15_000);
    }
    expect(got, `every fork server shows ${s.X} as a plain member of the older channel; `
      + `the servers show: ${JSON.stringify(got)}`)
      .toEqual(everywhere('member'));
    const chan = made.toLowerCase();
    expect.soft(s.p.allLines.slice(s.mark.p)
      .filter(l => /^(?:@\S+ )?:\S+ MODE /.test(l) && l.toLowerCase().includes(chan)),
      "P's own socket was shown no change of status in that channel").toEqual([]);
  }, 300_000);

  // ---- the other side's older channel shuts the primary out ----------------

  /** A ride scene: the session, the channel made on both sides, and hub2's oper who made the older one. */
  interface RideScene { s: Scene; made: string; racer: RawSocketClient; racerMark: number }

  /**
   * While leaf3 is away from hub2, hub2's oper makes a channel and sets
   * `lock` on it ('+k <key>', '+i', or '' for none); P is never in it.  On
   * leaf3, D makes a younger channel of the same name and is its operator.
   * When the servers meet leaf3's copy yields: D becomes P's device and
   * leaf3 hands P the channel D made, which on P's side is the older,
   * locked one.  `heldBack`: leaf3 holds its burst to hub2 back meanwhile.
   */
  async function rideScene(tag: string, lock: string, heldBack: boolean): Promise<RideScene> {
    const s = await oneSession(tag, LEAF2, LEAF3);
    const made = uniqueChannel(tag);
    const racer = await operOn(SERVERS.hub2);   // makes the older channel (and keeps leaf3 away when held back)
    clients.push(racer);
    const r: RideScene = { s, made, racer, racerMark: 0 };

    const whileAway = async (): Promise<void> => {
      await onceSplit(s, LEAF2, LEAF3, false);
      await join(racer, made);
      if (lock) {
        racer.send(`MODE ${made} ${lock}`);
        const letter = lock.trim().split(/\s+/)[0];
        await racer.waitForParsedLine(m => m.command === 'MODE'
          && (m.params[0] ?? '').toLowerCase() === made.toLowerCase()
          && (m.params[1] ?? '') === letter, 10_000);
      }
      expect(await statusIn(s.ops.leaf2, made, s.X, 'absent', 5_000),
        'setup: P is not in the channel hub2\'s oper made').toBe('absent');
      await sleep(2500);   // a channel's timestamp is in whole seconds
      await join(s.d, made);
      expect(await statusIn(s.ops.leaf3, made, s.X, '@', 10_000),
        'setup: on leaf3 D is the operator of the younger channel it made').toBe('@');
      s.mark.p = s.p.allLines.length;
      s.mark.d = s.d.allLines.length;
      r.racerMark = racer.allLines.length;
    };

    if (heldBack) {
      await healBehindAHeldBackBurst(s, racer, whileAway);
    } else {
      try {
        await acrossASplit(s.ops.hub2, LEAF3.name, whileAway);
      } finally {
        await assertBedLinks();
      }
    }
    return r;
  }

  /**
   * The older channel's lock shuts P out: the session merges as usual, P
   * is in that channel on no server, P's own socket was never told it
   * joined, D (on the side that yielded) was told it was kicked, and the
   * channel's members on P's side saw nothing of the user.
   */
  async function theRiderIsKeptOut(r: RideScene): Promise<void> {
    const { s, made, racer } = r;
    await bothLiveMergeIntoOne(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], made, s.X, 'absent', 15_000);
    }
    expect(got, `no fork server shows ${s.X} in the older, locked channel; the servers show: ${JSON.stringify(got)}`)
      .toEqual(everywhere('absent'));
    const chan = made.toLowerCase();
    expect.soft(s.p.allLines.slice(s.mark.p)
      .filter(l => /^(?:@\S+ )?:\S+ JOIN /.test(l) && l.toLowerCase().includes(chan)),
      "P's own socket was never told it joined that channel").toEqual([]);
    const kicked = new RegExp(`^(?:@\\S+ )?:\\S+ KICK ${reEscape(made)} ${reEscape(s.X)} `, 'i');
    expect.soft(s.d.allLines.slice(s.mark.d).filter(l => kicked.test(l)),
      'D was told the user was kicked from that channel').toHaveLength(1);
    expect.soft(shownOf(racer.allLines.slice(r.racerMark), s.X).filter(l => l.toLowerCase().includes(chan)),
      "the older channel's operator on hub2 was shown nothing of the user").toEqual([]);
  }

  /**
   * The control: the older channel lets anyone in, so P ends as a plain
   * member of it on every server and its own socket is told it joined.
   */
  async function theRiderGetsIn(r: RideScene): Promise<void> {
    const { s, made } = r;
    await bothLiveMergeIntoOne(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], made, s.X, 'member', 15_000);
    }
    expect(got, `every fork server shows ${s.X} as a plain member of the older, open channel; `
      + `the servers show: ${JSON.stringify(got)}`)
      .toEqual(everywhere('member'));
    const chan = made.toLowerCase();
    expect.soft(s.p.allLines.slice(s.mark.p)
      .some(l => /^(?:@\S+ )?:\S+ JOIN /.test(l) && l.toLowerCase().includes(chan)),
      "P's own socket was told it joined that channel").toBe(true);
  }

  it('the other side has an older keyed channel of that name that P is not in: P is in it nowhere', async () => {
    await theRiderIsKeptOut(await rideScene('ka', '+k sesame', false));
  }, 300_000);

  it('the same behind a held-back burst: P is in the keyed channel nowhere', async (ctx) => {
    if (!canDelayALink()) {
      ctx.skip();
      return;
    }
    await theRiderIsKeptOut(await rideScene('kb', '+k sesame', true));
  }, 480_000);

  it('the other side has an older invite-only channel of that name that P is not in: P is in it nowhere', async () => {
    await theRiderIsKeptOut(await rideScene('ia', '+i', false));
  }, 300_000);

  it('the same behind a held-back burst: P is in the invite-only channel nowhere', async (ctx) => {
    if (!canDelayALink()) {
      ctx.skip();
      return;
    }
    await theRiderIsKeptOut(await rideScene('ib', '+i', true));
  }, 480_000);

  it('the control: the other side has an older open channel of that name that P is not in: P is a plain member of it everywhere', async () => {
    await theRiderGetsIn(await rideScene('oa', '', false));
  }, 300_000);

  it('the control behind a held-back burst: P is a plain member of the older open channel everywhere', async (ctx) => {
    if (!canDelayALink()) {
      ctx.skip();
      return;
    }
    await theRiderGetsIn(await rideScene('ob', '', true));
  }, 480_000);

  it('the yielding side has the older keyed channel its copy is in, and P made a younger one: every server agrees P is not in it', async () => {
    // The reverse of the ride: leaf3's copy D is in the OLDER channel, keyed;
    // P made a younger, open one on its side.  P's own server kicks P as a
    // Net Rider when leaf3's older BURST reaches it, and that KICK reaches
    // leaf3, where P had taken D's seat.  leaf3 must then say nothing that
    // puts P back in on P's side alone (a device's JOIN would: it is applied
    // as P's, with no key asked).
    const s = await oneSession('kc', LEAF2, LEAF3);
    const made = uniqueChannel('kc');
    const keeper = await operOn(SERVERS.leaf3);   // makes the older channel on leaf3's side
    clients.push(keeper);
    try {
      await acrossASplit(s.ops.hub2, LEAF3.name, async () => {
        await onceSplit(s, LEAF2, LEAF3, false);
        await join(keeper, made);
        keeper.send(`MODE ${made} +k sesame`);
        await keeper.waitForParsedLine(m => m.command === 'MODE'
          && (m.params[0] ?? '').toLowerCase() === made.toLowerCase()
          && (m.params[1] ?? '') === '+k', 10_000);
        s.d.send(`JOIN ${made} sesame`);
        await s.d.waitForParsedLine(m => m.command === 'JOIN'
          && (m.params[0] ?? '').toLowerCase() === made.toLowerCase(), 10_000);
        expect(await statusIn(s.ops.leaf3, made, s.X, 'member', 10_000),
          'setup: on leaf3 D is a plain member of the older, keyed channel').toBe('member');
        await sleep(2500);   // a channel's timestamp is in whole seconds
        await join(s.p, made);
        expect(await statusIn(s.ops.leaf2, made, s.X, '@', 10_000),
          'setup: on leaf2 P is the operator of the younger channel it made').toBe('@');
        s.mark.p = s.p.allLines.length;
        s.mark.d = s.d.allLines.length;
      });
    } finally {
      await assertBedLinks();
    }

    await bothLiveMergeIntoOne(s);

    const got: Record<string, string> = {};
    for (const name of Object.keys(FORK_SERVERS)) {
      got[name] = await statusIn(s.ops[name], made, s.X, 'absent', 15_000);
    }
    expect(new Set(Object.values(got)).size,
      `every fork server agrees whether ${s.X} is in the older, keyed channel; the servers show: ${JSON.stringify(got)}`)
      .toBe(1);
    expect.soft(got, 'P was kicked as a Net Rider by its own server: in it nowhere').toEqual(everywhere('absent'));
  }, 300_000);
});
