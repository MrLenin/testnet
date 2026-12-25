import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  RawSocketClient,
  createRawSocketClient,
  ircOper,
  SLOT,
  SECONDARY_SERVER,
  LEAF_NAME,
  SLOT_NAME,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueId,
  uniqueChannel,
  bouncerDisableHold,
  acrossASplit,
  restoreLinks,
  authenticateSaslPlain,
  IRC_OPER,
  HUB_NAME,
  parsedServerLines,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  runCheck,
  lastNick,
  createSaslBouncerClient,
  waitLink,
  bouncerInfo,
  type Counters,
  type CountedMember,
  type CheckBouncerState,
} from '../helpers/index.js';

/**
 * A login whose bouncer session would be new is deferred only while a link
 * that can carry a BS C has unread bytes, and a deferred login that quits
 * leaves the pending queue (prod hotfix, exit cleanup; W3 12c-2b review).
 *
 * register_user() asks bounce_auto_resume() first; when the account has no
 * session and a peer link has unread bytes, the login waits
 * (DEFER_PEER_INBOUND: those bytes may be a BS C announcing the account's
 * session elsewhere). The client is queued after SetUser and drained at the
 * next end of burst or BS C.
 *  - Before the fix every server link counted, the legacy ones too, though
 *    no BS C can come over a legacy link. On F1 today (only legacy links)
 *    a login that met unread bytes waited for the next netjoin with
 *    "waiting for peer session announcement" and no 001.
 *  - A deferred client that quit stayed in the queue (only an
 *    unregistered client left it at exit), and the next drain ran
 *    register_user() on whatever client reused the freed memory: a second
 *    registration of a live client, which crashed the hub on the bed
 *    (do_numeric, s_numeric.c:82, after the stock slot collided the two).
 *
 * The cases make the unread bytes deterministic. The hub is frozen
 * (docker pause); an oper on the peer server sends ~86 KB of WALLHOPS to a
 * channel the hub's oper holds ops in (WALLHOPS is not a slow command, so
 * an oper is not fake-lagged for it and the peer relays each line as it
 * reads it); then the login's CAP END lands; the hub thaws. The hub reads
 * at most one buffer (61440 bytes; one TLS record on the leaf's link) per
 * link per pass, and the login's registration waits for the iauth answer,
 * which comes a pass later: the link still has unread bytes when
 * register_user() runs.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const HUB = 'nefarious';
const DEFER_NOTICE = /waiting for peer session announcement/i;
/** WALLHOPS lines per flood: ~86 KB, more than one read of a link (61440). */
const FLOOD_LINES = 200;
/** WALLHOPS lines for the case that acts while a login is deferred: ~258 KB,
 * so the link still has unread bytes (many reads: one TLS record per read
 * on the leaf's link) after the login's JOIN or QUIT reaches the hub. */
const DEFER_LINES = 600;
/** What the hub logs when it registers a login at once although a legacy
 * link has unread bytes (no BS C comes over one): the legacy-only case's
 * proof that its setup took (fix round 2, hotfix review Minor 3). */
const LEGACY_UNREAD_LOG = 'no BS C comes over a legacy link';

/** The hub is still up after `since`: `op` (on it) gets an answer, its log
 * has no failed assertion, and its container runs. */
async function hubStillUp(op: RawSocketClient, since: string): Promise<void> {
  const tag = `dfr-${Date.now()}`;
  op.send(`PING :${tag}`);
  const pong = await op.waitForParsedLine(
    m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === tag, 8000).catch(() => null);
  expect(pong?.command, 'the hub answers').toBe('PONG');
  const log = spawnSync('docker', ['logs', '--since', since, HUB], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const lines = `${log.stdout ?? ''}\n${log.stderr ?? ''}`.split('\n')
    .filter(l => /Assertion failure|Assertion .* failed|assertion failed|SIGABRT|core dumped|Segmentation/i.test(l));
  expect(lines, 'no failed assertion in the hub log').toEqual([]);
  const running = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', HUB],
    { encoding: 'utf8' }).trim();
  expect(running, 'the hub container is up').toBe('true');
}

/** The lines of the hub's user log (ircd-user.log) that contain every one of `parts`. */
function hubUserLog(parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', HUB, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** An oper on the hub that may write account metadata (draft/metadata-2). */
async function metadataOper(): Promise<{ op: RawSocketClient; nick: string }> {
  const op = await createRawSocketClient();
  await op.capLs();
  await op.capReq(['draft/metadata-2']);
  op.capEnd();
  const nick = uniqueNick('dfo');
  op.register(nick);
  await op.waitForNumeric('001', 10_000);
  await sleep(500);
  op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await op.waitForNumeric('381', 5000);
  return { op, nick };
}

/** Hold is on for `account`, so its next login (it has no session: the pool
 * checkout ended any) creates one -- the path that can defer. */
async function holdOn(op: RawSocketClient, account: string): Promise<void> {
  op.send(`METADATA *${account} SET draft/persistence/hold private :1`);
  const r = await op.waitForParsedLine(m => m.command === '761' || m.command === 'FAIL', 8000);
  expect(r.command, `setup: hold is on for ${account} (${r.raw})`).toBe('761');
}

/** A SASL client of `account` on the hub that has sent NICK and USER and
 * holds its registration open in CAP (no CAP END yet). */
async function loginHeldAtCap(account: string, password: string, nick: string): Promise<RawSocketClient> {
  const c = await createRawSocketClient();
  await c.capLs();
  await c.capReq(['sasl']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) {
    c.close();
    throw new Error(`setup: SASL failed for ${account}: ${r.error}`);
  }
  if (r.numeric !== '903') await c.waitForNumeric('903', 10_000);
  c.register(nick);
  await sleep(500);
  return c;
}

/** `op` (on the hub) makes a channel it holds ops in, and `sender` (an
 * oper on a peer server) joins it: the peer routes WALLHOPS for it to the
 * hub. Returns the channel. */
async function floodChannel(op: RawSocketClient, sender: RawSocketClient): Promise<string> {
  const chan = uniqueChannel('dfr');
  op.send(`JOIN ${chan}`);
  await op.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 8000);
  sender.send(`JOIN ${chan}`);
  await sender.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 8000);
  await sleep(1000);
  return chan;
}

/**
 * Freeze the hub; let `sender` (an oper on a peer server) send `lines`
 * WALLHOPS of ~430 bytes to `chan`, each carrying `text`, then `login`'s
 * CAP END; thaw it. The lines are paced one per 8 ms on a no-delay socket:
 * a server ends a client with "Excess Flood" when one read leaves more
 * than its receive queue limit (1 KB on the stock slot) unparsed.
 */
async function loginWhileLinkUnread(login: RawSocketClient | RawSocketClient[], sender: RawSocketClient,
                                    chan: string, text: string, lines = FLOOD_LINES,
                                    afterFlood?: () => Promise<void>): Promise<void> {
  const pad = 'x'.repeat(380);
  (sender as unknown as { socket?: { setNoDelay?: (on: boolean) => void } }).socket?.setNoDelay?.(true);
  execFileSync('docker', ['pause', HUB]);
  try {
    await sleep(300);
    for (let i = 0; i < lines; i++) {
      sender.send(`WALLHOPS ${chan} :${text} ${i} ${pad}`);
      await sleep(8);
    }
    await sleep(1000);
    if (afterFlood) await afterFlood();
    for (const l of Array.isArray(login) ? login : [login]) l.capEnd();
    await sleep(500);
  } finally {
    execFileSync('docker', ['unpause', HUB]);
  }
}

/** The lines of `container`'s log since `since`. */
function containerLog(container: string, since: string): string[] {
  const log = spawnSync('docker', ['logs', '--since', since, container], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return `${log.stdout ?? ''}\n${log.stderr ?? ''}`.split('\n');
}

/** CHECK `nick` from `op`'s server, or null when it is not there. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server for `account`. */
async function accountRows(op: RawSocketClient, account: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  return rows.filter(r => r.split(' ').includes(account));
}

/** The lines of the hub's user log written at or after `since` (an ISO
 * time; the log's stamps are UTC to the second, the hour not zero-padded:
 * "[2026-10-30 1:18:50]") that contain every one of `parts`. */
function hubUserLogSince(since: string, parts: string[]): string[] {
  const from = since.slice(0, 19).replace('T', ' ');
  return hubUserLog(parts).filter(l => (/^\[([^\]]+)\]/.exec(l)?.[1] ?? '').replace(/ (\d):/, ' 0$1:') >= from);
}

/** The hub container's IP on the compose network, or null (best effort;
 * narrows the leaf's `ss` check below to the hub's own connection). */
function hubContainerIp(): string | null {
  try {
    const out = execFileSync('docker', ['inspect', '-f',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', HUB], { encoding: 'utf8' }).trim();
    return out.split(/\s+/)[0] || null;
  } catch {
    return null;
  }
}

/** The leaf's STATS l SendQ toward the server named `peerName` (the
 * field after the name: "<name> <SendQ> <SendM> <SendKBytes> <RcveM>
 * <RcveKBytes> :<openSince>", ircd/s_stats.c stats_links); null when the
 * row is not found (so a caller treats "unknown" as "do not block"). */
async function leafStatsSendQ(leafOp: RawSocketClient, peerName: string): Promise<number | null> {
  leafOp.clearRawBuffer();
  const mark = leafOp.allParsedLines.length;
  leafOp.send('STATS l');
  await leafOp.waitForParsedLine(m => m.command === '219', 3000).catch(() => null);
  const row = leafOp.allParsedLines.slice(mark)
    .find(m => m.command === '211' && m.params[1] === peerName);
  leafOp.clearRawBuffer();
  if (!row) return null;
  const n = Number(row.params[2]);
  return Number.isFinite(n) ? n : null;
}

/** The leaf container's kernel Send-Q (`ss -tn`) summed over its
 * established connection(s) to `hubIp`; null when `ss` is unavailable or
 * no such connection is up. */
function leafKernelSendQ(hubIp: string): number | null {
  try {
    const out = execFileSync('docker', ['exec', 'nefarious2', 'ss', '-tn'], { encoding: 'utf8' });
    const rows = out.split('\n').filter(l => l.includes(hubIp) && /^ESTAB/.test(l.trim()));
    if (rows.length === 0) return null;
    let total = 0;
    for (const l of rows) {
      const n = Number(l.trim().split(/\s+/)[2]);
      if (Number.isFinite(n)) total += n;
    }
    return total;
  } catch {
    return null;
  }
}

/** Tighten the setup before the hub thaws (best effort, never fails the
 * test): wait up to `timeoutMs` for the leaf's own queue toward the hub
 * -- its userland SendQ (STATS l) and the kernel Send-Q (`ss`, inside the
 * leaf container) -- to drain to 0 or go unreadable. Makes a deferred
 * login's "peer sendq" miss (the leaf's BS C/N/BS A still queued on the
 * leaf's own side when the hub reads) rare rather than common. */
async function drainLeafSendQ(leafOp: RawSocketClient, hubIp: string | null, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const userq = await leafStatsSendQ(leafOp, HUB_NAME);
    const kernelq = hubIp === null ? null : leafKernelSendQ(hubIp);
    if ((userq === 0 || userq === null) && (kernelq === 0 || kernelq === null)) return;
    if (Date.now() >= deadline) return;
    await sleep(100);
  }
}

/** The P10 lines among `lines` that a server sent as its own QUIT: a Q
 * whose source is a server numeric (two characters), as a client with no
 * numeric of its own would be sourced. */
function serverSourcedQuits(lines: string[]): string[] {
  return lines.filter(l => /^(?:@\S+ )?[A-Za-z0-9[\]]{2} Q(?: |$)/.test(l));
}

/** What `c` hears first after its CAP END: its 001, the bouncer's defer
 * notice, or nothing within `ms` (the bed's hub runs under valgrind: the
 * flood ahead of the iauth answer takes it 10-20 s). */
async function firstWord(c: RawSocketClient, ms = 45_000): Promise<'001' | 'defer' | ''> {
  const m = await c.waitForParsedLine(x => x.command === '001'
    || (x.command === 'NOTICE' && DEFER_NOTICE.test(x.params[x.params.length - 1] ?? '')), ms).catch(() => null);
  if (!m) return '';
  return m.command === '001' ? '001' : 'defer';
}

/** Wait until the hub answers `op` again (up to 40 s): a split can set off
 * the hub's retention purge, which stalls its main loop for 15-20 s, and a
 * client that connects meanwhile times out in CAP LS. */
async function responsive(op: RawSocketClient): Promise<void> {
  const tag = `dfr-ready-${Date.now()}`;
  op.send(`PING :${tag}`);
  await op.waitForParsedLine(m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === tag, 40_000);
}

/** How many of the WALLHOPS carrying `text` `c` received since line
 * `mark` (a local hop hears one as NOTICE %#chan), once `want` arrived or
 * `ms` passed. */
async function received(c: RawSocketClient, mark: number, text: string, want: number, ms = 90_000): Promise<number> {
  const count = () => c.allParsedLines.slice(mark).filter(m => (m.command === 'NOTICE' || m.command === 'WALLHOPS')
    && (m.params[m.params.length - 1] ?? '').includes(text)).length;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && count() < want) await sleep(200);
  return count();
}

describe('bouncer: a deferred login waits only on a link that can carry a BS C, and leaves the queue when it quits', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(async () => {
    try { execFileSync('docker', ['unpause', HUB], { stdio: 'ignore' }); } catch { /* not paused */ }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* */ }
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
  });

  /**
   * F1 today: its only links are legacy. With the leaf split off, the hub's
   * one link is the stock slot (X3 behind it); the slot's WALLHOPS are
   * unread on that link while the hub handles the login. No BS C can come
   * over it, so the login registers at once.
   */
  it('only a legacy link has unread bytes: the login is not deferred', async () => {
    const { op } = await metadataOper();
    track(op);
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) pool.push(account);
    await holdOn(op, account);
    const loginNick = uniqueNick('dfl');
    let login: RawSocketClient | null = null;

    try {
      await acrossASplit(op, LEAF_NAME, async () => {
        await responsive(op);
        const s = track(await ircOper(SLOT.host, SLOT.port));
        const chan = await floodChannel(op, s);
        login = await loginHeldAtCap(account, password, loginNick);
        const text = `slot-${uniqueId()}`;
        const mark = op.allParsedLines.length;
        await loginWhileLinkUnread(login, s, chan, text);
        const first = await firstWord(login);
        expect(await received(op, mark, text, FLOOD_LINES), 'setup: the slot\'s WALLHOPS came over the link').toBe(FLOOD_LINES);
        expect(first, 'the login registers: no BS C can come over the legacy link').toBe('001');
        expect(hubUserLog([loginNick, 'deferr']), 'nothing deferred it').toEqual([]);
        // Self-validating (hotfix review Minor 3): the hub says the slot's
        // link had unread bytes when the login registered. Without that line
        // the flood was read before the registration and the case proved
        // nothing: a missed setup, not a pass.
        expect(hubUserLog([loginNick, SLOT_NAME, LEGACY_UNREAD_LOG]).length,
          'setup: the slot\'s link had unread bytes when the login registered (else raise FLOOD_LINES)').toBeGreaterThan(0);
      });
    } finally {
      // Still connected through the relink: on a build that deferred it, the
      // leaf's end of burst drains it, so no stale queue entry outlives it.
      const l = login as RawSocketClient | null;
      if (l) {
        try { await bouncerDisableHold(l); } catch { /* */ }
        try { l.send('QUIT'); l.close(); } catch { /* */ }
      }
    }
  }, 300_000);

  /**
   * The leaf (a fork server: its link can carry a BS C) has unread bytes,
   * so the login is deferred; it quits before any drain; the next
   * connection takes the freed client's memory (the free list hands back
   * the last one freed); the queue is drained -- once the leaf's bytes are
   * read (W3 12c-2b fix 2, row 412), and at the leaf's next end of burst
   * (it relinks). The hub stays up and the next connection is welcomed
   * once. The login quits as soon as it hears of the defer, while the
   * leaf's flood is still unread (DEFER_LINES), since the drain no longer
   * waits for an end of burst.
   */
  it('a deferred login that quits before the drain: the next end of burst leaves the hub up', async () => {
    const since = new Date().toISOString();
    const { op } = await metadataOper();
    track(op);
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) pool.push(account);
    await holdOn(op, account);
    const leafOp = track(await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
    const chan = await floodChannel(op, leafOp);
    const loginNick = uniqueNick('dfd');
    const login = await loginHeldAtCap(account, password, loginNick);

    const text = `leaf-${uniqueId()}`;
    const mark = op.allParsedLines.length;
    await loginWhileLinkUnread(login, leafOp, chan, text, DEFER_LINES);
    const first = await firstWord(login);
    expect(first, 'setup: the login is deferred (the fork leaf\'s link had unread bytes)').toBe('defer');

    // It quits while deferred.
    login.send('QUIT :gone while deferred');
    await login.waitForParsedLine(m => m.command === 'ERROR', 30_000).catch(() => null);
    expect(login.allParsedLines.filter(m => m.command === '001'), 'setup: it quit while deferred (else raise DEFER_LINES)').toEqual([]);
    login.close();
    expect(await received(op, mark, text, DEFER_LINES), 'setup: the leaf\'s WALLHOPS came over the link').toBe(DEFER_LINES);
    expect.soft(hubUserLog([loginNick, LEAF_NAME]).length, 'the defer is logged, naming the leaf').toBeGreaterThan(0);
    await sleep(500);

    // The next connection (it takes the freed client's memory).
    const nextNick = uniqueNick('dfn');
    const next = track(await createRawSocketClient());
    await next.capLs();
    next.capEnd();
    next.register(nextNick);
    await next.waitForNumeric('001', 10_000);
    await sleep(500);
    const nextMark = next.allParsedLines.length;

    // The next end of burst: the leaf relinks.
    await acrossASplit(op, LEAF_NAME, async () => { /* split, then heal */ });
    await sleep(2000);
    await responsive(op).catch(() => { /* hubStillUp says what is wrong */ });

    await hubStillUp(op, since);
    expect(next.allParsedLines.slice(nextMark).filter(m => m.command === '001').length,
      'the next connection is welcomed once').toBe(0);
    next.send('PING :dfn-alive');
    const pong = await next.waitForParsedLine(m => m.command === 'PONG'
      && (m.params[m.params.length - 1] ?? '') === 'dfn-alive', 8000).catch(() => null);
    expect(pong?.command, 'the next connection is still connected').toBe('PONG');
    expect(hubUserLog([loginNick, 'draining']), 'the quit login is never drained').toEqual([]);
  }, 300_000);

  /**
   * W3 12c-2b fix 2 (N3, register row 412): two logins are deferred on the
   * leaf's link (a fork link: it can carry a BS C).
   *  - A deferred login is an unregistered connection until the drain: no
   *    numeric, nothing on the wire, no JOIN. Before, it had been through
   *    register_user()'s prologue (counted, the registered command table):
   *    its JOIN was taken, and its QUIT went out sourced from the hub alone
   *    ("<hub> Q"), which a peer reads as a server's QUIT ("Server QUIT,
   *    not SQUIT?").
   *  - The drain runs once the link's bytes are read: the waiting login is
   *    welcomed once, promptly, with no end of burst anywhere (before, it
   *    waited for the next netjoin), and counted once (before, the drain
   *    ran the prologue a second time: drift).
   */
  it("a deferred login is unregistered until the drain, which runs once the leaf's bytes are read", async () => {
    const since = new Date().toISOString();
    const { op } = await metadataOper();
    track(op);
    const a1 = await getTestAccount();
    if (a1.fromPool) pool.push(a1.account);
    const a2 = await getTestAccount();
    if (a2.fromPool) pool.push(a2.account);
    await holdOn(op, a1.account);
    await holdOn(op, a2.account);
    const leafOp = track(await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
    const chan = await floodChannel(op, leafOp);
    // Baselines before the logins exist (an unregistered connection is in
    // none of these counts).
    const hubZ0: Counters = await stableCounters(op);
    const leafZ0: Counters = await stableCounters(leafOp);

    // A plain client of the hub that will try the waiting login's nick
    // while it is deferred (fix round 3, I-4).
    const nicker = track(await createRawSocketClient());
    await nicker.capLs();
    nicker.capEnd();
    nicker.register(uniqueNick('dfz'));
    await nicker.waitForNumeric('001', 10_000);

    const waitNick = uniqueNick('dfw');
    const quitNick = uniqueNick('dfq');
    const waiter = track(await loginHeldAtCap(a1.account, a1.password, waitNick));
    const quitter = track(await loginHeldAtCap(a2.account, a2.password, quitNick));
    const text = `leaf-${uniqueId()}`;
    const mark = op.allParsedLines.length;
    const wMark = waiter.allParsedLines.length;
    await loginWhileLinkUnread([waiter, quitter], leafOp, chan, text, DEFER_LINES);
    const [wFirst, qFirst] = await Promise.all([firstWord(waiter), firstWord(quitter)]);
    expect(wFirst, 'setup: the first login is deferred (the leaf\'s link had unread bytes)').toBe('defer');
    expect(qFirst, 'setup: the second login is deferred').toBe('defer');

    // While deferred: the one's JOIN is an unregistered connection's, the
    // other quits.
    const joinChan = uniqueChannel('dfj');
    const nMark = nicker.allParsedLines.length;
    waiter.send(`JOIN ${joinChan}`);
    quitter.send('QUIT :gone while deferred');
    nicker.send(`NICK ${waitNick}`);
    const joinAnswer = await waiter.waitForParsedLine(m => m.command === '451'
      || m.command === '001' || (m.command === 'JOIN'), 60_000).catch(() => null);
    expect(joinAnswer?.command, 'setup: the JOIN reached the hub while the login was deferred (else raise DEFER_LINES)').not.toBe('001');
    expect.soft(joinAnswer?.command, 'the deferred login\'s JOIN is refused as unregistered (451)').toBe('451');
    await quitter.waitForParsedLine(m => m.command === 'ERROR', 30_000).catch(() => null);
    expect(quitter.allParsedLines.filter(m => m.command === '001'), 'setup: the second login quit while deferred').toEqual([]);
    quitter.close();
    // A local NICK onto the deferred login's nick is refused (433); the
    // deferred login stays (fix round 3, I-4: it was "Overridden by other
    // sign on").
    const nickAnswer = await nicker.waitForParsedLine(m => m.command === '433' || m.command === 'NICK', 30_000)
      .catch(() => null);
    expect.soft(nickAnswer?.command, "a local NICK onto the deferred login's nick gets 433").toBe('433');
    expect.soft(nicker.allParsedLines.slice(nMark).filter(m => m.command === 'NICK'), 'the nick is not taken').toEqual([]);
    // Self-validating (W3 12c-2b carry, Minor 6): the 433 is the deferred
    // login's refusal, not the plain "in use" a registered holder gets.
    expect.soft(hubUserLogSince(since, [`a local NICK ${waitNick} onto a deferred login's nick is refused`]).length,
      "the hub logs the refusal of the NICK onto the deferred login's nick").toBeGreaterThan(0);

    // The drain: once the leaf's bytes are read, with no end of burst.
    const welcome = await waiter.waitForParsedLine(m => m.command === '001', 120_000).catch(() => null);
    expect.soft(welcome?.command, 'the waiting login is welcomed once the leaf\'s bytes are read (no end of burst)').toBe('001');
    expect(await received(op, mark, text, DEFER_LINES), 'setup: the leaf\'s WALLHOPS came over the link').toBe(DEFER_LINES);
    if (!welcome) {
      // The old drain: the next end of burst (the leaf relinks).
      await acrossASplit(op, LEAF_NAME, async () => { /* split, then heal */ });
      await responsive(op).catch(() => { /* counted below */ });
      await waiter.waitForParsedLine(m => m.command === '001', 30_000).catch(() => null);
    }
    await sleep(2000);
    expect.soft(waiter.allParsedLines.slice(wMark).filter(m => m.command === '001').length,
      'the waiting login is welcomed once').toBe(1);
    expect(waiter.allParsedLines.slice(wMark).filter(m => m.command === 'JOIN'),
      'no JOIN of the deferred login was taken').toEqual([]);
    expect(waiter.allParsedLines.slice(wMark).filter(m => m.command === 'ERROR'),
      'the waiting login stays connected').toEqual([]);
    expect.soft(hubUserLogSince(since, [`the link to ${LEAF_NAME} has no unread bytes left: draining`]).length,
      "the drain ran when the leaf's bytes were read (row 412)").toBeGreaterThan(0);

    // Nothing of the quitter went on the wire: no server-sourced Q at the
    // leaf or the slot, no protocol violation reported back to the hub.
    await sleep(1000);
    expect(serverSourcedQuits(parsedServerLines('nefarious2', since)), 'the leaf parsed no server-sourced Q').toEqual([]);
    expect(serverSourcedQuits(parsedServerLines('nefarious-upstream', since)), 'the slot parsed no server-sourced Q').toEqual([]);
    for (const peer of ['nefarious2', 'nefarious-upstream'])
      expect(containerLog(peer, since).filter(l => /Server QUIT, not SQUIT/.test(l)),
        `${peer} reported no server QUIT`).toEqual([]);

    // Counted once: the waiter is a live primary of the hub; besides it only
    // the plain client that tried its nick.
    const members: CountedMember[] = [{ role: 'live', home: HUB_NAME }, { role: 'live', home: HUB_NAME }];
    const hubWant = expectedCounters(hubZ0, HUB_NAME, members);
    expect.soft(await settledCounters(op, hubWant), "the hub's counters").toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, members);
    expect.soft(await settledCounters(leafOp, leafWant), "the leaf's counters").toEqual(leafWant);
    expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
    await hubStillUp(op, since);
    try { await bouncerDisableHold(waiter); } catch { /* */ }
  }, 360_000);

  /**
   * W3 12c-2b fix round 3, I-1 and I-2: the prod shape the defer is for.
   * Two devices of one account log in at once, one on the leaf, one on the
   * hub. The leaf's login makes the session (BS C, N, BS A over the link);
   * the hub's is deferred on the link's unread bytes and must attach to it
   * as an alias: one primary and one session id on both servers.
   *  - I-1: the drain ran inside the BS C line, before the same read's N
   *    and BS A: the chooser saw the fresh replica with no primary, answered
   *    ORPHAN, and the hub login reclaimed it ("reclaiming orphaned ACTIVE
   *    session"): two live primaries under one id.
   *  - I-2 (same nick): the leaf's N took the deferred login's nick (it is
   *    no user yet), and the drain then dropped it as "no NICK yet": no 001
   *    until the registration timeout. It must take the primary's nick as
   *    its alias.
   * The leaf's flood goes first on the link, so the hub login is deferred
   * before any of the leaf login's lines are read.
   */
  for (const sameNick of [false, true]) {
    it(`two logins of one account at once (${sameNick ? 'one nick' : 'two nicks'}): the hub's, deferred, becomes an alias of the leaf's -- one primary, one id`, async () => {
      const since = new Date().toISOString();
      const { op } = await metadataOper();
      track(op);
      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);
      await holdOn(op, acc.account);
      const leafOp = track(await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
      const chan = await floodChannel(op, leafOp);
      const hubZ0: Counters = await stableCounters(op);
      const leafZ0: Counters = await stableCounters(leafOp);

      const leafNick = uniqueNick('dpl');
      const hubNick = sameNick ? leafNick : uniqueNick('dph');
      const hubLogin = track(await loginHeldAtCap(acc.account, acc.password, hubNick));
      const hMark = hubLogin.allParsedLines.length;
      let leafLogin: RawSocketClient | null = null;
      const text = `leaf-${uniqueId()}`;
      const mark = op.allParsedLines.length;
      const hubIp = sameNick ? hubContainerIp() : null;
      await loginWhileLinkUnread(hubLogin, leafOp, chan, text, DEFER_LINES, async () => {
        // The leaf's login, while the hub is frozen: its BS C, N and BS A
        // queue on the link behind the flood.
        const r = await createSaslBouncerClient(acc.account, acc.password,
          { host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port, nick: leafNick });
        leafLogin = track(r.client);
        expect(r.nick, 'setup: the leaf login registered under its nick').toBe(leafNick);
        // Tighten the setup (one-nick variant only; best effort, never
        // fails the test): wait for the leaf's own queue toward the hub --
        // its userland SendQ (STATS l) and the kernel Send-Q (`ss`, inside
        // the leaf container) -- to drain to 0, so the BS C/N/BS A this
        // login just made are out of the leaf's own sendq by the time the
        // hub thaws and reads (FIONREAD cannot see a peer's sendq: that is
        // what makes the miss below rare rather than common).
        if (sameNick) await drainLeafSendQ(leafOp, hubIp);
        else await sleep(500);
      });
      const leaf = leafLogin as RawSocketClient | null;
      expect(leaf, 'setup: the leaf login').not.toBeNull();
      const first = await firstWord(hubLogin);
      expect(first, "setup: the hub login is deferred (the leaf's link had unread bytes)").toBe('defer');
      const deferredAt = Date.now();
      const welcome = await hubLogin.waitForParsedLine(m => m.command === '001', 90_000).catch(() => null);
      expect(welcome?.command, 'the hub login is welcomed').toBe('001');
      if (sameNick)
        expect(Date.now() - deferredAt, 'within seconds of its defer (I-2)').toBeLessThan(30_000);
      expect(await received(op, mark, text, DEFER_LINES), "setup: the leaf's WALLHOPS came over the link").toBe(DEFER_LINES);
      await sleep(3000);

      // Detect a missed defer precisely (ruling W3-FINAL-b): the hub logs
      // "<peer>'s new session <sessid> of <account> stays apart from ours
      // <sessid>" (BS C, bounce_bsc_fresh_apart) only when its own
      // deferred login already drained and made a live session of its own
      // before the leaf's BS C -- still behind this login's own N and BS A
      // in the leaf's sendq; FIONREAD cannot see a peer's sendq -- was read
      // here. One-nick variant only: with two nicks there is no collision
      // to converge the two sessions under, so a miss there would stay
      // apart instead (not this case).
      const missedDefer = sameNick
        && hubUserLogSince(since, [acc.account, 'stays apart from ours']).length > 0;

      // One primary, one id, on both servers: the leaf login, with the hub
      // login its alias -- unless the defer missed (below).
      const leafNum = (await check(leafOp, leafNick))?.primary?.numeric ?? '';
      expect(leafNum, "the leaf login's numeric").toMatch(/^[A-Za-z0-9[\]]{5}$/);
      const hubSt = await check(op, leafNick);
      const leafSt = await check(leafOp, leafNick);
      expect(lastNick(hubLogin).toLowerCase(), "the hub login carries the primary's nick").toBe(leafNick.toLowerCase());
      expect(hubLogin.allParsedLines.slice(hMark).filter(m => m.command === 'ERROR'), 'the hub login stays connected').toEqual([]);
      expect(hubUserLogSince(since, ['reclaiming orphaned ACTIVE session']), 'nothing reclaimed the fresh session as an orphan').toEqual([]);
      expect.soft(hubUserLogSince(since, [`the link to ${LEAF_NAME} has no unread bytes left: draining`]).length,
        "the drain ran when the leaf's bytes were read").toBeGreaterThan(0);

      if (missedDefer) {
        // Ruling W3-FINAL-b: a missed defer must be reported precisely and
        // must never hide a regression -- assert the state the N
        // collision's D.2 swap converges to (one id since `2a12b2bc`), not
        // the clean defer's fixed alias shape (which side ends up primary
        // is not guaranteed by this path).
        const hubInfo = await bouncerInfo(hubLogin);
        const leafInfo = await bouncerInfo(leaf as RawSocketClient);
        expect(hubInfo?.sessionId, 'one session id on both servers (BOUNCER INFO)')
          .toBe(leafInfo?.sessionId);
        expect(hubSt?.primary?.numeric, 'one primary, agreed by both servers')
          .toBe(leafSt?.primary?.numeric);
        expect(hubSt?.primary?.numeric, 'one primary').toMatch(/^[A-Za-z0-9[\]]{5}$/);
        expect(await accountRows(op, acc.account), "one row in the account's session list on the hub").toHaveLength(1);
        expect(await accountRows(leafOp, acc.account), "one row in the account's session list on the leaf").toHaveLength(1);
        expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
        expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
        console.log('setup: the defer missed (peer sendq); converged under one id');
      } else {
        expect(hubSt?.primary?.numeric, "the hub's primary is the leaf login").toBe(leafNum);
        expect(leafSt?.primary?.numeric, "the leaf's primary is the leaf login").toBe(leafNum);
        expect(hubSt?.aliases.filter(a => a.locality === 'local').length, 'the hub login is its alias on the hub').toBe(1);
        expect(leafSt?.aliases.length, 'the leaf files one alias').toBe(1);
        expect(hubSt?.primary?.sessid, 'one session id').toBe(leafSt?.primary?.sessid);
        expect(await accountRows(op, acc.account), 'one session on the hub').toHaveLength(1);
        expect(await accountRows(leafOp, acc.account), 'one session on the leaf').toHaveLength(1);

        const hubWant = expectedCounters(hubZ0, HUB_NAME, [{ role: 'live', home: LEAF_NAME }, { role: 'alias', home: HUB_NAME }]);
        expect.soft(await settledCounters(op, hubWant), "the hub's counters").toEqual(hubWant);
        const leafWant = expectedCounters(leafZ0, LEAF_NAME, [{ role: 'live', home: LEAF_NAME }, { role: 'alias', home: HUB_NAME }]);
        expect.soft(await settledCounters(leafOp, leafWant), "the leaf's counters").toEqual(leafWant);
        expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
        expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
      }
      await hubStillUp(op, since);
      for (const c of [leaf, hubLogin]) {
        try { if (c) await bouncerDisableHold(c); } catch { /* */ }
      }
    }, 360_000);
  }
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NETEM = path.resolve(HERE, '../../../scripts/netem-link.sh');
/** What check_auth_finished() tells a login it defers while a link bursts. */
const BURST_NOTICE = /waiting for burst convergence/i;
/** The cap on a relinking server's traffic toward the hub: its net.burst
 * then takes seconds to read (scripts/netem-link.sh's rate). */
const SLOW_RATE = '4kbit';

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lastParam = (m: { params: string[] }): string => m.params[m.params.length - 1] ?? '';

/** A server the hub relinks: its name, container and client port. */
interface SlowLink { name: string; container: 'nefarious2' | 'nefarious-upstream'; host: string; port: number }
const LEAF_LINK: SlowLink = { name: LEAF_NAME, container: 'nefarious2', host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port };
const SLOT_LINK: SlowLink = { name: SLOT_NAME, container: 'nefarious-upstream', host: SLOT.host, port: SLOT.port };

/** Clear every delay the cases set (never leave one behind). */
function netemOffAll(): void {
  for (const c of ['nefarious2', 'nefarious-upstream', 'nefarious']) {
    try { execFileSync(NETEM, ['off', c], { encoding: 'utf8' }); } catch { /* best effort */ }
  }
}

/** `op` (an oper on the relinking server) holds channels with `bans` bans
 * in all (24 a channel: a channel's ban list holds AVBANLEN * MAXBANS
 * bytes, 1800 by default), so that server's burst carries ~60 bytes of ban
 * list per ban (random, so a compressed link does not shrink them) and
 * spans several packets: the rate cap then spreads it over seconds. Each
 * MODE waits for its echo (an oper is fake-lagged too). */
async function inflateBurst(op: RawSocketClient, bans: number): Promise<void> {
  let chan = '';
  for (let i = 0; i < bans; i += 6) {
    if (i % 24 === 0) {
      chan = uniqueChannel('dfb');
      op.send(`JOIN ${chan}`);
      await op.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 15_000);
    }
    const masks: string[] = [];
    for (let j = i; j < Math.min(bans, i + 6); j++) masks.push(`*!*@${randomBytes(30).toString('base64url')}.b${j}.example`);
    op.send(`MODE ${chan} +${'b'.repeat(masks.length)} ${masks.join(' ')}`);
    const last = masks[masks.length - 1];
    await op.waitForParsedLine(m => m.command === 'MODE' && m.params.includes(last), 30_000);
  }
  await sleep(1000);
}

/** `oper`'s server's feature `name` as GET reports it ('' when unanswered). */
async function getFeature(oper: RawSocketClient, name: string): Promise<string> {
  oper.send(`GET ${name}`);
  const r = await oper.waitForParsedLine(m => m.command === '284' && lastParam(m).includes(name), 8000).catch(() => null);
  return r ? lastParam(r).replace(/^.*:\s*/, '') : '';
}

/** SET `name` `value` on `oper`'s server and read it back. */
async function setFeature(oper: RawSocketClient, name: string, value: string): Promise<string> {
  oper.send(`SET ${name} ${value}`);
  await sleep(300);
  return getFeature(oper, name);
}

/**
 * Relink `link` to the hub with that server's traffic toward the hub capped
 * (SLOW_RATE), so the hub reads its net.burst over seconds. `op` is an oper
 * on the hub (it hears the server notices). `beforeConnect` runs while the
 * link is split; `atJunction` as soon as `op` hears the link's "Net
 * junction" (the hub has read its SERVER line: the link is mid-burst).
 * Returns what was heard and when the end of burst was.
 */
async function slowRelink(op: RawSocketClient, link: SlowLink, beforeConnect: () => Promise<void>,
                          atJunction: () => Promise<void>): Promise<{ junction: boolean; eob: boolean; junctionAt: number; eobAt: number }> {
  op.send(`SQUIT ${link.name} :w3t12c3 slow relink`);
  expect(await waitLink(op, link.name, false, 20_000), `setup: ${link.name} left the hub`).toBe(true);
  // Capped at once: the link's own autoconnect may come first.
  execFileSync(NETEM, ['on', '0', link.container, 'nefarious', SLOW_RATE], { encoding: 'utf8' });
  let junctionAt = 0;
  let eobAt = 0;
  try {
    await beforeConnect();
    op.send(`CONNECT ${link.name}`);
    const j = await op.waitForParsedLine(m => m.command === 'NOTICE'
      && new RegExp(`Net junction: \\S+ ${reEscape(link.name)}`).test(lastParam(m)), 90_000).catch(() => null);
    junctionAt = Date.now();
    if (j) await atJunction();
    const e = await op.waitForParsedLine(m => m.command === 'NOTICE'
      && new RegExp(`Completed net\\.burst from ${reEscape(link.name)}`).test(lastParam(m)), 120_000).catch(() => null);
    eobAt = Date.now();
    return { junction: !!j, eob: !!e, junctionAt, eobAt };
  } finally {
    netemOffAll();
  }
}

/** What `c` hears first after its CAP END during a burst: its 001, the
 * burst defer's notice, an ERROR, or nothing within `ms`. */
async function firstBurstWord(c: RawSocketClient, ms = 15_000): Promise<'001' | 'defer' | 'error' | ''> {
  const m = await c.waitForParsedLine(x => x.command === '001' || x.command === 'ERROR'
    || (x.command === 'NOTICE' && BURST_NOTICE.test(lastParam(x))), ms).catch(() => null);
  if (!m) return '';
  return m.command === '001' ? '001' : m.command === 'ERROR' ? 'error' : 'defer';
}

/**
 * W3 12c-3 (the 12c-2b carry, item 8): an end of burst releases a login
 * deferred at authentication. A login that completes SASL while any server
 * link of the hub is mid-burst is queued (check_auth_finished(); the
 * auth-time defer) and drained once no link bursts: since 12c-2b fix round
 * 3 only at the end of a server link's read (bounce_link_input_read()),
 * for legacy links too. The relinking server's traffic toward the hub is
 * capped, so its net.burst stays open for seconds, and the login's CAP END
 * lands while the hub reads it.
 */
describe('bouncer: a login deferred during a relink burst is released by that end of burst', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };
  /** Hub features a case changed, with the value to put back. */
  const restore: { name: string; value: string }[] = [];

  afterEach(async () => {
    netemOffAll();
    if (restore.length) {
      try {
        const op = await ircOper();
        for (const f of restore.splice(0)) {
          const got = await setFeature(op, f.name, f.value);
          if (got.toUpperCase() !== f.value.toUpperCase()) console.warn(`the hub's ${f.name} is not back at ${f.value}: ${got}`);
        }
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not restore the hub's features: ${(err as Error).message}`);
      }
    }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* */ }
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
  }, 180_000);

  afterAll(() => netemOffAll());

  for (const which of ['leaf', 'slot'] as const) {
    const link = which === 'leaf' ? LEAF_LINK : SLOT_LINK;
    const aware = which === 'leaf';
    it(`a login during the ${which}'s relink burst (${aware ? 'an IRCv3-aware link' : 'a legacy link'}) is deferred, and that link's end of burst releases it`, async () => {
      const since = new Date().toISOString();
      const { op } = await metadataOper();
      track(op);
      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);
      await holdOn(op, acc.account);
      const linkOp = track(await ircOper(link.host, link.port));
      // The slot's own burst fits one packet: spread it over a few.
      await inflateBurst(linkOp, aware ? 12 : 30);
      const hubZ0: Counters = await stableCounters(op);
      const nick = uniqueNick('dfe');
      const login = track(await loginHeldAtCap(acc.account, acc.password, nick));
      const lMark = login.allParsedLines.length;
      let first: '001' | 'defer' | 'error' | '' = '';
      let welcomedEarly = false;
      const r = await slowRelink(op, link, async () => { /* split */ }, async () => {
        login.capEnd();
        first = await firstBurstWord(login);
        // The burst is still being read a second later: no 001 yet.
        await sleep(1000);
        welcomedEarly = login.allParsedLines.slice(lMark).some(m => m.command === '001');
      });
      expect(r.junction, `setup: the hub heard the ${which}'s net junction`).toBe(true);
      expect(first, `setup: the login was deferred for the burst (else the ${which}'s burst was read before its CAP END)`).toBe('defer');
      expect(r.eob, `the hub read the ${which}'s end of burst`).toBe(true);
      expect(welcomedEarly, 'no 001 while the burst is still being read').toBe(false);
      const welcome = await login.waitForParsedLine(m => m.command === '001', 30_000).catch(() => null);
      expect(welcome?.command, `the ${which}'s end of burst releases the login: 001`).toBe('001');
      await sleep(2000);
      expect(login.allParsedLines.slice(lMark).filter(m => m.command === '001').length, 'welcomed once').toBe(1);
      expect(login.allParsedLines.slice(lMark).filter(m => m.command === 'ERROR'), 'it stays connected').toEqual([]);
      expect(hubUserLogSince(since, [`draining the deferred registration of ${nick}`]).length,
        'the drain registered it').toBeGreaterThan(0);
      expect(hubUserLogSince(since, aware
        ? [`the link to ${link.name} has no unread bytes left: draining`]
        : [`after a read of the link to ${link.name} nothing holds the deferred registrations back`]).length,
      `the drain ran at the end of a read of the ${which}'s link`).toBeGreaterThan(0);
      const hubWant = expectedCounters(hubZ0, HUB_NAME, [{ role: 'live', home: HUB_NAME }]);
      expect.soft(await settledCounters(op, hubWant), "the hub's counters").toEqual(hubWant);
      expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
      await hubStillUp(op, since);
      try { await bouncerDisableHold(login); } catch { /* */ }
    }, 300_000);
  }

  /**
   * W3 12c-2b carry, Minor 1: a deferred login whose nick a peer's N took
   * is given it back unhashed when its holder is the account's session
   * primary (I-2), for the alias attach. Any other route registered it
   * under that nick anyway -- here auto-resume is off on the hub, so the
   * registration goes on in no session -- and sent an N for a nick the
   * holder has: a nick-collision KILL. Now: 433, and its next NICK is
   * welcomed.
   */
  it("a login deferred during the leaf's relink burst, whose nick the leaf's burst gives the account's primary, with auto-resume off here: 433, never a collision", async () => {
    const since = new Date().toISOString();
    const { op } = await metadataOper();
    track(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    await holdOn(op, acc.account);
    const was = await getFeature(op, 'BOUNCER_AUTO_RESUME');
    expect(was, 'setup: the hub reports BOUNCER_AUTO_RESUME').not.toBe('');
    restore.push({ name: 'BOUNCER_AUTO_RESUME', value: was });
    expect(await setFeature(op, 'BOUNCER_AUTO_RESUME', 'FALSE'), "setup: the hub's auto-resume is off").toMatch(/FALSE/i);
    const leafOp = track(await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
    const X = uniqueNick('dfc');
    const X2 = uniqueNick('dfd');
    let leaf: RawSocketClient | null = null;
    let hubLogin: RawSocketClient | null = null;
    let lMark = 0;
    let first: '001' | 'defer' | 'error' | '' = '';
    const r = await slowRelink(op, LEAF_LINK, async () => {
      // The leaf, split off: the account's login there takes X and makes
      // the session. The hub's login of the account asks for X too.
      const rl = await createSaslBouncerClient(acc.account, acc.password,
        { host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port, nick: X });
      leaf = track(rl.client);
      expect(rl.nick, 'setup: the leaf login is X').toBe(X);
      hubLogin = track(await loginHeldAtCap(acc.account, acc.password, X));
      lMark = hubLogin.allParsedLines.length;
    }, async () => {
      (hubLogin as unknown as RawSocketClient).capEnd();
      first = await firstBurstWord(hubLogin as unknown as RawSocketClient);
    });
    const h = hubLogin as unknown as RawSocketClient;
    const l = leaf as unknown as RawSocketClient;
    expect(r.junction && r.eob, 'setup: the hub read the leaf\'s burst').toBe(true);
    expect(first, 'setup: the hub login was deferred for the burst').toBe('defer');
    const lLeafMark = 0;
    const answer = await h.waitForParsedLine(m => m.command === '433' || m.command === '001'
      || m.command === 'ERROR' || m.command === 'KILL', 30_000).catch(() => null);
    await sleep(3000);
    expect(answer?.command, 'the hub login is refused its nick (433), not registered under it').toBe('433');
    expect(h.allParsedLines.slice(lMark).filter(m => m.command === '001'), 'no 001 under X').toEqual([]);
    expect(closedOrKilledRaw(l, lLeafMark), 'the leaf login, X, is untouched').toEqual([]);
    // Its next NICK is welcomed.
    h.send(`NICK ${X2}`);
    const welcome = await h.waitForParsedLine(m => m.command === '001', 30_000).catch(() => null);
    expect(welcome?.command, 'its next NICK is welcomed').toBe('001');
    expect(welcome?.params[0], 'as that nick').toBe(X2);
    await sleep(2000);
    expect(h.allParsedLines.slice(lMark).filter(m => m.command === 'ERROR' || m.command === 'KILL'),
      'the hub login stays connected').toEqual([]);
    for (const [c, t] of [[l, 'dfc-leaf'], [h, 'dfc-hub']] as const) {
      c.send(`PING :${t}`);
      expect((await c.waitForParsedLine(m => m.command === 'PONG' && lastParam(m) === t, 8000).catch(() => null))?.command,
        `${t} answers`).toBe('PONG');
    }
    for (const ctr of ['nefarious', 'nefarious2', 'nefarious-upstream'] as const)
      expect(parsedServerLines(ctr, since).filter(x => / D \S+ :.*[Cc]ollision/.test(x)), `no collision KILL reached ${ctr}`).toEqual([]);
    expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
    await hubStillUp(op, since);
    for (const c of [l, h]) {
      try { await bouncerDisableHold(c); } catch { /* */ }
    }
  }, 300_000);

  /**
   * W3 12c-2b carry, Minor 4: the auth-time defer did not reset the
   * registration clock, so a login that spent most of CONNECTTIMEOUT in
   * CAP and SASL met "Registration Timeout" part-way through a long
   * netburst. The login connects, waits in CAP until late in its window,
   * and its CAP END lands at the junction of a slow leaf relink whose burst
   * outlasts what is left of that window. A guard on the bed: the bed's
   * iauth asks for the extra wait (IAUTH_EXTRAWAIT), which resets the clock
   * at the CAP END's iauth hurry, a moment before the defer, so the case
   * passed before the fix too; without that policy (no iauth, or one that
   * does not ask) the clock ran from the connect.
   */
  it("a login deferred for the leaf's burst late in its registration window gets a full window from the defer", async () => {
    const since = new Date().toISOString();
    const { op } = await metadataOper();
    track(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    await holdOn(op, acc.account);
    const leafOp = track(await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
    await inflateBurst(leafOp, 108);
    // A short window, so the case does not wait it out in CAP (and the
    // leaf's own autoconnect does not come first).
    const window = 25;
    const was = await getFeature(op, 'CONNECTTIMEOUT');
    expect(was, 'setup: the hub reports CONNECTTIMEOUT').toMatch(/^\d+$/);
    restore.push({ name: 'CONNECTTIMEOUT', value: was });
    expect(await setFeature(op, 'CONNECTTIMEOUT', String(window)), "setup: the hub's CONNECTTIMEOUT is short").toBe(String(window));
    const nick = uniqueNick('dft');
    let login: RawSocketClient | null = null;
    let connectedAt = 0;
    let lMark = 0;
    let first: '001' | 'defer' | 'error' | '' = '';
    const r = await slowRelink(op, LEAF_LINK, async () => {
      connectedAt = Date.now();
      login = track(await loginHeldAtCap(acc.account, acc.password, nick));
      lMark = login.allParsedLines.length;
      // Late in its window: the junction comes ~11 s after the CONNECT.
      await sleep((window - 20) * 1000 - (Date.now() - connectedAt));
    }, async () => {
      (login as unknown as RawSocketClient).capEnd();
      first = await firstBurstWord(login as unknown as RawSocketClient);
    });
    const c = login as unknown as RawSocketClient;
    expect(r.junction, 'setup: the hub heard the leaf\'s net junction').toBe(true);
    expect(first, 'setup: the login was deferred for the burst').toBe('defer');
    expect((r.junctionAt - connectedAt) / 1000, `setup: the CAP END came inside the login's ${window} s window`).toBeLessThan(window - 2);
    expect((r.eobAt - connectedAt) / 1000,
      'setup: the burst outlasted the window counted from the connect (else inflate the burst)').toBeGreaterThan(window + 2);
    const answer = await c.waitForParsedLine(m => m.command === '001' || m.command === 'ERROR', 30_000).catch(() => null);
    expect(answer?.command === 'ERROR' ? lastParam(answer) : answer?.command,
      'the login is welcomed after the end of burst, not timed out').toBe('001');
    expect(c.allParsedLines.slice(lMark).filter(m => m.command === 'ERROR'), 'it stays connected').toEqual([]);
    expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
    await hubStillUp(op, since);
    try { await bouncerDisableHold(c); } catch { /* */ }
  }, 300_000);
});

/** What ended `c` since line `mark`: an ERROR or a KILL line (raw). */
function closedOrKilledRaw(c: RawSocketClient, mark: number): string[] {
  return c.allParsedLines.slice(mark).filter(m => m.command === 'ERROR' || m.command === 'KILL').map(m => m.raw);
}
