/**
 * Readers for the chathistory trimmer's STATS lines (Tasks 5-11 of the
 * chathistory-trim plan).
 *
 * `STATS chathistory <server>` is answered with RPL_STATSDEBUG (249) lines
 * prefixed `H :` and ends with RPL_ENDOFSTATS (219).  The trimmer adds:
 *
 *   H :  Trim: backfill <done|running (N rows)>, accounting <loaded|scanning>
 *                                                (Task 5 printed the
 *                                                 accounting part alone; the
 *                                                 matches below are
 *                                                 unanchored)
 *   H :  Owner <key> = <bytes> bytes[ (partial: accounting scanning)]
 *                                                (`STATS chathistory
 *                                                 <server> <owner|me>`: the
 *                                                 one line of that form; the
 *                                                 suffix while the boot scan
 *                                                 runs)
 *   H :  Backlog: age-out <yes|no>, oldest indexed row <S|unknown>s old
 *   H :  Last slice: <ms> ms (<phase>), max <ms> ms (<phase>)
 *                                                (phases: ageout, backfill,
 *                                                 scan, evict, tsweep,
 *                                                 cleanup, incarnation,
 *                                                 emergency, none)
 *   H :  Max slice: <ms> ms (<phase>): walk <us> us, commit <us> us, cleanup <us> us, hint <us> us, <n> seeks
 *   H :  Memtable deletes: messages=<n> msgid_index=<n> reply_index=<n> by_time=<n> by_owner=<n>
 *                                                (Task 8 fix round: the
 *                                                 longest slice broken down;
 *                                                 tombstones still in each
 *                                                 trimmed CF's memtables)
 *   H :  Deleted: ageout=<n> owner=<n> oldest=<n> emergency=<n> backfill=<n> incarnation=<n>
 *                                                (Task 7)
 *   H :  Logical size: <total> bytes of cap <cap> bytes (<pct>%), high=<h>% low=<l>%, eviction <idle|draining>
 *   H :  Top owners: <owner>=<bytes> ...          (up to 5, largest first; ` none`)
 *                                                (Task 8: they replace the
 *                                                 `State:` and `Watermarks:`
 *                                                 lines)
 *   H :  Coverage: <n> days advertised (configured <n>, floor <S>s old|none)
 *                                                (Task 10: what CH A S / R
 *                                                 tell peers -- the configured
 *                                                 retention, or less once
 *                                                 oldest-overall eviction left
 *                                                 a coverage floor inside it)
 *
 * `STATS chathistoryads` (any fork server, its own view) lists each storage
 * peer as `A :  <server>: STORE retention=<n> days (updated <time>)`: the
 * last CH A S / CH A R that server sent (leafAdDays), then ` features=K`
 * when its CH A S carried the children-request letter (adFeatures; W5
 * Task 14).
 *
 * The bed charges opers fake lag, so every poll here sends ONE command and
 * waits for its 219 before the next.
 */
import type { RawSocketClient } from './ircv3-client.js';
import type { FakeServer } from './fake-server.js';
import { HUB_NAME } from './topology.js';

export { HUB_NAME };

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** How long one STATS reply may take: the bed hub runs under valgrind, and
 * a hub older than Task 7 stalls its main loop ~20 s every 5 min in the
 * full-scan retention purge the trimmer's age-out replaced. */
const STATS_REPLY_MS = 45_000;

/** `Deleted:` -- the rows each trim path has deleted since the start. */
export interface TrimDeleted {
  ageout: number;
  owner: number;
  oldest: number;
  emergency: number;
  backfill: number;
  incarnation: number;
}

export interface TrimStats {
  /** The boot accounting scan has finished (owner totals are complete). */
  acctLoaded: boolean;
  /** Every pre-existing row is indexed (`backfill done`). */
  backfillDone: boolean;
  /** `backfill running (N rows)`: the rows walked since the server started. */
  backfillRows?: number;
  /** `Retention: N days`, when the line is present. */
  retentionDays?: number;
  /** `Backlog: age-out yes|no` (undefined without the line). */
  ageoutBacklog?: boolean;
  /** `oldest indexed row <S>s old`: the first row the last age-out slice
   * read (undefined when `unknown` or without the line). */
  oldestIndexedAgeS?: number;
  /** `Last slice: <ms> ms (<phase>)`. */
  lastSliceMs?: number;
  lastSlicePhase?: string;
  /** `max <ms> ms`: the longest slice since the start or the last reset
   * (setting CHATHISTORY_TRIM_SLICE_MS resets it). */
  maxSliceMs?: number;
  /** The phase that slice ran (`max <ms> ms (<phase>)`). */
  maxSlicePhase?: string;
  /** `Deleted:` (undefined without the line). */
  deleted?: TrimDeleted;
  /** `Logical size:` -- the bytes the trimmer accounts (undefined without the line). */
  total?: number;
  /** The cap in bytes (`HISTORY_MAP_SIZE_MB` << 20; 0 = no cap). */
  cap?: number;
  /** The watermarks as the trimmer applies them. */
  highPct?: number;
  lowPct?: number;
  /** `eviction draining` (a drain is under way) vs `idle`. */
  draining?: boolean;
  /** `Top owners:` -- up to five, largest first ([] for `none`). */
  topOwners?: { owner: string; bytes: number }[];
  /** `Max slice:` -- where the longest slice's time went (undefined without the line). */
  maxBreakdown?: { walkUs: number; commitUs: number; cleanupUs: number; hintUs: number; seeks: number };
  /** `Memtable deletes:` -- per CF name (undefined without the line). */
  memtableDeletes?: Record<string, number>;
  /** `Coverage: <n> days advertised`: the retention peers are told (undefined without the line). */
  coverageDays?: number;
  /** `(configured <n>, ...)`: CHATHISTORY_RETENTION. */
  configuredDays?: number;
  /** `floor <S>s old`: the coverage floor's age (undefined for `none` or without the line). */
  coverageFloorAgeS?: number;
  /** Every 249 text of the reply, in order. */
  raw: string[];
}

/** Send one STATS line and collect its 249 texts up to the 219. */
async function statsLines(op: RawSocketClient, line: string): Promise<string[]> {
  op.clearRawBuffer();
  op.send(line);
  const out: string[] = [];
  for (;;) {
    const m = await op.waitForParsedLine(
      x => x.command === '249' || x.command === '219', STATS_REPLY_MS);
    if (m.command === '219') break;
    out.push(m.params[m.params.length - 1] ?? '');
  }
  return out;
}

/** `STATS chathistory <server>`. */
export async function trimStats(op: RawSocketClient, server = HUB_NAME): Promise<TrimStats> {
  const raw = await statsLines(op, `STATS chathistory ${server}`);
  const ret = raw.map(l => /Retention: (\d+) days/.exec(l)).find(m => m);
  const bf = raw.map(l => /Trim: backfill running \((\d+) rows\)/.exec(l)).find(m => m);
  const bl = raw.map(l => /Backlog: age-out (yes|no), oldest indexed row (\d+|unknown)s old/.exec(l))
    .find(m => m);
  const ls = raw.map(l => /Last slice: (\d+) ms \((\w+)\), max (\d+) ms(?: \((\w+)\))?/.exec(l)).find(m => m);
  const dl = raw.map(l => /Deleted: ageout=(\d+) owner=(\d+) oldest=(\d+) emergency=(\d+) backfill=(\d+) incarnation=(\d+)/.exec(l))
    .find(m => m);
  const lsz = raw.map(l => /Logical size: (\d+) bytes of cap (\d+) bytes \(\d+%\), high=(\d+)% low=(\d+)%, eviction (idle|draining)/.exec(l))
    .find(m => m);
  const top = raw.map(l => /Top owners:(.*)$/.exec(l)).find(m => m);
  const mx = raw.map(l => /Max slice: \d+ ms \(\w+\): walk (\d+) us, commit (\d+) us, cleanup (\d+) us, hint (\d+) us, (\d+) seeks/.exec(l))
    .find(m => m);
  const md = raw.map(l => /Memtable deletes:(.*)$/.exec(l)).find(m => m);
  const cov = raw.map(l => /Coverage: (\d+) days advertised \(configured (-?\d+), floor (?:(\d+)s old|none)\)/.exec(l))
    .find(m => m);
  return {
    acctLoaded: raw.some(l => /Trim: .*accounting loaded/.test(l)),
    backfillDone: raw.some(l => /Trim: backfill done/.test(l)),
    backfillRows: bf ? Number(bf[1]) : undefined,
    retentionDays: ret ? Number(ret[1]) : undefined,
    ageoutBacklog: bl ? bl[1] === 'yes' : undefined,
    oldestIndexedAgeS: bl && bl[2] !== 'unknown' ? Number(bl[2]) : undefined,
    lastSliceMs: ls ? Number(ls[1]) : undefined,
    lastSlicePhase: ls ? ls[2] : undefined,
    maxSliceMs: ls ? Number(ls[3]) : undefined,
    maxSlicePhase: ls ? ls[4] : undefined,
    deleted: dl
      ? {
          ageout: Number(dl[1]), owner: Number(dl[2]), oldest: Number(dl[3]),
          emergency: Number(dl[4]), backfill: Number(dl[5]), incarnation: Number(dl[6]),
        }
      : undefined,
    total: lsz ? Number(lsz[1]) : undefined,
    cap: lsz ? Number(lsz[2]) : undefined,
    highPct: lsz ? Number(lsz[3]) : undefined,
    lowPct: lsz ? Number(lsz[4]) : undefined,
    draining: lsz ? lsz[5] === 'draining' : undefined,
    topOwners: top
      ? top[1].trim().split(/\s+/).filter(t => t && t !== 'none').map(t => {
          const eq = t.lastIndexOf('=');
          return { owner: t.slice(0, eq), bytes: Number(t.slice(eq + 1)) };
        })
      : undefined,
    maxBreakdown: mx
      ? { walkUs: Number(mx[1]), commitUs: Number(mx[2]), cleanupUs: Number(mx[3]), hintUs: Number(mx[4]), seeks: Number(mx[5]) }
      : undefined,
    memtableDeletes: md
      ? Object.fromEntries(md[1].trim().split(/\s+/).filter(t => t.includes('=')).map(t => {
          const eq = t.lastIndexOf('=');
          return [t.slice(0, eq), Number(t.slice(eq + 1))];
        }))
      : undefined,
    coverageDays: cov ? Number(cov[1]) : undefined,
    configuredDays: cov ? Number(cov[2]) : undefined,
    coverageFloorAgeS: cov && cov[3] !== undefined ? Number(cov[3]) : undefined,
    raw,
  };
}

/** `STATS chathistoryads` on `op`'s own server: the retention it holds for
 * the storage server `server` (its `A :  <server>: STORE retention=<n> days`
 * line -- the last CH A S / CH A R that server sent), or undefined when it
 * lists no such line (no advertisement, or the link is gone). */
export async function leafAdDays(op: RawSocketClient, server = HUB_NAME): Promise<number | undefined> {
  const raw = await statsLines(op, 'STATS chathistoryads');
  const want = `${server}: STORE retention=`.toLowerCase();
  for (const l of raw) {
    const at = l.toLowerCase().indexOf(want);
    if (at < 0) continue;
    const m = /^(-?\d+) days/.exec(l.slice(at + want.length));
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** `STATS chathistoryads` on `op`'s own server: the feature letters it holds
 * for the storage server `server` -- the ` features=<letters>` its STORE line
 * carries after `(updated …)` (CH A S <days> [<letters>]; K = it answers the
 * children request, W5 Task 14).  '' for a STORE line without them,
 * undefined when it lists no such line. */
export async function adFeatures(op: RawSocketClient, server = HUB_NAME): Promise<string | undefined> {
  const raw = await statsLines(op, 'STATS chathistoryads');
  const want = `${server}: STORE retention=`.toLowerCase();
  for (const l of raw) {
    if (!l.toLowerCase().includes(want)) continue;
    const m = / features=(\S+)/.exec(l);
    return m ? m[1] : '';
  }
  return undefined;
}

/** Poll `ok` every second until it returns true, or throw `<what> not seen
 * within <ms> ms` (`what` may be a function, read at that point: it can
 * name the last value `ok` saw).  A throw inside `ok` (an unanswered STATS)
 * is "not yet"; `ok` is always tried at least once, even when one try
 * outlasts `ms`. */
export async function expectWithin(
  ms: number,
  ok: () => Promise<boolean>,
  what: string | (() => string) = 'condition',
): Promise<void> {
  const deadline = Date.now() + ms;
  let lastErr = '';
  for (;;) {
    try {
      if (await ok()) return;
      lastErr = '';
    } catch (e) {
      lastErr = ` (last try threw: ${(e as Error).message})`;
    }
    if (Date.now() + 1000 > deadline)
      throw new Error(`${typeof what === 'function' ? what() : what} not seen within ${ms} ms${lastErr}`);
    await sleep(1000);
  }
}

/** Rows deleted by the paths that subtract from the owner totals (every
 * path but the backfill's: it only deletes rows it never counted). */
export function countedDeletes(s: TrimStats): number | undefined {
  const d = s.deleted;
  return d ? d.ageout + d.owner + d.oldest + d.emergency + d.incarnation : undefined;
}

/** `STATS chathistory <server> <owner>` (`me` = the asking client's own
 * bucket): the owner's accounted bytes.  Throws when the reply has no
 * Owner line (a server without the trimmer answers with the full report). */
export async function ownerBytes(op: RawSocketClient, owner: string, server = HUB_NAME): Promise<number> {
  return (await ownerLine(op, owner, server)).bytes;
}

/** `STATS chathistory <server> <owner>`'s Owner line: the owner key the
 * server looked up (for `me`, the asker's own bucket) and its bytes. */
export async function ownerLine(
  op: RawSocketClient, owner: string, server = HUB_NAME,
): Promise<{ key: string; bytes: number }> {
  const raw = await statsLines(op, `STATS chathistory ${server} ${owner}`);
  const m = raw.map(l => /Owner (\S+) = (\d+) bytes/.exec(l)).find(x => x);
  if (!m)
    throw new Error(`no Owner line for ${owner} in: ${raw.join(' | ')}`);
  return { key: m[1], bytes: Number(m[2]) };
}

/** Poll trimStats every 3 s until `ok`, or throw `<what> not seen within <ms> ms`. */
export async function waitTrim(
  op: RawSocketClient,
  ok: (s: TrimStats) => boolean,
  timeoutMs: number,
  what: string,
): Promise<TrimStats> {
  const deadline = Date.now() + timeoutMs;
  let last: TrimStats | undefined;
  for (;;) {
    try {
      last = await trimStats(op);
      if (ok(last)) return last;
    } catch {
      /* an unanswered STATS (purge stall) is "not yet", never a verdict */
    }
    if (Date.now() + 3000 > deadline)
      throw new Error(`${what} not seen within ${timeoutMs} ms; last: ${last ? last.raw.join(' | ') : 'no reply'}`);
    await sleep(3000);
  }
}

/** `SET <name> <value>` on the asking oper's server, then 500 ms to settle. */
export async function setFeature(op: RawSocketClient, name: string, value: string | number): Promise<void> {
  op.send(`SET ${name} ${value}`);
  await sleep(500);
}

/** One plain-text write forward from the fake server:
 * `<YY> CH W <target> <msgid> <sec>.<ms3> fz!fz@fuzz.example <account> P :<text>`
 * (`account` "*" = none). */
export function chW(fake: FakeServer, target: string, msgid: string, tsMs: number, account: string, text: string): void {
  const sec = Math.floor(tsMs / 1000);
  const ms3 = String(tsMs % 1000).padStart(3, '0');
  fake.send(`${fake.numeric} CH W ${target} ${msgid} ${sec}.${ms3} fz!fz@fuzz.example ${account} P :${text}`);
}
