/**
 * A channel's stored history follows a server MODE that re-dates it (fork
 * ircd, `fix/redate-history-follows`; registration-timestamp design, ircd
 * change 2).
 *
 * Every stored channel row carries the channel's creation timestamp, and a
 * CHATHISTORY query shows only the rows stamped with the channel's current
 * one.  A server MODE carrying an OLDER timestamp re-dates a channel without
 * wiping it (the same channel, an older date) -- services restoring a
 * registration's date do exactly that.  Before the fix everything said under
 * the previous timestamp was then hidden.  Now each fork server that applies
 * the MODE re-stamps the channel's rows of the previous timestamp with the
 * new one, and they stay visible.  A timestamp LOSS (an older BURST, which
 * wipes the channel) still drops the loser's rows: the third case pins it.
 *
 * The server MODE and the BURST come from the fake leaf
 * (`fuzz.fractalrealities.net`, numeric Fz), not from X3.  A is a hub client
 * (the channel's creator), L a client of the leaf.  Each case first proves
 * the line was stored and visible (a control CHATHISTORY that returns it)
 * before the timestamp changes.  No KILL.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient, isSecondaryServerAvailable, uniqueChannel, uniqueId, uniqueNick,
} from '../helpers/index.js';
import { HUB, LEAF, CH_CAPS, plain, say, history, sleep } from '../helpers/chathistory-bed.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { channelTs } from '../helpers/registered-channel.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

/** A plain client on `server` (CH_CAPS), closed by the case's cleanup. */
async function client(server: typeof HUB, prefix: string): Promise<RawSocketClient> {
  const c = await plain(server, prefix, CH_CAPS);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  return c;
}

/** The fake leaf, linked for one case and SQUIT by its cleanup. */
async function fakeLeaf(holdBurst = false): Promise<FakeServer> {
  const f = await linkFakeServer({ holdBurst });
  cleanup.push(() => f.squit());
  return f;
}

async function join(c: RawSocketClient, chan: string): Promise<void> {
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` 366 \\S+ ${chan.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `, 'i'), 10000);
}

/** The texts `CHATHISTORY LATEST <chan> * 50` returns `c`, oldest first. */
async function texts(c: RawSocketClient, chan: string): Promise<string[]> {
  return (await history(c, `LATEST ${chan} * 50`)).rows.map((r) => r.text);
}

/** Wait (<=10 s) until `c`'s server holds `chan` at `ts`. */
async function waitTs(c: RawSocketClient, chan: string, ts: number): Promise<void> {
  const deadline = Date.now() + 10000;
  let seen: number | null = null;
  while (Date.now() < deadline) {
    seen = await channelTs(c, chan);
    if (seen === ts) return;
    await sleep(250);
  }
  throw new Error(`${chan}: timestamp ${seen}, expected ${ts}`);
}

describe('a server MODE that re-dates a channel keeps its history', () => {
  it('lines said in a channel are still returned after a MODE re-dates it', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.log('[skip] the leaf is not reachable; this case checks the leaf too');
      ctx.skip();
      return;
    }
    const chan = uniqueChannel('rhf');
    const line = `interim-${uniqueId()}`;
    const fake = await fakeLeaf();
    const A = await client(HUB, 'rha');
    await join(A, chan);
    const t2 = await channelTs(A, chan);
    expect(t2, `precondition: ${chan} exists (329)`).not.toBeNull();
    const L = await client(LEAF, 'rhl');
    await join(L, chan);
    await sleep(500);
    await say(A, chan, line);
    await sleep(1000);

    // Control: stored and visible on both servers before the re-date.
    expect(await texts(A, chan), 'precondition: the hub returns the line').toContain(line);
    expect(await texts(L, chan), 'precondition: the leaf returns the line').toContain(line);

    fake.send(`${fake.numeric} M ${chan} +m ${t2! - 100}`);
    await fake.roundTrip();
    await waitTs(A, chan, t2! - 100);
    await waitTs(L, chan, t2! - 100);

    const seen = { hub: await texts(A, chan), leaf: await texts(L, chan) };
    expect(seen.hub, `hub: ${JSON.stringify(seen)}`).toContain(line);
    expect(seen.leaf, `leaf: ${JSON.stringify(seen)}`).toContain(line);
    expect(await channelTs(A, chan)).toBe(t2! - 100);
  }, 90_000);

  it('the earlier era and the interim era are both returned', async () => {
    const chan = uniqueChannel('rhf');
    const id = uniqueId();
    const old = `old-${id}`;
    const interim = `interim-${id}`;
    const fake = await fakeLeaf();
    const A = await client(HUB, 'rha');

    // The earlier era: created at T1, a line said, everybody leaves.
    await join(A, chan);
    const t1 = await channelTs(A, chan);
    expect(t1, `precondition: ${chan} exists (329)`).not.toBeNull();
    await say(A, chan, old);
    await sleep(500);
    expect(await texts(A, chan), 'precondition: the earlier era is stored').toContain(old);
    A.send(`PART ${chan}`);
    await sleep(1000);
    expect(await channelTs(A, chan), `precondition: ${chan} is gone (403)`).toBeNull();
    await sleep(2000);

    // Re-created at T2: only the interim era is visible.
    await join(A, chan);
    const t2 = await channelTs(A, chan);
    expect(t2, `precondition: ${chan} re-created later than ${t1}`).toBeGreaterThan(t1!);
    await say(A, chan, interim);
    await sleep(500);
    const before = await texts(A, chan);
    expect(before, 'precondition: the interim era is stored').toContain(interim);
    expect(before, 'precondition: the earlier era is hidden in the re-created channel').not.toContain(old);

    // Re-dated to T1: both eras, in order.
    fake.send(`${fake.numeric} M ${chan} +m ${t1}`);
    await fake.roundTrip();
    await waitTs(A, chan, t1!);
    const after = (await texts(A, chan)).filter((t) => t === old || t === interim);
    expect(after).toEqual([old, interim]);
  }, 90_000);

  it("a timestamp loss still drops the loser's lines", async () => {
    const chan = uniqueChannel('rhf');
    const line = `lost-${uniqueId()}`;
    const A = await client(HUB, 'rha');
    await join(A, chan);
    const t = await channelTs(A, chan);
    expect(t, `precondition: ${chan} exists (329)`).not.toBeNull();
    await say(A, chan, line);
    await sleep(500);
    expect(await texts(A, chan), 'precondition: the line is stored').toContain(line);

    // The fake leaf bursts the channel with an older timestamp: ours loses.
    const fake = await fakeLeaf(true);
    const u = fake.introduceUser(uniqueNick('rhz').slice(0, 15));
    fake.send(`${fake.numeric} B ${chan} ${t! - 100} +tn ${u.numeric}:o`);
    fake.finish();
    await fake.roundTrip();
    await waitTs(A, chan, t! - 100);

    expect(await texts(A, chan)).not.toContain(line);
  }, 90_000);
});
