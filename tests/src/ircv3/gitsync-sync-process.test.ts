/**
 * GitSync: every sync runs in the sync process (`ircd --gitsync-sync`).
 *
 * The server starts a second ircd process for each sync, reads what it
 * writes through the event loop, reaps it through the server's child
 * reaper and kills its process group at GITSYNC_DEADLINE; the result is
 * applied from the event loop as an inline sync applied it.  This file
 * covers what that changes and what it must keep:
 *
 * (a) Against a listener that accepts and never answers (an SSH handshake
 *     that stalls): a force while a sync runs is queued, and its oper is
 *     told the queued sync's result, after the first one's deadline;
 *     GITSYNC status shows the running sync's age and phase; after a kill,
 *     the next sync repairs what the killed one left, so no clone
 *     directory stays in the hub's /tmp.
 * (b) The ordinary paths, from a file:// origin the hub can read: new
 *     content applied; content refused by validation; a force routed from
 *     an oper on the leaf, told its result when the sync ends; a K-line in
 *     the new content that matches the forcing oper only -- the sync's own
 *     rehash exits that oper, who is told nothing, the server keeps
 *     answering, and valgrind sees no invalid access.
 * (c) The SSH paths against the bed's real GitHub remote (the hub's key is
 *     refused there, so each sync ends at authentication): trust on first
 *     use, a repeat sync matching the stored key, a wrong pinned
 *     fingerprint refused with today's warnings.
 * (d) The cost of starting the process: the hub logs it at DEBUG.
 *
 * Every setting changed is put back, each in a cleanup step of its own: one
 * that fails skips none of the others, and the case then fails naming it.
 * A sync that applies content rehashes,
 * and a rehash reads the Features block again, which puts
 * GITSYNC_REPOSITORY and GITSYNC_INTERVAL back to the configuration's
 * values: (b) sets them again after each applied sync.  GITSYNC_INTERVAL is
 * raised for each case so that no periodic sync starts in the middle.
 */
import { describe, it, expect } from 'vitest';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER, createClientOnServer, IRC_OPER, uniqueId,
} from '../helpers/index.js';
import { connectClient, createIrcOper, ownNick } from '../helpers/s2s-wire.js';
import { setFeature } from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The hub's container and its server name. */
const HUB = 'nefarious';
const HUB_NAME = 'testnet.fractalrealities.net';
/** The bed network's gateway: the host, as the hub container sees it. */
const HOST_FROM_BED = '172.29.0.1';
/** GITSYNC_DEADLINE for the stalled syncs (its minimum). */
const DEADLINE_S = 30;
/** How long the stalling listener holds a connection: past the deadline. */
const HOLD_MS = 75_000;
/** GitSync's file (GITSYNC_CONF_FILE, in the hub's gitsync volume). */
const CONF = '/home/nefarious/ircd/gitsync/gitsync.conf';
/** The hub's checkout (GITSYNC_LOCAL_PATH). */
const CHECKOUT = '/tmp/gitsync';
/** Where the file:// origin is copied in the hub. */
const ORIGIN_IN_HUB = '/tmp/gitsync-origin.git';
/** What an oper who forced a sync is told when it ends. */
const OUTCOME = /GitSync (failed|completed)[^\r\n]*/;
/** A sync that applies content rehashes, with the REHASH check: slow under valgrind. */
const SYNC_WAIT_MS = 120_000;
/** The hub's PING round trip may not exceed this (it runs under valgrind). */
const PING_MAX_MS = 2_000;
/** GITSYNC_INTERVAL while a case runs: no periodic sync in the middle. */
const QUIET_INTERVAL = 3600;

const re = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function run(cmd: string, args: string[], input?: string): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8', input, timeout: 120_000, maxBuffer: 512 * 1024 * 1024,
  });
}

/** A shell command in the hub's container (as its server's user, or root). */
function hub(script: string, opts: { root?: boolean; input?: string } = {}): string {
  return run('docker', [
    'exec', ...(opts.input !== undefined ? ['-i'] : []), ...(opts.root ? ['-u', 'root'] : []),
    HUB, 'sh', '-c', script,
  ], opts.input);
}

/** The hub's log (its stdout and stderr) since `sinceMs` (a Unix time, read as such). */
function hubLogsSince(sinceMs: number, untilMs?: number): string {
  const since = String(Math.floor(sinceMs / 1000) - 2);
  const until = untilMs ? ` --until ${Math.floor(untilMs / 1000)}` : '';
  return run('sh', ['-c', `docker logs --since ${since}${until} ${HUB} 2>&1`]);
}

/** The value of a feature on `op`'s server (GET, 284). */
async function featureValue(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 10_000);
  const m = r.raw.match(new RegExp(`${name}\\s*:\\s*(.*)$`));
  return m ? m[1].trim() : '';
}

/** SET `name` back to `value` and read it back: the bed charges opers fake
 * lag, and a SET still queued when the client quits is dropped with the
 * connection. */
async function restoreFeature(op: RawSocketClient, name: string, value: string | number): Promise<void> {
  await setFeature(op, name, value);
  for (let i = 0; i < 20; i++) {
    if (await featureValue(op, name).catch(() => null) === String(value)) return;
    await sleep(500);
  }
  throw new Error(`${name} was not put back to ${value}`);
}

/** The hub's SYSTEM log level (GET LOG SYSTEM LEVEL). */
async function systemLogLevel(op: RawSocketClient): Promise<string> {
  op.clearRawBuffer();
  op.send('GET LOG SYSTEM LEVEL');
  const r = await op.waitForNumeric('284', 10_000);
  const m = r.raw.match(/Log level for subsystem SYSTEM: (\S+)/i);
  return m ? m[1] : '';
}

/** The lines of one GITSYNC status reply on `op`. */
async function statusLines(op: RawSocketClient, timeoutMs = 20_000): Promise<string[]> {
  const start = op.allLines.length;
  op.clearRawBuffer();
  op.send('GITSYNC status');
  await op.waitForLine(/Last status:/, timeoutMs);
  return op.allLines.slice(start);
}

/** Wait until no sync runs (no `Running:` line in GITSYNC status). */
async function waitIdle(op: RawSocketClient, maxMs = 180_000): Promise<void> {
  const end = Date.now() + maxMs;
  for (;;) {
    const st = await statusLines(op);
    if (!st.some(l => /Running:/.test(l))) return;
    if (Date.now() > end) throw new Error('a sync still runs on the hub');
    await sleep(3000);
  }
}

/** Force a sync with `cmd` on `op` and wait for what it is told. */
async function forceAndWait(op: RawSocketClient, cmd: string, timeoutMs = SYNC_WAIT_MS): Promise<string> {
  op.clearRawBuffer();
  op.send(cmd);
  return op.waitForLine(OUTCOME, timeoutMs);
}

/** A promise's line and when it came ('' when it failed). */
function timed(p: Promise<string>): Promise<{ line: string; at: number }> {
  return p.then(line => ({ line, at: Date.now() }), () => ({ line: '', at: Date.now() }));
}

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

/** A port on the host that nothing listens on (a connection is refused at once). */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(r => server.close(() => r()));
  return port;
}

/** An oper on the hub whose username is `user`. */
async function hubOperAs(user: string): Promise<RawSocketClient> {
  const c = await createClientOnServer(PRIMARY_SERVER);
  await c.capLs();
  c.capEnd();
  c.register(`gk${uniqueId().slice(0, 6)}`, user);
  await c.waitForNumeric('001', 15_000);
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 15_000);
  return c;
}

function quit(...clients: (RawSocketClient | null)[]): void {
  for (const c of clients) {
    try { c?.send('QUIT'); c?.close(); } catch { /* */ }
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A case's cleanup, in its `finally`: each step runs in a try of its own,
 * so one that fails (an `expect`, a timeout) skips none after it; done()
 * then throws, naming each step that failed -- and the case's own failure,
 * which a throw from `finally` would otherwise hide. */
class Cleanup {
  private readonly failed: string[] = [];

  async step(what: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.failed.push(`${what}: ${message(e)}`);
    }
  }

  done(testError: unknown): void {
    if (this.failed.length === 0) return;
    const m = `cleanup failed, the hub may not be as it was: ${this.failed.join('; ')}`;
    console.error(m);
    throw new Error(testError ? `${m} (the case had failed too: ${message(testError)})` : m);
  }
}

/** SET or RESET (`value` '') a string feature and read it back. */
async function restoreString(op: RawSocketClient, name: string, value: string): Promise<void> {
  op.send(value === '' ? `RESET ${name}` : `SET ${name} ${value}`);
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    if (await featureValue(op, name).catch(() => null) === value) return;
  }
  throw new Error(`${name} was not put back to "${value}"`);
}

/** The `.clone-*` directories beside the hub's checkout. */
function cloneDirs(): string[] {
  return hub('ls -A /tmp').split('\n').filter(n => n.startsWith('gitsync.clone-'));
}

/** The hub's valgrind log (its --log-file), or '' when it runs without. */
function valgrindLog(): string {
  return hub("tr '\\000' '\\n' < /proc/1/cmdline | sed -n 's/^--log-file=//p'").trim();
}

function git(args: string[]): string {
  return run('git', args);
}

/** A bare repository on the host holding linesync.data on branch main
 * (no tags: libgit2's file:// transport fails a fetch that brings new
 * objects when a tag points at a blob), copied into the hub at each
 * commit. */
class Origin {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitsync-origin-'));
  readonly bare = path.join(this.dir, 'origin.git');
  readonly work = path.join(this.dir, 'work');

  constructor() {
    git(['init', '-q', '--bare', '-b', 'main', this.bare]);
    git(['init', '-q', '-b', 'main', this.work]);
    git(['-C', this.work, 'remote', 'add', 'origin', this.bare]);
  }

  /** Commit `content` as linesync.data, push it, copy the origin into the hub. */
  commit(content: string, message: string): string {
    fs.writeFileSync(path.join(this.work, 'linesync.data'), content);
    git(['-C', this.work, 'add', 'linesync.data']);
    git(['-C', this.work, '-c', 'user.name=gitsync test', '-c', 'user.email=gitsync-test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
    git(['-C', this.work, 'push', '-q', 'origin', 'main']);
    const sha = git(['-C', this.work, 'rev-parse', 'HEAD']).trim();
    hub(`rm -rf ${ORIGIN_IN_HUB}`, { root: true });
    run('docker', ['cp', this.bare, `${HUB}:${ORIGIN_IN_HUB}`]);
    hub(`chown -R nefarious:nefarious ${ORIGIN_IN_HUB}`, { root: true });
    return sha;
  }

  remove(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** GitSync's file as it is: its bytes, mode, modification time, and the
 * names beside it. */
interface ConfState { b64: string; mode: string; mtime: string; names: string[] }

function saveConf(): ConfState {
  const b64 = hub(`base64 -w0 ${CONF}`).trim();
  const [mode, mtime] = hub(`stat -c '%a %Y' ${CONF}`).trim().split(' ');
  const names = hub(`ls -A ${path.posix.dirname(CONF)}`).split('\n').filter(Boolean);
  return { b64, mode, mtime, names };
}

/** Put GitSync's file back as it was; remove what the syncs left beside it. */
function restoreConf(s: ConfState): void {
  hub(`base64 -d > ${CONF} && chmod ${s.mode} ${CONF} && touch -d @${s.mtime} ${CONF}`, { input: s.b64 });
  const dir = path.posix.dirname(CONF);
  for (const n of hub(`ls -A ${dir}`).split('\n').filter(Boolean)) {
    if (!s.names.includes(n) && n.startsWith('gitsync.conf')) hub(`rm -f '${dir}/${n}'`);
  }
}

/** Whether the hub's STATS k lists a Kill block naming `needle`. */
async function klineListed(op: RawSocketClient, needle: string): Promise<boolean> {
  const start = op.allLines.length;
  op.clearRawBuffer();
  op.send('STATS k');
  await op.waitForNumeric('219', 20_000);
  return op.allLines.slice(start).some(l => / 216 /.test(l) && l.includes(needle));
}

describe('GitSync in the sync process', () => {
  it('(a) a force while a sync runs is queued and told its result; GITSYNC status shows the running sync; the repair after a kill leaves no clone directory', async () => {
    const stall = await stallListener();
    const closed = await closedPort();
    let op1: RawSocketClient | null = null;
    let op2: RawSocketClient | null = null;
    let repoBefore = '';
    let intervalBefore = '';
    let deadlineBefore = '';
    let testError: unknown = null;
    try {
      op1 = await createIrcOper(PRIMARY_SERVER);
      op2 = await createIrcOper(PRIMARY_SERVER);
      repoBefore = await featureValue(op1, 'GITSYNC_REPOSITORY');
      intervalBefore = await featureValue(op1, 'GITSYNC_INTERVAL');
      deadlineBefore = await featureValue(op1, 'GITSYNC_DEADLINE').catch(() => '');
      expect(repoBefore, 'the hub has a GITSYNC_REPOSITORY to put back').not.toBe('');
      await setFeature(op1, 'GITSYNC_INTERVAL', QUIET_INTERVAL);
      await waitIdle(op1);

      const where = `${HOST_FROM_BED}:${stall.port}`;
      await setFeature(op1, 'GITSYNC_REPOSITORY', `ssh://git@${where}/stall.git`);
      await setFeature(op1, 'GITSYNC_DEADLINE', DEADLINE_S);

      op1.clearRawBuffer();
      op2.clearRawBuffer();
      const first = op1.allLines.length;
      const t0 = Date.now();
      op1.send('GITSYNC force');
      const told1 = timed(op1.waitForLine(OUTCOME, (DEADLINE_S + 40) * 1000));
      for (let i = 0; i < 75 && stall.accepted() === 0; i++) await sleep(200);
      expect(stall.accepted(), 'the sync reached the stalling remote').toBeGreaterThan(0);
      await sleep(2000);

      // The running sync, in GITSYNC status (the server answers while it runs).
      const st = await statusLines(op1, 10_000);
      const running = st.find(l => /Running:/.test(l)) ?? '';
      console.log(`gitsync running line: ${running}`);
      expect(running, 'GITSYNC status shows the running sync, its age and phase').toMatch(
        new RegExp(`Running: \\d+ s, connecting to ${re(where)} \\(the connection or the SSH handshake\\)`));

      // A second force while it runs: queued, told so now, told its result later.
      op2.send('GITSYNC force');
      await op2.waitForLine(/GitSync: a sync is running; yours runs when it ends/, 10_000);
      const told2 = timed(op2.waitForLine(OUTCOME, (2 * DEADLINE_S + 60) * 1000));

      const r1 = await told1;
      const r2 = await told2;
      console.log(`gitsync queued force: first told after ${r1.at - t0} ms: ${r1.line}`);
      console.log(`gitsync queued force: second told after ${r2.at - t0} ms: ${r2.line}`);
      const timedOut = new RegExp(`GitSync failed: timed out after ${DEADLINE_S} s connecting to ${re(where)} \\(the connection or the SSH handshake\\)`);
      expect(r1.line, 'the first force is told its sync timed out').toMatch(timedOut);
      expect(r1.at - t0, 'at the deadline').toBeGreaterThanOrEqual(DEADLINE_S * 1000 - 1000);
      expect(r2.line, 'the queued force is told the queued sync\'s result').toMatch(timedOut);
      expect(r2.at - t0, 'only after the first sync\'s deadline, its own run after it')
        .toBeGreaterThanOrEqual(2 * DEADLINE_S * 1000 - 1000);
      expect(stall.accepted(), 'the queued sync ran').toBeGreaterThanOrEqual(2);
      expect(op1.allLines.slice(first).filter(l => OUTCOME.test(l)).length,
        'the first force is told one result, its own').toBe(1);

      // The killed syncs left a clone directory; the next sync repairs first.
      const left = cloneDirs();
      console.log(`gitsync clone directories after the kills: ${left.join(' ')}`);
      expect(left.length, 'a killed sync leaves its clone directory').toBeGreaterThan(0);
      await setFeature(op1, 'GITSYNC_REPOSITORY', `ssh://git@${HOST_FROM_BED}:${closed}/closed.git`);
      const t2 = Date.now();
      const r3 = await forceAndWait(op1, 'GITSYNC force', 60_000);
      console.log(`gitsync after the kill: told after ${Date.now() - t2} ms: ${r3}`);
      expect(r3, 'the sync after the kill fails at once, on a closed port').toMatch(/GitSync failed: /);
      expect(r3).not.toMatch(/timed out/);
      expect(cloneDirs(), 'no clone directory is left in the hub\'s /tmp').toEqual([]);
      const logs = hubLogsSince(t2);
      for (const d of left) {
        expect(logs, `the repair removed ${d}`).toContain(`GitSync: the repair removed the clone directory /tmp/${d}`);
      }
    } catch (e) {
      testError = e;
      throw e;
    } finally {
      const c = new Cleanup();
      await c.step('the stalling listener', () => stall.close());
      const o = op1;
      if (o) {
        if (repoBefore) await c.step('GITSYNC_REPOSITORY', () => restoreFeature(o, 'GITSYNC_REPOSITORY', repoBefore));
        if (/^\d+$/.test(deadlineBefore)) await c.step('GITSYNC_DEADLINE', () => restoreFeature(o, 'GITSYNC_DEADLINE', deadlineBefore));
        if (/^\d+$/.test(intervalBefore)) await c.step('GITSYNC_INTERVAL', () => restoreFeature(o, 'GITSYNC_INTERVAL', intervalBefore));
      }
      quit(op1, op2);
      c.done(testError);
    }
  }, 300_000);

  it('(b) from a file:// origin: new content applied, content refused by validation, a force routed from the leaf told its result, a K-line that exits the forcing oper', async () => {
    const id = uniqueId().slice(0, 6);
    const user = `gk${id}`;
    const origin = new Origin();
    const confBefore = saveConf();
    /** The checkout is removed afterwards only if this case made it. */
    const checkoutBefore = hub(`test -e ${CHECKOUT} && echo yes || echo no`).trim() === 'yes';
    const url = `file://${ORIGIN_IN_HUB}`;
    let op: RawSocketClient | null = null;
    let rop: RawSocketClient | null = null;
    let kop: RawSocketClient | null = null;
    let pinger: RawSocketClient | null = null;
    let repoBefore = '';
    let intervalBefore = '';
    let testError: unknown = null;
    const pointAtOrigin = async (o: RawSocketClient): Promise<void> => {
      await setFeature(o, 'GITSYNC_REPOSITORY', url);
      await setFeature(o, 'GITSYNC_INTERVAL', QUIET_INTERVAL);
    };
    try {
      op = await createIrcOper(PRIMARY_SERVER);
      repoBefore = await featureValue(op, 'GITSYNC_REPOSITORY');
      intervalBefore = await featureValue(op, 'GITSYNC_INTERVAL');
      expect(repoBefore, 'the hub has a GITSYNC_REPOSITORY to put back').not.toBe('');
      await setFeature(op, 'GITSYNC_INTERVAL', QUIET_INTERVAL);
      await waitIdle(op);

      // New content: applied, and the oper told so.
      const harmless = `# gitsync sync-process test ${id}: a harmless line`;
      const sha1 = origin.commit(`${harmless}\n`, 'a harmless line');
      await pointAtOrigin(op);
      const r1 = await forceAndWait(op, 'GITSYNC force');
      console.log(`gitsync file:// apply: ${r1}`);
      expect(r1, 'new content is applied').toMatch(new RegExp(`GitSync completed successfully \\(commit ${sha1.slice(0, 8)}\\)`));
      const conf1 = hub(`cat ${CONF}`);
      expect(conf1, 'GitSync\'s file holds the new content').toContain(harmless);
      expect(conf1).toContain(`# Auto-generated from git commit ${sha1.slice(0, 8)}`);
      await pointAtOrigin(op);   // the sync's rehash read the Features block again

      // Content validation refuses: nothing written.
      origin.commit(`Kill { host = "*nomatch${id}@*"; reason = "unbalanced";\n`, 'unbalanced');
      const r2 = await forceAndWait(op, 'GITSYNC force');
      console.log(`gitsync file:// refused: ${r2}`);
      expect(r2, 'content that fails validation is refused').toMatch(/GitSync failed: validation error/);
      expect(hub(`cat ${CONF}`), 'GitSync\'s file is unchanged').toBe(conf1);
      expect((await statusLines(op)).find(l => /Last status:/.test(l))).toMatch(/Validation error/);

      // A force routed from an oper on the leaf: told its result at the end.
      const routed = `# gitsync sync-process test ${id}: routed from the leaf`;
      const sha3 = origin.commit(`${routed}\n`, 'routed from the leaf');
      rop = await createIrcOper(SECONDARY_SERVER);
      const rstart = rop.allLines.length;
      rop.clearRawBuffer();
      rop.send(`GITSYNC ${HUB_NAME} force`);
      const onHub = await rop.waitForLine(
        new RegExp(`GitSync on ${re(HUB_NAME)}: \\S.* \\(commit [0-9a-f]{8}\\)`), SYNC_WAIT_MS);
      const rlines = rop.allLines.slice(rstart);
      console.log(`gitsync routed force: ${rlines.filter(l => /GitSync/.test(l)).join(' | ')}`);
      expect(onHub, 'the routed force is told the hub\'s status and commit').toMatch(
        new RegExp(`GitSync on ${re(HUB_NAME)}: OK \\(commit ${sha3.slice(0, 8)}\\)`));
      const done = rlines.findIndex(l => new RegExp(`GitSync completed successfully \\(commit ${sha3.slice(0, 8)}\\)`).test(l));
      expect(done, 'and its result').toBeGreaterThanOrEqual(0);
      expect(done, 'the result before the status line').toBeLessThan(rlines.findIndex(l => l === onHub));
      expect(hub(`cat ${CONF}`)).toContain(routed);
      await pointAtOrigin(op);

      // A K-line in the new content matching the forcing oper only.
      kop = await hubOperAs(user);
      const knick = ownNick(kop);
      pinger = await connectClient(PRIMARY_SERVER, 'gspng', []);
      const vlog = valgrindLog();
      const vfrom = vlog ? parseInt(hub(`stat -c %s '${vlog}'`).trim(), 10) : 0;
      const sha4 = origin.commit(`Kill { host = "*${user}@*"; reason = "gitsync sync-process test"; };\n`, 'a K-line');
      const kstart = kop.allLines.length;
      const ostart = op.allLines.length;
      kop.clearRawBuffer();
      kop.send('GITSYNC force');
      const closing = await kop.waitForLine(/^ERROR :Closing Link/, SYNC_WAIT_MS);
      console.log(`gitsync K-line: the forcing oper saw: ${closing}`);
      expect(closing, 'the sync\'s rehash exits the K-lined oper').toMatch(/K-lined/);
      await sleep(3000);
      const klines = kop.allLines.slice(kstart);
      expect(klines.filter(l => OUTCOME.test(l)), 'the exited oper is told no result').toEqual([]);
      const olines = op.allLines.slice(ostart);
      expect(olines.some(l => l.includes(`GitSync: Wrote`) && l.includes(`(commit ${sha4.slice(0, 8)}), rehashing`)),
        'the other opers see the content written').toBe(true);
      expect(olines.some(l => l.includes(`K-line active for ${knick}[`)), 'and the K-line acted on').toBe(true);
      const rtts: number[] = [];
      for (let i = 0; i < 5; i++) {
        const token = `gs${uniqueId()}`;
        pinger.clearRawBuffer();
        const s = Date.now();
        pinger.send(`PING :${token}`);
        await pinger.waitForParsedLine(
          m => m.command === 'PONG' && m.params[m.params.length - 1] === token, 20_000);
        rtts.push(Date.now() - s);
        await sleep(200);
      }
      console.log(`gitsync K-line: PING after it: ${rtts.join(' ')} ms`);
      expect(Math.max(...rtts), 'the server keeps answering').toBeLessThanOrEqual(PING_MAX_MS);
      expect((await statusLines(op)).find(l => /Last status:/.test(l))).toMatch(/Last status: OK/);
      if (vlog) {
        await sleep(2000);
        const window = hub(`tail -c +${vfrom + 1} '${vlog}'`);
        const bad = window.split('\n').filter(l => /Invalid (read|write|free)/.test(l));
        console.log(`gitsync K-line: valgrind ${vlog}: ${window.length} bytes in the window, ${bad.length} invalid accesses`);
        expect(bad, 'valgrind saw no invalid access in that window').toEqual([]);
      }
    } catch (e) {
      testError = e;
      throw e;
    } finally {
      quit(kop, pinger, rop);
      const c = new Cleanup();
      const o = op;
      if (o) {
        // First no sync from this case's origin, and none still running:
        // a sync that ends after GitSync's file is put back writes it again.
        if (repoBefore) await c.step('GITSYNC_REPOSITORY, before the file', () => restoreFeature(o, 'GITSYNC_REPOSITORY', repoBefore));
        await c.step('the sync still running', () => waitIdle(o));
        await c.step('GitSync\'s file', () => restoreConf(confBefore));
        await c.step('the REHASH', async () => {
          o.clearRawBuffer();
          o.send('REHASH');
          await o.waitForNumeric('382', 30_000);
        });
        await c.step('the K-line', async () => {
          for (let i = 0; i < 30; i++) {
            if (!await klineListed(o, user)) return;
            await sleep(2000);
          }
          throw new Error(`a Kill block for ${user} is still listed after GitSync's file was put back and the REHASH`);
        });
        await c.step('a sync the REHASH started', () => waitIdle(o));
      }
      await c.step('the origin in the hub', () => { hub(`rm -rf ${ORIGIN_IN_HUB}`, { root: true }); });
      if (checkoutBefore) {
        console.log(`gitsync file://: ${CHECKOUT} was there before this case: left in place`);
      } else {
        await c.step('the checkout', () => { hub(`rm -rf ${CHECKOUT}`, { root: true }); });
      }
      if (o) {
        // Again after the REHASH, which read the Features block.
        if (repoBefore) await c.step('GITSYNC_REPOSITORY', () => restoreFeature(o, 'GITSYNC_REPOSITORY', repoBefore));
        if (/^\d+$/.test(intervalBefore)) await c.step('GITSYNC_INTERVAL', () => restoreFeature(o, 'GITSYNC_INTERVAL', intervalBefore));
      }
      await c.step('the origin on the host', () => origin.remove());
      quit(op);
      c.done(testError);
    }
  }, 600_000);

  it('(c) the SSH paths against the real GitHub remote: trust on first use, a repeat sync that matches, a wrong pinned fingerprint refused', async () => {
    let op: RawSocketClient | null = null;
    let fpBefore: string | null = null;
    let intervalBefore = '';
    const wrong = `SHA256:${'A'.repeat(43)}`;
    let testError: unknown = null;
    try {
      op = await createIrcOper(PRIMARY_SERVER);
      const repo = await featureValue(op, 'GITSYNC_REPOSITORY');
      expect(repo, 'the hub syncs from the bed\'s GitHub remote').toMatch(/github\.com/);
      fpBefore = await featureValue(op, 'GITSYNC_HOST_FINGERPRINT');
      intervalBefore = await featureValue(op, 'GITSYNC_INTERVAL');
      await setFeature(op, 'GITSYNC_INTERVAL', QUIET_INTERVAL);
      await waitIdle(op);

      // The first contact after the server started (its first sync, a
      // second after GitSync started): trusted on first use, in the log.
      // (The container's log is rotated at 3 x 50 MB: on a hub that has run
      // for long it no longer reaches back to its start, and this check is
      // said and left out.)
      const started = Date.parse(run('docker', ['inspect', '-f', '{{.State.StartedAt}}', HUB]).trim());
      const boot = hubLogsSince(started, started + 600_000);
      const bootTofu = /SYSTEM \[INFO\]: GitSync: TOFU - Trusting host (\S+) with fingerprint (\S+)/.exec(boot);
      if (boot.trim() === '') {
        console.log('gitsync first contact after the start: the log no longer reaches back to the start; not checked');
      } else {
        console.log(`gitsync first contact after the start: ${bootTofu?.[0] ?? '(none)'}`);
        expect(bootTofu, 'the first sync after the start trusted the host key on first use').not.toBeNull();
      }

      // Again, from a cleared key: the two notices and the INFO line; stored.
      op.clearRawBuffer();
      op.send('GITSYNC hostkey reset');
      await op.waitForLine(/GitSync host fingerprint cleared/, 10_000);
      let start = op.allLines.length;
      const t1 = Date.now();
      const r1 = await forceAndWait(op, 'GITSYNC force');
      let lines = op.allLines.slice(start);
      const tofu = lines.map(l => /GitSync: TOFU - Trusting host (\S+) with fingerprint (\S+)/.exec(l)).find(m => m);
      console.log(`gitsync TOFU: ${tofu?.[0] ?? '(none)'}; told ${r1}`);
      expect(tofu, 'the opers are told the key is trusted on first use').toBeTruthy();
      const host = tofu![1];
      const fp = tofu![2];
      expect(host).toBe('github.com');
      if (bootTofu) expect(bootTofu[2], 'the key trusted at the start is the same').toBe(fp);
      expect(lines.some(l => l.includes(`GitSync: To persist, add to config: Set GITSYNC_HOST_FINGERPRINT "${fp}"`)),
        'and how to pin it').toBe(true);
      expect(r1, 'the sync ends at authentication').toMatch(/GitSync failed: .*authentication/i);
      expect(hubLogsSince(t1), 'the INFO line').toContain(
        `SYSTEM [INFO]: GitSync: TOFU - Trusting host ${host} with fingerprint ${fp}`);
      op.clearRawBuffer();
      op.send('GITSYNC hostkey');
      const stored = await op.waitForLine(/Fingerprint: \S+/, 10_000);
      expect(stored, 'the key is stored').toContain(`Fingerprint: ${fp}`);

      // A repeat sync: the stored key matches, nothing said about it.
      start = op.allLines.length;
      const r2 = await forceAndWait(op, 'GITSYNC force');
      lines = op.allLines.slice(start);
      console.log(`gitsync repeat: told ${r2}`);
      expect(lines.some(l => /TOFU - Trusting|has CHANGED|Rejecting connection/.test(l)),
        'a matching key is neither trusted again nor refused').toBe(false);
      expect(r2, 'the sync ends at authentication').toMatch(/GitSync failed: .*authentication/i);

      // A wrong pinned fingerprint: the four warnings and the CRIT line.
      await setFeature(op, 'GITSYNC_HOST_FINGERPRINT', wrong);
      start = op.allLines.length;
      const t3 = Date.now();
      const r3 = await forceAndWait(op, 'GITSYNC force');
      lines = op.allLines.slice(start);
      console.log(`gitsync mismatch: told ${r3}`);
      for (const want of [
        `GitSync: WARNING! Host key for ${host} has CHANGED!`,
        `GitSync: Expected: ${wrong}`,
        `GitSync: Got:      ${fp}`,
        'GitSync: Rejecting connection - possible MITM attack!',
      ]) {
        expect(lines.some(l => l.includes(want)), `the opers see "${want}"`).toBe(true);
      }
      expect(r3, 'the sync fails').toMatch(/GitSync failed: /);
      expect(hubLogsSince(t3), 'the CRIT line').toMatch(new RegExp(
        `SYSTEM \\[CRIT\\w*\\]: GitSync: HOST KEY MISMATCH for ${re(host)}! Expected ${re(wrong)}, got ${re(fp)}`));
    } catch (e) {
      testError = e;
      throw e;
    } finally {
      const c = new Cleanup();
      const o = op;
      const fp0 = fpBefore;
      if (o && fp0 !== null) await c.step('GITSYNC_HOST_FINGERPRINT', () => restoreString(o, 'GITSYNC_HOST_FINGERPRINT', fp0));
      if (o && /^\d+$/.test(intervalBefore)) await c.step('GITSYNC_INTERVAL', () => restoreFeature(o, 'GITSYNC_INTERVAL', intervalBefore));
      quit(op);
      c.done(testError);
    }
  }, 600_000);

  it('(d) the hub logs what starting the sync process cost', async () => {
    const closed = await closedPort();
    let op: RawSocketClient | null = null;
    let levelBefore = '';
    let repoBefore = '';
    let intervalBefore = '';
    let testError: unknown = null;
    try {
      op = await createIrcOper(PRIMARY_SERVER);
      levelBefore = await systemLogLevel(op);
      repoBefore = await featureValue(op, 'GITSYNC_REPOSITORY');
      intervalBefore = await featureValue(op, 'GITSYNC_INTERVAL');
      expect(levelBefore, 'the SYSTEM log level to put back').not.toBe('');
      await setFeature(op, 'GITSYNC_INTERVAL', QUIET_INTERVAL);
      await waitIdle(op);
      await setFeature(op, 'LOG', 'SYSTEM LEVEL DEBUG');
      await setFeature(op, 'GITSYNC_REPOSITORY', `ssh://git@${HOST_FROM_BED}:${closed}/closed.git`);
      const t0 = Date.now();
      const r = await forceAndWait(op, 'GITSYNC force', 60_000);
      const m = /GitSync: started the sync process \(pid (\d+), ([^)]+)\) in (\d+) us/.exec(hubLogsSince(t0));
      console.log(`gitsync spawn: ${m ? `${m[3]} us (${m[2]}, pid ${m[1]})` : '(no line)'}; told ${r}`);
      expect(m, 'the hub logs, at DEBUG, how long starting the sync process took').not.toBeNull();
    } catch (e) {
      testError = e;
      throw e;
    } finally {
      const c = new Cleanup();
      const o = op;
      if (o && levelBefore) {
        await c.step('the SYSTEM log level', async () => {
          await setFeature(o, 'LOG', `SYSTEM LEVEL ${levelBefore}`);
          for (let i = 0; i < 20; i++) {
            if ((await systemLogLevel(o).catch(() => '')).toUpperCase() === levelBefore.toUpperCase()) return;
            await sleep(500);
          }
          throw new Error(`the SYSTEM log level was not put back to ${levelBefore}`);
        });
      }
      if (o && repoBefore) await c.step('GITSYNC_REPOSITORY', () => restoreFeature(o, 'GITSYNC_REPOSITORY', repoBefore));
      if (o && /^\d+$/.test(intervalBefore)) await c.step('GITSYNC_INTERVAL', () => restoreFeature(o, 'GITSYNC_INTERVAL', intervalBefore));
      quit(op);
      c.done(testError);
    }
  }, 300_000);
});
