/**
 * Status after X3's re-date: when X3 has re-dated a registered channel to
 * the registration's timestamp S by a MODE, a server that held the
 * re-created (newer) channel and relinks loses to the re-dated one.  It
 * deops its own members there and tells no other server; its BURST reaches
 * X3 relayed with S and its members without status -- the same line as an
 * ordinary netjoin of members without status.  X3 now remembers (in
 * memory) that it re-dated the channel, and for such a channel only, reads
 * "nobody on the linking server's lines carried a status" as that loss: at
 * the server's end of burst, ChanServ gives each member the lines added who
 * holds no status what a join gives it -- ChanServ's ordinary MODE, at most
 * six to a line, stamped with the channel's current timestamp.  A channel X3
 * never re-dated is left alone.  After a re-date an ordinary relink whose
 * members all hold no status gets automode too: the stated false positive,
 * pinned by the third case.  A server that splits before its end of burst
 * leaves no marks behind: its lines are not judged with a later server's
 * (the fourth case).  (registration-timestamp design, rule 9, the
 * direction X3 cannot see; X3 Task 6.)
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the hub.
 * X3's lines are read from the stock server's parse log (x3Wire).  A is a
 * client on the LEAF logged in to the services admin's account (the
 * channel's registrant and owner); the admin client on the hub (IRC oper,
 * GOD ON for that account) suspends, unsuspends and unregisters.  B is a
 * leaf client without access, U a hub client without access.  The re-date
 * here is X3's marker after a CREATE newer than S: a suspended
 * registration's channel emptied, and U made it again on the hub.  Every
 * channel registered here is unsuspended and unregistered again by its own
 * case, every client closed, GOD turned off again; no KILL.
 *
 * The fourth case links fake leaves (`fuzz.fractalrealities.net`) to the hub
 * instead of splitting the leaf; each is squit again by the case.
 *
 * Gate: the first three cases split the leaf (withLeafSplit), so the file
 * runs only with RUN_RESTART_TESTS=1, alone, under the bed lock.  afterAll:
 * the bed's links are whole.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { RawSocketClient, X3Client, SECONDARY_SERVER, X3_ADMIN, uniqueId, uniqueNick } from '../helpers/index.js';
import { assertBedLinks, withLeafSplit } from '../helpers/bed-control.js';
import { linkFakeServer, p10b64 } from '../helpers/fake-server.js';
import {
  adminClient, hubClient, registerChannel, unregisterChannel, channelTs, nickPrefix,
  x3Cmd, x3ServerNumeric, x3Wire, type Cleanup,
} from '../helpers/registered-channel.js';

const RESTART = process.env.RUN_RESTART_TESTS === '1';
const CAPS = ['batch'];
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
  if (RESTART) X3NUM = await x3ServerNumeric();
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

/** A client on the leaf with `caps`; logged in to the services admin's
 * account when `admin` is set.  Its close is pushed on `cleanup`. */
async function leafClient(prefix: string, admin: boolean): Promise<Admin> {
  const c = new X3Client();
  await c.connect(SECONDARY_SERVER.host, SECONDARY_SERVER.port);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(CAPS);
  expect(r.nak, 'CAP REQ').toEqual([]);
  c.capEnd();
  const nick = uniqueNick(prefix).slice(0, 15);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await sleep(1000);   // welcome traffic
  if (admin) {
    const a = await c.auth(X3_ADMIN.account, X3_ADMIN.password, 20000);
    if (!a.success) expect((await c.checkAuth(15000)).authenticated, 'A logs in on the leaf').toBe(true);
  }
  return { c, nick };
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

/** Wait (<= `ms`) until `c`'s server holds `chan` at `ts` (null: 403); the
 * last one seen. */
async function waitTs(c: RawSocketClient, chan: string, ts: number | null, ms = 10000): Promise<number | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const seen = await channelTs(c, chan);
    if (seen === ts || Date.now() > deadline) return seen;
    await sleep(250);
  }
}

/** The registration's cleanup: unsuspended (if it was suspended) and
 * unregistered, in every outcome. */
function dropRegistration(admin: Admin, chan: string, state: { suspended: boolean }): void {
  cleanup.push(async () => {
    if (state.suspended) await x3Cmd(admin.c, `CUNSUSPEND ${chan}`);
    await unregisterChannel(admin.c, chan);
  });
}

async function suspend(admin: Admin, chan: string, state: { suspended: boolean }): Promise<void> {
  const ans = await x3Cmd(admin.c, `CSUSPEND ${chan} 1h status-after-redate`);
  expect(ans.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
  state.suspended = true;
}

async function unsuspend(admin: Admin, chan: string, state: { suspended: boolean }): Promise<void> {
  const ans = await x3Cmd(admin.c, `CUNSUSPEND ${chan}`);
  expect(ans.join(' | '), 'CUNSUSPEND').toMatch(/restored/i);
  state.suspended = false;
}

/** A takes its own op: `MODE <chan> -o A`. */
async function deopSelf(A: Who, chan: string): Promise<void> {
  A.c.send(`MODE ${chan} -o ${A.nick}`);
  expect(await waitPrefix(A.c, chan, A.nick, '', 5000), 'precondition: A gave up its op').toBe('');
}

/** X3's channel lines for `chan` since `from` (the stock server's parse
 * log: lines whose target is `chan`). */
async function x3Lines(chan: string, from: string): Promise<string[]> {
  await sleep(1500);   // the parse log lags the wire a little
  return x3Wire(X3NUM, chan, from)
    .map((l) => l.replace(/^@\S+ /, '').trim())
    .filter((l) => (l.split(' ')[2] ?? '').toLowerCase() === chan.toLowerCase());
}

/** Whether every line is ChanServ's (a user numeric of X3's server) status
 * MODE: `+` and only o/h/v, at most six arguments, stamped `ts`. */
function onlyStatusModes(lines: string[], ts: number): boolean {
  return lines.every((l) => {
    const w = l.split(' ');
    const modes = w[3] ?? '';
    const args = w.slice(4, -1);
    return w[0].length > 2 && w[1] === 'M' && /^\+[ohv]+$/.test(modes)
      && args.length === modes.length - 1 && args.length <= 6 && Number(w[w.length - 1]) === ts;
  });
}

/** Whether `c` saw ChanServ op `nick` in `chan` after line `from`. */
function x3Opped(c: RawSocketClient, chan: string, nick: string, from: number): boolean {
  return c.allLines.slice(from).some((l) =>
    new RegExp(`^:${X3}!\\S+ MODE ${escRe(chan)} :?\\+\\S*o\\S* .*\\b${escRe(nick)}\\b`, 'i').test(l.replace(/^@\S+ /, '')));
}

/** A (on the leaf) creates and registers `chan` and is its chanop; S. */
async function registeredOnLeaf(admin: Admin, A: Admin, chan: string): Promise<number> {
  await join(A, chan);
  await registerChannel(A, chan);
  const s = await channelTs(admin.c, chan);
  expect(s, `precondition: the hub knows ${chan}`).not.toBeNull();
  expect(await waitPrefix(A.c, chan, A.nick, '@', 5000), 'precondition: A is opped').toBe('@');
  return s!;
}

/** With the registration suspended (ChanServ out), `leavers` leave: the
 * channel is gone on the hub and on the leaf (403). */
async function emptied(admin: Admin, chan: string, leavers: Who[], leafView: Who): Promise<void> {
  for (const w of leavers) await part(w, chan);
  expect(await waitTs(admin.c, chan, null), `precondition: ${chan} is gone on the hub (403)`).toBeNull();
  expect(await waitTs(leafView.c, chan, null), `precondition: ${chan} is gone on the leaf (403)`).toBeNull();
}

/** The re-date: U makes the emptied channel again on the hub with a newer
 * timestamp, and X3's marker, stamped S, re-dates it there.  Returns X3's
 * lines for the channel meanwhile. */
async function recreatedOnHub(U: Who, chan: string, s: number): Promise<string[]> {
  await sleep(2000);   // U's CREATE must be newer than S
  const at = since();
  await join(U, chan);
  expect(await waitTs(U.c, chan, s), "precondition: the hub holds S again after X3's marker").toBe(s);
  expect(await nickPrefix(U.c, chan, U.nick), 'precondition: U is its chanop').toBe('@');
  return x3Lines(chan, at);
}

describe.runIf(RESTART)('after X3 re-dated a channel, users a relinking server brings in without status get their automode', () => {
  it('a leaf that held the re-created channel while X3 re-dated it relinks: users with access get their status, others do not', async () => {
    const chan = `#sar-${uniqueId()}`;
    const admin = await adminClient(cleanup, CAPS);
    const state = { suspended: false };
    dropRegistration(admin, chan, state);   // tolerates "not registered"
    const A = await leafClient('sara', true);
    const B = await leafClient('sarb', false);
    const U = await hubClient(cleanup, 'saru', CAPS);
    const s = await registeredOnLeaf(admin, A, chan);
    await suspend(admin, chan, state);
    await emptied(admin, chan, [A], A);

    let marker: string[] = [];
    let heal = '';
    let healFrom = 0;
    await withLeafSplit(async () => {
      marker = await recreatedOnHub(U, chan, s);
      await join(A, chan);   // the leaf makes its own, newer channel
      await join(B, chan);
      const leafTs = await channelTs(A.c, chan);
      expect(leafTs, 'precondition: the leaf\'s own channel is newer than S').toBeGreaterThan(s);
      expect(await nickPrefix(A.c, chan, A.nick), 'precondition: A is @ on the leaf\'s copy').toBe('@');
      await unsuspend(admin, chan, state);
      expect(await waitPrefix(U.c, chan, X3, '@', 10000), 'precondition: ChanServ joined on the hub side').toBe('@');
      await sleep(2500);   // the heal's lines start after the unsuspend's (since() looks back 1 s)
      heal = since();
      healFrom = U.c.allLines.length;
    });
    await waitPrefix(U.c, chan, A.nick, '@', 15000);
    await sleep(2000);
    const x3 = await x3Lines(chan, heal);
    const got = {
      a: await nickPrefix(U.c, chan, A.nick),
      aOppedByX3: x3Opped(U.c, chan, A.nick, healFrom),
      b: await nickPrefix(U.c, chan, B.nick),
      u: await nickPrefix(U.c, chan, U.nick),
      x3: await nickPrefix(U.c, chan, X3),
      ts: { hub: await channelTs(U.c, chan), leaf: await channelTs(A.c, chan) },
      x3OnlyStatusModes: x3.length > 0 && onlyStatusModes(x3, s),
    };
    console.log(`[case 1] S=${s}; X3 at the re-date: ${marker.join(' | ')}; X3 after the heal: ${x3.join(' | ')}`);
    expect(got, `got=${JSON.stringify(got)}; S=${s}; X3 at the re-date: ${marker.join(' | ')}; X3 after the heal: ${x3.join(' | ')}`).toEqual({
      a: '@', aOppedByX3: true, b: '', u: '@', x3: '@', ts: { hub: s, leaf: s }, x3OnlyStatusModes: true,
    });
  }, 400_000);

  it('a channel X3 never re-dated: a relinking server\'s users without status stay as they are', async () => {
    const chan = `#sar-${uniqueId()}`;
    const admin = await adminClient(cleanup, CAPS);
    dropRegistration(admin, chan, { suspended: false });
    const A = await leafClient('sara', true);
    const s = await registeredOnLeaf(admin, A, chan);
    await deopSelf(A, chan);

    let heal = '';
    await withLeafSplit(async () => { heal = since(); });
    await sleep(5000);   // the leaf's end of burst, and anything X3 would send after it
    const x3 = await x3Lines(chan, heal);
    const got = {
      a: await nickPrefix(A.c, chan, A.nick),
      ts: await channelTs(admin.c, chan),
      x3Lines: x3,
    };
    expect(got, `got=${JSON.stringify(got)}; S=${s}`).toEqual({ a: '', ts: s, x3Lines: [] });
  }, 400_000);

  it('after a re-date, a server relinking with only statusless members: those with access get automode', async () => {
    const chan = `#sar-${uniqueId()}`;
    const admin = await adminClient(cleanup, CAPS);
    const state = { suspended: false };
    dropRegistration(admin, chan, state);
    const A = await leafClient('sara', true);
    const B = await leafClient('sarb', false);
    const U = await hubClient(cleanup, 'saru', CAPS);
    const s = await registeredOnLeaf(admin, A, chan);
    await join(B, chan);
    await suspend(admin, chan, state);
    await emptied(admin, chan, [A, B], A);
    const marker = await recreatedOnHub(U, chan, s);
    await unsuspend(admin, chan, state);
    expect(await waitPrefix(U.c, chan, X3, '@', 10000), 'precondition: ChanServ is back').toBe('@');
    await join(A, chan);
    await join(B, chan);
    expect(await waitPrefix(U.c, chan, A.nick, '@', 10000), 'precondition: A was given its automode on joining').toBe('@');
    await deopSelf(A, chan);

    let heal = '';
    let healFrom = 0;
    await withLeafSplit(async () => { heal = since(); healFrom = U.c.allLines.length; });
    await waitPrefix(U.c, chan, A.nick, '@', 15000);
    await sleep(2000);
    const x3 = await x3Lines(chan, heal);
    const got = {
      a: await nickPrefix(U.c, chan, A.nick),
      aOppedByX3: x3Opped(U.c, chan, A.nick, healFrom),
      b: await nickPrefix(U.c, chan, B.nick),
      ts: await channelTs(U.c, chan),
      x3OnlyStatusModes: x3.length > 0 && onlyStatusModes(x3, s),
    };
    console.log(`[case 3] S=${s}; X3 at the re-date: ${marker.join(' | ')}; X3 after the heal: ${x3.join(' | ')}`);
    expect(got, `got=${JSON.stringify(got)}; S=${s}; X3 at the re-date: ${marker.join(' | ')}; X3 after the heal: ${x3.join(' | ')}`).toEqual({
      a: '@', aOppedByX3: true, b: '', ts: s, x3OnlyStatusModes: true,
    });
  }, 400_000);

  it('a server that split before its end of burst leaves no marks: a later server\'s member with access, without status, gets their automode', async () => {
    const chan = `#sar-${uniqueId()}`;
    const admin = await adminClient(cleanup, CAPS);
    const state = { suspended: false };
    dropRegistration(admin, chan, state);
    const A = await leafClient('sara', true);
    const U = await hubClient(cleanup, 'saru', CAPS);
    const s = await registeredOnLeaf(admin, A, chan);
    await suspend(admin, chan, state);
    await emptied(admin, chan, [A], A);
    const marker = await recreatedOnHub(U, chan, s);   // X3 re-dates the channel
    await unsuspend(admin, chan, state);
    expect(await waitPrefix(U.c, chan, X3, '@', 10000), 'precondition: ChanServ is back').toBe('@');

    // A first fake leaf sends one BURST line for the channel in which its
    // member carries op (at S: the hub keeps the status and relays it), and
    // is squit before its end of burst.
    const f1 = await linkFakeServer({ holdBurst: true });
    cleanup.push(() => f1.squit());
    const op = f1.introduceUser(uniqueNick('sarf').slice(0, 15));
    f1.send(`${f1.numeric} B ${chan} ${s} ${op.numeric}:o`);
    await f1.roundTrip();
    expect(await waitPrefix(U.c, chan, op.nick, '@', 10000), "precondition: the first fake leaf's member is opped in the channel").toBe('@');
    expect(f1.isFinished, 'precondition: the first fake leaf has not ended its burst').toBe(false);
    await f1.squit();
    expect(await waitPrefix(U.c, chan, op.nick, '', 10000), "precondition: the first fake leaf's member is gone with it").toBe('');

    // A second fake leaf brings a member logged in to the registrant's
    // account (the channel's owner), without status, and ends its burst.
    await sleep(2000);   // X3's lines from here on are the heal's (since() looks back 1 s)
    const heal = since();
    const healFrom = U.c.allLines.length;
    const f2 = await linkFakeServer({ holdBurst: true });
    cleanup.push(() => f2.squit());
    const g = { nick: uniqueNick('sarg').slice(0, 15), numeric: `${f2.numeric}${p10b64(0, 3)}` };
    f2.send(`${f2.numeric} N ${g.nick} 1 ${nowSec()} fz fuzz.example +ir ${X3_ADMIN.account} B]AAAB ${g.numeric} :fake user`);
    f2.send(`${f2.numeric} B ${chan} ${s} ${g.numeric}`);
    f2.finish();
    await f2.roundTrip();
    await waitPrefix(U.c, chan, g.nick, '@', 15000);
    await sleep(2000);
    const x3 = await x3Lines(chan, heal);
    const got = {
      g: await nickPrefix(U.c, chan, g.nick),
      gOppedByX3: x3Opped(U.c, chan, g.nick, healFrom),
      ts: await channelTs(U.c, chan),
      x3Lines: x3.length,
      x3OnlyStatusModes: x3.length > 0 && onlyStatusModes(x3, s),
    };
    console.log(`[case 4] S=${s}; X3 at the re-date: ${marker.join(' | ')}; X3 after the second leaf's end of burst: ${x3.join(' | ')}`);
    expect(got, `got=${JSON.stringify(got)}; S=${s}; X3 at the re-date: ${marker.join(' | ')}; X3 after the heal: ${x3.join(' | ')}`).toEqual({
      g: '@', gOppedByX3: true, ts: s, x3Lines: 1, x3OnlyStatusModes: true,
    });
  }, 400_000);
});
