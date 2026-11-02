/**
 * W4 Task 9: pull on attach; markers ride it; notify only on accept.
 *
 * Push 1 (Tasks 1-7) shipped the receivers (`MD =account`, the `MD ?`
 * pull responder, `MD .`). Push 2 adds the senders: this task wires
 * `mdsync_on_attach` into `metadata_load_account` -- the chokepoint every
 * account-attach path already funnels through -- so attaching an account
 * anywhere (locally or via S2S) pulls that account's rows (and, for a
 * local attach, its read markers) from every other direct fork peer, in
 * case this server missed a write made while split off.
 *
 * `ms_markread` changes alongside it: a pull reply can deliver a marker
 * OLDER than one this server already has (set locally while the sender
 * was split away) -- `metadata_readmarker_set`'s own return already says
 * so (1 = not newer), but the old code ignored it and notified/relayed
 * unconditionally. Now rc==0 notifies+relays, rc==1 does nothing, rc<0
 * relays only (and logs).
 *
 * One scenario exercises both: during a split, the hub (which keeps A's
 * only live connection) sets a NEWER marker for #c than the leaf (which
 * holds A's connection during the split) sets for the SAME channel, plus
 * a marker for #d the hub never touched and a metadata row the hub never
 * saw. After the link returns, a fresh local attach on the hub pulls A's
 * account state from the leaf: the #d marker and the metadata row must
 * arrive, but the leaf's older #c marker must never overwrite -- or even
 * transiently notify -- the hub's newer one.
 *
 * Needs the linked bed (nefarious2); skips when the leaf is unreachable.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import {
  RawSocketClient,
  createClientOnServer,
  createRawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  type IRCMessage,
  type ServerConfig,
} from '../helpers/ircv3-client.js';
import { uniqueNick, uniqueChannel, uniqueId } from '../helpers/cap-bundles.js';
import { getTestAccount, releaseTestAccount, IRC_OPER } from '../helpers/x3-client.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { leafAddress } from '../helpers/webhook-post.js';
import { acrossLeafSplit } from '../helpers/bed-control.js';
import { linkFakeServer } from '../helpers/fake-server.js';
import { SLOT, LEAF_NAME, ensureLinked } from '../helpers/s2s-wire.js';
import { execFileSync } from 'node:child_process';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A SASL-authenticated client with the draft/metadata-2 + read-marker
 * caps this test needs, with the bouncer hold preference turned off
 * (pool accounts must not keep a ghost around for the next checkout). */
async function saslClient(server: ServerConfig, acct: { account: string; password: string },
                          nick: string, ident: string): Promise<Client> {
  const client = await createClientOnServer(server);
  await client.capLs();
  await client.capReq(['sasl', 'draft/metadata-2', 'batch', 'draft/read-marker']);

  const saslResult = await authenticateSaslPlain(client, acct.account, acct.password);
  if (!saslResult.success) {
    client.close();
    throw new Error(`SASL auth failed for ${acct.account}: ${saslResult.error}`);
  }

  client.capEnd();
  client.register(nick, ident);
  await client.waitForNumeric('001', 15000);
  await bouncerDisableHold(client);
  return client;
}

/** An unauthenticated client with draft/metadata-2 (plus batch, matching
 * the sibling metadata-s2s-addressing.test.ts's own mdClient): used as an
 * outside observer of an account's rows without being party to the
 * split/relink sequence itself. */
async function mdClient(server: ServerConfig, opts?: { nick?: string; ident?: string }): Promise<Client> {
  const client = await createClientOnServer(server);
  await client.capLs();
  await client.capReq(['draft/metadata-2', 'batch']);
  client.capEnd();
  client.register(opts?.nick ?? uniqueNick('w4o'), opts?.ident);
  await client.waitForNumeric('001', 15000);
  return client;
}

/** W4 Task 10 Step 1b (hard mode, [[bed-restart-hard-mode]]): gates the
 * simultaneous-restart case, which knocks every other test on the bed
 * offline for the duration of the restart. */
const RUN_RESTART_TESTS = process.env.RUN_RESTART_TESTS === '1';

/** Wait for `container` to report healthy, then confirm its IRC port
 * actually answers CAP LS -- "healthy" alone can precede the listener
 * being ready to accept (mirrors bouncer-channel-restart.test.ts's
 * waitForNefariousReady, generalized to either fork container). */
async function waitForContainerReady(container: string, server: ServerConfig, timeoutMs = 90_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const status = execFileSync(
        'docker', ['inspect', '-f', '{{.State.Health.Status}}', container],
        { encoding: 'utf8' },
      ).trim();
      if (status === 'healthy') {
        let probe: Client | null = null;
        try {
          probe = await createRawSocketClient(server.host, server.port);
          await Promise.race([
            probe.capLs(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('cap ls timeout')), 3000)),
          ]);
          probe.capEnd();
          probe.send('QUIT');
          probe.close();
          return;
        } catch {
          if (probe) probe.close();
        }
      }
    } catch { /* docker inspect failed -- mid-restart */ }
    await sleep(500);
  }
  throw new Error(`${container} did not become ready within ${timeoutMs}ms`);
}

/** METADATA <target> GET <key>: the 761 value, or null on 766/FAIL. */
async function mdGet(c: Client, target: string, key: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${target} GET ${key}`);
  const msg: IRCMessage = await c.waitForParsedLine(
    (m) => m.command === '761' || m.command === '766' || m.command === 'FAIL',
    5000,
  );
  if (msg.command !== '761') return null;
  return msg.trailing ?? '';
}

/** MARKREAD <target> (no timestamp = query): the ISO 8601 timestamp, or
 * null for "*" (unknown). */
async function markread(c: Client, target: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`MARKREAD ${target}`);
  const line = await c.waitForLine(/MARKREAD \S+ timestamp=(\S+)/, 5000);
  const m = line.match(/timestamp=(\S+)/);
  const ts = m?.[1] ?? null;
  return !ts || ts === '*' ? null : ts;
}

/** Re-check `fn` every 500ms until `ok` holds, or `ms` runs out. */
async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (ok(await fn())) return true;
    } catch { /* not yet -- keep polling */ }
    await sleep(500);
  }
  return false;
}

/** The hub's chathistory purge stalls the main loop for 17-21s once per
 * 300s tick (test-writing SKILL.md's "bed restart" trap) -- re-derived
 * from the hub's OWN container log every time this runs, not a hardcoded
 * constant: the schedule's wall-clock phase resets on every hub restart
 * (any BD rebuild), and a stale hardcoded tick caused several spurious
 * "the leaf split away: expected false to be true" / CAP LS timeout
 * failures while verifying this very test on 2026-11-02 -- the
 * SQUIT/LINKS exchange and fresh connections inside the split window got
 * no reply in time because the "safe" window was actually inside the
 * (now-shifted) stall. */
function currentPurgeTick(): number {
  // nefarious's DEBUG log lines go to the container's stderr -- bed-control's
  // own run() helper (execFileSync, stdout only) misses them entirely, so
  // this merges both streams itself via a shell (found 2026-11-02: the
  // first dynamic-tick attempt threw "no recent purging line" even though
  // one was there, just on the stream this helper wasn't reading). grep
  // INSIDE the shell command, not after: at DEBUG level 6 minutes of raw
  // log is several MB, well past execFileSync's default maxBuffer
  // (ENOBUFS, the second attempt's failure) -- only the matching lines
  // need to cross back into this process.
  const log = execFileSync(
    'sh', ['-c', 'docker logs --since 6m nefarious 2>&1 | grep -i "history: purging" | tail -5'],
    { encoding: 'utf8' },
  );
  const lines = log.split('\n').filter((l) => l.includes('history: purging'));
  const last = lines[lines.length - 1];
  if (!last) throw new Error('no recent "history: purging" line in the hub log to derive the tick from');
  const m = last.match(/^\[(\d+)-(\d+)-(\d+) (\d+):(\d+):(\d+)\]/);
  if (!m) throw new Error(`could not parse a timestamp from: ${last}`);
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const epoch = Math.floor(Date.UTC(y, mo - 1, d, h, mi, s) / 1000);
  return epoch % 300;
}

async function waitForPurgeWindow(): Promise<void> {
  const tick = currentPurgeTick();
  for (;;) {
    const s = Math.floor(Date.now() / 1000) % 300;
    if (s >= tick + 4 && s <= tick + 15) return;
    await sleep(3000);
  }
}

/** The hub's STORED value of `account`'s `key`, read whole over S2S by a
 * fake P10 leaf's pull (`MD ? <seq> R`, pieces reassembled); null when no
 * live row. */
async function hubStoredValue(account: string, key: string): Promise<string | null> {
  const fake = await linkFakeServer({ flags: 'v' });
  try {
    const seq = Math.floor(Math.random() * 1e6);
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? ${seq} R ${account}`);
    await fake.waitFor((l) => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), 10000, from);
    const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const row = new RegExp(`MD =${esc(account)} \\S+ ${esc(key)} (\\S+)(?: :(.*))?$`, 'i');
    let acc = '';
    let value: string | null = null;
    for (const line of fake.lines.slice(from)) {
      const m = line.match(row);
      if (!m) continue;
      if (m[1] === 'D') { acc = ''; value = null; continue; }
      acc += m[2] ?? '';
      if (!m[1].endsWith('+')) { value = acc; acc = ''; }
    }
    return value;
  } finally {
    await fake.squit();
  }
}

/** `c`'s own user modes (221 RPL_UMODEIS for MODE <nick>). */
async function ownModes(c: Client, nick: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`MODE ${nick}`);
  const line = await c.waitForLine(/ 221 /, 5000);
  return line.split(' ').slice(3).join(' ').replace(/^:/, '');
}

/** An oper on `host`:`port` -- needed by acrossLeafSplit (SQUIT/CONNECT). */
async function operClient(host: string, port: number): Promise<Client> {
  const client = await createRawSocketClient(host, port);
  await client.capLs();
  client.capEnd();
  client.register(uniqueNick('w4as'));
  await client.waitForNumeric('001', 15000);
  await sleep(1000); // let the post-001 welcome burst settle before OPER
  client.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await client.waitForLine(/ 381 /, 5000);
  return client;
}

describe('Account store across a split (W4)', () => {
  let hubOper!: Client;
  let secondaryAvailable = false;
  const clients: Client[] = [];
  const poolAccounts: string[] = [];

  function track<T extends Client>(c: T): T {
    clients.push(c);
    return c;
  }

  beforeAll(async () => {
    secondaryAvailable = await isSecondaryServerAvailable();
    if (!secondaryAvailable) return;
    hubOper = await operClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  }, 30_000);

  afterEach(async () => {
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* already gone */ }
      try { c.close(); } catch { /* already closed */ }
    }
    clients.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  it('what the leaf learned during a split reaches the hub at attach, and older markers stay silent',
    async (ctx) => {
      if (!secondaryAvailable) { ctx.skip(); return; }

      const T1 = '2026-01-01T00:00:01.000Z';
      const T2 = '2026-01-01T00:00:02.000Z';
      const T = '2026-01-01T00:00:03.000Z';
      const c = uniqueChannel('w4c9c');
      const d = uniqueChannel('w4c9d');
      // Unique per run (not the literal "w4.split" the brief's test names):
      // an earlier aborted run's row (any `expect` above throwing skips the
      // cleanup send below) must never be mistaken for THIS run's pull
      // actually having fetched it -- a fixed key name across runs on the
      // same pool account caused exactly that false pass while debugging
      // this test (2026-11-02).
      const splitKey = `w4.split.${uniqueId()}`;

      const A = await getTestAccount();
      if (A.fromPool) poolAccounts.push(A.account);

      // The global AccountPool setup (test-setup.ts, once per vitest
      // process, before any test runs) verifies every pool account with a
      // real IRC-level AUTH -- which attaches the account and so already
      // consumed mdsync_on_attach's 60s dedup window (MDSYNC_PULL_INTERVAL)
      // for A, while the leaf was still linked. Outlast that window before
      // relying on OUR attach to trigger a fresh pull, or the health
      // check's earlier (pre-split, so stale) pull silently satisfies the
      // dedup table and the pull this test needs never fires.
      await sleep(61_000);

      await waitForPurgeWindow();
      let x: Client | undefined;
      try {
        await acrossLeafSplit(hubOper, async () => {
          // The hub's view of #c: newer than what the leaf will set below.
          const h = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4h'), 'w4h');
          h.send(`MARKREAD ${c} timestamp=${T2}`);
          await sleep(300);
          h.send('QUIT');

          // Meanwhile, split off from the hub, the leaf sets an OLDER
          // marker for #c (must never win), a marker for #d the hub never
          // touched, and a metadata row the hub never saw.
          const l = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4l'), 'w4l');
          l.send(`MARKREAD ${c} timestamp=${T1}`);
          l.send(`MARKREAD ${d} timestamp=${T}`);
          l.send(`METADATA * SET ${splitKey} :from-leaf`);
          await l.waitForLine(new RegExp(` 761 .*${splitKey.replace(/\./g, '\\.')}`), 5000);
          l.send('QUIT');
        });

        // A fresh local attach on the hub: metadata_load_account's hook
        // (mdsync_on_attach) fires and pulls A's rows + markers from the
        // leaf.
        x = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4x'), 'w4x'));
        const xc: Client = x;
        await sleep(5000);

        expect(xc.allLines.some((r) => r.includes(`MARKREAD ${c} timestamp=${T1}`)),
          'never an older marker').toBe(false);
        expect(await markread(xc, c)).toBe(T2);
        expect(await poll(() => markread(xc, d), (v) => v === T, 5000)).toBe(true);
        expect(await poll(() => mdGet(xc, '*', splitKey), (v) => v === 'from-leaf', 5000)).toBe(true);
      } finally {
        // Cleanup must run even when an assertion above throws, or this
        // pool account's next checkout starts with w4.split.* rows that
        // could mask a FUTURE run's own pull failing (observed 2026-11-02:
        // a fixed, non-unique key name let exactly this happen once before
        // this was made per-run-unique and moved into a finally).
        if (x) x.send(`METADATA * SET ${splitKey}`);
      }
    // 61s dedup-window wait + up to ~296s purge-tick alignment wait (worst
    // case, see waitForPurgeWindow) + the split sequence + assertions.
    }, 540_000);

  /**
   * W4 Task 10: the EOB (end-of-burst) re-pull.  mdsync_on_attach's pull
   * is self-gated off while the introducing link is still mid-burst
   * (metadata_sync.c's own comment: "a pull now would race the burst
   * rather than fill a real gap"), and a burst itself carries no
   * tombstones -- so a write made and then immediately undone (a DELETE,
   * or a CLEAR) during a split, on the side that's cut off, would
   * otherwise leave the OTHER side holding the stale live value forever
   * once the link heals: the reintroducing burst re-attaches the account
   * from local store (stale), and the one pull that would have asked a
   * question is the one this task adds -- ms_end_of_burst's
   * mdsync_link_eob(), which asks the just-relinked peer about every
   * attached account once burst (not just attach) completes.
   *
   * Both cases write on the LEAF (cut off from the hub by the split) and
   * observe from the HUB by nick -- the nick is gone from the hub's
   * table for the duration of the split (SQUIT kills every client
   * behind the squit link) and comes back only once `acrossLeafSplit`'s
   * relink + burst finishes, so the post-split GET is necessarily
   * reading the freshly re-attached (burst) + re-pulled (EOB) state, not
   * some stale cached client object.
   */
  it('a delete made during a split survives the relink', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const X = uniqueNick('w4d');
    const key = `w4.del.${uniqueId()}`;

    const l = track(await saslClient(SECONDARY_SERVER, A, X, 'w4d'));
    l.send(`METADATA * SET ${key} :old`);
    await l.waitForLine(new RegExp(` 761 .*${key.replace(/\./g, '\\.')}`), 5000);

    const obs = track(await mdClient(PRIMARY_SERVER));
    expect(await poll(() => mdGet(obs, X, key), (v) => v === 'old', 5000)).toBe(true);

    await acrossLeafSplit(hubOper, async () => {
      l.send(`METADATA * SET ${key}`); // delete, still cut off from the hub
      await sleep(500);
    });

    expect(await poll(() => mdGet(obs, X, key), (v) => v === null, 10000)).toBe(true);
  }, 180_000);

  it('a METADATA CLEAR during a split stays cleared after the relink', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const X = uniqueNick('w4c');
    const id = uniqueId();
    const keys = [`w4.c1.${id}`, `w4.c2.${id}`];

    const l = track(await saslClient(SECONDARY_SERVER, A, X, 'w4c'));
    for (const k of keys) {
      l.send(`METADATA * SET ${k} :old`);
      await l.waitForLine(new RegExp(` 761 .*${k.replace(/\./g, '\\.')}`), 5000);
    }

    const obs = track(await mdClient(PRIMARY_SERVER));
    expect(await poll(() => mdGet(obs, X, keys[1]), (v) => v === 'old', 5000)).toBe(true);

    await acrossLeafSplit(hubOper, async () => {
      l.send('METADATA * CLEAR'); // still cut off from the hub
      await sleep(500);
    });

    for (const k of keys) {
      expect(await poll(() => mdGet(obs, X, k), (v) => v === null, 10000), k).toBe(true);
    }
  }, 180_000);

  /**
   * Push-2 final review M-9: a mode-synced key changed during a split
   * reaches the other side by the relink's burst/pull, and is applied
   * there the account-wide way -- the hub's own connection of the
   * account is told (MODE +i) and the hub's row matches.
   */
  it('a mode-synced key changed on the leaf during a split reaches the hub connection with its echo', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const hn = uniqueNick('w4mh');
    const ln = uniqueNick('w4ml');
    const h = track(await saslClient(PRIMARY_SERVER, A, hn, 'w4mh'));
    const l = track(await saslClient(SECONDARY_SERVER, A, ln, 'w4ml'));
    try {
      h.send(`MODE ${hn} -i`);
      l.send(`MODE ${ln} -i`);
      await sleep(2000);
      expect(await ownModes(h, hn), 'the hub connection starts -i').not.toMatch(/i/);

      await waitForPurgeWindow();
      const fromH = h.allLines.length;
      await acrossLeafSplit(hubOper, async () => {
        l.send(`MODE ${ln} +i`);   // the hub cannot hear this
        await l.waitForLine(new RegExp(` MODE ${ln} :?\\+i`), 5000);
      });

      const told = (): number => h.allLines.slice(fromH)
        .filter((r) => new RegExp(` MODE ${hn} :?\\+i(\\s|$)`).test(r)).length;
      expect(await poll(async () => told(), (n) => n >= 1, 15000), 'the hub connection is told MODE +i').toBe(true);
      expect(await ownModes(h, hn), 'the hub connection is +i').toMatch(/i/);
      expect(await poll(() => hubStoredValue(A.account, 'umode.invisible'), (v) => v === '1', 10000),
        "the hub's row is umode.invisible=1").toBe(true);
      expect(told(), 'told once').toBe(1);
    } finally {
      h.send(`MODE ${hn} -i`);
      await sleep(1000);
    }
  }, 540_000);

  /**
   * W4 Task 10 Step 1b (hard mode, coordinator review 2026-10-24,
   * [[bed-restart-hard-mode]]): the EOB re-pull must also resolve a
   * genuine two-sided conflict -- both servers wrote the SAME key for
   * the SAME account while split, each only knowing its own write --
   * once a simultaneous restart of BOTH fork containers forces a clean
   * relink (no graceful SQUIT/CONNECT, no surviving in-memory state).
   * LWW must pick the leaf's value (written second, so strictly newer)
   * on both sides once their EOB queues exchange "=account" rows.
   *
   * Gated behind RUN_RESTART_TESTS=1: `docker restart nefarious
   * nefarious2` knocks every other test on the bed offline for the
   * duration. Never `down`, never `-v` (feedback_never_down_v).  Ranks
   * below the two prod-shape cases above per the coordinator review: a
   * failure only here does not block the task.
   */
  it('w4.hm set differently on hub and leaf during a split survives a simultaneous restart of both fork servers (hard mode)',
    async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }
    if (!RUN_RESTART_TESTS) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const key = `w4.hm.${uniqueId()}`;

    // Split the leaf off, then write on each side while it's cut off --
    // the leaf's write (second) must end up strictly newer.
    hubOper.send(`SQUIT ${LEAF_NAME} :W4 Task 10 hard mode`);
    await sleep(3000); // the leaf's dead-link detection lags the hub's SQUIT

    const h = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4ha'), 'w4ha'));
    h.send(`METADATA * SET ${key} :a`);
    await h.waitForLine(new RegExp(` 761 .*${key.replace(/\./g, '\\.')}`), 5000);
    h.send('QUIT');

    await sleep(1100); // the leaf's write strictly newer (HLC ms resolution)

    const l = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4hb'), 'w4hb'));
    l.send(`METADATA * SET ${key} :b`);
    await l.waitForLine(new RegExp(` 761 .*${key.replace(/\./g, '\\.')}`), 5000);
    l.send('QUIT');

    // Both fork servers down together -- neither side's in-memory state,
    // nor the dead hubOper socket, survives this.
    execFileSync('docker', ['restart', 'nefarious', 'nefarious2'], { encoding: 'utf8' });

    await waitForContainerReady('nefarious', PRIMARY_SERVER, 120_000);
    await waitForContainerReady('nefarious2', SECONDARY_SERVER, 120_000);

    // The EOB re-pull walks GlobalClientList for ATTACHED accounts
    // (mdsync_link_eob's own contract) -- both test clients above
    // already QUIT before the restart, and the restart itself drops
    // every other connection regardless, so without this nobody is
    // attached to A anywhere once the servers come back and nothing
    // would ever ask either side about it. Re-attach it on the hub
    // BEFORE relinking: once the leaf's burst to the hub ends, the
    // hub's mdsync_link_eob sees A attached (this client) and queues
    // it, pulling the leaf's (newer, stored-only) value.
    hubOper = await operClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    const h2 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4hc'), 'w4hc'));

    await ensureLinked(hubOper, SLOT.name);
    await ensureLinked(hubOper, LEAF_NAME);

    // Burst convergence + X3 reconnect pad (same 35s as
    // bouncer-oper-restart.test.ts/bouncer-channel-restart.test.ts), plus
    // whatever's left of the EOB re-pull itself.
    await sleep(35_000);
    void h2;

    const obsHub = track(await mdClient(PRIMARY_SERVER));
    const obsLeaf = track(await mdClient(SECONDARY_SERVER));
    expect(await poll(() => mdGet(obsHub, A.account, key), (v) => v === 'b', 20_000),
      'the hub answers b').toBe(true);
    expect(await poll(() => mdGet(obsLeaf, A.account, key), (v) => v === 'b', 20_000),
      'the leaf answers b').toBe(true);
  }, 300_000);
});
