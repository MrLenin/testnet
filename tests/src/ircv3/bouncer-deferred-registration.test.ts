import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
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
  type Counters,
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
                                    chan: string, text: string, lines = FLOOD_LINES): Promise<void> {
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
    waiter.send(`JOIN ${joinChan}`);
    quitter.send('QUIT :gone while deferred');
    const joinAnswer = await waiter.waitForParsedLine(m => m.command === '451'
      || m.command === '001' || (m.command === 'JOIN'), 60_000).catch(() => null);
    expect(joinAnswer?.command, 'setup: the JOIN reached the hub while the login was deferred (else raise DEFER_LINES)').not.toBe('001');
    expect.soft(joinAnswer?.command, 'the deferred login\'s JOIN is refused as unregistered (451)').toBe('451');
    await quitter.waitForParsedLine(m => m.command === 'ERROR', 30_000).catch(() => null);
    expect(quitter.allParsedLines.filter(m => m.command === '001'), 'setup: the second login quit while deferred').toEqual([]);
    quitter.close();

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

    // Nothing of the quitter went on the wire: no server-sourced Q at the
    // leaf or the slot, no protocol violation reported back to the hub.
    await sleep(1000);
    expect(serverSourcedQuits(parsedServerLines('nefarious2', since)), 'the leaf parsed no server-sourced Q').toEqual([]);
    expect(serverSourcedQuits(parsedServerLines('nefarious-upstream', since)), 'the slot parsed no server-sourced Q').toEqual([]);
    for (const peer of ['nefarious2', 'nefarious-upstream'])
      expect(containerLog(peer, since).filter(l => /Server QUIT, not SQUIT/.test(l)),
        `${peer} reported no server QUIT`).toEqual([]);

    // Counted once: the waiter is a live primary of the hub; nothing else.
    const hubWant = expectedCounters(hubZ0, HUB_NAME, [{ role: 'live', home: HUB_NAME }]);
    expect.soft(await settledCounters(op, hubWant), "the hub's counters").toEqual(hubWant);
    const leafWant = expectedCounters(leafZ0, LEAF_NAME, [{ role: 'live', home: HUB_NAME }]);
    expect.soft(await settledCounters(leafOp, leafWant), "the leaf's counters").toEqual(leafWant);
    expect(await recountDrift(op), "the hub's recount").toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), "the leaf's recount").toEqual(NO_DRIFT);
    await hubStillUp(op, since);
    try { await bouncerDisableHold(waiter); } catch { /* */ }
  }, 360_000);
});
