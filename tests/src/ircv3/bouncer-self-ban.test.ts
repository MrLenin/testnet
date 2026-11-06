import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  IRC_OPER,
  getTestAccount,
  releaseTestAccount,
  resetPoolAccount,
  uniqueNick,
  uniqueId,
  createSaslBouncerClient,
  bouncerEnableHold,
  runCheck,
  ircOper,
  whoisServer,
  restoreLinks,
  LEAF_NAME,
  SLOT_NAME,
  type CheckBouncerState,
} from '../helpers/index.js';
import { isRunning } from '../helpers/bed-control.js';
import { leafAddress } from '../helpers/webhook-post';

/**
 * An oper's own ban matches the oper, and a bouncer session after it: the
 * server survives (race survey #8 audit, 2026-11-06).
 *
 * The ban loops -- do_gline() and do_zline() (highest descriptor first)
 * and rehash()'s K-line pass (lowest first) -- call bounce_forced_exit()
 * with the connection being handled before each exit, so that a session's
 * end does not exit it mid-command.  When the oper's own G-line (or the
 * K-line its own REHASH loads) matched the oper, the loop exited it and
 * then handed the freed connection to bounce_forced_exit() for every
 * later match; for a session primary of ours (or a device whose primary
 * is ours) that reads it (MyConnect) -- a NULL dereference, SIGSEGV.  The
 * loops now pass no connection once it has gone.
 *
 * Each case, on the leaf: two logins of two accounts, each the primary of
 * a session of its own (hold on), with one unique ident and one unique
 * realname, so the ban matches the two of them and nothing else on the
 * bed (every bed client shares the docker gateway's IP).  An oper's TRACE
 * lists the leaf's connections in descriptor order; the one the loop
 * reaches first is the oper O, the other the session V the loop reaches
 * after O has gone.  After the ban: both closed with an ERROR naming it,
 * the leaf up and serving, neither session nor nick left on the leaf or
 * the hub.
 *
 *  - G-line: the bed's Opers class grants no G-line privilege, so a
 *    temporary local oper block with local_gline (random password, the
 *    bed opers' host mask) goes into the leaf's include
 *    (gitsync/gitsync.conf, as bouncer-member-end-carry's Kill block
 *    does), and a bed oper REHASHes it in.  O opers with it and sets a
 *    LOCAL G-line on the leaf for `*<ident>@<ip>`, 2 minutes; R, a third
 *    client with another ident, removes it after.
 *  - REHASH: a Kill block for the realname goes into the same include, and
 *    O (a bed oper) REHASHes.
 *
 * A build without the fix crashes the leaf in either case: bring it back
 * (`docker start nefarious2`, let valgrind settle, CONNECT it from the
 * hub) before anything else runs.
 *
 * The include is not ours.  It lives on the gitsync_data volume, which
 * every fork container mounts, and it is the hub's GITSYNC_CONF_FILE
 * (data/ircd.conf: GITSYNC_ENABLE TRUE; a sync rewrites it and rehashes
 * the hub).  So a case appends its block between marker lines to whatever
 * the include holds, and afterwards takes out only that region, which
 * leaves the include as it was (or as a sync left it meanwhile).  It then
 * REHASHes the leaf, and REHASHes the hub too if STATS o / STATS k show
 * the hub loaded the block (a sync or another REHASH in between).  A
 * region a dead run left behind is taken out the same way in beforeAll.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const LEAF = leafAddress();
const LEAF_CONTAINER = 'nefarious2';
const LEAF_INCLUDE = '/home/nefarious/ircd/gitsync/gitsync.conf';

/** Opens with a newline, so taking the region out restores the text before it byte for byte. */
const MARK_BEGIN = '\n# bouncer-self-ban begin\n';
const MARK_END = '# bouncer-self-ban end\n';

/** The include's text, as the leaf sees it (the volume is shared). */
function readInclude(): string {
  return execFileSync('docker', ['exec', LEAF_CONTAINER, 'cat', LEAF_INCLUDE], { encoding: 'utf8' });
}

/** Write `text` as the include, byte for byte. */
function writeInclude(text: string): void {
  execFileSync('docker', ['exec', LEAF_CONTAINER, 'sh', '-c', `printf '%s' "$1" > ${LEAF_INCLUDE}`, 'sh', text],
    { encoding: 'utf8' });
}

/** `text` without our marked regions, and the regions taken out. */
function withoutOurs(text: string): { rest: string; regions: string[] } {
  const regions: string[] = [];
  let rest = text;
  for (;;) {
    const b = rest.indexOf(MARK_BEGIN);
    if (b < 0) break;
    const e = rest.indexOf(MARK_END, b);
    const end = e < 0 ? rest.length : e + MARK_END.length;
    regions.push(rest.slice(b, end));
    rest = rest.slice(0, b) + rest.slice(end);
  }
  return { rest, regions };
}

/** Append `block` to the include in a marked region; the include's text before it. */
function addOurs(block: string): string {
  const before = readInclude();
  writeInclude(before + MARK_BEGIN + block + MARK_END);
  return before;
}

/** Take our regions out of the include; the oper names and realnames they carried. */
function dropOurs(): { opers: string[]; realnames: string[] } {
  const { rest, regions } = withoutOurs(readInclude());
  if (!regions.length) return { opers: [], realnames: [] };
  writeInclude(rest);
  const all = regions.join('');
  return {
    opers: [...all.matchAll(/Operator \{ name = "([^"]+)"/g)].map(m => m[1]),
    realnames: [...all.matchAll(/Kill \{ realname = "([^"]+)"/g)].map(m => m[1]),
  };
}

/** Whether `op`'s server lists any of `opers` (STATS o) or `realnames` (STATS k). */
async function holdsOurs(op: RawSocketClient, opers: string[], realnames: string[]): Promise<boolean> {
  let hit = false;
  for (const [letter, names] of [['o', opers], ['k', realnames]] as const) {
    if (!names.length) continue;
    op.clearRawBuffer();
    const start = op.allLines.length;
    op.send(`STATS ${letter}`);
    await op.waitForLine(/ 219 /, 10_000);
    hit ||= op.allLines.slice(start).some(l => / (243|216) /.test(l) && names.some(n => l.includes(n)));
  }
  op.clearRawBuffer();
  return hit;
}

/** REHASH the server `op` is on; wait for its 382. */
async function rehash(op: RawSocketClient): Promise<void> {
  op.clearRawBuffer();
  op.send('REHASH');
  await op.waitForLine(/ 382 /, 10_000);
  op.clearRawBuffer();
}

/** After our region left the include: the leaf reads it again; the hub only if it loaded the region. */
async function forgetOurs(found: { opers: string[]; realnames: string[] }): Promise<void> {
  const lop = await ircOper(LEAF.host, LEAF.port);
  try { await rehash(lop); } finally { lop.send('QUIT'); lop.close(); }
  if (!found.opers.length && !found.realnames.length) return;
  const hop = await ircOper(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  try {
    if (await holdsOurs(hop, found.opers, found.realnames)) {
      await rehash(hop);
      if (await holdsOurs(hop, found.opers, found.realnames))
        console.warn(`the hub still holds a bouncer-self-ban block after its REHASH: ${[...found.opers, ...found.realnames].join(' ')}`);
    }
  } finally {
    hop.send('QUIT'); hop.close();
  }
}

const closed = (c: RawSocketClient): boolean =>
  (c as unknown as { socketClosed: boolean }).socketClosed;

async function allClosed(cs: RawSocketClient[], ms: number): Promise<RawSocketClient[]> {
  const end = Date.now() + ms;
  while (Date.now() < end && cs.some(c => !closed(c))) await sleep(200);
  return cs.filter(c => !closed(c));
}

/** A fresh plain client on the leaf registers and answers a PING. */
async function leafServes(): Promise<boolean> {
  let c: RawSocketClient | null = null;
  try {
    c = await createRawSocketClient(LEAF.host, LEAF.port);
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('sbv'));
    await c.waitForNumeric('001', 30_000);
    await sleep(300);
    const token = `sbv${Date.now()}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG.*${token}`), 10_000);
    return true;
  } catch {
    return false;
  } finally {
    try { c?.send('QUIT'); c?.close(); } catch { /* */ }
  }
}

async function checkOrNull(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH|no-match|292/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** The nicks of `op`'s server's local connections, in descriptor order (TRACE, 204/205). */
async function traceOrder(op: RawSocketClient): Promise<string[]> {
  op.clearRawBuffer();
  const start = op.allLines.length;
  op.send('TRACE');
  await op.waitForLine(/ 262 /, 10_000);
  const nicks: string[] = [];
  for (const line of op.allLines.slice(start)) {
    const m = / 20[45] \S+ (?:Oper|User) \S+ ([^[\s]+)\[/.exec(line);
    if (m) nicks.push(m[1]);
  }
  op.clearRawBuffer();
  return nicks;
}

/** The IP `op`'s server sees for local client `nick` (WHOIS 338, its 4th parameter). */
async function actualIp(op: RawSocketClient, nick: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`WHOIS ${nick} ${nick}`);
  const m = await op.waitForParsedLine(x => x.command === '338', 8000);
  op.clearRawBuffer();
  return m.params[3] ?? '';
}

/** The ERROR line `c` got after line `mark`, or '' if none. */
function errorAfter(c: RawSocketClient, mark: number): string {
  return c.allLines.slice(mark).find(l => /^ERROR /.test(l)) ?? '';
}

describe('Bouncer: an oper\'s own ban matches it, and a session after it (race survey #8 audit)', () => {
  const clients: RawSocketClient[] = [];
  const accounts: { account: string; password: string; fromPool: boolean }[] = [];
  const nicks: string[] = [];
  /** A local G-line on the leaf still to remove: its mask and the temporary oper block's credentials. */
  let gline: { mask: string; oper: string; password: string } | null = null;
  /** What our region carried, while it is in the include. */
  let ours: { opers: string[]; realnames: string[] } | null = null;

  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  beforeAll(async () => {
    // A run that died mid-case may have left its region in the include.
    try {
      const found = dropOurs();
      if (found.opers.length || found.realnames.length) await forgetOurs(found);
    } catch (err) {
      console.warn(`could not check the include for a stale bouncer-self-ban region: ${(err as Error).message}`);
    }
  }, 60_000);

  afterEach(async () => {
    // The G-line first, while the include still holds the oper block that may remove it.
    if (gline) {
      try {
        const r = await createRawSocketClient(LEAF.host, LEAF.port);
        await r.capLs();
        r.capEnd();
        r.register(uniqueNick('sbr'));
        await r.waitForNumeric('001', 15_000);
        await sleep(300);
        r.send(`OPER ${gline.oper} ${gline.password}`);
        await r.waitForNumeric('381', 5000);
        r.send(`GLINE -${gline.mask} ${LEAF_NAME} 120 :bouncer-self-ban cleanup`);
        await sleep(1000);
        r.send('QUIT'); r.close();
      } catch (err) {
        console.warn(`could not remove the leaf's G-line ${gline.mask} (it expires in 2 minutes): ${(err as Error).message}`);
      }
      gline = null;
    }
    if (ours) {
      try {
        const found = dropOurs();
        await forgetOurs({ opers: [...new Set([...ours.opers, ...found.opers])],
          realnames: [...new Set([...ours.realnames, ...found.realnames])] });
      } catch (err) {
        console.warn(`could not take the bouncer-self-ban region out of the include: ${(err as Error).message}`);
      }
      ours = null;
    }
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
    await sleep(1000);
    for (const w of [PRIMARY_SERVER, LEAF]) {
      if (!nicks.length) break;
      try {
        const op = await ircOper(w.host, w.port);
        for (const n of nicks) {
          if (await whoisServer(op, n)) { op.send(`KILL ${n} :bouncer-self-ban cleanup`); await sleep(300); }
        }
        op.send('QUIT'); op.close();
      } catch { /* server down */ }
    }
    nicks.length = 0;
    for (const a of accounts) {
      await resetPoolAccount(a.account, a.password);
      if (a.fromPool) releaseTestAccount(a.account);
    }
    accounts.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }, 180_000);

  /** Two session primaries on the leaf (two accounts, hold on), sharing `ident` and `gecos`. */
  async function twoSessions(ident: string, gecos: string): Promise<{ nick: string; client: RawSocketClient }[]> {
    const out: { nick: string; client: RawSocketClient }[] = [];
    for (let i = 0; i < 2; i++) {
      const acc = await getTestAccount();
      accounts.push(acc);
      const nick = uniqueNick('sbm');
      nicks.push(nick);
      const r = await createSaslBouncerClient(acc.account, acc.password,
        { nick, host: LEAF.host, port: LEAF.port, user: ident, realname: gecos });
      track(r.client);
      expect(r.nick, 'a fresh login under its own nick (no leftover ghost)').toBe(nick);
      expect(await bouncerEnableHold(r.client), 'hold on: a session of its own').toBe(true);
      out.push({ nick, client: r.client });
    }
    return out;
  }

  /** Which of the two the ban loop reaches first (`first`) and which after (`after`). */
  async function byDescriptor(
    op: RawSocketClient,
    members: { nick: string; client: RawSocketClient }[],
    highestFirst: boolean,
  ): Promise<{ first: { nick: string; client: RawSocketClient }; after: { nick: string; client: RawSocketClient } }> {
    const order = await traceOrder(op);
    const pos = members.map(m => order.findIndex(n => n.toLowerCase() === m.nick.toLowerCase()));
    expect(pos.every(p => p >= 0), `TRACE lists both members (${order.join(' ')})`).toBe(true);
    const [lo, hi] = pos[0] < pos[1] ? [members[0], members[1]] : [members[1], members[0]];
    return highestFirst ? { first: hi, after: lo } : { first: lo, after: hi };
  }

  /** Both closed with an ERROR naming `ban`; the leaf up and serving; no session or nick left. */
  async function survivedAndEnded(
    o: { nick: string; client: RawSocketClient }, oMark: number,
    v: { nick: string; client: RawSocketClient }, vMark: number,
    ban: RegExp,
  ): Promise<void> {
    expect(await allClosed([o.client, v.client], 10_000), 'the oper and the session after it both closed').toEqual([]);
    expect(errorAfter(o.client, oMark), 'the oper was banned by its own ban').toMatch(ban);
    expect(errorAfter(v.client, vMark), 'the session after it was banned too').toMatch(ban);

    await sleep(1500);
    expect(isRunning(LEAF_CONTAINER), 'the leaf container is running').toBe(true);
    expect(await leafServes(), 'the leaf serves').toBe(true);

    const lop = track(await ircOper(LEAF.host, LEAF.port));
    const hop = track(await ircOper(PRIMARY_SERVER.host, PRIMARY_SERVER.port));
    for (const n of [o.nick, v.nick]) {
      let onHub = await checkOrNull(hop, n);
      for (let i = 0; i < 10 && onHub; i++) { await sleep(500); onHub = await checkOrNull(hop, n); }
      expect(await checkOrNull(lop, n), `no session or nick ${n} on the leaf`).toBeNull();
      expect(onHub, `no session or nick ${n} on the hub`).toBeNull();
    }
  }

  it('an oper\'s own local G-line for its ident@IP matches it, then a session primary on a lower descriptor: the leaf survives', async () => {
    const ident = `sb${uniqueId().slice(0, 7)}`;
    const gecos = `self-ban ${ident}`;
    const operName = `sb${uniqueId().slice(0, 6)}`;
    const operPass = uniqueId() + uniqueId();
    const w = track(await ircOper(LEAF.host, LEAF.port));

    const members = await twoSessions(ident, gecos);
    // do_gline() walks the descriptors from the highest down: the oper is the later one.
    const { first: o, after: v } = await byDescriptor(w, members, true);

    // A local oper block that may G-line, for this case only.
    ours = { opers: [operName], realnames: [] };
    addOurs(`Operator { name = "${operName}"; host = "*@172.29.0.*"; password = "$PLAIN$${operPass}"; `
      + `class = "Opers"; local = yes; local_gline = yes; };\n`);
    w.clearRawBuffer();
    w.send('REHASH');
    await w.waitForLine(/ 382 /, 8000);

    // R removes the G-line afterwards (another ident: the G-line spares it).
    const r = track(await createRawSocketClient(LEAF.host, LEAF.port));
    await r.capLs();
    r.capEnd();
    r.register(uniqueNick('sbr'));
    await r.waitForNumeric('001', 15_000);
    await sleep(300);
    r.send(`OPER ${operName} ${operPass}`);
    await r.waitForNumeric('381', 5000);

    o.client.send(`OPER ${operName} ${operPass}`);
    await o.client.waitForNumeric('381', 5000);
    const ip = await actualIp(w, o.nick);
    expect(ip, `the IP the leaf sees for ${o.nick}`).toMatch(/^[0-9a-fA-F.:]+$/);
    const mask = `*${ident}@${ip}`;

    const oMark = o.client.allLines.length;
    const vMark = v.client.allLines.length;
    gline = { mask, oper: operName, password: operPass };
    o.client.send(`GLINE +${mask} ${LEAF_NAME} 120 :bouncer-self-ban`);
    await survivedAndEnded(o, oMark, v, vMark, /G-lined/);

    // Removed, and gone.
    r.clearRawBuffer();
    r.send(`GLINE -${mask} ${LEAF_NAME} 120 :bouncer-self-ban done`);
    await sleep(1000);
    r.clearRawBuffer();
    r.send(`GLINE ${mask}`);
    expect(await r.waitForLine(/ 521 /, 8000), 'the G-line is gone').toMatch(/No such gline/i);
    gline = null;
  }, 240_000);

  it('an oper\'s own REHASH loads a K-line that matches it, then a session primary on a higher descriptor: the leaf survives', async () => {
    const ident = `sb${uniqueId().slice(0, 7)}`;
    const gecos = `self-ban ${ident}`;
    const w = track(await ircOper(LEAF.host, LEAF.port));

    const members = await twoSessions(ident, gecos);
    // rehash() walks the descriptors from the lowest up: the oper is the earlier one.
    const { first: o, after: v } = await byDescriptor(w, members, false);

    o.client.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await o.client.waitForNumeric('381', 5000);

    ours = { opers: [], realnames: [gecos] };
    addOurs(`Kill { realname = "${gecos}"; reason = "bouncer-self-ban kline"; };\n`);
    const oMark = o.client.allLines.length;
    const vMark = v.client.allLines.length;
    o.client.send('REHASH');
    await survivedAndEnded(o, oMark, v, vMark, /K-lined/);
  }, 240_000);
});
