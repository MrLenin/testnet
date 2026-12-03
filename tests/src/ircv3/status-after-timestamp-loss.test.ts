/**
 * Status after a timestamp loss: when an OLDER channel of the same name wins
 * a netjoin (an older BURST replaces the channel), every server deops
 * everybody in it.  X3's own copy kept the other members' op/halfop/voice,
 * and nobody with access ever got a status back (ChanServ gives automodes
 * only to a join that is not part of a burst).  Now X3's copy is deopped
 * too, the members who had a status are remembered, and at the linking
 * server's end of burst ChanServ gives each of them, if still without one,
 * what a join gives them -- in one change, at most six to a MODE line,
 * stamped with the channel's current (the winning, older) timestamp.  Not
 * at equal timestamps (nothing is wiped) and not at X3's own link.
 * (registration-timestamp design, rule 9, the direction X3 can see; X3 Task 5.)
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the hub.
 * X3's lines are read from the stock server's parse log (x3Wire).  The fake
 * leaf (`fuzz.fractalrealities.net`, numeric Fz) links to the hub with its
 * burst held open and sends the channel's BURST.  The registrant A is the
 * services admin (IRC oper, GOD ON), the channel's owner.  Every channel
 * registered here is unregistered again (that drops the AUTOMODE setting
 * too), every fake leaf squit, every client closed, GOD turned off again;
 * no KILL.
 *
 * Gate: RUN_RESTART_TESTS=1 adds the case that stops and starts X3 (alone,
 * under the bed lock).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { RawSocketClient, X3Client, uniqueId, uniqueNick } from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { assertBedLinks, withX3Down } from '../helpers/bed-control.js';
import {
  adminClient, hubClient, registerChannel, unregisterChannel, channelTs, nickPrefix,
  x3Cmd, x3ServerNumeric, x3Wire, type Cleanup,
} from '../helpers/registered-channel.js';

const RESTART = process.env.RUN_RESTART_TESTS === '1';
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
afterAll(async () => { await assertBedLinks(); }, 150_000);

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

/** Poll `nick`'s prefix in `chan` (as `c` sees it) until it is `want` or
 * `ms` have passed; the last prefix seen. */
async function waitPrefix(c: RawSocketClient, chan: string, nick: string, want: string, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const p = await nickPrefix(c, chan, nick);
    if (p === want || Date.now() > deadline) return p;
    await sleep(250);
  }
}

/** Wait (<= 10 s) until the hub holds `chan` at `ts`; the last one seen. */
async function waitTs(c: RawSocketClient, chan: string, ts: number): Promise<number | null> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const seen = await channelTs(c, chan);
    if (seen === ts || Date.now() > deadline) return seen;
    await sleep(250);
  }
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

/** A fake leaf with its burst held open and one user on it; squit again by
 * the case's cleanup. */
async function heldFake(): Promise<{ fake: FakeServer; num: string; nick: string }> {
  const fake = await linkFakeServer({ holdBurst: true });
  cleanup.push(() => fake.squit());
  const u = fake.introduceUser(uniqueNick('stf').slice(0, 15));
  return { fake, num: u.numeric, nick: u.nick };
}

/** A registered channel `chan` the admin A created (its owner, opped) and is
 * in; its timestamp.  Unregistered by the case's cleanup in every outcome. */
async function registered(): Promise<{ A: Admin; chan: string; t: number }> {
  const chan = `#stl-${uniqueId()}`;
  const A = await adminClient(cleanup, CAPS);
  cleanup.push(() => unregisterChannel(A.c, chan));   // tolerates "not registered"
  await join(A, chan);
  await registerChannel(A, chan);
  const t = await channelTs(A.c, chan);
  expect(t, `precondition: the hub knows ${chan}`).not.toBeNull();
  expect(await waitPrefix(A.c, chan, A.nick, '@', 5000), 'precondition: A is opped').toBe('@');
  return { A, chan, t: t! };
}

/** A takes its own op: `MODE <chan> -o A`. */
async function deopSelf(A: Admin, chan: string): Promise<void> {
  A.c.send(`MODE ${chan} -o ${A.nick}`);
  expect(await waitPrefix(A.c, chan, A.nick, '', 5000), 'precondition: A gave up its op').toBe('');
}

/** X3's MODE lines on `chan` since `from` (the stock server's parse log),
 * each split into its mode string, its arguments and its timestamp. */
async function x3Modes(chan: string, from: string): Promise<Array<{ line: string; modes: string; args: string[]; ts: number }>> {
  await sleep(1500);   // the parse log lags the wire a little
  return x3Wire(X3NUM, chan, from)
    .map((l) => l.replace(/^@\S+ /, '').trim())
    .filter((l) => { const w = l.split(' '); return w[1] === 'M' && w[2].toLowerCase() === chan.toLowerCase(); })
    .map((l) => {
      const w = l.split(' ');
      return { line: l, modes: w[3], args: w.slice(4, -1), ts: Number(w[w.length - 1]) };
    });
}

/** The `+v` targets of the MODE lines ChanServ (nick X3) sent `c`'s
 * channel `chan` after line `from`, in order, and each line's argument
 * count. */
function x3VoicesSeen(c: RawSocketClient, chan: string, from: number): { targets: string[]; argCounts: number[] } {
  const re = new RegExp(`^:${X3}!\\S+ MODE ${escRe(chan)} :?(\\S+)(.*)$`, 'i');
  const targets: string[] = [];
  const argCounts: number[] = [];
  for (const l of c.allLines.slice(from)) {
    const m = l.replace(/^@\S+ /, '').match(re);
    if (!m) continue;
    const args = m[2].trim().split(/\s+/).filter(Boolean).map((a) => a.replace(/^:/, ''));
    argCounts.push(args.length);
    let dir = '+';
    let i = 0;
    for (const ch of m[1]) {
      if (ch === '+' || ch === '-') { dir = ch; continue; }
      const arg = 'ovhbkleIL'.includes(ch) ? args[i++] : undefined;
      if (dir === '+' && ch === 'v' && arg) targets.push(arg);
    }
  }
  return { targets, argCounts };
}

describe('status after a timestamp loss', () => {
  it('an older channel of the same name wins a netjoin: users with access get their status back, others do not', async () => {
    const { A, chan, t } = await registered();
    const B = await hubClient(cleanup, 'stlb', CAPS);
    await join(B, chan);
    A.c.send(`MODE ${chan} +v ${B.nick}`);
    expect(await waitPrefix(A.c, chan, B.nick, '+', 5000), 'precondition: B is voiced').toBe('+');

    const { fake, num, nick: F } = await heldFake();
    fake.send(`${fake.numeric} B ${chan} ${t - 100} +tn ${num}:o`);
    await fake.roundTrip();
    expect(await waitTs(A.c, chan, t - 100), 'precondition: the older channel won').toBe(t - 100);
    await sleep(3000);
    const held = { a: await nickPrefix(A.c, chan, A.nick), b: await nickPrefix(B.c, chan, B.nick) };
    expect(held, 'while the burst is held: A and B have lost their status, and A is not re-opped').toEqual({ a: '', b: '' });

    const at = since();
    const from = A.c.allLines.length;
    fake.finish();
    await fake.roundTrip();
    await waitPrefix(A.c, chan, A.nick, '@', 10000);
    await sleep(2000);
    const x3 = await x3Modes(chan, at);
    const modes = await modesOf(A.c, chan);
    const got = {
      a: await nickPrefix(A.c, chan, A.nick),
      aOppedByX3: A.c.allLines.slice(from).some((l) =>
        new RegExp(`^:${X3}!\\S+ MODE ${escRe(chan)} :?\\+\\S*o\\S* .*\\b${escRe(A.nick)}\\b`, 'i').test(l.replace(/^@\S+ /, ''))),
      b: await nickPrefix(B.c, chan, B.nick),
      fake: await nickPrefix(A.c, chan, F),
      x3: await nickPrefix(A.c, chan, X3),
      r: (modes ?? '').includes('R'),
      stamps: [...new Set(x3.map((m) => m.ts))],
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}; modes ${modes}; X3: ${x3.map((m) => m.line).join(' | ')}`).toEqual({
      a: '@', aOppedByX3: true, b: '', fake: '@', x3: '@', r: true, stamps: [t - 100],
    });
  }, 180_000);

  it('a user deliberately deopped is not re-opped by a netjoin at equal timestamps', async () => {
    const { A, chan, t } = await registered();
    await deopSelf(A, chan);

    const { fake, num, nick: F } = await heldFake();
    fake.send(`${fake.numeric} B ${chan} ${t} ${num}`);
    await fake.roundTrip();
    fake.finish();
    await fake.roundTrip();
    await sleep(4000);
    const got = {
      fakeIn: await namesHas(A.c, chan, F),
      ts: await channelTs(A.c, chan),
      a: await nickPrefix(A.c, chan, A.nick),
    };
    expect(got, `got=${JSON.stringify(got)}; T=${t}`).toEqual({ fakeIn: true, ts: t, a: '' });
  }, 120_000);

  it.runIf(RESTART)("X3's own link re-ops nobody", async () => {
    const { A, chan } = await registered();
    await deopSelf(A, chan);
    await withX3Down(chan, async () => { /* nothing while down */ });
    await sleep(3000);
    const got = { x3: await waitPrefix(A.c, chan, X3, '@', 15000), a: await nickPrefix(A.c, chan, A.nick) };
    expect(got, `got=${JSON.stringify(got)}`).toEqual({ x3: '@', a: '' });
  }, 600_000);

  it('eight users who lost voice get it back six to a line', async () => {
    const { A, chan, t } = await registered();
    const set = (await x3Cmd(A.c, `SET ${chan} AUTOMODE 2`)).join(' | ');
    expect(set, 'SET AUTOMODE 2 (voice everyone)').toMatch(/voice to everyone/i);

    const eight: Who[] = [];
    for (let i = 0; i < 8; i++) {
      const w = await hubClient(cleanup, `stl${i}`, CAPS);
      await join(w, chan);
      eight.push(w);
    }
    for (const w of eight)
      expect(await waitPrefix(A.c, chan, w.nick, '+', 5000), `precondition: ${w.nick} is voiced`).toBe('+');

    const { fake, num } = await heldFake();
    fake.send(`${fake.numeric} B ${chan} ${t - 100} +tn ${num}:o`);
    await fake.roundTrip();
    expect(await waitTs(A.c, chan, t - 100), 'precondition: the older channel won').toBe(t - 100);
    await sleep(3000);
    for (const w of eight)
      expect(await nickPrefix(A.c, chan, w.nick), `precondition: ${w.nick} lost its voice`).toBe('');

    const at = since();
    const from = A.c.allLines.length;
    fake.finish();
    await fake.roundTrip();
    await waitPrefix(A.c, chan, eight[7].nick, '+', 10000);
    await sleep(2000);
    const x3 = await x3Modes(chan, at);
    const seen = x3VoicesSeen(A.c, chan, from);
    const prefixes: Record<string, string> = {};
    for (const w of eight) prefixes[w.nick] = await nickPrefix(A.c, chan, w.nick);
    const want = eight.map((w) => lower(w.nick)).sort();
    const got = {
      allVoiced: eight.every((w) => prefixes[w.nick] === '+'),
      eightEachOnce: seen.targets.map(lower).filter((n) => want.includes(n)).sort(),
      noNickTwice: new Set(seen.targets.map(lower)).size === seen.targets.length,
      seenAtMostSix: seen.argCounts.every((n) => n <= 6),
      x3AtMostSix: x3.every((m) => m.args.length <= 6),
      x3Lines: x3.length >= 2,
      stamps: [...new Set(x3.map((m) => m.ts))],
    };
    expect(got, `got=${JSON.stringify(got)}; prefixes=${JSON.stringify(prefixes)}; T=${t}; X3: ${x3.map((m) => m.line).join(' | ')}`).toEqual({
      allVoiced: true,
      eightEachOnce: want,
      noNickTwice: true,
      seenAtMostSix: true,
      x3AtMostSix: true,
      x3Lines: true,
      stamps: [t - 100],
    });
  }, 240_000);
});

const lower = (s: string): string => s.toLowerCase();

/** Whether `nick` is in `chan`'s NAMES as `c` sees it. */
async function namesHas(c: RawSocketClient, chan: string, nick: string): Promise<boolean> {
  const from = c.allLines.length;
  const tok = `nh${uniqueId()}`;
  c.send(`NAMES ${chan}`);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  const re = new RegExp(` 353 \\S+ [=*@] ${escRe(chan)} :(.*)$`, 'i');
  return c.allLines.slice(from).some((l) => {
    const m = l.match(re);
    return !!m && m[1].trim().split(/\s+/).some((e) => lower(e.replace(/^[~&@%+]*/, '').replace(/!.*$/, '')) === lower(nick));
  });
}
