import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  IRC_OPER,
  X3_ADMIN,
  runCheck,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
} from '../helpers/index.js';
import {
  createBouncerClient,
  createSaslBouncerClient,
  bouncerDisableHold,
} from '../helpers/bouncer.js';
import { operOn } from '../helpers/chathistory-bed.js';
import { parsedServerLines } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

/**
 * What a device does on a server other than its primary's.
 *
 * 1. A mode change typed on a device.  The device's server changed its own
 *    copy and sent the mode line under the PRIMARY's numeric to every link;
 *    the primary's own server drops a line for its user that arrives from
 *    another server, so it never learned the change, told nobody, and the
 *    primary's socket was not told.  A -o left the primary's server, the
 *    legacy servers behind it and X3 holding an oper.
 *
 * 2. /OPER on a device.  The device's server checked name and password
 *    against ITS Operator block; the primary's server then opered the
 *    primary with the first Operator block of its OWN config whose host
 *    mask matched, a block the user never authenticated to.  Most opers
 *    have an O:line on one server (user, 2026-11-23): the granted list has
 *    to travel, and no server may work it out from its own config.
 *
 * The leaf has a block the hub does not: "leafoper" (data/ircd2.conf),
 * without DIE, RESTART and JUPE, which the hub's own "oper" block grants.
 *
 * CHECK and PRIVS read privileges without side effects.  Never use KILL.
 */

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const LEAF_OPER = { name: 'leafoper', password: 'leafoper-bed-only' };
/** The stock (legacy) server between the hub and X3. */
const SLOT = { host: PRIMARY_SERVER.host, port: 6671 };

async function checkAllowed(c: RawSocketClient, nick: string): Promise<'refused' | 'allowed'> {
  c.clearRawBuffer();
  c.send(`CHECK ${nick}`);
  const reply = await c.waitForParsedLine(
    m => m.command === '481' || m.command === '517'
      || /^(28[6-9]|290|291)$/.test(m.command), 6000);
  return (reply.command === '481' || reply.command === '517') ? 'refused' : 'allowed';
}

/** The user's own mode letters as its server reports them (221). */
async function ownModes(c: RawSocketClient, nick: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`MODE ${nick}`);
  const m = await c.waitForNumeric('221', 6000);
  return m.params[1] ?? '';
}

/** Does @a server's own copy of @a nick show the operator line (313) to a
 * plain user? */
async function whoisShowsOper(server: { host: string; port: number }, nick: string): Promise<boolean> {
  const c = await createRawSocketClient(server.host, server.port);
  try {
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('odw'));
    await c.waitForNumeric('001');
    await sleep(300);
    c.clearRawBuffer();
    c.send(`WHOIS ${nick}`);
    let oper = false;
    for (;;) {
      const m = await c.waitForParsedLine(
        x => x.command === '313' || x.command === '318' || x.command === '401', 8000);
      if (m.command === '313') { oper = true; continue; }
      break;
    }
    return oper;
  } finally {
    try { c.send('QUIT'); } catch { /* */ }
    c.close();
  }
}

/** The privilege names in a 270 line. */
function privNames(line: { params: string[] }): string[] {
  return (line.params[line.params.length - 1] ?? '').trim().split(/\s+/).filter(Boolean).sort();
}

describe('Bouncer: a device on another server than its primary', () => {
  const clients: RawSocketClient[] = [];
  const poolAccounts: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(async () => {
    for (const c of clients) {
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  /** Primary on the hub, a device on the leaf. */
  async function hubAndLeaf(account: string, password: string, tag: string) {
    const { client: hub, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick(tag) });
    track(hub);
    const { client: leaf, nick: lnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick(tag + 'l'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(leaf);
    expect(lnick, 'setup: the leaf connection joined the session').toBe(nick);
    await sleep(1500);
    return { hub, leaf, nick };
  }

  async function done(hub: RawSocketClient, leaf: RawSocketClient) {
    try { leaf.send('QUIT'); } catch { /* */ }
    await sleep(500);
    try { await bouncerDisableHold(hub); } catch { /* */ }
    try { hub.send('QUIT'); } catch { /* */ }
    await sleep(300);
  }

  async function untilOper(c: RawSocketClient, nick: string) {
    const deadline = Date.now() + 15000;
    for (;;) {
      if ((await ownModes(c, nick)).includes('o')) return;
      if (Date.now() > deadline) throw new Error('setup: X3 did not auto-oper the admin account');
      await sleep(500);
    }
  }

  it('a mode typed on a leaf device reaches the hub primary, and its socket is told', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odm');
    try {
      expect(await ownModes(hub, nick), 'setup: not deaf').not.toContain('d');
      hub.clearRawBuffer();
      leaf.send(`MODE ${nick} +d`);
      const told = await hub.waitForParsedLine(
        m => m.command === 'MODE' && m.params[0] === nick && /\+[a-zA-Z]*d/.test(m.params[1] ?? ''), 8000);
      expect(told.params[1], 'the hub socket is told +d').toMatch(/d/);
      expect(await ownModes(hub, nick), 'the hub reports +d for its own user').toContain('d');
      expect(await ownModes(leaf, nick), 'the leaf device has it too').toContain('d');
    } finally {
      try { leaf.send(`MODE ${nick} -d`); } catch { /* */ }
      await sleep(800);
      await done(hub, leaf);
    }
  }, 60_000);

  /**
   * One writer for a device's mode change (owner, 2026-11-25: "bring it to
   * one"): a mode that is also an account row (+i: umode.invisible; +b:
   * the hold preference) is written by the server of the device that typed
   * it.  The primary's server, which takes the mode line under the
   * device's numeric, changes the mode and writes no row of its own (it
   * wrote one too, so every such change went out twice, the second time
   * back toward the device's server).
   */
  it('a mode a leaf device types that is also an account row is written once, by the leaf', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odw');
    try {
      leaf.send(`MODE ${nick} -i`);
      await sleep(1500);
      expect(await ownModes(hub, nick), 'setup: not invisible').not.toContain('i');
      const since = new Date().toISOString();
      leaf.send(`MODE ${nick} +i`);
      await hub.waitForParsedLine(
        m => m.command === 'MODE' && m.params[0] === nick && /\+[a-zA-Z]*i/.test(m.params[1] ?? ''), 8000);
      await sleep(1500);
      const row = new RegExp(` MD =${account} \\S+ umode\\.invisible `, 'i');
      expect(parsedServerLines('nefarious', since).filter(l => row.test(l)).length,
        "the hub took the leaf's row").toBeGreaterThan(0);
      expect(parsedServerLines('nefarious2', since).filter(l => row.test(l)),
        'the hub wrote no row of its own (none came back to the leaf)').toEqual([]);
      expect(await ownModes(hub, nick), 'the hub reports +i').toContain('i');
    } finally {
      // +i is an account row (umode.invisible) and comes back at every later
      // login of this pool account: a held ghost of it then drops from a
      // non-member's NAMES in whatever file takes the account next.
      try { leaf.send(`MODE ${nick} -i`); await sleep(1500); } catch { /* gone */ }
      await done(hub, leaf);
    }
  }, 60_000);

  it('a -o typed on a leaf device de-opers a session X3 opered, on the hub and for the network', async () => {
    const { hub, leaf, nick } = await hubAndLeaf(X3_ADMIN.account, X3_ADMIN.password, 'odx');
    try {
      await untilOper(hub, nick);
      await sleep(1000);
      expect(await checkAllowed(leaf, nick), 'setup: the leaf device is an oper').toBe('allowed');
      expect(await whoisShowsOper(SLOT, nick), 'setup: the legacy server sees an oper').toBe(true);

      hub.clearRawBuffer();
      leaf.send(`MODE ${nick} -o`);
      await hub.waitForParsedLine(
        m => m.command === 'MODE' && m.params[0] === nick && /-[a-zA-Z]*o/.test(m.params[1] ?? ''), 8000);
      await sleep(1000);
      expect.soft(await ownModes(hub, nick), 'the hub reports no +o for its own user').not.toContain('o');
      expect.soft(await checkAllowed(hub, nick), 'the hub connection is no oper').toBe('refused');
      expect.soft(await checkAllowed(leaf, nick), 'nor is the leaf device').toBe('refused');
      expect.soft(await whoisShowsOper(PRIMARY_SERVER, nick), 'the hub shows no operator line').toBe(false);
      expect.soft(await whoisShowsOper(SLOT, nick), 'the legacy server shows no operator line').toBe(false);
    } finally {
      await done(hub, leaf);
    }
  }, 90_000);

  it('a -o typed on a leaf device de-opers a session opered by /OPER, and the network is told', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odo');
    try {
      hub.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await hub.waitForNumeric('381', 5000);
      await sleep(1500);
      expect(await checkAllowed(leaf, nick), 'setup: the leaf device is an oper').toBe('allowed');
      expect(await whoisShowsOper(SLOT, nick), 'setup: the legacy server sees an oper').toBe(true);

      hub.clearRawBuffer();
      leaf.send(`MODE ${nick} -o`);
      await hub.waitForParsedLine(
        m => m.command === 'MODE' && m.params[0] === nick && /-[a-zA-Z]*o/.test(m.params[1] ?? ''), 8000);
      await sleep(1000);
      expect.soft(await checkAllowed(hub, nick), 'the hub connection is no oper').toBe('refused');
      expect.soft(await checkAllowed(leaf, nick), 'nor is the leaf device').toBe('refused');
      expect.soft(await whoisShowsOper(SLOT, nick), 'the legacy server shows no operator line').toBe(false);
    } finally {
      await done(hub, leaf);
    }
  }, 90_000);

  it('/OPER on a leaf device gives the session that block\'s privileges on the hub, not a hub block\'s', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odl');
    const op = track(await operOn(PRIMARY_SERVER));
    try {
      leaf.send(`OPER ${LEAF_OPER.name} ${LEAF_OPER.password}`);
      await leaf.waitForNumeric('381', 5000);
      await sleep(2000);

      /* What the leaf's block grants: a plain client that opers against it
       * (two PRIVS lines' worth). */
      const plain = track(await createRawSocketClient(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
      await plain.capLs();
      plain.capEnd();
      plain.register(uniqueNick('odp'));
      await plain.waitForNumeric('001');
      await sleep(300);
      plain.send(`OPER ${LEAF_OPER.name} ${LEAF_OPER.password}`);
      await plain.waitForNumeric('381', 5000);
      plain.clearRawBuffer();
      plain.send('PRIVS');
      const granted = privNames(await plain.waitForNumeric('270', 6000));
      plain.send('QUIT');
      expect(granted, 'setup: the leaf block grants CHECK').toContain('CHECK');
      expect(granted, 'setup: the leaf block grants no DIE').not.toContain('DIE');
      expect(granted.length, 'setup: the list needs more than one PRIVS line').toBeGreaterThan(14);

      leaf.clearRawBuffer();
      leaf.send('PRIVS');
      expect.soft(privNames(await leaf.waitForNumeric('270', 6000)),
        'the device holds exactly its block\'s list').toEqual(granted);

      /* The hub's own view of its user, the session's primary. */
      op.clearRawBuffer();
      op.send(`PRIVS ${nick}`);
      const onHub = privNames(await op.waitForNumeric('270', 6000));
      expect.soft(onHub, 'the primary holds exactly what the leaf block granted').toEqual(granted);
      expect.soft(onHub, 'no privilege of a hub block the user never authenticated to: DIE').not.toContain('DIE');
      expect.soft(onHub, 'nor RESTART').not.toContain('RESTART');
      expect.soft(onHub, 'nor JUPE').not.toContain('JUPE');

      expect.soft(await ownModes(hub, nick), 'the hub connection is +o').toContain('o');
      expect.soft(await checkAllowed(hub, nick), 'the hub connection can CHECK').toBe('allowed');
      expect.soft(await whoisShowsOper(PRIMARY_SERVER, nick), 'the hub shows the operator line').toBe(true);
      expect.soft(await whoisShowsOper(SLOT, nick), 'the legacy server sees the oper').toBe(true);

    } finally {
      try { leaf.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      try { op.send('QUIT'); } catch { /* */ }
      await done(hub, leaf);
    }
  }, 90_000);

  it('a local grant on a leaf device stays on the leaf, and leaves nothing in a later grant', async () => {
    /* "leaflocal" is a local block (+O) of the leaf that grants DIE;
     * "leafoper" withholds it.  PRIVS lines only add: what the local grant
     * put on the hub's copy of the device (no mode line ever clears it)
     * must not be handed to the session when the device opers again. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odg');
    const op = track(await operOn(PRIMARY_SERVER));
    const privsOnHub = async () => {
      op.clearRawBuffer();
      op.send(`PRIVS ${nick}`);
      return privNames(await op.waitForNumeric('270', 6000));
    };
    try {
      leaf.send('OPER leaflocal leaflocal-bed-only');
      await leaf.waitForNumeric('381', 5000);
      await sleep(2000);
      leaf.clearRawBuffer();
      leaf.send('PRIVS');
      expect(privNames(await leaf.waitForNumeric('270', 6000)),
        'setup: the local block grants DIE').toContain('DIE');
      expect.soft(await ownModes(hub, nick), 'a local grant does not make the hub primary an oper').not.toContain('o');
      expect.soft(await checkAllowed(hub, nick), 'the hub connection has no oper command').toBe('refused');
      expect.soft(await privsOnHub(), 'the hub primary holds no privilege of the local grant').toEqual([]);

      /* Again: +w and +g are still set from the first grant, so this one
       * changes no mode and no mode line follows its PRIVS lines -- the
       * hub's copy of the device is left holding the local block's list. */
      leaf.send(`MODE ${nick} -O`);
      await sleep(1500);
      leaf.send('OPER leaflocal leaflocal-bed-only');
      await leaf.waitForNumeric('381', 5000);
      await sleep(1500);
      expect.soft(await privsOnHub(), 'still nothing of the local grant on the hub primary').toEqual([]);

      leaf.send(`MODE ${nick} -O`);
      await sleep(1500);
      leaf.send(`OPER ${LEAF_OPER.name} ${LEAF_OPER.password}`);
      await leaf.waitForNumeric('381', 5000);
      await sleep(2000);
      const onHub = await privsOnHub();
      expect.soft(onHub, 'the second grant reached the hub primary').toContain('CHECK');
      expect.soft(onHub, 'without the earlier local grant\'s DIE').not.toContain('DIE');
      leaf.clearRawBuffer();
      leaf.send('PRIVS');
      expect.soft(privNames(await leaf.waitForNumeric('270', 6000)),
        'nor does the device hold it').not.toContain('DIE');
    } finally {
      try { leaf.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      try { op.send('QUIT'); } catch { /* */ }
      await done(hub, leaf);
    }
  }, 90_000);

  it('a mode typed on a device never lands on another user whose numeric is the session\'s nick', async () => {
    /* A server's MODE names its target by nick, and the receiving code
     * tries the word as a numeric first.  A session whose nick IS another
     * user's numeric: the device's mode line must change the session's
     * primary, never that user. */
    const victim = track(await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port));
    await victim.capLs();
    victim.capEnd();
    const vnick = uniqueNick('odv');
    victim.register(vnick);
    await victim.waitForNumeric('001');
    await sleep(500);
    const op = track(await operOn(PRIMARY_SERVER));
    op.clearRawBuffer();
    op.send(`CHECK ${vnick}`);
    const line = await op.waitForParsedLine(
      m => m.command === '290' && /Nick::/.test(m.params[m.params.length - 1] ?? ''), 8000);
    const numeric = /\(([A-Za-z0-9[\]]{5})\)/.exec(line.params[line.params.length - 1] ?? '')?.[1] ?? '';
    expect(numeric, 'setup: the other user\'s numeric').toMatch(/^[A-Za-z][A-Za-z0-9[\]]{4}$/);

    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: hub, nick } = await createBouncerClient(account, password, { nick: numeric });
    track(hub);
    expect(nick, 'setup: the session\'s nick is the other user\'s numeric').toBe(numeric);
    const { client: leaf, nick: lnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odvl'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(leaf);
    expect(lnick, 'setup: the leaf connection joined the session').toBe(nick);
    await sleep(1500);
    try {
      leaf.send(`MODE ${nick} +d`);
      await sleep(2500);
      expect.soft(await ownModes(victim, vnick), 'the other user is untouched').not.toContain('d');
      expect.soft(await ownModes(hub, nick), 'the session\'s primary took the mode').toContain('d');
    } finally {
      try { leaf.send(`MODE ${nick} -d`); } catch { /* */ }
      await sleep(800);
      try { victim.send('QUIT'); op.send('QUIT'); } catch { /* */ }
      await done(hub, leaf);
    }
  }, 90_000);

  it('/OPER on a device is seen by the legacy server wherever the session\'s connections are', async () => {
    /* The legacy server is behind the hub.  Two placements a fork server
     * in between used to swallow: both connections on the leaf, and the
     * device on the hub with the primary on the leaf -- the hub had set +o
     * on its own copy before the primary's server announced it, so it saw
     * no change to pass on. */
    for (const where of ['both on the leaf', 'device on the hub, primary on the leaf'] as const) {
      const { account, password, fromPool } = await getTestAccount();
      if (fromPool) poolAccounts.push(account);
      const { client: first, nick } = await createBouncerClient(account, password,
        { nick: uniqueNick('odw'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
      track(first);
      const { client: second, nick: snick } = await createSaslBouncerClient(account, password,
        where === 'both on the leaf'
          ? { nick: uniqueNick('odwa'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port }
          : { nick: uniqueNick('odwa') });
      track(second);
      expect(snick, `setup (${where}): the second connection joined the session`).toBe(nick);
      await sleep(1500);
      try {
        second.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
        await second.waitForNumeric('381', 5000);
        await sleep(2500);
        expect.soft(await ownModes(first, nick), `${where}: the primary is +o`).toContain('o');
        expect.soft(await checkAllowed(first, nick), `${where}: the primary can CHECK`).toBe('allowed');
        expect.soft(await whoisShowsOper(SLOT, nick), `${where}: the legacy server sees the oper`).toBe(true);
        expect.soft(await whoisShowsOper(PRIMARY_SERVER, nick), `${where}: the hub shows the operator line`).toBe(true);
      } finally {
        try { second.send(`MODE ${nick} -o`); } catch { /* */ }
        await sleep(1000);
        try { second.send('QUIT'); } catch { /* */ }
        await sleep(300);
        try { await bouncerDisableHold(first); } catch { /* */ }
        try { first.send('QUIT'); } catch { /* */ }
        await sleep(500);
      }
    }
  }, 180_000);

  /** What `MODE <nick>` answers on @a c: the mode letters (221) and the
   * notice masks of any 008 (sent only for a mask that is not the default). */
  async function modeAnswer(c: RawSocketClient, nick: string): Promise<{ letters: string; masks: number[] }> {
    const mark = c.allParsedLines.length;
    c.send(`MODE ${nick}`);
    await sleep(1500);
    const got = c.allParsedLines.slice(mark);
    return {
      letters: got.find(m => m.command === '221')?.params[1] ?? '',
      masks: got.filter(m => m.command === '008').map(m => Number(m.params[1])),
    };
  }

  it('/OPER on a leaf device gives the hub primary the oper\'s notice mask too', async () => {
    /* The session's mask travels to the primary's server by its own line.
     * Arriving before the +o, it was cut down to a non-oper's there and
     * kept that way: an oper without the oper notices. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odn');
    try {
      leaf.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await leaf.waitForNumeric('381', 5000);
      await sleep(2500);
      const onLeaf = await modeAnswer(leaf, nick);
      const onHub = await modeAnswer(hub, nick);
      expect(onLeaf.letters, 'setup: the device has +s').toContain('s');
      expect.soft(onHub.letters, 'the hub primary has +s').toContain('s');
      expect.soft(onHub.masks, 'with the same mask as the device that opered').toEqual(onLeaf.masks);
    } finally {
      try { leaf.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      await done(hub, leaf);
    }
  }, 90_000);

  it('/OPER on a device beside its primary gives a device on the other server the notice mask too', async () => {
    /* Primary and the opering device on the hub, a third connection on the
     * leaf.  The session's mask reached the leaf before the +o did, was cut
     * down to a non-oper's there, and nothing sent it again. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('odt') });
    track(first);
    const { client: beside, nick: bnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odta') });
    track(beside);
    const { client: far, nick: fnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odtl'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(far);
    expect([bnick, fnick], 'setup: both joined the session').toEqual([nick, nick]);
    await sleep(1500);
    try {
      beside.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await beside.waitForNumeric('381', 5000);
      await sleep(2500);
      const here = await modeAnswer(beside, nick);
      const there = await modeAnswer(far, nick);
      expect(here.letters, 'setup: the device that opered has +s').toContain('s');
      expect.soft(there.letters, 'the device on the leaf is +o').toContain('o');
      expect.soft(there.letters, 'and has +s').toContain('s');
      expect.soft(there.masks, 'with the same mask').toEqual(here.masks);
    } finally {
      try { beside.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      try { far.send('QUIT'); beside.send('QUIT'); } catch { /* */ }
      await sleep(400);
      try { await bouncerDisableHold(first); } catch { /* */ }
      try { first.send('QUIT'); } catch { /* */ }
      await sleep(400);
    }
  }, 90_000);

  it('/OPER on a device beside its primary gives EVERY connection on the other server the notice mask', async () => {
    /* Two connections of the session on the leaf.  The mask is sent once
     * per member, all under one stamp: the leaf took the first and dropped
     * the second as "not later", so the second connection kept the
     * cut-down mask. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('ody') });
    track(first);
    const { client: beside } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odya') });
    track(beside);
    const far: RawSocketClient[] = [];
    for (const tag of ['odyl', 'odym']) {
      const { client, nick: fnick } = await createSaslBouncerClient(account, password,
        { nick: uniqueNick(tag), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
      track(client);
      expect(fnick, 'setup: a leaf connection joined the session').toBe(nick);
      far.push(client);
    }
    await sleep(1500);
    try {
      beside.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await beside.waitForNumeric('381', 5000);
      await sleep(2500);
      const here = await modeAnswer(beside, nick);
      expect(here.letters, 'setup: the device that opered has +s').toContain('s');
      for (const [i, c] of far.entries()) {
        const there = await modeAnswer(c, nick);
        expect.soft(there.letters, `leaf connection ${i + 1} has +s`).toContain('s');
        expect.soft(there.masks, `leaf connection ${i + 1} has the same mask`).toEqual(here.masks);
      }
    } finally {
      try { beside.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      try { for (const c of far) c.send('QUIT'); beside.send('QUIT'); } catch { /* */ }
      await sleep(400);
      try { await bouncerDisableHold(first); } catch { /* */ }
      try { first.send('QUIT'); } catch { /* */ }
      await sleep(400);
    }
  }, 90_000);

  it('OPER on another server is refused from a device, and changes nothing', async () => {
    /* "/OPER <server> <name> <password>" asks another server to oper the
     * connection.  That server answers with privileges for the DEVICE and
     * a mode change by nick, which lands on the primary: the session ended
     * +o with no privileges on every server.  Until that path carries a
     * session, a device is refused; the primary can still do it. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('odr') });
    track(first);
    const { client: device, nick: dnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odra') });
    track(device);
    expect(dnick, 'setup: the device joined the session').toBe(nick);
    await sleep(1000);
    try {
      device.clearRawBuffer();
      device.send(`OPER leaf.fractalrealities.net ${IRC_OPER.name} ${IRC_OPER.password}`);
      const reply = await device.waitForParsedLine(m => m.command === '491' || m.command === '381', 8000);
      expect.soft(reply.command, 'the device is refused').toBe('491');
      await sleep(2000);
      expect.soft(await ownModes(device, nick), 'the device is no oper').not.toContain('o');
      expect.soft(await ownModes(first, nick), 'nor is the primary').not.toContain('o');
    } finally {
      try { first.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      try { device.send('QUIT'); } catch { /* */ }
      await sleep(400);
      try { await bouncerDisableHold(first); } catch { /* */ }
      try { first.send('QUIT'); } catch { /* */ }
      await sleep(400);
    }
  }, 60_000);

  it('a device that attaches on the leaf after another leaf device opered gets the notice mask', async () => {
    /* The mask's last change was made on the leaf (the device's /OPER).
     * The hub, the primary's server, answers the new device's attach with
     * the mask under the stamp it stored -- and the leaf judged that line
     * by the hub's numeric against its own, dropping it when the leaf's is
     * the lower one. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { hub, leaf, nick } = await hubAndLeaf(account, password, 'odz');
    try {
      leaf.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await leaf.waitForNumeric('381', 5000);
      await sleep(2500);
      const first = await modeAnswer(leaf, nick);
      expect(first.letters, 'setup: the device that opered has +s').toContain('s');

      const { client: late, nick: lnick } = await createSaslBouncerClient(account, password,
        { nick: uniqueNick('odzm'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
      track(late);
      expect(lnick, 'setup: the late device joined the session').toBe(nick);
      await sleep(2500);
      const there = await modeAnswer(late, nick);
      expect.soft(there.letters, 'the late device is +o').toContain('o');
      expect.soft(there.letters, 'and has +s').toContain('s');
      expect.soft(there.masks, 'with the same mask').toEqual(first.masks);
      try { late.send('QUIT'); } catch { /* */ }
    } finally {
      try { leaf.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      await done(hub, leaf);
    }
  }, 90_000);

  it('the refusal of OPER on another server from a device is one labeled answer', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('odq') });
    track(first);
    const { client: device, nick: dnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odqa'), extraCaps: ['labeled-response', 'batch', 'message-tags'] });
    track(device);
    expect(dnick, 'setup: the device joined the session').toBe(nick);
    await sleep(1000);
    try {
      const mark = device.allParsedLines.length;
      device.send(`@label=odq1 OPER leaf.fractalrealities.net ${IRC_OPER.name} ${IRC_OPER.password}`);
      await sleep(2500);
      const got = device.allParsedLines.slice(mark);
      const refusal = got.find(m => m.command === '491');
      expect(refusal, 'the device is refused').toBeDefined();
      const open = got.find(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+')
        && m.params[1] === 'labeled-response');
      const ref = open ? (open.params[0] ?? '').slice(1) : '';
      const answered = refusal?.tags?.label === 'odq1' || (ref !== '' && refusal?.tags?.batch === ref);
      expect.soft(answered, 'the 491 carries the label, or is inside the labeled batch').toBe(true);
      const stray = got.filter(m => (m.command === 'NOTICE' || m.command === '491')
        && m.tags?.label !== 'odq1' && !(ref !== '' && m.tags?.batch === ref));
      expect.soft(stray.map(m => m.raw), 'no line of the answer outside it').toEqual([]);
    } finally {
      try { device.send('QUIT'); } catch { /* */ }
      await sleep(400);
      try { await bouncerDisableHold(first); } catch { /* */ }
      try { first.send('QUIT'); } catch { /* */ }
      await sleep(400);
    }
  }, 60_000);

  it('a local grant on a device leaves a local grant of the primary on its own server alone', async () => {
    /* The primary, on the leaf, holds the leaf's local block; its device on
     * the hub then takes the hub's local block.  Neither is network state:
     * the device's privilege lines must not replace or empty the list the
     * primary holds on the leaf. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: onLeaf, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('odk'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(onLeaf);
    const { client: onHub, nick: hnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odka') });
    track(onHub);
    expect(hnick, 'setup: the hub connection joined the session').toBe(nick);
    await sleep(1500);
    const own = async (c: RawSocketClient) => {
      c.clearRawBuffer();
      c.send('PRIVS');
      return privNames(await c.waitForNumeric('270', 6000));
    };
    try {
      onLeaf.send('OPER leaflocal leaflocal-bed-only');
      await onLeaf.waitForNumeric('381', 5000);
      await sleep(1500);
      const before = await own(onLeaf);
      expect(before, 'setup: the primary holds the leaf block\'s list').toContain('DIE');

      onHub.send('OPER hublocal hublocal-bed-only');
      await onHub.waitForNumeric('381', 5000);
      await sleep(2000);
      expect.soft(await own(onLeaf), 'the primary still holds exactly its own grant\'s list').toEqual(before);
    } finally {
      try { onHub.send(`MODE ${nick} -O`); onLeaf.send(`MODE ${nick} -O`); } catch { /* */ }
      await sleep(800);
      try { onHub.send('QUIT'); } catch { /* */ }
      await sleep(300);
      try { await bouncerDisableHold(onLeaf); } catch { /* */ }
      try { onLeaf.send('QUIT'); } catch { /* */ }
      await sleep(300);
    }
  }, 90_000);

  it('an oper grant by services reaches the legacy side when the session has a device on the way', async () => {
    /* X3 opers a user by a server's MODE (and PRIVS).  The primary is on
     * the leaf, a device on the hub: the hub, relaying the line, set the
     * modes on its own copy at once, so the leaf's announcement was no
     * change at the hub and was never passed back to the legacy side. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: onLeaf, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('ods'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(onLeaf);
    const { client: onHub, nick: hnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odsa') });
    track(onHub);
    expect(hnick, 'setup: the hub connection joined the session').toBe(nick);
    const op = track(await operOn(PRIMARY_SERVER));
    let pnum = '';
    for (let i = 0; i < 20 && !pnum; i++) {
      await sleep(500);
      op.clearRawBuffer();
      try { pnum = (await runCheck(op, nick, 15_000)).primary?.numeric ?? ''; } catch { /* not yet */ }
    }
    expect(pnum, 'setup: the primary\'s numeric').toMatch(/^[A-Za-z0-9[\]]{5}$/);
    let fake: FakeServer | null = null;
    try {
      fake = await linkFakeServer();
      fake.send(`${fake.numeric} PRIVS ${pnum} CHECK DISPLAY PROPAGATE SEE_OPERS`);
      fake.send(`${fake.numeric} M ${nick} +ow`);
      await sleep(2500);
      expect.soft(await ownModes(onLeaf, nick), 'the leaf primary is +o').toContain('o');
      expect.soft(await checkAllowed(onHub, nick), 'the hub device has the privileges').toBe('allowed');
      expect.soft(await whoisShowsOper(SLOT, nick), 'the legacy server sees the oper').toBe(true);
    } finally {
      try { fake?.send(`${fake.numeric} M ${nick} -o`); } catch { /* */ }
      await sleep(1000);
      try { fake?.close(); } catch { /* */ }
      try { op.send('QUIT'); onHub.send('QUIT'); } catch { /* */ }
      await sleep(300);
      try { await bouncerDisableHold(onLeaf); } catch { /* */ }
      try { onLeaf.send('QUIT'); } catch { /* */ }
      await sleep(300);
    }
  }, 120_000);

  it('/OPER on a leaf device works when the block\'s class sets a usermode', async () => {
    /* "leafumode" is in a class with usermode "+d".  do_oper applied the
     * class's modes by nick -- the primary's -- before the primary was an
     * oper, and the sync from the primary then took the device's +o.  With
     * the primary on another server its echo repaired that; beside the
     * primary nobody ended an oper, after a 381. */
    for (const where of ['primary on the hub', 'primary beside the device'] as const) {
      const { account, password, fromPool } = await getTestAccount();
      if (fromPool) poolAccounts.push(account);
      const { client: first, nick } = await createBouncerClient(account, password,
        where === 'primary on the hub'
          ? { nick: uniqueNick('odu') }
          : { nick: uniqueNick('odu'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
      track(first);
      const { client: device, nick: dnick } = await createSaslBouncerClient(account, password,
        { nick: uniqueNick('odul'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
      track(device);
      expect(dnick, `setup (${where}): the device joined the session`).toBe(nick);
      await sleep(1500);
      try {
        device.send('OPER leafumode leafumode-bed-only');
        await device.waitForNumeric('381', 5000);
        await sleep(2500);
        const onDevice = await ownModes(device, nick);
        const onPrimary = await ownModes(first, nick);
        expect.soft(onDevice, `${where}: the device is +o`).toContain('o');
        expect.soft(onPrimary, `${where}: the primary is +o`).toContain('o');
        expect.soft(onPrimary, `${where}: the primary has the class's usermode`).toContain('d');
        expect.soft(await checkAllowed(device, nick), `${where}: the device can CHECK`).toBe('allowed');
        expect.soft(await checkAllowed(first, nick), `${where}: the primary can CHECK`).toBe('allowed');
      } finally {
        try { device.send(`MODE ${nick} -od`); } catch { /* */ }
        await sleep(800);
        try { device.send('QUIT'); } catch { /* */ }
        await sleep(400);
        try { await bouncerDisableHold(first); } catch { /* */ }
        try { first.send('QUIT'); } catch { /* */ }
        await sleep(400);
      }
    }
  }, 180_000);

  it('/OPER on a device beside its primary is seen by the legacy server', async () => {
    /* Both connections on the hub.  The device's mode line goes out under
     * the device's numeric, which a legacy server does not know: the
     * session's user became an oper and the network was never told. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('odb') });
    track(first);
    const { client: second, nick: snick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('odba') });
    track(second);
    expect(snick, 'setup: the second connection joined the session').toBe(nick);
    await sleep(1000);
    try {
      second.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await second.waitForNumeric('381', 5000);
      await sleep(2000);
      expect.soft(await ownModes(first, nick), 'the primary is +o').toContain('o');
      expect.soft(await whoisShowsOper(SLOT, nick), 'the legacy server sees the oper').toBe(true);
      expect.soft(await whoisShowsOper(SECONDARY_SERVER, nick), 'the leaf sees the oper').toBe(true);
    } finally {
      try { second.send(`MODE ${nick} -o`); } catch { /* */ }
      await sleep(800);
      try { second.send('QUIT'); } catch { /* */ }
      await sleep(300);
      try { await bouncerDisableHold(first); } catch { /* */ }
      try { first.send('QUIT'); } catch { /* */ }
      await sleep(300);
    }
  }, 90_000);
});
