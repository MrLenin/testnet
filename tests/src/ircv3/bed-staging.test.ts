/**
 * The staging helpers of helpers/bed-control.ts (an X3 restart, a leaf split,
 * a read of X3's saved database) and helpers/registered-channel.ts.
 *
 * The first case only reads (LINKS, a message to ChanServ).  The others stop
 * X3 or split the leaf, which disturbs a shared bed: they run only with
 * RUN_RESTART_TESTS=1, alone, under the bed lock.  Every channel registered
 * here is unregistered again; GOD is turned off again; no KILL.
 */
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { PRIMARY_SERVER, uniqueId, type RawSocketClient } from '../helpers/index.js';
import { createIrcOper, linkedServers, LEAF_NAME } from '../helpers/s2s-wire.js';
import {
  BED_LINKS, assertBedLinks, withX3Down, withLeafSplit, x3SavedChannel,
} from '../helpers/bed-control.js';
import {
  adminClient, registerChannel, unregisterChannel, x3Cmd, channelTs,
} from '../helpers/registered-channel.js';

const RESTART = process.env.RUN_RESTART_TESTS === '1';
const CAPS = ['batch'];

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});
afterAll(async () => { await assertBedLinks(); }, 150_000);

/** Join `chan` (creating it: the admin is its chanop) before REGISTER. */
async function joinChannel(w: { c: RawSocketClient; nick: string }, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
}

/** Whether the hub's LINKS lists x3.services right now. */
async function x3Listed(): Promise<boolean> {
  const oper = await createIrcOper(PRIMARY_SERVER);
  try {
    return (await linkedServers(oper)).has('x3.services');
  } finally {
    try { oper.send('QUIT'); } catch { /* */ }
    oper.close();
  }
}

describe('the bed staging helpers', () => {
  it("the bed's links are up and ChanServ answers", async () => {
    expect([...BED_LINKS]).toEqual(['leaf.fractalrealities.net', 'upstream.fractalrealities.net', 'x3.services']);
    expect(LEAF_NAME).toBe(BED_LINKS[0]);
    await assertBedLinks();
  }, 150_000);

  it.runIf(RESTART)('withX3Down brings X3 back', async () => {
    const chan = `#bst-${uniqueId()}`;
    const w = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(w.c, chan));   // tolerates "not registered"
    await joinChannel(w, chan);
    await registerChannel(w, chan);
    let listedInside = true;
    await withX3Down(chan, async () => { listedInside = await x3Listed(); });
    expect(listedInside, 'x3.services in LINKS while X3 was down').toBe(false);
    const info = (await x3Cmd(w.c, `INFO ${chan}`)).join('\n');
    expect(info, 'ChanServ answers INFO').toContain(chan);
    await unregisterChannel(w.c, chan);
    w.c.send(`PART ${chan}`);
    let ts: number | null = 0;
    for (let i = 0; i < 20 && ts !== null; i++) {
      ts = await channelTs(w.c, chan);
      if (ts !== null) await new Promise((r) => setTimeout(r, 500));
    }
    expect(ts, 'the channel is gone from the hub').toBeNull();
  }, 600_000);

  it.runIf(RESTART)('withLeafSplit brings the leaf back', async () => {
    let listedInside = true;
    await withLeafSplit(async () => {
      const oper = await createIrcOper(PRIMARY_SERVER);
      try {
        listedInside = (await linkedServers(oper)).has(LEAF_NAME);
      } finally {
        try { oper.send('QUIT'); } catch { /* */ }
        oper.close();
      }
    });
    expect(listedInside, 'the leaf in LINKS while split').toBe(false);
    expect((await (async () => {
      const oper = await createIrcOper(PRIMARY_SERVER);
      try { return await linkedServers(oper); } finally { try { oper.send('QUIT'); } catch { /* */ } oper.close(); }
    })()).has(LEAF_NAME)).toBe(true);
  }, 300_000);

  it.runIf(RESTART)("x3SavedChannel finds a fresh registration's record and reads its channel_ts: null without the key, the channel's timestamp with it", async () => {
    const chan = `#bst-${uniqueId()}`;
    const w = await adminClient(cleanup, CAPS);
    cleanup.push(() => unregisterChannel(w.c, chan));   // tolerates "not registered"
    await joinChannel(w, chan);
    await registerChannel(w, chan);
    const hubTs = await channelTs(w.c, chan);
    expect(hubTs, `the hub knows ${chan}`).not.toBeNull();
    // The record is there either way.  An X3 without the saved-timestamp work
    // (the bed's) writes no channel_ts: null.  An X3 with it captures the
    // channel's timestamp at REGISTER: that number.
    const saved = await x3SavedChannel(chan.toUpperCase());
    expect(saved.recordFound, 'the registration is in the saved database').toBe(true);
    console.log(`[bed-staging] channel_ts of a fresh registration: ${saved.ts === null ? 'no key (null path)' : `${saved.ts} (number path)`}; hub ${hubTs}`);
    if (saved.ts !== null) expect(saved.ts, "channel_ts is the channel's timestamp on the hub").toBe(hubTs);
    expect((await x3SavedChannel(`#nobody-${uniqueId()}`)).recordFound, 'a never-registered name').toBe(false);
    await unregisterChannel(w.c, chan);
  }, 300_000);
});
