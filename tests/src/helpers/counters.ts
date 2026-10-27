/**
 * Client counters as a server shows them to an oper: LUSERS and MAP.
 *
 * A bouncer conversion changes a client's role in place (a live primary
 * demoted to an alias, an alias promoted, a remote primary converted to an
 * alias, a held ghost rebound to a peer's client...). Each role holds a
 * fixed set of counts, and the client's exit releases exactly that set, so
 * a conversion must move the counts from the old role to the new one. A
 * suite reads the counters on a server before the account's clients exist
 * and after each step, and compares them with what the roles of the
 * account's connections add (expectedCounters()).
 *
 * What a server shows:
 *   251  "There are <visible> users and <invisible> invisible on <n> servers"
 *        -- visible = clients - invisible + unknowns
 *   252  IRC operators online (absent when none)
 *   253  unknown connections (absent when none)
 *   255  "I have <local_clients> clients" -- live local sockets
 *   265  "Current local users: <local_announced>" -- local users announced
 *        by N (live primaries and held ghosts, never aliases)
 *   266  "Current global users: <announced>" -- every N-announced user
 *   MAP  "[N clients]" per server: local_clients for the server itself, its
 *        count of each other server's N-introduced users for the rest
 */

import type { RawSocketClient } from './ircv3-client.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** One server's client counters. */
export interface Counters {
  /** Registered users (251 visible + invisible - 253 unknowns). */
  clients: number;
  /** 251 invisible. */
  invisible: number;
  /** 251 servers. */
  servers: number;
  /** 252 (0 when not sent). */
  opers: number;
  /** 255 local clients (live sockets). */
  localClients: number;
  /** 265 current local users (announced). */
  localAnnounced: number;
  /** 266 current global users (announced). */
  globalAnnounced: number;
  /** MAP client count per server name (lower case). */
  map: Record<string, number>;
}

/** LUSERS and MAP from `oper`'s own server. */
export async function readCounters(oper: RawSocketClient): Promise<Counters> {
  const c: Counters = {
    clients: -1, invisible: -1, servers: -1, opers: 0,
    localClients: -1, localAnnounced: -1, globalAnnounced: -1, map: {},
  };
  let visible = -1;
  let unknowns = 0;

  oper.clearRawBuffer();
  let start = oper.allLines.length;
  oper.send('LUSERS');
  await oper.waitForLine(/ 266 /, 10_000);
  await sleep(150);
  for (const line of oper.allLines.slice(start)) {
    let m = / 251 \S+ :There are (\d+) users and (\d+) invisible on (\d+) servers/.exec(line);
    if (m) {
      visible = parseInt(m[1], 10);
      c.invisible = parseInt(m[2], 10);
      c.servers = parseInt(m[3], 10);
    }
    m = / 252 \S+ (\d+) /.exec(line);
    if (m) c.opers = parseInt(m[1], 10);
    m = / 253 \S+ (\d+) /.exec(line);
    if (m) unknowns = parseInt(m[1], 10);
    m = / 255 \S+ :I have (\d+) clients/.exec(line);
    if (m) c.localClients = parseInt(m[1], 10);
    m = / 265 \S+ :Current local users: (\d+) /.exec(line);
    if (m) c.localAnnounced = parseInt(m[1], 10);
    m = / 266 \S+ :Current global users: (\d+) /.exec(line);
    if (m) c.globalAnnounced = parseInt(m[1], 10);
  }
  c.clients = visible + c.invisible - unknowns;

  oper.clearRawBuffer();
  start = oper.allLines.length;
  oper.send('MAP');
  await oper.waitForLine(/ 017 /, 10_000);
  await sleep(150);
  for (const line of oper.allLines.slice(start)) {
    if (!/ 015 /.test(line)) continue;
    // ":<server> 015 <nick> :|-leaf.example.net (0s) [1 clients]": the
    // trailing text only (the line's own prefix is a server name too).
    const trailing = line.slice(line.indexOf(' :', line.indexOf(' 015 ')) + 2);
    const name = trailing.replace(/^[\s|`*!-]+/, '').split(/\s/)[0];
    const count = /\[(\d+) clients?\]/.exec(trailing);
    if (name && count) c.map[name.toLowerCase()] = parseInt(count[1], 10);
  }
  return c;
}

function sameCounters(a: Counters, b: Counters): boolean {
  const keys = (m: Record<string, number>): string[] => Object.keys(m).sort();
  return a.clients === b.clients && a.invisible === b.invisible && a.servers === b.servers
    && a.opers === b.opers && a.localClients === b.localClients
    && a.localAnnounced === b.localAnnounced && a.globalAnnounced === b.globalAnnounced
    && JSON.stringify(keys(a.map)) === JSON.stringify(keys(b.map))
    && keys(a.map).every(k => a.map[k] === b.map[k]);
}

/**
 * readCounters() until it equals `expected`, for up to `ms` (lines still in
 * flight between the servers settle meanwhile); the last reading, for the
 * caller to compare. A field `expected` leaves at -1 is not compared: the
 * reading returned carries -1 there too.
 */
export async function settledCounters(
  oper: RawSocketClient,
  expected: Counters,
  ms = 10_000,
): Promise<Counters> {
  const view = (c: Counters): Counters => (expected.invisible < 0 ? { ...c, invisible: -1 } : c);
  const deadline = Date.now() + ms;
  let last = view(await readCounters(oper));
  while (!sameCounters(last, expected) && Date.now() < deadline) {
    await sleep(1000);
    last = view(await readCounters(oper));
  }
  return last;
}

/**
 * readCounters() until two readings in a row agree (a client that just
 * connected or opered elsewhere reaches this server a moment later): the
 * baseline a suite compares against. Throws when it never settles.
 */
export async function stableCounters(oper: RawSocketClient, ms = 15_000): Promise<Counters> {
  const deadline = Date.now() + ms;
  let last = await readCounters(oper);
  while (Date.now() < deadline) {
    await sleep(1000);
    const next = await readCounters(oper);
    if (sameCounters(last, next)) return next;
    last = next;
  }
  throw new Error(`the counters did not settle within ${ms} ms: last ${JSON.stringify(last)}`);
}

/** The drift BOUNCER STATUS reports for each counter: counter minus
 * the recount from the users the server knows (0 when every count was
 * taken and given up once). `servers` is the summed size of each server
 * count's drift. */
export interface RecountDrift {
  clients: number;
  localClients: number;
  localAnnounced: number;
  announced: number;
  servers: number;
}

/**
 * BOUNCER STATUS's recount from `oper`'s own server (an oper command):
 * the drift of each counter, or null when the server sent no recount
 * line within 10 s (a build without it). Needs no expectation of which
 * roles the users hold.
 */
export async function recountDrift(oper: RawSocketClient): Promise<RecountDrift | null> {
  oper.clearRawBuffer();
  oper.send('BOUNCER STATUS');
  let line: string;
  try {
    line = await oper.waitForLine(/recount clients_drift=/, 10_000);
  } catch {
    return null;
  }
  const num = (key: string): number => {
    const m = new RegExp(`(?:^|\\s)${key}=(-?\\d+)`).exec(line);
    return m ? parseInt(m[1], 10) : NaN;
  };
  return {
    clients: num('clients_drift'),
    localClients: num('local_clients_drift'),
    localAnnounced: num('local_announced_drift'),
    announced: num('announced_drift'),
    servers: num('servers_drift'),
  };
}

/** No drift on any counter. */
export const NO_DRIFT: RecountDrift = {
  clients: 0, localClients: 0, localAnnounced: 0, announced: 0, servers: 0,
};

/** A connection of the account, as the counters see it. */
export interface CountedMember {
  /** 'live': a primary with a socket (or a client in no session);
   *  'held': a held ghost; 'alias': a bouncer alias. */
  role: 'live' | 'held' | 'alias';
  /** The server the connection is on (its home). */
  home: string;
}

/**
 * The counters `self` shows when, besides what `base` counted, it knows the
 * account's connections `members` (none of them an oper). The invisible
 * count is left out (-1): a connection may carry +i from the account's
 * saved user modes, and +i is the user mode's business, not the role's
 * (it is released by its own flag at exit; compare it against a baseline).
 *  - one of its own (home `self`): every one is a registered user; a live
 *    one or an alias is a socket (255 and MAP's own line); a live one or a
 *    held ghost is announced (265, 266);
 *  - one of another server: a live one or a held ghost is a user that
 *    server introduced by N (251, 266, MAP's line for that server); an
 *    alias another server introduced by BX C is counted nowhere.
 */
export function expectedCounters(base: Counters, self: string, members: CountedMember[]): Counters {
  const out: Counters = { ...base, invisible: -1, map: { ...base.map } };
  const me = self.toLowerCase();
  const bump = (name: string): void => { out.map[name] = (out.map[name] ?? 0) + 1; };
  for (const m of members) {
    const home = m.home.toLowerCase();
    if (home === me) {
      out.clients++;
      if (m.role !== 'held') {
        out.localClients++;
        bump(me);
      }
      if (m.role !== 'alias') {
        out.localAnnounced++;
        out.globalAnnounced++;
      }
    } else if (m.role !== 'alias') {
      out.clients++;
      out.globalAnnounced++;
      bump(home);
    }
  }
  return out;
}
