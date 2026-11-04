/**
 * Chathistory trim, Task 7: a large age-out backlog never stalls the hub.
 *
 * Before the trimmer, the retention purge (history_purge_old) read every
 * row of the messages CF on the main loop on each maintenance tick: on the
 * bed hub (valgrind) that froze the IRCd for 17-21 s every five minutes.
 * Age-out now walks the time index (by_time) in budgeted slices, one per
 * second, CHATHISTORY_TRIM_SLICE_MS (15) of main-loop time each.
 *
 * The test builds a real backlog -- 10000 CH W rows from the fake P10 leaf,
 * 6.5 days old -- then drops CHATHISTORY_RETENTION to 6 (the change kicks
 * an age-out pass) with a 60 s maintenance tick, and samples the hub's
 * PING round trip for 90 s from an unauthenticated client while the
 * backlog drains.
 *
 * The window starts only once the boot accounting scan has loaded (it
 * takes tens of minutes at 15 ms slices under valgrind, so the wait runs
 * with CHATHISTORY_TRIM_SLICE_MS at 200 -- a bed-only speedup -- and sets
 * 15 again, which also resets the max slice, before the window).
 *
 * Bounds (plan, Task 7):
 *   - max slice <= 100 ms: the 15 ms budget covers the row work, the
 *     commit and the emptied-target cleanup (the engine charges what they
 *     cost ahead).  This is the trim's own main-loop time, read off the hub.
 *   - PING p99 <= 250 ms: 10-50 ms under valgrind plus at most one slice.
 *   - PING max <= 2000 ms: room for one spike from main-loop work the
 *     trimmer does not touch (GitSync's tick, the hourly metadata scans),
 *     and still more than 8x below the stall it replaces.
 *   - the window ran under a real backlog (age-out still pending at 45 s)
 *     and the trimmer deleted >= 100 rows in it.
 *
 * The rows stay on the bed after the test (retention goes back to its
 * value; they age out when they reach it).
 */
import { describe, it, expect } from 'vitest';
import { RawSocketClient, PRIMARY_SERVER, uniqueId } from '../helpers/index.js';
import { connectClient, createIrcOper } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import { trimStats, waitTrim, setFeature, chW, type TrimStats } from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const ROWS = 10_000;
const WINDOW_MS = 90_000;
const MID_MS = 45_000;
const SAMPLE_GAP_MS = 200;
/** A PONG that never comes still yields a sample (the time waited). */
const PONG_WAIT_MS = 60_000;
/** The boot accounting scan, at 200 ms slices. */
const ACCT_WAIT_MS = 1_800_000;

function p99(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.99 * s.length) - 1)];
}

/** trimStats, asked again (up to 3 x 45 s) when a reply does not come:
 * an old hub's purge stall can outlast one STATS wait. */
async function statsRetry(op: RawSocketClient): Promise<TrimStats | undefined> {
  for (let i = 0; i < 3; i++) {
    try { return await trimStats(op); } catch { /* unanswered: ask again */ }
  }
  return undefined;
}

function trimLines(s: TrimStats | undefined): string {
  if (!s) return '(none)';
  return s.raw.filter(l => /Retention|Trim:|Backlog|Last slice|Max slice|Memtable|Deleted/.test(l)).join(' | ');
}

describe('chathistory trim: age-out never stalls the main loop', () => {
  it('a 10000-row age-out backlog drains in slices while PING round trips stay short', async () => {
    const op = await createIrcOper(PRIMARY_SERVER);
    let fake: FakeServer | null = null;
    let pinger: RawSocketClient | null = null;
    const retention0 = (await statsRetry(op))?.retentionDays ?? 7;
    const rtts: number[] = [];
    const at: number[] = [];
    let s0: TrimStats | undefined;
    let mid: TrimStats | undefined;
    let s1: TrimStats | undefined;

    try {
      /* Accounting loaded first: the window then shares its slices with
       * the backfill alone.  200 ms slices are a bed-only speedup. */
      await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 200);
      await waitTrim(op, s => s.acctLoaded, ACCT_WAIT_MS, 'accounting loaded');

      fake = await linkFakeServer();
      const id = uniqueId();
      const chan = `#trimstall-${id}`;
      const base = Date.now() - 6.5 * 86_400_000;
      const w0 = Date.now();
      for (let i = 0; i < ROWS; i++) {
        chW(fake, chan, fake.msgid(i & 0xfff, base + i), base + i, '*', `stall row ${i}`);
        if ((i + 1) % 500 === 0) await fake.roundTrip(60_000);
      }
      console.log(`stall: ${ROWS} CH W rows to ${chan} at ${new Date(base).toISOString()} stored in ${Date.now() - w0} ms`);

      pinger = await connectClient(PRIMARY_SERVER, 'trpng', []);

      /* Back to the default budget.  The change also resets the max slice
       * (the notify fires on a change only), so the max covers this
       * window alone, not the 200 ms slices before it. */
      await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15);
      await setFeature(op, 'CHATHISTORY_MAINTENANCE_INTERVAL', 60);
      await setFeature(op, 'CHATHISTORY_RETENTION', 6);              // kicks an age-out pass
      s0 = await statsRetry(op);
      console.log(`stall: s0 ${trimLines(s0)}`);

      const t0 = Date.now();
      const midP = sleep(MID_MS).then(() => trimStats(op)).catch(() => undefined);
      for (let i = 0; Date.now() - t0 < WINDOW_MS; i++) {
        const token = `rtt${i}`;
        pinger.clearRawBuffer();
        const a = Date.now();
        pinger.send(`PING :${token}`);
        try {
          await pinger.waitForParsedLine(
            m => m.command === 'PONG' && m.params[m.params.length - 1] === token, PONG_WAIT_MS);
        } catch { /* recorded as the time waited */ }
        rtts.push(Date.now() - a);
        at.push(a);
        await sleep(SAMPLE_GAP_MS);
      }
      mid = await midP;
      s1 = await statsRetry(op);
      console.log(`stall: mid ${trimLines(mid)}`);
      console.log(`stall: s1 ${trimLines(s1)}`);
    } finally {
      try { await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15); } catch { /* */ }
      try { await setFeature(op, 'CHATHISTORY_RETENTION', retention0); } catch { /* */ }
      try { await setFeature(op, 'CHATHISTORY_MAINTENANCE_INTERVAL', 300); } catch { /* */ }
      if (fake) { try { await fake.squit(); } catch { /* */ } }
      try { pinger?.send('QUIT'); pinger?.close(); } catch { /* */ }
      try { op.send('QUIT'); op.close(); } catch { /* */ }
    }

    const sorted = rtts.map((r, i) => ({ r, t: at[i] })).sort((x, y) => y.r - x.r);
    console.log(`stall: ${rtts.length} samples, max ${sorted[0]?.r} ms, p99 ${p99(rtts)} ms, `
      + `median ${[...rtts].sort((a, b) => a - b)[Math.floor(rtts.length / 2)]} ms; slowest: `
      + sorted.slice(0, 5).map(x => `${x.r} ms @ ${new Date(x.t).toISOString()}`).join(', '));

    expect(rtts.length).toBeGreaterThanOrEqual(200);
    expect(Math.max(...rtts)).toBeLessThanOrEqual(2000);
    expect(p99(rtts)).toBeLessThanOrEqual(250);
    expect(mid?.ageoutBacklog, 'the window was measured under a real backlog').toBe(true);
    expect(s1?.maxSliceMs, `the trim's own main-loop time (the max slice ran ${s1?.maxSlicePhase})`).toBeLessThanOrEqual(100);
    /* Work done under a real backlog, not a drain rate: the stall bounds
     * above are the point.  The 15 ms budget now covers the commit and
     * the cleanup too, so under valgrind an age-out slice stages ~5 rows,
     * and age-out runs every other second beside the backfill: ~100-200
     * rows in 90 s (natively the per-row cost is 30-50x lower). */
    expect((s1?.deleted?.ageout ?? 0) - (s0?.deleted?.ageout ?? 0)).toBeGreaterThanOrEqual(100);
  }, 2_400_000);
});
