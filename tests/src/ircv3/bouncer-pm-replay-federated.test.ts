import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueId,
  authenticateSaslPlain,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  disconnectAbruptly,
  isSecondaryServerAvailable,
  runCheck,
  ircOper,
  whoisServer,
  waitParsedServerLines,
  LEAF_NAME,
  HUB_NAME,
  type IRCMessage,
  type CheckBouncerState,
} from '../helpers/index.js';
import { HUB, LEAF, say, history } from '../helpers/chathistory-bed.js';

/**
 * The bouncer catch-up's private-message legs ask the other stores
 * (evilnet/nefarious2 #317, PR #319; ircd/replay.c `replay_next_pm` and
 * `replay_leg_done`, ircd/m_chathistory.c `chathistory_replay_leg`).
 *
 * A client that resumes its session with `PERSISTENCE ATTACH <profile>
 * <msgid>` before `CAP END` is replayed what it missed, inside a
 * `BATCH +x evilnet.github.io/bouncer-replay`: one inner `chathistory`
 * batch per channel and per private-message conversation.  A DM is stored
 * by the servers of its two parties only.  Before the change a
 * conversation's batch was read from the resuming server's own store, so a
 * DM that only another server stored was missing -- under an opener that
 * said `draft/chathistory-end`.  Now a private-message leg that runs short
 * of the limit asks the storage peers, as a channel leg does, and the
 * catch-up waits for that page.
 *
 * Bed: the hub and the leaf, linked, both history stores with bouncer
 * persistence (CHATHISTORY_PRIVATE and BOUNCER_AUTO_REPLAY on, the bed's
 * settings).  Reads the hub's "Server Parsing:" debug log through
 * `docker logs` (as bouncer-away-connect-idle does).
 *
 * THE CASE (#317 on two servers)
 *   1. The sender and alice log in on the LEAF; alice turns hold on.  The
 *      sender says DM0; the msgid of alice's copy is her ATTACH cursor.
 *   2. alice's socket goes; the leaf holds her session.  The sender says
 *      DM1: both parties are on the leaf, so the leaf alone stores it.
 *   3. alice logs in on the HUB (with draft/chathistory and no cursor: no
 *      replay); her session moves there.  Her socket goes; the hub holds
 *      it.  The sender, still on the leaf, says DM2: the leaf and the hub
 *      store it, and the hub now lists the conversation as active since
 *      the cursor.
 *   4. alice connects to the hub and sends `PERSISTENCE ATTACH default
 *      <cursor>` between SASL and CAP END.
 *   Asserted: the conversation's batch, named after the sender and inside
 *   the bouncer-replay batch, carries DM1 then DM2, each once, and not DM0.
 *
 *   Every step's precondition is checked where it is made: which server
 *   WHOIS places a nick on, CHECK's "Session state:: HOLDING" asked of the
 *   server that should hold, DM1 in the leaf's page of the conversation,
 *   DM2's line in the hub's parse log and DM1's absent from it, the
 *   session listed HELD on the hub before the attach, the cursor resolved
 *   (no CURSOR_UNKNOWN).
 *
 *   It fails when:
 *    - `replay_next_pm` stops letting the leg federate, or
 *      `chathistory_replay_leg` stops asking the stores for a short
 *      private-message page: the batch has DM2 alone (the state before the
 *      change);
 *    - the federated page is not handed back (`complete_replay_leg`,
 *      `replay_leg_done`): no batch, or a catch-up that never ends;
 *    - the page is no longer cut at the ATTACH cursor
 *      (`autoreplay_drop_through_cursor`): DM0 comes back;
 *    - the merge stops folding a row both stores hold: DM2 twice.
 *
 *   Not asserted: `draft/chathistory-end` on the opener (it depends on what
 *   else the hub knows: a third store that is away makes the page partial)
 *   and the "Session resumed. Replayed N message(s) ..." NOTICE (no
 *   neighbouring test pins that line; it is only printed in the failure
 *   text).
 *
 * LEFT OUT: the two-conversation case with a store away (PR #319's last
 * commit: a leg that is partial because a store is away must not stop the
 * next conversation's leg from asking the leaf; neither opener may carry
 * `draft/chathistory-end`).  It needs a third store that the hub knows and
 * cannot reach while the leaf stays linked, and the suite has no way to
 * make one that is undone afterwards:
 *    - a fake server that sends `CH A S` and leaves (helpers/fake-server.ts;
 *      s2s-handler-bounds case 3 sends that ad and undoes nothing): its
 *      SQUIT opens an absence (`clear_server_ad` -> `absence_open`) on the
 *      hub, and on the leaf through the relayed ad.  Only that server's
 *      next `CH A S` and end of burst, a restart, or STALE_AFTER (14 days)
 *      closes it, and until then every short page on the bed is partial --
 *      chathistory-children-wire refuses to send the ad for this reason.
 *      `SET STALE_AFTER 60` does forget an open absence, at the next read
 *      of the table (`absence_forget`), and chathistory-stale-absence shows
 *      that on the hub for the real leaf, which then relinks; nothing shows
 *      it as a clean-up for a store that never comes back, on both
 *      servers, and STALE_AFTER also governs the stale-relink and metadata
 *      rules while it is lowered;
 *    - stopping hub2 (nefarious3), which other suites stop and start: it is
 *      not part of the normal bed's links, and whether it advertises
 *      storage is not known here.
 *   With a supervised bed the first recipe can be tried: the case is then
 *   this one with two senders, opened by the fake ad and SQUIT and closed
 *   by the STALE_AFTER forget on both servers, each checked by a page that
 *   is no longer partial.
 *
 * Run on the bed 2026-12-06: fails at the batch's rows on the fork without
 * the change (3af3254e, every earlier step holding), passes with it.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const lower = (s: string | undefined): string => (s ?? '').toLowerCase();
/** The last parameter of a line: a PRIVMSG's or NOTICE's text. */
const textOf = (m: IRCMessage): string => m.params[m.params.length - 1] ?? '';

const OUTER_TYPE = 'evilnet.github.io/bouncer-replay';
const HUB_CONTAINER = 'nefarious' as const;

/** What every connection of the case negotiates.  draft/chathistory is
 * there on purpose: without an ATTACH cursor such a connection is replayed
 * nothing, so only step 4 starts a catch-up. */
const BASE_CAPS = ['sasl', 'batch', 'server-time', 'message-tags', 'draft/chathistory'];
/** The sender reads its own echo for each DM's msgid. */
const SENDER_CAPS = [...BASE_CAPS, 'echo-message'];
/** The ATTACH connection: persistence-attach's capabilities on top
 * (evilnet.github.io/persistence is what wraps the replay in its batch). */
const ATTACH_CAPS = [...BASE_CAPS, 'draft/persistence', 'evilnet.github.io/persistence'];

interface Acct { account: string; password: string }
interface Server { host: string; port: number }

/** CAP LS and CAP REQ for `caps`; throws naming a capability the server
 * does not offer or refuses (one NAK refuses the whole request). */
async function negotiate(c: RawSocketClient, caps: string[]): Promise<void> {
  const offered = await c.capLs();
  const missing = caps.filter(cap => !offered.has(cap));
  if (missing.length > 0) throw new Error(`the server does not offer: ${missing.join(' ')}`);
  const { nak } = await c.capReq(caps);
  if (nak.length > 0) throw new Error(`CAP REQ refused: ${nak.join(' ')}`);
}

/** Connect to `server`, negotiate `caps`, SASL PLAIN as `acct` -- and stop
 * there, before CAP END, where PERSISTENCE LIST and ATTACH are taken. */
async function saslOnly(server: Server, acct: Acct, caps: string[]): Promise<RawSocketClient> {
  const c = await createRawSocketClient(server.host, server.port);
  try {
    await negotiate(c, caps);
    const r = await authenticateSaslPlain(c, acct.account, acct.password);
    if (!r.success) throw new Error(`SASL failed for ${acct.account}: ${r.error}`);
    return c;
  } catch (err) {
    c.close();
    throw err;
  }
}

/** CAP END, NICK and USER; the nick the 001 names (a resumed session's nick
 * wins over the one asked for). */
async function finish(c: RawSocketClient, nickPrefix: string): Promise<string> {
  c.capEnd();
  c.register(uniqueNick(nickPrefix));
  const welcome = await c.waitForNumeric('001', 30_000);
  await sleep(300);   // the welcome burst keeps arriving after 001
  return welcome.params[0] ?? '';
}

/** A registered SASL connection on `server`. */
async function login(server: Server, acct: Acct, nickPrefix: string, caps: string[]):
  Promise<{ c: RawSocketClient; nick: string }> {
  const c = await saslOnly(server, acct, caps);
  try {
    return { c, nick: await finish(c, nickPrefix) };
  } catch (err) {
    c.close();
    throw err;
  }
}

/** Poll `ok` every 200 ms for up to `ms`; whether it held. */
async function waitUntil(ok: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (ok()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

/** The server `op`'s WHOIS places `nick` on, asked until it is `server` or
 * `ms` have passed; the last answer (null: no such nick, or no answer). */
async function faceOn(op: RawSocketClient, nick: string, server: string, ms = 10_000): Promise<string | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    let at: string | null = null;
    try { at = await whoisServer(op, nick); } catch { /* unanswered: ask again */ }
    if (at === server || Date.now() >= deadline) return at;
    await sleep(300);
  }
}

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function check(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** CHECK -b's "Session state::" line for `nick` on `op`'s server, asked
 * until it says HOLDING or `ms` have passed; the last line ('' when none). */
async function holdingOn(op: RawSocketClient, nick: string, ms = 15_000): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const st = (await check(op, nick))?.rawLines.find(t => /Session state::/.test(t)) ?? '';
    if (/HOLDING/.test(st) || Date.now() >= deadline) return st;
    await sleep(500);
  }
}

/** One inner `chathistory` batch of a replay. */
interface InnerBatch {
  id: string;
  /** The batch's target: a channel, or the other party's nick. */
  target: string;
  /** The `batch` tag on its opener: the outer batch it sits in. */
  outer: string | undefined;
  /** Its PRIVMSG and NOTICE rows, in the order received. */
  rows: IRCMessage[];
  closed: boolean;
}

/** The replay in `lines`: the outer bouncer-replay batches opened and
 * closed, and every inner chathistory batch with its rows. */
function readReplay(lines: IRCMessage[]): { outer: string[]; outerClosed: string[]; inner: InnerBatch[] } {
  const outer: string[] = [];
  const outerClosed: string[] = [];
  const inner: InnerBatch[] = [];
  const open = new Map<string, InnerBatch>();
  for (const m of lines) {
    if (m.command === 'BATCH') {
      const ref = m.params[0] ?? '';
      const id = ref.slice(1);
      if (ref.startsWith('+') && m.params[1] === OUTER_TYPE) {
        outer.push(id);
      } else if (ref.startsWith('+') && m.params[1] === 'chathistory') {
        const b: InnerBatch = { id, target: m.params[2] ?? '', outer: m.tags.batch, rows: [], closed: false };
        inner.push(b);
        open.set(id, b);
      } else if (ref.startsWith('-')) {
        const b = open.get(id);
        if (b) {
          b.closed = true;
          open.delete(id);
        } else if (outer.includes(id)) {
          outerClosed.push(id);
        }
      }
      continue;
    }
    const b = m.tags.batch !== undefined ? open.get(m.tags.batch) : undefined;
    if (b && (m.command === 'PRIVMSG' || m.command === 'NOTICE')) b.rows.push(m);
  }
  return { outer, outerClosed, inner };
}

describe('bouncer catch-up: a private-message leg asks the other stores (#317)', () => {
  /** Opers. */
  const clients: RawSocketClient[] = [];
  /** The open connections of the case's two accounts. */
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: Acct[] = [];

  const live = (c: RawSocketClient): RawSocketClient => { bouncers.push(c); return c; };
  /** Drop `c`'s socket with no QUIT: its session is held. */
  const drop = (c: RawSocketClient): void => {
    disconnectAbruptly(c);
    const i = bouncers.indexOf(c);
    if (i >= 0) bouncers.splice(i, 1);
  };

  async function account(): Promise<Acct> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    const acct = { account: a.account, password: a.password };
    accounts.push(acct);
    return acct;
  }

  afterEach(async () => {
    // Hold off first, so each QUIT ends its session instead of holding it.
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    await sleep(1000);
    // Leave each account with no session on either server, wherever the
    // case stopped (a held session keeps its nick and its account busy).
    for (const a of accounts) {
      for (const where of [HUB, LEAF]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('pfc') });
          await bouncerDisableHold(r.client);
          const left = (await bouncerInfo(r.client))?.sessionId;
          if (left) {
            r.client.send(`BOUNCER RESET ${left}`);
            await sleep(1000);
          }
          try { r.client.send('QUIT'); } catch { /* the reset closed it */ }
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 180_000);

  it('a DM only the leaf stored is replayed by the hub, in order with the one both stored', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const id = uniqueId();
    const dm0Text = `dm before away ${id}`;
    const dm1Text = `dm while away 1 ${id}`;
    const dm2Text = `dm while away 2 ${id}`;

    const hubOp = await ircOper();
    clients.push(hubOp);
    const leafOp = await ircOper(LEAF.host, LEAF.port);
    clients.push(leafOp);

    // ---- 1. Both parties on the leaf; alice's cursor --------------------
    const senderAcct = await account();
    const aliceAcct = await account();
    const sender = await login(LEAF, senderAcct, 'pfs', SENDER_CAPS);
    live(sender.c);
    const alice = await login(LEAF, aliceAcct, 'pfa', BASE_CAPS);
    live(alice.c);
    const X = alice.nick;
    expect(X, "alice's nick, from her 001").not.toBe('');

    expect(await bouncerEnableHold(alice.c), 'step 1: alice turns hold on').toBe(true);
    const made = await bouncerInfo(alice.c);
    expect(made?.state, `step 1: alice has a live session (${made?.raw})`).toBe('active');
    expect(await faceOn(hubOp, sender.nick, LEAF_NAME), 'step 1: the sender is on the leaf').toBe(LEAF_NAME);
    expect(await faceOn(hubOp, X, LEAF_NAME), 'step 1: alice is on the leaf').toBe(LEAF_NAME);

    // The account must not have turned its replay off (a stale setting on a
    // pool account would make step 4 silent whatever the server does).
    alice.c.clearRawBuffer();
    alice.c.send('PERSISTENCE REPLAY GET');
    const replaySetting = await alice.c.waitForParsedLine(
      m => (m.command === 'PERSISTENCE' && m.params[0] === 'REPLAY' && m.params[1] === 'STATUS')
        || (m.command === 'FAIL' && m.params[0] === 'PERSISTENCE') || m.command === '421', 10_000);
    expect(replaySetting.command === 'PERSISTENCE' ? replaySetting.params[3] : replaySetting.raw,
      `step 1: auto-replay is on for alice's account (${replaySetting.raw})`).toBe('ON');

    await say(sender.c, X, dm0Text);
    const seen = await alice.c.waitForParsedLine(
      m => m.command === 'PRIVMSG' && textOf(m) === dm0Text, 10_000);
    const cursor = seen.tags.msgid ?? '';
    expect(cursor, `step 1: alice's copy of DM0 carries a msgid, her cursor (${seen.raw})`).not.toBe('');

    // ---- 2. Held on the leaf; DM1 is the leaf's alone -------------------
    drop(alice.c);
    expect(await holdingOn(leafOp, X), 'step 2: the leaf holds alice\'s session').toMatch(/HOLDING/);
    expect(await faceOn(hubOp, X, LEAF_NAME), 'step 2: the held session is on the leaf').toBe(LEAF_NAME);

    const logSince = new Date(Date.now() - 1000).toISOString();
    const dm1 = await say(sender.c, X, dm1Text);
    // As a message, not a gap marker (a stale chathistory.pm opt-out on a
    // pool account stores "[message not stored]" instead).
    const leafPage = await history(sender.c, `LATEST ${X} * 20`);
    expect(leafPage.rows.map(r => r.msgid),
      `step 2: the leaf's page of the conversation has DM1 (${JSON.stringify(leafPage.rows.map(r => r.text))})`)
      .toContain(dm1);

    // ---- 3. The session moves to the hub and is held there; DM2 ---------
    const device = await login(HUB, aliceAcct, 'pfb', BASE_CAPS);
    live(device.c);
    expect(await faceOn(hubOp, X, HUB_NAME),
      `step 3: alice's login on the hub took the session over (the login got the nick ${device.nick})`).toBe(HUB_NAME);
    const moved = await bouncerInfo(device.c);
    expect(moved?.state, `step 3: the session is live on the hub (${moved?.raw})`).toBe('active');

    drop(device.c);
    expect(await holdingOn(hubOp, X), 'step 3: the hub holds alice\'s session').toMatch(/HOLDING/);
    expect(await faceOn(hubOp, X, HUB_NAME), 'step 3: the held session is on the hub').toBe(HUB_NAME);

    const dm2 = await say(sender.c, X, dm2Text);
    // The hub handles (and stores) a line right after it logs it as parsed.
    const hubLines = await waitParsedServerLines(HUB_CONTAINER, logSince,
      ls => ls.some(l => l.includes(dm2Text)), 15_000);
    expect(hubLines.some(l => l.includes(dm2Text)),
      `step 3: the hub was sent DM2 (its parse log since ${logSince} has ${hubLines.length} lines; `
      + 'none at all means `docker logs nefarious` is not readable from here)').toBe(true);
    expect(hubLines.filter(l => l.includes(dm1Text)),
      'step 2: the hub was never sent DM1 (else it is not a row only the leaf holds, and the case proves nothing)')
      .toEqual([]);

    // ---- 4. Resume on the hub with the cursor ---------------------------
    const c = live(await saslOnly(HUB, aliceAcct, ATTACH_CAPS));
    const listFrom = c.allParsedLines.length;
    c.send('PERSISTENCE LIST');
    await c.waitForParsedLine(m => m.command === 'PERSISTENCE' && m.params[0] === 'ENDOFLIST', 10_000);
    const listed = c.allParsedLines.slice(listFrom)
      .filter(m => m.command === 'PERSISTENCE' && m.params[0] === 'SESSION');
    expect(listed.some(m => m.params[2] === 'HELD' && lower(m.params[3]) === lower(X)),
      `step 4: the hub lists alice's session HELD as ${X} before the attach (${JSON.stringify(listed.map(m => m.raw))})`)
      .toBe(true);

    c.send(`PERSISTENCE ATTACH default ${cursor}`);
    const ack = await c.waitForParsedLine(
      m => (m.command === 'PERSISTENCE' && m.params[0] === 'ATTACH')
        || (m.command === 'FAIL' && m.params[0] === 'PERSISTENCE'), 10_000);
    expect(ack.command === 'PERSISTENCE' && ack.params[1] === 'default',
      `step 4: ATTACH default <cursor> is accepted (${ack.raw})`).toBe(true);

    const from = c.allParsedLines.length;
    const resumedAs = await finish(c, 'pfr');
    expect(lower(resumedAs), 'step 4: the login resumed the held session (its 001 names the session\'s nick)')
      .toBe(lower(X));

    // The catch-up is over when its outer batch has closed (or, if it sent
    // no batch at all, when its summary came).
    const after = (): IRCMessage[] => c.allParsedLines.slice(from);
    const isSummary = (m: IRCMessage): boolean => m.command === 'NOTICE' && /^Session resumed\./.test(textOf(m));
    await waitUntil(() => {
      const r = readReplay(after());
      return (r.outer.length > 0 && r.outerClosed.length === r.outer.length) || after().some(isSummary);
    }, 60_000);
    // The lines behind the outer batch's close (the summary NOTICE).
    await waitUntil(() => after().some(isSummary), 3000);

    const got = after();
    const replay = readReplay(got);
    const summary = got.find(isSummary)?.raw ?? '(no summary NOTICE)';
    const shown = `summary: ${summary}\nreceived since CAP END, last 40 lines:\n${got.slice(-40).map(m => m.raw).join('\n')}`;

    expect(got.filter(m => m.command === 'FAIL' && m.params[0] === 'PERSISTENCE').map(m => m.raw),
      'step 4: the hub resolved the cursor (no FAIL PERSISTENCE CURSOR_UNKNOWN), though only the leaf stored its row')
      .toEqual([]);
    expect(replay.outer.length, `one ${OUTER_TYPE} batch was opened\n${shown}`).toBe(1);
    expect(replay.outerClosed, `and closed\n${shown}`).toEqual(replay.outer);

    // The conversation's batch: the one that carries this run's rows.
    const mine = replay.inner.filter(b => b.rows.some(r => textOf(r).includes(id)));
    expect(mine.length, `one chathistory batch carries the conversation with the sender\n${shown}`).toBe(1);
    const batch = mine[0];
    expect(lower(batch.target), `it is named after the sender\n${shown}`).toBe(lower(sender.nick));
    expect(batch.outer, `it sits inside the bouncer-replay batch\n${shown}`).toBe(replay.outer[0]);
    expect(batch.closed, `it was closed\n${shown}`).toBe(true);

    // THE ASSERTION.  Before the change: [DM2] alone, the hub's own row.
    const rows = batch.rows.filter(r => textOf(r).includes(id));
    expect(rows.map(textOf),
      `the batch has DM1 (stored by the leaf alone) and DM2, in that order, and not DM0 (the cursor's row)\n${shown}`)
      .toEqual([dm1Text, dm2Text]);
    expect(rows.map(r => r.tags.msgid), `under the msgids the sender's echoes carried\n${shown}`).toEqual([dm1, dm2]);
    const times = rows.map(r => Date.parse(r.tags.time ?? ''));
    expect(times.every(t => !Number.isNaN(t)) && times[0] <= times[1],
      `in time order (${rows.map(r => r.tags.time).join(' , ')})\n${shown}`).toBe(true);

    // Each once in everything the connection was sent, in a batch or not.
    const copies = (text: string): number =>
      got.filter(m => (m.command === 'PRIVMSG' || m.command === 'NOTICE') && textOf(m) === text).length;
    expect({ dm0: copies(dm0Text), dm1: copies(dm1Text), dm2: copies(dm2Text) },
      `each missed DM once, the cursor's row never\n${shown}`).toEqual({ dm0: 0, dm1: 1, dm2: 1 });
  }, 240_000);
});
