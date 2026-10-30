/**
 * S2S wire-hygiene helpers (W1 series).
 *
 * The bed's prod graph has a legacy comparison slot linked behind the hub:
 * `nefarious-upstream` (unmodified evilnet/nefarious2 master, client port
 * 6671, server name upstream.fractalrealities.net). It does not parse
 * IRCv3 S2S tags (@A...) and keeps a hard 512-byte line limit that
 * includes them -- a tagged line near the limit loses its tail. These
 * helpers connect to that slot, read the hub's "Server Parsing:" debug
 * log for what actually went out on a link, and drive SQUIT/CONNECT
 * split-and-heal cycles for the later W1/W2 tasks.
 */

import { spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  createClientOnServer,
  PRIMARY_SERVER,
  type ServerConfig,
} from './ircv3-client.js';
import { uniqueId, uniqueNick } from './cap-bundles.js';
import { IRC_OPER } from './x3-client.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The bed's stock legacy comparison slot (unmodified evilnet/nefarious2). */
export const SLOT: ServerConfig & { container: 'nefarious-upstream' } = {
  container: 'nefarious-upstream',
  host: PRIMARY_SERVER.host,
  name: 'upstream.fractalrealities.net',
  port: 6671,
};

/** Server name of the leaf (nefarious2) as it appears on the hub's LINKS/burst. */
export const LEAF_NAME = 'leaf.fractalrealities.net';

/**
 * Read a bed ircd container's "Server Parsing: <line>" debug log lines
 * since `sinceIso` -- the exact text each server line was parsed as, since
 * every bed ircd runs `-x 8` with `--enable-debug`. Oldest first.
 *
 * Uses spawnSync with no shell (argv array, not a shell string) so
 * container names and timestamps never pass through shell interpretation.
 */
export function parsedServerLines(
  container: 'nefarious' | 'nefarious2' | 'nefarious-upstream',
  sinceIso: string,
): string[] {
  const result = spawnSync('docker', ['logs', '--since', sinceIso, container], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  const marker = 'Server Parsing: ';
  const lines: string[] = [];
  for (const chunk of [result.stdout ?? '', result.stderr ?? '']) {
    for (const line of chunk.split('\n')) {
      const idx = line.indexOf(marker);
      if (idx !== -1) {
        lines.push(line.slice(idx + marker.length));
      }
    }
  }
  return lines;
}

/**
 * Connect a raw client to `server`: CAP LS, (optional) CAP REQ for `caps`,
 * CAP END, register with a `uniqueNick(nickPrefix)`, wait for 001, then
 * settle 300ms for the post-001 welcome burst to finish arriving.
 */
export async function connectClient(
  server: ServerConfig,
  nickPrefix: string,
  caps: string[],
): Promise<RawSocketClient> {
  const client = await createClientOnServer(server);
  await client.capLs();
  if (caps.length > 0) {
    await client.capReq(caps);
  }
  client.capEnd();
  client.register(uniqueNick(nickPrefix));
  await client.waitForNumeric('001');
  await sleep(300);
  return client;
}

/**
 * Connect to the bed's stock legacy slot (port 6671). Throws with a clear
 * message rather than silently skipping when the slot is unreachable --
 * this suite needs the prod graph, not a single-server bed.
 */
export async function connectSlotClient(nickPrefix: string): Promise<RawSocketClient> {
  try {
    return await connectClient(SLOT, nickPrefix, []);
  } catch (err) {
    throw new Error(
      `the bed must be the prod graph (stock slot on 6671): ${(err as Error).message}`,
    );
  }
}

/**
 * A RawSocketClient's own nick, read back off its 001 welcome line
 * (RawSocketClient.register() does not keep it on the instance).
 */
export function ownNick(client: RawSocketClient): string {
  const welcome = client.allLines.map(l => / 001 (\S+) /.exec(l)).find(m => m);
  if (!welcome) throw new Error('client saw no 001');
  return welcome[1];
}

/** Connect and OPER on `server`, waiting for 381 (RPL_YOUREOPER). */
export async function createIrcOper(server: ServerConfig): Promise<RawSocketClient> {
  const oper = await connectClient(server, 's2sop', []);
  oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await oper.waitForNumeric('381');
  return oper;
}

/**
 * Whether `oper`'s LINKS currently lists `serverName`: `true` / `false`
 * from a complete LINKS reply, or `undefined` when no 365 arrived within
 * `timeoutMs` -- a slow server (the hub's retention purge stalls its main
 * loop for 12-16 s) is "no answer", never "the link is gone".
 *
 * The server answers LINKS in order, one whole reply each, so this call's
 * reply is the one ending in the N-th 365 on this client, where N counts
 * the LINKS this helper has sent on it: an earlier, timed-out LINKS whose
 * reply lands late is never read as this one's. (Only one command per
 * poll: the bed charges opers fake lag, and a second command per poll
 * made the queue outgrow the polling.) Send LINKS on an oper client only
 * through this helper or linkedServers(), which share the count.
 */
const linksSent = new WeakMap<RawSocketClient, number>();

/**
 * Send one LINKS on `oper` and return the 364 rows of ITS reply (the one
 * ending in the N-th 365, N = the LINKS sent on this client so far), or
 * `undefined` when that 365 did not arrive within `timeoutMs`. The one
 * sender of LINKS in this file: every caller shares the count.
 */
async function linksReply(
  oper: RawSocketClient,
  timeoutMs: number,
): Promise<string[] | undefined> {
  const n = (linksSent.get(oper) ?? 0) + 1;
  linksSent.set(oper, n);
  oper.send('LINKS');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const all = oper.allLines;
    const ends: number[] = [];
    for (let i = 0; i < all.length && ends.length < n; i++) {
      if (/ 365 /.test(all[i])) ends.push(i);
    }
    if (ends.length === n) {
      const from = n > 1 ? ends[n - 2] + 1 : 0;
      return all.slice(from, ends[n - 1]).filter(line => / 364 /.test(line));
    }
    if (Date.now() >= deadline) return undefined;
    await sleep(50);
  }
}

export async function linkPresent(
  oper: RawSocketClient,
  serverName: string,
  timeoutMs = 3000,
): Promise<boolean | undefined> {
  const rows = await linksReply(oper, timeoutMs);
  return rows === undefined ? undefined : rows.some(line => line.includes(` ${serverName} `));
}

/**
 * Every server name `oper`'s LINKS lists (lower-cased), from one complete
 * reply. Throws when LINKS goes unanswered for `timeoutMs`: a stalled
 * server is not an empty network. Shares linkPresent()'s LINKS count, so
 * the two can be mixed on one client.
 */
export async function linkedServers(
  oper: RawSocketClient,
  timeoutMs = 10_000,
): Promise<Set<string>> {
  const rows = await linksReply(oper, timeoutMs);
  if (rows === undefined) {
    throw new Error(`LINKS went unanswered for ${timeoutMs} ms`);
  }
  return new Set(
    rows
      .map(line => / 364 \S+ (\S+) /.exec(line)?.[1]?.toLowerCase())
      .filter((name): name is string => !!name),
  );
}

/**
 * linkPresent(), asked again while LINKS goes unanswered, for up to
 * `deadlineMs`: the first definite answer. Throws when LINKS never
 * answers -- a test must not read a stalled server as a dropped link.
 */
export async function linkPresentSettled(
  oper: RawSocketClient,
  serverName: string,
  deadlineMs = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const present = await linkPresent(oper, serverName, 3000);
    if (present !== undefined) return present;
  }
  throw new Error(`LINKS went unanswered for ${deadlineMs} ms (asking about ${serverName})`);
}

/**
 * Leave `serverName` linked: CONNECT it from `oper` unless LINKS shows it
 * (an unanswered LINKS counts as "not shown" -- a CONNECT to a linked
 * server is a harmless error notice), then wait up to 60 s for it.
 * Best-effort, for afterAll/afterEach relink guards; never throws.
 */
export async function ensureLinked(oper: RawSocketClient, serverName: string): Promise<void> {
  try {
    if ((await linkPresent(oper, serverName)) === true) return;
    oper.send(`CONNECT ${serverName}`);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if ((await linkPresent(oper, serverName, 3000)) === true) return;
    }
  } catch {
    /* best effort */
  }
}

/**
 * SQUIT `serverName`, wait for it to leave LINKS (<=20s), settle 3s, run
 * `during()`, then (always) CONNECT it back and wait for it to reappear
 * in LINKS (<=60s), settling 2.5s more. The relink always runs, even if
 * `during()` throws. An unanswered LINKS (undefined) is polled again, not
 * read as "gone" or "back".
 */
export async function splitAndHeal(
  oper: RawSocketClient,
  serverName: string,
  during: () => Promise<void>,
): Promise<void> {
  oper.send(`SQUIT ${serverName} :s2s wire hygiene test`);
  try {
    const squitDeadline = Date.now() + 20_000;
    let gone = false;
    while (Date.now() < squitDeadline) {
      if ((await linkPresent(oper, serverName, 3000)) === false) {
        gone = true;
        break;
      }
    }
    if (!gone) {
      throw new Error(`${serverName} did not leave LINKS within 20s of SQUIT`);
    }
    await sleep(3000);
    await during();
  } finally {
    oper.send(`CONNECT ${serverName}`);
    const connectDeadline = Date.now() + 60_000;
    let back = false;
    while (Date.now() < connectDeadline) {
      if ((await linkPresent(oper, serverName, 3000)) === true) {
        back = true;
        break;
      }
    }
    if (!back) {
      throw new Error(`${serverName} did not reappear in LINKS within 60s of CONNECT`);
    }
    await sleep(2500);
  }
}

/**
 * Poll a container's "Server Parsing:" lines since `sinceIso` until
 * `done(lines)` holds or `timeoutMs` passes; returns the last read either
 * way (the caller asserts on it).
 */
export async function waitParsedServerLines(
  container: 'nefarious' | 'nefarious2' | 'nefarious-upstream',
  sinceIso: string,
  done: (lines: string[]) => boolean,
  timeoutMs = 10_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let lines = parsedServerLines(container, sinceIso);
  while (!done(lines) && Date.now() < deadline) {
    await sleep(250);
    lines = parsedServerLines(container, sinceIso);
  }
  return lines;
}

/**
 * Fence the stock slot's parse log. `sender` (a client on the hub or the
 * leaf) sends a uniquely marked NOTICE to `slotTarget` (a nick on the
 * slot, or a channel the slot has members in); this waits until the
 * slot's "Server Parsing:" log since `sinceIso` holds that marker and
 * returns the lines the slot parsed BEFORE it.
 *
 * A server link is FIFO, so every line the sender's server queued toward
 * the slot before the fence is in the returned lines: a negative check on
 * them is proof, not a timing guess. Send the fence from the server where
 * the lines under test ORIGINATE (a leaf-originated line reaches the hub
 * only when the leaf link delivers it; a hub client's fence could
 * overtake it). The fence is re-sent every 2 s until it shows (a slot
 * client that just registered may not be known to the sender's server
 * yet); every copy goes out after the lines under test, so the lines
 * before the first copy the slot parsed are still the proof. Throws when
 * the fence never shows up.
 */
export async function fenceSlot(
  sender: RawSocketClient,
  slotTarget: string,
  sinceIso: string,
  timeoutMs = 15_000,
): Promise<string[]> {
  const marker = `slotfence-${uniqueId()}`;
  const deadline = Date.now() + timeoutMs;
  let lines: string[] = [];
  while (Date.now() < deadline) {
    sender.send(`NOTICE ${slotTarget} :${marker}`);
    lines = await waitParsedServerLines(
      SLOT.container,
      sinceIso,
      ls => ls.some(l => l.includes(marker)),
      Math.min(2000, Math.max(0, deadline - Date.now())),
    );
    const at = lines.findIndex(l => l.includes(marker));
    if (at !== -1) return lines.slice(0, at);
  }
  throw new Error(`the slot never parsed fence ${marker} (sent to ${slotTarget})`);
}

/**
 * SET P10_MESSAGE_TAGS on `server` (as an oper there) and read it back
 * with GET; returns GET's text ("... P10_MESSAGE_TAGS: TRUE"). The bed's
 * confs set it TRUE while the compiled default is FALSE, so RESET would
 * leave it off: restore with SET TRUE. Suites that turn it off restore
 * it per server in their afterAll.
 */
export async function setP10MessageTags(
  server: ServerConfig,
  value: 'TRUE' | 'FALSE',
): Promise<string> {
  const oper = await createIrcOper(server);
  try {
    oper.send(`SET P10_MESSAGE_TAGS ${value}`);
    await sleep(300);
    oper.send('GET P10_MESSAGE_TAGS');
    const r = await oper.waitForParsedLine(
      x => x.command === '284' && /P10_MESSAGE_TAGS/.test(x.params[x.params.length - 1]),
      5000,
    );
    return r.params[r.params.length - 1];
  } finally {
    oper.send('QUIT');
    oper.close();
  }
}

/** GET P10_MESSAGE_TAGS on `server` (as an oper there): GET's text. */
async function getP10MessageTags(server: ServerConfig): Promise<string> {
  const oper = await createIrcOper(server);
  try {
    oper.send('GET P10_MESSAGE_TAGS');
    const r = await oper.waitForParsedLine(
      x => x.command === '284' && /P10_MESSAGE_TAGS/.test(x.params[x.params.length - 1]),
      5000,
    );
    return r.params[r.params.length - 1];
  } finally {
    oper.send('QUIT');
    oper.close();
  }
}

/**
 * Make P10_MESSAGE_TAGS read TRUE on each of `servers` (the bed's confs set
 * it TRUE; a suite that turned it off restores it here). Each server is
 * read first and set only when it is not TRUE; a read or a set that fails
 * -- a history-purge stall can time the oper's connection out -- is tried
 * again, up to `tries` times, `pauseMs` apart. Returns the names of the
 * servers it had to set (a link to such a server announced no flag H while
 * the flag was off: relink it). Throws, naming every server still not
 * TRUE, when it cannot: a later file would otherwise run against a hub
 * that announces no flag H and pass or fail for that reason (register row
 * 424, found in W3 12c-3).
 */
export async function restoreP10MessageTags(
  servers: ServerConfig[],
  tries = 6,
  pauseMs = 5000,
): Promise<string[]> {
  const changed: string[] = [];
  const failed: string[] = [];
  for (const server of servers) {
    let last = '';
    for (let i = 0; i < tries; i++) {
      try {
        last = await getP10MessageTags(server);
        if (/: TRUE$/.test(last)) break;
        // Noted before the set: a set whose read-back times out, then a
        // retry that reads TRUE, still had to set it (W3 12c-4 fix 1, M2).
        if (!changed.includes(server.name)) changed.push(server.name);
        last = await setP10MessageTags(server, 'TRUE');
        if (/: TRUE$/.test(last)) break;
      } catch (err) {
        last = `no answer (${(err as Error).message})`;
      }
      await sleep(pauseMs);
    }
    if (!/: TRUE$/.test(last)) failed.push(`${server.name}: ${last}`);
  }
  if (failed.length) {
    throw new Error(`P10_MESSAGE_TAGS could not be restored to TRUE: ${failed.join('; ')}`);
  }
  return changed;
}

/**
 * Return text ending in `marker`, padded with `x` so that
 * `(prefix + <result>).length === total`. Used to build a client line
 * that lands exactly at the 510-byte mark (512 minus the trailing
 * `\r\n`) to exercise the legacy 512-byte wire limit.
 */
export function longLine(prefix: string, marker: string, total = 510): string {
  const padLen = total - prefix.length - marker.length;
  if (padLen < 0) {
    throw new Error(
      `longLine: prefix (${prefix.length}) + marker (${marker.length}) exceeds total (${total})`,
    );
  }
  return 'x'.repeat(padLen) + marker;
}
