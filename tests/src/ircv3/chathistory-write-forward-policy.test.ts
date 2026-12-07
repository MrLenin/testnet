/**
 * The write-forward's policy: what a server with no store sends to a store
 * for its channel lines, and what the store keeps of it.
 *
 * A server with CHATHISTORY_STORE off and CHATHISTORY_WRITE_FORWARD on sends
 * each channel PRIVMSG / NOTICE / TAGMSG to a directly linked store, ahead
 * of the line's own relay:
 *   CH W <target> <msgid> <sec>.<ms3> <nick!user@host> <account|*> <type> :<content>
 * (forward_channel_history in ircd_relay.c, store_tagmsg_history in
 * m_tagmsg.c, forward_history_write / send_ch_write in m_chathistory.c; the
 * store's side is process_write_forward).  The policy under test:
 *   (a) a +P channel forwards nothing;
 *   (b) a +Y sender's line goes as a gap row, type G, with EMPTY content;
 *   (c) a local (&) channel forwards nothing, and a store refuses a CH W
 *       whose target is not a # channel;
 *   (d) a store keeps a type G row with no text and no tags, whatever the
 *       line carried;
 *   (e) only a line the server made, or one for a channel a member of its
 *       own is in, is forwarded.
 *
 * The bed has no server started without a store, so the leaf is made
 * storeless at runtime: an oper there sets CHATHISTORY_STORE FALSE for the
 * lines of one case and sets it TRUE again in a finally; the file's afterAll
 * reads it back and sets it TRUE once more if it is not.
 *
 * How each side is observed:
 *  - the sending side, on the wire: the hub's "Server Parsing:" debug log
 *    (parsedServerLines; every bed ircd runs with -x 8) shows each CH W line
 *    the hub received.  The link is FIFO, so once a later control line's
 *    CH W is in the log, a CH W missing before it was never sent;
 *  - the store, by its own page: an oper on the hub turns
 *    CHATHISTORY_FEDERATION off while a fresh hub client joins and asks
 *    CHATHISTORY LATEST (the way chathistory-local-interest.test.ts reads a
 *    server's own store), so no row another server holds is merged in.  The
 *    page client joins only after the hub parsed the last CH W: a hub member
 *    present earlier would make the hub store the relayed line itself;
 *  - one stored row, raw: the fake server's exact lookup (CH Q <chan> X
 *    M<msgid>, as chathistory-redact-retention.test.ts does), whose CH R
 *    answer carries the row's type and content.
 *
 * Cases, and the production change that makes each fail:
 *  1. Five PRIVMSGs and a NOTICE of two leaf users, in a channel no hub user
 *     is in, reach the hub as six CH W lines (sender, account, type, text)
 *     and are on the hub's own page, in order.  Fails when
 *     forward_channel_history stops forwarding a line made here, when the
 *     CH W line changes shape on either side, or when the store stops
 *     keeping a CH W for a channel it has no member in.
 *  2. A +Y sender's line goes as `G` with empty content; the hub's page
 *     shows a gap marker under the line's msgid (`[message not stored]`
 *     with +evilnet.github.io/chathistory-gap, from the server, not the
 *     sender) and never the text, while the lines of a user without +Y
 *     around it are there.  Fails when the IsNoStorage branch of
 *     forward_channel_history goes (the text is forwarded as P), when
 *     forward_history_write has no letter for HISTORY_GAP, or when
 *     process_write_forward does not know `G` (no marker).
 *  3. A +P channel: the hub parses no CH W for it and holds none of its
 *     lines, while the same users' lines in a channel without +P arrive.
 *     The wire half fails when the +P check of forward_channel_history
 *     goes.  The page half alone would not: the store refuses a CH W for a
 *     +P channel itself (process_write_forward), so it fails only when both
 *     checks go.
 *  4. A channel TAGMSG with +draft/react goes as `T` with its tags and is
 *     on the hub's page under the msgid its sender saw.  Fails when
 *     store_tagmsg_history stops forwarding on a storeless server, or when
 *     the store no longer splits the tag bracket out of a T row.
 *  5. With the fake P10 server as the storeless one (RUN_RESTART_TESTS=1):
 *     a `CH W #chan ... G :secret text` is kept as a gap row whose stored
 *     content is empty (exact lookup: type 9, no text) and the page shows
 *     the marker, never the text.  Fails when process_write_forward drops
 *     type G (no row) or keeps a G line's content.  And a CH W for a `&`
 *     channel a hub user is in is not on that user's page, while the user's
 *     own line there is, and the same kind of CH W for a # channel is kept.
 *     Fails when process_write_forward takes any channel name again
 *     (IsChannelName instead of IsGlobalChannel).
 *  6. The chunked form reads its type letter as the plain one does (the
 *     same fake server): a single-line `CH WB #chan <msgid> <ts> <sender>
 *     <account> G :<base64 of a text>` is kept as a gap row with empty
 *     content, exactly as case 5's plain `G`.  Fails when the CH WB handler
 *     gets a type switch of its own again that does not know `G`: the row
 *     was then stored as a PRIVMSG (type 0) with its text.
 *  7. A `CH WB` whose type letter no build knows (`X`), single-line and in
 *     two chunks (`... X + :<b64>` then `CH WB #chan <msgid> :<b64>`),
 *     stores no row: the exact lookup finds none and the page does not show
 *     the text, while a plain `CH W ... P` sent after them is kept.  Fails
 *     when the CH WB handler stops reading the letter through
 *     history_wf_type_from_char: an unknown letter was then reassembled and
 *     stored as a PRIVMSG.
 *
 * Known gaps:
 *  - Not the start-up case of evilnet/nefarious2#315.  A leaf made storeless
 *    at runtime still has its history backend open, so the two
 *    history_is_available() tests that issue removed never fired here:
 *    cases 1 and 4 pass on a build that has that bug.  A server started
 *    with CHATHISTORY_STORE off cannot be set up on this bed.
 *  - (e) has no case: on a two-server bed the leaf always has a member in
 *    any channel whose lines reach it, so "a line it only relays" does not
 *    occur.
 *  - The leaf's half of (c), a `&` channel forwarding nothing, has no case
 *    here (it would need LOCAL_CHANNELS on the leaf as well).
 *  - The "no tags" half of (d) is not observable: a gap marker shows none of
 *    the row's tags, and the exact lookup's answer carries a row's tags
 *    only toward a server that takes S2S tags, which the fake does not.
 *
 * Changes settings on both servers (CHATHISTORY_STORE on the leaf,
 * CHATHISTORY_FEDERATION and LOCAL_CHANNELS on the hub), each restored in a
 * finally and checked again in afterAll: run alone, never beside another
 * suite.
 *
 * Run on the bed 2026-12-06 (RUN_RESTART_TESTS=1): on the fork without the
 * change (3af3254e) cases 1 and 4 pass and the other six fail; all eight
 * pass with it.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  uniqueId,
  releaseTestAccount,
  getTestAccount,
  bouncerDisableHold,
  ownNick,
  waitParsedServerLines,
  type ServerConfig,
} from '../helpers/index.js';
import { HUB, LEAF, CH_CAPS, authed, plain, operOn, say, sleep, tagOf } from '../helpers/chathistory-bed.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN = process.env.RUN_RESTART_TESTS === '1';
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The client-only tag a gap marker carries, and its fixed text (send_gap_marker). */
const GAP_TAG = '+evilnet.github.io/chathistory-gap';
const GAP_LINE = / PRIVMSG \S+ :\[message not stored\]\s*$/;
/** The fake server's users, as the other fake-server suites name them. */
const FAKE_SENDER = 'fz!fz@fuzz.example';

const label = (server: ServerConfig): string => (server === LEAF ? 'leaf' : 'hub');

function quit(c: RawSocketClient): void {
  try {
    c.send('QUIT');
    c.close();
  } catch {
    /* already gone */
  }
}

/** `GET <feature>` from `op`: the value its 284 reports ('' when none came). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const line = await op.waitForLine(new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000).catch(() => '');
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

/** Settings this file changed and has not yet read back as restored. */
interface Changed {
  server: ServerConfig;
  name: string;
  restore: string;
}
const changed = new Map<string, Changed>();
let leafStoreTouched = false;

/**
 * Run `body` with feature `name` set to `value` on `server` (an oper there,
 * handed to `body`; SET, then GET until it reads `value`), and put it back
 * in a finally: to `restoreTo`, else to what GET read before.  A restore
 * that fails stays in `changed` for the file's afterAll, which tries again
 * from a fresh oper.
 */
async function withFeature<T>(
  server: ServerConfig,
  name: string,
  value: string,
  body: (op: RawSocketClient) => Promise<T>,
  restoreTo?: string,
): Promise<T> {
  const key = `${label(server)}/${name}`;
  const op = await operOn(server);
  try {
    const was = await getFeature(op, name);
    if (!was) throw new Error(`GET ${name} was not answered on the ${label(server)}`);
    changed.set(key, { server, name, restore: restoreTo ?? was });
    await setFeature(op, name, value);
    return await body(op);
  } finally {
    const c = changed.get(key);
    if (c) {
      try {
        await setFeature(op, name, c.restore);
        changed.delete(key);
      } catch (err) {
        console.warn(`${name} on the ${label(server)} not restored to ${c.restore} yet: ${(err as Error).message}`);
      }
    }
    quit(op);
  }
}

/**
 * Run `body` while the leaf has no store: CHATHISTORY_STORE FALSE there,
 * TRUE again in the finally (the bed's conf value, whatever it read on
 * entry).  CHATHISTORY_WRITE_FORWARD must already be TRUE (bed conf).
 */
function storelessLeaf<T>(body: () => Promise<T>): Promise<T> {
  leafStoreTouched = true;
  return withFeature(LEAF, 'CHATHISTORY_STORE', 'FALSE', async (op) => {
    expect(await getFeature(op, 'CHATHISTORY_WRITE_FORWARD'),
      'the leaf runs with CHATHISTORY_WRITE_FORWARD on (data/ircd2.conf)').toBe('TRUE');
    return body();
  }, 'TRUE');
}

/* Whatever a finally could not put back, and the leaf's store in any case. */
afterAll(async () => {
  const left: string[] = [];
  for (const [key, c] of [...changed]) {
    let op: RawSocketClient | null = null;
    try {
      op = await operOn(c.server);
      await setFeature(op, c.name, c.restore);
      changed.delete(key);
    } catch (err) {
      left.push(`${c.name} on the ${label(c.server)} (should be ${c.restore}): ${(err as Error).message}`);
    } finally {
      if (op) quit(op);
    }
  }
  if (leafStoreTouched) {
    let op: RawSocketClient | null = null;
    try {
      op = await operOn(LEAF);
      if ((await getFeature(op, 'CHATHISTORY_STORE')).toUpperCase() !== 'TRUE')
        await setFeature(op, 'CHATHISTORY_STORE', 'TRUE');
    } catch (err) {
      left.push(`CHATHISTORY_STORE on the leaf (should be TRUE): ${(err as Error).message}`);
    } finally {
      if (op) quit(op);
    }
  }
  if (left.length)
    throw new Error(`settings left changed on the bed, restore them by hand (oper SET):\n${left.join('\n')}`);
}, 120_000);

/** ISO time one second back: the `--since` of a parse-log read. */
const since = (): string => new Date(Date.now() - 1000).toISOString();

/** One CH W line as a server parsed it. */
interface Forward {
  msgid: string;
  ts: string;
  sender: string;
  account: string;
  type: string;
  content: string;
}

/** The `CH W <chan> ...` lines among `parsed` ("Server Parsing:" texts), oldest first. */
function forwardsOf(parsed: string[], chan: string): Forward[] {
  const re = new RegExp(` CH W ${reEscape(chan)} (\\S+) (\\S+) (\\S+) (\\S+) (\\S+) :(.*)$`, 'i');
  const out: Forward[] = [];
  for (const l of parsed) {
    const m = re.exec(l.replace(/\r$/, ''));
    if (m) out.push({ msgid: m[1], ts: m[2], sender: m[3], account: m[4], type: m[5], content: m[6] });
  }
  return out;
}

/**
 * The lines the hub parsed from its links since `sinceIso`, read until
 * `done` holds (20 s).  Throws when it never does: `what` names the line
 * waited for.  An empty log is told apart (docker logs unreadable, or the
 * hub not running with debug), since it would read as "never forwarded".
 */
async function hubParsed(sinceIso: string, done: (lines: string[]) => boolean, what: string): Promise<string[]> {
  const lines = await waitParsedServerLines('nefarious', sinceIso, done, 20_000);
  if (lines.length === 0)
    throw new Error(`the hub's parse log shows no line since ${sinceIso}: \`docker logs nefarious\` must be readable and the hub must run with -x 8`);
  if (!done(lines))
    throw new Error(`the hub parsed no ${what} within 20 s (it parsed ${lines.filter((l) => / CH W /.test(l)).length} CH W lines since ${sinceIso})`);
  return lines;
}

/** `CHATHISTORY LATEST <chan> * 100` on `c`, a member: the batch's lines. */
async function pageLines(c: RawSocketClient, chan: string): Promise<string[]> {
  c.clearRawBuffer();
  const start = c.allLines.length;
  c.send(`CHATHISTORY LATEST ${chan} * 100`);
  const end = await c.waitForLine(/ BATCH -\S+\s*$|FAIL CHATHISTORY/, 15_000);
  expect(end, `the page of ${chan} was answered`).not.toMatch(/FAIL CHATHISTORY/);
  await sleep(200);
  return c.allLines.slice(start).filter((l) => /^@[^ ]*batch=/.test(l) && !/ BATCH [+-]/.test(l));
}

/**
 * The hub's OWN store for each of `chans`: CHATHISTORY_FEDERATION off on the
 * hub (restored in the finally) while a fresh hub client joins them and
 * pages each.  One page per channel, in the order given.
 */
function hubOwnPages(chans: string[]): Promise<string[][]> {
  return withFeature(HUB, 'CHATHISTORY_FEDERATION', 'FALSE', async () => {
    const c = await plain(HUB, 'wfr', CH_CAPS);
    try {
      for (const chan of chans) {
        c.send(`JOIN ${chan}`);
        await c.waitForJoin(chan, undefined, 8000);
      }
      await sleep(500);
      const pages: string[][] = [];
      for (const chan of chans) pages.push(await pageLines(c, chan));
      return pages;
    } finally {
      quit(c);
    }
  });
}

/** One message row of a page. */
interface PageRow {
  cmd: string;
  msgid: string;
  source: string;
  text: string;
}

/** The PRIVMSG / NOTICE / TAGMSG rows among a page's lines, in page order. */
function rowsOf(page: string[]): PageRow[] {
  const out: PageRow[] = [];
  for (const line of page) {
    const m = /^@\S+ :(\S+) (PRIVMSG|NOTICE|TAGMSG) \S+(?: :?(.*))?$/.exec(line);
    if (m) out.push({ cmd: m[2], msgid: tagOf(line, 'msgid') ?? '', source: m[1], text: m[3] ?? '' });
  }
  return out;
}

/** A client on the leaf and the account it is logged into ('*' for none). */
interface Member {
  c: RawSocketClient;
  account: string;
}

/** What a member said, as its own echo showed it. */
interface Said {
  msgid: string;
  cmd: string;
  text: string;
  /** nick!user@host of the echo: the sender a CH W names and a store keeps. */
  source: string;
  account: string;
}

/** `cmd` (PRIVMSG) from `who` to `chan`, with the msgid and source of its echo. */
async function speak(who: Member, chan: string, text: string, cmd = 'PRIVMSG'): Promise<Said> {
  const start = who.c.allLines.length;
  const msgid = await say(who.c, chan, text, undefined, cmd);
  const echo = who.c.allLines.slice(start).find((l) => tagOf(l, 'msgid') === msgid);
  if (!echo) throw new Error(`no echo of "${text}" under msgid ${msgid}`);
  const source = echo.replace(/^@\S+ /, '').split(' ')[0].replace(/^:/, '');
  return { msgid, cmd, text, source, account: who.account };
}

async function join(c: RawSocketClient, chan: string): Promise<void> {
  c.send(`JOIN ${chan}`);
  await c.waitForJoin(chan, undefined, 8000);
}

describe('write-forward policy: what a storeless leaf sends its store, and what the hub keeps', () => {
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const h of holds) {
      try {
        await bouncerDisableHold(h);
      } catch {
        /* best effort */
      }
    }
    holds.length = 0;
    for (const c of clients) quit(c);
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 60_000);

  /** A leaf user logged into a pool account (released in afterEach). */
  async function leafUser(prefix: string): Promise<Member> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    const c = await authed(LEAF, prefix, pool, { account: a.account, password: a.password });
    clients.push(c);
    holds.push(c);
    return { c, account: a.account };
  }

  /** What the hub's log and the hub's page are compared by, for a line said. */
  const asForward = (m: Said): Omit<Forward, 'ts'> => ({
    msgid: m.msgid,
    sender: m.source,
    account: m.account.toLowerCase(),
    type: m.cmd === 'NOTICE' ? 'N' : 'P',
    content: m.text,
  });
  const asRow = (m: Said): PageRow => ({ cmd: m.cmd, msgid: m.msgid, source: m.source, text: m.text });
  const rowsFor = (page: string[], said: Said[]): PageRow[] => {
    const ids = new Set(said.map((m) => m.msgid));
    return rowsOf(page).filter((r) => ids.has(r.msgid));
  };

  it('five PRIVMSGs and a NOTICE of two leaf users land in the hub\'s store, which has no member in the channel', async () => {
    const chan = uniqueChannel('wf1');
    const id = uniqueId();
    const t = (s: string): string => `wf1 ${s} ${id}`;
    const a = await leafUser('wfa');
    const b = await leafUser('wfb');
    await join(a.c, chan);
    await join(b.c, chan);

    const t0 = since();
    const said: Said[] = [];
    const wire = await storelessLeaf(async () => {
      said.push(await speak(a, chan, t('m1')));
      said.push(await speak(b, chan, t('m2')));
      said.push(await speak(a, chan, t('m3')));
      said.push(await speak(b, chan, t('m4')));
      said.push(await speak(a, chan, t('m5')));
      said.push(await speak(b, chan, t('notice'), 'NOTICE'));
      const last = said[said.length - 1].msgid;
      return hubParsed(t0, (ls) => forwardsOf(ls, chan).some((f) => f.msgid === last),
        `CH W for the last line said in ${chan}`);
    });

    /* On the wire: one CH W per line, in the order said, naming the line's
     * msgid, its sender, the sender's account, its type and its text. */
    expect(forwardsOf(wire, chan).map(({ msgid, sender, account, type, content }) =>
      ({ msgid, sender, account: account.toLowerCase(), type, content })),
    'the CH W lines the hub parsed for the channel').toEqual(said.map(asForward));

    /* In the store: the hub's own page holds all six, in order. */
    const [page] = await hubOwnPages([chan]);
    expect(rowsFor(page, said), `the hub's own page of ${chan}:\n${page.join('\n')}`).toEqual(said.map(asRow));
  }, 120_000);

  it('a +Y sender\'s line goes as a gap row with no text: the hub shows a marker, never the text', async () => {
    const chan = uniqueChannel('wf2');
    const id = uniqueId();
    const secret = `wf2 unstored ${id}`;
    const a = await leafUser('wfa');
    await join(a.c, chan);
    /* The +Y user has no account: the mode then lives on this connection
     * alone (on an account it is kept as metadata and would outlive the
     * test). */
    const yc = await plain(LEAF, 'wfy', CH_CAPS);
    clients.push(yc);
    const yNick = ownNick(yc);
    const y: Member = { c: yc, account: '*' };
    await join(yc, chan);
    yc.clearRawBuffer();
    yc.send(`MODE ${yNick} +Y`);
    yc.send(`MODE ${yNick}`);
    const modes = await yc.waitForLine(/ 221 /, 8000);
    expect(/ 221 \S+ :?(\S+)/.exec(modes)?.[1] ?? '', `the leaf user is +Y (${modes})`).toContain('Y');

    const t0 = since();
    const shown: Said[] = [];
    let gap: Said | undefined;
    const wire = await storelessLeaf(async () => {
      shown.push(await speak(a, chan, `wf2 before ${id}`));
      gap = await speak(y, chan, secret);
      /* a real channel line: the other member got it */
      await a.c.waitForLine(new RegExp(reEscape(secret)), 8000);
      shown.push(await speak(a, chan, `wf2 after ${id}`));
      const last = shown[shown.length - 1].msgid;
      return hubParsed(t0, (ls) => forwardsOf(ls, chan).some((f) => f.msgid === last),
        `CH W for the control line after the +Y line in ${chan}`);
    });
    const g = gap!;

    /* On the wire: the +Y line is type G with empty content, between the
     * two control lines; no CH W carries its text. */
    const fw = forwardsOf(wire, chan);
    expect(fw.filter((f) => f.content.includes(secret)), 'no CH W carries the +Y line\'s text').toEqual([]);
    expect(fw.map(({ msgid, sender, account, type, content }) =>
      ({ msgid, sender, account: account.toLowerCase(), type, content })),
    'the CH W lines the hub parsed for the channel').toEqual([
      asForward(shown[0]),
      { msgid: g.msgid, sender: g.source, account: '*', type: 'G', content: '' },
      asForward(shown[1]),
    ]);

    /* In the store: the control lines, a gap marker under the +Y line's
     * msgid between them, and the text nowhere. */
    const [page] = await hubOwnPages([chan]);
    const shownPage = `the hub's own page of ${chan}:\n${page.join('\n')}`;
    expect(page.filter((l) => l.includes(secret)), 'the +Y line\'s text is not on the hub\'s page').toEqual([]);
    expect(rowsFor(page, shown), shownPage).toEqual(shown.map(asRow));
    const marker = page.find((l) => tagOf(l, 'msgid') === g.msgid);
    expect(marker, `a gap marker under the +Y line's msgid; ${shownPage}`).toBeTruthy();
    expect(marker).toContain(GAP_TAG);
    expect(marker).toMatch(GAP_LINE);
    expect(marker, 'a channel gap marker comes from the server, not the sender').not.toContain(yNick);
    expect(rowsFor(page, [shown[0], g, shown[1]]).map((r) => r.msgid), 'the marker is where the line was')
      .toEqual([shown[0].msgid, g.msgid, shown[1].msgid]);
  }, 120_000);

  it('a +P channel forwards nothing, while the same users\' lines in a channel without +P arrive', async () => {
    const noStore = uniqueChannel('wf3p');
    const normal = uniqueChannel('wf3n');
    const id = uniqueId();
    const a = await leafUser('wfa');
    const b = await leafUser('wfb');
    await join(a.c, noStore);
    a.c.send(`MODE ${noStore} +P`);
    await a.c.waitForLine(new RegExp(` MODE ${reEscape(noStore)} \\+P`, 'i'), 8000);
    await join(b.c, noStore);
    await join(a.c, normal);
    await join(b.c, normal);

    const t0 = since();
    const hidden: Said[] = [];
    const shown: Said[] = [];
    const wire = await storelessLeaf(async () => {
      /* The +P lines first: the link is FIFO, so a CH W for them would be
       * in the hub's log before the control channel's. */
      hidden.push(await speak(a, noStore, `wf3 p1 ${id}`));
      hidden.push(await speak(b, noStore, `wf3 p2 ${id}`));
      shown.push(await speak(a, normal, `wf3 n1 ${id}`));
      shown.push(await speak(b, normal, `wf3 n2 ${id}`));
      const last = shown[shown.length - 1].msgid;
      return hubParsed(t0, (ls) => forwardsOf(ls, normal).some((f) => f.msgid === last),
        `CH W for the last control line in ${normal}`);
    });

    expect(forwardsOf(wire, normal).map((f) => f.msgid), 'control: the channel without +P is forwarded')
      .toEqual(shown.map((m) => m.msgid));
    expect(forwardsOf(wire, noStore), 'the leaf sent no CH W for the +P channel').toEqual([]);

    const [pageP, pageN] = await hubOwnPages([noStore, normal]);
    expect(rowsFor(pageN, shown), `control, the hub's own page of ${normal}:\n${pageN.join('\n')}`)
      .toEqual(shown.map(asRow));
    expect(pageP.filter((l) => hidden.some((m) => l.includes(m.text) || tagOf(l, 'msgid') === m.msgid)),
      'the hub holds nothing of the +P channel\'s lines').toEqual([]);
  }, 150_000);

  it('a channel TAGMSG with +draft/react lands in the hub\'s store', async () => {
    const chan = uniqueChannel('wf4');
    const id = uniqueId();
    const react = `wf4r${id}`;
    const a = await leafUser('wfa');
    const b = await leafUser('wfb');
    await join(a.c, chan);
    await join(b.c, chan);

    const t0 = since();
    let parent: Said | undefined;
    let reactId = '';
    const wire = await storelessLeaf(async () => {
      parent = await speak(a, chan, `wf4 parent ${id}`);
      b.c.clearRawBuffer();
      b.c.send(`@+draft/react=${react};+draft/reply=${parent.msgid} TAGMSG ${chan}`);
      const echo = await b.c.waitForLine(new RegExp(`draft/react=${reEscape(react)}.* TAGMSG ${reEscape(chan)}`), 8000);
      reactId = tagOf(echo, 'msgid') ?? '';
      expect(reactId, `the reaction's echo carries a msgid:\n${echo}`).toBeTruthy();
      /* A line after it: its CH W in the hub's log fences the reaction's. */
      const fence = await speak(a, chan, `wf4 fence ${id}`);
      return hubParsed(t0, (ls) => forwardsOf(ls, chan).some((f) => f.msgid === fence.msgid),
        `CH W for the line after the reaction in ${chan}`);
    });
    const p = parent!;

    /* On the wire: type T, the client tags in the content's tag bracket. */
    const sent = forwardsOf(wire, chan).filter((f) => f.msgid === reactId);
    expect(sent.map((f) => ({ type: f.type, account: f.account.toLowerCase() })),
      'one CH W for the reaction, type T, from its sender\'s account')
      .toEqual([{ type: 'T', account: b.account.toLowerCase() }]);
    expect(sent[0].content, 'the CH W carries the reaction').toContain(`+draft/react=${react}`);

    /* In the store: the reaction under the msgid its sender saw, tags kept. */
    const [page] = await hubOwnPages([chan]);
    const shownPage = `the hub's own page of ${chan}:\n${page.join('\n')}`;
    expect(rowsFor(page, [p]), shownPage).toEqual([asRow(p)]);
    const row = page.filter((l) => / TAGMSG /.test(l) && tagOf(l, 'msgid') === reactId);
    expect(row.length, `the reaction is on the page once; ${shownPage}`).toBe(1);
    expect(tagOf(row[0], '+draft/react'), 'with its reaction').toBe(react);
  }, 120_000);
});

/** `<sec>.<ms3>`, the time field of a CH W line (history_format_ms). */
function chwTs(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}`;
}

/** One row of an exact lookup's answer (CH R). */
interface StoredRow {
  msgid: string;
  type: string;
  sender: string;
  account: string;
  content: string;
}

/**
 * The hub's stored row `msgid` of `chan`, raw: the fake's exact lookup
 * (`CH Q <chan> X M<msgid>`, the one a federated REDACT uses).  `count` is
 * the E line's (1 = held), `answer` every R/Z/B line of the reply, `rows`
 * the plain R lines among them (type number and content as stored).
 */
async function storedRow(
  f: FakeServer,
  chan: string,
  msgid: string,
): Promise<{ count: number; answer: string[]; rows: StoredRow[] }> {
  const reqid = `wfx${uniqueId()}`;
  const from = f.mark();
  f.send(`${f.numeric} CH Q ${chan} X M${msgid} 1 ${reqid} ${f.hubNumeric}`);
  const e = await f.waitFor((l) => new RegExp(` CH E ${reqid} \\d+`).test(l), 30_000, from);
  expect(e, `the lookup of ${msgid} was answered`).not.toMatch(/ U\s*$/);
  const answer = f.lines.slice(from).filter((l) => new RegExp(` CH [RZB] ${reqid} `).test(l));
  const re = new RegExp(` CH R ${reqid} (\\S+) \\S+ (\\d+) (\\S+) (\\S+) :(.*)$`);
  const rows: StoredRow[] = [];
  for (const l of answer) {
    const m = re.exec(l);
    if (m) rows.push({ msgid: m[1], type: m[2], sender: m[3], account: m[4], content: m[5] });
  }
  return { count: Number(new RegExp(` CH E ${reqid} (\\d+)`).exec(e)![1]), answer, rows };
}

(RUN ? describe : describe.skip)('write-forward policy: what a store keeps of a CH W (fake storeless server)', () => {
  const pool: string[] = [];
  const clients: RawSocketClient[] = [];
  const chan = uniqueChannel('wf5');
  let H: RawSocketClient;
  let fake: FakeServer | null = null;

  beforeAll(async () => {
    H = await authed(HUB, 'wfh', pool);
    clients.push(H);
    await join(H, chan);
    await sleep(500);
    fake = await linkFakeServer();
  }, 90_000);

  afterAll(async () => {
    if (fake) {
      try { await fake.squit(); } catch { /* */ }
      fake = null;
    }
    if (H) {
      try { await bouncerDisableHold(H); } catch { /* best effort */ }
    }
    for (const c of clients) quit(c);
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 60_000);

  /** `<YY> CH W <chan> <msgid> <ts> fz!fz@fuzz.example * P :<text>` from the fake. */
  const plainP = (f: FakeServer, msgid: string, ms: number, text: string): void =>
    f.send(`${f.numeric} CH W ${chan} ${msgid} ${chwTs(ms)} ${FAKE_SENDER} * P :${text}`);
  /** The single-line (final) chunked form, type letter `type`, `text` in base64. */
  const chunkedLine = (f: FakeServer, msgid: string, ms: number, type: string, text: string): void =>
    f.send(`${f.numeric} CH WB ${chan} ${msgid} ${chwTs(ms)} ${FAKE_SENDER} * ${type} :${Buffer.from(text).toString('base64')}`);

  /**
   * What the hub holds after a type G line under msgid `G` that carried
   * `secret` (which contains "secret text") and a control P line `C`:
   * the control row with its text, a gap row of type 9 (HISTORY_GAP) with
   * no text, and on the hub member's page the marker, never the text.
   */
  async function expectGapRow(f: FakeServer, G: string, C: string, control: string, secret: string): Promise<void> {
    /* The stored rows, raw.  The control row shows what the lookup answers
     * for a row with text. */
    const ctl = await storedRow(f, chan, C);
    expect(ctl.rows, `control, the stored P row: ${ctl.answer.join(' | ')}`)
      .toEqual([{ msgid: C, type: '0', sender: FAKE_SENDER, account: '*', content: control }]);
    const gap = await storedRow(f, chan, G);
    expect(gap.count, 'the store kept a row for the G line').toBe(1);
    expect(gap.answer.filter((l) => l.includes('secret text')), 'the stored gap row carries none of the text').toEqual([]);
    expect(gap.rows, `the stored gap row: ${gap.answer.join(' | ')}`)
      .toEqual([{ msgid: G, type: '9', sender: FAKE_SENDER, account: '*', content: '' }]);

    /* The hub member's page: the marker and the control line, never the text. */
    const page = await pageLines(H, chan);
    const shownPage = `the hub's page of ${chan}:\n${page.join('\n')}`;
    expect(page.filter((l) => l.includes(secret)), 'the text is not on the hub\'s page').toEqual([]);
    expect(page.some((l) => / PRIVMSG /.test(l) && l.includes(control)), `control line shown; ${shownPage}`).toBe(true);
    const marker = page.find((l) => tagOf(l, 'msgid') === G);
    expect(marker, `a gap marker under the G line's msgid; ${shownPage}`).toBeTruthy();
    expect(marker).toContain(GAP_TAG);
    expect(marker).toMatch(GAP_LINE);
  }

  /* Each case's gap line is followed by a control P line, so two gap rows
   * of the fake's one sender are never neighbours on the page (the replay
   * folds neighbouring gaps of one sender into one marker). */

  it('a type G line that carries text is kept as a gap row with none', async () => {
    const f = fake!;
    const id = uniqueId();
    const secret = `secret text ${id}`;
    const control = `wf5 control ${id}`;
    const now = Date.now();
    const G = f.msgid(1, now - 20);
    const C = f.msgid(2, now);
    f.send(`${f.numeric} CH W ${chan} ${G} ${chwTs(now - 20)} ${FAKE_SENDER} * G :${secret}`);
    plainP(f, C, now, control);
    await f.roundTrip(30_000);
    await expectGapRow(f, G, C, control, secret);
  }, 120_000);

  it('a chunked (CH WB) type G line is kept as a gap row with no text, not as a message', async () => {
    const f = fake!;
    const id = uniqueId();
    const secret = `secret text chunked ${id}`;
    const control = `wf6 control ${id}`;
    const now = Date.now();
    const G = f.msgid(5, now - 20);
    const C = f.msgid(6, now);
    chunkedLine(f, G, now - 20, 'G', secret);
    plainP(f, C, now, control);
    await f.roundTrip(30_000);
    await expectGapRow(f, G, C, control, secret);
  }, 120_000);

  it('a chunked (CH WB) line with a type letter no build knows stores no row', async () => {
    const f = fake!;
    const id = uniqueId();
    const oneLine = `wf7 unknown one ${id}`;
    const twoChunks = `wf7 unknown two ${id}`;
    const control = `wf7 control ${id}`;
    const now = Date.now();
    const X1 = f.msgid(7, now - 40);
    const X2 = f.msgid(8, now - 20);
    const C = f.msgid(9, now);
    /* complete in one line: WB <target> <msgid> <ts> <sender> <account> <type> :<b64> */
    chunkedLine(f, X1, now - 40, 'X', oneLine);
    /* in two: the first chunk names the type and ends in "+", the last is
     * WB <target> <msgid> :<b64> (cut on a base64 quantum) */
    const b64 = Buffer.from(twoChunks).toString('base64');
    const cut = 4 * Math.floor(b64.length / 8);
    f.send(`${f.numeric} CH WB ${chan} ${X2} ${chwTs(now - 20)} ${FAKE_SENDER} * X + :${b64.slice(0, cut)}`);
    f.send(`${f.numeric} CH WB ${chan} ${X2} :${b64.slice(cut)}`);
    plainP(f, C, now, control);
    await f.roundTrip(30_000);

    const ctl = await storedRow(f, chan, C);
    expect(ctl.rows, `control, the plain P line after them is kept: ${ctl.answer.join(' | ')}`)
      .toEqual([{ msgid: C, type: '0', sender: FAKE_SENDER, account: '*', content: control }]);
    for (const [msgid, what] of [[X1, 'single-line'], [X2, 'two-chunk']] as const) {
      const row = await storedRow(f, chan, msgid);
      expect({ count: row.count, answer: row.answer }, `the ${what} line of an unknown type is not stored`)
        .toEqual({ count: 0, answer: [] });
    }

    const page = await pageLines(H, chan);
    expect(page.filter((l) => l.includes(oneLine) || l.includes(twoChunks)
      || tagOf(l, 'msgid') === X1 || tagOf(l, 'msgid') === X2),
    'nothing of the unknown-type lines is on the hub\'s page').toEqual([]);
    expect(page.some((l) => / PRIVMSG /.test(l) && l.includes(control)),
      `control line shown:\n${page.join('\n')}`).toBe(true);
  }, 120_000);

  it('a CH W for a local (&) channel is refused, even with a hub user in it', async () => {
    const f = fake!;
    const id = uniqueId();
    const local = `&${uniqueChannel('wf5l').slice(1)}`;
    const own = `wf5 own ${id}`;
    const forwarded = `wf5 forwarded ${id}`;
    const control = `wf5 global ${id}`;

    /* The bed runs with LOCAL_CHANNELS off (a JOIN &x gets no answer). */
    const { localPage, globalPage } = await withFeature(HUB, 'LOCAL_CHANNELS', 'TRUE', async () => {
      await join(H, local);
      try {
        await say(H, local, own);
        const now = Date.now();
        f.send(`${f.numeric} CH W ${local} ${f.msgid(3, now - 20)} ${chwTs(now - 20)} ${FAKE_SENDER} * P :${forwarded}`);
        f.send(`${f.numeric} CH W ${chan} ${f.msgid(4, now)} ${chwTs(now)} ${FAKE_SENDER} * P :${control}`);
        await f.roundTrip(30_000);
        return { localPage: await pageLines(H, local), globalPage: await pageLines(H, chan) };
      } finally {
        /* a pool account's PART is not echoed like a plain one: settle on time */
        H.send(`PART ${local}`);
        await sleep(300);
      }
    });

    expect(globalPage.some((l) => / PRIVMSG /.test(l) && l.includes(control)),
      `control: the same kind of CH W for a # channel is kept:\n${globalPage.join('\n')}`).toBe(true);
    expect(localPage.some((l) => / PRIVMSG /.test(l) && l.includes(own)),
      `control: the & channel's page shows the user's own line:\n${localPage.join('\n')}`).toBe(true);
    expect(localPage.filter((l) => l.includes(forwarded)), 'the forwarded line is not on the & channel\'s page').toEqual([]);
  }, 120_000);
});
