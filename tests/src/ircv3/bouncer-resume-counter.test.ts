import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  disconnectAbruptly,
  type BouncerInfo,
} from '../helpers/index.js';
import { HUB, LEAF, acrossLeafSplit, operOn, sleep } from '../helpers/chathistory-bed.js';
import { assertBedLinks, hub2Away, hub2Back } from '../helpers/bed-control.js';

/**
 * Bouncer accounting: connects counter increments on each new attach.
 *
 * BOUNCER INFO's `connects=N` field is the cumulative count of times a
 * connection landed on this session — initial create + each successful
 * revive.  This counter is what the dynamic hold-time policy uses to
 * lengthen the hold for heavily-used sessions (see
 * bouncer-design-intent.md §"Hold expiry").
 *
 * If the counter doesn't tick on revive, the hold-grows-with-use
 * policy is effectively dead.
 *
 * A device counts as a resume does: a login that attaches to the session
 * (on the primary's server or on another one) and a connected client that
 * joins it by turning hold on are connections of the session, so
 * `connects=` goes up by one and `hold_time=` by one connection's worth (a
 * quarter of BOUNCER_SESSION_HOLD), on every connection's BOUNCER INFO.
 *
 * And the count is the session's on every server: a server that was
 * split away while the session was resumed is told the count when it
 * links again, so a device that attaches there adds to the real figure.
 * When each side of a split kept a primary of the session and counted on
 * its own, the sides say their figures to each other at the merge and
 * every server ends on the larger one.
 */

/** The reading of a live session, or a failure that says what came back. */
async function liveInfo(client: RawSocketClient, what: string): Promise<BouncerInfo> {
  const info = await bouncerInfo(client);
  expect(info?.state, `${what}: BOUNCER INFO shows a live session (${info?.raw ?? 'no answer'})`).toBe('active');
  expect(info!.connects, `${what}: connects`).toBeGreaterThanOrEqual(1);
  expect(info!.holdTime, `${what}: hold_time`).toBeGreaterThan(0);
  return info!;
}

/**
 * What one connection adds to the hold shown: the earned hold is
 * base + base/4 per connection (plus an hour per full day attached, none
 * for a session this young), so a quarter of the base is
 * hold_time / (4 + connects).
 */
function oneConnection(info: BouncerInfo): number {
  const q = info.holdTime! / (4 + info.connects!);
  expect(Number.isInteger(q) && q > 0,
    `the reading is base + base/4 per connection (${info.raw})`).toBe(true);
  return q;
}

/** `info` against the reading before one more connection joined. */
function oneMore(info: BouncerInfo, before: BouncerInfo, who: string): void {
  expect(info.sessionId, `${who}: the same session`).toBe(before.sessionId);
  expect(info.connects, `${who}: connects counts the device (${info.raw})`).toBe(before.connects! + 1);
  expect(info.holdTime, `${who}: hold_time grew by one connection's worth (${info.raw})`)
    .toBe(before.holdTime! + oneConnection(before));
}

/** A reading of `client`, polled (<= 5 s) until it shows `connects`. */
async function infoAt(client: RawSocketClient, connects: number, what: string): Promise<BouncerInfo> {
  let info = await liveInfo(client, what);
  for (let i = 0; i < 10 && info.connects !== connects; i++) {
    await sleep(500);
    info = await liveInfo(client, what);
  }
  return info;
}

/** Whether `op`'s server knows a session of `account` (BOUNCER LISTSESSIONS *). */
async function knowsSession(op: RawSocketClient, account: string): Promise<boolean> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const re = new RegExp(` 780 \\S+ ${account} `, 'i');
  return op.allParsedLines.slice(mark).some(m => m.command === '780' && re.test(m.raw));
}
describe('Bouncer connects counter via BOUNCER INFO', () => {
  const clients: RawSocketClient[] = [];
  const opers: RawSocketClient[] = [];
  const poolAccounts: string[] = [];

  afterEach(async () => {
    for (const client of clients) {
      try { await bouncerDisableHold(client); } catch { /* ignore */ }
      try { client.close(); } catch { /* ignore */ }
    }
    clients.length = 0;
    for (const op of opers) {
      try { op.close(); } catch { /* ignore */ }
    }
    opers.length = 0;
    for (const account of poolAccounts) {
      releaseTestAccount(account);
    }
    poolAccounts.length = 0;
  });

  it('connects counter goes up by 1 after abrupt disconnect + revive', async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const nick = uniqueNick('rsm');

    const { client: first } = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(first);
    expect(await bouncerEnableHold(first)).toBe(true);

    // Baseline — connects is at least 1 (this connection).
    const before = await bouncerInfo(first);
    expect(before).not.toBeNull();
    expect(before!.connects).toBeDefined();
    const connectsBefore = before!.connects!;
    expect(connectsBefore).toBeGreaterThanOrEqual(1);

    // Abrupt disconnect → HOLDING.
    disconnectAbruptly(first);
    const idx = clients.indexOf(first);
    if (idx >= 0) clients.splice(idx, 1);
    await new Promise(r => setTimeout(r, 1500));

    // Revive.
    const { client: second } = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(second);

    const after = await bouncerInfo(second);
    expect(after).not.toBeNull();
    expect(after!.connects).toBeDefined();
    // Counter ticks by exactly 1 per revive — independent connect events
    // accumulate against the session's lifetime total.
    expect(after!.connects).toBe(connectsBefore + 1);
  });

  it("a device that attaches on the primary's server counts: connects and hold_time go up on both connections", async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);

    const { client: primary } = await createSaslBouncerClient(
      account.account, account.password, { nick: uniqueNick('hcp') },
    );
    clients.push(primary);
    expect(await bouncerEnableHold(primary), 'the primary turns hold on').toBe(true);
    const before = await liveInfo(primary, 'the primary, alone');

    const { client: device } = await createSaslBouncerClient(
      account.account, account.password, { nick: uniqueNick('hcd') },
    );
    clients.push(device);

    oneMore(await liveInfo(device, 'the device'), before, 'the device');
    oneMore(await liveInfo(primary, 'the primary'), before, 'the primary');
  });

  it('a device that attaches on another server counts: both servers show one more connection and the same hold_time', async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const leafOp = await operOn(LEAF);
    opers.push(leafOp);

    const { client: primary } = await createSaslBouncerClient(
      account.account, account.password, { nick: uniqueNick('hcp') },
    );
    clients.push(primary);
    expect(await bouncerEnableHold(primary), 'the primary turns hold on').toBe(true);
    const before = await liveInfo(primary, 'the primary, alone');

    // The leaf attaches a login to the session it knows of: its copy is
    // waited for (the hub's BS C can sit behind the account's metadata
    // rows on the link), not assumed.
    let known = false;
    for (let i = 0; i < 20 && !known; i++) {
      known = await knowsSession(leafOp, account.account);
      if (!known) await sleep(500);
    }
    expect(known, "setup: the leaf knows the primary's session").toBe(true);

    const { client: device } = await createSaslBouncerClient(
      account.account, account.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('hcd') },
    );
    clients.push(device);

    // The leaf counted its device; the hub hears the figure from it.
    oneMore(await liveInfo(device, 'the device, on the leaf'), before, 'the device, on the leaf');
    oneMore(await infoAt(primary, before.connects! + 1, 'the primary, on the hub'), before, 'the primary, on the hub');
  });

  it('a resume the leaf missed while split away is told at the relink: a device that attaches there adds to the real count', async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);
    const hubOp = await operOn(HUB);
    const leafOp = await operOn(LEAF);
    opers.push(hubOp, leafOp);
    const nick = uniqueNick('hcp');

    const { client: first } = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(first);
    expect(await bouncerEnableHold(first), 'the primary turns hold on').toBe(true);
    const atStart = await liveInfo(first, 'the primary, at the start');

    // While the leaf is away the primary drops and comes back: one more
    // connection, which only the hub counts.
    let resumed: RawSocketClient | null = null;
    try {
      await acrossLeafSplit(hubOp, async () => {
        disconnectAbruptly(first);
        clients.splice(clients.indexOf(first), 1);
        await sleep(1500);
        const r = await createSaslBouncerClient(account.account, account.password, { nick });
        resumed = r.client;
        clients.push(r.client);
      });
    } finally {
      await assertBedLinks();
    }
    expect(resumed, 'setup: the primary resumed during the split').not.toBeNull();
    const before = await liveInfo(resumed!, 'the primary, resumed');
    expect(before.sessionId, 'setup: the same session').toBe(atStart.sessionId);
    expect(before.connects, 'setup: the hub counted the resume').toBe(atStart.connects! + 1);

    let known = false;
    for (let i = 0; i < 40 && !known; i++) {
      known = await knowsSession(leafOp, account.account);
      if (!known) await sleep(500);
    }
    expect(known, "setup: the leaf knows the primary's session again").toBe(true);

    const { client: device } = await createSaslBouncerClient(
      account.account, account.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('hcd') },
    );
    clients.push(device);

    // The leaf's copy carries the hub's count, so its device is one more
    // than the hub had -- on the leaf, and on the hub that hears it.
    oneMore(await liveInfo(device, 'the device, on the leaf'), before, 'the device, on the leaf');
    oneMore(await infoAt(resumed!, before.connects! + 1, 'the primary, on the hub'), before, 'the primary, on the hub');
  }, 240_000);

  it('after a split in which each side kept a primary, every server ends on the larger count', async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);
    // Two fork servers, as the sibling split files have it: with hub2
    // linked, it meets both primaries under one nick at the relink and
    // KILLs them by the classic collision rules, which ends the session
    // before any count is compared (the three-fork audit's 0.1, open).
    // hub2 is away for this case alone and back before the next.
    const hub2Stopped = hub2Away();
    let hub: BouncerInfo;
    let leaf: BouncerInfo;
    try {
    const hubOp = await operOn(HUB);
    opers.push(hubOp);
    const nick = uniqueNick('hcs');

    const { client: primary } = await createSaslBouncerClient(
      account.account, account.password, { nick },
    );
    clients.push(primary);
    expect(await bouncerEnableHold(primary), 'the primary turns hold on').toBe(true);
    const { client: device } = await createSaslBouncerClient(
      account.account, account.password,
      { host: LEAF.host, port: LEAF.port, nick: uniqueNick('hcd') },
    );
    clients.push(device);
    const atStart = await infoAt(primary, 2, 'the primary, with its device on the leaf');
    expect(atStart.connects, 'setup: the primary and its device').toBe(2);

    // The hub keeps the primary; the leaf, which lost it, makes its device
    // the session's primary there.  Each side then counts on its own: two
    // more devices on the hub, one on the leaf.
    try {
      await acrossLeafSplit(hubOp, async () => {
        for (const n of ['hc1', 'hc2']) {
          const { client } = await createSaslBouncerClient(
            account.account, account.password, { nick: uniqueNick(n) },
          );
          clients.push(client);
        }
        const { client } = await createSaslBouncerClient(
          account.account, account.password,
          { host: LEAF.host, port: LEAF.port, nick: uniqueNick('hc3') },
        );
        clients.push(client);
        const hubSide = await infoAt(primary, 4, 'the hub side, during the split');
        expect(hubSide.connects, 'setup: the hub counted its two devices').toBe(4);
        const leafSide = await infoAt(device, 3, 'the leaf side, during the split');
        expect(leafSide.connects, 'setup: the leaf counted its one device').toBe(3);
      });
    } finally {
      await assertBedLinks();
    }

    // One session again: every connection, on either server, reads the
    // larger count and the hold earned from it.
    hub = await infoAt(primary, 4, 'the hub, after the merge');
    leaf = await infoAt(device, 4, 'the leaf, after the merge');
    } finally {
      await hub2Back(hub2Stopped);
    }
    expect(hub.connects, `the hub keeps its count (${hub.raw})`).toBe(4);
    expect(leaf.sessionId, 'the leaf: the same session').toBe(hub.sessionId);
    expect(leaf.connects, `the leaf took the hub's larger count (${leaf.raw})`).toBe(4);
    expect(leaf.holdTime, `the leaf shows the hub's hold (${leaf.raw})`).toBe(hub.holdTime);
  }, 600_000);

  it('a connected client that joins the session by turning hold on counts as a device does', async () => {
    const account = await getTestAccount();
    poolAccounts.push(account.account);

    // J first, in no session: the account's hold preference is off (a
    // session an earlier case left is ended; J carries on outside it).
    const { client: joiner } = await createSaslBouncerClient(
      account.account, account.password, { nick: uniqueNick('hcj') },
    );
    clients.push(joiner);
    if ((await bouncerInfo(joiner))?.state !== 'none') await bouncerDisableHold(joiner);
    expect((await bouncerInfo(joiner))?.state, 'setup: J is in no session').toBe('none');

    const { client: primary } = await createSaslBouncerClient(
      account.account, account.password, { nick: uniqueNick('hcp') },
    );
    clients.push(primary);
    expect((await bouncerInfo(primary))?.state, 'setup: P is in no session yet').toBe('none');
    expect(await bouncerEnableHold(primary), 'P turns hold on').toBe(true);
    const before = await liveInfo(primary, 'the primary, alone');

    expect(await bouncerEnableHold(joiner), 'J turns hold on').toBe(true);

    oneMore(await liveInfo(joiner, 'the joiner'), before, 'the joiner');
    oneMore(await liveInfo(primary, 'the primary'), before, 'the primary');
  });
});
