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
 *   H :  Owner <key> = <bytes> bytes              (`STATS chathistory
 *                                                 <server> <owner|me>`: the
 *                                                 one line of that form)
 *
 * The bed charges opers fake lag, so every poll here sends ONE command and
 * waits for its 219 before the next.
 */
import type { RawSocketClient } from './ircv3-client.js';
import type { FakeServer } from './fake-server.js';
import { HUB_NAME } from './topology.js';

export { HUB_NAME };

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** How long one STATS reply may take: the bed hub runs under valgrind and
 * its retention purge stalls the main loop ~20 s every 5 min until the
 * trimmer's age-out replaces it (Task 7). */
const STATS_REPLY_MS = 45_000;

export interface TrimStats {
  /** The boot accounting scan has finished (owner totals are complete). */
  acctLoaded: boolean;
  /** Every pre-existing row is indexed (`backfill done`). */
  backfillDone: boolean;
  /** `backfill running (N rows)`: the rows walked since the server started. */
  backfillRows?: number;
  /** `Retention: N days`, when the line is present. */
  retentionDays?: number;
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
  return {
    acctLoaded: raw.some(l => /Trim: .*accounting loaded/.test(l)),
    backfillDone: raw.some(l => /Trim: backfill done/.test(l)),
    backfillRows: bf ? Number(bf[1]) : undefined,
    retentionDays: ret ? Number(ret[1]) : undefined,
    raw,
  };
}

/** `STATS chathistory <server> <owner>` (`me` = the asking client's own
 * bucket): the owner's accounted bytes.  Throws when the reply has no
 * Owner line (a server without the trimmer answers with the full report). */
export async function ownerBytes(op: RawSocketClient, owner: string, server = HUB_NAME): Promise<number> {
  const raw = await statsLines(op, `STATS chathistory ${server} ${owner}`);
  const m = raw.map(l => /Owner (\S+) = (\d+) bytes/.exec(l)).find(x => x);
  if (!m)
    throw new Error(`no Owner line for ${owner} in: ${raw.join(' | ')}`);
  return Number(m[2]);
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
