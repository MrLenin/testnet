import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  X3Client,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  uniqueChannel,
  uniqueId,
  X3_ADMIN,
  IRC_OPER,
  type ServerConfig,
} from '../helpers/index.js';
import { splitLeaf, healLeaf } from '../helpers/chathistory-bed.js';

/**
 * evilnet/channel-relocate: every server holds the same tombstone and ends
 * it at the same moment (nefarious fix/relocate-sync).
 *
 * Server side: nefarious/ircd/m_rename.c -- the RN carries the tombstone's
 * deadline ("RN <old> <new> C <expires> :<reason>"), a tombstone is
 * announced after its channel's BURST ("RT <old> <ts> <new> <expires>"), a
 * tombstone that is +R at its deadline is cancelled instead of swept, and a
 * dissolved tombstone never keeps +z.  The pure rules and the handlers are
 * unit-tested in ircd/test/rename_proto_cmocka.c and
 * rename_handlers_cmocka.c; this file is the two-server check on the bed.
 *
 * Bed: as channel-relocate.test.ts -- RENAME_CONSENT=TRUE and
 * RELOCATE_GRACE=45 on both servers (data/ircd.conf, data/ircd2.conf), X3
 * at relocate_grace 45 -- and BOTH nefarious images rebuilt from the
 * fix/relocate-sync commit (scripts/dc.sh -l build nefarious nefarious2).
 * The same topology guard applies and is handled the same way: the legacy
 * blockers are SQUIT before every rename and are NOT relinked by this file
 * (see the header of channel-relocate.test.ts for restoring the bed).
 *
 * Run alone:  IRC_HOST=localhost npm test -- src/ircv3/channel-relocate-sync.test.ts
 * The netsplit case needs RUN_RESTART_TESTS=1 as well (it SQUITs and
 * reconnects the leaf; the hub is never restarted).
 */

const HUB: ServerConfig = PRIMARY_SERVER;
const LEAF: ServerConfig = SECONDARY_SERVER;

const X3_SERVICE = 'X3';
const OPSERV = 'O3';
const X3_TIMEOUT = 15000;
const RENAME_WAIT = 15000;
const GRACE_SECONDS = 45;
const RENAME_CAP = 'draft/channel-rename';
const RUN_SPLIT = process.env.RUN_RESTART_TESTS === '1';

/** Servers that trip rename_legacy_blocker() on this bed. */
// RENAME_LEGACY_BLOCKERS (comma-separated server names; an empty string for
// none) overrides the list: with a rename-capable build in the stock slot
// (the master relay backport), `upstream` is not a blocker but the hop X3
// hangs off, and SQUITing it splits services away mid-test.
const LEGACY_BLOCKERS =
  process.env.RENAME_LEGACY_BLOCKERS !== undefined
    ? process.env.RENAME_LEGACY_BLOCKERS.split(',').map((s) => s.trim()).filter(Boolean)
    : [
        'upstream.fractalrealities.net',
        'leaf4.fractalrealities.net',
        'leaf5.fractalrealities.net',
      ];

const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Connect + register on `server` negotiating exactly `caps` (null: no CAP at all). */
async function connectClient(server: ServerConfig, nick: string, caps: string[] | null): Promise<X3Client> {
  const client = new X3Client();
  await client.connect(server.host, server.port);
  if (caps !== null) {
    await client.capLs();
    if (caps.length > 0) await client.capReq(caps);
    client.capEnd();
  }
  client.register(nick);
  await client.waitForNumeric('001', 20000);
  await settle(1200);
  return client;
}

/** A client on `server` with IRC operator privileges (the O-line, no AuthServ). */
async function operOn(server: ServerConfig, nick: string): Promise<X3Client> {
  const client = await connectClient(server, nick, []);
  client.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await client.waitForNumeric('381', 8000);
  return client;
}

/** `GET <feature>` from `op`: the value its 284 reports ('' when none came). */
async function getFeature(op: X3Client, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  try {
    const msg = await op.waitForNumeric('284', 10000);
    return /: (\S+)\s*$/.exec(msg.raw)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** `SET <feature> <value>` from `op`, then GET until it reads `value`; throws otherwise. */
async function setFeature(op: X3Client, name: string, value: string): Promise<void> {
  op.send(`SET ${name} ${value}`);
  for (let i = 0; i < 10; i++) {
    if ((await getFeature(op, name)).toUpperCase() === value.toUpperCase()) return;
    await settle(1000);
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

/** The channel's mode string from RPL_CHANNELMODEIS, or null when the channel does not exist (403). */
async function channelModes(client: X3Client, channel: string): Promise<string | null> {
  client.clearRawBuffer();
  client.send(`MODE ${channel}`);
  const msg = await client.waitForParsedLine(
    (m) =>
      (m.command === '324' || m.command === '403') &&
      m.params.some((p) => p?.toLowerCase() === channel.toLowerCase()),
    10000
  );
  if (msg.command === '403') return null;
  // 324 <me> <channel> <modes> [params...]
  return msg.params.slice(2).join(' ');
}

/** Wait for `client`'s own PART of `channel`; resolves with the seconds since `since`. */
async function ownPartAfter(client: X3Client, nick: string, channel: string, since: number, timeoutMs: number): Promise<{ elapsed: number; reason: string }> {
  const part = await client.waitForParsedLine(
    (m) =>
      m.command === 'PART' &&
      m.params[0]?.toLowerCase() === channel.toLowerCase() &&
      m.source?.nick?.toLowerCase() === nick.toLowerCase(),
    timeoutMs
  );
  return { elapsed: (Date.now() - since) / 1000, reason: part.trailing ?? '' };
}

describe('evilnet/channel-relocate: the same tombstone on every server', () => {
  const clients: X3Client[] = [];
  const track = (c: X3Client): X3Client => {
    clients.push(c);
    return c;
  };

  let hubOper: X3Client;
  let leafUp = false;

  /** As channel-relocate.test.ts: SQUIT the blockers until LINKS agrees they are gone. */
  async function squitBlockers(): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
      for (const server of LEGACY_BLOCKERS) {
        hubOper.send(`SQUIT ${server} :channel-relocate-sync test gate`);
        await settle(900);
      }
      await settle(1200);

      hubOper.clearRawBuffer();
      hubOper.send('LINKS');
      try {
        await hubOper.waitForNumeric('365', 10000);
      } catch {
        continue;
      }
      const linked = hubOper.allParsedLines
        .filter((m) => m.command === '364')
        .map((m) => m.params[1]?.toLowerCase());
      const stillUp = LEGACY_BLOCKERS.filter((s) => linked.includes(s.toLowerCase()));
      if (stillUp.length === 0) return;
      console.log(`[squitBlockers] still linked after attempt ${attempt + 1}: ${stillUp.join(', ')}`);
    }
    throw new Error(`could not clear the rename legacy blockers (${LEGACY_BLOCKERS.join(', ')})`);
  }

  /** RENAME that the case depends on; separates the topology guard from a real failure. */
  async function renameOrThrow(client: X3Client, oldName: string, newName: string, reason: string, what: string): Promise<void> {
    await squitBlockers();
    client.send(`RENAME ${oldName} ${newName} :${reason}`);
    const msg = await client.waitForParsedLine(
      (m) =>
        (m.command === 'RENAME' && m.params[0]?.toLowerCase() === oldName.toLowerCase()) ||
        (m.command === 'FAIL' && m.params[0]?.toUpperCase() === 'RENAME'),
      RENAME_WAIT
    );
    if (msg.command === 'FAIL' && /linked server/i.test(msg.trailing ?? '')) {
      throw new Error(`${what}: rename_legacy_blocker() fired despite the SQUITs. Raw: ${msg.raw}`);
    }
    expect(msg.command, `${what}: RENAME failed: ${msg.raw}`).toBe('RENAME');
  }

  beforeAll(async () => {
    leafUp = await isSecondaryServerAvailable();
    hubOper = track(await operOn(HUB, `rsop${uniqueId().slice(0, 5)}`));
    await squitBlockers();
  }, 90000);

  afterAll(async () => {
    for (const c of clients) {
      try {
        c.send('QUIT :channel-relocate-sync suite done');
        c.close();
      } catch {
        // ignore
      }
    }
  }, 30000);

  // ------------------------------------------------------------------
  it('sync 1: a tombstone made on the hub dissolves on the leaf at the hub\'s deadline, not at the leaf\'s own grace', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rsdl');
    const newName = uniqueChannel('rsdln');
    const sfx = uniqueId().slice(0, 5);

    // The leaf's own grace is made twice the hub's for this case.  Before the
    // deadline travelled in the RN the leaf counted ITS grace from ITS time of
    // receipt, so its stayer would be parted at ~90 s; with the fix both
    // servers arm for the one deadline the hub computed (45 s).
    const leafOper = track(await operOn(LEAF, `rslo${sfx}`));
    await setFeature(leafOper, 'RELOCATE_GRACE', String(GRACE_SECONDS * 2));

    try {
      const issuer = track(await connectClient(HUB, `rsdi${sfx}`, [RENAME_CAP]));
      const hubNick = `rsdh${sfx}`;
      const hubStayer = track(await connectClient(HUB, hubNick, null));
      const leafNick = `rsdf${sfx}`;
      const leafStayer = track(await connectClient(LEAF, leafNick, null));

      for (const c of [issuer, hubStayer, leafStayer]) {
        c.send(`JOIN ${oldName}`);
        await c.waitForJoin(oldName, undefined, 10000);
      }
      await settle(1500);
      hubStayer.clearRawBuffer();
      leafStayer.clearRawBuffer();

      await renameOrThrow(issuer, oldName, newName, 'deadline probe', 'sync 1');
      const renamedAt = Date.now();

      // The leaf's stayer is told the HUB's time: "closes in 0 minutes" for a
      // 45 s grace (45 / 60), where the leaf's own 90 s would read "1".
      const leafNotice = await leafStayer.waitForParsedLine(
        (m) => m.command === 'NOTICE' && m.params[0]?.toLowerCase() === oldName.toLowerCase(),
        10000
      );
      expect(leafNotice.trailing ?? '').toMatch(/closes in 0 minutes/);

      const wait = (GRACE_SECONDS + 25) * 1000;
      const [hubPart, leafPart] = await Promise.all([
        ownPartAfter(hubStayer, hubNick, oldName, renamedAt, wait),
        ownPartAfter(leafStayer, leafNick, oldName, renamedAt, wait),
      ]);
      console.log(`[sync 1] hub sweep ${hubPart.elapsed.toFixed(1)}s, leaf sweep ${leafPart.elapsed.toFixed(1)}s`);

      for (const [where, p] of [['hub', hubPart], ['leaf', leafPart]] as const) {
        expect(p.reason).toMatch(new RegExp(`Channel has moved to ${newName}`, 'i'));
        expect(p.elapsed, `${where}: swept before the grace it was promised`).toBeGreaterThan(GRACE_SECONDS * 0.85);
        expect(p.elapsed, `${where}: swept at its own grace, not at the deadline in the RN`).toBeLessThan(GRACE_SECONDS * 1.4);
      }
      // One deadline: the two sweeps are within the network clock's accuracy
      // (and the timer's 1 s tick) of each other.
      expect(Math.abs(hubPart.elapsed - leafPart.elapsed)).toBeLessThan(3);

      // ...and the tombstone is gone on both.
      await settle(1500);
      expect(await channelModes(hubStayer, oldName), 'the tombstone is still on the hub').toBeNull();
      expect(await channelModes(leafStayer, oldName), 'the tombstone is still on the leaf').toBeNull();
    } finally {
      await setFeature(leafOper, 'RELOCATE_GRACE', String(GRACE_SECONDS));
    }
  }, 240000);

  // ------------------------------------------------------------------
  it('sync 2: registering the old name inside the grace cancels the tombstone at the deadline -- nobody is parted and the redirect goes', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rsreg');
    const newName = uniqueChannel('rsregn');
    const sfx = uniqueId().slice(0, 5);

    // The registrant creates the channel (so it is the op that may REGISTER
    // it later) and STAYS in the tombstone; another op issues the relocation.
    const regNick = `rsrr${sfx}`;
    const registrant = track(await connectClient(HUB, regNick, null));
    registrant.send(`PRIVMSG AuthServ@x3.services :AUTH ${X3_ADMIN.account} ${X3_ADMIN.password}`);
    await settle(8000);
    registrant.send(`JOIN ${oldName}`);
    await registrant.waitForJoin(oldName, undefined, 10000);

    const issuerNick = `rsri${sfx}`;
    const issuer = track(await connectClient(HUB, issuerNick, [RENAME_CAP]));
    issuer.send(`JOIN ${oldName}`);
    await issuer.waitForJoin(oldName, undefined, 10000);
    registrant.send(`MODE ${oldName} +o ${issuerNick}`);

    const leafNick = `rsrl${sfx}`;
    const leafStayer = track(await connectClient(LEAF, leafNick, null));
    leafStayer.send(`JOIN ${oldName}`);
    await leafStayer.waitForJoin(oldName, undefined, 10000);
    await settle(1500);

    await renameOrThrow(issuer, oldName, newName, 'will be registered', 'sync 2');
    const renamedAt = Date.now();
    await settle(3000);

    // Register the OLD name, well inside the grace.
    registrant.clearRawBuffer();
    leafStayer.clearRawBuffer();
    registrant.send(`PRIVMSG ${X3_SERVICE} :REGISTER ${oldName}`);
    await settle(6000);
    const midModes = await channelModes(registrant, oldName);
    // Bed precondition, not the thing under test: today's X3 has to accept
    // a REGISTER of a tombstone's name and put +R on it.
    expect(
      midModes ?? '',
      `bed precondition: ${X3_SERVICE} did not register ${oldName} inside the grace (MODE reads "${midModes}"); ` +
        'this case needs a services build that lets the old name be registered'
    ).toMatch(/R/);
    // Nothing happens when the +R arrives: still a tombstone, still redirecting.
    expect(midModes ?? '', 'the +R changed the tombstone before its deadline').toMatch(/L/);

    try {
      // Past the deadline, on both servers.
      const remaining = GRACE_SECONDS * 1000 - (Date.now() - renamedAt);
      await settle(Math.max(remaining, 0) + 8000);

      for (const [where, c, nick] of [['hub', registrant, regNick], ['leaf', leafStayer, leafNick]] as const) {
        const parted = c.allParsedLines.some(
          (m) =>
            m.command === 'PART' &&
            m.params[0]?.toLowerCase() === oldName.toLowerCase() &&
            m.source?.nick?.toLowerCase() === nick.toLowerCase()
        );
        expect(parted, `${where}: a member of the registered old channel was parted at the deadline`).toBe(false);

        const modes = await channelModes(c, oldName);
        expect(modes, `${where}: the registered old channel was destroyed at the deadline`).not.toBeNull();
        expect(modes ?? '', `${where}: the old channel lost +R`).toMatch(/R/);
        expect(modes ?? '', `${where}: the cancelled tombstone still redirects (+L): "${modes}"`).not.toMatch(/L/);
      }

      // The members were shown the redirect going.
      const minusL = leafStayer.allParsedLines.some(
        (m) =>
          m.command === 'MODE' &&
          m.params[0]?.toLowerCase() === oldName.toLowerCase() &&
          /^-[a-zA-Z]*L/.test(m.params[1] ?? '')
      );
      expect(minusL, 'the leaf member never saw MODE -L when the tombstone was cancelled').toBe(true);
    } finally {
      // testadmin has max_owned=2: do not leave the registration behind.
      const first = await registrant.serviceCmd(X3_SERVICE, `UNREGISTER ${oldName}`, X3_TIMEOUT);
      const confirm = first.map((l) => l.match(/unregister\s+(\S+)\s+([0-9a-f]+)/i)).find((m) => m);
      if (confirm) await registrant.serviceCmd(X3_SERVICE, `UNREGISTER ${confirm[1]} ${confirm[2]}`, X3_TIMEOUT);
    }
  }, 240000);

  // ------------------------------------------------------------------
  it('sync 3: a channel that was +z before its relocation leaves no +z channel behind after the grace', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rsz');
    const newName = uniqueChannel('rszn');
    const sfx = uniqueId().slice(0, 5);

    const issuer = track(await connectClient(HUB, `rszi${sfx}`, [RENAME_CAP]));
    issuer.send(`JOIN ${oldName}`);
    await issuer.waitForJoin(oldName, undefined, 10000);
    const leafWatcher = track(await connectClient(LEAF, `rszw${sfx}`, null));

    // +z can only come from services: OpServ sets it (the admin account is
    // olevel 1000).  The channel stays unregistered, so RENAME needs no
    // services arbitration.
    const admin = track(await connectClient(HUB, `rsza${sfx}`, null));
    admin.send(`PRIVMSG AuthServ@x3.services :AUTH ${X3_ADMIN.account} ${X3_ADMIN.password}`);
    await settle(8000);
    await admin.serviceCmd(OPSERV, `MODE ${oldName} +z`, X3_TIMEOUT);
    await settle(1500);
    const before = await channelModes(issuer, oldName);
    expect(
      before ?? '',
      `bed precondition: ${OPSERV} MODE ${oldName} +z did not take (MODE reads "${before}")`
    ).toMatch(/z/);

    await renameOrThrow(issuer, oldName, newName, 'persist probe', 'sync 3');
    const renamedAt = Date.now();
    await settle(2000);
    // A tombstone now, on both servers: +z and +L.
    expect((await channelModes(leafWatcher, oldName)) ?? '', 'no tombstone on the leaf').toMatch(/L/);

    const remaining = GRACE_SECONDS * 1000 - (Date.now() - renamedAt);
    await settle(Math.max(remaining, 0) + 8000);

    // Dissolved and collected everywhere: before the fix the empty channel
    // stayed, +z, on every server, for good.
    expect(await channelModes(issuer, oldName), 'the old channel is still on the hub after its grace').toBeNull();
    expect(await channelModes(leafWatcher, oldName), 'the old channel is still on the leaf after its grace').toBeNull();
  }, 240000);

  // ------------------------------------------------------------------
  it('sync 4: a leaf that was split away during the relocation gets the tombstone at the netjoin and dissolves it at the hub\'s deadline (RUN_RESTART_TESTS=1)', async (ctx) => {
    if (!RUN_SPLIT || !leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rssp');
    const newName = uniqueChannel('rsspn');
    const sfx = uniqueId().slice(0, 5);

    const issuer = track(await connectClient(HUB, `rssi${sfx}`, [RENAME_CAP]));
    const leafNick = `rssl${sfx}`;
    const leafStayer = track(await connectClient(LEAF, leafNick, null));
    for (const c of [issuer, leafStayer]) {
      c.send(`JOIN ${oldName}`);
      await c.waitForJoin(oldName, undefined, 10000);
    }
    await settle(1500);

    // Split.  The relocation happens on the hub's side only; the leaf still
    // holds #old as an ordinary channel with its member in it.
    await splitLeaf(hubOper);
    await settle(3000);
    let renamedAt = 0;
    try {
      await renameOrThrow(issuer, oldName, newName, 'during the split', 'sync 4');
      renamedAt = Date.now();
      leafStayer.clearRawBuffer();
    } finally {
      // Netjoin, well inside the grace: the hub bursts "+z +L <new>" for the
      // old channel and announces the record after it.
      await healLeaf(hubOper);
    }
    const healedAfter = (Date.now() - renamedAt) / 1000;
    expect(healedAfter, 'the link came back too late for this case to mean anything').toBeLessThan(GRACE_SECONDS - 10);

    // The leaf's member, who was never told the channel moved, is told now
    // (the notice arrives with the netjoin, i.e. while healLeaf() was still
    // waiting for LINKS; waitForParsedLine() looks at what has arrived too).
    //
    // First bed run, 2026-11-11: this timed out and the leaf later logged
    // "no longer authenticates (+L was cleared)".  The leaf had the channel
    // "+z +L <new>" from the BURST and the record from the RT, but took a
    // channel for a tombstone only with a MODE_REDIRECT bit that a BURST's
    // +L never sets (nefarious 7561a8a2).
    const notice = await leafStayer
      .waitForParsedLine(
        (m) =>
          m.command === 'NOTICE' &&
          m.params[0]?.toLowerCase() === oldName.toLowerCase() &&
          new RegExp(`has moved to ${newName}`, 'i').test(m.trailing ?? ''),
        15000
      )
      .catch(() => null);
    expect(
      notice,
      'the leaf told its member nothing at the netjoin: it does not hold the old channel as a tombstone ' +
        '(no record from the RT, or a record its channel does not authenticate against)'
    ).not.toBeNull();
    expect((await channelModes(leafStayer, oldName)) ?? '', 'the leaf holds no tombstone after the netjoin').toMatch(/L/);
    // The hub holds the same tombstone, now with the leaf's member in it.
    expect((await channelModes(issuer, oldName)) ?? '', 'the hub holds no tombstone after the netjoin').toMatch(/L/);

    // ...and parted at the HUB's deadline: about 45 s after the relocation,
    // not 45 s after the netjoin, and not never.
    const part = await ownPartAfter(leafStayer, leafNick, oldName, renamedAt, (GRACE_SECONDS + 25) * 1000);
    console.log(`[sync 4] healed after ${healedAfter.toFixed(1)}s, leaf sweep ${part.elapsed.toFixed(1)}s after the relocation`);
    expect(part.reason).toMatch(new RegExp(`Channel has moved to ${newName}`, 'i'));
    expect(part.elapsed).toBeGreaterThan(GRACE_SECONDS * 0.85);
    expect(part.elapsed).toBeLessThan(GRACE_SECONDS * 1.4);

    // Gone on BOTH servers at that moment: the leaf parted its member, the hub
    // removed the same (remote) member from its copy without a word, and each
    // collected the channel.  A copy left on either side would keep the
    // member in a channel the other no longer has.
    await settle(1500);
    expect(await channelModes(leafStayer, oldName), 'the tombstone outlived its deadline on the leaf').toBeNull();
    expect(await channelModes(issuer, oldName), 'the tombstone outlived its deadline on the hub').toBeNull();
  }, 300000);

  // ------------------------------------------------------------------
  // Status preservation: live status, then part (nefarious 78d6b1aa..).
  // A member who follows takes the status it holds in the tombstone AT THAT
  // MOMENT and is parted from the tombstone; nothing is kept on any server.

  /** True when `client` was shown `nick` being given +o in `channel`. */
  function sawOp(client: X3Client, channel: string, nick: string): boolean {
    return client.allParsedLines.some(
      (m) =>
        m.command === 'MODE' &&
        m.params[0]?.toLowerCase() === channel.toLowerCase() &&
        /^\+[a-zA-Z]*o/.test(m.params[1] ?? '') &&
        m.params.slice(2).some((p) => p?.toLowerCase() === nick.toLowerCase())
    );
  }

  /** `nick`'s prefix in `channel`'s NAMES as `asker` sees it ('' for none, null when not listed). */
  async function prefixIn(asker: X3Client, channel: string, nick: string): Promise<string | null> {
    asker.clearRawBuffer();
    const from = asker.allParsedLines.length;
    asker.send(`NAMES ${channel}`);
    await asker.waitForNumeric('366', 10000);
    for (const m of asker.allParsedLines.slice(from)) {
      if (m.command !== '353') continue;
      for (const entry of (m.trailing ?? m.params[m.params.length - 1] ?? '').split(' ')) {
        const bare = entry.replace(/^[~&@%+]+/, '');
        if (bare.toLowerCase() === nick.toLowerCase()) return entry.slice(0, entry.length - bare.length);
      }
    }
    return null;
  }

  it('sync 5: deopped in the old channel after the relocation, a member follows without ops -- and leaves the old channel', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rsdo');
    const newName = uniqueChannel('rsdon');
    const sfx = uniqueId().slice(0, 5);

    // Three ops: the issuer; one who stays and does the deopping; the follower.
    const issuer = track(await connectClient(HUB, `rsoi${sfx}`, [RENAME_CAP]));
    const keeperNick = `rsok${sfx}`;
    const keeper = track(await connectClient(HUB, keeperNick, null));
    const followerNick = `rsof${sfx}`;
    const follower = track(await connectClient(LEAF, followerNick, null));
    for (const c of [issuer, keeper, follower]) {
      c.send(`JOIN ${oldName}`);
      await c.waitForJoin(oldName, undefined, 10000);
    }
    issuer.send(`MODE ${oldName} +oo ${keeperNick} ${followerNick}`);
    await settle(1500);

    await renameOrThrow(issuer, oldName, newName, 'status probe', 'sync 5');
    await settle(2000);

    // In the tombstone, after the relocation: the follower loses its op.
    keeper.send(`MODE ${oldName} -o ${followerNick}`);
    await settle(1500);
    expect(await prefixIn(keeper, oldName, followerNick), 'the deop in the tombstone did not take').toBe('');

    follower.clearRawBuffer();
    follower.send(`JOIN ${newName}`);
    await follower.waitForJoin(newName, followerNick, 15000);
    await settle(2500);

    // Before: opped from the relocation-time snapshot.  Now: what it holds.
    expect(sawOp(follower, newName, followerNick), 'the follower was opped from its status at relocation time').toBe(false);
    expect(await prefixIn(issuer, newName, followerNick), 'the hub lists the follower with status in the new channel').toBe('');
    // Parted from the tombstone, on both servers.
    expect(
      follower.allParsedLines.some(
        (m) =>
          m.command === 'PART' &&
          m.params[0]?.toLowerCase() === oldName.toLowerCase() &&
          m.source?.nick?.toLowerCase() === followerNick.toLowerCase()
      ),
      'the follower was not parted from the old channel'
    ).toBe(true);
    expect(await prefixIn(keeper, oldName, followerNick), 'the hub still lists the follower in the tombstone').toBeNull();
  }, 180000);

  it('sync 6: a status is carried over once -- deopped in the new channel, the follower comes back through the other server and gets nothing', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rson');
    const newName = uniqueChannel('rsonn');
    const sfx = uniqueId().slice(0, 5);

    const issuerNick = `rsni${sfx}`;
    const issuer = track(await connectClient(HUB, issuerNick, [RENAME_CAP]));
    const followerNick = `rsnf${sfx}`;
    const viaLeaf = track(await connectClient(LEAF, followerNick, null));
    for (const c of [issuer, viaLeaf]) {
      c.send(`JOIN ${oldName}`);
      await c.waitForJoin(oldName, undefined, 10000);
    }
    // The follower's JOIN was made on the other server: wait until the hub
    // shows it in the channel before opping it there, or the MODE names a
    // user who is not on the channel yet and does nothing (seen on the bed
    // with a relay in the path, 2026-11-11), and the case then fails for a
    // reason that has nothing to do with relocation.
    for (let i = 0; i < 20 && (await prefixIn(issuer, oldName, followerNick)) === null; i++) await settle(250);
    issuer.send(`MODE ${oldName} +o ${followerNick}`);
    await settle(1500);
    expect(await prefixIn(issuer, oldName, followerNick), 'setup: the follower was not opped in the old channel').toMatch(/@/);

    await renameOrThrow(issuer, oldName, newName, 'once only', 'sync 6');
    await settle(2000);

    // Follows through the LEAF: opped, and out of the tombstone.
    viaLeaf.clearRawBuffer();
    viaLeaf.send(`JOIN ${newName}`);
    await viaLeaf.waitForJoin(newName, followerNick, 15000);
    await settle(2500);
    expect(await prefixIn(issuer, newName, followerNick), 'the follower did not arrive with its op').toMatch(/@/);
    expect(await prefixIn(issuer, oldName, followerNick), 'the follower is still in the tombstone on the hub').toBeNull();

    // Deopped in the new channel; leaves; the connection goes.
    issuer.send(`MODE ${newName} -o ${followerNick}`);
    await settle(1500);
    viaLeaf.send(`PART ${newName}`);
    await settle(1000);
    viaLeaf.send('QUIT :back in a moment');
    viaLeaf.close();
    await settle(2500);

    // The same user -- same nick, same ident and host, no account: exactly
    // what a snapshot matched -- comes back through the HUB, whose own copy
    // of the snapshot was never consumed by the follow on the leaf.
    const viaHub = track(await connectClient(HUB, followerNick, null));
    viaHub.clearRawBuffer();
    viaHub.send(`JOIN ${newName}`);
    await viaHub.waitForJoin(newName, followerNick, 15000);
    await settle(2500);

    expect(sawOp(viaHub, newName, followerNick), 'opped again from another server\'s copy of the status').toBe(false);
    expect(await prefixIn(issuer, newName, followerNick)).toBe('');
  }, 180000);

  it('sync 7: a tombstone admits nobody -- a limit set on it by a remaining op does not stop the forward', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rscl');
    const newName = uniqueChannel('rscln');
    const sfx = uniqueId().slice(0, 5);

    const issuer = track(await connectClient(HUB, `rsci${sfx}`, [RENAME_CAP]));
    const keeperNick = `rsck${sfx}`;
    const keeper = track(await connectClient(HUB, keeperNick, null));
    for (const c of [issuer, keeper]) {
      c.send(`JOIN ${oldName}`);
      await c.waitForJoin(oldName, undefined, 10000);
    }
    issuer.send(`MODE ${oldName} +o ${keeperNick}`);
    await settle(1500);
    await renameOrThrow(issuer, oldName, newName, 'closed set', 'sync 7');
    await settle(2000);

    // The ordinary +L forwards only when the channel is "full".  With a
    // limit far above the member count, a JOIN of the old name used to land
    // IN the tombstone -- where the remaining op could op the newcomer, who
    // would then follow with ops.
    keeper.send(`MODE ${oldName} +l 500`);
    await settle(1500);

    for (const server of [HUB, LEAF]) {
      const strangerNick = `rscs${server === HUB ? 'h' : 'l'}${sfx}`;
      const stranger = track(await connectClient(server, strangerNick, null));
      stranger.clearRawBuffer();
      stranger.send(`JOIN ${oldName}`);
      const landed = await stranger.waitForParsedLine(
        (m) => m.command === 'JOIN' && m.source?.nick?.toLowerCase() === strangerNick.toLowerCase(),
        15000
      );
      expect(
        landed.params[0]?.toLowerCase(),
        `${server.name}: a stranger was admitted to the tombstone instead of being forwarded`
      ).toBe(newName.toLowerCase());
      await settle(1000);
      expect(await prefixIn(keeper, oldName, strangerNick), `${server.name}: the stranger is listed in the tombstone`).toBeNull();
    }
  }, 180000);

  it('sync 8: taking +L off a tombstone ends it at once and for good -- putting "+L <new>" back makes an ordinary redirect, not a tombstone', async (ctx) => {
    if (!leafUp) { ctx.skip(); return; }

    const oldName = uniqueChannel('rstg');
    const newName = uniqueChannel('rstgn');
    const sfx = uniqueId().slice(0, 5);

    const issuer = track(await connectClient(HUB, `rsgi${sfx}`, [RENAME_CAP]));
    const keeperNick = `rsgk${sfx}`;
    const keeper = track(await connectClient(HUB, keeperNick, null));
    const leafNick = `rsgl${sfx}`;
    const leafStayer = track(await connectClient(LEAF, leafNick, null));
    for (const c of [issuer, keeper, leafStayer]) {
      c.send(`JOIN ${oldName}`);
      await c.waitForJoin(oldName, undefined, 10000);
    }
    issuer.send(`MODE ${oldName} +o ${keeperNick}`);
    await settle(1500);
    await renameOrThrow(issuer, oldName, newName, 'toggle probe', 'sync 8');
    const renamedAt = Date.now();
    await settle(2000);

    // The remaining op takes the redirect off.  On BOTH servers the tombstone
    // is over there and then: no +L, and no +z either (the engine's flag).
    keeper.send(`MODE ${oldName} -L`);
    await settle(2000);
    for (const [where, c] of [['hub', keeper], ['leaf', leafStayer]] as const) {
      const modes = (await channelModes(c, oldName)) ?? '(gone)';
      expect(modes, `${where}: the channel still redirects after -L`).not.toMatch(/L/);
      expect(modes, `${where}: the cancelled tombstone kept +z ("${modes}")`).not.toMatch(/z/);
    }

    // An ordinary channel now: a stranger gets in, and is opped.
    const strangerNick = `rsgs${sfx}`;
    const stranger = track(await connectClient(LEAF, strangerNick, null));
    stranger.send(`JOIN ${oldName}`);
    await stranger.waitForJoin(oldName, strangerNick, 15000);
    keeper.send(`MODE ${oldName} +o ${strangerNick}`);
    await settle(1500);

    // "+L <new>" goes back on (OPMODE: a user's own +L may be feature-gated
    // on the bed).  Before, the record was still waiting for its deadline and
    // matched again: a live tombstone whose new member could follow with ops.
    hubOper.send(`OPMODE ${oldName} +L ${newName}`);
    await settle(2000);
    expect((await channelModes(keeper, oldName)) ?? '', 'bed precondition: OPMODE +L did not take').toMatch(/L/);

    stranger.clearRawBuffer();
    stranger.send(`JOIN ${newName}`);
    await stranger.waitForJoin(newName, strangerNick, 15000);
    await settle(2500);
    expect(sawOp(stranger, newName, strangerNick), 'a member who was never in the old channel followed with ops').toBe(false);
    expect(await prefixIn(issuer, newName, strangerNick)).toBe('');
    // Not parted from the old channel by following: it is no tombstone.
    expect(await prefixIn(keeper, oldName, strangerNick), 'the stranger was parted from an ordinary channel').not.toBeNull();

    // And nobody is swept at what was the deadline, on either server.
    const remaining = GRACE_SECONDS * 1000 - (Date.now() - renamedAt);
    await settle(Math.max(remaining, 0) + 8000);
    expect(await prefixIn(keeper, oldName, keeperNick), 'the hub swept a cancelled tombstone').not.toBeNull();
    expect(await prefixIn(leafStayer, oldName, leafNick), 'the leaf swept a cancelled tombstone').not.toBeNull();
  }, 240000);
  // A relay-only server (the master-branch backport in the stock slot): it
  // has no RENAME of its own, but its users sit in relocated channels like
  // anyone else's.  RELAY_SLOT_PORT is the slot's client port (6671 on the
  // bed); needs the slot built from the relay backport and linked.
  it('relay 1: users on a relay-only server are told, follow with their status, and are swept at the deadline (RELAY_SLOT_PORT)', async (ctx) => {
    const port = process.env.RELAY_SLOT_PORT;
    if (!port) { ctx.skip(); return; }
    const RELAY: ServerConfig = { host: HUB.host, port: parseInt(port, 10), name: 'relay' };

    const oldName = uniqueChannel('rsry');
    const newName = uniqueChannel('rsryn');
    const sfx = uniqueId().slice(0, 5);

    const issuer = track(await connectClient(HUB, `rsyi${sfx}`, [RENAME_CAP]));
    const stayerNick = `rsys${sfx}`;
    const stayer = track(await connectClient(RELAY, stayerNick, null));
    const followerNick = `rsyf${sfx}`;
    const follower = track(await connectClient(RELAY, followerNick, null));
    for (const c of [issuer, stayer, follower]) {
      c.send(`JOIN ${oldName}`);
      await c.waitForJoin(oldName, undefined, 10000);
    }
    for (const n of [stayerNick, followerNick])
      for (let i = 0; i < 20 && (await prefixIn(issuer, oldName, n)) === null; i++) await settle(250);
    issuer.send(`MODE ${oldName} +o ${followerNick}`);
    await settle(1500);
    expect(await prefixIn(issuer, oldName, followerNick), 'setup: the follower was not opped in the old channel').toMatch(/@/);

    stayer.clearRawBuffer();
    follower.clearRawBuffer();
    await renameOrThrow(issuer, oldName, newName, 'through the relay', 'relay 1');
    const renamedAt = Date.now();

    // The relay's own member is told the channel moved...
    const notice = await stayer.waitForParsedLine(
      (m) =>
        m.command === 'NOTICE' &&
        m.params[0]?.toLowerCase() === oldName.toLowerCase() &&
        new RegExp(`has moved to ${newName}`, 'i').test(m.trailing ?? ''),
      10000
    );
    expect(notice, 'the relay told its member nothing about the relocation').toBeDefined();
    // ...and the relay holds the tombstone.
    const tomb = (await channelModes(stayer, oldName)) ?? '';
    expect(tomb, 'the relay holds no tombstone').toMatch(/L/);
    expect(tomb, 'the relay holds no tombstone').toMatch(/z/);

    // A member on the relay follows: its current status goes with it, and it
    // leaves the old channel -- seen from the hub.
    follower.send(`JOIN ${newName}`);
    await follower.waitForJoin(newName, followerNick, 15000);
    const moved = await ownPartAfter(follower, followerNick, oldName, renamedAt, 10000);
    expect(moved.reason).toMatch(new RegExp(`Channel has moved to ${newName}`, 'i'));
    await settle(2000);
    expect(await prefixIn(issuer, newName, followerNick), 'the follower did not arrive opped, as the hub sees it').toMatch(/@/);

    // The one who stayed is parted by the relay at the hub's deadline.
    const part = await ownPartAfter(stayer, stayerNick, oldName, renamedAt, (GRACE_SECONDS + 25) * 1000);
    console.log(`[relay 1] relay swept its member ${part.elapsed.toFixed(1)}s after the relocation`);
    expect(part.reason).toMatch(new RegExp(`Channel has moved to ${newName}`, 'i'));
    expect(part.elapsed).toBeGreaterThan(GRACE_SECONDS * 0.85);
    expect(part.elapsed).toBeLessThan(GRACE_SECONDS * 1.4);

    await settle(1500);
    expect(await channelModes(stayer, oldName), 'the tombstone outlived its deadline on the relay').toBeNull();
  }, 180000);
});
