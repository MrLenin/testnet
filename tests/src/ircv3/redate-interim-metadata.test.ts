/**
 * A server MODE that takes a re-created channel back to an older timestamp
 * and sets +R drops the metadata set in the re-created channel (fork
 * ircd, `fix/redate-drops-interim-metadata`; registration-timestamp design,
 * ircd change 1).
 *
 * A registered (+R) channel keeps its metadata in each fork server's store
 * under the channel name.  When everybody leaves, the channel is destroyed
 * and the stored rows stay.  Users who come back re-create it under a newer
 * timestamp, without +R: whoever holds ops can set keys on it, in memory
 * only.  Services then take the channel back with a server MODE carrying the
 * registration's older timestamp and +R.  The +R hook loads the channel:
 * memory first goes to the store under each row's own stamp, then the store
 * comes back into memory -- so the newer interim rows used to overwrite the
 * registration's stored ones.  Now each server that applies such a MODE
 * drops its in-memory metadata first, the load restores the registration's
 * rows, and its subscribers are told what each key is now (the restored
 * value, or the unset of a key the registration does not have; a key only
 * the registration has, with its value).  A re-date without +R, and
 * a +R at the channel's own timestamp, keep the keys as before.
 *
 * A channel's PRIVATE key is told only to the subscribed members who may
 * view it -- chanops, halfops, an oper who is a member (the fork tip's
 * rule): at the take-back a subscribed chanop is told a private key the
 * registration holds, with its value, and a plain member nothing of it;
 * a public interim key the registration holds as private is told to the
 * chanop as private with the registration's value, and unset for the
 * plain member, who was told the public value.
 *
 * The server MODEs come from the fake leaf (`fuzz.fractalrealities.net`,
 * numeric Fz), not from X3: no ChanServ command is used.  A is a hub client
 * (the channel's creator and chanop), B a plain member on the leaf and C,
 * in the cases about private keys, a chanop on the leaf.  Each channel
 * marked +R here is wiped again by the fake leaf's +R then -R (the -R wipes
 * its stored rows on every fork server), re-created first if it is gone.
 * No KILL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  RawSocketClient, SECONDARY_SERVER, createClientOnServer, isSecondaryServerAvailable,
  uniqueId, uniqueNick,
} from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { hubClient, channelTs, type Cleanup } from '../helpers/registered-channel.js';

const CAPS = ['batch', 'draft/metadata-2'];
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

let fake: FakeServer | null = null;
let leafUp = false;
beforeAll(async () => {
  leafUp = await isSecondaryServerAvailable();
  fake = await linkFakeServer({});
}, 120_000);
afterAll(async () => { await fake?.squit(); }, 30_000);

/** The lines @a c receives in answer to @a line, fenced by a PING. */
async function ex(c: RawSocketClient, line: string, timeout = 15000): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `ri${uniqueId()}`;
  c.send(line);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), timeout);
  await sleep(150);   // METADATA_RATE_LIMIT
  return c.allLines.slice(from);
}

/** What a GET of @a key of @a chan answers @a c: "<vis> :<value>", '766',
 * or the lines. */
async function get(c: RawSocketClient, chan: string, key: string): Promise<string> {
  const l = await ex(c, `METADATA ${chan} GET ${key}`);
  for (const x of l) {
    const m = x.match(/ 761 \S+ (\S+) (\S+) (\S+) :(.*)$/);
    if (m && m[1].toLowerCase() === chan.toLowerCase() && m[2] === key) return `${m[3]} :${m[4]}`;
  }
  if (l.some(x => new RegExp(` 766 \\S+ ${escRe(chan)} ${escRe(key)}( |$)`, 'i').test(x))) return '766';
  return `?? ${l.join(' | ')}`;
}

async function setOk(c: RawSocketClient, chan: string, rest: string): Promise<void> {
  const l = await ex(c, `METADATA ${chan} SET ${rest}`);
  expect(l.some(x => / 761 /.test(x)), `SET ${chan} ${rest}: ${l.join(' | ')}`).toBe(true);
}

async function join(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
  await w.c.waitForNumeric('366', 10000).catch(() => undefined);
}

/** A metadata-aware client on the leaf. */
async function leafClient(prefix = 'rib'): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createClientOnServer(SECONDARY_SERVER);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(CAPS);
  expect(r.nak, 'CAP REQ (leaf)').toEqual([]);
  c.capEnd();
  const nick = uniqueNick(prefix).slice(0, 15);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await sleep(1000);   // welcome traffic
  return { c, nick };
}

/** The fake leaf's server MODE on @a chan, and the MODE it causes seen by
 * each of @a members (a member of the channel on the server it is on). */
async function serverMode(chan: string, modes: string, ts: number,
  members: Array<{ c: RawSocketClient }>): Promise<void> {
  const marks = members.map(m => m.c.allLines.length);
  fake!.send(`${fake!.numeric} M ${chan} ${modes} ${ts}`);
  await fake!.roundTrip();
  const re = new RegExp(` MODE ${escRe(chan)} :?${escRe(modes)}( |$)`, 'i');
  await Promise.all(members.map((m, i) => (async () => {
    const deadline = Date.now() + 10000;
    while (!m.c.allLines.slice(marks[i]).some(l => re.test(l))) {
      if (Date.now() > deadline) throw new Error(`no MODE ${chan} ${modes} seen: ${m.c.allLines.slice(marks[i]).join(' | ')}`);
      await sleep(100);
    }
  })()));
}

/** Wipe @a chan's stored rows on every fork server, whatever the channel's
 * state: the fake leaf's +R then -R at the channel's current timestamp (a
 * -R flip wipes the store; the +R makes sure there is one to flip).  A
 * channel that no longer exists is first re-created by @a w's JOIN.
 * Nothing can be done once the fake leaf's link is gone. */
async function wipeStored(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  if (!fake?.alive) return;
  let ts = await channelTs(w.c, chan);
  if (ts === null) {
    await join(w, chan);
    ts = await channelTs(w.c, chan);
    if (ts === null) return;
  }
  fake.send(`${fake.numeric} M ${chan} +R ${ts}`);
  await fake.roundTrip();
  fake.send(`${fake.numeric} M ${chan} -R ${ts}`);
  await fake.roundTrip();
  await sleep(500);
}

type Who = { c: RawSocketClient; nick: string };

/** A registration taken back after users re-created its channel: A
 * creates @a chan (T1), the fake leaf marks it +R at T1, A sets each of
 * @a stored (`[key, value]`, or `[key, value, 'private']`); everybody
 * leaves (403: destroyed, its stored rows stay); 2 s; A re-creates it
 * (T2 > T1, not +R) and B, subscribed to @a subs, joins it from the leaf;
 * with @a withChanop, so does C, subscribed to @a subs, and A ops C.  The
 * store is wiped again by the case's cleanup, pushed right after the first
 * +R. */
async function recreated(chan: string, stored: Array<[string, string, 'private'?]>, subs: string[],
  withChanop = false): Promise<{ A: Who; B: Who; C: Who | null; t1: number }> {
  const A = await hubClient(cleanup, 'ria', CAPS);
  await join(A, chan);
  const t1 = await channelTs(A.c, chan);
  expect(t1, `precondition: ${chan} exists (329)`).not.toBeNull();
  await serverMode(chan, '+R', t1!, [A]);
  cleanup.push(() => wipeStored(A, chan));
  for (const [k, v, vis] of stored) {
    await setOk(A.c, chan, vis ? `${k} ${vis} :${v}` : `${k} :${v}`);
    expect(await get(A.c, chan, k), `precondition: ${k} is set`).toBe(`${vis ?? '*'} :${v}`);
  }

  // Everybody leaves: the channel is destroyed, its stored rows stay.
  await ex(A.c, `PART ${chan}`);
  await sleep(1000);
  expect(await channelTs(A.c, chan), `precondition: ${chan} is gone (403)`).toBeNull();
  await sleep(2000);

  // Re-created at T2, not +R.
  const B = await leafClient();
  await join(A, chan);
  for (const k of subs) await ex(B.c, `METADATA * SUB ${k}`);
  await join(B, chan);
  let C: Who | null = null;
  if (withChanop) {
    C = await leafClient('ric');
    for (const k of subs) await ex(C.c, `METADATA * SUB ${k}`);
    await join(C, chan);
    // The hub must have C's JOIN before A can op it.
    await A.c.waitForLine(new RegExp(`:${escRe(C.nick)}!\\S+ JOIN :?${escRe(chan)}`, 'i'), 15000);
    A.c.send(`MODE ${chan} +o ${C.nick}`);
    await C.c.waitForLine(new RegExp(` MODE ${escRe(chan)} \\+o ${escRe(C.nick)}`, 'i'), 15000);
  }
  const t2 = await channelTs(A.c, chan);
  expect(t2, `precondition: ${chan} re-created later than ${t1}`).toBeGreaterThan(t1!);
  return { A, B, C, t1: t1! };
}

/** Whether @a lines hold the METADATA line telling of @a key of @a chan:
 * `rest` is ` * :<value>` for a value, ` *` for an unset. */
const told = (lines: string[], chan: string, key: string, rest: string): boolean =>
  lines.some(l => new RegExp(` METADATA ${escRe(chan)} ${escRe(key)}${escRe(rest)}$`, 'i').test(l));

/** Every METADATA line of @a lines telling of @a key of @a chan, as
 * "<visibility> :<value>" (an unset: "<visibility>"), in order. */
const notes = (lines: string[], chan: string, key: string): string[] => lines
  .map(l => l.match(new RegExp(` METADATA ${escRe(chan)} ${escRe(key)} (\\S+)(?: :(.*))?$`, 'i')))
  .filter((m): m is RegExpMatchArray => m !== null)
  .map(m => (m[2] === undefined ? m[1] : `${m[1]} :${m[2]}`));

/** The keys a LIST of @a chan shows @a c; fails unless the LIST was
 * answered (its metadata batch, no FAIL). */
async function listKeys(c: RawSocketClient, chan: string): Promise<string[]> {
  const l = await ex(c, `METADATA ${chan} LIST`);
  expect(l.some(x => / BATCH \+\S+ metadata( |$)/i.test(x)) && !l.some(x => / FAIL /.test(x)),
    `LIST ${chan} answered: ${l.join(' | ')}`).toBe(true);
  return l.map(x => x.match(/ 761 \S+ \S+ (\S+) /)?.[1]).filter((k): k is string => !!k);
}

describe('a server MODE that re-dates a channel and sets +R', () => {
  it("a key set in the re-created channel is gone and the registration's stored key is back", async (ctx) => {
    if (!leafUp) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = `#rdmd-${uniqueId()}`;
    const { A, B, t1 } = await recreated(chan, [['k1', 'reg']], ['k1', 'k2']);

    // The chanop of the re-created channel sets interim keys.
    await setOk(A.c, chan, 'k1 :interim');
    await setOk(A.c, chan, 'k2 :interim2');
    await sleep(1000);
    expect(await get(B.c, chan, 'k2'), 'precondition: the leaf has k2').toBe('* :interim2');

    // Taken back: the registration's timestamp and +R.
    const bMark = B.c.allLines.length;
    await serverMode(chan, '+R', t1, [A, B]);
    await sleep(1000);

    const bSince = B.c.allLines.slice(bMark);
    const seen = {
      k1Hub: await get(A.c, chan, 'k1'),
      k1Leaf: await get(B.c, chan, 'k1'),
      k2Hub: await get(A.c, chan, 'k2'),
      k2Leaf: await get(B.c, chan, 'k2'),
      bToldK1Reg: told(bSince, chan, 'k1', ' * :reg'),
      bToldK1Unset: told(bSince, chan, 'k1', ' *'),
      bToldK2Unset: told(bSince, chan, 'k2', ' *'),
      ts: await channelTs(A.c, chan),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      k1Hub: '* :reg',
      k1Leaf: '* :reg',
      k2Hub: '766',
      k2Leaf: '766',
      bToldK1Reg: true,
      bToldK1Unset: false,
      bToldK2Unset: true,
      ts: t1,
    });
  }, 120_000);

  it('a key only the registration has is announced with its value when the channel is taken back', async (ctx) => {
    if (!leafUp) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = `#rdmd-${uniqueId()}`;
    const { A, B, t1 } = await recreated(chan, [['k3', 'regonly']], ['k3']);
    // LIST shows what the channel holds in memory (a GET falls back to the
    // stored rows of its name only while the channel is +R, and the
    // re-created one is not).
    expect(await listKeys(B.c, chan), 'precondition: the re-created channel holds no k3').not.toContain('k3');

    const bMark = B.c.allLines.length;
    await serverMode(chan, '+R', t1, [A, B]);
    await sleep(1000);

    const bSince = B.c.allLines.slice(bMark);
    const seen = {
      bToldK3: told(bSince, chan, 'k3', ' * :regonly'),
      k3Leaf: await get(B.c, chan, 'k3'),
      k3Hub: await get(A.c, chan, 'k3'),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      bToldK3: true,
      k3Leaf: '* :regonly',
      k3Hub: '* :regonly',
    });
  }, 120_000);

  it('a private key the registration holds is told to a chanop at the take-back, not to a plain member', async (ctx) => {
    if (!leafUp) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = `#rdmd-${uniqueId()}`;
    const val = `regp-${uniqueId()}`;
    const { A, B, C, t1 } = await recreated(chan, [['kp', val, 'private']], ['kp'], true);
    expect(await listKeys(C!.c, chan), 'precondition: the re-created channel holds no kp').not.toContain('kp');

    const bMark = B.c.allLines.length, cMark = C!.c.allLines.length;
    await serverMode(chan, '+R', t1, [A, B, C!]);
    await sleep(1000);

    const bSince = B.c.allLines.slice(bMark), cSince = C!.c.allLines.slice(cMark);
    const seen = {
      cTold: notes(cSince, chan, 'kp'),
      bTold: notes(bSince, chan, 'kp'),
      bSawValue: bSince.some(l => l.includes(val)),
      kpChanop: await get(C!.c, chan, 'kp'),
      kpMember: await get(B.c, chan, 'kp'),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      cTold: [`private :${val}`],
      bTold: [],
      bSawValue: false,
      kpChanop: `private :${val}`,
      kpMember: '766',
    });
  }, 120_000);

  it('a public interim key the registration holds as private: the chanop is told the value, the plain member the unset', async (ctx) => {
    if (!leafUp) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = `#rdmd-${uniqueId()}`;
    const val = `regq-${uniqueId()}`;
    const { A, B, C, t1 } = await recreated(chan, [['kq', val, 'private']], ['kq'], true);

    // The re-created channel's chanop sets kq public; both are told it.
    await setOk(A.c, chan, 'kq :interimq');
    for (const [who, w] of [['plain member', B], ['chanop', C!]] as const)
      expect(await w.c.waitForLine(new RegExp(` METADATA ${escRe(chan)} kq \\* :interimq$`, 'i'), 10000)
        .then(() => true, () => false), `precondition: the ${who} is told the public value`).toBe(true);

    const bMark = B.c.allLines.length, cMark = C!.c.allLines.length;
    await serverMode(chan, '+R', t1, [A, B, C!]);
    await sleep(1000);

    const bSince = B.c.allLines.slice(bMark), cSince = C!.c.allLines.slice(cMark);
    const seen = {
      cTold: notes(cSince, chan, 'kq'),
      bTold: notes(bSince, chan, 'kq'),
      bSawValue: bSince.some(l => l.includes(val)),
      kqChanop: await get(C!.c, chan, 'kq'),
      kqMember: await get(B.c, chan, 'kq'),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      cTold: [`private :${val}`],
      bTold: ['*'],
      bSawValue: false,
      kqChanop: `private :${val}`,
      kqMember: '766',
    });
  }, 120_000);

  it("a private interim key replaced by the registration's private value is told to the chanop", async (ctx) => {
    if (!leafUp) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = `#rdmd-${uniqueId()}`;
    const val = `regr-${uniqueId()}`;
    const { A, B, C, t1 } = await recreated(chan, [['kr', val, 'private']], ['kr'], true);

    // The re-created channel's chanop sets kr private; the chanop is told.
    await setOk(A.c, chan, 'kr private :interimr');
    expect(await C!.c.waitForLine(new RegExp(` METADATA ${escRe(chan)} kr private :interimr$`, 'i'), 10000)
      .then(() => true, () => false), 'precondition: the chanop is told the interim private value').toBe(true);

    const bMark = B.c.allLines.length, cMark = C!.c.allLines.length;
    await serverMode(chan, '+R', t1, [A, B, C!]);
    await sleep(1000);

    const bSince = B.c.allLines.slice(bMark), cSince = C!.c.allLines.slice(cMark);
    const seen = {
      cTold: notes(cSince, chan, 'kr'),
      bTold: notes(bSince, chan, 'kr'),
      bSawValue: bSince.some(l => l.includes(val)),
      krChanop: await get(C!.c, chan, 'kr'),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      cTold: [`private :${val}`],
      bTold: [],
      bSawValue: false,
      krChanop: `private :${val}`,
    });
  }, 120_000);

  it('a re-date that does not set +R keeps the keys', async () => {
    const chan = `#rdmd-${uniqueId()}`;
    const A = await hubClient(cleanup, 'ria', CAPS);
    await join(A, chan);
    const t = await channelTs(A.c, chan);
    expect(t, `precondition: ${chan} exists (329)`).not.toBeNull();
    await setOk(A.c, chan, 'k :v');
    await serverMode(chan, '+m', t! - 10, [A]);
    expect(await channelTs(A.c, chan), 'the channel was re-dated').toBe(t! - 10);
    expect(await get(A.c, chan, 'k')).toBe('* :v');
  }, 60_000);

  it("+R at the channel's own timestamp keeps the keys set before it", async () => {
    const chan = `#rdmd-${uniqueId()}`;
    const A = await hubClient(cleanup, 'ria', CAPS);
    await join(A, chan);
    cleanup.push(() => wipeStored(A, chan));
    const t = await channelTs(A.c, chan);
    expect(t, `precondition: ${chan} exists (329)`).not.toBeNull();
    await setOk(A.c, chan, 'k :v');
    await serverMode(chan, '+R', t!, [A]);
    expect(await channelTs(A.c, chan), 'the timestamp is unchanged').toBe(t);
    expect(await get(A.c, chan, 'k')).toBe('* :v');
  }, 60_000);
});
