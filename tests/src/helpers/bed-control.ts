/**
 * Controlling bed containers from a test. Every call runs a program with an
 * argument array -- no shell, so nothing is ever interpolated into a command.
 *
 * Tests that use these are disruptive by nature (stopping OpenLDAP takes
 * Keycloak federation and every SASL login down with it; restarting x3 drops
 * services). Gate them behind an explicit environment variable, guard any
 * beforeAll that touches containers, and never run them alongside anything
 * else: global setup and teardown are not safe to run concurrently.
 */
import { expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RawSocketClient } from './ircv3-client.js';

export { LEAF_NAME } from './s2s-wire.js';
import { LEAF_NAME } from './s2s-wire.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function run(file: string, args: string[]): string {
  return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function isRunning(container: string): boolean {
  return run('docker', ['inspect', '--format', '{{.State.Running}}', container]).trim() === 'true';
}

/**
 * Make X3 write its databases now, and wait until `handle` is on disk.
 *
 * Call it before restarting X3 with state only in memory: `docker restart`
 * and `docker stop` give X3 10 s, it spends them squitting, and SIGKILL (137)
 * lands before any write -- everything since the last periodic save is lost.
 * SIGQUIT is X3's write-databases signal; the handler only sets a flag and
 * the write happens when the main loop next comes round (observed ~23 s later
 * on a quiet bed).  `handle` should be one this test created, so its presence
 * proves the write happened.
 */
export async function flushX3Saxdb(handle: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3db-'));
  const copy = path.join(dir, 'x3.db');
  try {
    run('docker', ['kill', '-s', 'QUIT', 'x3']);
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      run('docker', ['cp', 'x3:/x3/data/x3.db', copy]);
      if (fs.readFileSync(copy, 'utf8').includes(`"${handle}"`)) return;
    }
    throw new Error(`X3 never wrote "${handle}" to saxdb after SIGQUIT`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true }); // x3.db holds password hashes
  }
}

/** Wait for a container with a healthcheck to report healthy. */
export function waitHealthy(container: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = run('docker', ['inspect', '--format', '{{.State.Health.Status}}', container]).trim();
    if (state === 'healthy') return;
    run('sleep', ['2']);
  }
  throw new Error(`${container} did not become healthy within ${timeoutMs}ms`);
}

/**
 * Whether the primary's LINKS lists the leaf (the bed may link many other
 * servers). Copied from keycloak-webhook-fanout.test.ts:209-241 so other W4
 * tests don't each redefine it. `op`'s raw line buffer is a private field on
 * RawSocketClient; this reaches it the same way that test does.
 */
export async function leafLinked(op: RawSocketClient): Promise<boolean> {
  const lines = (op as unknown as { lines: { raw: string }[] }).lines;
  op.clearRawBuffer();
  const start = lines.length;
  op.send('LINKS');
  await op.waitForLine(/ 365 /, 8000);
  return lines.slice(start).some((l) => / 364 /.test(l.raw) && l.raw.includes(` ${LEAF_NAME} `));
}

async function leafLinkWithin(op: RawSocketClient, want: boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // leafLinked's own waitForLine can time out and throw -- e.g. the
    // hub's periodic chathistory-purge stall (17-21s, once per 300s tick)
    // delaying this LINKS reply past its 8s wait. This loop exists
    // precisely to retry past a transient miss, so a single throw here
    // is "not yet", not a reason to abort the whole wait (found 2026-11-02
    // debugging W4 Task 9's much longer acrossLeafSplit callers).
    try {
      if ((await leafLinked(op)) === want) return true;
    } catch { /* transient miss -- retry */ }
    await sleep(2000);
  }
  return false;
}

/**
 * Split the leaf away, run `during`, relink; the link always comes back.
 * Unlike keycloak-webhook-fanout.test.ts's acrossASplit, this sleeps 5s
 * after the link returns so EOB (end-of-burst) settles before the caller's
 * assertions run -- W4's account-store sync rides EOB, not just the link.
 */
export async function acrossLeafSplit(hubOper: RawSocketClient, during: () => Promise<void>): Promise<void> {
  hubOper.send(`SQUIT ${LEAF_NAME} :W4 account-state test`);
  try {
    expect(await leafLinkWithin(hubOper, false, 20000), 'the leaf split away').toBe(true);
    await sleep(3000); // the leaf's dead-link detection lags the hub's SQUIT
    await during();
  } finally {
    hubOper.send(`CONNECT ${LEAF_NAME}`);
  }
  expect(await leafLinkWithin(hubOper, true, 60000), 'the link came back').toBe(true);
  await sleep(5000); // EOB settles
}
