import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  disconnectAbruptly,
  isSecondaryServerAvailable,
  createOperClient,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  SLOT_NAME,
  SLOT,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  whoisServer,
  x3Numnick,
  closedOrKilled,
  runCheck,
  linkPresent,
  waitLink,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A ghost rebind tells legacy links the new numeric (audit 1.1).
 *
 * Prod shape: F1 (the hub) and F2 (the leaf) link directly; L (the stock
 * legacy slot, X3 behind it) hangs off the hub. A is live on the hub
 * (hold on, member of #c); B attaches on the leaf under the same
 * account/nick, landing as an alias of A's session.
 *
 * During a leaf split, the hub loses sight of B (its home link is gone)
 * and the leaf loses sight of A (same reason), so the leaf promotes B to
 * be its local primary. A's own socket then drops abruptly; with no
 * local alias left to promote into, the hub holds the session instead of
 * destroying it -- A becomes a held ghost, still carrying its original
 * numeric, which L and X3 still know by N.
 *
 * At the relink the leaf bursts B (now a primary) with a ,S<sessid>
 * compact tag; the hub's rebind recognizes the session and reuses the
 * ghost's Client struct to represent B, wire-invisible to every peer
 * except the one BX P this fix sends to legacy links so they (and X3
 * behind them) swap the numeric in place instead of dropping the user's
 * next lines under an unknown numeric and KILLing them on their next
 * nick change (audit 1.1, "Unknown numeric nick").
 *
 * (The hub's own burst toward the leaf still carries an N for A at the
 * ghost's pre-rebind numeric; the leaf already has B under the same nick
 * at an equal TS, and the classic P10 tie-break -- lower numeric wins --
 * happens to leave B alone on this bed. Per R5, that outcome depends on
 * numeric order and is only made state-based in Task 6, which reruns
 * this test.)
 *
 * Needs the prod graph (hub + leaf + slot). When the slot or the leaf is
 * down the case is reported SKIPPED at run time (ctx.skip(), not
 * describe.skipIf, which is decided at module load).
 *
 * The prod graph has exactly two fork servers. The bed's multi profile
 * also links hub2 (the crdt-mesh tree's hub, IRCv3-aware) to the hub.
 * The rebind is deliberately wire-invisible to aware peers too -- the
 * hub's m_nick.c returns before the normal N-forward once the rebind
 * succeeds, same as the legacy-only BX P path -- so hub2 never learns
 * B's numeric at all and KILLs it with "Unknown numeric nick" on the
 * post-rebind NICK (confirmed: without the drop, the case fails there).
 * That is a bed artifact from a third, independently-addressed fork
 * peer, not a defect in this fix, so the case takes hub2 off the hub
 * while it runs (hub2 retries its autoconnect only every 5 minutes) and
 * links it back afterwards.
 */
const HUB2_NAME = 'hub2.fractalrealities.net';

/** SQUIT hub2 from the hub when it is linked; true when it was. */
async function dropHub2(oper: RawSocketClient): Promise<boolean> {
  if ((await linkPresent(oper, HUB2_NAME, 5000)) !== true) return false;
  oper.send(`SQUIT ${HUB2_NAME} :prod graph for this case`);
  expect(await waitLink(oper, HUB2_NAME, false, 15_000), 'hub2 left the hub').toBe(true);
  return true;
}

/**
 * LUSERS 255 (RPL_LUSERME, "I have N clients" -- UserStats.local_clients,
 * live local sockets only) and 265 (RPL_CURRENT_LOCAL, "Current local
 * users" -- UserStats.local_announced_clients, local N-announced
 * identities including held ghosts) from `oper`'s own hub connection.
 */
async function hubLusers(oper: RawSocketClient): Promise<{ localClients: number; localAnnounced: number }> {
  oper.clearRawBuffer();
  const start = oper.allLines.length;
  oper.send('LUSERS');
  await oper.waitForLine(/ 265 /, 8000);
  await sleep(150);
  let localClients = -1;
  let localAnnounced = -1;
  for (const line of oper.allLines.slice(start)) {
    const m255 = / 255 \S+ :I have (\d+) clients/.exec(line);
    if (m255) localClients = parseInt(m255[1], 10);
    const m265 = / 265 \S+ :Current local users: (\d+) /.exec(line);
    if (m265) localAnnounced = parseInt(m265[1], 10);
  }
  return { localClients, localAnnounced };
}

describe('bouncer: a ghost rebind tells legacy links the new numeric', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  let hub2WasLinked = false;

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
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // The split must never leave the leaf (or the slot and X3) off the bed,
    // nor hub2 when the case took it off.
    await restoreLinks(hub2WasLinked ? [LEAF_NAME, SLOT_NAME, HUB2_NAME] : [LEAF_NAME, SLOT_NAME]);
    hub2WasLinked = false;
  });

  it('after a rebind the slot and X3 follow the user to the leaf numeric', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;

    const nick = uniqueNick('rb');
    const nick2 = uniqueNick('rb2');
    const chan = uniqueChannel('w3rb');
    const { host: leafHost, port: leafPort } = leafAddress();

    const hubOper = await ircOper();
    clients.push(hubOper);
    hub2WasLinked = await dropHub2(hubOper);
    // An oper on the slot: WHOIS shows a non-oper "*.network" for the server.
    const slotObs = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotObs);
    slotObs.send(`JOIN ${chan}`);
    await slotObs.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);

    // Baseline hub counters before A ever connects: the hub-local sockets
    // at this point are hubOper and the suite's long-lived helpers -- the
    // cookie observer ("cookiebot", connected at setup) and, once a pool
    // account has been released in this process, the pool's cleanup client
    // ("poolcln", opened at the first release and kept) -- none of which
    // connects or leaves while the case runs. After the whole scenario
    // settles (the ghost rebound to represent B, who is
    // remote on the leaf), A's account has no footprint back on the hub
    // either -- so both counters must return to exactly this baseline
    // (C1, Ruling W3-T4-a: the rebind used to steal an extra local_clients
    // decrement from here, and used to leak a local_announced_clients
    // count by never releasing it).
    const lusersBefore = await hubLusers(hubOper);

    // A on the hub: hold on, joins #c, so the slot observer sees it.
    const a = await createSaslBouncerClient(account, password, { nick });
    bouncers.push(a.client);
    expect(await bouncerEnableHold(a.client)).toBe(true);
    a.client.send(`JOIN ${chan}`);
    await slotObs.waitForLine(
      new RegExp(`^(?:@\\S+ )?:${reEscape(nick)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), 8000);

    // B attaches on the leaf: same account, same nick -> lands as an alias.
    const b = await createSaslBouncerClient(account, password, {
      nick, host: leafHost, port: leafPort,
    });
    bouncers.push(b.client);
    await sleep(1500); // settle: BX C broadcasts the alias, channel union syncs

    const leafOper = await createLeafOperClient(leafHost, leafPort);
    clients.push(leafOper);

    let ghostNum = '';
    let bNum = '';
    let bMark = 0;
    let sinceIso = '';

    await acrossASplit(hubOper, LEAF_NAME, async () => {
      // Split the leaf: it loses A (home link gone) and promotes B.
      // A drops abruptly: no local alias remains, so the hub holds instead
      // of destroying the session.
      disconnectAbruptly(a.client);
      await sleep(2000);
      ghostNum = (await runCheck(hubOper, nick)).primary?.numeric ?? '';
      expect(ghostNum, 'the hub holds a ghost for the account').toMatch(/^[A-Za-z0-9[\]]{5}$/);
      // hub2 may have autoconnected back meanwhile: the rebind runs without it.
      if (hub2WasLinked) await dropHub2(hubOper);
      bMark = b.client.allParsedLines.length;
      sinceIso = new Date().toISOString();
    });                   // relink: the hub rebinds its ghost to B's numeric (sessid match)
    await sleep(5000);

    bNum = (await runCheck(leafOper, nick)).primary?.numeric ?? '';
    expect(bNum, "B is the leaf session's primary after promotion").toMatch(/^[A-Za-z0-9[\]]{5}$/);

    // Same stable set of hub-local sockets as the baseline reading
    // (hubOper, cookiebot, poolcln; no other client created so far in this
    // scenario has a socket on the hub -- a's was dropped, b's is on the
    // leaf): both
    // counters must be back at the pre-scenario baseline now that the
    // account's representation is fully remote.
    const lusersAfter = await hubLusers(hubOper);
    expect(lusersAfter.localClients, 'local_clients (255) back at baseline after the rebind')
      .toBe(lusersBefore.localClients);
    expect(lusersAfter.localAnnounced, 'local_announced_clients (265) back at baseline after the rebind')
      .toBe(lusersBefore.localAnnounced);

    expect(await whoisServer(slotObs, nick)).toBe(LEAF_NAME);
    const o3 = await createOperClient();
    clients.push(o3);
    expect(await x3Numnick(o3, nick)).toBe(bNum);

    // The message routes correctly under the swapped numeric end to end.
    b.client.send(`PRIVMSG ${chan} :after-rebind-${nick}`);
    await slotObs.waitForLine(new RegExp(`after-rebind-${nick}`), 5000);

    // The slot heard the swap in its own vocabulary: one BX P from the
    // ghost's old face to B's numeric, and no Q from the old numeric.
    const bxP = new RegExp(`^(?:@\\S+ )?\\S+ BX P ${reEscape(ghostNum)} ${reEscape(bNum)} `);
    const slotLines = await waitParsedServerLines(SLOT.container, sinceIso, ls => ls.some(l => bxP.test(l)));
    const swaps = slotLines.filter(l => bxP.test(l));
    expect(swaps, 'exactly one BX P from the ghost to B reached the slot').toHaveLength(1);
    // Sent by the hub itself (its server numeric is the ghost's prefix)
    // and carrying the nick (pinned, like T3's merge test).
    const hubYY = ghostNum.slice(0, 2);
    expect(swaps[0], 'the BX P comes from the hub and carries the nick').toMatch(
      new RegExp(`^(?:@\\S+ )?${reEscape(hubYY)} BX P ${reEscape(ghostNum)} ${reEscape(bNum)} \\S+ ${reEscape(nick)}$`));
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${reEscape(ghostNum)} Q(?: |$)`).test(l)),
      'no Q from the ghost reached the slot').toEqual([]);
    expect(parsedServerLines('nefarious', sinceIso)
      .filter(l => new RegExp(`^(?:@\\S+ )?\\S+ D (?:${reEscape(ghostNum)}|${reEscape(bNum)})(?: |$)`).test(l)),
      'no KILL of the ghost or B reached the hub').toEqual([]);

    // A line from the user right after its numeric changed: the slot must
    // already hold the new numeric, or a nick change makes it KILL the
    // user ("Unknown numeric nick").
    b.client.send(`NICK ${nick2}`);
    await sleep(2000);
    expect(await whoisServer(slotObs, nick2), 'the slot followed the nick change').toBe(LEAF_NAME);
    expect(closedOrKilled(b.client, bMark), 'B survives the nick change').toEqual([]);
  }, 240_000);
});
