/**
 * W5 Task 4: REDACT on a local miss asks the storage peers, under one
 * authorization rule.
 *
 * Before: m_redact answered `FAIL REDACT UNKNOWN_MSGID` whenever its own
 * store had no row, although a peer might hold it -- a server stores only
 * what reached it, and a channel message reaches only the servers with a
 * member. Only a server with no store at all asked its peers (CH Q X), and
 * that never worked: the X responder looked up the `M`-prefixed reference
 * and found nothing. Its completion (complete_redact_fed) also ran its own
 * copy of the rule: FAIL contexts without the target, no type check, no
 * idempotence. And no live REDACT, on any path, carried a msgid or an
 * @time (send_redact_to used sendcmdto_one, which tags nothing).
 *
 * The answer to a local miss now comes after the lookup, so the last case
 * pins labeled-response: the FAIL carries the label and no early ACK goes
 * out.
 *
 * Prod graph on the bed: hub `nefarious` (F1), leaf `nefarious2` (F2), stock
 * slot (L) with X3 behind it. The speaker S is authenticated (prod runs
 * CHATHISTORY_REQUIRE_AUTH), the leaf alone stores the channel's rows: the
 * hub has no member while S speaks, so the rows never reach it. Then the
 * hub's oper O and plain member P join and redact from there.
 *
 * chathistory-bed.ts's history() reports PRIVMSG/NOTICE rows only; the
 * REDACT row of case 5 is read with historyAll(), which reports every row of
 * the batch with its tags.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  releaseTestAccount,
  IRC_OPER,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_CAPS,
  authed,
  plain,
  operOn,
  say,
  sleep,
  tagOf,
  pageView,
  acrossLeafSplit,
  type Row,
} from '../helpers/chathistory-bed.js';

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every message tag on a raw `@tags ... ` line, keyed by name. */
function tagsOf(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!line.startsWith('@')) return out;
  for (const kv of line.slice(1).split(' ', 1)[0].split(';')) {
    const i = kv.indexOf('=');
    out[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? '' : kv.slice(i + 1);
  }
  return out;
}

/** `CHATHISTORY <args>` on `c`: every row of the reply batch, whatever its command. */
async function historyAll(c: RawSocketClient, args: string): Promise<{ rows: Row[] }> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY ${args}`);
  await c.waitForLine(/:\S+ BATCH -hist\d+\s*$|FAIL CHATHISTORY/, 12000);
  const rows: Row[] = c.allLines
    .slice(start)
    .filter((l) => /^@[^ ]*batch=hist/.test(l))
    .map((l) => {
      const m = /^@\S+ :\S+ (\S+) \S+ ?(.*)$/.exec(l);
      const tags = tagsOf(l);
      return { cmd: m?.[1] ?? '', msgid: tags.msgid ?? '', tags, text: m?.[2] ?? '' };
    });
  return { rows };
}

describe('REDACT on a local miss asks the storage peers (W5 Task 4)', () => {
  const pool: string[] = [];
  const clients: RawSocketClient[] = [];
  const chan = uniqueChannel('w5rm');
  let S: RawSocketClient;
  let W: RawSocketClient;
  let O: RawSocketClient;
  let P: RawSocketClient;
  let M: string;
  let M2: string;
  let M3: string;
  /** ` REDACT <chan> <M>` -- the live line (and the echo) of M's redaction. */
  let redactM: string;

  beforeAll(async () => {
    S = await authed(LEAF, 'w5s', pool);
    clients.push(S);
    W = await plain(LEAF, 'w5w', CH_CAPS);
    clients.push(W);
    S.send(`JOIN ${chan}`);
    await S.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    W.send(`JOIN ${chan}`);
    await W.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(500);
    M = await say(S, chan, 'w5-remote-miss');
    M2 = await say(S, chan, 'w5-second-row');
    M3 = await say(S, chan, 'w5-third-row');
    redactM = ` REDACT ${chan} ${M}`;
    await sleep(1000);
    O = await operOn(HUB);
    clients.push(O);
    P = await plain(HUB, 'w5p', CH_CAPS);
    clients.push(P);
    O.send(`JOIN ${chan}`);
    await O.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    P.send(`JOIN ${chan}`);
    await P.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(1000);
  }, 60000);

  afterAll(async () => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  it('an oper on the hub redacts a row only the leaf stores', async () => {
    O.send(`REDACT ${chan} ${M} :w5`);
    expect(await O.waitForLine(new RegExp(`${reEscape(`REDACT ${chan} ${M}`)}|FAIL REDACT`), 12000)).not.toMatch(/FAIL/);
    await W.waitForLine(new RegExp(reEscape(redactM)), 8000);
    expect(await pageView(LEAF, chan, M, 'w5-remote-miss')).toEqual({ contentVisible: false, redactRows: 1 });
  }, 40000);

  it('a repeat is an idempotent success: echo only, nothing relayed', async () => {
    const n = W.allLines.filter((l) => l.includes(redactM)).length;
    O.send(`REDACT ${chan} ${M} :again`);
    const again = await O.waitForLine(new RegExp(`${reEscape(`REDACT ${chan} ${M}`)}|FAIL REDACT`), 12000);
    expect(again).not.toMatch(/FAIL/);
    await sleep(2000);
    expect(W.allLines.filter((l) => l.includes(redactM)).length).toBe(n);
    /* The echo names the first REDACT event (the store returned it as the
     * row's context child): the same msgid and time as the first echo. */
    const first = O.allLines.find((l) => l.includes(redactM))!;
    expect(tagOf(again, 'msgid')).toBeTruthy();
    expect(tagOf(again, 'msgid')).toBe(tagOf(first, 'msgid'));
    expect(tagOf(again, 'time')).toBe(tagOf(first, 'time'));
  }, 30000);

  it('a msgid no store holds fails UNKNOWN_MSGID', async () => {
    // Review Focus 4: green on the tip (a pin)
    O.send(`REDACT ${chan} AAAAAAAAAAAAAA`);
    expect(await O.waitForLine(/FAIL REDACT UNKNOWN_MSGID/, 12000)).toContain(`${chan} AAAAAAAAAAAAAA`);
  }, 30000);

  it('a non-author non-op is refused with the target-msgid context', async () => {
    P.send(`REDACT ${chan} ${M2}`);
    expect(await P.waitForLine(/FAIL REDACT \S+/, 12000)).toMatch(
      new RegExp(`FAIL REDACT REDACT_FORBIDDEN ${reEscape(`${chan} ${M2}`)} `),
    );
  }, 30000);

  it('the live REDACT carries the event time', async () => {
    const live = W.allLines.find((l) => l.includes(redactM))!;
    expect(live, 'the witness saw the live REDACT').toBeTruthy();
    const row = (await historyAll(W, `LATEST ${chan} * 5`)).rows.find((r) => r.cmd === 'REDACT')!;
    expect(row, 'the leaf replays the REDACT row').toBeTruthy();
    expect(tagOf(live, 'time')).toBe(row.tags['time']);
    /* One event, one msgid and one time: the hub's echo to the requester
     * (sent from the federated completion) carries the same pair. */
    const echo = O.allLines.find((l) => l.includes(redactM) && !/batch=/.test(l))!;
    expect(tagOf(live, 'msgid')).toBe(row.msgid);
    expect(tagOf(echo, 'msgid')).toBe(row.msgid);
    expect(tagOf(echo, 'time')).toBe(row.tags['time']);
  }, 30000);

  it('a labeled local miss answers under its label, with no early ACK', async () => {
    /* The answer now comes from the federated completion, after the
     * command returned: the label must survive to it, and the generic ACK
     * the end of the command sends must not go out first. */
    const L = await plain(HUB, 'w5l', [...CH_CAPS, 'labeled-response']);
    clients.push(L);
    L.send(`JOIN ${chan}`);
    await L.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const mark = L.allLines.length;
    L.send(`@label=w5rm REDACT ${chan} ${M2}`);
    const first = await L.waitForLine(/label=w5rm|FAIL REDACT/, 12000);
    expect(first).toMatch(new RegExp(`^@(\\S*;)?label=w5rm[; ].* FAIL REDACT REDACT_FORBIDDEN ${reEscape(`${chan} ${M2}`)} `));
    /* One labeled answer, and no ACK after it. */
    await sleep(2000);
    const after = L.allLines.slice(mark);
    expect(after.filter((l) => /label=w5rm/.test(l))).toHaveLength(1);
    expect(after.filter((l) => / ACK\s*$/.test(l))).toHaveLength(0);
  }, 30000);

  it('a labeled local miss that succeeds answers with one labeled echo, no ACK', async () => {
    const K = await plain(HUB, 'w5k', [...CH_CAPS, 'labeled-response']);
    clients.push(K);
    K.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await K.waitForNumeric('381', 8000);
    K.send(`JOIN ${chan}`);
    await K.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    const redactM3 = ` REDACT ${chan} ${M3}`;
    const mark = K.allLines.length;
    K.send(`@label=w5ok REDACT ${chan} ${M3} :w5 labeled`);
    const echo = await K.waitForLine(new RegExp(`label=w5ok|FAIL REDACT`), 12000);
    expect(echo).toMatch(new RegExp(`^@(\\S*;)?label=w5ok[; ].*${reEscape(redactM3)} `));
    const live = await W.waitForLine(new RegExp(reEscape(redactM3)), 8000);
    await sleep(2000);
    const after = K.allLines.slice(mark);
    expect(after.filter((l) => /label=w5ok/.test(l))).toHaveLength(1);
    expect(after.filter((l) => / ACK\s*$/.test(l))).toHaveLength(0);
    /* The witness's line is the same event, and carries no label. */
    expect(tagOf(echo, 'msgid')).toBeTruthy();
    expect(tagOf(live, 'msgid')).toBe(tagOf(echo, 'msgid'));
    expect(tagOf(live, 'time')).toBe(tagOf(echo, 'time'));
    expect(live).not.toMatch(/label=/);
  }, 30000);

  it('a local repeat echoes under the first REDACT event', async () => {
    /* The leaf stores M2: S's REDACT there takes the local found path. */
    const redactM2 = ` REDACT ${chan} ${M2}`;
    S.send(`REDACT ${chan} ${M2} :w5 local`);
    const first = await S.waitForLine(new RegExp(`${reEscape(redactM2)}|FAIL REDACT`), 12000);
    expect(first).not.toMatch(/FAIL/);
    S.send(`REDACT ${chan} ${M2} :w5 local again`);
    const again = await S.waitForLine(new RegExp(`${reEscape(redactM2)}|FAIL REDACT`), 12000);
    expect(again).not.toMatch(/FAIL/);
    expect(tagOf(first, 'msgid')).toBeTruthy();
    expect(tagOf(again, 'msgid')).toBe(tagOf(first, 'msgid'));
    expect(tagOf(again, 'time')).toBe(tagOf(first, 'time'));
  }, 30000);

  /* Push B fold-in N3: a msgid no store can hold (HISTORY_MSGID_LEN, 64) is
   * refused at once.  One with a valid time prefix used to make the store's
   * key builder fail, the lookup read as a store error, and the "trust the
   * client" path stored, showed and relayed the REDACT with no
   * authorization at all -- P is neither the author nor an op. */
  it('an over-long msgid fails UNKNOWN_MSGID: nothing shown, relayed or stored', async () => {
    const long = M + 'A'.repeat(300 - M.length);   /* 300 chars, M's valid time prefix */
    const seen = W.allLines.length;
    P.send(`REDACT ${chan} ${long} :w5 long`);
    const answer = await P.waitForLine(new RegExp(`FAIL REDACT|${reEscape(` REDACT ${chan} ${long}`)}`), 12000);
    expect(answer).toMatch(new RegExp(`FAIL REDACT UNKNOWN_MSGID ${reEscape(`${chan} ${long}`)} :Message not found`));
    await sleep(2000);
    expect(W.allLines.slice(seen).some((l) => l.includes(` REDACT ${chan} ${long}`)), 'the leaf showed it').toBe(false);
    expect((await pageView(HUB, chan, long, 'no such row')).redactRows, 'the hub stored it').toBe(0);
  }, 40000);

  /* W5 Task 5 (R23): the requesting hub keeps case 1's REDACT as a
   * tombstone, as every other store does when the relayed REDACT reaches
   * it (the requester never receives its own relay).  Read from the hub's
   * own store, the leaf split away so the page cannot federate to it.
   * Last: the split stores netsplit rows the other cases' pages would see. */
  it('the hub keeps the REDACT of a row it never stored as a tombstone', async () => {
    let view: { contentVisible: boolean; redactRows: number } | undefined;
    await acrossLeafSplit(O, async () => {
      view = await pageView(HUB, chan, M, 'w5-remote-miss');
    });
    expect(view).toEqual({ contentVisible: false, redactRows: 1 });
  }, 120000);
});
