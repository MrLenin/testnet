/**
 * A private message that its recipient's SILENCE list drops is answered to
 * the sender as if it had been delivered (the echo, with a msgid and a
 * time), and is put in no history store, where the recipient could read it
 * back.  The sender's own CHATHISTORY must not give it away either, so the
 * sending connection remembers the message in memory
 * (ircd/chathistory_ephemeral.c: chathistory_sender_remember) and its
 * pages of the conversation show it among the stored rows, in order, under
 * the echo's msgid and time (ircd/m_chathistory.c: page_sender_rows).
 * TARGETS lists the conversation even when it holds nothing else.  Nobody
 * else is shown the row, and it is gone when the connection is.  The
 * memory is bounded by EPHEMERAL_HISTORY_BYTES; 0 keeps nothing.
 * (evilnet/nefarious2#326 and its follow-up.)
 *
 * What an older server shows:
 *   - one that already answers a silenced message as delivered but keeps
 *     no row: every "the row shows" case gets its page back without the
 *     silenced message (each case says what exactly);
 *   - one older still (a silenced PRIVMSG gets no answer at all): those
 *     cases stop earlier, at the wait for the echo.
 *
 * Shape of every case: A sends, B silences A (`SILENCE +<A's nick>!*@*`),
 * both on the hub.  A is logged in (a pool account) and B has no account,
 * except in the one case that turns that round.  B without an account is
 * deliberate:
 *   - X3 keeps a logged-in user's SILENCE masks on the account and puts
 *     them back at every login, so a mask set by a pool account would
 *     outlive the test (the one case with such a B lifts it in `finally`);
 *   - B's half of the conversation's key is then its session id, new at
 *     every connect, so the conversation holds no row from an earlier run
 *     and a page can be compared whole.
 *
 * Every step waits for the line that proves it: the sender's echo, the
 * server's SILENCE confirmation, the closing BATCH of a page.
 *
 * Not here (other files, or not built on the bed): a held bouncer session
 * and its revival, a second device of the sender, the two-server case and
 * its P10 log, web push, the 300-message cap, reactions, multiline, a
 * pair that opted out of private history.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  bouncerDisableHold,
  ownNick,
  uniqueId,
} from '../helpers/index.js';
import { HUB, authed, plain, operOn, sleep, tagOf } from '../helpers/chathistory-bed.js';

/** What every client here negotiates.  account-tag is there so that a
 * history row shows the sender's account, as a delivered row does. */
const CAPS = [
  'draft/chathistory',
  'batch',
  'server-time',
  'message-tags',
  'echo-message',
  'account-tag',
];

/** The setting that bounds a connection's in-memory rows. */
const RING_BYTES = 'EPHEMERAL_HISTORY_BYTES';

/** How long an echo may take (the bed's hub runs under valgrind). */
const ECHO_MS = 10_000;
/** How long a page may take: a short page of a private conversation asks
 * the other history stores first (CHATHISTORY_TIMEOUT is 3 s on the bed). */
const PAGE_MS = 15_000;

interface Acct {
  account: string;
  password: string;
}

/** What the sender's echo of a message carried. */
interface Echo {
  msgid: string;
  time: string;
  raw: string;
}

/** One line of a history page. */
interface Row {
  cmd: string;
  from: string;
  target: string;
  text: string;
  msgid: string;
  tags: Record<string, string>;
  raw: string;
}

interface Page {
  rows: Row[];
  /** The opening BATCH carries draft/chathistory-end. */
  end: boolean;
  /** The FAIL line, when the request was refused. */
  fail: string | null;
  opener: string;
  dump: string;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const lc = (xs: string[]): string[] => xs.map((x) => x.toLowerCase());

/** Every tag of a raw line, by name ('' for a tag without a value). */
function tagsOf(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!line.startsWith('@')) return out;
  for (const kv of line.slice(1).split(' ', 1)[0].split(';')) {
    const i = kv.indexOf('=');
    out[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? '' : kv.slice(i + 1);
  }
  return out;
}

/** The first line `c` got from index `start` on that `ok` accepts. */
async function lineAfter(
  c: RawSocketClient,
  start: number,
  ok: (l: string) => boolean,
  ms: number,
  what: string,
): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = c.allLines.slice(start).find(ok);
    if (hit) return hit;
    if (Date.now() > deadline) {
      const tail = c.allLines.slice(start).slice(-8).join('\n');
      throw new Error(`${what}: not seen within ${ms} ms\n${tail}`);
    }
    await sleep(50);
  }
}

/** A live `cmd` line (not a line of a history batch) that ends in `text`. */
function isLive(l: string, cmd: string, text: string): boolean {
  return tagOf(l, 'batch') === undefined
    && new RegExp(` ${cmd} \\S+ :`).test(l)
    && l.endsWith(` :${text}`);
}

function echoOf(raw: string): Echo {
  const msgid = tagOf(raw, 'msgid');
  const time = tagOf(raw, 'time');
  expect(msgid, `the echo carries a msgid:\n${raw}`).toBeTruthy();
  expect(time, `the echo carries a time:\n${raw}`).toBeTruthy();
  return { msgid: msgid!, time: time!, raw };
}

/** Send `text` to `target` and return what the sender's own echo carried.
 * A silenced message is echoed as a delivered one is. */
async function send(
  c: RawSocketClient,
  target: string,
  text: string,
  cmd: 'PRIVMSG' | 'NOTICE' = 'PRIVMSG',
): Promise<Echo> {
  const start = c.allLines.length;
  c.send(`${cmd} ${target} :${text}`);
  return echoOf(await lineAfter(c, start, (l) => isLive(l, cmd, text), ECHO_MS,
    `the sender's echo of ${cmd} "${text}"`));
}

/** `SILENCE +mask` or `SILENCE -mask` on `b`, confirmed by the server's
 * own SILENCE line: from then on the list is what the next message meets. */
async function silence(b: RawSocketClient, change: '+' | '-', mask: string): Promise<void> {
  const start = b.allLines.length;
  const want = `${change}${mask}`.toLowerCase();
  b.send(`SILENCE ${change}${mask}`);
  await lineAfter(b, start, (l) => / SILENCE /.test(l) && l.toLowerCase().includes(want), ECHO_MS,
    `the server's confirmation of SILENCE ${change}${mask}`);
}

/** Run `CHATHISTORY <args>` on `c`: the rows of its batch (PRIVMSG, NOTICE
 * and TAGMSG, in the order sent), the end tag of the opening BATCH, or the
 * FAIL that answered instead. */
async function page(c: RawSocketClient, args: string): Promise<Page> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY ${args}`);
  const deadline = Date.now() + PAGE_MS;
  let opener = '';
  let id = '';
  for (;;) {
    const lines = c.allLines.slice(start);
    const fail = lines.find((l) => / FAIL CHATHISTORY /.test(l));
    if (fail) return { rows: [], end: false, fail, opener: '', dump: fail };
    if (!opener) {
      opener = lines.find((l) => / BATCH \+\S+ chathistory /.test(l)) ?? '';
      if (opener) id = / BATCH \+(\S+) /.exec(opener)![1];
    }
    if (id && lines.some((l) => new RegExp(` BATCH -${id}\\s*$`).test(l))) break;
    if (Date.now() > deadline) {
      throw new Error(`CHATHISTORY ${args}: no complete batch within ${PAGE_MS} ms\n${lines.join('\n')}`);
    }
    await sleep(50);
  }
  const lines = c.allLines.slice(start);
  const rows: Row[] = [];
  for (const l of lines) {
    const tags = tagsOf(l);
    if (tags.batch !== id) continue;
    const m = /^@\S+ :(\S+) (PRIVMSG|NOTICE|TAGMSG) (\S+)(?: :(.*))?$/.exec(l);
    if (!m) continue;
    rows.push({ cmd: m[2], from: m[1], target: m[3], text: m[4] ?? '', msgid: tags.msgid ?? '', tags, raw: l });
  }
  return {
    rows,
    end: 'draft/chathistory-end' in tagsOf(opener),
    fail: null,
    opener,
    dump: lines.filter((l) => / BATCH /.test(l) || tagOf(l, 'batch') === id).join('\n'),
  };
}

/** `CHATHISTORY TARGETS` over (`from`, `to`): each listed name and its time. */
async function targets(
  c: RawSocketClient,
  from: string,
  to: string,
  limit: number,
): Promise<{ rows: { name: string; time: string }[]; dump: string }> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY TARGETS timestamp=${from} timestamp=${to} ${limit}`);
  const deadline = Date.now() + PAGE_MS;
  let id = '';
  for (;;) {
    const lines = c.allLines.slice(start);
    const fail = lines.find((l) => / FAIL CHATHISTORY /.test(l));
    if (fail) throw new Error(`CHATHISTORY TARGETS refused: ${fail}`);
    if (!id) {
      const opener = lines.find((l) => / BATCH \+\S+ draft\/chathistory-targets/.test(l));
      if (opener) id = / BATCH \+(\S+) /.exec(opener)![1];
    }
    if (id && lines.some((l) => new RegExp(` BATCH -${id}\\s*$`).test(l))) break;
    if (Date.now() > deadline) {
      throw new Error(`CHATHISTORY TARGETS: no complete batch within ${PAGE_MS} ms\n${lines.join('\n')}`);
    }
    await sleep(50);
  }
  const lines = c.allLines.slice(start);
  const rows: { name: string; time: string }[] = [];
  for (const l of lines) {
    const m = / CHATHISTORY TARGETS (\S+) (\S+)/.exec(l);
    if (m) rows.push({ name: m[1], time: m[2] });
  }
  return { rows, dump: lines.filter((l) => /BATCH|TARGETS/.test(l)).join('\n') };
}

/** The setting's value as GET reports it (284 "... value of <name>: <v>"). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  const mark = `value of ${name}: `;
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForParsedLine((m) => m.command === '284' && m.raw.includes(mark), 15_000);
  return r.raw.slice(r.raw.indexOf(mark) + mark.length).trim();
}

describe('CHATHISTORY: a private message its recipient silenced is in its sender\'s own history', () => {
  const clients: RawSocketClient[] = [];
  /** The logged-in ones: their hold goes off before they QUIT, so no held
   * session of a pool account is left for the next case. */
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];

  const track = <T extends RawSocketClient>(c: T, hold = false): T => {
    clients.push(c);
    if (hold) holds.push(c);
    return c;
  };
  /** A client the case closed itself: nothing left to clean up. */
  const forget = (c: RawSocketClient): void => {
    for (const list of [clients, holds]) {
      const i = list.indexOf(c);
      if (i >= 0) list.splice(i, 1);
    }
  };

  afterEach(async () => {
    for (const h of holds) {
      try {
        await bouncerDisableHold(h);
      } catch {
        /* best effort */
      }
    }
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    holds.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  /** An account for the case; a pool account goes back afterwards. */
  async function account(): Promise<Acct> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    return { account: a.account, password: a.password };
  }

  function needCaps(c: RawSocketClient): void {
    const missing = CAPS.filter((cap) => !c.hasCapEnabled(cap));
    expect(missing, 'set-up: the server granted every capability the case needs').toEqual([]);
  }

  /** A logged-in client on the hub. */
  async function login(prefix: string, acct: Acct): Promise<RawSocketClient> {
    const c = track(await authed(HUB, prefix, pool, acct, CAPS), true);
    needCaps(c);
    return c;
  }

  /** A client without an account on the hub. */
  async function guest(prefix: string): Promise<RawSocketClient> {
    const c = track(await plain(HUB, prefix, CAPS));
    needCaps(c);
    return c;
  }

  interface Scene {
    a: RawSocketClient;
    b: RawSocketClient;
    aNick: string;
    bNick: string;
    /** The mask B silences A with. */
    mask: string;
    /** A's account. */
    account: string;
  }

  /** A (logged in) and B (no account), both on the hub; nothing said yet
   * and no mask set. */
  async function scene(n: string): Promise<Scene> {
    const acct = await account();
    const a = await login(`sr${n}a`, acct);
    const b = await guest(`sr${n}b`);
    const aNick = ownNick(a);
    return { a, b, aNick, bNick: ownNick(b), mask: `${aNick}!*@*`, account: acct.account };
  }

  /** A says three things to B: the first delivered, the second while B
   * silences A, the third delivered again. */
  async function deliveredSilencedDelivered(
    s: Scene,
    t: (x: string) => string,
  ): Promise<{ d1: Echo; sil: Echo; d3: Echo }> {
    const d1 = await send(s.a, s.bNick, t('delivered-1'));
    await silence(s.b, '+', s.mask);
    const sil = await send(s.a, s.bNick, t('silenced'));
    await silence(s.b, '-', s.mask);
    const d3 = await send(s.a, s.bNick, t('delivered-3'));
    return { d1, sil, d3 };
  }

  // Before the change: the echo comes, with its msgid, but AROUND on that
  // msgid answers an empty batch and LATEST shows the two delivered
  // messages with nothing between them.
  it('the sender reads its silenced message back under the echo\'s msgid and time, in its place between delivered ones', async () => {
    const s = await scene('1');
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;

    const d1 = await send(s.a, s.bNick, t('delivered-1'));
    await silence(s.b, '+', s.mask);
    const sil = await send(s.a, s.bNick, t('silenced'));

    // Asked for by the id its echo gave: the message itself.
    const around = await page(s.a, `AROUND ${s.bNick} msgid=${sil.msgid} 1`);
    expect(around.fail, 'AROUND on the echoed msgid is answered').toBeNull();
    expect(around.rows.map((r) => r.text), around.dump).toEqual([t('silenced')]);
    expect(around.rows[0].msgid, 'the row has the echo\'s msgid').toBe(sil.msgid);
    expect(around.rows[0].tags.time, 'the row has the echo\'s time').toBe(sil.time);

    await silence(s.b, '-', s.mask);
    const d3 = await send(s.a, s.bNick, t('delivered-3'));

    // B has no account, so this conversation is new: the page is these
    // three and nothing else.
    const latest = await page(s.a, `LATEST ${s.bNick} * 10`);
    expect(latest.fail).toBeNull();
    expect(latest.rows.map((r) => r.text), latest.dump)
      .toEqual([t('delivered-1'), t('silenced'), t('delivered-3')]);
    expect(latest.rows.map((r) => r.msgid), latest.dump).toEqual([d1.msgid, sil.msgid, d3.msgid]);

    // The silenced row is built like a delivered one: same command, same
    // sender and target, the same set of tags (time, msgid, account).
    const [rowD, rowS] = latest.rows;
    expect(rowS.cmd).toBe('PRIVMSG');
    expect(rowS.from, 'the sender, as on a delivered row').toBe(rowD.from);
    expect(rowS.target, 'the target, as on a delivered row').toBe(rowD.target);
    expect(Object.keys(rowD.tags).sort(), `set-up: a delivered row carries time, msgid and account:\n${rowD.raw}`)
      .toEqual(expect.arrayContaining(['account', 'msgid', 'time']));
    expect(Object.keys(rowS.tags).sort(), `the silenced row's tags against a delivered row's:\n${rowS.raw}\n${rowD.raw}`)
      .toEqual(Object.keys(rowD.tags).sort());
    expect(rowS.tags.time).toBe(sil.time);
    expect(rowS.tags.account.toLowerCase(), 'the sender\'s account').toBe(s.account.toLowerCase());
    expect(rowS.tags.account).toBe(rowD.tags.account);

    // And still the one row its msgid names, now that a later stored row
    // could take the page's single place.
    const again = await page(s.a, `AROUND ${s.bNick} msgid=${sil.msgid} 1`);
    expect(again.rows.map((r) => r.msgid), again.dump).toEqual([sil.msgid]);
  }, 90_000);

  // Before the change the silenced message is on no page, so the two steps
  // that should land on it land on its neighbour instead: BEFORE the third
  // gives the first, AFTER the first gives the third.  (The steps taken
  // FROM the silenced message's msgid give the same either way: an id the
  // store does not hold is placed by the time it carries.)
  it('BEFORE and AFTER with limit 1 step across a silenced message as across a delivered one', async () => {
    const s = await scene('2');
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;
    const { d1, sil, d3 } = await deliveredSilencedDelivered(s, t);
    const ids = async (args: string): Promise<string[]> => {
      const p = await page(s.a, args);
      expect(p.fail, `${args} is answered`).toBeNull();
      return p.rows.map((r) => r.msgid);
    };

    // Backwards from the newest, one row a page.
    expect(await ids(`LATEST ${s.bNick} * 1`), 'the newest').toEqual([d3.msgid]);
    expect(await ids(`BEFORE ${s.bNick} msgid=${d3.msgid} 1`), 'before the third: the silenced one')
      .toEqual([sil.msgid]);
    expect(await ids(`BEFORE ${s.bNick} msgid=${sil.msgid} 1`), 'before the silenced one: the first')
      .toEqual([d1.msgid]);

    // Forwards from the oldest.
    expect(await ids(`AFTER ${s.bNick} msgid=${d1.msgid} 1`), 'after the first: the silenced one')
      .toEqual([sil.msgid]);
    expect(await ids(`AFTER ${s.bNick} msgid=${sil.msgid} 1`), 'after the silenced one: the third')
      .toEqual([d3.msgid]);
  }, 90_000);

  // Before the change A's TARGETS does not list B at all (the store holds
  // nothing of the conversation) and LATEST answers an empty batch.  That
  // B's own list lacks A holds before and after: it guards the rule that
  // the row is the sender's alone.
  it('TARGETS lists a conversation in which every message was silenced, for the sender and not for the recipient', async () => {
    const from = iso(Date.now() - 1000);
    const s = await scene('3');
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;
    // A third party B is NOT silencing, so that B has a conversation to
    // list and its TARGETS answer is seen to work.
    const c = await guest('sr3c');
    const cNick = ownNick(c);

    await silence(s.b, '+', s.mask);
    await send(c, s.bNick, t('from-c'));
    const s1 = await send(s.a, s.bNick, t('silenced-1'));
    const s2 = await send(s.a, s.bNick, t('silenced-2'));
    const to = iso(Date.now() + 60_000);

    const mine = await targets(s.a, from, to, 50);
    const row = mine.rows.find((r) => r.name.toLowerCase() === s.bNick.toLowerCase());
    expect(row, `the sender's TARGETS lists the recipient's nick:\n${mine.dump}`).toBeTruthy();
    expect(row!.time, 'listed at its newest message\'s time').toBe(s2.time);

    // The name TARGETS gave reads the conversation.
    const latest = await page(s.a, `LATEST ${row!.name} * 10`);
    expect(latest.fail).toBeNull();
    expect(latest.rows.map((r) => r.msgid), latest.dump).toEqual([s1.msgid, s2.msgid]);

    const theirs = await targets(s.b, from, to, 50);
    expect(lc(theirs.rows.map((r) => r.name)), `set-up: the recipient's TARGETS lists who did reach it:\n${theirs.dump}`)
      .toContain(cNick.toLowerCase());
    expect(lc(theirs.rows.map((r) => r.name)), `the recipient's TARGETS does not list the sender:\n${theirs.dump}`)
      .not.toContain(s.aNick.toLowerCase());
  }, 90_000);

  // Before the change the first check fails (the sender's own page lacks
  // the row).  What the recipient and the third user are shown is the same
  // before and after: nothing of the silenced message.
  it('the recipient and a third user are shown no silenced row', async () => {
    const s = await scene('4');
    const c = await login('sr4c', await account());
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;
    const { d1, sil, d3 } = await deliveredSilencedDelivered(s, t);
    // The third message is at B: had the second been sent to B at all, it
    // came before this one.
    await lineAfter(s.b, 0, (l) => isLive(l, 'PRIVMSG', t('delivered-3')), ECHO_MS,
      'the recipient\'s copy of the third message');

    const mine = await page(s.a, `LATEST ${s.bNick} * 10`);
    expect(mine.rows.map((r) => r.msgid), `the sender's own page:\n${mine.dump}`)
      .toEqual([d1.msgid, sil.msgid, d3.msgid]);

    // B reads the conversation from its side: the two it was sent.
    const theirs = await page(s.b, `LATEST ${s.aNick} * 10`);
    expect(theirs.fail, 'the recipient\'s page is answered').toBeNull();
    expect(theirs.rows.map((r) => r.msgid), `the recipient's page:\n${theirs.dump}`)
      .toEqual([d1.msgid, d3.msgid]);

    // A third user asks for either name: its own conversations with them,
    // which hold nothing of this.
    for (const name of [s.bNick, s.aNick]) {
      const third = await page(c, `LATEST ${name} * 10`);
      expect(third.fail, `the third user's LATEST ${name} is answered`).toBeNull();
      expect(third.rows.filter((r) => r.msgid === sil.msgid || r.text === t('silenced')),
        `the third user's LATEST ${name}:\n${third.dump}`).toEqual([]);
    }

    // Neither got a line with that text or that msgid, live or in a page.
    for (const [who, client] of [['the recipient', s.b], ['the third user', c]] as const) {
      expect(client.allLines.filter((l) => l.includes(t('silenced')) || l.includes(sil.msgid)),
        `${who} was sent nothing of the silenced message`).toEqual([]);
    }
  }, 90_000);

  // Before the change: LATEST answers an empty batch (no NOTICE row).  The
  // typing half is the same before and after -- a delivered typing notice
  // is not stored either; it guards the rule that only what would have been
  // stored is remembered.  A remembered typing row would never be sent, but
  // it would take a place on the page: asked for one row, the page would
  // come back empty instead of with the NOTICE.
  it('a silenced NOTICE is a row; a silenced typing notice leaves nothing', async () => {
    const s = await scene('5');
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;
    await silence(s.b, '+', s.mask);

    const notice = await send(s.a, s.bNick, t('notice'), 'NOTICE');
    const start = s.a.allLines.length;
    s.a.send(`@+typing=active TAGMSG ${s.bNick}`);
    await lineAfter(s.a, start, (l) => / TAGMSG /.test(l) && tagOf(l, '+typing') === 'active', ECHO_MS,
      'the sender\'s echo of the typing notice');

    const all = await page(s.a, `LATEST ${s.bNick} * 10`);
    expect(all.fail).toBeNull();
    expect(all.rows.map((r) => `${r.cmd} ${r.text}`), all.dump).toEqual([`NOTICE ${t('notice')}`]);
    expect(all.rows[0].msgid, 'the row has the echo\'s msgid').toBe(notice.msgid);
    expect(all.rows[0].tags.time, 'the row has the echo\'s time').toBe(notice.time);

    const one = await page(s.a, `LATEST ${s.bNick} * 1`);
    expect(one.rows.map((r) => r.msgid), `the newest row is the NOTICE, not a typing notice:\n${one.dump}`)
      .toEqual([notice.msgid]);
  }, 90_000);

  // Before the change: an empty batch.  (And on a server that keeps the
  // rows but joins them to a page by time and content, two that say the
  // same in one millisecond come back as one.  Whether the two here share
  // a millisecond is up to the server; one write is as close as a client
  // can send them.)
  it('two identical messages sent in one write, both silenced, read back as two rows', async () => {
    const s = await scene('6');
    const text = `twin-${uniqueId()}`;
    await silence(s.b, '+', s.mask);

    const start = s.a.allLines.length;
    s.a.send(`PRIVMSG ${s.bNick} :${text}\r\nPRIVMSG ${s.bNick} :${text}`);
    const deadline = Date.now() + ECHO_MS;
    let echoes: string[] = [];
    for (;;) {
      echoes = s.a.allLines.slice(start).filter((l) => isLive(l, 'PRIVMSG', text));
      if (echoes.length >= 2) break;
      if (Date.now() > deadline) throw new Error(`two echoes expected, got ${echoes.length}:\n${echoes.join('\n')}`);
      await sleep(50);
    }
    const sent = echoes.map((l) => echoOf(l).msgid);
    expect(sent).toHaveLength(2);
    expect(sent[0], 'each message has its own msgid').not.toBe(sent[1]);

    const latest = await page(s.a, `LATEST ${s.bNick} * 10`);
    expect(latest.fail).toBeNull();
    expect(latest.rows.map((r) => r.text), latest.dump).toEqual([text, text]);
    expect(latest.rows.map((r) => r.msgid).sort(), latest.dump).toEqual([...sent].sort());
  }, 90_000);

  // Before the change the first check fails (no silenced row to begin
  // with).  That a new connection of the same account is shown none holds
  // before and after: the row lives and dies with the connection that sent
  // the message.
  it('after the sender quits and logs in again the silenced row is gone', async () => {
    const acct = await account();
    const a1 = await login('sr7a', acct);
    const b = await guest('sr7b');
    const bNick = ownNick(b);
    const mask = `${ownNick(a1)}!*@*`;
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;

    const d1 = await send(a1, bNick, t('delivered'));
    await silence(b, '+', mask);
    const sil = await send(a1, bNick, t('silenced'));
    const before = await page(a1, `LATEST ${bNick} * 10`);
    expect(before.rows.map((r) => r.msgid), `while the sender stays connected:\n${before.dump}`)
      .toEqual([d1.msgid, sil.msgid]);

    // A plain quit, not a held session: hold off first, then wait for the
    // server to close the connection.
    expect(await bouncerDisableHold(a1), 'set-up: hold off, so the QUIT ends the session').toBe(true);
    const mark = a1.allLines.length;
    a1.send('QUIT :back in a moment');
    await lineAfter(a1, mark, (l) => /^ERROR /.test(l), ECHO_MS, 'the server closing the sender\'s connection');
    a1.close();
    forget(a1);

    const a2 = await login('sr7a', acct);
    const after = await page(a2, `LATEST ${bNick} * 10`);
    expect(after.fail, 'the new connection reads the conversation').toBeNull();
    expect(after.rows.map((r) => r.msgid), `the new connection is shown the stored row alone:\n${after.dump}`)
      .toEqual([d1.msgid]);
    const around = await page(a2, `AROUND ${bNick} msgid=${sil.msgid} 1`);
    expect(around.rows.map((r) => r.msgid), around.dump).not.toContain(sil.msgid);
  }, 90_000);

  // Here the sender has no account and the recipient has one.  A client
  // without an account may read a private conversation only when its own
  // session has a part in it: a stored row carrying its session id, or --
  // with this change -- a row its own connection remembers.
  // Before the change the request is refused, FAIL CHATHISTORY
  // INVALID_TARGET: the session holds nothing of the conversation.
  it('a sender without an account reads back its silenced message to an account holder', async () => {
    const b = await login('sr8b', await account());
    const a = await guest('sr8a');
    const aNick = ownNick(a);
    const bNick = ownNick(b);
    const mask = `${aNick}!*@*`;
    const text = `silenced-${uniqueId()}`;
    let masked = false;
    try {
      await silence(b, '+', mask);
      masked = true;
      const sil = await send(a, bNick, text);

      const latest = await page(a, `LATEST ${bNick} * 10`);
      expect(latest.fail, 'the sender\'s session is let into the conversation by its own row').toBeNull();
      expect(latest.rows.map((r) => r.text), latest.dump).toEqual([text]);
      expect(latest.rows[0].msgid, 'the row has the echo\'s msgid').toBe(sil.msgid);
      expect(latest.rows[0].tags.time, 'the row has the echo\'s time').toBe(sil.time);
      const around = await page(a, `AROUND ${bNick} msgid=${sil.msgid} 1`);
      expect(around.rows.map((r) => r.msgid), around.dump).toEqual([sil.msgid]);

      // The account holder's side of it: answered, and empty of this.
      const theirs = await page(b, `LATEST ${aNick} * 10`);
      expect(theirs.fail, 'the recipient\'s page is answered').toBeNull();
      expect(theirs.rows.filter((r) => r.msgid === sil.msgid || r.text === text), theirs.dump).toEqual([]);
    } finally {
      // X3 keeps a logged-in user's masks on the account: take this one
      // off again, or it stays on the pool account.
      if (masked) {
        try {
          await silence(b, '-', mask);
        } catch (err) {
          console.warn(`the test mask ${mask} may still be on the recipient's account: ${(err as Error).message}`);
        }
      }
    }
  }, 90_000);

  // With the setting at 0 the server keeps no row, which is also what
  // every setting gave before the change; the last step tells the two
  // apart: with the setting back, the next silenced message is kept (before
  // the change it is not, and that check fails).
  it(`with ${RING_BYTES} 0 a silenced message leaves no row`, async () => {
    const op = track(await operOn(HUB));
    const prior = await getFeature(op, RING_BYTES);
    expect(Number(prior), `set-up: the bed's own ${RING_BYTES} keeps rows`).toBeGreaterThan(1000);
    const s = await scene('9');
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;

    const d1 = await send(s.a, s.bNick, t('delivered'));
    await silence(s.b, '+', s.mask);
    try {
      op.send(`SET ${RING_BYTES} 0`);
      expect(await getFeature(op, RING_BYTES), `set-up: SET ${RING_BYTES} 0`).toBe('0');

      // Answered as delivered all the same: the echo, with a msgid.
      const lost = await send(s.a, s.bNick, t('silenced-at-0'));
      const at0 = await page(s.a, `LATEST ${s.bNick} * 10`);
      expect(at0.fail).toBeNull();
      expect(at0.rows.map((r) => r.msgid), `nothing kept at 0:\n${at0.dump}`).toEqual([d1.msgid]);
      const around = await page(s.a, `AROUND ${s.bNick} msgid=${lost.msgid} 1`);
      expect(around.rows.map((r) => r.msgid), around.dump).not.toContain(lost.msgid);

      op.send(`SET ${RING_BYTES} ${prior}`);
      expect(await getFeature(op, RING_BYTES), `set-up: SET ${RING_BYTES} ${prior}`).toBe(prior);
      const kept = await send(s.a, s.bNick, t('silenced-kept'));
      const back = await page(s.a, `LATEST ${s.bNick} * 10`);
      expect(back.rows.map((r) => r.msgid), `with the setting back the next one is kept, the lost one stays lost:\n${back.dump}`)
        .toEqual([d1.msgid, kept.msgid]);
    } finally {
      op.send(`SET ${RING_BYTES} ${prior}`);
      expect(await getFeature(op, RING_BYTES), `${RING_BYTES} restored on the hub`).toBe(prior);
    }
  }, 90_000);

  // The end marker is the draft/chathistory-end tag on the page's opening
  // BATCH.  A page that came back full is never marked the last one: a
  // delivered first message, asked for with a limit of 1, has no marker,
  // and neither may a silenced one, or the marker tells them apart.
  // Before the change the silenced page is an empty batch (the row check
  // fails); on a server that keeps the row but judges the page by the
  // store's rows alone, the row is there and the marker is too.
  it('a first message that was silenced fills a page of one: no end marker, as when delivered', async () => {
    const s = await scene('10');
    // A second recipient, who silences nobody: the delivered twin.
    const b2 = await guest('sr10c');
    const b2Nick = ownNick(b2);
    const id = uniqueId();
    const t = (x: string): string => `${x}-${id}`;

    await silence(s.b, '+', s.mask);
    const sil = await send(s.a, s.bNick, t('first-silenced'));
    const del = await send(s.a, b2Nick, t('first-delivered'));

    const delivered = await page(s.a, `LATEST ${b2Nick} * 1`);
    expect(delivered.rows.map((r) => r.msgid), delivered.dump).toEqual([del.msgid]);
    expect(delivered.end, `set-up: a delivered first message, a page of one, is not marked the last:\n${delivered.opener}`)
      .toBe(false);

    const silenced = await page(s.a, `LATEST ${s.bNick} * 1`);
    expect(silenced.fail).toBeNull();
    expect(silenced.rows.map((r) => r.msgid), silenced.dump).toEqual([sil.msgid]);
    expect(silenced.opener, 'the page\'s opening BATCH was read').toMatch(/ BATCH \+\S+ chathistory /);
    expect(silenced.opener, 'no end marker on the full page').not.toContain('draft/chathistory-end');
    expect(silenced.end).toBe(delivered.end);
  }, 90_000);
});
