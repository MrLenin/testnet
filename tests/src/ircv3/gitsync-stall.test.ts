/**
 * GitSync: a remote that stalls the SSH handshake never stalls the server.
 *
 * libgit2 (1.9, libssh2 transport) hands GITSYNC_TIMEOUT to libssh2, whose
 * handshake gives up after it, and then calls the handshake again for as
 * long as it reports a timeout: an SSH server that accepts and never sends
 * its banner holds the sync for as long as it keeps the connection.  The
 * sync used to run on the main loop, so it held the whole server.  It now
 * runs in a second ircd process (`ircd --gitsync-sync`, started the way the
 * REHASH check starts its own), killed at GITSYNC_DEADLINE.
 *
 * The test listens on the host (the bed network's gateway, which the hub
 * reaches), accepts every connection and sends nothing; it lets a
 * connection go after HOLD_MS, so a server that does hold its main loop
 * comes back.  It points the hub's GITSYNC_REPOSITORY at it, sets
 * GITSYNC_DEADLINE to its minimum (30 s), forces a sync and samples the
 * hub's PING round trip from a plain client until the sync has ended.
 *
 * Expected: the sync reached the listener; every PING is answered quickly
 * (the bed hub runs under valgrind: tens of ms, so 2 s is a wide bound);
 * the oper who forced it is told it timed out after 30 s, during the
 * handshake; GITSYNC status says TIMEOUT.  The hub's GITSYNC_REPOSITORY and
 * GITSYNC_DEADLINE are put back afterwards.
 */
import { describe, it, expect } from 'vitest';
import * as net from 'node:net';
import { RawSocketClient, PRIMARY_SERVER, uniqueId } from '../helpers/index.js';
import { connectClient, createIrcOper } from '../helpers/s2s-wire.js';
import { setFeature } from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The bed network's gateway: the host, as the hub container sees it. */
const HOST_FROM_BED = '172.29.0.1';
/** How long the listener holds a connection before letting it go. */
const HOLD_MS = 75_000;
/** GITSYNC_DEADLINE for the test (its minimum). */
const DEADLINE_S = 30;
/** How long after the force the oper may wait to be told the outcome. */
const OUTCOME_WAIT_MS = (DEADLINE_S + 25) * 1000;
const SAMPLE_GAP_MS = 200;
/** A PONG that never comes still yields a sample (the time waited). */
const PONG_WAIT_MS = 100_000;
/** The hub's PING round trip may not exceed this while the sync runs. */
const PING_MAX_MS = 2_000;

/** A listener that accepts and sends nothing. */
async function stallListener(): Promise<{ port: number; accepted: () => number; close: () => void }> {
  let accepted = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer(sock => {
    accepted++;
    sockets.add(sock);
    sock.on('error', () => { /* */ });
    sock.on('close', () => sockets.delete(sock));
    setTimeout(() => sock.destroy(), HOLD_MS).unref();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    accepted: () => accepted,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}

/** The value of a string feature on `op`'s server (GET, 284). */
async function featureValue(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 10_000);
  const m = r.raw.match(new RegExp(`${name}\\s*:\\s*(.*)$`));
  return m ? m[1].trim() : '';
}

describe('GitSync off the main loop', () => {
  it('a remote that never answers the SSH handshake does not hold the server, and the sync times out', async () => {
    const stall = await stallListener();
    let op: RawSocketClient | null = null;
    let pinger: RawSocketClient | null = null;
    let repoBefore = '';
    let testError: unknown = null;
    const rtts: number[] = [];
    try {
      op = await createIrcOper(PRIMARY_SERVER);
      pinger = await connectClient(PRIMARY_SERVER, 'gspng', []);
      repoBefore = await featureValue(op, 'GITSYNC_REPOSITORY');
      expect(repoBefore, 'the hub has a GITSYNC_REPOSITORY to put back').not.toBe('');

      await setFeature(op, 'GITSYNC_REPOSITORY', `ssh://git@${HOST_FROM_BED}:${stall.port}/stall.git`);
      await setFeature(op, 'GITSYNC_DEADLINE', DEADLINE_S);

      op.clearRawBuffer();
      const t0 = Date.now();
      op.send('GITSYNC force');

      // Sample the round trip until the oper has been told the outcome (or
      // the wait for it ran out).
      let outcome = '';
      const told = op.waitForLine(/GitSync (failed|completed)[^\r\n]*/, OUTCOME_WAIT_MS)
        .then(l => { outcome = l; })
        .catch(() => { /* asserted below */ });
      let done = false;
      told.finally(() => { done = true; });
      while (!done && Date.now() - t0 < OUTCOME_WAIT_MS) {
        const token = `gs${uniqueId()}`;
        pinger.clearRawBuffer();
        const s = Date.now();
        pinger.send(`PING :${token}`);
        try {
          await pinger.waitForParsedLine(
            m => m.command === 'PONG' && m.params[m.params.length - 1] === token, PONG_WAIT_MS);
        } catch { /* the time waited is the sample */ }
        rtts.push(Date.now() - s);
        await sleep(SAMPLE_GAP_MS);
      }
      await told;
      const elapsed = Date.now() - t0;
      const max = Math.max(...rtts);
      console.log(`gitsync stall: ${rtts.length} PING samples, max ${max} ms; told after ${elapsed} ms: ${outcome}`);

      expect(stall.accepted(), 'the sync reached the stalling remote').toBeGreaterThan(0);
      expect(max, `every PING answered within ${PING_MAX_MS} ms while the sync ran`).toBeLessThanOrEqual(PING_MAX_MS);
      expect(outcome, 'the oper who forced it is told it timed out at the deadline')
        .toMatch(new RegExp(`GitSync failed: .*timed out after ${DEADLINE_S} s`));
      expect(outcome, 'and in which phase').toMatch(/handshake/);
      expect(elapsed, 'told no sooner than the deadline').toBeGreaterThanOrEqual(DEADLINE_S * 1000 - 1000);

      op.clearRawBuffer();
      op.send('GITSYNC status');
      const st = await op.waitForLine(/Last status:[^\r\n]*/, 10_000);
      expect(st, 'GITSYNC status says TIMEOUT').toMatch(/TIMEOUT/i);
    } catch (e) {
      testError = e;
      throw e;
    } finally {
      // Each value is SET back and read back on its own: the bed charges
      // opers fake lag, and a SET still queued when the oper quits is
      // dropped with the connection.
      const notRestored: string[] = [];
      const restore = async (name: string, value: string | number): Promise<void> => {
        try {
          if (!op) throw new Error('no oper connection');
          await setFeature(op, name, value);
          for (let i = 0; i < 20; i++) {
            if (await featureValue(op, name).catch(() => null) === String(value)) return;
            await sleep(500);
          }
          throw new Error(`GET still shows another value`);
        } catch (e) {
          notRestored.push(`${name} (to ${value}): ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      if (repoBefore) await restore('GITSYNC_REPOSITORY', repoBefore);
      await restore('GITSYNC_DEADLINE', 120);
      stall.close();
      for (const c of [op, pinger]) {
        try { c?.send('QUIT'); c?.close(); } catch { /* */ }
      }
      if (notRestored.length) {
        const msg = `the hub's settings were NOT put back: ${notRestored.join('; ')}`;
        console.error(msg);
        // Thrown from here this replaces the test's own failure: name it.
        throw new Error(testError ? `${msg} (the test had failed too: ${testError instanceof Error ? testError.message : String(testError)})` : msg);
      }
    }
  }, 300_000);
});
