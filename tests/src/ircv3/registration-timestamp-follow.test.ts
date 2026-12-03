/**
 * A registered channel keeps one timestamp: X3 never takes a NEWER one for
 * it, and follows an OLDER one from every line (registration-timestamp
 * design, rules 3, 6, 7 and 8; X3 Task 3).
 *
 * Every channel line a server relays carries the timestamp that server
 * holds.  X3 used to take a server MODE's timestamp in either direction,
 * ignore a user MODE's, and ignore the timestamp of a JOIN or CREATE for a
 * channel it knows -- so its copy of a registered channel could hold a
 * timestamp the network did not, and every MODE it then sent was stamped
 * with it.  An ircd bounces a MODE stamped newer than its own: ChanServ's
 * op, its voices, its marker never arrived.  Now, for a registered channel:
 * - a MODE (from a server or a user), a CREATE, a JOIN or a BURST with an
 *   OLDER timestamp is followed (the registration's saved timestamp too),
 *   and ChanServ is opped again if the line left it without ops;
 * - a NEWER timestamp is ignored, except a JOIN that is the first member of
 *   a channel X3 holds empty (a revived kept channel, ruling 2): X3 takes
 *   it and its marker carries it -- no re-date.  A CREATE that is the first
 *   member of a channel X3 holds empty (a channel made anew) keeps the
 *   registration's timestamp: X3's marker re-dates it.
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the hub.
 * X3's lines are read from the stock server's parse log (x3Wire).  The fake
 * leaf (`fuzz.fractalrealities.net`) links to the hub and stages the
 * lines with a forged timestamp.  The registrant is the services admin
 * (IRC oper, GOD ON).  Every channel registered here is unsuspended and
 * unregistered again, every fake leaf squit, every client closed, GOD turned
 * off again; no KILL.  Nothing here restarts X3 or splits the leaf.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import {
  RawSocketClient, X3Client, SECONDARY_SERVER, OPSERV_NICK, uniqueId, uniqueNick,
} from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { SLOT, connectClient, ownNick, parsedServerLines } from '../helpers/s2s-wire.js';
import { x3SavedChannelTs } from '../helpers/bed-control.js';
import {
  adminClient, hubClient, registerChannel, unregisterChannel, channelTs, nickPrefix,
  x3Cmd, x3ServerNumeric, x3Wire, type Cleanup,
} from '../helpers/registered-channel.js';

const CAPS = ['batch'];
const X3 = 'X3';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

let X3NUM = '';
beforeAll(async () => {
  X3NUM = await x3ServerNumeric();
}, 60_000);

type Who = { c: RawSocketClient; nick: string };
type Admin = { c: X3Client; nick: string };

/** A moment just before now, for the parse logs. */
const since = (): string => new Date(Date.now() - 1000).toISOString();

async function join(w: Who, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
}

async function part(w: Who, chan: string): Promise<void> {
  const from = w.c.allLines.length;
  const tok = `pt${uniqueId()}`;
  w.c.send(`PART ${chan}`);
  w.c.send(`PING :${tok}`);
  await w.c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  const lines = w.c.allLines.slice(from);
  expect(lines.some((l) => new RegExp(` PART :?${escRe(chan)}( |$)`, 'i').test(l)),
    `PART ${chan}: ${lines.join(' | ')}`).toBe(true);
}

/** A plain client on `server` (the leaf or the stock server). */
async function clientOn(server: typeof SECONDARY_SERVER, prefix: string): Promise<Who> {
  const c = await connectClient(server, prefix, []);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  return { c, nick: ownNick(c) };
}

/** A fake leaf with one user on it; squit again by the case's cleanup. */
async function fakeWithUser(opts: { holdBurst?: boolean } = {}): Promise<{ fake: FakeServer; num: string; nick: string }> {
  const fake = await linkFakeServer(opts);
  cleanup.push(() => fake.squit());
  const u = fake.introduceUser(uniqueNick('rff').slice(0, 15));
  if (!opts.holdBurst) await fake.roundTrip();
  return { fake, num: u.numeric, nick: u.nick };
}

/** The registration's cleanup: unsuspended (if it was suspended) and
 * unregistered, in every outcome. */
function dropRegistration(A: Admin, chan: string, state: { suspended: boolean }): void {
  cleanup.push(async () => {
    if (state.suspended) await x3Cmd(A.c, `CUNSUSPEND ${chan}`);
    await unregisterChannel(A.c, chan);
  });
}

async function suspend(A: Admin, chan: string, state: { suspended: boolean }): Promise<void> {
  const ans = await x3Cmd(A.c, `CSUSPEND ${chan} 1h registration-timestamp-follow`);
  expect(ans.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
  state.suspended = true;
}

async function unsuspend(A: Admin, chan: string, state: { suspended: boolean }): Promise<void> {
  const ans = await x3Cmd(A.c, `CUNSUSPEND ${chan}`);
  expect(ans.join(' | '), 'CUNSUSPEND').toMatch(/restored/i);
  state.suspended = false;
}

/** The mode string `MODE <chan>` answers `c` with (the 324), or null. */
async function modesOf(c: RawSocketClient, chan: string): Promise<string | null> {
  const from = c.allLines.length;
  const tok = `md${uniqueId()}`;
  c.send(`MODE ${chan}`);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  for (const l of c.allLines.slice(from)) {
    const m = l.match(new RegExp(` 324 \\S+ ${escRe(chan)} :?(\\S+)`, 'i'));
    if (m) return m[1];
  }
  return null;
}

/** Whether `c` sees, after line `from`, a MODE on `chan` matching `modes`
 * within `ms`. */
async function seesMode(c: RawSocketClient, from: number, chan: string, modes: RegExp, ms: number): Promise<boolean> {
  const re = new RegExp(` MODE ${escRe(chan)} :?(\\S+.*)$`, 'i');
  const deadline = Date.now() + ms;
  for (;;) {
    for (const l of c.allLines.slice(from)) {
      const m = l.match(re);
      if (m && modes.test(m[1])) return true;
    }
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
}

/** The channel timestamp a P10 line carries: a MODE's trailing number, a
 * JOIN's, CREATE's or BURST's third word; null for any other line. */
function stampOf(line: string): number | null {
  const w = line.replace(/^@\S+ /, '').trim().split(' ');
  if (w[1] === 'M' || w[1] === 'OM') {
    const last = w[w.length - 1];
    return w.length > 4 && /^\d+$/.test(last) ? Number(last) : null;
  }
  if (w[1] === 'J' || w[1] === 'C' || w[1] === 'B') return /^\d+$/.test(w[3] ?? '') ? Number(w[3]) : null;
  return null;
}

/** X3's channel lines for `chan` since `from` (the stock server's parse
 * log: its MODEs, JOINs, CREATEs, PARTs ... whose target is `chan`; not its
 * reports to the debug channel or its notices that name it), and the
 * timestamps the stamped ones carry, in order. */
async function x3Lines(chan: string, from: string): Promise<{ lines: string[]; stamps: number[] }> {
  await sleep(1500);   // the parse log lags the wire a little
  const lines = x3Wire(X3NUM, chan, from)
    .filter((l) => (l.trim().split(' ')[2] ?? '').toLowerCase() === chan.toLowerCase());
  const stamps = lines.map(stampOf).filter((s): s is number => s !== null);
  return { lines, stamps };
}

/** The distinct timestamps in `stamps` (what every stamped line carried). */
const distinct = (stamps: number[]): number[] => [...new Set(stamps)];

/** Whether X3's line is a MODE (from its server or a bot) of `chan` whose
 * mode string is `modes`. */
const isMode = (line: string, chan: string, modes: string): boolean =>
  new RegExp(`^\\S+ M ${escRe(chan)} ${escRe(modes)} \\d+$`, 'i').test(line);

/** The `+o`s, `+v`s and `-R`s in X3's MODE lines. */
const hasModeChar = (lines: string[], chan: string, dirChar: string): boolean =>
  lines.some((l) => {
    const m = l.match(new RegExp(`^\\S+ M ${escRe(chan)} (\\S+)`, 'i'));
    if (!m) return false;
    let dir = '+';
    for (const ch of m[1]) {
      if (ch === '+' || ch === '-') dir = ch;
      else if (`${dir}${ch}` === dirChar) return true;
    }
    return false;
  });

/** A registered channel `chan` the admin A created and is in; its timestamp. */
async function registered(prefix: string): Promise<{ A: Admin; chan: string; t: number; state: { suspended: boolean } }> {
  const chan = `#${prefix}-${uniqueId()}`;
  const A = await adminClient(cleanup, CAPS);
  const state = { suspended: false };
  dropRegistration(A, chan, state);   // tolerates "not registered"
  await join(A, chan);
  await registerChannel(A, chan);
  const t = await channelTs(A.c, chan);
  expect(t, `precondition: the hub knows ${chan}`).not.toBeNull();
  return { A, chan, t: t!, state };
}

describe('a registered channel never takes a newer timestamp, and follows an older one from every line', () => {
  it('unsuspend after users re-created the suspended channel: ChanServ is opped', async () => {
    const { A, chan, t: t1, state } = await registered('rtf');
    await suspend(A, chan, state);
    await sleep(500);
    await part(A, chan);
    await sleep(1000);
    expect(await channelTs(A.c, chan), `precondition: ${chan} is gone (403)`).toBeNull();
    await sleep(3000);

    // U re-creates the channel (T2): X3's marker answers it.
    const at = since();
    const U = await hubClient(cleanup, 'rfu', CAPS);
    await join(U, chan);
    await sleep(2500);
    const create = parsedServerLines('nefarious-upstream', at)
      .map((l) => l.match(new RegExp(`^\\S+ C ${escRe(chan)} (\\d+)`, 'i')))
      .find((m) => m);
    expect(create, `precondition: the hub's CREATE of ${chan} reached the stock server`).toBeTruthy();
    const t2 = Number(create![1]);
    expect(t2, 'precondition: re-created later').toBeGreaterThan(t1);
    const atJoin = await x3Lines(chan, at);

    // Watchers: a member on the leaf (X3 is +i: NAMES shows it to members
    // only), a client on the stock server.
    const L = await clientOn(SECONDARY_SERVER, 'rfl');
    await join(L, chan);
    const S = await clientOn(SLOT, 'rfs');

    const atUns = since();
    await unsuspend(A, chan, state);
    await sleep(3000);
    const later = await x3Lines(chan, atUns);

    const got = {
      firstAtJoin: atJoin.lines[0]?.replace(/^\S+ /, '') ?? null,
      laterStamps: distinct(later.stamps),
      laterHasJoin: later.lines.some((l) => new RegExp(`^\\S+ J ${escRe(chan)} \\d+$`, 'i').test(l)),
      laterHasOp: hasModeChar(later.lines, chan, '+o'),
      x3Hub: await nickPrefix(U.c, chan, X3),
      x3Leaf: await nickPrefix(L.c, chan, X3),
      uHub: await nickPrefix(U.c, chan, U.nick),
      tsHub: await channelTs(U.c, chan),
      tsLeaf: await channelTs(L.c, chan),
      tsStock: await channelTs(S.c, chan),
    };
    expect(got, `got=${JSON.stringify(got)}; T1=${t1} T2=${t2}; X3 at U's join: ${atJoin.lines.join(' | ')}; X3 after unsuspend: ${later.lines.join(' | ')}`)
      .toEqual({
        firstAtJoin: `M ${chan} +R ${t1}`,
        laterStamps: [t1],
        laterHasJoin: true,
        laterHasOp: true,
        x3Hub: '@',
        x3Leaf: '@',
        uHub: '@',
        tsHub: t1,
        tsLeaf: t1,
        tsStock: t1,
      });
  }, 180_000);

  it('a CREATE with an older timestamp re-dates a registered channel: X3 follows', async () => {
    const { A, chan, t } = await registered('rtf');
    const M = await hubClient(cleanup, 'rfm', CAPS);
    await join(M, chan);
    const { fake, num } = await fakeWithUser();
    fake.send(`${num} C ${chan} ${t - 50}`);
    await fake.roundTrip();
    await sleep(1500);
    expect(await channelTs(A.c, chan), 'precondition: the network took the older timestamp').toBe(t - 50);

    const at = since();
    const from = M.c.allLines.length;
    await x3Cmd(A.c, `VOICE ${chan} ${M.nick}`);
    const voiced = await seesMode(M.c, from, chan, /\+v/, 5000);
    const x3 = await x3Lines(chan, at);
    const got = {
      voiced,
      prefix: await nickPrefix(A.c, chan, M.nick),
      stamps: distinct(x3.stamps),
      x3SentV: hasModeChar(x3.lines, chan, '+v'),
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; X3: ${x3.lines.join(' | ')}`).toEqual({
      voiced: true, prefix: '+', stamps: [t - 50], x3SentV: true, saved: t - 50,
    });
  }, 300_000);

  it('a JOIN with an older timestamp wipes a registered channel: X3 follows and puts +R and its op back', async () => {
    const { A, chan, t } = await registered('rtf');
    const S = await clientOn(SLOT, 'rfs');
    const { fake, num } = await fakeWithUser();
    const at = since();
    fake.send(`${num} J ${chan} ${t - 50}`);
    await fake.roundTrip();
    await sleep(3000);
    const x3 = await x3Lines(chan, at);
    const modes = await modesOf(A.c, chan);
    const got = {
      r: (modes ?? '').includes('R'),
      x3Hub: await nickPrefix(A.c, chan, X3),
      tsHub: await channelTs(A.c, chan),
      tsStock: await channelTs(S.c, chan),
      stamps: distinct(x3.stamps),
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; modes ${modes}; X3: ${x3.lines.join(' | ')}`).toEqual({
      r: true, x3Hub: '@', tsHub: t - 50, tsStock: t - 50, stamps: [t - 50], saved: t - 50,
    });
  }, 300_000);

  it('after a JOIN with an older timestamp wiped a registered channel, UP gives a user with access their op back', async () => {
    const { A, chan, t } = await registered('rtf');
    const tag = uniqueId();
    const ban = `*!*@rtf-${tag}.example`;
    const topic = `rtf topic ${tag}`;
    // A (the owner, opped) sets a topic and a ban: the ircd's JOIN wipe keeps both.
    A.c.send(`TOPIC ${chan} :${topic}`);
    A.c.send(`MODE ${chan} +b ${ban}`);
    expect(await seesMode(A.c, 0, chan, new RegExp(escRe(`+b ${ban}`)), 5000), 'precondition: the ban is set').toBe(true);
    await sleep(1000);
    const { fake, num } = await fakeWithUser();
    fake.send(`${num} J ${chan} ${t - 50}`);
    await fake.roundTrip();
    await sleep(3000);
    const aWiped = await nickPrefix(A.c, chan, A.nick);
    const info = (await x3Cmd(A.c, `CHANINFO ${chan}`, OPSERV_NICK)).join('\n');
    const up = (await x3Cmd(A.c, `UP ${chan}`)).join(' | ');
    await sleep(1500);
    const got = {
      aWiped,
      x3KeepsBan: info.includes(ban),
      x3KeepsTopic: info.includes(topic),
      up: /already opped/i.test(up) ? up : 'not refused',
      aAfterUp: await nickPrefix(A.c, chan, A.nick),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; X3's CHANINFO: ${info}`).toEqual({
      aWiped: '', x3KeepsBan: true, x3KeepsTopic: true, up: 'not refused', aAfterUp: '@',
    });
  }, 120_000);

  it('a server MODE with an older timestamp: X3 follows', async () => {
    const { A, chan, t } = await registered('rtf');
    const M = await hubClient(cleanup, 'rfm', CAPS);
    await join(M, chan);
    const fake = await linkFakeServer({});
    cleanup.push(() => fake.squit());
    fake.send(`${fake.numeric} M ${chan} +m ${t - 50}`);
    await fake.roundTrip();
    await sleep(1500);
    expect(await channelTs(A.c, chan), 'precondition: the network took the older timestamp').toBe(t - 50);

    const at = since();
    const from = M.c.allLines.length;
    await x3Cmd(A.c, `VOICE ${chan} ${M.nick}`);
    const voiced = await seesMode(M.c, from, chan, /\+v/, 5000);
    const x3 = await x3Lines(chan, at);
    const got = {
      voiced,
      prefix: await nickPrefix(A.c, chan, M.nick),
      stamps: distinct(x3.stamps),
      x3SentV: hasModeChar(x3.lines, chan, '+v'),
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; X3: ${x3.lines.join(' | ')}`).toEqual({
      voiced: true, prefix: '+', stamps: [t - 50], x3SentV: true, saved: t - 50,
    });
  }, 300_000);

  it('a channel registered under a timestamp X3 held too new ends marked, with ChanServ opped', async () => {
    const chan = `#rtf-${uniqueId()}`;
    const A = await adminClient(cleanup, CAPS);
    dropRegistration(A, chan, { suspended: false });
    await join(A, chan);
    const t = await channelTs(A.c, chan);
    expect(t, `precondition: the hub knows ${chan}`).not.toBeNull();
    const { fake, num } = await fakeWithUser();
    fake.send(`${num} C ${chan} ${t! - 50}`);
    await fake.roundTrip();
    await sleep(1500);
    expect(await channelTs(A.c, chan), 'precondition: the network took the older timestamp').toBe(t! - 50);
    // The channel lacks +n, which the registration's mode lock (+nt) holds.
    const mFrom = A.c.allLines.length;
    A.c.send(`MODE ${chan} -n`);
    expect(await seesMode(A.c, mFrom, chan, /^-n/, 5000), 'precondition: -n').toBe(true);

    // X3's copy of the unregistered channel still holds T: its REGISTER
    // lines (the lock, ChanServ's op, the marker) are stamped T, and the
    // stock server bounces them.
    const at = since();
    const from = A.c.allLines.length;
    const ans = await x3Cmd(A.c, `REGISTER ${chan}`);
    expect(A.c.allLines.slice(from).some((l) => new RegExp(`(^|\\s):${X3}!\\S+ JOIN :?${escRe(chan)}`, 'i').test(l)),
      `REGISTER: X3 joined ${chan}: ${ans.join(' | ')}`).toBe(true);
    await sleep(3000);
    const x3 = await x3Lines(chan, at);
    const modes = await modesOf(A.c, chan);
    const got = {
      r: (modes ?? '').includes('R'),
      lockN: (modes ?? '').includes('n'),
      x3Hub: await nickPrefix(A.c, chan, X3),
      lastStamp: x3.stamps[x3.stamps.length - 1] ?? null,
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; modes ${modes}; X3: ${x3.lines.join(' | ')}`).toEqual({
      r: true, lockN: true, x3Hub: '@', lastStamp: t! - 50, saved: t! - 50,
    });
  }, 300_000);

  it('an older channel of the same name wins a netjoin: X3 follows it and keeps +R and its op', async () => {
    const { A, chan, t } = await registered('rtf');
    const S = await clientOn(SLOT, 'rfs');
    const { fake, num } = await fakeWithUser({ holdBurst: true });
    const at = since();
    fake.send(`${fake.numeric} B ${chan} ${t - 100} +tn ${num}:o`);
    fake.finish();
    await fake.roundTrip();
    await sleep(3000);
    const x3 = await x3Lines(chan, at);
    const modes = await modesOf(A.c, chan);
    const got = {
      r: (modes ?? '').includes('R'),
      x3Hub: await nickPrefix(A.c, chan, X3),
      tsHub: await channelTs(A.c, chan),
      tsStock: await channelTs(S.c, chan),
      stamps: distinct(x3.stamps),
      minusR: hasModeChar(x3.lines, chan, '-R'),
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; modes ${modes}; X3: ${x3.lines.join(' | ')}`).toEqual({
      r: true, x3Hub: '@', tsHub: t - 100, tsStock: t - 100, stamps: [t - 100], minusR: false, saved: t - 100,
    });
  }, 300_000);

  it('a JOIN with a newer timestamp is the first member of a registered channel X3 holds empty: no re-date, X3 takes that timestamp', async () => {
    const { A, chan, t: s, state } = await registered('rtf');
    await suspend(A, chan, state);
    await sleep(500);
    await part(A, chan);
    await sleep(1000);
    expect(await channelTs(A.c, chan), `precondition: ${chan} is gone (403)`).toBeNull();
    const S = await clientOn(SLOT, 'rfs');

    // A revived kept channel: its first member arrives by a JOIN, younger.
    const { fake, num } = await fakeWithUser();
    const at = since();
    fake.send(`${num} J ${chan} ${s + 1}`);
    await fake.roundTrip();
    await sleep(3000);
    const x3 = await x3Lines(chan, at);
    const modes = await modesOf(A.c, chan);
    const got = {
      stampedS: x3.stamps.includes(s),
      marker: x3.lines.find((l) => isMode(l, chan, '+R'))?.replace(/^\S+ /, '') ?? null,
      r: (modes ?? '').includes('R'),
      tsHub: await channelTs(A.c, chan),
      tsStock: await channelTs(S.c, chan),
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s}; modes ${modes}; X3: ${x3.lines.join(' | ')}`).toEqual({
      stampedS: false,
      marker: `M ${chan} +R ${s + 1}`,
      r: true,
      tsHub: s + 1,
      tsStock: s + 1,
      saved: s + 1,
    });

    // Unsuspended: ChanServ joins at that timestamp and is opped.  A joins
    // first to see it (X3 is +i: NAMES shows it to members only).
    await join(A, chan);
    const atUns = since();
    await unsuspend(A, chan, state);
    await sleep(3000);
    const later = await x3Lines(chan, atUns);
    const got2 = {
      join: later.lines.find((l) => new RegExp(`^\\S+ J ${escRe(chan)} \\d+$`, 'i').test(l)) ?? null,
      x3Hub: await nickPrefix(A.c, chan, X3),
    };
    expect(got2.join?.replace(/^\S+ /, '') ?? null, `X3 after unsuspend: ${later.lines.join(' | ')}`)
      .toBe(`J ${chan} ${s + 1}`);
    expect(got2.x3Hub, 'ChanServ after unsuspend').toBe('@');
  }, 300_000);
});
