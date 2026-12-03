/**
 * A channel registration saves the channel's timestamp (X3 `channel_ts`).
 *
 * X3 keeps, in the registration's own database record, the timestamp the
 * network held for the channel when the registration started on it: at
 * REGISTER, at MOVE (the target channel's timestamp), and -- for a
 * registration that has none, made by an older X3 or whose key a crash
 * lost -- once X3's first link has settled (the uplink's end of burst).
 * The key goes out with X3's ordinary database writes only; the helpers
 * here make X3 write its databases (its own signal) before reading the one
 * key from a copy that is deleted at once.  Nothing is re-dated yet.
 *
 * Bed: X3 (bot nick X3) links to the stock server, which links to the hub.
 * The registrant is the services admin (an IRC oper with security override,
 * GOD ON).  Every channel registered here is unregistered again; GOD is
 * turned off again; no KILL.
 *
 * Gates:
 * - RUN_RESTART_TESTS=1 adds the case that stops and starts X3 (alone,
 *   under the bed lock).
 * - RT_PHASE=before / RT_PHASE=after select ONLY the two-phase case (an
 *   upgrade of X3): `before` runs on an X3 without the key and leaves
 *   #rt-preupgrade registered; `after` runs once after the new X3's first
 *   start, checks the capture at the first link and unregisters it.
 */
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { uniqueId, type RawSocketClient } from '../helpers/index.js';
import {
  assertBedLinks, withX3Down, x3SavedChannel, flushX3Saxdb,
} from '../helpers/bed-control.js';
import {
  adminClient, registerChannel, unregisterChannel, channelTs, x3Cmd,
} from '../helpers/registered-channel.js';

const RESTART = process.env.RUN_RESTART_TESTS === '1';
const PHASE = process.env.RT_PHASE;
const NORMAL = !PHASE;
const CAPS = ['batch'];
const PRE_UPGRADE = '#rt-preupgrade';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});
afterAll(async () => { await assertBedLinks(); }, 150_000);

/** Join `chan` (creating it: the joiner is its chanop). */
async function joinChannel(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
}

/** The saved record of `chan` holds a NUMBER equal to `want` (the record
 * must be found, so a null is never read as "not captured"). */
async function expectSaved(chan: string, want: number | null, what: string): Promise<number | null> {
  const saved = await x3SavedChannel(chan);
  expect(saved.recordFound, `${what}: the registration of ${chan} is in the saved database`).toBe(true);
  expect(want, `${what}: the hub knows ${chan}`).not.toBeNull();
  expect(saved.ts, `${what}: channel_ts of ${chan}`).toBe(want);
  return saved.ts;
}

describe('the saved timestamp of a registration (channel_ts)', () => {
  it.runIf(NORMAL)("REGISTER captures the channel timestamp, and X3's next database write holds it", async () => {
    const chan = `#rt-${uniqueId()}`;
    const w = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(w.c, chan));   // tolerates "not registered"
    await joinChannel(w, chan);
    await registerChannel(w, chan);
    const ts = await channelTs(w.c, chan);
    await expectSaved(chan, ts, 'after REGISTER');
    await unregisterChannel(w.c, chan);
  }, 300_000);

  it.runIf(NORMAL)("a registration moved onto a channel takes that channel's timestamp", async () => {
    const a = `#rt-${uniqueId()}`;
    const b = `#rt-${uniqueId()}`;
    const w = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(w.c, a));
    cleanup.push(() => unregisterChannel(w.c, b));
    await joinChannel(w, a);
    await registerChannel(w, a);
    await sleep(2000);
    await joinChannel(w, b);   // #b is created 2 s after #a, by the same user
    const tsA = await channelTs(w.c, a);
    const tsB = await channelTs(w.c, b);
    expect(tsA, `the hub knows ${a}`).not.toBeNull();
    expect(tsB, `the hub knows ${b}`).not.toBeNull();
    expect(tsB!, `${b} is younger than ${a}`).toBeGreaterThan(tsA!);
    const ans = (await x3Cmd(w.c, `MOVE ${a} ${b}`)).join('\n');
    expect(ans, 'MOVE').toMatch(/registration has been moved to/i);
    await expectSaved(b, tsB, 'after MOVE');
    expect((await x3SavedChannel(a)).recordFound, `${a} has no record after the MOVE`).toBe(false);
    await unregisterChannel(w.c, b);
  }, 300_000);

  // A stays in the channel, so the network keeps it at S across the restart
  // and the capture at X3's next link would save the same number even if
  // the key were never read back: this case shows the key is kept, not that
  // it is read.  registration-timestamp-link case 1 (the channel absent at
  // X3's link, burst by X3 with the saved timestamp) is what proves the read.
  it.runIf(NORMAL && RESTART)('the saved timestamp survives an orderly X3 restart', async () => {
    const chan = `#rt-${uniqueId()}`;
    const w = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(w.c, chan));
    await joinChannel(w, chan);   // A stays in it across the restart
    await registerChannel(w, chan);
    const before = await expectSaved(chan, await channelTs(w.c, chan), 'before the restart');
    await withX3Down(chan, async () => { /* nothing while down */ });
    await expectSaved(chan, before, 'after the restart');
    expect(await channelTs(w.c, chan), 'the network still holds the saved timestamp').toBe(before);
    await unregisterChannel(w.c, chan);
  }, 600_000);

  it.runIf(PHASE === 'before')(`two-phase, before: ${PRE_UPGRADE} is registered by an X3 that saves no channel_ts`, async () => {
    const w = await adminClient(cleanup, CAPS);
    let staged = false;
    cleanup.push(() => (staged ? undefined : unregisterChannel(w.c, PRE_UPGRADE)));
    await unregisterChannel(w.c, PRE_UPGRADE);   // a leftover of an earlier run; tolerates "not registered"
    await joinChannel(w, PRE_UPGRADE);
    await registerChannel(w, PRE_UPGRADE);
    const saved = await x3SavedChannel(PRE_UPGRADE);
    expect(saved.recordFound, `the registration of ${PRE_UPGRADE} is in the saved database`).toBe(true);
    expect(saved.ts, 'this X3 saves no channel_ts').toBeNull();
    await flushX3Saxdb(PRE_UPGRADE);
    staged = true;
  }, 300_000);

  it.runIf(PHASE === 'after')(`two-phase, after: the first link captures the timestamp of ${PRE_UPGRADE}, which had none`, async () => {
    const w = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(w.c, PRE_UPGRADE));   // in every outcome
    const ts = await channelTs(w.c, PRE_UPGRADE);
    const saved = await expectSaved(PRE_UPGRADE, ts, 'after the upgrade');
    expect(saved, `channel_ts of ${PRE_UPGRADE} after the first link`).not.toBeNull();
    await unregisterChannel(w.c, PRE_UPGRADE);
  }, 300_000);
});
