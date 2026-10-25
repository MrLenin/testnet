/**
 * Bed topology helpers (W3 series).
 *
 * The bed is the prod graph: the hub `nefarious` (F1), the leaf
 * `nefarious2` (F2) and the stock legacy slot `nefarious-upstream` (L),
 * with X3 behind the slot. The split/relink and slot-client mechanics
 * live in s2s-wire.ts (W1); this file gives them the names the W3 suites
 * use and adds the readers those suites need: which server WHOIS places a
 * nick on, which numeric X3 holds for a nick, and what a raw client was
 * told about its own nick.
 *
 * LINKS is only ever sent through s2s-wire (linkPresent / linkedServers),
 * which count the replies per client; never send LINKS here directly.
 */

import { createConnection } from 'node:net';
import {
  RawSocketClient,
  createClientOnServer,
  PRIMARY_SERVER,
  type IRCMessage,
} from './ircv3-client.js';
import { OPSERV_NICK, type X3Client } from './x3-client.js';
import {
  SLOT,
  createIrcOper,
  linkPresent,
  linkedServers,
  ensureLinked,
  splitAndHeal,
} from './s2s-wire.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The stock legacy slot's server name (upstream.fractalrealities.net). */
export const SLOT_NAME = SLOT.name;
/** The hub's server name. */
export const HUB_NAME = 'testnet.fractalrealities.net';
/** The slot's client port. */
export const SLOT_PORT = SLOT.port;

/** An IRC operator (OPER only, no AuthServ login) on `host`:`port`, the hub by default. */
export async function ircOper(
  host = PRIMARY_SERVER.host,
  port = PRIMARY_SERVER.port,
): Promise<RawSocketClient> {
  return createIrcOper({ host, port, name: `${host}:${port}` });
}

/**
 * Wait up to `ms` for `oper`'s LINKS to show `name` linked (`up`) or gone
 * (`!up`). An unanswered LINKS is asked again, never read as either.
 */
export async function waitLink(
  oper: RawSocketClient,
  name: string,
  up: boolean,
  ms: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const present = await linkPresent(oper, name, Math.min(3000, Math.max(1, deadline - Date.now())));
    if (present === up) return true;
  }
  return false;
}

/**
 * SQUIT `name` from `oper`'s server, wait for it to leave LINKS, run
 * `during`, then (always, in `finally`) CONNECT it back, wait for it to
 * return and settle 3 s. splitAndHeal() with the W3 settle.
 */
export async function acrossASplit(
  oper: RawSocketClient,
  name: string,
  during: () => Promise<void>,
): Promise<void> {
  await splitAndHeal(oper, name, during);
  await sleep(500); // splitAndHeal settles 2.5 s; the W3 suites expect 3 s
}

/**
 * Leave every server in `names` linked to the hub (CONNECT what LINKS
 * lacks). Never throws -- it runs in cleanup -- but warns about any name
 * still missing afterwards, or when it could not check.
 */
export async function restoreLinks(names: string[]): Promise<void> {
  let oper: RawSocketClient | null = null;
  try {
    oper = await ircOper();
    for (const name of names) await ensureLinked(oper, name);
    const now = await linkedServers(oper);
    const missing = names.filter(name => !now.has(name.toLowerCase()));
    if (missing.length > 0) {
      console.warn(`restoreLinks: still not linked to the hub: ${missing.join(', ')}`);
    }
  } catch (err) {
    console.warn(`restoreLinks: could not restore or check ${names.join(', ')}: ${(err as Error).message}`);
  } finally {
    if (oper) {
      try { oper.send('QUIT'); oper.close(); } catch { /* already gone */ }
    }
  }
}

/** Whether the slot's client port accepts a connection within 2 s. */
export async function slotUp(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = createConnection({ host: SLOT.host, port: SLOT.port });
    const done = (ok: boolean) => { sock.removeAllListeners(); sock.destroy(); resolve(ok); };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    setTimeout(() => done(false), 2000);
  });
}

/**
 * A plain client on the slot registered as exactly `nick` (no CAP REQ),
 * waiting up to 25 s for 001 (the slot is slow while it bursts), then
 * 300 ms for the welcome burst.
 */
export async function slotClient(nick: string): Promise<RawSocketClient> {
  const c = await createClientOnServer(SLOT);
  try {
    await c.capLs();
    c.capEnd();
    c.register(nick);
    await c.waitForNumeric('001', 25_000);
  } catch (err) {
    try { c.close(); } catch { /* */ }
    throw new Error(`the slot (${SLOT.host}:${SLOT.port}) did not register ${nick}: ${(err as Error).message}`);
  }
  await sleep(300);
  return c;
}

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The server WHOIS places `nick` on (312), or null when there is no such
 * nick (401). Reads only this request's reply: waits for its 318/401,
 * then looks at the lines that arrived after the request. Ask from an
 * oper (ircOper()): a non-oper on the hub or the slot is told
 * "*.network" (server names are hidden from non-opers).
 */
export async function whoisServer(c: RawSocketClient, nick: string): Promise<string | null> {
  c.clearRawBuffer();
  const start = c.allLines.length;
  c.send(`WHOIS ${nick}`);
  const end = await c.waitForLine(new RegExp(` (318|401) \\S+ ${reEscape(nick)} `, 'i'), 8000);
  if (/ 401 /.test(end)) return null;
  const row = new RegExp(` 312 \\S+ ${reEscape(nick)} (\\S+) `, 'i');
  for (const line of c.allLines.slice(start)) {
    const m = row.exec(line);
    if (m) return m[1];
  }
  return null;
}

/**
 * The numeric X3 holds for `nick` (`O3 WHOIS <nick>` → "Numnick : X"),
 * or null when X3 has no such user. `o3` must be an X3 oper
 * (createOperClient()). Throws when O3 does not answer either way.
 */
export async function x3Numnick(o3: X3Client, nick: string): Promise<string | null> {
  const lines = await o3.serviceCmd(OPSERV_NICK, `WHOIS ${nick}`);
  for (const line of lines) {
    const m = /Numnick\s*:\s*(\S+)/.exec(line);
    if (m) return m[1];
  }
  if (lines.some(line => /does not exist/.test(line))) return null;
  throw new Error(`O3 WHOIS ${nick} gave neither a numnick nor "does not exist": ${lines.join(' | ')}`);
}

/**
 * The P10 lines among `lines` (server lines as parsedServerLines() returns
 * them, tags included) that INTRODUCE `nick`: a server-sourced
 * `<YY> N <nick> <hops> <ts> ...`, not a user's nick change
 * (`<YYXXX> N <new> <ts>`).
 */
export function nickIntros(lines: string[], nick: string): string[] {
  const intro = new RegExp(`^(?:@\\S+ )?[A-Za-z0-9\\[\\]]{1,2} N ${reEscape(nick)} \\d+ \\d+ `, 'i');
  return lines.filter(line => intro.test(line));
}

/** RFC 1459 casemapping, the bed's. */
const ircLower = (s: string): string =>
  s.toLowerCase().replace(/[[\]\\~]/g, ch => ({ '[': '{', ']': '}', '\\': '|', '~': '^' }[ch] as string));

/**
 * Walk a client's lines in order, tracking its own nick: the 001 target,
 * then every NICK whose source is the current nick. `visit` sees each
 * line with the nick the client held when it arrived.
 */
function walkOwnNick(c: RawSocketClient, visit?: (m: IRCMessage, i: number, own: string) => void): string {
  const lines = c.allParsedLines;
  let own = '';
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i];
    if (!m) continue;
    if (!own && m.command === '001' && m.params[0]) own = m.params[0];
    if (visit) visit(m, i, own);
    if (own && m.command === 'NICK' && m.source && ircLower(m.source.nick) === ircLower(own)) {
      const next = m.params[0] ?? m.trailing;
      if (next) own = next;
    }
  }
  return own;
}

/** The client's current nick: the latest NICK echo of its own nick, else the nick it registered with (001). */
export function lastNick(c: RawSocketClient): string {
  return walkOwnNick(c);
}

/**
 * What ended or removed the client since line index `mark`: an ERROR, a
 * KILL of its own nick, or a QUIT sourced from its own nick (raw lines,
 * oldest first; empty when none).
 */
export function closedOrKilled(c: RawSocketClient, mark: number): string[] {
  const hits: string[] = [];
  walkOwnNick(c, (m, i, own) => {
    if (i < mark) return;
    if (m.command === 'ERROR') {
      hits.push(m.raw);
    } else if (own && m.command === 'KILL' && m.params[0] && ircLower(m.params[0]) === ircLower(own)) {
      hits.push(m.raw);
    } else if (own && m.command === 'QUIT' && m.source && ircLower(m.source.nick) === ircLower(own)) {
      hits.push(m.raw);
    }
  });
  return hits;
}
