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
import { LEAF_NAME, createIrcOper, linkedServers, splitAndHeal } from './s2s-wire.js';
import { PRIMARY_SERVER, createClientOnServer } from './ircv3-client.js';
import { uniqueId } from './cap-bundles.js';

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

// ---------------------------------------------------------------------------
// Staging: restart X3, split the leaf, read what X3 saved.  Disruptive: only
// from a test gated by RUN_RESTART_TESTS, alone, under the bed lock.
// ---------------------------------------------------------------------------

/** The servers the hub's LINKS lists on the normal bed (lower-case). */
export const BED_LINKS: readonly string[] = [
  'leaf.fractalrealities.net',
  'upstream.fractalrealities.net',
  'x3.services',
];

async function closeQuietly(c: RawSocketClient | undefined): Promise<void> {
  if (!c) return;
  try { c.send('QUIT'); } catch { /* gone */ }
  try { c.close(); } catch { /* gone */ }
}

/** The names the hub's LINKS lists now, or null while LINKS goes unanswered. */
async function hubLinks(oper: RawSocketClient): Promise<Set<string> | null> {
  try {
    return await linkedServers(oper, 10_000);
  } catch {
    return null;
  }
}

/** The containers that are servers of the bed's network: each one that runs
 * is a row of the hub's LINKS once it has linked. */
export const SERVER_CONTAINERS: readonly string[] = [
  'nefarious', 'nefarious2', 'nefarious3', 'nefarious4', 'nefarious5', 'nefarious6', 'nefarious7',
  'nefarious-upstream', 'x3',
];

/**
 * Wait until the hub's LINKS lists as many servers as the bed has server
 * containers running: every server that is up has linked back.
 *
 * For a file that stopped a server (hub2, for the two-fork-server prod
 * graph) and started it again.  `docker start` returns at once, and hub2
 * with the four servers behind it takes about two minutes to link.  A file
 * that begins in that time meets a hub that knows history stores are away
 * (its chathistory pages are marked partial and carry no end tag) and a map
 * that still grows under any counters check.  Throws naming the count it
 * reached.
 */
export async function bedWhole(timeoutMs = 240_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let oper: RawSocketClient | undefined;
  let seen = 0;
  let want = 0;
  try {
    for (;;) {
      want = SERVER_CONTAINERS.filter((c) => {
        try { return isRunning(c); } catch { return false; }
      }).length;
      try {
        oper ??= await createIrcOper(PRIMARY_SERVER);
        const links = await hubLinks(oper);
        if (links) {
          seen = links.size;
          if (seen >= want) return;
        }
      } catch {
        await closeQuietly(oper);
        oper = undefined;
      }
      if (Date.now() >= deadline) {
        throw new Error(`the bed is not whole after ${timeoutMs} ms: the hub's LINKS lists ${seen} servers, `
          + `${want} server containers run`);
      }
      await sleep(3000);
    }
  } finally {
    await closeQuietly(oper);
  }
}

/** hub2's container: the third fork server of the bed's multi profile. */
export const HUB2_CONTAINER = 'nefarious3';

/**
 * Stop hub2's container, for a file whose cases need the prod graph of two
 * fork servers (hub and leaf) and assert that hub2 is not linked.  Call it
 * in beforeAll and hand what it returns to hub2Back() in afterAll.
 * @returns true when hub2 was running and this call stopped it.
 */
export function hub2Away(): boolean {
  try {
    if (!isRunning(HUB2_CONTAINER)) return false;
    run('docker', ['stop', HUB2_CONTAINER]);
    return true;
  } catch (err) {
    console.warn(`could not stop hub2 (${HUB2_CONTAINER}): ${(err as Error).message}`);
    return false;
  }
}

/** Start hub2 again when hub2Away() stopped it, and wait for the whole bed. */
export async function hub2Back(stopped: boolean): Promise<void> {
  if (!stopped) return;
  try {
    run('docker', ['start', HUB2_CONTAINER]);
  } catch (err) {
    console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
  }
  await bedWhole();
}

/**
 * Wait until an oper on the hub sees all of BED_LINKS in LINKS, and ChanServ
 * answers (a message to `X3` comes back as a NOTICE naming its token).
 * Throws naming what is missing.
 */
export async function assertBedLinks(timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let oper: RawSocketClient | undefined;
  let user: RawSocketClient | undefined;
  let missing: string[] = [...BED_LINKS];
  try {
    for (;;) {
      try {
        oper ??= await createIrcOper(PRIMARY_SERVER);
        const seen = await hubLinks(oper);
        if (seen) {
          missing = BED_LINKS.filter((n) => !seen.has(n));
          if (missing.length === 0) break;
        }
      } catch (e) {
        missing = [`(hub oper: ${(e as Error).message})`];
        await closeQuietly(oper);
        oper = undefined;
      }
      if (Date.now() >= deadline) {
        throw new Error(`the bed's links are not all up after ${timeoutMs} ms; missing: ${missing.join(', ')}`);
      }
      await sleep(3000);
    }
    // the links are there: ChanServ must answer too
    let answered = false;
    while (!answered) {
      try {
        if (!user) {
          user = await createClientOnServer(PRIMARY_SERVER);
          user.register(`bl${uniqueId()}`.slice(0, 15));
          await user.waitForNumeric('001', 15_000);
          await sleep(500);
        }
        const tok = `bl${uniqueId()}`;
        user.send(`PRIVMSG X3 :${tok}`);
        const stopAt = Math.min(deadline, Date.now() + 3000);
        while (Date.now() < stopAt) {
          if (user.allLines.some((l) => /^:X3!\S* NOTICE /.test(l) && l.includes(tok))) { answered = true; break; }
          await sleep(100);
        }
      } catch {
        await closeQuietly(user);
        user = undefined;
      }
      if (!answered && Date.now() >= deadline) {
        throw new Error(`the bed's links are up but ChanServ (X3) did not answer within ${timeoutMs} ms`);
      }
      if (!answered) await sleep(300);
    }
  } finally {
    await closeQuietly(oper);
    await closeQuietly(user);
  }
}

/** Poll the hub's LINKS until x3.services is present (`want`) or absent. */
async function waitX3Listed(want: boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let oper: RawSocketClient | undefined;
  try {
    while (Date.now() < deadline) {
      try {
        oper ??= await createIrcOper(PRIMARY_SERVER);
        const seen = await hubLinks(oper);
        if (seen && seen.has('x3.services') === want) return true;
      } catch {
        await closeQuietly(oper);
        oper = undefined;
      }
      await sleep(2000);
    }
    return false;
  } finally {
    await closeQuietly(oper);
  }
}

/**
 * Stop X3, run `whileDown`, start X3 again (always), and wait until the bed is
 * whole.  `flushKey` is a string X3's database holds once written (the channel
 * the test registered): X3 is made to write first, since `docker stop` gives
 * it 10 s, it spends them squitting and SIGKILL lands before any write.  Never
 * `docker restart`.
 */
export async function withX3Down(flushKey: string, whileDown: () => Promise<void>): Promise<void> {
  if (!isRunning('nefarious-upstream')) throw new Error('nefarious-upstream is not running (X3\'s only uplink)');
  if (!isRunning('x3')) throw new Error('x3 is not running');
  await assertBedLinks(15_000);
  await flushX3Saxdb(flushKey);
  let bodyError: unknown;
  let failed = false;
  try {
    run('docker', ['stop', 'x3']);
    if (!(await waitX3Listed(false, 60_000))) throw new Error('x3.services stayed in LINKS 60 s after docker stop x3');
    await whileDown();
  } catch (e) {
    failed = true;
    bodyError = e;
  }
  // restore: every step is attempted, in order, whatever the body did
  const restoreErrors: unknown[] = [];
  const step = async (f: () => Promise<void> | void): Promise<void> => {
    try { await f(); } catch (e) { restoreErrors.push(e); }
  };
  await step(() => { run('docker', ['start', 'x3']); });
  await step(async () => {
    if (!(await waitX3Listed(true, 180_000))) throw new Error('x3.services did not return to LINKS within 180 s of docker start x3');
  });
  await step(() => assertBedLinks());
  await step(() => sleep(5000));   // X3's own end of burst
  if (failed || restoreErrors.length > 0) {
    const all = failed ? [bodyError, ...restoreErrors] : restoreErrors;
    if (all.length === 1) throw all[0];
    const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
    throw new AggregateError(all, `withX3Down: ${failed ? `the body failed (${msg(bodyError)}); ` : ''}`
      + `${restoreErrors.length ? `restoring the bed failed (${restoreErrors.map(msg).join('; ')})` : 'the bed was restored'}`);
  }
}

/**
 * Split the leaf off the hub, run `during`, and link it back (always); then
 * wait until the bed is whole.
 */
export async function withLeafSplit(during: () => Promise<void>): Promise<void> {
  const oper = await createIrcOper(PRIMARY_SERVER);
  try {
    await splitAndHeal(oper, LEAF_NAME, during);
  } finally {
    await closeQuietly(oper);
  }
  await assertBedLinks();
}

const X3_DB = '/x3/data/x3.db';

function x3DbStamp(): string {
  return run('docker', ['exec', 'x3', 'stat', '-c', '%i %y', X3_DB]).trim();
}

/**
 * Make X3 write its databases and wait until it has: SIGQUIT is its
 * write-databases signal (the write comes when its main loop next comes
 * round, ~23 s on a quiet bed); a write replaces the file, so its inode or
 * mtime changes.  X3 saves a channel timestamp only in these ordinary writes.
 */
export async function writeX3Databases(timeoutMs = 120_000): Promise<void> {
  const before = x3DbStamp();
  run('docker', ['kill', '-s', 'QUIT', 'x3']);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(500);
    if (x3DbStamp() !== before) return;
  }
  throw new Error(`X3 did not write ${X3_DB} within ${timeoutMs} ms of SIGQUIT`);
}

type SaxTok = { k: 'str'; v: string } | { k: '{' | '}' | '(' | ')' | ';' | ',' };

function saxTokens(text: string): SaxTok[] {
  const out: SaxTok[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let v = '';
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && i + 1 < text.length) i++;
        v += text[i];
      }
      out.push({ k: 'str', v });
    } else if (ch === '{' || ch === '}' || ch === '(' || ch === ')' || ch === ';' || ch === ',') {
      out.push({ k: ch });
    }
  }
  return out;
}

type SaxNode = string | SaxNode[] | { [key: string]: SaxNode };

/** One saxdb value starting at `pos`: a string, a ( list ) or a { record }. */
function saxValue(t: SaxTok[], pos: number): [SaxNode, number] {
  const tok = t[pos];
  if (!tok) throw new Error('x3.db: ends inside a record');
  if (tok.k === 'str') return [tok.v, pos + 1];
  if (tok.k === '(') {
    const list: SaxNode[] = [];
    pos++;
    while (t[pos] && t[pos].k !== ')') {
      if (t[pos].k === ',') { pos++; continue; }
      const [v, next] = saxValue(t, pos);
      list.push(v);
      pos = next;
    }
    return [list, pos + 1];
  }
  if (tok.k === '{') {
    const rec: { [key: string]: SaxNode } = {};
    pos++;
    while (t[pos] && t[pos].k !== '}') {
      const key = t[pos];
      if (key.k !== 'str') { pos++; continue; }
      const [v, next] = saxValue(t, pos + 1);
      rec[key.v.toLowerCase()] = v;
      pos = next;
      if (t[pos]?.k === ';') pos++;
    }
    return [rec, pos + 1];
  }
  throw new Error(`x3.db: unexpected ${tok.k}`);
}

/**
 * What X3's saved database says about `channel`'s registration: whether its
 * record is there, and the `channel_ts` inside it (null when the key is
 * absent).  Makes X3 write its databases, copies x3.db into a temporary
 * directory (it holds password hashes) that is removed again, and reads the
 * key inside that channel's own record:
 * "ChanServ" -> "channels" -> "<name>" -> "channel_ts".  Errors name the
 * structure only, never content.
 */
export async function x3SavedChannel(channel: string): Promise<{ recordFound: boolean; ts: number | null }> {
  await writeX3Databases();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3ts-'));
  try {
    const copy = path.join(dir, 'x3.db');
    run('docker', ['cp', `x3:${X3_DB}`, copy]);
    const toks = saxTokens(fs.readFileSync(copy, 'utf8'));
    const [root] = saxValue([{ k: '{' }, ...toks, { k: '}' }], 0);
    const section = (n: SaxNode | undefined, what: string): { [k: string]: SaxNode } => {
      if (!n || typeof n !== 'object' || Array.isArray(n)) throw new Error(`x3.db: section "${what}" not found`);
      return n as { [k: string]: SaxNode };
    };
    const cs = section((root as { [k: string]: SaxNode }).chanserv, 'ChanServ');
    const chans = section(cs.channels, 'ChanServ/channels');
    const rec = chans[channel.toLowerCase()];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { recordFound: false, ts: null };
    const ts = (rec as { [k: string]: SaxNode }).channel_ts;
    return { recordFound: true, ts: typeof ts === 'string' && /^\d+$/.test(ts) ? Number(ts) : null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The `channel_ts` X3 saved for `channel`'s registration, or null when the
 * registration or the key is absent. */
export async function x3SavedChannelTs(channel: string): Promise<number | null> {
  return (await x3SavedChannel(channel)).ts;
}
