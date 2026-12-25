/**
 * A channel key does not survive a timestamp (TS) loss.
 *
 * When two servers link and both have a channel of the same name, the copy
 * with the younger creation timestamp loses: its modes are wiped and the
 * older channel's modes win.  The key was told away (members saw `-k`) but
 * kept: the losing server went on asking for its old key at every local
 * JOIN.  And where the winner had a key too, the BURST's key was taken only
 * if it sorted before the old one (the rule for two channels of the SAME
 * timestamp), so the losing server kept its own and relayed the BURST
 * without any key to the servers behind it.
 *
 * The second defect shows only where the losing channel outlives the Net
 * Rider pass.  A winning key that differs from ours kicks every LOCAL member
 * as a Net Rider; when they were all its members the channel is gone and the
 * BURST makes it new, with the winner's key.  A member on a server behind
 * the loser keeps it: then the loser kept its key, the servers behind it
 * were told no key, and that member, who joined by the losing key, was
 * never kicked (a net ride).
 *
 * Each case splits the leaf (nefarious2) off the hub (nefarious), creates
 * the channel on both sides so that one copy is younger, keys it, heals,
 * and expects every fork server it checks to hold the winner's key (or
 * none), and a JOIN on the losing side to be judged by it.  What the stock
 * server behind the hub holds is printed, not asserted: it has the bug
 * itself and a fix on the fork does not reach it.
 *
 * Splits the hub-leaf link: run only when the bed is free.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { RawSocketClient, createRawSocketClient, uniqueId } from '../helpers/index.js';
import {
  CH_CAPS,
  HUB,
  LEAF,
  plain,
  operOn,
  splitLeaf,
  healLeaf,
  sleep,
  until,
} from '../helpers/chathistory-bed.js';
import { SERVERS } from '../helpers/multiserver.js';
import { SLOT_PORT } from '../helpers/topology.js';
import { uniqueChannel, uniqueNick } from '../helpers/cap-bundles.js';
import type { ServerConfig } from '../helpers/ircv3-client.js';

/** Long enough that the second channel is created at a later second. */
const YOUNGER_GAP_MS = 2200;
const STOCK: ServerConfig = { host: 'localhost', port: SLOT_PORT, name: 'upstream.fractalrealities.net' };

/** A key that sorts after every key `low()` makes. */
const high = (): string => `zz${uniqueId().replace(/[^A-Za-z0-9]/g, '').slice(0, 10)}`;
/** A key that sorts before every key `high()` makes. */
const low = (): string => `aa${uniqueId().replace(/[^A-Za-z0-9]/g, '').slice(0, 10)}`;

/** The key an oper `op` is shown for `chan` ('' when it has none). */
async function keyOf(op: RawSocketClient, chan: string): Promise<string> {
  op.send(`MODE ${chan}`);
  const m = await op.waitForParsedLine(
    (msg) => msg.command === '324' && msg.params[1]?.toLowerCase() === chan.toLowerCase(),
    5000,
  );
  const letters = (m.params[2] ?? '').replace(/^\+/, '');
  if (!letters.includes('k')) return '';
  // The parameters follow the letters in the order the letters carry them.
  const withParams = letters.replace(/[^klLUA]/g, '');
  return m.params[3 + withParams.indexOf('k')] ?? '?';
}

/**
 * JOIN `chan` from `c`, which is not in it (with `key` if given): 'joined',
 * or the numeric it was refused with.  Not being a member, `c` is sent no
 * one else's JOIN for the channel.
 */
async function tryJoin(c: RawSocketClient, chan: string, key?: string): Promise<string> {
  c.send(key ? `JOIN ${chan} ${key}` : `JOIN ${chan}`);
  const m = await c.waitForParsedLine(
    (msg) => (msg.command === 'JOIN' && msg.params[0]?.toLowerCase() === chan.toLowerCase())
      || (/^4\d\d$/.test(msg.command) && msg.params[1]?.toLowerCase() === chan.toLowerCase()),
    8000,
  );
  return m.command === 'JOIN' ? 'joined' : m.command;
}

/** A registered client on `server` whose nick the caller knows. */
async function named(server: ServerConfig, prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
  const nick = uniqueNick(prefix);
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs();
  await c.capReq(CH_CAPS);
  c.capEnd();
  c.register(nick);
  await c.waitForNumeric('001');
  await sleep(300);
  return { c, nick };
}

describe('a TS loss takes the loser\'s channel key', () => {
  const clients: RawSocketClient[] = [];
  afterEach(() => {
    for (const c of clients) {
      try { c.send('QUIT'); c.close(); } catch { /* */ }
    }
    clients.length = 0;
  });

  /**
   * Split; the channel is made first on `older` (keyed `olderKey`, if
   * any), then on `younger`, keyed `youngerKey`; `beforeHeal`, if given;
   * heal.
   */
  async function splitCreateHeal(
    older: ServerConfig,
    younger: ServerConfig,
    chan: string,
    olderKey: string,
    youngerKey: string,
    beforeHeal?: () => Promise<void>,
  ): Promise<void> {
    const opHub = await operOn(HUB);
    clients.push(opHub);
    const old = await plain(older, 'ko');
    const young = await plain(younger, 'ky');
    clients.push(old, young);

    await splitLeaf(opHub);
    try {
      old.send(`JOIN ${chan}`);
      await old.waitForJoin(chan);
      if (olderKey) old.send(`MODE ${chan} +k ${olderKey}`);
      await sleep(YOUNGER_GAP_MS);
      young.send(`JOIN ${chan}`);
      await young.waitForJoin(chan);
      young.send(`MODE ${chan} +k ${youngerKey}`);
      await sleep(500);
      const opYoung = await operOn(younger);
      clients.push(opYoung);
      expect(await keyOf(opYoung, chan), 'setup: the younger channel is keyed').toBe(youngerKey);
      if (olderKey) {
        const opOld = await operOn(older);
        clients.push(opOld);
        expect(await keyOf(opOld, chan), 'setup: the older channel is keyed').toBe(olderKey);
      }
      if (beforeHeal) await beforeHeal();
    } finally {
      await healLeaf(opHub);
    }
  }

  /** Each server's key for `chan`, once they all hold `want` or 20 s have passed. */
  async function keysSettle(servers: Record<string, ServerConfig>, chan: string, want: string):
    Promise<Record<string, string>> {
    const ops: Record<string, RawSocketClient> = {};
    for (const [name, s] of Object.entries(servers)) {
      ops[name] = await operOn(s);
      clients.push(ops[name]);
    }
    let last: Record<string, string> = {};
    try {
      return await until(
        async () => {
          last = {};
          for (const [name, op] of Object.entries(ops)) last[name] = await keyOf(op, chan);
          return last;
        },
        (got) => Object.values(got).every((k) => k === want),
        20000,
      );
    } catch {
      return last; // the caller's toEqual shows each server's key
    }
  }

  /** What the stock server holds for `chan`, printed for the record. */
  async function printStock(chan: string): Promise<void> {
    try {
      const op = await operOn(STOCK);
      clients.push(op);
      console.log(`stock server's key for ${chan}: '${await keyOf(op, chan)}'`);
    } catch (err) {
      console.log(`stock server's key not read: ${(err as Error).message}`);
    }
  }

  it('an older channel with no key wins: the key is gone on both servers, and a JOIN on the losing side needs none', async () => {
    const chan = uniqueChannel('kts');
    await splitCreateHeal(HUB, LEAF, chan, '', low());

    const got = await keysSettle({ hub: HUB, leaf1: LEAF }, chan, '');
    expect(got, 'no server keeps the losing channel\'s key').toEqual({ hub: '', leaf1: '' });
    const c = await plain(LEAF, 'kj');
    clients.push(c);
    expect(await tryJoin(c, chan), 'a keyless JOIN on the losing server').toBe('joined');
  }, 150000);

  it('both keyed, the older key sorts after the younger one: the older key is the key on both servers', async () => {
    const chan = uniqueChannel('ktk');
    const older = high();
    const younger = low();
    await splitCreateHeal(HUB, LEAF, chan, older, younger);

    const got = await keysSettle({ hub: HUB, leaf1: LEAF }, chan, older);
    expect(got, 'both servers hold the older channel\'s key').toEqual({ hub: older, leaf1: older });
    const c1 = await plain(LEAF, 'kj');
    clients.push(c1);
    expect(await tryJoin(c1, chan, younger), 'the losing channel\'s key on the losing server').toBe('475');
    expect(await tryJoin(c1, chan, older), 'the winning channel\'s key on the losing server').toBe('joined');
  }, 150000);

  it('the hub loses with a key that sorts first: the older key reaches the servers behind the hub', async () => {
    const chan = uniqueChannel('ktr');
    const older = high();
    const younger = low();
    await splitCreateHeal(LEAF, HUB, chan, older, younger);

    const behind = { hub: HUB, leaf1: LEAF, hub2: SERVERS.hub2, leaf2: SERVERS.leaf2, leaf5: SERVERS.leaf5 };
    const got = await keysSettle(behind, chan, older);
    await printStock(chan);
    expect(got, 'every fork server holds the older channel\'s key')
      .toEqual({ hub: older, leaf1: older, hub2: older, leaf2: older, leaf5: older });
  }, 150000);

  it('the hub loses with a key that sorts first and keeps a member behind it: that member rides out, and the older key is the key everywhere', async () => {
    const chan = uniqueChannel('ktb');
    const older = high();
    const younger = low();
    // hub2 is on the hub's side of the split.  Its member joins the hub's
    // younger channel by that channel's key; the hub kicks only its own
    // members as Net Riders, so this one keeps the losing channel alive on
    // the hub through the wipe-out.
    const behind = await named(SERVERS.hub2, 'kb');
    clients.push(behind.c);
    let kicked: Promise<boolean> | undefined;
    await splitCreateHeal(LEAF, HUB, chan, older, younger, async () => {
      behind.c.send(`JOIN ${chan} ${younger}`);
      await behind.c.waitForJoin(chan);
      kicked = behind.c.waitForParsedLine(
        (msg) => msg.command === 'KICK'
          && msg.params[0]?.toLowerCase() === chan.toLowerCase()
          && msg.params[1]?.toLowerCase() === behind.nick.toLowerCase(),
        40000,
      ).then(() => true, () => false);
    });

    const servers = { hub: HUB, leaf1: LEAF, hub2: SERVERS.hub2, leaf2: SERVERS.leaf2, leaf5: SERVERS.leaf5 };
    const got = await keysSettle(servers, chan, older);
    await printStock(chan);
    expect.soft(got, 'every fork server holds the older channel\'s key')
      .toEqual({ hub: older, leaf1: older, hub2: older, leaf2: older, leaf5: older });
    expect(await kicked, 'the member behind the hub that joined by the losing key is kicked as a Net Rider')
      .toBe(true);
  }, 150000);

  it('the hub loses to an older channel with no key: the servers behind the hub lose the key too', async () => {
    const chan = uniqueChannel('ktn');
    // The BURST the hub passes on carries no key, and a server behind it
    // cannot tell "the winner has none" from "a server on the way dropped
    // it" (one without the fix keeps its own key where it sorts first or
    // is the same, and passes the BURST on without one).  So the servers
    // behind keep theirs until the hub, which had the BURST from the
    // winner's own server, tells them it is gone.
    await splitCreateHeal(LEAF, HUB, chan, '', low());

    const servers = { hub: HUB, leaf1: LEAF, hub2: SERVERS.hub2, leaf2: SERVERS.leaf2, leaf5: SERVERS.leaf5 };
    const got = await keysSettle(servers, chan, '');
    await printStock(chan);
    expect(got, 'no fork server keeps the losing channel\'s key')
      .toEqual({ hub: '', leaf1: '', hub2: '', leaf2: '', leaf5: '' });
  }, 150000);

  it('the hub loses to an older channel with the same key: the key stays everywhere', async () => {
    const chan = uniqueChannel('kte');
    const key = low();
    // The common case of a key at a TS loss: both sides set the same one.
    // A server without the fix passes the BURST on without it (its own
    // sorts "first" when equal); a server behind it must not take that for
    // a winner with no key and open its copy.
    await splitCreateHeal(LEAF, HUB, chan, key, key);

    const servers = { hub: HUB, leaf1: LEAF, hub2: SERVERS.hub2, leaf2: SERVERS.leaf2, leaf5: SERVERS.leaf5 };
    const got = await keysSettle(servers, chan, key);
    await printStock(chan);
    expect(got, 'every fork server keeps the key')
      .toEqual({ hub: key, leaf1: key, hub2: key, leaf2: key, leaf5: key });
  }, 150000);

  it('the older key sorts first: it is the key on both servers, as before', async () => {
    const chan = uniqueChannel('kto');
    const older = low();
    const younger = high();
    await splitCreateHeal(HUB, LEAF, chan, older, younger);

    const got = await keysSettle({ hub: HUB, leaf1: LEAF }, chan, older);
    expect(got, 'both servers hold the older channel\'s key').toEqual({ hub: older, leaf1: older });
  }, 150000);
});
