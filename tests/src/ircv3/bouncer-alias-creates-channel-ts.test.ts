import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  SLOT_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  lastNick,
  linkPresent,
  waitLink,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';
import { hub2Away, hub2Back } from '../helpers/bed-control.js';

/**
 * A channel made by a bouncer device (an alias) has the same timestamp on
 * the alias's own server as everywhere else.
 *
 * Prod, 2026-12-22: Captain, one session with a connection on Jetstream (an
 * alias) and its primary on another server, was the first to join
 * #ControlTower after Jetstream restarted.  Jetstream made the channel at
 * timestamp 0 while the CREATE it sent carried the time: m_join hands an
 * alias's JOIN to the session's primary, and do_join() made the channel for
 * that client of another server, which get_channel() leaves without a
 * timestamp.  A copy at 0 refuses every MODE from the network as newer and
 * sends it back reversed, carrying the 0, which the other servers apply but
 * do not adopt: every mode change on the channel was undone network-wide
 * (ChanServ's +R twice, then at each join), and the copy got no topic.
 *
 * Both ways a connection is an alias when it makes the channel:
 *  - it attached as one (the session's primary on the hub, the device on
 *    the leaf);
 *  - it was the leaf's own primary while the leaf was split off, and the
 *    relink demoted it to the hub primary's alias (the user's reading of
 *    the prod case: Jetstream's connection came first, while it was
 *    unlinked).
 *
 * The maker's server also skipped the automatic channel modes (get_channel()
 * sets AUTOCHANMODES_LIST only for its own client) and never announced them
 * (joinbuf_flush() sends the MODE only for its own client's CREATE): prod's
 * Jetstream copy had no modes, and only the primary's server had +tn, from
 * its own setting.
 *
 * Each case checks the channel's creation time and modes on the hub, the leaf
 * and the slot (CHECK from the hub's oper, remote form for the other two),
 * and that a +m from the primary stays set on the hub and the leaf.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const HUB2_NAME = 'hub2.fractalrealities.net';

interface ChannelView {
  created: string;
  modes: string;
}

/** CHECK <server> <channel> -u: the creation time and modes as `server` holds them. */
async function channelView(op: RawSocketClient, server: string, chan: string): Promise<ChannelView> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${server} ${chan} -u`);
  await op.waitForParsedLine(m => m.command === '291' || /^4\d\d$/.test(m.command), 10_000);
  const lines = op.allParsedLines.slice(mark).map(m => (m.params[m.params.length - 1] ?? '').trim());
  const created = /Creation time::\s*(.+)$/.exec(lines.find(l => /Creation time::/.test(l)) ?? '')?.[1] ?? '';
  const modes = /Channel mode\(s\)::\s*(\S+)/.exec(lines.find(l => /Channel mode\(s\)::/.test(l)) ?? '')?.[1] ?? '';
  op.clearRawBuffer();
  return { created, modes };
}

/** Wait until the hub's CHECK of `nick` files an alias of it on the leaf. */
async function aliasOnLeaf(op: RawSocketClient, nick: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    op.clearRawBuffer();
    const st = await runCheck(op, nick, 15_000);
    op.clearRawBuffer();
    if (st.aliases.some(a => a.server?.toLowerCase() === LEAF_NAME)) return true;
    await sleep(1000);
  }
  return false;
}

/** The checks both cases end with: `maker` joins a new channel. */
async function makeAndCompare(hubOper: RawSocketClient, primary: RawSocketClient, maker: RawSocketClient): Promise<void> {
  const chan = uniqueChannel('alcts');
  maker.send(`JOIN ${chan}`);
  await maker.waitForJoin(chan, undefined, 10_000);
  await sleep(2000);

  const hub = await channelView(hubOper, HUB_NAME, chan);
  const leaf = await channelView(hubOper, LEAF_NAME, chan);
  const slot = await channelView(hubOper, SLOT_NAME, chan);
  expect(hub.created, 'the hub holds the channel with a creation time').not.toBe('');
  expect(hub.created, 'a real one').not.toMatch(/1970/);
  expect(leaf.created, 'the leaf (the alias\'s server) holds the channel at the same time').toBe(hub.created);
  expect(slot.created, 'the slot (neither side\'s server) at the same time').toBe(hub.created);
  // The automatic modes (AUTOCHANMODES_LIST "nt" on every bed server) as for
  // any channel a local user makes: set by the maker's server and announced.
  expect(leaf.modes, 'the leaf sets the automatic modes').toMatch(/^\+(?=\S*n)(?=\S*t)\S*$/);
  expect(hub.modes, 'the hub holds the same modes').toBe(leaf.modes);
  expect(slot.modes, 'the slot holds the same modes').toBe(leaf.modes);

  // A mode change from the primary: the leaf's copy takes it rather than
  // sending it back reversed.
  primary.send(`MODE ${chan} +m`);
  await sleep(3000);
  expect((await channelView(hubOper, HUB_NAME, chan)).modes, '+m stays set on the hub').toContain('m');
  expect((await channelView(hubOper, LEAF_NAME, chan)).modes, '+m is set on the leaf').toContain('m');
}

describe('A channel made by a bouncer alias has one timestamp', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  let hub2Stopped = false;
  let hub2WasLinked = false;

  beforeAll(() => { hub2Stopped = hub2Away(); }, 60_000);
  afterAll(async () => { await hub2Back(hub2Stopped); }, 300_000);

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 120_000);

  async function setup(ctx: { skip: () => void }): Promise<{ account: string; password: string; hubOper: RawSocketClient }> {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the hub, the leaf and the slot');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const hubOper = await ircOper();
    clients.push(hubOper);
    // hub2 links the leaf too: off the graph, so a SQUIT splits the leaf.
    if ((await linkPresent(hubOper, HUB2_NAME, 5000)) === true) {
      hubOper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
      expect(await waitLink(hubOper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
      hub2WasLinked = true;
    }
    expect(await waitLink(hubOper, LEAF_NAME, true, 30_000), 'the leaf is linked').toBe(true);
    return { account: acc.account, password: acc.password, hubOper };
  }

  it('a device on the leaf, its primary on the hub, makes a channel', async (ctx) => {
    const { account, password, hubOper } = await setup(ctx);
    const { host: leafHost, port: leafPort } = leafAddress();

    const p = await createSaslBouncerClient(account, password, { nick: uniqueNick('alcp') });
    bouncers.push(p.client);
    expect(await bouncerEnableHold(p.client)).toBe(true);
    const d = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('alcd') });
    bouncers.push(d.client);
    expect(await aliasOnLeaf(hubOper, p.nick), 'the leaf connection is the primary\'s alias').toBe(true);

    await makeAndCompare(hubOper, p.client, d.client);
  }, 120_000);

  it('the leaf\'s primary from a split, demoted to an alias at the relink, makes a channel', async (ctx) => {
    const { account, password, hubOper } = await setup(ctx);
    const { host: leafHost, port: leafPort } = leafAddress();
    const A = uniqueNick('alca');

    const p1 = await createSaslBouncerClient(account, password, { nick: A });
    bouncers.push(p1.client);
    expect(await bouncerEnableHold(p1.client)).toBe(true);

    let p2!: RawSocketClient;
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      await sleep(1500); // P2 the newer (lastnick has 1 s resolution)
      const r2 = await createSaslBouncerClient(account, password, { host: leafHost, port: leafPort, nick: uniqueNick('alcb') });
      p2 = r2.client;
      bouncers.push(p2);
      expect(await bouncerEnableHold(p2)).toBe(true);
    });
    await sleep(5000);

    // The relink made P2 P1's alias: it took P1's nick.
    expect(lastNick(p2).toLowerCase(), 'the relink demoted P2 to P1\'s alias (it took A)').toBe(A.toLowerCase());
    expect(await aliasOnLeaf(hubOper, A), 'the hub files P2 as an alias on the leaf').toBe(true);

    await makeAndCompare(hubOper, p1.client, p2);
  }, 180_000);
});
