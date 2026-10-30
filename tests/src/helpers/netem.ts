/**
 * Injected link latency between bed servers (W3 Task 12c-3).
 *
 * Thin wrappers around scripts/netem-link.sh (a NET_ADMIN netshoot sidecar
 * in the source container's network namespace; only packets to the
 * destination's IP are delayed, so test clients are not), plus the race
 * the W3 suites build with it: two logins of one account on the hub (F1)
 * and the leaf (F2) within one link round trip, which makes two sessions
 * that stay apart until the next link burst (accepted, user 2026-10-27).
 *
 * Always clear the delays in `finally`/`afterEach`/`afterAll`: a leftover
 * qdisc slows every later suite (netemOffAll()).
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RawSocketClient, createRawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER } from './ircv3-client.js';
import { authenticateSaslPlain } from './sasl.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NETEM = path.resolve(HERE, '../../../scripts/netem-link.sh');

/** The bed containers whose links can be delayed. */
export type BedContainer = 'nefarious' | 'nefarious2' | 'nefarious-upstream';

/** Delay (and with `rate`, cap) the packets `src` sends to `dst`. */
export function netemOn(ms: number, src: BedContainer, dst: BedContainer, rate?: string): void {
  execFileSync(NETEM, rate ? ['on', String(ms), src, dst, rate] : ['on', String(ms), src, dst], { encoding: 'utf8' });
}

/** Clear every delay on every bed server (best effort; never throws). */
export function netemOffAll(): void {
  for (const c of ['nefarious', 'nefarious2', 'nefarious-upstream']) {
    try { execFileSync(NETEM, ['off', c], { encoding: 'utf8' }); } catch { /* best effort */ }
  }
}

/** `ms` of delay each way on the hub-leaf link (a round trip of 2 * `ms`). */
export function hubLeafDelay(ms: number): void {
  netemOn(ms, 'nefarious2', 'nefarious');
  netemOn(ms, 'nefarious', 'nefarious2');
}

/** A SASL client of `account` on `server` that has sent NICK and USER and
 * holds its registration open in CAP (no CAP END yet). */
export async function saslHeldAtCap(
  server: { host: string; port: number },
  account: string,
  password: string,
  nick: string,
): Promise<RawSocketClient> {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs();
  await c.capReq(['sasl']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) {
    c.close();
    throw new Error(`setup: SASL failed for ${account}: ${r.error}`);
  }
  if (r.numeric !== '903') await c.waitForNumeric('903', 10_000);
  c.register(nick);
  await sleep(500);
  return c;
}

/**
 * Two logins of `account` at once, `hubNick` on the hub and `leafNick` on
 * the leaf, with `ms` of delay each way on their link: each server
 * registers its login before the other's BS C reaches it, so (with hold on
 * and no session yet) each makes a session of its own, and each BS C
 * arrives outside a burst while the receiver's own session is live: the
 * two stay apart (bounce_bsc_fresh_apart). Both are held in CAP first and
 * released together. The delay is cleared before this returns, after the
 * crossing lines have landed. Throws (a missed setup) when a login is not
 * welcomed.
 *
 * `leafAfterMs` waits that long between the two connections (both are
 * still released together). A client's nick timestamp is its connect
 * time, in seconds: 1100 or more makes the hub's login strictly older,
 * so a same-nick meeting of the two keeps the hub's primary and the leaf
 * swaps (the verdict's tie-break is the lower numeric, the leaf's).
 */
export async function loginRace(
  account: string,
  password: string,
  hubNick: string,
  leafNick: string,
  ms = 1500,
  leafAfterMs = 0,
): Promise<{ hub: RawSocketClient; leaf: RawSocketClient }> {
  const hub = await saslHeldAtCap(PRIMARY_SERVER, account, password, hubNick);
  if (leafAfterMs > 0) await sleep(leafAfterMs);
  const leaf = await saslHeldAtCap(SECONDARY_SERVER, account, password, leafNick);
  hubLeafDelay(ms);
  try {
    hub.capEnd();
    leaf.capEnd();
    await Promise.all([hub.waitForNumeric('001', 30_000), leaf.waitForNumeric('001', 30_000)]);
    // Each side's BS C, N and BS A land on the other ms later.
    await sleep(2 * ms + 1500);
  } finally {
    netemOffAll();
  }
  await sleep(500);
  return { hub, leaf };
}
