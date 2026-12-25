/**
 * W4 push 1, final review I1: a write from a bouncer device whose primary
 * is on the other server reaches the primary's server.
 *
 * An alias takes its primary's nick, and another server's alias is not in
 * the nick hash, so a nick-addressed MD for a device resolves to its
 * primary on every receiver. The nick-target origin guard (ms_metadata,
 * md_sender_owns_client) applies such a line only when it comes from that
 * nick's own server, the nick itself or an oper; two kinds of legitimate
 * write fail that test when the device and its primary are on different
 * servers:
 *
 *  1. A client METADATA SET from the device: toward the primary's server
 *     the line keeps the device's own numeric (send.c's alias rewrite
 *     skips the primary's direction), so the sender is the device, not
 *     the primary and not the primary's server. The guard now also takes
 *     a device whose primary is the target (the alias pointer comes from
 *     BX C, never from the nick).
 *  2. The account-level settings the PERSISTENCE / BOUNCER commands write
 *     (draft/persistence/hold, draft/persistence/auto-replay): their
 *     server sends them under its own name. They now go in the account
 *     form ("MD *<account> ..."), which every fork receiver applies to the
 *     account's clients and store.
 *
 * Shape: P (the primary, hold on) on the hub, A (its device) on the leaf;
 * every write is made from A and read on the hub.
 *
 * Needs the linked bed (nefarious2); skips when the leaf is unreachable.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
} from '../helpers/index.js';
import { uniqueId } from '../helpers/cap-bundles.js';
import { leafAddress } from '../helpers/webhook-post.js';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const CAPS = ['draft/metadata-2', 'batch', 'draft/persistence'];

/** METADATA <target> GET <key>: the 761 value, or null on 766/FAIL. */
async function mdGet(c: Client, target: string, key: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${target} GET ${key}`);
  const msg = await c.waitForParsedLine(
    (m) => m.command === '761' || m.command === '766' || m.command === 'FAIL',
    5000,
  );
  if (msg.command !== '761') return null;
  return msg.trailing ?? '';
}

/** PERSISTENCE REPLAY GET: the <CLIENT> setting (ON / OFF / DEFAULT). */
async function replaySetting(c: Client): Promise<string> {
  c.clearRawBuffer();
  c.send('PERSISTENCE REPLAY GET');
  const msg = await c.waitForParsedLine(
    (m) => m.command === 'PERSISTENCE' && m.params[0] === 'REPLAY' && m.params[1] === 'STATUS',
    5000,
  );
  return msg.params[2] ?? '';
}

/** BOUNCER INFO's hold field as "<on|off>(<source>)". */
async function holdField(c: Client): Promise<string> {
  const info = await bouncerInfo(c);
  return info ? `${info.hold}(${info.holdSource})` : 'none';
}

/** Re-check `fn` every 500ms until `ok` holds, or `ms` runs out (a
 * rejection counts as "not yet"). The last value read, or undefined. */
async function pollValue<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  let last: T | undefined;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (ok(last)) return last;
    } catch { /* not yet */ }
    await sleep(500);
  }
  return last;
}

/** Send a command from `c` and wait for its own reply line. */
async function cmd(c: Client, line: string, reply: RegExp): Promise<string> {
  c.clearRawBuffer();
  c.send(line);
  return c.waitForLine(reply, 8000);
}

describe("a device's writes reach its primary's server (W4 I1)", () => {
  const bouncers: Client[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    await sleep(1000);
    // Leave no session and no setting behind for the pool account's next user.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('w4ac'), extraCaps: CAPS });
          await bouncerDisableHold(r.client);
          r.client.send('PERSISTENCE REPLAY SET DEFAULT');
          r.client.send('METADATA * SET w4.alias');
          await sleep(300);
          const left = (await bouncerInfo(r.client))?.sessionId;
          if (left) {
            r.client.send(`BOUNCER RESET ${left}`);
            await sleep(1000);
          }
          try { r.client.send('QUIT'); } catch { /* reset closed it */ }
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 120_000);

  it('METADATA SET, PERSISTENCE and BOUNCER SET HOLD from a leaf device reach its hub primary', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) { ctx.skip(); return; }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    const { host: leafHost, port: leafPort } = leafAddress();

    // P on the hub, hold on; A attaches on the leaf as its device.
    const rp = await createSaslBouncerClient(acc.account, acc.password,
      { nick: uniqueNick('w4ap'), extraCaps: CAPS });
    const p = rp.client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on for P').toBe(true);
    // A known starting point for the auto-replay setting, written on the
    // hub (P is the hub's own user, so its nick-form line is accepted).
    await cmd(p, 'PERSISTENCE REPLAY SET ON', /PERSISTENCE REPLAY STATUS/);

    const ra = await createSaslBouncerClient(acc.account, acc.password,
      { host: leafHost, port: leafPort, nick: uniqueNick('w4aa'), extraCaps: CAPS });
    const a = ra.client;
    bouncers.push(a);
    const live = await pollValue(async () => (await bouncerInfo(p))?.live ?? 0, (n) => n >= 2, 8000);
    expect(live, 'A attached to P\'s session on the leaf (live=2)').toBe(2);
    expect(ra.nick, "A has its primary's nick").toBe(rp.nick);
    expect(await replaySetting(a), "the leaf already has P's auto-replay ON").toBe('ON');
    expect(await holdField(p), "the hub's starting hold preference").toMatch(/^on\((mode|account)\)$/);

    // 1. A client METADATA SET from the device.
    const v = `v-${uniqueId()}`;
    await cmd(a, `METADATA * SET w4.alias :${v}`, / 761 .*w4\.alias/);
    expect.soft(await pollValue(() => mdGet(p, '*', 'w4.alias'), (x) => x === v, 6000),
      "the hub's P has the key A set").toBe(v);

    // 2. PERSISTENCE REPLAY SET OFF from the device.
    await cmd(a, 'PERSISTENCE REPLAY SET OFF', /PERSISTENCE REPLAY STATUS/);
    expect.soft(await pollValue(() => replaySetting(p), (x) => x === 'OFF', 6000),
      "the hub reads A's auto-replay OFF").toBe('OFF');

    // 3. PERSISTENCE SET DEFAULT from the device: the hold preference is
    //    deleted, on P (its mode flag) and in the hub's store.
    await cmd(a, 'PERSISTENCE SET DEFAULT', /PERSISTENCE STATUS/);
    expect.soft(await pollValue(() => holdField(p), (x) => !/\((mode|account)\)$/.test(x), 6000),
      "the hub's P no longer holds the preference A deleted").toMatch(/\((default|class)\)$/);

    // 4. BOUNCER SET HOLD on from the device: the preference is back.
    await cmd(a, 'BOUNCER SET HOLD on', /SETTINGS_UPDATED|SESSION_CREATED/);
    expect.soft(await pollValue(() => holdField(p), (x) => /^on\((mode|account)\)$/.test(x), 6000),
      "the hub's P holds the preference A set").toMatch(/^on\((mode|account)\)$/);

    // The session is untouched throughout.
    expect((await bouncerInfo(p))?.live, 'A is still attached').toBe(2);
  }, 120_000);
});
