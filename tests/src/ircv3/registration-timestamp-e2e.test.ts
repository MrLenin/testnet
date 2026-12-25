/**
 * The registration-timestamp design end to end: X3's three branches
 * (`feature/registration-timestamp`, `feature/status-after-redate`,
 * `feature/status-after-timestamp-loss`) and the fork ircd's two
 * (`fix/redate-drops-interim-metadata`, `fix/redate-history-follows`)
 * together on the bed (plan Task 10).
 *
 * A registers a channel (its timestamp S), stores a public key k1 = reg,
 * says a line and leaves; only ChanServ stays.  X3 goes down: the channel is
 * destroyed.  U, who has no access, makes it again (timestamp L > S, U its
 * chanop), says a line and sets k1 and k2.  X3 comes back.  It bursts the
 * channel at L, without +R and without ChanServ's op, and re-dates it to S
 * by ONE server MODE `+Ro <ChanServ> S` -- never a BURST, JOIN or CREATE
 * stamped older than L, which every server would answer with a wipe.  On
 * that MODE each fork server re-stamps the channel's history of L with S
 * (both lines are visible again) and drops the metadata set at L before it
 * loads the registration's (k1 = reg, k2 gone).  Nobody is deopped.
 *
 * Who reads the history: U (in the channel for the interim line, a member
 * throughout) and A (in the channel for the earlier line, back in it after
 * the take-back).  The bed runs the fork's default (non-strict) presence
 * rule: a member sees every stored row of the channel's current timestamp.
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the hub;
 * X3's lines are read from the stock server's parse log.  The registrant is
 * the services admin (IRC oper, GOD ON; X3 forgets GOD at a restart, and A
 * unregisters as the owner).  The case unregisters its channel, closes its
 * clients and squits the fake leaf it links to read ChanServ's numeric; no
 * KILL.
 *
 * Gate: RUN_RESTART_TESTS=1 (X3 is stopped and started, through withX3Down
 * only; alone, under the bed lock).  afterAll: the bed's links are whole.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { RawSocketClient, SECONDARY_SERVER, uniqueId } from '../helpers/index.js';
import { SLOT, connectClient, ownNick } from '../helpers/s2s-wire.js';
import { assertBedLinks, withX3Down } from '../helpers/bed-control.js';
import {
  adminClient, hubClient, registerChannel, unregisterChannel, channelTs, nickPrefix,
  x3ServerNumeric, x3Wire, botNumeric, readBurst, type Cleanup,
} from '../helpers/registered-channel.js';
import { CH_CAPS, say, history } from '../helpers/chathistory-bed.js';

const RESTART = process.env.RUN_RESTART_TESTS === '1';
const CAPS = [...CH_CAPS, 'draft/metadata-2'];
const X3 = 'X3';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nowSec = (): number => Math.floor(Date.now() / 1000);

/** Read with `read` until `ok` holds of what it gives or `ms` have passed;
 * the last value read. */
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await sleep(500);
  }
}

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});
afterAll(async () => { await assertBedLinks(); }, 150_000);

let X3NUM = '';
beforeAll(async () => {
  if (RESTART) X3NUM = await x3ServerNumeric();
}, 60_000);

type Who = { c: RawSocketClient; nick: string };

/** A moment just before now, for the parse logs. */
const since = (): string => new Date(Date.now() - 1000).toISOString();

async function join(w: Who, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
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

async function part(w: Who, chan: string): Promise<void> {
  const lines = await ex(w.c, `PART ${chan}`);
  expect(lines.some((l) => new RegExp(` PART :?${escRe(chan)}( |$)`, 'i').test(l)),
    `PART ${chan}: ${lines.join(' | ')}`).toBe(true);
}

/** `METADATA <chan> SET <rest>` (`rest` = "<key> :<value>"): answered by
 * the 761 for that key of that channel. */
async function setOk(c: RawSocketClient, chan: string, rest: string): Promise<void> {
  const key = rest.split(' ')[0];
  const l = await ex(c, `METADATA ${chan} SET ${rest}`);
  expect(l.some((x) => {
    const m = x.match(/ 761 \S+ (\S+) (\S+) /);
    return !!m && m[1].toLowerCase() === chan.toLowerCase() && m[2] === key;
  }), `SET ${chan} ${rest}: ${l.join(' | ')}`).toBe(true);
}

/** What a GET of `key` of `chan` answers `c`: "<vis> :<value>", '766', or the lines. */
async function get(c: RawSocketClient, chan: string, key: string): Promise<string> {
  const l = await ex(c, `METADATA ${chan} GET ${key}`);
  for (const x of l) {
    const m = x.match(/ 761 \S+ (\S+) (\S+) (\S+) :(.*)$/);
    if (m && m[1].toLowerCase() === chan.toLowerCase() && m[2] === key) return `${m[3]} :${m[4]}`;
  }
  if (l.some((x) => new RegExp(` 766 \\S+ ${escRe(chan)} ${escRe(key)}( |$)`, 'i').test(x))) return '766';
  return `?? ${l.join(' | ')}`;
}

/** Of `want`, the texts `CHATHISTORY LATEST <chan> * 50` returns `c`, oldest first. */
async function seen(c: RawSocketClient, chan: string, want: string[]): Promise<string[]> {
  return (await history(c, `LATEST ${chan} * 50`)).rows.map((r) => r.text).filter((t) => want.includes(t));
}

/** A plain client on `server` (the leaf or the stock server). */
async function clientOn(server: typeof SECONDARY_SERVER, prefix: string): Promise<Who> {
  const c = await connectClient(server, prefix, []);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  return { c, nick: ownNick(c) };
}

/** The timestamp the hub, the leaf (`L`) and the stock server (`S`) hold for `chan`. */
async function everyTs(hub: RawSocketClient, L: Who, S: Who, chan: string): Promise<{ hub: number | null; leaf: number | null; stock: number | null }> {
  return { hub: await channelTs(hub, chan), leaf: await channelTs(L.c, chan), stock: await channelTs(S.c, chan) };
}

/** The channel timestamp a JOIN, CREATE or BURST line carries (its third
 * word); null for any other line. */
function joinStamp(line: string): number | null {
  const w = line.split(' ');
  return (w[1] === 'J' || w[1] === 'C' || w[1] === 'B') && /^\d+$/.test(w[3] ?? '') ? Number(w[3]) : null;
}

/** X3's channel lines for `chan` since `from` (the stock server's parse
 * log: lines whose target is `chan`, not reports that name it), as the log
 * holds them now. */
function x3Lines(chan: string, from: string): string[] {
  return x3Wire(X3NUM, chan, from)
    .map((l) => l.replace(/^@\S+ /, '').trim())
    .filter((l) => (l.split(' ')[2] ?? '').toLowerCase() === chan.toLowerCase());
}

const tokOf = (line: string): string => line.split(' ')[1] ?? '';

describe('the registration timestamp, end to end', () => {
  it.runIf(RESTART)('users re-create a registered channel while X3 is down: on its return the channel has its timestamp, everyone\'s status, its earlier history, the lines said meanwhile, and the registration\'s metadata', async () => {
    const id = uniqueId();
    const chan = `#rte-${id}`;
    const before = `before-${id}`;
    const interim = `interim-${id}`;

    // A registers the channel (S), stores k1 = reg, says a line and leaves.
    const A = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(A.c, chan));   // tolerates "not registered"
    await join(A, chan);
    await registerChannel(A, chan);
    const s = await channelTs(A.c, chan);
    expect(s, `precondition: the hub knows ${chan}`).not.toBeNull();
    await setOk(A.c, chan, 'k1 :reg');
    await say(A.c, chan, before);
    expect(await poll(() => seen(A.c, chan, [before]), (v) => v.includes(before)),
      'precondition: the earlier line is stored').toEqual([before]);
    await part(A, chan);

    // X3 down: the channel is gone; U makes it again at L, says a line, sets k1 and k2.
    let U: Who | undefined;
    let l = 0;
    let at = '';
    await withX3Down(chan, async () => {
      expect(await channelTs(A.c, chan), `precondition: with X3 down, ${chan} is gone (403)`).toBeNull();
      await poll(async () => nowSec(), (t) => t > s!, 5000);   // U's channel must be newer than S
      U = await hubClient(cleanup, 'rteu', CAPS);
      await join(U, chan);
      l = (await channelTs(U.c, chan)) ?? 0;
      expect(l, 'precondition: U made the channel again, newer than S').toBeGreaterThan(s!);
      expect(await nickPrefix(U.c, chan, U.nick), 'precondition: U is its chanop').toBe('@');
      await say(U.c, chan, interim);
      await setOk(U.c, chan, 'k1 :interim');
      await setOk(U.c, chan, 'k2 :interim2');
      expect(await poll(() => seen(U!.c, chan, [before, interim]), (v) => v.includes(interim)),
        'precondition: the interim line is stored, the earlier one hidden in the re-created channel').toEqual([interim]);
      expect(await poll(() => get(U!.c, chan, 'k1'), (v) => v === '* :interim'),
        'precondition: k1 is the interim value').toBe('* :interim');
      // X3 is down: no line of X3's can fall between this moment and its return.
      at = since();
    });

    // X3's re-date has reached every server: its +Ro line is in the stock
    // server's parse log and hub, leaf and stock hold S (bounded: on an X3
    // without the work neither comes, and the assertions below say what did).
    const L = await clientOn(SECONDARY_SERVER, 'rel');
    const S = await clientOn(SLOT, 'res');
    await poll(async () => ({ x3: x3Lines(chan, at), ts: await everyTs(U!.c, L, S, chan) }),
      (v) => v.x3.some((x) => tokOf(x) === 'M' && (x.split(' ')[3] ?? '').startsWith('+Ro'))
        && v.ts.hub === s && v.ts.leaf === s && v.ts.stock === s, 30000);
    await sleep(1500);   // bounded: no further line of X3's for the channel follows (exactly one MODE)

    // X3's lines for the channel since its new link.
    const cs = await botNumeric(X3);
    const x3 = x3Lines(chan, at);
    const bursts = x3.filter((x) => tokOf(x) === 'B');
    const b = bursts[0] ? readBurst(bursts[0]) : null;
    const got = {
      bursts: bursts.length,
      burstTs: b?.ts ?? null,
      burstModeHasR: b ? b.modeWord.includes('R') : null,
      burstChanServStatus: b ? (b.status.get(cs) ?? 'absent') : null,
      olderThanL: x3.filter((x) => { const t = joinStamp(x); return t !== null && t < l; }),
      modeLines: x3.filter((x) => tokOf(x) === 'M' || tokOf(x) === 'OM'),
      ts: await everyTs(U!.c, L, S, chan),
      x3Prefix: await nickPrefix(U!.c, chan, X3),
      uPrefix: await nickPrefix(U!.c, chan, U!.nick),
      historyU: await seen(U!.c, chan, [before, interim]),
      k1: await get(U!.c, chan, 'k1'),
      k2: await get(U!.c, chan, 'k2'),
    };
    // A, in the channel for the earlier line, comes back after the take-back.
    await join(A, chan);
    const historyA = await seen(A.c, chan, [before, interim]);
    // X3's and U's status as the leaf and the stock server hold it (members
    // there see X3, which is +i).
    await join(L, chan);
    await join(S, chan);
    const prefixes = {
      leaf: { x3: await nickPrefix(L.c, chan, X3), u: await nickPrefix(L.c, chan, U!.nick) },
      stock: { x3: await nickPrefix(S.c, chan, X3), u: await nickPrefix(S.c, chan, U!.nick) },
    };
    const all = { ...got, historyA, prefixes };
    expect(all, `got=${JSON.stringify(all)}; S=${s} L=${l} ChanServ=${cs}; X3: ${x3.join(' | ')}`).toEqual({
      bursts: 1,
      burstTs: l,
      burstModeHasR: false,
      burstChanServStatus: '',
      olderThanL: [],
      modeLines: [`${X3NUM} M ${chan} +Ro ${cs} ${s}`],
      ts: { hub: s, leaf: s, stock: s },
      x3Prefix: '@',
      uPrefix: '@',
      historyU: [before, interim],
      k1: '* :reg',
      k2: '766',
      historyA: [before, interim],
      prefixes: { leaf: { x3: '@', u: '@' }, stock: { x3: '@', u: '@' } },
    });
  }, 400_000);
});
