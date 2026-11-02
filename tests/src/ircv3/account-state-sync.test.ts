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
});
