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
import { uniqueNick } from './cap-bundles.js';
import { IRC_OPER } from './x3-client.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The bed's stock legacy comparison slot (unmodified evilnet/nefarious2). */
export const SLOT: ServerConfig & { container: string } = {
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

/** Connect and OPER on `server`, waiting for 381 (RPL_YOUREOPER). */
export async function createIrcOper(server: ServerConfig): Promise<RawSocketClient> {
  const oper = await connectClient(server, 's2sop', []);
  oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await oper.waitForNumeric('381');
  return oper;
}

/**
 * Whether `oper`'s LINKS currently lists `serverName`. Sends LINKS and
 * reads only the lines that arrive after it (never a stale 364 from an
 * earlier LINKS call still sitting in the client's full line history).
 */
export async function linkPresent(
  oper: RawSocketClient,
  serverName: string,
  timeoutMs = 3000,
): Promise<boolean> {
  const start = oper.allLines.length;
  oper.send('LINKS');
  try {
    await oper.waitForLine(/ 365 /, timeoutMs);
  } catch {
    return false;
  }
  return oper.allLines
    .slice(start)
    .some(line => / 364 /.test(line) && line.includes(` ${serverName} `));
}

/**
 * SQUIT `serverName`, wait for it to leave LINKS (<=20s), settle 3s, run
 * `during()`, then (always) CONNECT it back and wait for it to reappear
 * in LINKS (<=60s), settling 2.5s more. The relink always runs, even if
 * `during()` throws.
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
      if (!(await linkPresent(oper, serverName, 3000))) {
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
      if (await linkPresent(oper, serverName, 3000)) {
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
