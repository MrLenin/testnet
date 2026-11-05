/**
 * Chathistory trim, Task 10: peers see the coverage that is left after
 * eviction.
 *
 * A storage server tells its peers how far back its history goes: CH A S
 * <days> when a link comes up (END_OF_BURST), CH A R <days> when it
 * changes.  The peers route federated CHATHISTORY queries by it
 * (server_retention_covers).  Until Task 10 that value was always
 * CHATHISTORY_RETENTION -- but once oldest-overall eviction (the cap, or a
 * full store's emergency slice) deletes rows inside retention, the store
 * no longer reaches back that far: rows older than the coverage floor
 * (the newest ms such a delete took) may be gone.  The value advertised is
 * now htc_effective_days(retention, floor, now): the configured retention,
 * or the whole days the floor still reaches back (at least 1).  It is sent
 * again (CH A R) whenever it changes -- when an eviction slice moves the
 * floor, when the floor ages a day, when retention passes it and it is
 * cleared, when CHATHISTORY_RETENTION changes -- and only then.
 *
 * The hub's own client ISUPPORT (evilnet/CHATHISTORYRETENTION) keeps the
 * configured value: only the CH A wire carries the coverage.  Peers
 * recompute their ISUPPORT from the CH A values they hold (plan note 11,
 * accepted: a relay-only or narrower peer's clients see the hub's real
 * coverage).
 *
 * The test: a fake P10 server forwards 2000 CH W rows stamped ~3 days ago
 * (so the store holds rows inside retention whatever the bed's own history
 * is), the cap is set just under the store (HISTORY_MAP_SIZE_MB = total /
 * 0.86, HIGH 85, LOW 84, CHATHISTORY_USER_QUOTA off so the drain goes
 * straight to oldest-overall), and the drain deletes ~2-3 % of the hub's
 * oldest rows.  Then:
 *   - the hub's STATS Coverage line shows fewer days than configured;
 *   - the leaf's STATS chathistoryads shows that value for the hub within
 *     15 s, without a relink (CH A R);
 *   - across a leaf split: the hub alone still offers its clients the
 *     configured ISUPPORT value, the leaf drops the hub's entry, and after
 *     the relink the leaf holds the coverage again (CH A S at the link).
 *
 * The Coverage line is checked BEFORE anything is changed: a hub without
 * it (older than Task 10) cannot pass, and the drain below is not undone.
 *
 * Preconditions: the leaf (nefarious2) is up and linked to the hub; the
 * hub's backfill is done, its accounting loaded, age-out caught up and no
 * drain running.  The waits run with CHATHISTORY_TRIM_SLICE_MS 200 (a
 * bed-only speedup, as in the fairness test); `finally` restores every
 * SET (MAP_SIZE 1024, QUOTA TRUE, LOW 75, SLICE_MS 15).
 *
 * Side effects (plan note 18): the drain evicts a few % of the hub's
 * oldest history and leaves a coverage floor; it clears itself once
 * retention passes it (at most CHATHISTORY_RETENTION days).
 */
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  RawSocketClient, createRawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  uniqueId, uniqueNick, isSecondaryServerAvailable,
} from '../helpers/index.js';
import { createIrcOper } from '../helpers/s2s-wire.js';
import { acrossLeafSplit, leafLinked } from '../helpers/bed-control.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import {
  trimStats, waitTrim, setFeature, chW, leafAdDays, expectWithin, HUB_NAME, type TrimStats,
} from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const MiB = 1 << 20;
const DAY_MS = 86_400_000;
/** Backfill + accounting after a deploy, at 200 ms slices. */
const PRE_WAIT_MS = 600_000;
const DRAIN_WAIT_MS = 1_200_000;
const ROWS = 2000;
/** The pre-drain leaf-matches-hub check can straddle a day boundary: the
 * hub's own Coverage figure (htc_effective_days, clamped by "now") can
 * tick over a day before the leaf's last CH A S/R catches up, and CH A R
 * is only resent when a maintenance tick notices the floor aged a day.
 * One maintenance interval (plus margin) covers that skew. */
const MAINT_SKEW_WAIT_MS = 310_000;

/** Top-level: describe.skipIf / a beforeAll would decide too late. */
const leafUp = await isSecondaryServerAvailable();
if (!leafUp)
  console.log(`chathistory-trim-coverage: skipped -- the leaf (${SECONDARY_SERVER.host}:${SECONDARY_SERVER.port}) is not reachable; the test reads its STATS chathistoryads`);

function trimLines(s: TrimStats | undefined): string {
  if (!s) return '(none)';
  return s.raw.filter(l => /Logical size|Coverage|Retention|Trim:|Backlog|Deleted/.test(l)).join(' | ');
}

/** 300 random characters (they do not compress: every row is ~as big). */
function noise(): string {
  return randomBytes(240).toString('base64').slice(0, 300);
}

/** A fresh client on the hub: its evilnet/CHATHISTORYRETENTION ISUPPORT
 * value (seconds), read from the 005s up to the end of the MOTD. */
async function hubRetentionIsupport(): Promise<string | undefined> {
  const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  try {
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('trcv'));
    await c.waitForParsedLine(m => m.command === '376' || m.command === '422', 30_000);
    let value: string | undefined;
    for (const l of c.allLines) {
      if (!/ 005 /.test(l)) continue;
      const body = l.replace(/^(@\S+ )?:\S+ 005 \S+ /, '').replace(/ :are supported.*$/, '');
      for (const t of body.split(' ')) {
        const [k, v] = t.split('=');
        if (k === 'evilnet/CHATHISTORYRETENTION') value = v ?? '';
      }
    }
    return value;
  } finally {
    try { c.send('QUIT'); c.close(); } catch { /* */ }
  }
}

describe('chathistory trim: peers see the coverage left after eviction', () => {
  it('CH A R carries the coverage an oldest-overall drain leaves, CH A S carries it at the link, the hub ISUPPORT stays configured', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }
    const hubOp = await createIrcOper(PRIMARY_SERVER);
    const leafOp = await createIrcOper(SECONDARY_SERVER);
    const id = uniqueId();
    const chan = `#trimcov-${id}`;
    let fake: FakeServer | null = null;
    let s1: TrimStats | undefined;
    let s2: TrimStats | undefined;
    let leafBefore: number | undefined;

    try {
      expect(await leafLinked(hubOp), 'the leaf is linked to the hub').toBe(true);

      /* The Coverage line first: a hub without it cannot pass, and the
       * drain below cannot be undone. */
      const first = await trimStats(hubOp);
      expect(first.coverageDays, `STATS chathistory has a Coverage line: ${first.raw.join(' | ')}`).toBeDefined();
      await expectWithin(MAINT_SKEW_WAIT_MS,
        async () => (leafBefore = await leafAdDays(leafOp, HUB_NAME)) === first.coverageDays,
        () => `the leaf holding ${first.coverageDays} days for ${HUB_NAME} before the drain (last seen ${leafBefore})`);
      console.log(`coverage: before -- hub ${trimLines(first)}; leaf holds ${leafBefore} days for ${HUB_NAME}`);

      try {
        await setFeature(hubOp, 'CHATHISTORY_TRIM_SLICE_MS', 200);
        await waitTrim(hubOp, s => s.acctLoaded && s.backfillDone && s.ageoutBacklog === false && !s.draining,
          PRE_WAIT_MS, 'trim idle');

        /* 2000 rows ~3 days old: rows inside retention, whatever the bed holds. */
        fake = await linkFakeServer();
        const base = Date.now() - 3 * DAY_MS;
        for (let i = 0; i < ROWS; i++) {
          chW(fake, chan, fake.msgid(i & 0xfff, base + i), base + i, '*', noise());
          if (i % 500 === 499) await fake.roundTrip(120_000);
        }
        await fake.roundTrip(120_000);

        s1 = await trimStats(hubOp);
        console.log(`coverage: s1 ${trimLines(s1)}`);
        expect(s1.total, 'a 1 MiB floor on the cap needs a store above it').toBeGreaterThan(4 * MiB);
        await setFeature(hubOp, 'CHATHISTORY_USER_QUOTA', 'FALSE');
        await setFeature(hubOp, 'CHATHISTORY_HIGH_WATERMARK', 85);
        await setFeature(hubOp, 'CHATHISTORY_LOW_WATERMARK', 84);
        const mb = Math.max(1, Math.floor(s1.total! / 0.86 / MiB));
        await setFeature(hubOp, 'HISTORY_MAP_SIZE_MB', mb);
        console.log(`coverage: cap ${mb} MiB over a ${s1.total} byte store`);
        s2 = await waitTrim(hubOp, s => (s.deleted?.oldest ?? 0) > (s1!.deleted?.oldest ?? 0) && s.draining === false,
          DRAIN_WAIT_MS, 'oldest-overall drain');
        console.log(`coverage: s2 ${trimLines(s2)}`);
      } finally {
        try { await setFeature(hubOp, 'HISTORY_MAP_SIZE_MB', 1024); } catch { /* */ }
        try { await setFeature(hubOp, 'CHATHISTORY_USER_QUOTA', 'TRUE'); } catch { /* */ }
        try { await setFeature(hubOp, 'CHATHISTORY_LOW_WATERMARK', 75); } catch { /* */ }
        try { await setFeature(hubOp, 'CHATHISTORY_TRIM_SLICE_MS', 15); } catch { /* */ }
        if (fake) { try { await fake.squit(); } catch { /* */ } }
      }

      const cov = s2!.coverageDays!;
      expect(cov).toBeGreaterThanOrEqual(1);
      expect(cov).toBeLessThan(s2!.configuredDays!);
      expect(s2!.coverageFloorAgeS, 'the drain left a coverage floor').toBeDefined();

      /* CH A R: the leaf hears the new value without a relink. */
      let seen: number | undefined;
      await expectWithin(15_000, async () => (seen = await leafAdDays(leafOp, HUB_NAME)) === cov,
        () => `the leaf holding ${cov} days for ${HUB_NAME} (CH A R; last seen ${seen})`);
      console.log(`coverage: leaf held ${leafBefore} days before the drain, ${seen} after (hub configured ${s2!.configuredDays})`);

      /* CH A S: across a split the leaf drops the hub's entry, and the
       * relink's advertisement carries the coverage again.  The hub alone
       * offers its clients its configured retention, not the coverage. */
      let alone: string | undefined;
      await acrossLeafSplit(hubOp, async () => {
        alone = await hubRetentionIsupport();
        await expectWithin(15_000, async () => (await leafAdDays(leafOp, HUB_NAME)) === undefined,
          `the leaf dropping ${HUB_NAME}'s advertisement at the split`);
      });
      expect(alone, 'the hub alone: its own ISUPPORT stays the configured retention')
        .toBe(String(s2!.configuredDays! * 86400));
      await expectWithin(30_000, async () => (seen = await leafAdDays(leafOp, HUB_NAME)) === cov,
        () => `the leaf holding ${cov} days for ${HUB_NAME} after the relink (CH A S; last seen ${seen})`);
    } finally {
      try { hubOp.send('QUIT'); hubOp.close(); } catch { /* */ }
      try { leafOp.send('QUIT'); leafOp.close(); } catch { /* */ }
    }
  }, 1_800_000);
});
