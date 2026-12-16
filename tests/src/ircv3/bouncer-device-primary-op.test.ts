/**
 * A bouncer device acts in a channel by its primary's op status.
 *
 * Others see only a session's primary: ops are given to and taken from the
 * primary, and a device's own membership merely mirrors that.  The channel
 * commands that need op used to read the device's own mirrored membership;
 * they now read the primary's (nefarious2 draft 322; channel.c
 * find_acting_member(), used by MODE, KICK, TOPIC under +t, INVITE, their
 * server-side checks, and send.c member_status_skipped() for lines that go
 * to ops only: WALLCHOPS, a PRIVMSG to "@#chan", the invite announce).
 *
 * What these cases are, and are not.  They drive the rule end to end
 * with a primary on the hub and its device on the leaf: with the primary
 * deopped, the device's MODE, KICK, TOPIC and INVITE are refused (482) by
 * the device's own server and change nothing anywhere; with the primary
 * opped they are accepted and both servers show them; a WALLCHOPS reaches
 * the device of an opped primary and not the device of an unopped one.
 * An ordinary MODE +o/-o on the primary also brings the device's mirrored
 * membership into step on every server (it did before the change too), so
 * the build before the change gives the same results here: these cases
 * guard the behaviour, they do not go red on the old build.  The two builds
 * only differ while the mirror is out of step with the primary (a split, a
 * swap of primary and device, a refused demote), which nothing on the bed
 * produces on demand; see the note at the end of this file.
 *
 * How "nothing took effect" is shown: never by waiting.  The device's four
 * lines are answered before its PING comes back; a watcher on the device's
 * server then sends a marker to each watcher on the primary's server, which
 * travels the same link the device's lines would have, so whatever a watcher
 * holds before the marker is all there is.
 *
 * Needs the linked bed (hub + leaf); no server setting is changed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createClientOnServer,
  isSecondaryServerAvailable,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  uniqueChannel,
  uniqueNick,
  uniqueId,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  createBouncerClient,
  bouncerDisableHold,
  bouncerInfo,
  ownNick,
  type ServerConfig,
  type IRCMessage,
} from '../helpers/index.js';

const HUB = PRIMARY_SERVER;
const LEAF = SECONDARY_SERVER;

/**
 * The device labels its lines so each answer can be told apart; that needs
 * labeled-response (and batch, which it depends on).  Without a tag
 * capability the server drops a line that starts with `@` whole.
 */
const DEVICE_CAPS = ['batch', 'labeled-response'];

/** A connection and the nick the server knows it by. */
interface Peer { c: RawSocketClient; nick: string }

/** A session's primary (on the hub) and what a device needs to join it. */
interface Primary extends Peer { account: string; password: string }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const same = (a: string | undefined, b: string): boolean => (a ?? '').toLowerCase() === b.toLowerCase();
const last = (m: IRCMessage): string => m.params[m.params.length - 1] ?? '';
const raws = (ms: IRCMessage[]): string[] => ms.map((m) => m.raw);
const show = (ms: IRCMessage[]): string => JSON.stringify(raws(ms));

/**
 * The first of `c`'s lines from index `from` on that `pred` accepts, waiting
 * up to `ms` for it.  Returns undefined on a timeout: the caller asserts.
 * Reads the full log, so a line another wait already matched still counts.
 */
async function seen(c: RawSocketClient, from: number, pred: (m: IRCMessage) => boolean,
  ms = 20_000): Promise<IRCMessage | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const hit = c.allParsedLines.slice(from).find(pred);
    if (hit || Date.now() >= end) return hit;
    await sleep(50);
  }
}

/**
 * Send `lines` and a PING on `c`; return what `c` received before the PONG.
 * The server reads one connection's lines in order, so everything it
 * answered to `lines` on its own is in the result.
 */
async function answer(c: RawSocketClient, lines: string[], ms = 20_000): Promise<IRCMessage[]> {
  const from = c.allParsedLines.length;
  const token = `end${uniqueId()}`;
  for (const l of lines) c.send(l);
  c.send(`PING :${token}`);
  const end = Date.now() + ms;
  for (;;) {
    const got = c.allParsedLines.slice(from);
    const i = got.findIndex((m) => m.command === 'PONG' && m.raw.includes(token));
    if (i >= 0) return got.slice(0, i).filter((m) => m.command !== 'PING');
    if (Date.now() >= end)
      throw new Error(`no PONG within ${ms} ms after ${JSON.stringify(lines)}; received ${show(got)}`);
    await sleep(50);
  }
}

/** What `c` received from index `from` up to the PRIVMSG whose text is `token` (to a nick or a channel). */
async function upToMarker(c: RawSocketClient, from: number, token: string, ms = 20_000): Promise<IRCMessage[]> {
  const end = Date.now() + ms;
  for (;;) {
    const got = c.allParsedLines.slice(from);
    const i = got.findIndex((m) => m.command === 'PRIVMSG' && last(m) === token);
    if (i >= 0) return got.slice(0, i);
    if (Date.now() >= end)
      throw new Error(`the marker ${token} did not arrive within ${ms} ms; received ${show(got)}`);
    await sleep(50);
  }
}

/** `by` sends `to` a marker; return what `to` received from index `from` up to it. */
async function upTo(by: RawSocketClient, to: Peer, from: number, ms = 20_000): Promise<IRCMessage[]> {
  const token = `mark${uniqueId()}`;
  by.send(`PRIVMSG ${to.nick} :${token}`);
  return upToMarker(to.c, from, token, ms);
}

/**
 * The lines among `got` that answer the line labeled `label`: the one line
 * that carries the label, or the lines inside the labeled-response batch
 * opened with it.
 */
function answerTo(got: IRCMessage[], label: string): IRCMessage[] {
  const refs = got
    .filter((m) => m.command === 'BATCH' && m.tags.label === label && (m.params[0] ?? '').startsWith('+'))
    .map((m) => (m.params[0] ?? '').slice(1));
  return got.filter((m) => (m.command !== 'BATCH' && m.tags.label === label)
    || (m.command !== 'BATCH' && m.tags.batch !== undefined && refs.includes(m.tags.batch)));
}

/** The nicks, with their status prefix, of the 353 lines for `chan` among `ms`. */
function namesIn(ms: IRCMessage[], chan: string): string[] {
  return ms.filter((m) => m.command === '353' && same(m.params[2], chan))
    .flatMap((m) => last(m).split(' ').filter((n) => n !== ''));
}

/** The MODE, KICK and TOPIC lines for `chan` among `ms`. */
function changesIn(ms: IRCMessage[], chan: string): string[] {
  return raws(ms.filter((m) => ['MODE', 'KICK', 'TOPIC'].includes(m.command) && same(m.params[0], chan)));
}

/** Fail the case, loudly, on a bed without the second server. */
async function needLeaf(): Promise<void> {
  if (!(await isSecondaryServerAvailable()))
    throw new Error(`no second server at ${LEAF.host}:${LEAF.port}: this file needs the linked bed (scripts/dc.sh -l up -d)`);
}

describe("bouncer: a device acts in a channel by its primary's op status", () => {
  const clients: RawSocketClient[] = [];
  const sessions: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const s of sessions) {
      try { await bouncerDisableHold(s); } catch { /* gone */ }
    }
    for (const c of [...sessions, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    sessions.length = 0;
    clients.length = 0;
    // A session ends before its account goes back to the pool (as the neighbouring bouncer tests do).
    await sleep(1000);
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 60_000);

  /** A registered client without capabilities on `server`. */
  async function connect(server: ServerConfig, prefix: string): Promise<Peer> {
    const c = await createClientOnServer(server);
    clients.push(c);
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 15_000);
    await sleep(300); // the welcome burst keeps coming after 001
    return { c, nick: ownNick(c) };
  }

  /** `who` joins `chan`; returns the nicks its NAMES reply listed. */
  async function join(who: Peer, chan: string): Promise<string[]> {
    const from = who.c.allParsedLines.length;
    who.c.send(`JOIN ${chan}`);
    const end = await seen(who.c, from, (m) => m.command === '366' && same(m.params[1], chan));
    expect(end, `setup: ${who.nick} joined ${chan} (received ${show(who.c.allParsedLines.slice(from))})`).toBeDefined();
    return namesIn(who.c.allParsedLines.slice(from), chan);
  }

  /** `who` asks for `chan`'s NAMES. */
  async function names(who: Peer, chan: string): Promise<string[]> {
    const from = who.c.allParsedLines.length;
    who.c.send(`NAMES ${chan}`);
    const end = await seen(who.c, from, (m) => m.command === '366' && same(m.params[1], chan));
    expect(end, `${who.nick} is answered NAMES ${chan}`).toBeDefined();
    return namesIn(who.c.allParsedLines.slice(from), chan);
  }

  /** `who` asks for `chan`'s modes (324): the mode letters. */
  async function chanModes(who: Peer, chan: string): Promise<string> {
    const from = who.c.allParsedLines.length;
    who.c.send(`MODE ${chan}`);
    const told = await seen(who.c, from, (m) => m.command === '324' && same(m.params[1], chan));
    expect(told, `${who.nick} is told ${chan}'s modes`).toBeDefined();
    return told?.params[2] ?? '';
  }

  /** `by` sets `change` on `chan`; every one of `seenBy` must see that MODE line. */
  async function mode(by: Peer, chan: string, change: string, seenBy: Peer[]): Promise<void> {
    const marks = seenBy.map((w) => w.c.allParsedLines.length);
    by.c.send(`MODE ${chan} ${change}`);
    for (let i = 0; i < seenBy.length; i++) {
      const w = seenBy[i];
      const hit = await seen(w.c, marks[i], (m) => m.command === 'MODE' && same(m.params[0], chan)
        && same(m.params.slice(1).join(' '), change));
      expect(hit, `setup: ${w.nick} sees MODE ${chan} ${change} (received ${show(w.c.allParsedLines.slice(marks[i]))})`)
        .toBeDefined();
    }
  }

  /** Wait until `who`'s BOUNCER INFO counts `live` connections of its session. */
  async function waitLive(who: RawSocketClient, live: number): Promise<void> {
    let n = 0;
    for (let i = 0; i < 20 && n !== live; i++) {
      n = (await bouncerInfo(who))?.live ?? 0;
      if (n !== live) await sleep(500);
    }
    expect(n, `setup: the session counts ${live} live connections`).toBe(live);
  }

  /** A session's primary on the hub (hold on), joined to `chan`. */
  async function primaryIn(chan: string, prefix: string): Promise<Primary> {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const p = await createBouncerClient(acc.account, acc.password, { nick: uniqueNick(prefix) });
    sessions.push(p.client);
    const me: Primary = { c: p.client, nick: p.nick, account: acc.account, password: acc.password };
    await join(me, chan);
    return me;
  }

  /** A device of `of`'s session on the leaf; it is filed in the channels its primary is in. */
  async function leafDevice(of: Primary, chan: string, prefix: string): Promise<RawSocketClient> {
    const d = await createSaslBouncerClient(of.account, of.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick(prefix), extraCaps: DEVICE_CAPS });
    sessions.push(d.client);
    expect(d.nick, "setup: the leaf connection joined the session (it carries the session's nick)").toBe(of.nick);
    await waitLive(of.c, 2);
    const joined = await seen(d.client, 0, (m) => m.command === 'JOIN' && same(m.params[0], chan), 10_000);
    expect.soft(joined, `setup: the device was sent ${chan}'s JOIN when it attached (it is in the channel)`).toBeDefined();
    return d.client;
  }

  /*
   * The build before the change: the same results (see the file header) --
   * the deop and the op reach the device's mirrored membership too.
   */
  it("a leaf device of a hub primary: MODE, KICK, TOPIC and INVITE are refused with 482 while the primary is not op and change nothing; with the primary op they take effect on both servers", async () => {
    await needLeaf();
    const chan = uniqueChannel('dpo');

    // The third user: it makes the channel (the bed sets +nt on a new one) and is its op.
    const chanop = await connect(HUB, 'dpc');
    const leafWatch = await connect(LEAF, 'dpl');
    expect(await join(chanop, chan), 'setup: the third user made the channel and is its op').toContain(`@${chanop.nick}`);
    // The leaf must know the channel before anyone joins it there (or the
    // join would make it anew on the leaf): a marker hub -> leaf follows it.
    await upTo(chanop.c, leafWatch, leafWatch.c.allParsedLines.length);
    expect(await join(leafWatch, chan), 'setup: the leaf knew the channel and its op when the leaf watcher joined')
      .toContain(`@${chanop.nick}`);
    const hubWatch = await connect(HUB, 'dph');
    await join(hubWatch, chan);
    const victim = await connect(HUB, 'dpv');
    await join(victim, chan);
    const guest = await connect(HUB, 'dpg');
    const everyServer = [chanop, hubWatch, leafWatch];

    // The session: primary on the hub, opped; then its device on the leaf.
    const P = await primaryIn(chan, 'dpp');
    await mode(chanop, chan, `+o ${P.nick}`, everyServer);
    const D = await leafDevice(P, chan, 'dpd');
    await mode(chanop, chan, '+i', everyServer);
    // TOPIC is refused for want of op only under +t (the bed sets it on a new channel).
    const setUp = await chanModes(leafWatch, chan);
    expect(setUp.includes('t') && setUp.includes('i'), `setup: the channel is +t and +i on the leaf (it is ${setUp})`).toBe(true);

    const lines = (tag: string) => {
      const topic = `topic-${tag}-${uniqueId()}`;
      const why = `why-${tag}-${uniqueId()}`;
      const labels = { mode: `m${uniqueId()}`, topic: `t${uniqueId()}`, invite: `i${uniqueId()}`, kick: `k${uniqueId()}` };
      return {
        topic, why, labels,
        all: [
          { what: 'MODE +m', label: labels.mode, line: `@label=${labels.mode} MODE ${chan} +m` },
          { what: 'TOPIC (channel +t)', label: labels.topic, line: `@label=${labels.topic} TOPIC ${chan} :${topic}` },
          { what: 'INVITE (channel +i)', label: labels.invite, line: `@label=${labels.invite} INVITE ${guest.nick} ${chan}` },
          { what: 'KICK', label: labels.kick, line: `@label=${labels.kick} KICK ${chan} ${victim.nick} :${why}` },
        ],
      };
    };

    // ---- The primary is not op: every line is refused by the leaf. ----
    await mode(chanop, chan, `-o ${P.nick}`, everyServer);
    let marks = { hub: hubWatch.c.allParsedLines.length, leaf: leafWatch.c.allParsedLines.length, guest: guest.c.allParsedLines.length };
    const refused = lines('refused');
    const got = await answer(D, refused.all.map((l) => l.line), 40_000);
    for (const l of refused.all) {
      const a = answerTo(got, l.label);
      expect.soft(a.map((m) => m.command), `primary not op: the device's ${l.what} is answered by one 482 (the device received ${show(got)})`)
        .toEqual(['482']);
      expect.soft(same(a[0]?.params[1], chan), `primary not op: the 482 for ${l.what} names the channel`).toBe(true);
    }
    // Nothing took effect: on the leaf (its watcher's own PING comes back
    // after everything the leaf sent it), nor on the hub (a marker from the
    // leaf follows whatever the leaf relayed).
    await answer(leafWatch.c, []);
    const onLeaf = leafWatch.c.allParsedLines.slice(marks.leaf);
    const onHub = await upTo(leafWatch.c, hubWatch, marks.hub);
    const atGuest = await upTo(leafWatch.c, guest, marks.guest);
    expect.soft(changesIn(onLeaf, chan), 'primary not op: the watcher on the device\'s server sees no MODE, KICK or TOPIC').toEqual([]);
    expect.soft(changesIn(onHub, chan), 'primary not op: the watcher on the primary\'s server sees no MODE, KICK or TOPIC').toEqual([]);
    expect.soft(raws(atGuest.filter((m) => m.command === 'INVITE')), 'primary not op: nobody is invited').toEqual([]);
    expect.soft(await chanModes(leafWatch, chan), 'primary not op: the channel is not +m on the leaf').not.toContain('m');
    expect.soft(await chanModes(hubWatch, chan), 'primary not op: the channel is not +m on the hub').not.toContain('m');

    // ---- The primary is op again: the same lines take effect everywhere. ----
    await mode(chanop, chan, `+o ${P.nick}`, everyServer);
    marks = { hub: hubWatch.c.allParsedLines.length, leaf: leafWatch.c.allParsedLines.length, guest: guest.c.allParsedLines.length };
    const accepted = lines('accepted');
    const got2 = await answer(D, accepted.all.map((l) => l.line), 40_000);
    expect.soft(raws(got2.filter((m) => m.command === '482')), 'primary op: the device is refused nothing').toEqual([]);
    const inviting = answerTo(got2, accepted.labels.invite).filter((m) => m.command === '341');
    expect.soft(inviting.length, `primary op: the device's INVITE is answered 341 (the device received ${show(got2)})`).toBe(1);
    expect.soft(same(inviting[0]?.params[1], guest.nick) && same(inviting[0]?.params[2], chan),
      'primary op: the 341 names the guest and the channel').toBe(true);

    for (const [where, w, mark] of [['the hub', hubWatch, marks.hub], ['the leaf', leafWatch, marks.leaf]] as const) {
      const moded = await seen(w.c, mark, (m) => m.command === 'MODE' && same(m.params[0], chan) && m.params[1] === '+m');
      const topic = await seen(w.c, mark, (m) => m.command === 'TOPIC' && same(m.params[0], chan) && last(m) === accepted.topic);
      const kick = await seen(w.c, mark, (m) => m.command === 'KICK' && same(m.params[0], chan) && same(m.params[1], victim.nick));
      const sawThere = show(w.c.allParsedLines.slice(mark));
      expect.soft(moded, `primary op: the watcher on ${where} sees the device's MODE +m (received ${sawThere})`).toBeDefined();
      expect.soft(topic, `primary op: the watcher on ${where} sees the device's TOPIC (received ${sawThere})`).toBeDefined();
      expect.soft(kick, `primary op: the watcher on ${where} sees the device's KICK (received ${sawThere})`).toBeDefined();
      expect.soft(kick ? last(kick) : '', `primary op: the KICK on ${where} carries the device's reason`).toBe(accepted.why);
      expect.soft([moded, topic, kick].map((m) => (m ? same(m.source?.nick, P.nick) : false)),
        `primary op: on ${where} the three lines show under the session's nick`).toEqual([true, true, true]);
    }
    const invited = await seen(guest.c, marks.guest, (m) => m.command === 'INVITE' && same(last(m), chan));
    expect.soft(invited, 'primary op: the guest gets the device\'s INVITE').toBeDefined();

    // Neither server took anything back: after every line above is in, a
    // marker each way, then no MODE that removes anything, +m on both
    // servers, and the primary still op on both.
    await upTo(leafWatch.c, hubWatch, marks.hub);
    await upTo(chanop.c, leafWatch, marks.leaf);
    for (const [where, w, mark] of [['the hub', hubWatch, marks.hub], ['the leaf', leafWatch, marks.leaf]] as const) {
      const takenBack = w.c.allParsedLines.slice(mark)
        .filter((m) => m.command === 'MODE' && same(m.params[0], chan) && (m.params[1] ?? '').includes('-'));
      expect.soft(raws(takenBack), `primary op: nothing is taken back on ${where}`).toEqual([]);
      expect.soft(await chanModes(w, chan), `primary op: the channel is +m on ${where}`).toContain('m');
      expect.soft(await names(w, chan), `primary op: the primary is still op on ${where}`).toContain(`@${P.nick}`);
    }
  }, 180_000);

  /*
   * Lines for ops only.  WALLCHOPS is the command the server sends to ops
   * alone (members see it as NOTICE @<channel> :@ <text>); a channel message
   * right behind it is the marker every member gets, so "did not get it" is
   * read off the lines before the marker.
   *
   * The leaf has no other op of this channel than a device, so the hub sends
   * the WALLCHOPS toward the leaf at all only because it counts the device of
   * an opped primary as an op.
   *
   * The build before the change: the same results (see the file header).
   */
  it('a WALLCHOPS reaches the leaf device of an opped primary and not the leaf device of an unopped one', async () => {
    await needLeaf();
    const chan = uniqueChannel('dpw');
    const chanop = await connect(HUB, 'dpc');
    const leafSync = await connect(LEAF, 'dpl');
    expect(await join(chanop, chan), 'setup: the third user made the channel and is its op').toContain(`@${chanop.nick}`);

    const A = await primaryIn(chan, 'dpa');
    const B = await primaryIn(chan, 'dpb');
    await mode(chanop, chan, `+o ${A.nick}`, [chanop, A, B]);
    const devA = await leafDevice(A, chan, 'dpx');
    const devB = await leafDevice(B, chan, 'dpy');
    // Everything the leaf told the hub about the two devices is in before
    // the first WALLCHOPS: a marker leaf -> hub follows it.
    await upTo(leafSync.c, chanop, chanop.c.allParsedLines.length);

    const everyone: Array<[string, RawSocketClient]> = [
      ['device A', devA], ['device B', devB], ['primary A', A.c], ['primary B', B.c],
    ];

    /** The op sends a WALLCHOPS and a channel marker; who got the WALLCHOPS before the marker. */
    const round = async (): Promise<Record<string, number>> => {
      const tok = `ops-${uniqueId()}`;
      const marker = `mark-${uniqueId()}`;
      const marks = everyone.map(([, c]) => c.allParsedLines.length);
      chanop.c.send(`WALLCHOPS ${chan} :${tok}`);
      chanop.c.send(`PRIVMSG ${chan} :${marker}`);
      const heard: Record<string, number> = {};
      for (let i = 0; i < everyone.length; i++) {
        const [name, c] = everyone[i];
        const before = await upToMarker(c, marks[i], marker, 30_000);
        heard[name] = before.filter((m) => m.command === 'NOTICE' && same(m.params[0], `@${chan}`)
          && last(m).includes(tok) && same(m.source?.nick, chanop.nick)).length;
      }
      return heard;
    };

    expect(await round(), 'primary A op, primary B not: device A and primary A get the WALLCHOPS, device B and primary B do not')
      .toEqual({ 'device A': 1, 'device B': 0, 'primary A': 1, 'primary B': 0 });

    // Swap: the status follows the primaries, and so do their devices.
    await mode(chanop, chan, `-o ${A.nick}`, [chanop, A, B]);
    await mode(chanop, chan, `+o ${B.nick}`, [chanop, A, B]);
    expect(await round(), 'primary B op, primary A not: device B and primary B get the WALLCHOPS, device A and primary A do not')
      .toEqual({ 'device A': 0, 'device B': 1, 'primary A': 0, 'primary B': 1 });
  }, 180_000);
});

/*
 * Not covered here, and why:
 *
 *  - A device whose own mirrored membership disagrees with its primary's
 *    (the only state in which the build before the change answers
 *    differently): the mirror follows every MODE +o/-o on the primary, the
 *    primary's JOIN and the attach, on every server, so it takes a split, a
 *    swap of primary and device, or a refused demote to leave it behind --
 *    none of which the bed's helpers bring about at a chosen moment.
 *  - The bounce cases (a server that disagrees about the primary's status
 *    answering the device's MODE with a reversal; an opped primary never
 *    deopped by its own device's bounced MODE): they need two servers that
 *    disagree, or a server of an older release in the path.
 *  - A device that is not itself in the channel (442, not 482), an orphan
 *    device with no primary, and a device in a local (&) channel.
 *  - The other lines for ops only that use the same rule: PRIVMSG and NOTICE
 *    to "@#chan", and the 345 invite announce.
 */
