/**
 * Chathistory trim, Task 8: at the cap, a flooder only displaces its own
 * history.
 *
 * HISTORY_MAP_SIZE_MB is a real logical cap now: once the store's
 * accounted total is strictly above CHATHISTORY_HIGH_WATERMARK % of it, a
 * drain runs until it is at or below CHATHISTORY_LOW_WATERMARK %.  An
 * owner over its share (CHATHISTORY_USER_QUOTA_PCT % of the cap) loses
 * its own oldest rows, down to that share, before anyone else loses
 * anything; oldest-overall eviction runs only when nobody is over share.
 *
 * The test sizes a cap around the hub's real store (T bytes, its largest
 * named owner L1): the first share p in 1..20 % with C * p/100 > L1 + 256
 * KiB, C = T / (0.835 - p/100) rounded up to a MiB, so every existing
 * owner is under share and the store sits ~1.5 % under high.  HIGH 85,
 * LOW 84.  A fresh account writes 10 rows (its bytes and msgids are
 * recorded), then a fake P10 leaf forwards CH W rows for one account
 * until the store is 256 KiB over high.  Trimming the flooder to its
 * share takes the store to <= T + share <= 0.835 C, under low, so the
 * drain ends with the flooder at its share, nobody else touched, and no
 * oldest-overall eviction (no coverage floor).
 *
 * Preconditions: the hub's backfill is done (eviction waits for it), the
 * accounting is loaded, age-out has caught up and no drain is running.
 * After a deploy the boot scan and the backfill take tens of minutes at
 * 15 ms slices under valgrind, so the wait runs with
 * CHATHISTORY_TRIM_SLICE_MS 200 (a bed-only speedup) and sets 15 again
 * before the drain; `finally` restores every SET (MAP_SIZE 1024, LOW 75,
 * QUOTA_PCT 10, SLICE_MS 15).
 *
 * The quiet account is fresh (getTestAccount({ requireFresh: true }),
 * registered through AuthServ, then polled until SASL works): a pool
 * account's older rows could age out mid-run and move its bytes.  This bed
 * has e-mail verification off: REGISTER completes at once, no cookie.
 *
 * Side effects (plan note 18): the flooder's rows down to its share stay
 * on the bed and age out with retention.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { kcAdmin } from '../helpers/x3-keycloak.js';
import { randomBytes } from 'node:crypto';
import {
  RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick,
  getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import { createSaslBouncerClient, bouncerDisableHold } from '../helpers/bouncer.js';
import { createIrcOper } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import {
  trimStats, waitTrim, setFeature, ownerBytes, chW, type TrimStats,
} from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const MiB = 1 << 20;
const MARGIN = 262_144;
/** Backfill + accounting after a deploy, at 200 ms slices (plan: 1800 s). */
const PRE_WAIT_MS = 1_800_000;
/** The drain runs at the real 15 ms budget: ~4-5 owner rows a slice under
 * valgrind, a few thousand rows to take (the plan's 1200 s had no margin
 * for that on this bed). */
const DRAIN_WAIT_MS = 1_800_000;

const ceilMiB = (x: number): number => Math.ceil(x / MiB) * MiB;

function trimLines(s: TrimStats | undefined): string {
  if (!s) return '(none)';
  return s.raw.filter(l => /Logical size|Top owners|Trim:|Backlog|Last slice|Max slice|Memtable|Deleted/.test(l)).join(' | ');
}

/** 300 random characters (they do not compress: every row is ~as big). */
function noise(): string {
  return randomBytes(240).toString('base64').slice(0, 300);
}

/** Keycloak ids of the accounts freshSaslAccount() made; deleted when the file ends. */
const madeUsers: string[] = [];

afterAll(async () => {
  for (const id of madeUsers.splice(0)) {
    try { await kcAdmin.deleteUser(id); } catch (err) {
      console.warn(`could not delete Keycloak user ${id}: ${(err as Error).message}`);
    }
  }
}, 60_000);

/** A fresh account that SASL accepts: AuthServ REGISTER (e-mail
 * verification is off on this bed), then SASL polled until the account
 * has reached Keycloak through LDAP. */
async function freshSaslAccount(): Promise<{ account: string; password: string }> {
  const acc = await getTestAccount({ requireFresh: true });
  // Made in Keycloak through its admin API: X3 keeps its accounts there, and
  // AuthServ REGISTER only answers with the address of the web page.
  madeUsers.push(await kcAdmin.createUser({ username: acc.account, password: acc.password, email: acc.email }));
  for (let i = 0; i < 18; i++) {
    try {
      const probe = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('trfp') });
      try { await bouncerDisableHold(probe.client); } catch { /* */ }
      probe.client.send('QUIT');
      probe.client.close();
      return { account: acc.account, password: acc.password };
    } catch {
      await sleep(10_000);
    }
  }
  throw new Error(`${acc.account} never became usable for SASL`);
}

/** CHATHISTORY LATEST `chan` * 50, read to the end of its batch: the
 * msgids of the PRIVMSGs it replays. */
async function latestIds(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  c.send(`CHATHISTORY LATEST ${chan} * 50`);
  const open = await c.waitForParsedLine(
    m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === 'chathistory', 60_000);
  const id = open.params[0].slice(1);
  const ids: string[] = [];
  for (;;) {
    const m = await c.waitForParsedLine(
      x => (x.command === 'BATCH' && x.params[0] === `-${id}`)
        || (x.command === 'PRIVMSG' && x.tags.batch === id), 60_000);
    if (m.command === 'BATCH') break;
    if (m.tags.msgid) ids.push(m.tags.msgid);
  }
  return ids;
}

describe('chathistory trim: fair eviction at the cap', () => {
  it('a flooder over its share loses its own oldest rows, down to its share; nobody else loses any', async () => {
    const op = await createIrcOper(PRIMARY_SERVER);
    const id = uniqueId();
    const flooder = `fl${id}`;
    const floodOwner = `a:${flooder.toLowerCase()}`;
    let fake: FakeServer | null = null;
    let quiet: RawSocketClient | null = null;
    let quietAccount: string | null = null;
    let s0: TrimStats | undefined;
    let s1: TrimStats | undefined;
    let share = 0;
    let C = 0;
    let rowBytes = 0;
    let quietBytes = 0;
    let quietOwner = '';
    const quietIds: string[] = [];
    const chanQ = `#trimq-${id}`;
    const chanF = `#trimf-${id}`;

    try {
      try {
        /* The cap's STATS line first: without it the hub has no cap. */
        const first = await trimStats(op);
        expect(first.total, `STATS chathistory has a Logical size line: ${first.raw.join(' | ')}`).toBeDefined();
        expect(first.topOwners, 'STATS chathistory has a Top owners line').toBeDefined();

        await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 200);
        s0 = await waitTrim(op, s => s.acctLoaded && s.backfillDone && s.ageoutBacklog === false && !s.draining,
          PRE_WAIT_MS, 'backfill done, age-out caught up, no drain');
        await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15);

        /* The quiet account and its 10 rows. */
        const acc = await freshSaslAccount();
        quietAccount = acc.account;
        quietOwner = `a:${acc.account.toLowerCase()}`;
        const q = await createSaslBouncerClient(acc.account, acc.password, {
          nick: uniqueNick('trq'),
          extraCaps: ['draft/chathistory', 'batch', 'server-time', 'message-tags', 'echo-message'],
        });
        quiet = q.client;
        quiet.send(`JOIN ${chanQ}`);
        await quiet.waitForJoin(chanQ, undefined, 20_000);
        for (let i = 0; i < 10; i++) {
          const text = `quiet row ${i} ${uniqueId()}`;
          quiet.send(`PRIVMSG ${chanQ} :${text}`);
          const echo = await quiet.waitForParsedLine(
            m => m.command === 'PRIVMSG' && m.params[0] === chanQ && m.params[1] === text, 20_000);
          expect(echo.tags.msgid, 'echo-message carries the msgid').toBeTruthy();
          quietIds.push(echo.tags.msgid);
        }
        await sleep(1000);

        /* The cap, sized around the store as it is now. */
        s0 = await trimStats(op);
        const T = s0.total!;
        const L1 = Math.max(0, ...(s0.topOwners ?? []).filter(o => o.owner !== '-').map(o => o.bytes));
        let p = 0;
        for (let cand = 1; cand <= 20; cand++) {
          const c = ceilMiB(T / (0.835 - cand / 100));
          if ((c * cand) / 100 > L1 + MARGIN) { p = cand; C = c; break; }
        }
        console.log(`fairness: T=${T} L1=${L1} -> share ${p}% of cap ${C} (${C / MiB} MiB); s0 ${trimLines(s0)}`);
        expect(p, `a share of 1..20% clears the largest owner (${L1} bytes)`).toBeGreaterThan(0);
        share = Math.floor((C * p) / 100);
        quietBytes = await ownerBytes(op, quietOwner);
        expect(quietBytes, `${quietOwner} holds its rows`).toBeGreaterThan(0);
        expect(quietBytes).toBeLessThan(share);
        await setFeature(op, 'CHATHISTORY_USER_QUOTA_PCT', p);
        await setFeature(op, 'CHATHISTORY_HIGH_WATERMARK', 85);
        await setFeature(op, 'CHATHISTORY_LOW_WATERMARK', 84);
        await setFeature(op, 'HISTORY_MAP_SIZE_MB', C / MiB);
        const armed = await trimStats(op);
        expect(armed.cap).toBe(C);
        expect(armed.draining, `under high: no drain yet (${trimLines(armed)})`).toBe(false);

        /* The flood: 20 rows to size a row, then up to 256 KiB over high. */
        fake = await linkFakeServer();
        const base = Date.now() - 600_000;
        let n = 0;
        const send = (k: number): void => {
          for (let i = 0; i < k; i++, n++)
            chW(fake!, chanF, fake!.msgid(n & 0xfff, base + n), base + n, flooder, noise());
        };
        send(20);
        await fake.roundTrip(60_000);
        rowBytes = (await ownerBytes(op, floodOwner)) / 20;
        expect(rowBytes, `${floodOwner} holds the 20 rows`).toBeGreaterThan(300);
        const floodBytes = Math.ceil(0.85 * C) - T + MARGIN;
        const more = Math.ceil(floodBytes / rowBytes) - 20;
        console.log(`fairness: row ${rowBytes} bytes; flooding ${more} more rows (${floodBytes} bytes in all)`);
        const w0 = Date.now();
        while (more > n - 20) {
          send(Math.min(500, more - (n - 20)));
          await fake.roundTrip(120_000);
        }
        console.log(`fairness: ${n} CH W rows to ${chanF} stored in ${Date.now() - w0} ms`);

        s1 = await waitTrim(op, s => (s.deleted?.owner ?? 0) > (s0!.deleted?.owner ?? 0)
                                     && s.draining === false && (s.total ?? Infinity) <= 0.84 * C,
          DRAIN_WAIT_MS, 'drain finished');
        console.log(`fairness: s1 ${trimLines(s1)}`);
      } finally {
        try { await setFeature(op, 'HISTORY_MAP_SIZE_MB', 1024); } catch { /* */ }
        try { await setFeature(op, 'CHATHISTORY_LOW_WATERMARK', 75); } catch { /* */ }
        try { await setFeature(op, 'CHATHISTORY_USER_QUOTA_PCT', 10); } catch { /* */ }
        try { await setFeature(op, 'CHATHISTORY_TRIM_SLICE_MS', 15); } catch { /* */ }
        if (fake) { try { await fake.squit(); } catch { /* */ } }
      }

      const flood = await ownerBytes(op, floodOwner);
      console.log(`fairness: ${floodOwner} ${flood} bytes (share ${share}, row ${rowBytes}); `
        + `${quietOwner} ${quietBytes} bytes before`);
      expect(flood, 'trimmed to its share').toBeLessThanOrEqual(share);
      expect(flood, 'trimmed to its share, not wiped').toBeGreaterThan(share - 2 * rowBytes);
      expect(await ownerBytes(op, quietOwner), 'the quiet account keeps every byte').toBe(quietBytes);
      expect(await latestIds(quiet!, chanQ)).toEqual(expect.arrayContaining(quietIds));
      expect((s1!.deleted!.owner) - (s0!.deleted!.owner)).toBeGreaterThanOrEqual(1);
      expect(s1!.deleted!.oldest - s0!.deleted!.oldest, 'nobody was over share but the flooder: no oldest-overall').toBe(0);
    } finally {
      if (quiet) {
        try { await bouncerDisableHold(quiet); } catch { /* */ }
        try { quiet.send('QUIT'); quiet.close(); } catch { /* */ }
      }
      if (quietAccount) releaseTestAccount(quietAccount);
      try { op.send('QUIT'); op.close(); } catch { /* */ }
    }
  }, 3_900_000);
});
