import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  X3Client,
  RawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  ircOper,
  uniqueChannel,
  uniqueId,
  getTestAccount,
  releaseTestAccount,
  waitForChannelMode,
  X3_ADMIN,
  type ServerConfig,
} from '../helpers/index.js';
import { createLeafOperClient } from '../helpers/webhook-post';

/**
 * Channel RENAME across servers (nefarious fix/rename-s2s, fixes 1 and 2)
 *
 *  1. Services arbitration from a server that is NOT the one X3 is linked
 *     to.  The requester sits on the SECOND server (the leaf); its server
 *     sends `AC <user> R <leafnumeric>.<n> <#chan> RENAME <new>` toward
 *     X3, the server in between relays it, X3 answers
 *     `AC <leafnumeric>.<n> A RENAME` (or `D RENAME :<reason>`), and the
 *     reply is relayed back by the numeric in the cookie.  Before the fix
 *     the hop in between read the query as an account stamp and the
 *     requester got "Services response timeout" after 10 s.
 *  2. RENAME refuses local (&) channels on either side and holds the new
 *     name to what JOIN accepts (no comma, no control character, ...).
 *
 * WRITTEN WITHOUT A BED RUN.  This file was authored against the code, not
 * executed: it needs both ircd images rebuilt from fix/rename-s2s.  Treat a
 * first failure as "the test may be wrong" before "the server is wrong".
 *
 * BED FACTS IT RELIES ON (same as channel-rename-services.test.ts, whose
 * header explains each):
 *  - the channel service bot's nick is **X3**, not ChanServ, so the
 *    x3-client.ts ChanServ helpers are not used here;
 *  - testadmin (X3_ADMIN) may own two channels; this file holds at most
 *    one and unregisters what it finds in beforeAll/afterAll.  It shares
 *    that account with channel-rename-services.test.ts: never run the two
 *    at once (one vitest process at a time anyway, the account pool is
 *    per process);
 *  - the bed sets RENAME_CONSENT TRUE (relocation mode): only the issuer
 *    is moved to the new name.  Cases 1 and 2 are written to hold in both
 *    modes -- they assert on the issuer, on a client that JOINS the new
 *    name afterwards, and on X3's registration, never on what became of
 *    the old name or of the other members;
 *  - LOCAL_CHANNELS is FALSE in the bed confs (a `JOIN &x` gets no
 *    answer).  Cases 3 and 5 turn it on for the run, on both servers, as
 *    an oper, and put it back in afterAll.
 *
 * TOPOLOGY GUARD.  RENAME refuses every rename -- registered or not --
 * while a server that is neither IRCv3-aware nor rename-capable is linked
 * (`FAIL RENAME CANNOT_RENAME <chan> :A linked server does not support
 * channel rename`, m_rename.c rename_legacy_blocker()).  Which servers are
 * linked is a property of the bed at the moment the file runs (the stock
 * legacy slot is often linked, with X3 behind it), and vitest's skipIf is
 * evaluated at module load, so the guard is detected at RUN time, exactly
 * as channel-rename-services.test.ts does it: case 1 probes with a plain
 * unregistered rename first, sets `legacyBlocked`, and cases 1 and 2 then
 * log a skip and return instead of asserting on an arbitration they never
 * reached.
 *
 * Cases 3, 4 and 5 are NOT guarded by that flag, on purpose: the name
 * checks run BEFORE the topology guard in m_rename(), so a fixed server
 * answers them with the name's own refusal whatever is linked.  If one of
 * them comes back with the "linked server" text instead, the image under
 * test predates the fix; the assertion message says so.
 *
 * SECOND SERVER.  Every case needs the leaf (SECONDARY_SERVER: IRC_HOST2 /
 * IRC_PORT2, else the linked bed's defaults).  When it does not accept
 * connections the cases log a skip.
 */

const X3_SERVICE = 'X3';
const X3_TIMEOUT = 15000;
const RENAME_WAIT = 15000; // the server-side AC round trip times out at 10 s

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const LEGACY_TEXT = /linked server/i;

let leafUp = false;
let legacyBlocked = false;

async function connectRenameClient(server: ServerConfig, nick: string): Promise<X3Client> {
  const client = new X3Client();
  await client.connect(server.host, server.port);
  await client.capLs();
  await client.capReq(['draft/channel-rename', 'standard-replies']);
  client.capEnd();
  client.register(nick);
  await client.waitForNumeric('001', 15000);
  // Let post-001 welcome traffic (host-hiding NOTICE/MODE, PM-history notice) settle.
  await sleep(1000);
  client.clearRawBuffer();
  return client;
}

/** `GET <feature>` from `op`: the value its 284 reports ('' when none came). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const line = await op
    .waitForLine(new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000)
    .catch(() => '');
  return /: (\S+)\s*$/.exec(line)?.[1] ?? '';
}

/** `SET <feature> <value>` from `op`, then `GET` until it reads `value` (10 s); throws otherwise. */
async function setFeature(op: RawSocketClient, name: string, value: string): Promise<void> {
  op.send(`SET ${name} ${value}`);
  for (let i = 0; i < 10; i++) {
    if ((await getFeature(op, name)).toUpperCase() === value.toUpperCase()) return;
    await sleep(1000);
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

/** Register a channel via X3 (bot nick X3, not ChanServ). */
async function registerChannelX3(
  client: X3Client,
  channel: string
): Promise<{ success: boolean; lines: string[] }> {
  client.clearRawBuffer();
  client.send(`PRIVMSG ${X3_SERVICE} :REGISTER ${channel}`);

  const lines: string[] = [];
  let success = false;
  const start = Date.now();

  while (Date.now() - start < X3_TIMEOUT) {
    try {
      const line = await client.waitForLine(
        new RegExp(`${X3_SERVICE}.*(JOIN|NOTICE)`, 'i'),
        Math.min(3000, X3_TIMEOUT - (Date.now() - start))
      );

      if (line.includes(X3_SERVICE) && / JOIN /.test(line)) {
        success = true;
        lines.push(line);
        break;
      }

      if (line.includes(X3_SERVICE) && /NOTICE/.test(line)) {
        lines.push(line);
        const lower = line.toLowerCase();
        if (
          lower.includes('already registered') ||
          lower.includes('must be opped') ||
          lower.includes('not authenticated') ||
          lower.includes('access denied') ||
          lower.includes('illegal channel') ||
          lower.includes('only network staff')
        ) {
          break;
        }
        if (lower.includes('register')) {
          success = true;
          break;
        }
      }
    } catch {
      break;
    }
  }

  return { success, lines };
}

/** Unregister a channel via X3, handling the two-step confirmation code flow. */
async function unregisterChannelX3(client: X3Client, channel: string): Promise<void> {
  const lines1 = await client.serviceCmd(X3_SERVICE, `UNREGISTER ${channel}`, X3_TIMEOUT);
  // "...you must use 'unregister #chan CODE'." -- the code is hex; match only
  // hex so the closing quote and period are not swallowed into it.
  const confirmLine = lines1.find((l) => /unregister\s+\S+\s+[0-9a-f]+/i.test(l));
  if (!confirmLine) return;
  const m = confirmLine.match(/unregister\s+(\S+)\s+([0-9a-f]+)/i);
  if (!m) return;
  await client.serviceCmd(X3_SERVICE, `UNREGISTER ${m[1]} ${m[2]}`, X3_TIMEOUT);
}

/** Unregister every channel the logged-in account owns (a crashed run's leftovers). */
async function cleanupOwnedChannels(client: X3Client): Promise<void> {
  const lines = await client.serviceCmd('AuthServ', 'ACCOUNTINFO', X3_TIMEOUT);
  const chanLine = lines.find((l) => /Channel\(s\):/i.test(l));
  if (!chanLine) return;
  const owned = [...chanLine.matchAll(/Owner:(#\S+)/gi)].map((m) => m[1]);
  for (const chan of owned) {
    try {
      await unregisterChannelX3(client, chan);
    } catch {
      // best-effort
    }
  }
}

interface RenameOutcome {
  outcome: 'success' | 'fail';
  code?: string;
  description?: string;
}

/** Send RENAME and wait for the RENAME message (success) or a FAIL RENAME. */
async function attemptRename(
  client: X3Client,
  oldName: string,
  newName: string,
  reason: string
): Promise<RenameOutcome> {
  client.clearRawBuffer();
  client.send(`RENAME ${oldName} ${newName} :${reason}`);
  const msg = await client.waitForParsedLine(
    (m) => m.command === 'RENAME' || (m.command === 'FAIL' && m.params[0]?.toUpperCase() === 'RENAME'),
    RENAME_WAIT
  );
  if (msg.command === 'RENAME') return { outcome: 'success' };
  return { outcome: 'fail', code: msg.params[1], description: msg.trailing };
}

/** NAMES `chan` as `c` sees it: the member nicks (status prefixes stripped), lower case. */
async function names(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine((m) => m.command === '366', 10_000);
  return c.allParsedLines
    .slice(mark)
    .filter((m) => m.command === '353')
    .flatMap((m) => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .map((n) => n.replace(/^[@%+~&!]+/, '').toLowerCase());
}

/** Whether `c`'s own nick is opped in `chan`, by NAMES. */
async function isOppedIn(c: RawSocketClient, chan: string, nick: string): Promise<boolean> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(`NAMES ${chan}`);
  await c.waitForParsedLine((m) => m.command === '366', 10_000);
  return c.allParsedLines
    .slice(mark)
    .filter((m) => m.command === '353')
    .flatMap((m) => (m.params[m.params.length - 1] ?? '').split(' ').filter(Boolean))
    .some((n) => n.toLowerCase() === `@${nick.toLowerCase()}`);
}

/**
 * Assert that a RENAME was refused for what its NAMES are.  A refusal with
 * the topology guard's text means the name checks did not run first: the
 * image under test predates the fix.
 */
function expectNameRefusal(result: RenameOutcome, what: string, text: RegExp): void {
  expect(result.outcome, `${what}: the rename was accepted`).toBe('fail');
  expect(result.code, `${what}: ${result.code} ${result.description}`).toBe('CANNOT_RENAME');
  expect(
    LEGACY_TEXT.test(result.description ?? ''),
    `${what}: refused with the legacy-topology text ("${result.description}") instead of the ` +
      `name's own refusal -- the name checks run before the topology guard in a fixed server, ` +
      `so the image under test predates fix/rename-s2s`
  ).toBe(false);
  expect(result.description ?? '', what).toMatch(text);
}

/**
 * Wait until the server this client is on shows `letter` in the channel's
 * modes (RPL_CHANNELMODEIS).  The registered marker +R is set by X3 with a
 * MODE that reaches the second server a moment after X3's "registered"
 * notice can be read on it; a RENAME sent before it lands is an
 * unregistered rename there -- no services query at all -- and proves
 * nothing about the relay.  (First bed run, 2026-11-11: exactly that.)
 */
async function waitForChanModeLetter(
  client: RawSocketClient,
  channel: string,
  letter: string,
  timeoutMs = 10000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    client.clearRawBuffer();
    client.send(`MODE ${channel}`);
    const reply = await client.waitForNumeric('324', 3000).catch(() => null);
    const modes = reply?.params?.[2] ?? '';
    if (modes.includes(letter)) return true;
    await sleep(300);
  }
  return false;
}

describe('Channel RENAME across servers (services arbitration relay, name rules)', () => {
  const clients: RawSocketClient[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  // Case 1/2 state: testadmin, connected to the SECOND server.
  let owner: X3Client | undefined;
  let ownerNick = '';
  let mainChannelOriginal = '';
  let mainChannelCurrent = '';
  let ownerRegistered = false;
  let nonOwnerAccount: string | undefined;

  // LOCAL_CHANNELS as found, per server ('' = never read, nothing to restore).
  let localWasHub = '';
  let localWasLeaf = '';
  let localOn = false;

  beforeAll(async () => {
    leafUp = await isSecondaryServerAvailable();
    if (!leafUp) {
      console.log(
        `[channel-rename-crossserver] the second server (${SECONDARY_SERVER.host}:` +
          `${SECONDARY_SERVER.port}) does not accept connections -- every case will skip.`
      );
      return;
    }

    // Local channels on, both servers, for cases 3 and 5.  A failure here
    // is not fatal for the other cases; those two check `localOn`.
    try {
      const hubOp = await ircOper();
      try {
        localWasHub = await getFeature(hubOp, 'LOCAL_CHANNELS');
        await setFeature(hubOp, 'LOCAL_CHANNELS', 'TRUE');
      } finally {
        try { hubOp.send('QUIT'); hubOp.close(); } catch { /* gone */ }
      }
      const leafOp = await createLeafOperClient(SECONDARY_SERVER.host, SECONDARY_SERVER.port);
      try {
        localWasLeaf = await getFeature(leafOp, 'LOCAL_CHANNELS');
        await setFeature(leafOp, 'LOCAL_CHANNELS', 'TRUE');
      } finally {
        try { leafOp.send('QUIT'); leafOp.close(); } catch { /* gone */ }
      }
      localOn = true;
    } catch (err) {
      console.warn(`could not turn LOCAL_CHANNELS on: ${(err as Error).message}`);
    }
  }, 90_000);

  afterAll(async () => {
    if (owner) {
      await cleanupOwnedChannels(owner).catch(() => {});
    }
    if (nonOwnerAccount) {
      releaseTestAccount(nonOwnerAccount);
    }
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        // ignore
      }
    }

    // Put LOCAL_CHANNELS back where it was, on each server it was read on.
    if (localWasHub) {
      try {
        const hubOp = await ircOper();
        try {
          await setFeature(hubOp, 'LOCAL_CHANNELS', localWasHub);
        } finally {
          try { hubOp.send('QUIT'); hubOp.close(); } catch { /* gone */ }
        }
      } catch (err) {
        console.warn(`could not restore LOCAL_CHANNELS on the hub (${localWasHub}): ${(err as Error).message}`);
      }
    }
    if (localWasLeaf) {
      try {
        const leafOp = await createLeafOperClient(SECONDARY_SERVER.host, SECONDARY_SERVER.port);
        try {
          await setFeature(leafOp, 'LOCAL_CHANNELS', localWasLeaf);
        } finally {
          try { leafOp.send('QUIT'); leafOp.close(); } catch { /* gone */ }
        }
      } catch (err) {
        console.warn(`could not restore LOCAL_CHANNELS on the leaf (${localWasLeaf}): ${(err as Error).message}`);
      }
    }
  }, 90_000);

  it('case 1: the owner, on the second server, renames a registered channel; approved and applied on both servers', async () => {
    if (!leafUp) {
      console.log('[skip] case 1: no second server');
      return;
    }

    ownerNick = `rxowner${uniqueId().slice(0, 5)}`;
    owner = track(await connectRenameClient(SECONDARY_SERVER, ownerNick));

    // Topology probe: an unregistered rename, which never involves
    // services.  Refused with the guard's text => nothing below can run.
    {
      const probeOld = uniqueChannel('rxprobe');
      const probeNew = uniqueChannel('rxprobe2');
      owner.send(`JOIN ${probeOld}`);
      await owner.waitForJoin(probeOld);
      await sleep(300);
      const probe = await attemptRename(owner, probeOld, probeNew, 'topology probe');
      if (probe.outcome === 'fail' && probe.code === 'CANNOT_RENAME' && LEGACY_TEXT.test(probe.description ?? '')) {
        legacyBlocked = true;
        console.log(
          '[channel-rename-crossserver] topology guard fired on the probe RENAME (a server that is ' +
            'neither IRCv3-aware nor rename-capable is linked) -- cases 1 and 2 skip; they need a bed ' +
            'with no such server linked and X3 linked to a fork server.'
        );
        owner.send(`PART ${probeOld}`);
        return;
      }
      expect(probe.outcome, `probe RENAME failed: ${probe.code} ${probe.description}`).toBe('success');
      owner.send(`PART ${probeNew}`);
      await sleep(300);
    }

    const authResult = await owner.auth(X3_ADMIN.account, X3_ADMIN.password, 20000);
    if (!authResult.success) {
      const check = await owner.checkAuth(15000);
      if (!check.authenticated) {
        throw new Error(
          `testadmin AUTH failed on the second server: ${authResult.error ?? 'no response'} ` +
            '(is the leaf linked, and X3 reachable from it?)'
        );
      }
    }
    await cleanupOwnedChannels(owner);

    mainChannelOriginal = uniqueChannel('rxsvc');
    mainChannelCurrent = mainChannelOriginal;

    owner.send(`JOIN ${mainChannelOriginal}`);
    await owner.waitForJoin(mainChannelOriginal);
    await sleep(500);

    const reg = await registerChannelX3(owner, mainChannelOriginal);
    expect(reg.success, `REGISTER ${mainChannelOriginal} failed: ${JSON.stringify(reg.lines)}`).toBe(true);
    ownerRegistered = true;
    expect(
      await waitForChanModeLetter(owner, mainChannelOriginal, 'R'),
      `${mainChannelOriginal} never showed +R on the second server -- without it the rename is not arbitrated`
    ).toBe(true);

    const newName = uniqueChannel('rxsvc2');
    const result = await attemptRename(owner, mainChannelOriginal, newName, 'cross-server rename');

    // "Services response timeout" here is the defect this file is for: the
    // query or the reply was not relayed between the leaf and X3's uplink.
    expect(
      result.outcome,
      `RENAME from the second server failed: ${result.code} ${result.description}`
    ).toBe('success');
    mainChannelCurrent = newName;

    await sleep(1500);

    // On the issuing (second) server: the owner is in the new name.
    expect(await names(owner, newName), `${ownerNick} in ${newName} on the second server`).toContain(
      ownerNick.toLowerCase()
    );

    // On the FIRST server: a client that joins the new name finds the
    // owner there, and is not made its operator (the channel already
    // exists there -- the rename arrived).
    const witnessNick = `rxwit${uniqueId().slice(0, 5)}`;
    const witness = track(await connectRenameClient(PRIMARY_SERVER, witnessNick));
    witness.send(`JOIN ${newName}`);
    await witness.waitForJoin(newName, witnessNick, 10000);
    await sleep(500);
    expect(await names(witness, newName), `${ownerNick} in ${newName} on the first server`).toContain(
      ownerNick.toLowerCase()
    );
    expect(
      await isOppedIn(witness, newName, witnessNick),
      `${witnessNick} was opped on joining ${newName} on the first server: the channel did not exist there`
    ).toBe(false);

    // Services followed: the registration is under the new name.
    const infoNew = await owner.serviceCmd(X3_SERVICE, `INFO ${newName}`, X3_TIMEOUT);
    expect(infoNew.some((l) => /registered/i.test(l) && !/not registered/i.test(l))).toBe(true);
    const access = await owner.serviceCmd(X3_SERVICE, `ACCESS ${newName} *${X3_ADMIN.account}`, X3_TIMEOUT);
    expect(access.some((l) => /owner/i.test(l))).toBe(true);
  }, 120000);

  it("case 2: a non-owner op on the second server is denied with X3's reason", async () => {
    if (!leafUp || legacyBlocked || !owner || !ownerRegistered) {
      console.log('[skip] case 2: no second server, topology-blocked, or case 1 registered no channel');
      return;
    }

    const acct = await getTestAccount();
    nonOwnerAccount = acct.account;
    const nonOwnerNick = `rxnonown${uniqueId().slice(0, 5)}`;
    const nonOwner = track(await connectRenameClient(SECONDARY_SERVER, nonOwnerNick));

    const authResult = await nonOwner.auth(acct.account, acct.password, 20000);
    if (!authResult.success) {
      const check = await nonOwner.checkAuth(15000);
      expect(check.authenticated, `pool account ${acct.account} failed to auth`).toBe(true);
    }

    const addResult = await owner.serviceCmd(
      X3_SERVICE,
      `ADDUSER ${mainChannelCurrent} *${acct.account} 200`,
      X3_TIMEOUT
    );
    expect(
      addResult.some((l) => /added|access|user list/i.test(l)),
      `ADDUSER failed: ${JSON.stringify(addResult)}`
    ).toBe(true);

    nonOwner.send(`JOIN ${mainChannelCurrent}`);
    await nonOwner.waitForJoin(mainChannelCurrent);

    // Op explicitly: RENAME needs chanop, and the check under test is
    // services' owner-only rule, not ERR_CHANOPRIVSNEEDED.
    owner.send(`PRIVMSG ${X3_SERVICE} :OP ${mainChannelCurrent} ${nonOwnerNick}`);
    const opped = await waitForChannelMode(nonOwner, mainChannelCurrent, nonOwnerNick, '@', 10000);
    expect(opped, 'non-owner never got opped -- cannot exercise the RENAME permission check').toBe(true);

    // The renamed channel must be +R HERE, on the second server, or its
    // server does not ask services and the rename just happens.
    expect(
      await waitForChanModeLetter(nonOwner, mainChannelCurrent, 'R'),
      `${mainChannelCurrent} is not +R on the second server after the rename`
    ).toBe(true);

    const target = uniqueChannel('rxperm');
    const result = await attemptRename(nonOwner, mainChannelCurrent, target, 'not the owner');

    expect(result.outcome).toBe('fail');
    expect(result.code).toBe('CANNOT_RENAME');
    // X3's own words (chanserv_rename_allowed), carried back across the
    // relay -- not the origin's "Services response timeout".
    expect(result.description ?? '').not.toMatch(/timeout/i);
    expect(result.description ?? '').toMatch(/you must be the channel owner/i);

    // The denied requester keeps its account (the query was never read as
    // an account stamp on the way).
    nonOwner.clearRawBuffer();
    nonOwner.send(`WHOIS ${nonOwnerNick}`);
    const acctReply = await nonOwner.waitForNumeric('330', 5000);
    expect(acctReply.params[2]?.toLowerCase()).toBe(acct.account.toLowerCase());
  }, 90000);

  it('case 3: RENAME &local #x and RENAME #x &local are refused', async () => {
    if (!leafUp) {
      console.log('[skip] case 3: no second server');
      return;
    }
    if (!localOn) {
      console.log('[skip] case 3: LOCAL_CHANNELS could not be turned on, so no local channel can exist');
      return;
    }

    const nick = `rxloc${uniqueId().slice(0, 5)}`;
    const user = track(await connectRenameClient(SECONDARY_SERVER, nick));

    const local = `&rxloc${uniqueId().slice(0, 6)}`;
    const global = uniqueChannel('rxglob');
    user.send(`JOIN ${local}`);
    await user.waitForJoin(local, nick, 10000);
    user.send(`JOIN ${global}`);
    await user.waitForJoin(global, nick, 10000);
    await sleep(300);

    const fromLocal = await attemptRename(user, local, uniqueChannel('rxout'), 'local to global');
    expectNameRefusal(fromLocal, `RENAME ${local} #x`, /local channels cannot be renamed/i);

    const toLocal = await attemptRename(user, global, `&rxin${uniqueId().slice(0, 6)}`, 'global to local');
    expectNameRefusal(toLocal, `RENAME ${global} &x`, /local channel name/i);

    // Both channels are where they were.
    expect(await names(user, local)).toContain(nick.toLowerCase());
    expect(await names(user, global)).toContain(nick.toLowerCase());
  }, 60000);

  it('case 4: RENAME #a #a,b and a new name with a control character are refused', async () => {
    if (!leafUp) {
      console.log('[skip] case 4: no second server');
      return;
    }

    const nick = `rxbad${uniqueId().slice(0, 5)}`;
    const user = track(await connectRenameClient(SECONDARY_SERVER, nick));

    const chan = uniqueChannel('rxa');
    user.send(`JOIN ${chan}`);
    await user.waitForJoin(chan, nick, 10000);
    await sleep(300);

    const comma = await attemptRename(user, chan, `${chan},b`, 'comma');
    expectNameRefusal(comma, `RENAME ${chan} ${chan},b`, /character that is not allowed/i);

    // BEL (0x07): a control character that reaches the server inside a
    // parameter (unlike NUL, CR and LF).
    const bel = await attemptRename(user, chan, `${chan}\x07x`, 'control character');
    expectNameRefusal(bel, `RENAME ${chan} ${chan}<BEL>x`, /character that is not allowed/i);

    // Still there under its own name, and nothing was created.
    expect(await names(user, chan)).toContain(nick.toLowerCase());
  }, 60000);

  it("case 5: a user cannot rename a local channel into another server's namespace", async () => {
    if (!leafUp) {
      console.log('[skip] case 5: no second server');
      return;
    }
    if (!localOn) {
      console.log('[skip] case 5: LOCAL_CHANNELS could not be turned on, so no local channel can exist');
      return;
    }

    // The same local name on each server: two unrelated channels.
    const local = `&rxops${uniqueId().slice(0, 6)}`;
    const leak = uniqueChannel('rxleak');

    const hubNick = `rxhub${uniqueId().slice(0, 5)}`;
    const leafNick = `rxleaf${uniqueId().slice(0, 5)}`;
    const onHub = track(await connectRenameClient(PRIMARY_SERVER, hubNick));
    const onLeaf = track(await connectRenameClient(SECONDARY_SERVER, leafNick));

    onHub.send(`JOIN ${local}`);
    await onHub.waitForJoin(local, hubNick, 10000);
    onLeaf.send(`JOIN ${local}`);
    await onLeaf.waitForJoin(local, leafNick, 10000);
    await sleep(500);

    // Two channels, not one: neither sees the other.
    expect(await names(onHub, local)).toEqual([hubNick.toLowerCase()]);
    expect(await names(onLeaf, local)).toEqual([leafNick.toLowerCase()]);

    // The leaf's user tries to take its &ops global.  Before the fix this
    // succeeded and the RN renamed the HUB's unrelated channel of the same
    // name on its way through the network.
    const result = await attemptRename(onLeaf, local, leak, 'leak');
    expectNameRefusal(result, `RENAME ${local} ${leak}`, /local channels cannot be renamed/i);

    await sleep(1500);

    // The hub's own local channel is untouched, and its member was told
    // nothing about any rename.
    expect(await names(onHub, local)).toEqual([hubNick.toLowerCase()]);
    expect(
      onHub.allParsedLines.some((m) => m.command === 'RENAME' || (m.command === 'PART' && m.params[0] === local)),
      `${hubNick} on the first server saw its ${local} renamed or parted`
    ).toBe(false);

    // And the global name does not exist on the hub: whoever joins it
    // there creates it (and is opped).
    const probeNick = `rxprb${uniqueId().slice(0, 5)}`;
    const probe = track(await connectRenameClient(PRIMARY_SERVER, probeNick));
    probe.send(`JOIN ${leak}`);
    await probe.waitForJoin(leak, probeNick, 10000);
    await sleep(300);
    expect(await names(probe, leak)).toEqual([probeNick.toLowerCase()]);
    expect(await isOppedIn(probe, leak, probeNick), `${leak} already existed on the first server`).toBe(true);
  }, 90000);
});
