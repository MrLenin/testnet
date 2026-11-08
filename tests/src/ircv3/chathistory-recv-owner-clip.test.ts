/**
 * W5 Push D final review (CRITICAL): a per-owner eviction clips the
 * receive window of the channel it deleted rows in -- the OPEN window too.
 *
 * The trim's owner step (an over-share owner's own oldest rows, at the cap)
 * deletes rows inside a span this server received, while other owners'
 * rows there stay, and it moves no floor.  The trim callback clips the
 * channel's window up to the newest row it deleted there (Q1), so a page
 * over that span is no longer answered locally as complete.  The window's
 * open start is kept in memory (Push D final fixes, m2) and is what
 * history_recv_covers reads: the clip must move that start too, or the
 * open window still claims the evicted span -- answered locally, end tag
 * and all -- and its next close writes the unclipped start back to disk.
 *
 * Setup (as chathistory-trim-fairness): H creates `#c` on the hub and stays,
 * so the hub's window there is open from the channel's creation.  A cap is
 * sized around the hub's store so only a flooder is over its share; the
 * fake P10 leaf (fuzz.fractalrealities.net) forwards the flooder's rows
 * into `#c` (CH W), stamped after the creation, until the store is over
 * high; the drain evicts the flooder's oldest rows down to its share.  A
 * BETWEEN over the first evicted rows must then fan out ("unreceived").
 *
 * Runs alone, under RUN_RESTART_TESTS=1 (a fake server links).  Side
 * effects: the flooder's rows down to its share stay on the bed and age out
 * with retention; every SET is restored in `finally` (MAP_SIZE 1024, LOW 75,
 * QUOTA_PCT 10, SLICE_MS 15).  CHATHISTORY_TRIM_SLICE_MS 200 is a bed-only
 * speedup for the pre-wait and the drain: what is tested is the clip, not
 * the slice budget.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueChannel,
  releaseTestAccount, HUB_NAME,
} from '../helpers/index.js';
import { createIrcOper } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import {
  trimStats, waitTrim, setFeature, ownerBytes, chW, type TrimStats,
} from '../helpers/trim-stats.js';
import { HUB, CH_MSG_CAPS, authed, history, sleep } from '../helpers/chathistory-bed.js';

const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

const MiB = 1 << 20;
const MARGIN = 262_144;
const PRE_WAIT_MS = 1_800_000;
const DRAIN_WAIT_MS = 1_800_000;
const STATS_REPLY_MS = 45_000;

const ceilMiB = (x: number): number => Math.ceil(x / MiB) * MiB;

function trimLines(s: TrimStats | undefined): string {
  if (!s) return '(none)';
  return s.raw.filter(l => /Logical size|Top owners|Trim:|Backlog|Deleted/.test(l)).join(' | ');
}

/** 300 random characters (they do not compress: every row is ~as big). */
function noise(): string {
  return randomBytes(240).toString('base64').slice(0, 300);
}

/** STATS chathistory's Federation line: started and unreceived. */
async function fedLine(op: RawSocketClient): Promise<{ started: number; unreceived: number }> {
  op.clearRawBuffer();
  op.send(`STATS chathistory ${HUB_NAME}`);
  const lines: string[] = [];
  for (;;) {
    const m = await op.waitForParsedLine(x => x.command === '249' || x.command === '219', STATS_REPLY_MS);
    if (m.command === '219') break;
    lines.push(m.params[m.params.length - 1] ?? '');
  }
  const f = lines.map(l => /Federation: started (\d+) \(unreceived (\d+),/.exec(l)).find(m => m);
  if (!f) throw new Error(`no Federation line in STATS chathistory:\n${lines.join('\n')}`);
  return { started: Number(f[1]), unreceived: Number(f[2]) };
}

describe('chathistory receive windows: an owner eviction clips the open window', () => {
  const pool: string[] = [];
  afterEach(() => {
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  (RUN_RESTART ? it : it.skip)('a page over an over-share owner\'s evicted rows fans out although a hub member stayed', async () => {
    const op = await createIrcOper(PRIMARY_SERVER);
    const id = uniqueId();
    const flooder = `fl${id}`;
    const floodOwner = `a:${flooder.toLowerCase()}`;
    const chan = uniqueChannel('rwclip');
    let fake: FakeServer | null = null;
    let h: RawSocketClient | null = null;
    let s0: TrimStats | undefined;
    let s1: TrimStats | undefined;
    let share = 0;
    let C = 0;
    let base = 0;

    try {
      try {
        const first = await trimStats(op);
        expect(first.total, `STATS chathistory has a Logical size line: ${first.raw.join(' | ')}`).toBeDefined();

        await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 200);
        s0 = await waitTrim(op, s => s.acctLoaded && s.backfillDone && s.ageoutBacklog === false && !s.draining,
          PRE_WAIT_MS, 'backfill done, age-out caught up, no drain');

        /* H creates the channel on the hub and stays: the hub's window
         * there is open from the creation (its sole creator). */
        h = await authed(HUB, 'rwclip', pool, undefined, CH_MSG_CAPS);
        h.send(`JOIN ${chan}`);
        await h.waitForJoin(chan);
        await sleep(1100);
        const f0 = await fedLine(op);
        const empty = await history(h, `LATEST ${chan} * 10`);
        expect(empty.rows).toEqual([]);
        expect(empty.end, 'the sole creator\'s short page is complete').toBe(true);
        expect((await fedLine(op)).started, 'answered locally: the hub\'s window is live').toBe(f0.started);

        /* The cap, sized around the store as it is now (fairness's rule). */
        s0 = await trimStats(op);
        const T = s0.total!;
        const L1 = Math.max(0, ...(s0.topOwners ?? []).filter(o => o.owner !== '-').map(o => o.bytes));
        let p = 0;
        for (let cand = 1; cand <= 20; cand++) {
          const c = ceilMiB(T / (0.835 - cand / 100));
          if ((c * cand) / 100 > L1 + MARGIN) { p = cand; C = c; break; }
        }
        console.log(`owner-clip: T=${T} L1=${L1} -> share ${p}% of cap ${C} (${C / MiB} MiB)`);
        expect(p, `a share of 1..20% clears the largest owner (${L1} bytes)`).toBeGreaterThan(0);
        share = Math.floor((C * p) / 100);
        await setFeature(op, 'CHATHISTORY_USER_QUOTA_PCT', p);
        await setFeature(op, 'CHATHISTORY_HIGH_WATERMARK', 85);
        await setFeature(op, 'CHATHISTORY_LOW_WATERMARK', 84);
        await setFeature(op, 'HISTORY_MAP_SIZE_MB', C / MiB);
        const armed = await trimStats(op);
        expect(armed.cap).toBe(C);
        expect(armed.draining, `under high: no drain yet (${trimLines(armed)})`).toBe(false);

        /* The flood into the channel, one row a millisecond, every row
         * stamped after the channel's creation (inside the open window). */
        fake = await linkFakeServer();
        base = Date.now();
        let n = 0;
        const send = (k: number): void => {
          for (let i = 0; i < k; i++, n++)
            chW(fake!, chan, fake!.msgid(n & 0xfff, base + n), base + n, flooder, noise());
        };
        send(20);
        await fake.roundTrip(60_000);
        const rowBytes = (await ownerBytes(op, floodOwner)) / 20;
        expect(rowBytes, `${floodOwner} holds the 20 rows`).toBeGreaterThan(300);
        const floodBytes = Math.ceil(0.85 * C) - T + MARGIN;
        const more = Math.ceil(floodBytes / rowBytes) - 20;
        console.log(`owner-clip: row ${rowBytes} bytes; flooding ${more} more rows`);
        while (more > n - 20) {
          send(Math.min(500, more - (n - 20)));
          await fake.roundTrip(120_000);
        }

        s1 = await waitTrim(op, s => (s.deleted?.owner ?? 0) > (s0!.deleted?.owner ?? 0)
                                     && s.draining === false && (s.total ?? Infinity) <= 0.84 * C,
          DRAIN_WAIT_MS, 'drain finished');
        console.log(`owner-clip: s1 ${trimLines(s1)}`);
      } finally {
        try { await setFeature(op, 'HISTORY_MAP_SIZE_MB', 1024); } catch { /* */ }
        try { await setFeature(op, 'CHATHISTORY_LOW_WATERMARK', 75); } catch { /* */ }
        try { await setFeature(op, 'CHATHISTORY_USER_QUOTA_PCT', 10); } catch { /* */ }
        try { await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15); } catch { /* */ }
        if (fake) { try { await fake.squit(); } catch { /* */ } }
      }

      const evicted = s1!.deleted!.owner - s0!.deleted!.owner;
      expect(evicted, 'the drain evicted the flooder\'s oldest rows').toBeGreaterThanOrEqual(200);
      expect(s1!.deleted!.oldest - s0!.deleted!.oldest, 'owner path only: no oldest-overall eviction').toBe(0);
      expect(s1!.deleted!.emergency - s0!.deleted!.emergency, 'owner path only: no emergency eviction').toBe(0);
      expect(await ownerBytes(op, floodOwner), 'trimmed to its share').toBeLessThanOrEqual(share);

      /* The first 100 rows (one a millisecond from `base`) were evicted, and
       * H has been a member since before them: the window still covers
       * them unless the owner clip moved its start. */
      const before = await fedLine(op);
      const lo = new Date(base - 1000).toISOString();
      const hi = new Date(base + 100).toISOString();
      const page = await history(h!, `BETWEEN ${chan} timestamp=${lo} timestamp=${hi} 50`);
      expect(page.rows, 'the evicted rows are gone from every store').toEqual([]);
      const after = await fedLine(op);
      expect(after.unreceived, 'the evicted span is not received any more: the page fans out')
        .toBe(before.unreceived + 1);
    } finally {
      if (h) { try { h.send('QUIT'); h.close(); } catch { /* */ } }
      try { op.send('QUIT'); op.close(); } catch { /* */ }
    }
  }, 3_900_000);
});
