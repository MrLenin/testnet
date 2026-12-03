/**
 * At a link, a registered channel keeps the registration's timestamp
 * (registration-timestamp design, rules 3a, 4, 5 and 8; X3 Task 4).
 *
 * X3 creates each registered channel's node with the saved timestamp S
 * before it links.  When the network holds the channel with a NEWER
 * timestamp L (the channel was made again while X3 was away, or while a
 * suspended registration's channel was empty), X3 never answers with a
 * BURST, JOIN or CREATE stamped older -- every server would wipe the
 * channel.  It merges the line as an equal and re-dates the channel to S by
 * ONE server MODE, which re-dates without a wipe.  A MODE that changes
 * nothing on a server is not relayed by it, so the re-date rides a change
 * real on every server: the marker +R when the line lacks it, ChanServ's op
 * at X3's own link (X3 bursts ChanServ without it).  With neither (a BURST
 * that already carries +R while ChanServ is not in the channel) X3 takes L
 * as the registration's timestamp and sends nothing.  A channel absent at
 * X3's link is burst by X3 with S.
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the hub.
 * X3's lines are read from the stock server's parse log (x3Wire).  The fake
 * leaf (`fuzz.fractalrealities.net`) links to the hub.  The registrant is
 * the services admin (IRC oper, GOD ON; X3 forgets GOD at a restart, and
 * the registrant unregisters as the owner).  Every channel registered here
 * is unsuspended and unregistered again, every fake leaf squit, every
 * client closed, GOD turned off again; no KILL.
 *
 * Gate: RUN_RESTART_TESTS=1 adds the cases that stop and start X3 (through
 * withX3Down only; alone, under the bed lock).  The fake-leaf cases run
 * without it.  afterAll: the bed's links are whole.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { RawSocketClient, X3Client, SECONDARY_SERVER, uniqueId, uniqueNick } from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { SLOT, connectClient, ownNick } from '../helpers/s2s-wire.js';
import { assertBedLinks, withX3Down, x3SavedChannelTs } from '../helpers/bed-control.js';
import {
  adminClient, hubClient, registerChannel, unregisterChannel, channelTs, nickPrefix,
  x3Cmd, x3ServerNumeric, x3Wire, type Cleanup,
} from '../helpers/registered-channel.js';
import { CH_CAPS, say, history } from '../helpers/chathistory-bed.js';

const RESTART = process.env.RUN_RESTART_TESTS === '1';
const CAPS = [...CH_CAPS, 'draft/metadata-2'];
const X3 = 'X3';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nowSec = (): number => Math.floor(Date.now() / 1000);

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

/** A fake leaf with `users` users on it; squit again by the case's cleanup. */
async function fakeWithUsers(users: number, opts: { holdBurst?: boolean } = {}): Promise<{ fake: FakeServer; us: { numeric: string; nick: string }[] }> {
  const fake = await linkFakeServer(opts);
  cleanup.push(() => fake.squit());
  const us = Array.from({ length: users }, () => fake.introduceUser(uniqueNick('rlf').slice(0, 15)));
  if (!opts.holdBurst) await fake.roundTrip();
  return { fake, us };
}

/** The P10 numeric of the bot `nick` (one of X3's), from the hub's burst to
 * a fake leaf, which is linked and squit again.  Not while a case's own
 * fake leaf is linked: this one has the same name and drops it. */
async function botNumeric(nick: string): Promise<string> {
  const fake = await linkFakeServer({});
  try {
    for (const raw of fake.lines) {
      const w = raw.replace(/^@\S+ /, '').split(' ');
      if (w[1] !== 'N' || (w[2] ?? '').toLowerCase() !== nick.toLowerCase()) continue;
      const i = w.findIndex((x, k) => k > 2 && x.startsWith(':'));
      if (i > 3) return w[i - 1];
    }
    throw new Error(`${nick} is not in the hub's burst`);
  } finally {
    await fake.squit();
  }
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
  const ans = await x3Cmd(A.c, `CSUSPEND ${chan} 1h registration-timestamp-link`);
  expect(ans.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
  state.suspended = true;
}

async function unsuspend(A: Admin, chan: string, state: { suspended: boolean }): Promise<void> {
  const ans = await x3Cmd(A.c, `CUNSUSPEND ${chan}`);
  expect(ans.join(' | '), 'CUNSUSPEND').toMatch(/restored/i);
  state.suspended = false;
}

/** The lines `c` receives in answer to `line` (up to the PONG behind it). */
async function ex(c: RawSocketClient, line: string): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `ex${uniqueId()}`;
  c.send(line);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  await sleep(150);   // METADATA_RATE_LIMIT
  return c.allLines.slice(from);
}

/** The mode string `MODE <chan>` answers `c` with (the 324), or null. */
async function modesOf(c: RawSocketClient, chan: string): Promise<string | null> {
  for (const l of await ex(c, `MODE ${chan}`)) {
    const m = l.match(new RegExp(` 324 \\S+ ${escRe(chan)} :?(\\S+)`, 'i'));
    if (m) return m[1];
  }
  return null;
}

/** What a METADATA GET of `key` answers `c`: "<vis> :<value>" (761), or the lines. */
async function mdGet(c: RawSocketClient, chan: string, key: string): Promise<string> {
  const lines = await ex(c, `METADATA ${chan} GET ${key}`);
  for (const l of lines) {
    const m = l.match(/ 761 \S+ (\S+) (\S+) (\S+) :(.*)$/);
    if (m && m[1].toLowerCase() === chan.toLowerCase() && m[2] === key) return `${m[3]} :${m[4]}`;
  }
  return `no 761: ${lines.join(' | ')}`;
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
 * log: lines whose target is `chan`, not reports that name it). */
async function x3Lines(chan: string, from: string): Promise<string[]> {
  await sleep(1500);   // the parse log lags the wire a little
  return x3Wire(X3NUM, chan, from)
    .map((l) => l.replace(/^@\S+ /, '').trim())
    .filter((l) => (l.split(' ')[2] ?? '').toLowerCase() === chan.toLowerCase());
}

const tokOf = (line: string): string => line.split(' ')[1] ?? '';

/** A BURST line, read: its timestamp, its mode word ('' when none), and the
 * status each member holds -- a member without a `:` suffix holds the
 * status of the one before it (P10). */
function readBurst(line: string): { ts: number; modeWord: string; status: Map<string, string> } {
  const w = line.split(' ');
  const status = new Map<string, string>();
  let modeWord = '';
  for (let i = 4; i < w.length; i++) {
    const x = w[i];
    if (x.startsWith('+')) {
      modeWord = x;
      for (const ch of x) if ('klAU'.includes(ch)) i++;   // their parameters
    } else if (x.startsWith('%')) {
      break;   // bans to the end
    } else {
      let cur = '';
      for (const e of x.split(',')) {
        const [num, st] = e.split(':');
        if (st !== undefined) cur = st.replace(/\d+/g, 'o');
        status.set(num, cur);
      }
    }
  }
  return { ts: Number(w[3]), modeWord, status };
}

/** Restart-case setup: A registers `chan` (S) and stores a public key; A
 * says a line; A leaves.  Returns S and the stored key/value. */
async function registeredThenLeft(prefix: string): Promise<{
  A: Admin; chan: string; s: number; key: string; value: string; msgid: string;
}> {
  const chan = `#${prefix}-${uniqueId()}`;
  const A = await adminClient(cleanup, CAPS);
  dropRegistration(A, chan, { suspended: false });   // tolerates "not registered"
  await join(A, chan);
  await registerChannel(A, chan);
  const s = await channelTs(A.c, chan);
  expect(s, `precondition: the hub knows ${chan}`).not.toBeNull();
  const key = 'rtl-key';
  const value = `v${uniqueId()}`;
  const set = await ex(A.c, `METADATA ${chan} SET ${key} :${value}`);
  expect(set.some((l) => / 761 /.test(l)), `precondition: SET ${key}: ${set.join(' | ')}`).toBe(true);
  const msgid = await say(A.c, chan, `rtl line ${uniqueId()}`);
  await sleep(500);
  await part(A, chan);
  return { A, chan, s: s!, key, value, msgid };
}

/** While X3 is down (inside withX3Down): the channel is gone (403); U, with
 * no access, joins and makes it again at L, and is its chanop.  Returns U,
 * L and the moment from which X3's lines are its new link's. */
async function recreateWhileDown(A: Admin, chan: string, s: number, opts: { markR?: boolean } = {}): Promise<{ U: Who; l: number; at: string }> {
  expect(await channelTs(A.c, chan), `precondition: with X3 down, ${chan} is gone (403)`).toBeNull();
  await sleep(1500);
  const U = await hubClient(cleanup, 'rlu', CAPS);
  await join(U, chan);
  const l = await channelTs(U.c, chan);
  expect(l, `precondition: U made ${chan} again`).not.toBeNull();
  expect(l!, 'precondition: L is newer than S').toBeGreaterThan(s);
  expect(await nickPrefix(U.c, chan, U.nick), 'precondition: U is its chanop').toBe('@');
  if (opts.markR) {
    // A server sets +R on the newer channel (as a services server would).
    const fake = await linkFakeServer({});
    cleanup.push(() => fake.squit());
    fake.send(`${fake.numeric} M ${chan} +R ${l}`);
    await fake.roundTrip();
    await fake.squit();
    await sleep(1000);
    expect(await modesOf(U.c, chan) ?? '', 'precondition: the newer channel carries +R').toContain('R');
    expect(await channelTs(U.c, chan), 'precondition: +R did not re-date it').toBe(l);
  }
  await sleep(1500);
  return { U, l: l!, at: since() };
}

/** The timestamp the hub, the leaf and the stock server hold for `chan`. */
async function everyTs(hub: RawSocketClient, chan: string): Promise<{ hub: number | null; leaf: number | null; stock: number | null }> {
  const L = await clientOn(SECONDARY_SERVER, 'rll');
  const S = await clientOn(SLOT, 'rls');
  return { hub: await channelTs(hub, chan), leaf: await channelTs(L.c, chan), stock: await channelTs(S.c, chan) };
}

describe('at a link a registered channel is created with its saved timestamp, re-dated to it by one MODE, or the newer timestamp is adopted', () => {
  it.runIf(RESTART)('X3 restarted with the channel absent: it comes back under the same timestamp', async () => {
    const { A, chan, s, msgid } = await registeredThenLeft('rtl');
    let at = '';
    await withX3Down(chan, async () => {
      expect(await channelTs(A.c, chan), `precondition: with X3 down, ${chan} is gone (403)`).toBeNull();
      at = since();
    });
    await sleep(2000);
    const x3 = await x3Lines(chan, at);
    const burst = x3.find((l) => tokOf(l) === 'B') ?? null;
    await join(A, chan);
    const h = await history(A.c, `LATEST ${chan} * 10`);
    const got = {
      ts: await everyTs(A.c, chan),
      burstTs: burst ? stampOf(burst) : null,
      lineInHistory: h.rows.some((r) => r.msgid === msgid),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s}; X3: ${x3.join(' | ')}; history: ${h.rows.map((r) => r.msgid).join(',')}`)
      .toEqual({ ts: { hub: s, leaf: s, stock: s }, burstTs: s, lineInHistory: true });
  }, 400_000);

  it.runIf(RESTART)('users re-create the channel while X3 is down: one MODE re-dates it, sets +R and ops ChanServ', async () => {
    const { A, chan, s, key, value } = await registeredThenLeft('rtl');
    let U: Who | undefined;
    let l = 0;
    let at = '';
    await withX3Down(chan, async () => {
      ({ U, l, at } = await recreateWhileDown(A, chan, s));
    });
    await sleep(2000);
    const cs = await botNumeric(X3);
    const x3 = await x3Lines(chan, at);
    const bursts = x3.filter((l2) => tokOf(l2) === 'B');
    const modes = x3.filter((l2) => tokOf(l2) === 'M' || tokOf(l2) === 'OM');
    const b = bursts[0] ? readBurst(bursts[0]) : null;
    await join(A, chan);
    const got = {
      bursts: bursts.length,
      burstTs: b?.ts ?? null,
      burstModeHasR: b ? b.modeWord.includes('R') : null,
      burstChanServStatus: b ? (b.status.get(cs) ?? 'absent') : null,
      modeLines: modes,
      ts: await everyTs(U!.c, chan),
      r: (await modesOf(U!.c, chan) ?? '').includes('R'),
      x3Prefix: await nickPrefix(U!.c, chan, X3),
      uPrefix: await nickPrefix(U!.c, chan, U!.nick),
      key: await mdGet(A.c, chan, key),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s} L=${l} ChanServ=${cs}; X3: ${x3.join(' | ')}`).toEqual({
      bursts: 1,
      burstTs: l,
      burstModeHasR: false,
      burstChanServStatus: '',
      modeLines: [`${X3NUM} M ${chan} +Ro ${cs} ${s}`],
      ts: { hub: s, leaf: s, stock: s },
      r: true,
      x3Prefix: '@',
      uPrefix: '@',
      key: `* :${value}`,
    });
  }, 400_000);

  it.runIf(RESTART)("the newer channel already carries +R: ChanServ's op alone carries the re-date", async () => {
    const { A, chan, s } = await registeredThenLeft('rtl');
    let U: Who | undefined;
    let l = 0;
    let at = '';
    await withX3Down(chan, async () => {
      ({ U, l, at } = await recreateWhileDown(A, chan, s, { markR: true }));
    });
    await sleep(2000);
    const cs = await botNumeric(X3);
    const x3 = await x3Lines(chan, at);
    const bursts = x3.filter((l2) => tokOf(l2) === 'B');
    const modes = x3.filter((l2) => tokOf(l2) === 'M' || tokOf(l2) === 'OM');
    const b = bursts[0] ? readBurst(bursts[0]) : null;
    const got = {
      bursts: bursts.length,
      burstTs: b?.ts ?? null,
      burstModeHasR: b ? b.modeWord.includes('R') : null,
      burstChanServStatus: b ? (b.status.get(cs) ?? 'absent') : null,
      modeLines: modes,
      ts: await everyTs(U!.c, chan),
      r: (await modesOf(U!.c, chan) ?? '').includes('R'),
      x3Prefix: await nickPrefix(U!.c, chan, X3),
      uPrefix: await nickPrefix(U!.c, chan, U!.nick),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s} L=${l} ChanServ=${cs}; X3: ${x3.join(' | ')}`).toEqual({
      bursts: 1,
      burstTs: l,
      burstModeHasR: false,
      burstChanServStatus: '',
      modeLines: [`${X3NUM} M ${chan} +o ${cs} ${s}`],
      ts: { hub: s, leaf: s, stock: s },
      r: true,
      x3Prefix: '@',
      uPrefix: '@',
    });
  }, 400_000);

  it('a suspended registration whose re-created channel carries +R: no re-date, X3 takes the newer timestamp', async () => {
    const chan = `#rtl-${uniqueId()}`;
    const A = await adminClient(cleanup, CAPS);
    const state = { suspended: false };
    dropRegistration(A, chan, state);
    await join(A, chan);
    await registerChannel(A, chan);
    const s = (await channelTs(A.c, chan))!;
    expect(s, `precondition: the hub knows ${chan}`).not.toBeNull();
    await suspend(A, chan, state);
    await sleep(500);
    await part(A, chan);
    await sleep(1000);
    expect(await channelTs(A.c, chan), `precondition: ${chan} is gone (403)`).toBeNull();
    await sleep(2000);
    // Before the case's own fake leaf: botNumeric() links one of the same
    // name, which would drop it.
    const cs = await botNumeric(X3);

    const { fake, us } = await fakeWithUsers(1, { holdBurst: true });
    const l = nowSec();
    expect(l, 'precondition: L is newer than S').toBeGreaterThan(s);
    const at = since();
    fake.send(`${fake.numeric} B ${chan} ${l} +tnR ${us[0].numeric}:o`);
    fake.finish();
    await fake.roundTrip();
    await sleep(3000);
    const x3 = await x3Lines(chan, at);
    const S = await clientOn(SLOT, 'rls');
    const got = {
      x3: x3,
      tsHub: await channelTs(A.c, chan),
      tsStock: await channelTs(S.c, chan),
      saved: await x3SavedChannelTs(chan),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s} L=${l}`).toEqual({ x3: [], tsHub: l, tsStock: l, saved: l });

    // Unsuspended: ChanServ joins at L and is opped; the fake user keeps its
    // op.  A joins first to see it (X3 is +i: NAMES shows it to members only).
    await join(A, chan);
    const atUns = since();
    await unsuspend(A, chan, state);
    await sleep(3000);
    const later = await x3Lines(chan, atUns);
    const got2 = {
      join: later.find((x) => x.startsWith(`${cs} J ${chan} `)) ?? null,
      x3Prefix: await nickPrefix(A.c, chan, X3),
      fakePrefix: await nickPrefix(A.c, chan, us[0].nick),
      tsHub: await channelTs(A.c, chan),
      tsStock: await channelTs(S.c, chan),
    };
    expect(got2, `got2=${JSON.stringify(got2)}; S=${s} L=${l}; X3 after unsuspend: ${later.join(' | ')}`).toEqual({
      join: `${cs} J ${chan} ${l}`,
      x3Prefix: '@',
      fakePrefix: '@',
      tsHub: l,
      tsStock: l,
    });
  }, 300_000);

  it('the same without +R, in two BURST lines: one marker line re-dates it', async () => {
    const chan = `#rtl-${uniqueId()}`;
    const A = await adminClient(cleanup, CAPS);
    const state = { suspended: false };
    dropRegistration(A, chan, state);
    await join(A, chan);
    await registerChannel(A, chan);
    const s = (await channelTs(A.c, chan))!;
    expect(s, `precondition: the hub knows ${chan}`).not.toBeNull();
    await suspend(A, chan, state);
    await sleep(500);
    await part(A, chan);
    await sleep(1000);
    expect(await channelTs(A.c, chan), `precondition: ${chan} is gone (403)`).toBeNull();
    await sleep(2000);

    const { fake, us } = await fakeWithUsers(2, { holdBurst: true });
    const l = nowSec();
    expect(l, 'precondition: L is newer than S').toBeGreaterThan(s);
    const at = since();
    fake.send(`${fake.numeric} B ${chan} ${l} +tn ${us[0].numeric}:o`);
    fake.send(`${fake.numeric} B ${chan} ${l} ${us[1].numeric}:o`);
    fake.finish();
    await fake.roundTrip();
    await sleep(3000);
    const x3 = await x3Lines(chan, at);
    const S = await clientOn(SLOT, 'rls');
    const L = await clientOn(SECONDARY_SERVER, 'rll');
    const got = {
      x3: x3.map((x) => x.replace(/^\S+ /, '')),
      x3FromServer: x3.every((x) => x.split(' ')[0] === X3NUM),
      tsHub: await channelTs(A.c, chan),
      tsLeaf: await channelTs(L.c, chan),
      tsStock: await channelTs(S.c, chan),
      r: (await modesOf(A.c, chan) ?? '').includes('R'),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s} L=${l}; X3: ${x3.join(' | ')}`).toEqual({
      x3: [`M ${chan} +R ${s}`], x3FromServer: true, tsHub: s, tsLeaf: s, tsStock: s, r: true,
    });
  }, 300_000);

  it.runIf(RESTART)('X3 restarted twice in a row', async () => {
    const { A, chan, s } = await registeredThenLeft('rtl');
    let U: Who | undefined;
    let l = 0;
    let at = '';
    await withX3Down(chan, async () => {
      ({ U, l, at } = await recreateWhileDown(A, chan, s));
    });
    await sleep(2000);
    const first = await x3Lines(chan, at);
    expect(await channelTs(U!.c, chan), `precondition: the first restart re-dated ${chan} to S (L=${l}); X3: ${first.join(' | ')}`).toBe(s);
    expect(await nickPrefix(U!.c, chan, X3), 'precondition: ChanServ is opped after the first restart').toBe('@');

    // Again, with U still in the channel: the network holds S.
    let at2 = '';
    await withX3Down(chan, async () => {
      expect(await channelTs(U!.c, chan), 'precondition: with X3 down the channel stays at S').toBe(s);
      at2 = since();
    });
    await sleep(2000);
    const cs = await botNumeric(X3);
    const x3 = await x3Lines(chan, at2);
    const bursts = x3.filter((x) => tokOf(x) === 'B');
    const b = bursts[0] ? readBurst(bursts[0]) : null;
    const got = {
      bursts: bursts.length,
      burstTs: b?.ts ?? null,
      burstModeHasR: b ? b.modeWord.includes('R') : null,
      burstChanServStatus: b ? (b.status.get(cs) ?? 'absent') : null,
      modeLines: x3.filter((x) => tokOf(x) === 'M' || tokOf(x) === 'OM'),
      x3Prefix: await nickPrefix(U!.c, chan, X3),
      uPrefix: await nickPrefix(U!.c, chan, U!.nick),
      ts: await everyTs(U!.c, chan),
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s} L=${l} ChanServ=${cs}; X3: ${x3.join(' | ')}`).toEqual({
      bursts: 1,
      burstTs: s,
      burstModeHasR: true,
      burstChanServStatus: 'o',
      modeLines: [],
      x3Prefix: '@',
      uPrefix: '@',
      ts: { hub: s, leaf: s, stock: s },
    });
  }, 600_000);
});
