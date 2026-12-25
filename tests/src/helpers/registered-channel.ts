/**
 * Helpers for tests of a REGISTERED channel on the bed: ChanServ commands,
 * REGISTER / UNREGISTER as the services admin, the channel timestamp the
 * network holds, X3's own P10 numeric and a bot's, the lines X3 sent the
 * stock slot, and a BURST line read member by member.
 *
 * x3Cmd, hubClient, adminClient, registerChannel and unregisterChannel are
 * exported copies of the file-local helpers of
 * ircv3/metadata-registration-fresh.test.ts (that file is left as it is).
 */
import { expect } from 'vitest';
import {
  X3Client, PRIMARY_SERVER, uniqueId, uniqueNick, X3_ADMIN, IRC_OPER, OPSERV_NICK, RawSocketClient,
} from './index.js';
import { linkFakeServer } from './fake-server.js';
import { parsedServerLines } from './s2s-wire.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type Cleanup = Array<() => unknown>;

/** X3's answer (NOTICEs) to `cmd`, fenced: a second, unknown command's answer
 * follows the first's, so nothing of this one comes later. */
export async function x3Cmd(c: X3Client, cmd: string, service = 'X3'): Promise<string[]> {
  const from = c.allLines.length;
  c.send(`PRIVMSG ${service} :${cmd}`);
  const tok = `rf${uniqueId()}`;
  c.send(`PRIVMSG ${service} :${tok}`);
  await c.waitForLine(new RegExp(`NOTICE \\S+ :.*${tok}`, 'i'), 30000);
  return c.allLines.slice(from).filter((l) => / NOTICE /.test(l) && !l.includes(tok));
}

/** A client on the hub with `caps`; logged in to `acct` if given. Its close
 * is pushed on `cleanup`. */
export async function hubClient(
  cleanup: Cleanup,
  prefix: string,
  caps: string[],
  acct?: { account: string; password: string },
): Promise<{ c: X3Client; nick: string }> {
  const c = new X3Client();
  await c.connect(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(caps);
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

/** The services admin: IRC oper, logged in, security override on (turned off
 * again by `cleanup`, after the unregistrations pushed later). */
export async function adminClient(cleanup: Cleanup, caps: string[]): Promise<{ c: X3Client; nick: string }> {
  const w = await hubClient(cleanup, 'rfadm', caps);
  w.c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await w.c.waitForNumeric('381', 20000);
  const a = await w.c.auth(X3_ADMIN.account, X3_ADMIN.password, 20000);
  if (!a.success) expect((await w.c.checkAuth(15000)).authenticated, 'admin login').toBe(true);
  const god = (await x3Cmd(w.c, 'GOD ON', OPSERV_NICK)).join('\n');
  expect(god, 'GOD ON').toMatch(/Security override has been enabled|already have security override enabled/);
  if (/has been enabled/.test(god)) cleanup.push(() => x3Cmd(w.c, 'GOD OFF', OPSERV_NICK));
  return w;
}

/** The ` MODE <chan> ±R` flips in `lines`, as '+R' / '-R', in order. */
function rFlips(lines: string[], chan: string): string[] {
  const out: string[] = [];
  const re = new RegExp(` MODE ${escRe(chan)} :?([+-]\\S+)`, 'i');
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

/** REGISTER `chan` as `w` (a chanop in it); X3's JOIN and its first +R have
 * reached `w` when this returns. */
export async function registerChannel(w: { c: X3Client; nick: string }, chan: string): Promise<void> {
  const from = w.c.allLines.length;
  const ans = await x3Cmd(w.c, `REGISTER ${chan}`);
  const seen = w.c.allLines.slice(from);
  expect(seen.some((l) => new RegExp(`(^|\\s):X3!\\S+ JOIN :?${escRe(chan)}`, 'i').test(l)),
    `X3 joined ${chan}: ${ans.join(' | ')}`).toBe(true);
  expect(rFlips(seen, chan)[0], `X3 marked ${chan} +R`).toBe('+R');
}

/** UNREGISTER `chan` (an admin with GOD ON needs no confirmation; an owner
 * without it confirms with the code X3 gives). */
export async function unregisterChannel(c: X3Client, chan: string): Promise<void> {
  const first = await x3Cmd(c, `UNREGISTER ${chan}`);
  const m = first.join('\n').match(/unregister\s+(\S+)\s+([0-9a-f]+)/i);
  if (m) await x3Cmd(c, `UNREGISTER ${m[1]} ${m[2]}`);
}

/** The timestamp the network holds for `chan` (`MODE <chan>` -> the 329), or
 * null when the hub has no such channel (403). */
export async function channelTs(c: RawSocketClient, chan: string): Promise<number | null> {
  const from = c.allLines.length;
  const tok = `ts${uniqueId()}`;
  c.send(`MODE ${chan}`);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  const lines = c.allLines.slice(from);
  const re = new RegExp(` 329 \\S+ ${escRe(chan)} (\\d+)`, 'i');
  for (const l of lines) {
    const m = l.match(re);
    if (m) return Number(m[1]);
  }
  if (lines.some((l) => / 403 /.test(l))) return null;
  throw new Error(`MODE ${chan}: neither 329 nor 403: ${lines.join(' | ')}`);
}

/** `nick`'s status prefix in `chan` as NAMES shows it: '@', '%', '+' or ''. */
export async function nickPrefix(c: RawSocketClient, chan: string, nick: string): Promise<string> {
  const from = c.allLines.length;
  const tok = `nm${uniqueId()}`;
  c.send(`NAMES ${chan}`);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), 15000);
  const re = new RegExp(` 353 \\S+ [=*@] ${escRe(chan)} :(.*)$`, 'i');
  for (const l of c.allLines.slice(from)) {
    const m = l.match(re);
    if (!m) continue;
    for (const e of m[1].trim().split(/\s+/)) {
      // userhost-in-names or multi-prefix may add forms: strip to prefix + nick
      const mm = e.match(/^([~&@%+]*)([^!]+?)(?:!.*)?$/);
      if (mm && mm[2].toLowerCase() === nick.toLowerCase()) {
        const p = mm[1];
        return p.includes('@') ? '@' : p.includes('%') ? '%' : p.includes('+') ? '+' : p.slice(0, 1);
      }
    }
  }
  return '';
}

/** X3's P10 server numeric (two characters), from the `S x3.services` line of
 * the hub's burst to a fake leaf, which is linked and squit again. */
export async function x3ServerNumeric(): Promise<string> {
  const fake = await linkFakeServer({});
  try {
    for (const l of fake.lines) {
      const w = l.split(' ');
      if (w[1] === 'S' && w[2] === 'x3.services') return w[7].slice(0, 2);
    }
    throw new Error("x3.services is not in the hub's burst");
  } finally {
    await fake.squit();
  }
}

/** The P10 numeric of the bot `nick` (one of X3's), from the hub's burst to
 * a fake leaf, which is linked and squit again.  Not while a case's own
 * fake leaf is linked: this one has the same name and drops it. */
export async function botNumeric(nick: string): Promise<string> {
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

/** A BURST line, read: its timestamp, its mode word ('' when none), and the
 * status each member holds -- a member without a `:` suffix holds the
 * status of the one before it (P10). */
export function readBurst(line: string): { ts: number; modeWord: string; status: Map<string, string> } {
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

/** The lines X3 (server numeric `numeric`) sent the stock slot since
 * `sinceIso` that name `chan`, as the slot parsed them. */
export function x3Wire(numeric: string, chan: string, sinceIso: string): string[] {
  const want = chan.toLowerCase();
  return parsedServerLines('nefarious-upstream', sinceIso).filter((l) => {
    const first = l.split(' ')[0].replace(/^[:@]/, '');
    return first.startsWith(numeric) && l.toLowerCase().includes(want);
  });
}
