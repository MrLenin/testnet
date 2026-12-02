/**
 * A new channel registration starts with no stored metadata (owner,
 * 2026-12-02).
 *
 * The fork keeps a registered (+R) channel's metadata in each server's
 * store under the channel NAME: on -R every server wipes the name's rows,
 * on +R it loads them.  A registration dropped while the channel does not
 * exist on the ircd (X3's `MODE -R` names a channel the ircd no longer has
 * and is dropped) leaves the rows stored everywhere, and the next
 * registration of the name loaded them, private entries included.
 *
 * X3 now marks a channel on which a registration STARTS -- REGISTER, or a
 * registration MOVEd onto the name -- +R, -R, +R: three ordinary MODE
 * lines that a stock server between X3 and the fork relays, each fork
 * server running its own -R wipe.  The accepted cost: metadata set on the
 * channel before it was registered is gone after the registration.  Where
 * the same registration continues (a channel created again, an unsuspend)
 * X3 sends +R only and the stored metadata stays.
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the
 * hub.  The registrant of the X3-side cases is the services admin
 * (X3_ADMIN), also an IRC oper with security override (GOD ON): CSUSPEND
 * and the UNREGISTER of a suspended channel need it.  Reads of a private
 * channel key are made by a chanop or an oper, which read it on the fork
 * tip and on the visibility fix alike.  Every channel registered here is
 * unregistered again; GOD is turned off again; no KILL.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import {
  X3Client, PRIMARY_SERVER, SECONDARY_SERVER, createClientOnServer, RawSocketClient,
  isSecondaryServerAvailable, uniqueId, uniqueNick, getTestAccount, releaseTestAccount,
  X3_ADMIN, IRC_OPER, OPSERV_NICK,
} from '../helpers/index.js';

const X3 = 'X3';
const CAPS = ['batch', 'draft/metadata-2'];
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

/** The lines @a c receives in answer to @a line: everything up to the PONG
 * of a PING sent right behind it (a server answers in order). */
async function ex(c: RawSocketClient, line: string, timeout = 15000): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `rf${uniqueId()}`;
  c.send(line);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), timeout);
  await sleep(150);   // METADATA_RATE_LIMIT
  return c.allLines.slice(from);
}

/** X3's answer (NOTICEs) to @a cmd, fenced: a second command's answer
 * follows the first's, so nothing of this one comes later. */
async function x3(c: X3Client, cmd: string, service = X3): Promise<string[]> {
  const from = c.allLines.length;
  c.send(`PRIVMSG ${service} :${cmd}`);
  const tok = `rf${uniqueId()}`;
  c.send(`PRIVMSG ${service} :${tok}`);
  await c.waitForLine(new RegExp(`NOTICE \\S+ :.*${tok}`, 'i'), 30000);
  return c.allLines.slice(from).filter(l => / NOTICE /.test(l) && !l.includes(tok));
}

/** "<vis> :<value>" of @a key of @a chan in a 761, or null. */
function kv(lines: string[], chan: string, key: string): string | null {
  for (const l of lines) {
    const m = l.match(/ 761 \S+ (\S+) (\S+) (\S+) :(.*)$/);
    if (m && m[1].toLowerCase() === chan.toLowerCase() && m[2] === key) return `${m[3]} :${m[4]}`;
  }
  return null;
}
const is766 = (lines: string[], chan: string, key: string): boolean =>
  lines.some(l => new RegExp(` 766 \\S+ ${chan.replace(/[#]/g, '\\#')} ${key}( |$)`, 'i').test(l));

/** What a GET of @a key answers @a c: the 761 value, '766', or the lines. */
async function get(c: RawSocketClient, chan: string, key: string): Promise<string> {
  const l = await ex(c, `METADATA ${chan} GET ${key}`);
  const v = kv(l, chan, key);
  if (v) return v;
  if (is766(l, chan, key)) return '766';
  return `?? ${l.join(' | ')}`;
}

/** The keys a LIST of @a chan shows @a c. */
async function list(c: RawSocketClient, chan: string): Promise<string[]> {
  const l = await ex(c, `METADATA ${chan} LIST`);
  return l.map(x => x.match(/ 761 \S+ \S+ (\S+) /)?.[1]).filter((k): k is string => !!k);
}

async function setOk(c: RawSocketClient, chan: string, rest: string): Promise<void> {
  const l = await ex(c, `METADATA ${chan} SET ${rest}`);
  expect(l.some(x => / 761 /.test(x)), `SET ${chan} ${rest}: ${l.join(' | ')}`).toBe(true);
}

/** ` MODE <chan> ±R` lines in @a lines, as '+R' / '-R', in order. */
function rFlips(lines: string[], chan: string): string[] {
  const out: string[] = [];
  const re = new RegExp(` MODE ${chan.replace(/[#]/g, '\\#')} :?([+-]\\S+)`, 'i');
  for (const l of lines) {
    const m = l.match(re);
    if (!m) continue;
    let dir = '+';
    for (const ch of m[1]) {
      if (ch === '+' || ch === '-') dir = ch;
      else if (ch === 'R') out.push(`${dir}R`);
    }
  }
  return out;
}

/** A metadata-aware client on the hub; logged in to @a acct if given. */
async function client(prefix: string, acct?: { account: string; password: string }): Promise<{ c: X3Client; nick: string }> {
  const c = new X3Client();
  await c.connect(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(CAPS);
  expect(r.nak, 'CAP REQ').toEqual([]);
  c.capEnd();
  const nick = uniqueNick(prefix).slice(0, 15);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await sleep(1000);   // welcome traffic (host hiding, notices)
  if (acct) {
    const a = await c.auth(acct.account, acct.password, 20000);
    if (!a.success) expect((await c.checkAuth(15000)).authenticated, `login as ${acct.account}`).toBe(true);
  }
  return { c, nick };
}

/** The services admin: IRC oper, logged in, security override on. */
async function admin(): Promise<{ c: X3Client; nick: string }> {
  const w = await client('rfadm');
  w.c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await w.c.waitForNumeric('381', 20000);
  const a = await w.c.auth(X3_ADMIN.account, X3_ADMIN.password, 20000);
  if (!a.success) expect((await w.c.checkAuth(15000)).authenticated, 'admin login').toBe(true);
  const god = (await x3(w.c, 'GOD ON', OPSERV_NICK)).join('\n');
  expect(god, 'GOD ON').toMatch(/Security override has been enabled|already have security override enabled/);
  // Off again when the case is over -- after the case's unregistrations
  // (cleanups run last-pushed first), which a suspended channel needs it for.
  if (/has been enabled/.test(god)) cleanup.push(() => x3(w.c, 'GOD OFF', OPSERV_NICK));
  return w;
}

async function join(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
  await w.c.waitForNumeric('366', 10000).catch(() => undefined);
}

async function part(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  await ex(w.c, `PART ${chan}`);
}

/** REGISTER @a chan as @a w (a chanop in it); X3's JOIN and its first +R
 * have reached @a w when this returns, and anything X3 sent with them. */
async function register(w: { c: X3Client; nick: string }, chan: string): Promise<void> {
  const from = w.c.allLines.length;
  const ans = await x3(w.c, `REGISTER ${chan}`);
  const seen = w.c.allLines.slice(from);
  expect(seen.some(l => new RegExp(`(^|\\s):${X3}!\\S+ JOIN :?${chan.replace(/#/g, '\\#')}`, 'i').test(l)),
    `X3 joined ${chan}: ${ans.join(' | ')}`).toBe(true);
  expect(rFlips(seen, chan)[0], `X3 marked ${chan} +R`).toBe('+R');
}

/** UNREGISTER @a chan (an admin with GOD ON needs no confirmation; an
 * owner without it confirms with the code X3 gives). */
async function unregister(c: X3Client, chan: string): Promise<void> {
  const first = await x3(c, `UNREGISTER ${chan}`);
  const m = first.join('\n').match(/unregister\s+(\S+)\s+([0-9a-f]+)/i);
  if (m) await x3(c, `UNREGISTER ${m[1]} ${m[2]}`);
}

/** The ircd no longer has @a chan (MODE answers 403). */
async function gone(c: RawSocketClient, chan: string): Promise<boolean> {
  return (await ex(c, `MODE ${chan}`)).some(l => / 403 /.test(l));
}

let leafUp = false;
beforeAll(async () => { leafUp = await isSecondaryServerAvailable(); }, 20000);

/** Whether the leaf is linked to the hub: an oper's LINKS on the hub
 * names the server SECONDARY_SERVER answers as. */
async function leafLinked(oper: RawSocketClient): Promise<boolean> {
  if (!leafUp) return false;
  const o = await createClientOnServer(SECONDARY_SERVER);
  let name = '';
  try {
    o.register(uniqueNick('rfln').slice(0, 15));
    const w = await o.waitForNumeric('001', 15000);
    name = w.source?.full ?? w.source?.nick ?? '';
  } finally {
    try { o.send('QUIT'); } catch { /* */ }
    o.close();
  }
  if (!name) return false;
  return (await ex(oper, 'LINKS')).some(l => / 364 /.test(l) && l.split(' ').includes(name));
}

/** A metadata-aware IRC oper on the leaf. */
async function leafOper(): Promise<RawSocketClient> {
  const o = await createClientOnServer(SECONDARY_SERVER);
  cleanup.push(() => { try { o.send('QUIT'); } catch { /* */ } o.close(); });
  await o.capLs();
  await o.capReq(CAPS);
  o.capEnd();
  o.register(uniqueNick('rflf').slice(0, 15));
  await o.waitForNumeric('001', 15000);
  o.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await o.waitForNumeric('381', 20000);
  return o;
}

/** Leave @a chan's earlier registration's rows stored on every server
 * without the channel existing: @a A (the admin) registers it, sets a
 * public and a private key, suspends it (X3 leaves), parts (the channel
 * is destroyed) and unregisters it while it is gone -- X3's MODE -R
 * names a channel the ircd does not have and is dropped. */
async function staleRows(A: { c: X3Client; nick: string }, chan: string, pub: string, priv: string, tag: string): Promise<void> {
  let registered = false;
  cleanup.push(async () => { if (registered) await unregister(A.c, chan); });
  await join(A, chan);
  await register(A, chan);
  registered = true;
  await setOk(A.c, chan, `${pub} :A-open-${tag}`);
  await setOk(A.c, chan, `${priv} private :A-SECRET-${tag}`);
  expect(await get(A.c, chan, priv), 'precondition: the private key is set').toBe(`private :A-SECRET-${tag}`);
  const susp = await x3(A.c, `CSUSPEND ${chan} 1h metadata-registration-fresh`);
  expect(susp.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
  await sleep(500);
  await part(A, chan);
  await sleep(1000);
  expect(await gone(A.c, chan), `precondition: ${chan} no longer exists on the hub`).toBe(true);
  const unreg = await x3(A.c, `UNREGISTER ${chan}`);
  expect(unreg.join(' | '), 'UNREGISTER').toMatch(/has been unregistered/i);
  registered = false;
  await sleep(1000);
}

describe('A new channel registration starts without metadata stored under an earlier one', () => {
  it('a registration dropped while the channel was gone leaves no metadata to the next registrant (hub and leaf)', async (ctx) => {
    const tag = uniqueId();
    const chan = `#mdfr-${tag}`;
    const pub = `fr-pub-${tag}`, priv = `fr-priv-${tag}`;
    const A = await admin();
    if (!(await leafLinked(A.c))) {
      console.log('[skip] stale case: the leaf is not linked to the hub; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const acct = await getTestAccount();
    cleanup.push(() => releaseTestAccount(acct.account));
    const B = await client('rfb', acct);
    let registeredByB = false;
    cleanup.push(async () => { if (registeredByB) await unregister(B.c, chan); });

    await staleRows(A, chan, pub, priv, tag);

    // B creates the channel again and registers it.
    await join(B, chan);
    const from = B.c.allLines.length;
    await register(B, chan);
    registeredByB = true;
    await sleep(1500);
    const flips = rFlips(B.c.allLines.slice(from), chan);

    const bPub = await get(B.c, chan, pub);
    const bPriv = await get(B.c, chan, priv);
    const bList = await list(B.c, chan);
    const aPriv = await get(A.c, chan, priv);   // an oper, not a member
    const o = await leafOper();
    const leaf = [await get(o, chan, pub), await get(o, chan, priv)];
    const leafList = await list(o, chan);

    // One comparison, so a failure shows every answer.
    const got = { flips, bPub, bPriv, bList, aPriv, leaf, leafList };
    expect(got, 'X3\'s R flips at B\'s REGISTER; B\'s GET of A\'s public and private key; B\'s LIST; '
      + `an oper's GET of the private key (hub); an oper's GETs and LIST on the leaf: ${JSON.stringify(got)}`)
      .toEqual({
        flips: ['+R', '-R', '+R'], bPub: '766', bPriv: '766', bList: [], aPriv: '766',
        leaf: ['766', '766'], leafList: [],
      });
  }, 180000);

  it('at REGISTER a member sees X3 set +R, -R, +R; a key set before registering is gone, one set after is set', async () => {
    const tag = uniqueId();
    const chan = `#mdfr-${tag}`;
    const pre = `fr-pre-${tag}`, post = `fr-post-${tag}`;
    const A = await admin();
    let registered = false;
    cleanup.push(async () => { if (registered) await unregister(A.c, chan); });
    const M = await client('rfm');

    await join(A, chan);
    await join(M, chan);
    await setOk(A.c, chan, `${pre} :before-${tag}`);
    expect(await get(M.c, chan, pre), 'precondition: the key set before registering').toBe(`* :before-${tag}`);

    const from = M.c.allLines.length;
    await register(A, chan);
    registered = true;
    await sleep(800);
    const flips = rFlips(M.c.allLines.slice(from), chan);
    const xMode = M.c.allLines.slice(from).filter(l => rFlips([l], chan).length > 0);
    expect(flips, `the member's MODE lines: ${xMode.join(' | ')}`).toEqual(['+R', '-R', '+R']);
    expect(xMode.every(l => new RegExp(`(^|\\s):${X3}!\\S+ MODE `, 'i').test(l)), `each by ${X3}: ${xMode.join(' | ')}`).toBe(true);

    expect(await get(M.c, chan, pre), 'the key set before registering').toBe('766');
    await setOk(A.c, chan, `${post} :after-${tag}`);
    expect(await get(M.c, chan, post), 'a key set after registering').toBe(`* :after-${tag}`);
  }, 120000);

  it('the same registration continuing (channel created again, unsuspend) is marked +R only and keeps its stored keys', async () => {
    const tag = uniqueId();
    const chan = `#mdfr-${tag}`;
    const pub = `fr-keep-${tag}`, priv = `fr-keepp-${tag}`;
    const A = await admin();
    let registered = false;
    cleanup.push(async () => { if (registered) await unregister(A.c, chan); });

    await join(A, chan);
    await register(A, chan);
    registered = true;
    await sleep(800);
    await setOk(A.c, chan, `${pub} :kept-${tag}`);
    await setOk(A.c, chan, `${priv} private :KEPT-${tag}`);

    // Suspended, emptied: the channel is destroyed on the ircd; what is
    // left of its keys is what the servers stored.
    const susp = await x3(A.c, `CSUSPEND ${chan} 1h metadata-registration-fresh`);
    expect(susp.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
    await sleep(500);
    await part(A, chan);
    await sleep(1000);
    expect(await gone(A.c, chan), `precondition: ${chan} no longer exists on the hub`).toBe(true);

    // Created again by its first member: X3 puts +R back (handle_join).
    const from = A.c.allLines.length;
    await join(A, chan);
    await sleep(3000);
    const flipsJoin = rFlips(A.c.allLines.slice(from), chan);
    expect(flipsJoin, 'X3\'s marker on the channel created again').toEqual(['+R']);
    expect(await get(A.c, chan, pub), 'the stored public key after the channel was created again').toBe(`* :kept-${tag}`);
    expect(await get(A.c, chan, priv), 'the stored private key').toBe(`private :KEPT-${tag}`);

    // Unsuspended: X3 joins; no re-mark.
    const from2 = A.c.allLines.length;
    const uns = await x3(A.c, `CUNSUSPEND ${chan}`);
    expect(uns.join(' | '), 'CUNSUSPEND').toMatch(/restored/i);
    await sleep(2000);
    expect(rFlips(A.c.allLines.slice(from2), chan), 'X3\'s markers at unsuspend').toEqual([]);
    expect(await get(A.c, chan, pub), 'the public key after unsuspend').toBe(`* :kept-${tag}`);
    expect(await get(A.c, chan, priv), 'the private key after unsuspend').toBe(`private :KEPT-${tag}`);
  }, 120000);

  it('a registration MOVEd onto a name re-marks it (+R, -R, +R); a key set there before is gone', async () => {
    const tag = uniqueId();
    const src = `#mdfr-${tag}`;
    const dst = `#mdfr-${tag}-to`;
    const pre = `fr-mv-${tag}`;
    const A = await admin();
    let at: string | null = null;
    cleanup.push(async () => { if (at) await unregister(A.c, at); });
    const M = await client('rfmv');

    await join(A, src);
    await register(A, src);
    at = src;
    await join(A, dst);
    await join(M, dst);
    await setOk(A.c, dst, `${pre} :before-move-${tag}`);
    expect(await get(M.c, dst, pre), 'precondition: the key on the target').toBe(`* :before-move-${tag}`);

    const from = M.c.allLines.length;
    const mv = await x3(A.c, `MOVE ${src} ${dst}`);
    expect(mv.join(' | '), 'MOVE').toMatch(/has been moved/i);
    at = dst;
    await sleep(1500);
    const xMode = M.c.allLines.slice(from).filter(l => new RegExp(` MODE ${dst.replace(/#/g, '\\#')} `, 'i').test(l));
    expect(rFlips(xMode, dst), `the member's MODE lines on the target: ${xMode.join(' | ')}`).toEqual(['+R', '-R', '+R']);
    expect(await get(M.c, dst, pre), 'the key set on the target before the move').toBe('766');
    await part(A, src);
  }, 120000);

  it('a suspended registration MOVEd onto a name nobody is in owes its re-mark: the first join gets +R, -R, +R and no earlier keys', async () => {
    const tag = uniqueId();
    const src = `#mdfr-${tag}-s`;
    const dst = `#mdfr-${tag}`;
    const pub = `fr-owe-${tag}`, priv = `fr-owep-${tag}`;
    const A = await admin();
    let at: string | null = null;
    cleanup.push(async () => { if (at) await unregister(A.c, at); });
    const U = await client('rfu');

    await staleRows(A, dst, pub, priv, tag);

    // A suspended registration (X3 out of it) is moved onto the name,
    // which no server has: nothing can be marked there yet.
    await join(A, src);
    await register(A, src);
    at = src;
    const susp = await x3(A.c, `CSUSPEND ${src} 1h metadata-registration-fresh`);
    expect(susp.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
    expect(await gone(A.c, dst), `precondition: ${dst} does not exist`).toBe(true);
    const mv = await x3(A.c, `MOVE ${src} ${dst}`);
    expect(mv.join(' | '), 'MOVE').toMatch(/has been moved/i);
    at = dst;
    await part(A, src);
    await sleep(1000);
    expect(await gone(A.c, dst), `precondition: ${dst} still does not exist after the MOVE`).toBe(true);

    // Any user creates it: X3 marks it now.
    const from = U.c.allLines.length;
    await join(U, dst);
    await x3(U.c, 'rf-fence');   // X3 answered the JOIN before this
    await sleep(500);
    const lines = U.c.allLines.slice(from);
    const flips = rFlips(lines, dst);
    const uPub = await get(U.c, dst, pub);
    const uPriv = await get(U.c, dst, priv);   // U created it: a chanop
    const uList = await list(U.c, dst);
    const aPub = await get(A.c, dst, pub);     // an oper
    const aPriv = await get(A.c, dst, priv);
    const aList = await list(A.c, dst);
    const got = { flips, uPub, uPriv, uList, aPub, aPriv, aList };
    expect(got, `the first member's R lines, GETs and LIST; an oper's GETs and LIST: ${JSON.stringify(got)} `
      + `(R lines: ${lines.filter(l => rFlips([l], dst).length).join(' | ')})`)
      .toEqual({ flips: ['+R', '-R', '+R'], uPub: '766', uPriv: '766', uList: [], aPub: '766', aPriv: '766', aList: [] });
  }, 180000);

  it('control: a suspended registration MOVEd onto a fresh name nobody is in is marked registered at the first join', async () => {
    const tag = uniqueId();
    const src = `#mdfr-${tag}-s`;
    const dst = `#mdfr-${tag}`;
    const A = await admin();
    let at: string | null = null;
    cleanup.push(async () => { if (at) await unregister(A.c, at); });
    const U = await client('rfu');

    await join(A, src);
    await register(A, src);
    at = src;
    const susp = await x3(A.c, `CSUSPEND ${src} 1h metadata-registration-fresh`);
    expect(susp.join(' | '), 'CSUSPEND').toMatch(/suspended/i);
    const mv = await x3(A.c, `MOVE ${src} ${dst}`);
    expect(mv.join(' | '), 'MOVE').toMatch(/has been moved/i);
    at = dst;
    await part(A, src);

    const from = U.c.allLines.length;
    await join(U, dst);
    await x3(U.c, 'rf-fence');
    await sleep(500);
    const flips = rFlips(U.c.allLines.slice(from), dst);
    expect(flips[flips.length - 1], `X3's last R line at the first join: ${flips.join(' ')}`).toBe('+R');
    const modes = await ex(U.c, `MODE ${dst}`);
    expect(modes.join(' | '), 'the channel is +R').toMatch(/ 324 \S+ \S+ \+\S*R/);
    const uns = await x3(A.c, `CUNSUSPEND ${dst}`);
    expect(uns.join(' | '), 'CUNSUSPEND').toMatch(/restored/i);
  }, 120000);

  it('a registration MOVEd from a live channel onto a name nobody is in: the join of X3 creates it and the earlier keys are gone', async () => {
    const tag = uniqueId();
    const src = `#mdfr-${tag}-s`;
    const dst = `#mdfr-${tag}`;
    const pub = `fr-mvn-${tag}`, priv = `fr-mvnp-${tag}`;
    const A = await admin();
    let at: string | null = null;
    cleanup.push(async () => { if (at) await unregister(A.c, at); });

    await staleRows(A, dst, pub, priv, tag);
    await join(A, src);
    await register(A, src);
    at = src;
    const mv = await x3(A.c, `MOVE ${src} ${dst}`);
    expect(mv.join(' | '), 'MOVE').toMatch(/has been moved/i);
    at = dst;
    await part(A, src);
    await sleep(1000);
    // X3's join created it; A (an oper) joins and reads.
    await join(A, dst);
    const got = { aPub: await get(A.c, dst, pub), aPriv: await get(A.c, dst, priv), list: await list(A.c, dst) };
    expect(got, `an oper's GETs and LIST after the move: ${JSON.stringify(got)}`)
      .toEqual({ aPub: '766', aPriv: '766', list: [] });
  }, 180000);
});
