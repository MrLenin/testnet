/**
 * W5 Task 15: redaction and context on history pages (F-2, F-3, F-6, F-7).
 *
 * A history page is its rows plus their context (history_attach_context: the
 * reactions and REDACTs that hang on each row, whatever their own time),
 * spliced with the context the peers send (the page leg's CH C, the children
 * request's CH Q K), then filtered for redaction and presence.
 *
 *   F-6  The redaction filter collected at most 100 REDACT targets: a page
 *        carrying more REDACT rows showed the redacted originals past the
 *        100th, text and all (privacy).  The bed runs CHATHISTORY_MAX 1000.
 *   F-2  No context of context is ever attached, so a reaction's own REDACT
 *        reaches a page only when its time falls on the page: a redacted
 *        reaction shown as context.  Now every context reaction is checked
 *        against this server's store (REDACTs reach every store, tombstones
 *        included).
 *   F-7  A redacted parent was dropped and its context reactions were still
 *        sent, after the row before it.
 *   F-3  The page leg's CH C table holds 64 declarations: a context child
 *        past the 64th arrived undeclared and was merged as an ordinary row
 *        (counted, at its own time, pushing a real row off the page).  Now a
 *        page-leg row whose own content names a parent on the page is context.
 *
 * F-4 (page-leg context counted against the row cap) needs more than 500
 * page-leg rows; it is covered by CMocka (chathistory_merge_cmocka: the two
 * budgets).
 *
 * Shapes:
 *   - one server (the hub): F-6, F-2, F-7;
 *   - the children residue (buildResidue, W5 Task 14): a reaction only the
 *     leaf holds, to a row only the hub holds, reaches hub pages through the
 *     children request; a reaction only the leaf holds to a row both hold
 *     comes on the page leg and the children request (F-2, F-7);
 *   - rows only the leaf holds (the hub never had a member): the hub's page
 *     fans out and the leaf's page leg brings the rows and their declared
 *     context (F-2, F-7, F-3).
 *
 * Requesters negotiate CH_MSG_CAPS (no event-playback), so JOIN/PART rows
 * never fill a page.  PRIVMSG, TAGMSG and REDACT accrue fakelag even for an
 * oper (MFLG_SLOW), so many lines are said by many plain clients at once;
 * each channel keeps an authenticated member (prod runs
 * CHATHISTORY_REQUIRE_AUTH), and a plain sender redacts its own messages
 * (the unauthenticated sender-mask rule).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  releaseTestAccount,
  bouncerDisableHold,
  uniqueChannel,
  uniqueId,
  RawSocketClient,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_MSG_CAPS,
  authed,
  plain,
  say,
  history,
  sleep,
  tagOf,
  buildResidue,
  type Residue,
} from '../helpers/chathistory-bed.js';

/** Regex-escape a channel name or msgid. */
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function quit(c: RawSocketClient): void {
  try {
    c.send('QUIT');
    c.close();
  } catch {
    /* already gone */
  }
}

/** React to `parent` in `chan` on `c` (+draft/reply, +draft/react=`text`); the reaction's msgid from its echo. */
async function react(c: RawSocketClient, chan: string, parent: string, text: string): Promise<string> {
  const start = c.allLines.length;
  c.send(`@+draft/reply=${parent};+draft/react=${text} TAGMSG ${chan}`);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(50);
    const echo = c.allLines.slice(start)
      .find((l) => / TAGMSG /.test(l) && l.includes(`+draft/react=${text}`) && !/^@[^ ]*batch=/.test(l));
    if (echo) {
      const id = tagOf(echo, 'msgid');
      expect(id, `the reaction's echo carries a msgid:\n${echo}`).toBeTruthy();
      return id!;
    }
  }
  throw new Error(`no echo for the reaction ${text}`);
}

/** REDACT `msgid` in `chan` on `c` and wait for the REDACT to come back. */
async function redact(c: RawSocketClient, chan: string, msgid: string): Promise<void> {
  const start = c.allLines.length;
  c.send(`REDACT ${chan} ${msgid}`);
  const ok = new RegExp(` REDACT ${esc(chan)} ${esc(msgid)}`, 'i');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(50);
    const lines = c.allLines.slice(start);
    const fail = lines.find((l) => / FAIL REDACT /.test(l) && l.includes(msgid));
    if (fail) throw new Error(`REDACT ${msgid} failed: ${fail}`);
    if (lines.some((l) => ok.test(l) && !/^@[^ ]*batch=/.test(l))) return;
  }
  throw new Error(`no REDACT echo for ${msgid}`);
}

/** The msgid of the TAGMSG `c` sent (its own echo) carrying +draft/react=`text`. */
function reactionId(c: RawSocketClient, text: string): string {
  const echo = c.allLines
    .find((l) => / TAGMSG /.test(l) && l.includes(`+draft/react=${text}`) && !/^@[^ ]*batch=/.test(l));
  const id = echo ? tagOf(echo, 'msgid') : undefined;
  if (!id) throw new Error(`no echo of the reaction ${text} on its sender`);
  return id;
}

/** The chathistory batch lines on `c` since `start`. */
function batchLines(c: RawSocketClient, start: number): string[] {
  return c.allLines.slice(start).filter((x) => /^@[^ ]*batch=hist/.test(x));
}

/** The batch's TAGMSG lines since `start` that carry `text`. */
function reactionLines(c: RawSocketClient, start: number, text: string): string[] {
  return batchLines(c, start).filter((x) => / TAGMSG /.test(x) && x.includes(text));
}

/** The batch's REDACT lines since `start` that name `msgid`. */
function redactLines(c: RawSocketClient, start: number, msgid: string): string[] {
  return batchLines(c, start).filter((x) => / REDACT /.test(x) && x.includes(msgid));
}

describe('chathistory: redaction and context on history pages (W5 Task 15)', () => {
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  /** `n` plain clients on `server` (CH_MSG_CAPS), each a member of `chan`:
   * fakelag is per connection, so many lines go out at once. */
  async function senders(server: typeof HUB, chan: string, n: number, prefix: string): Promise<RawSocketClient[]> {
    const cs = await Promise.all(Array.from({ length: n }, () => plain(server, prefix, CH_MSG_CAPS)));
    for (const c of cs) track(c);
    await Promise.all(cs.map(async (c) => {
      c.send(`JOIN ${chan}`);
      await c.waitForJoin(chan, undefined, 30_000);
    }));
    return cs;
  }

  afterAll(async () => {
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

  describe('on one server (the hub)', () => {
    let a: RawSocketClient;
    const id = uniqueId();
    const t = (s: string): string => `${s}-${id}`;

    beforeAll(async () => {
      a = track(await authed(HUB, 'rca', pool, undefined, CH_MSG_CAPS));
      holds.push(a);
    }, 60_000);

    it('F-6: a page carrying 120 REDACT rows shows none of the 120 redacted texts', async () => {
      const chan = uniqueChannel('rc6');
      a.send(`JOIN ${chan}`);
      await a.waitForJoin(chan);
      await sleep(300);
      // 24 senders, 5 messages each, each redacting its own five.
      const ss = await senders(HUB, chan, 24, 'rcs');
      await Promise.all(ss.map(async (s, i) => {
        const mine: string[] = [];
        for (let j = 0; j < 5; j++) mine.push(await say(s, chan, t(`m${i}x${j}`)));
        for (const m of mine) await redact(s, chan, m);
      }));
      await sleep(1000);

      const start = a.allLines.length;
      const page = await history(a, `LATEST ${chan} * 300`);
      const shown = page.rows.filter((x) => x.text.includes(id)).map((x) => x.text);
      expect(shown, 'no redacted text is shown').toEqual([]);
      // The REDACT rows themselves are kept, as before (one per message).
      const redacts = batchLines(a, start).filter((x) => / REDACT /.test(x));
      expect(redacts.length, 'the 120 REDACT rows are on the page').toBe(120);
    }, 180_000);

    it('F-2: a reaction redacted after the page ends is not shown as context', async () => {
      const chan = uniqueChannel('rc2');
      a.send(`JOIN ${chan}`);
      await a.waitForJoin(chan);
      await sleep(300);
      const m = await say(a, chan, t('M2'));
      const x = await say(a, chan, t('X2'));
      // Both reactions come after x: off a page that ends before x, as
      // context of m only.  The second one's REDACT is off the page too.
      await react(a, chan, m, t('R2keep'));
      const r = await react(a, chan, m, t('R2gone'));
      await redact(a, chan, r);
      await sleep(500);

      const start = a.allLines.length;
      const page = await history(a, `BEFORE ${chan} msgid=${x} 10`);
      expect(page.rows.map((y) => y.text)).toEqual([t('M2')]);
      const kept = reactionLines(a, start, t('R2keep'));
      expect(kept.length, 'an unredacted reaction is still context').toBe(1);
      expect(kept[0]).toMatch(/draft\/chathistory-context/);
      expect(reactionLines(a, start, t('R2gone')), 'the redacted reaction is not shown').toEqual([]);
    }, 60_000);

    it('a reaction with 40 reactions of its own is still shown as context; redacted, it is hidden (S2, fix round 1)', async () => {
      // The F-2 lookup walks the reaction's own children.  Anyone could
      // hang more children on a reaction than the walk reads; that must
      // not hide it.  The REDACT among 40 children is still found.
      const chan = uniqueChannel('rcs2');
      a.send(`JOIN ${chan}`);
      await a.waitForJoin(chan);
      await sleep(300);
      const m = await say(a, chan, t('MS2'));
      const x = await say(a, chan, t('XS2'));
      const rKeep = await react(a, chan, m, t('RS2keep'));
      const rGone = await react(a, chan, m, t('RS2gone'));
      const ss = await senders(HUB, chan, 10, 'rcq');
      await Promise.all(ss.map(async (s, i) => {
        for (let j = 0; j < 4; j++) {
          await react(s, chan, rKeep, t(`k${i}x${j}`));
          await react(s, chan, rGone, t(`g${i}x${j}`));
        }
      }));
      await redact(a, chan, rGone);
      await sleep(500);

      const start = a.allLines.length;
      const page = await history(a, `BEFORE ${chan} msgid=${x} 10`);
      expect(page.rows.map((y) => y.text)).toEqual([t('MS2')]);
      const kept = reactionLines(a, start, t('RS2keep'));
      expect(kept.length, 'the reaction with 40 children is shown').toBe(1);
      expect(kept[0]).toMatch(/draft\/chathistory-context/);
      expect(reactionLines(a, start, t('RS2gone')), 'the redacted one (40 children) is not').toEqual([]);
    }, 120_000);

    it('a client without draft/message-redaction: the redacted message is hidden and no REDACT line reaches it (M-1)', async () => {
      // Its type mask leaves REDACT rows out of the walk, but the REDACT
      // still comes as context and the filter runs first; the replay then
      // strips REDACT lines for this client (should_send_message_type).
      const chan = uniqueChannel('rcnr');
      a.send(`JOIN ${chan}`);
      await a.waitForJoin(chan);
      await sleep(300);
      const m = await say(a, chan, t('MNR'));
      const x = await say(a, chan, t('XNR'));
      await redact(a, chan, m);
      await sleep(500);
      const b = track(await plain(HUB, 'rcnr', CH_MSG_CAPS.filter((c) => c !== 'draft/message-redaction')));
      b.send(`JOIN ${chan}`);
      await b.waitForJoin(chan);
      await sleep(300);
      const start = b.allLines.length;
      const page = await history(b, `BEFORE ${chan} msgid=${x} 10`);
      expect(page.rows.map((y) => y.text), 'the redacted message is hidden').toEqual([]);
      expect(batchLines(b, start).filter((l) => / REDACT /.test(l)), 'no REDACT line').toEqual([]);
      expect(b.allLines.slice(start).some((l) => / REDACT /.test(l)), 'none outside the batch either').toBe(false);
    }, 60_000);

    it('F-7: the reactions to a redacted message are not shown', async () => {
      const chan = uniqueChannel('rc7');
      a.send(`JOIN ${chan}`);
      await a.waitForJoin(chan);
      await sleep(300);
      const m = await say(a, chan, t('M7'));
      const x = await say(a, chan, t('X7'));
      await react(a, chan, m, t('R7'));
      await redact(a, chan, m);
      await sleep(500);

      const start = a.allLines.length;
      const page = await history(a, `BEFORE ${chan} msgid=${x} 10`);
      expect(page.rows.map((y) => y.text), 'the redacted message is not shown').toEqual([]);
      expect(reactionLines(a, start, t('R7')), 'nor its reaction').toEqual([]);
      // The REDACT is kept, as before.
      expect(redactLines(a, start, m).length, 'the REDACT row stays').toBe(1);
    }, 60_000);
  });

  describe('federated: the children residue (W5 Task 14)', () => {
    let r: Residue;

    beforeAll(async () => {
      r = await buildResidue(pool, { track, holds, prefix: 'rx' });
    }, 180_000);

    it('a peer\'s in-span reaction stays an ordinary row, as on a local page (F-3 narrowed, fix round 1)', async () => {
      // r2 reacts to l1, which both stores hold; only the leaf holds r2.
      // The hub's LATEST page fans out (the hub's gap) and the leaf's own
      // page holds r2 as a row -- never declared.  It stays a row, at its
      // own time (after l3), once; the children request's copy is the
      // same message and goes.
      const start = r.h2.allLines.length;
      const page = await history(r.h2, `LATEST ${r.chan} * 50`);
      expect(page.rows.map((x) => x.text)).toEqual(
        [r.t('p0'), r.t('parent'), r.t('l1'), r.t('l2'), r.t('l3')]);
      const lines = batchLines(r.h2, start);
      const r2 = lines.filter((x) => / TAGMSG /.test(x) && x.includes(r.t('r2')));
      expect(r2.length, 'r2 once').toBe(1);
      expect(r2[0], 'an ordinary row, not context').not.toMatch(/draft\/chathistory-context/);
      const i2 = lines.findIndex((x) => / TAGMSG /.test(x) && x.includes(r.t('r2')));
      const i3 = lines.findIndex((x) => / PRIVMSG /.test(x) && x.includes(r.t('l3')));
      expect(i2, 'at its own time, after l3').toBeGreaterThan(i3);
      expect(page.partial).toBe(false);
    }, 90_000);

    it('F-2: a redacted reaction the leaf alone holds, to a row the hub alone holds, is not shown', async () => {
      // The children request brings `r` (the leaf answers for `parent`).
      // L redacts it on the leaf; the hub keeps the REDACT as a tombstone.
      await redact(r.l, r.chan, reactionId(r.l, r.t('r')));
      await sleep(1500);
      const start = r.h2.allLines.length;
      const page = await history(r.h2, `BEFORE ${r.chan} timestamp=${r.tMid} 50`);
      expect(page.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent')]);
      expect(reactionLines(r.h2, start, r.t('r')), 'the redacted reaction is not shown').toEqual([]);
      expect(page.end, 'context loss is never partial: the end tag stays').toBe(true);
      expect(page.partial).toBe(false);
    }, 90_000);

    it('F-7: the leaf\'s reaction to a redacted row both hold is not shown (page leg and children request)', async () => {
      // r2 reacts to l1; the leaf declares it on its own AROUND page and the
      // children request brings it again.  L redacts l1.
      await redact(r.l, r.chan, r.l1);
      await sleep(1500);
      const start = r.h2.allLines.length;
      const page = await history(r.h2, `AROUND ${r.chan} msgid=${r.parent} 3`);
      expect(page.rows.map((x) => x.text), 'l1 is not shown').toEqual([r.t('p0'), r.t('parent')]);
      expect(reactionLines(r.h2, start, r.t('r2')), 'nor its reaction').toEqual([]);
      expect(page.partial).toBe(false);
    }, 90_000);
  });

  describe('federated: rows only the leaf holds (the page leg)', () => {
    const id = uniqueId();
    const t = (s: string): string => `${s}-${id}`;
    const chanB = uniqueChannel('rcb');
    const chanC = uniqueChannel('rcc');
    const N_CTX = 70;
    let h: RawSocketClient;
    let tCut = '';
    let q = '';
    let q2 = '';

    beforeAll(async () => {
      // The hub never has a member while these are said: neither the rows
      // nor the reactions reach it; only the REDACTs do (every store keeps
      // one, as a tombstone where the message is not held).
      const l = track(await authed(LEAF, 'rcl', pool, undefined, CH_MSG_CAPS));
      holds.push(l);
      for (const c of [chanB, chanC]) {
        l.send(`JOIN ${c}`);
        await l.waitForJoin(c);
      }
      await sleep(300);
      q = await say(l, chanB, t('q'));
      q2 = await say(l, chanB, t('q2'));
      const q3 = await say(l, chanC, t('q3'));
      await sleep(1100);
      tCut = new Date().toISOString();
      await sleep(1100);
      // After tCut: off a BEFORE tCut page, context of their parents only.
      await react(l, chanB, q, t('rqkeep'));
      const rq = await react(l, chanB, q, t('rqgone'));
      await react(l, chanB, q2, t('rq2'));
      // N_CTX reactions to q3, from 10 senders at once (7 each).
      const ss = await senders(LEAF, chanC, 10, 'rcr');
      await Promise.all(ss.map(async (s, i) => {
        for (let j = 0; j < N_CTX / 10; j++) await react(s, chanC, q3, t(`c${i}x${j}`));
      }));
      await redact(l, chanB, rq);
      await redact(l, chanB, q2);
      await sleep(1500);

      h = track(await plain(HUB, 'rch', CH_MSG_CAPS));
      for (const c of [chanB, chanC]) {
        h.send(`JOIN ${c}`);
        await h.waitForJoin(c);
      }
      await sleep(500);
    }, 180_000);

    it('F-2: a redacted reaction the leaf declares as context is not shown', async () => {
      const start = h.allLines.length;
      const page = await history(h, `BEFORE ${chanB} timestamp=${tCut} 10`);
      expect(page.rows.map((x) => x.text)).toEqual([t('q')]);
      const kept = reactionLines(h, start, t('rqkeep'));
      expect(kept.length, 'an unredacted reaction is still context').toBe(1);
      expect(kept[0]).toMatch(/draft\/chathistory-context/);
      expect(kept[0]).toContain(`+draft/reply=${q}`);
      expect(reactionLines(h, start, t('rqgone')), 'the redacted reaction is not shown').toEqual([]);
      expect(page.end).toBe(true);
      expect(page.partial).toBe(false);
    }, 60_000);

    it('F-7: the leaf\'s reaction to a message it redacted is not shown', async () => {
      const start = h.allLines.length;
      const page = await history(h, `BEFORE ${chanB} timestamp=${tCut} 10`);
      expect(page.rows.map((x) => x.text), 'q2 is not shown').toEqual([t('q')]);
      expect(reactionLines(h, start, t('rq2')), 'nor its reaction').toEqual([]);
      expect(redactLines(h, start, q2).length, 'the REDACT row stays').toBe(1);
    }, 60_000);

    it(`F-3: ${N_CTX} context children of one row are all context: none is an ordinary row, the end tag kept`, async () => {
      const start = h.allLines.length;
      const page = await history(h, `BEFORE ${chanC} timestamp=${tCut} 5`);
      expect(page.rows.map((x) => x.text), 'the page is its one row').toEqual([t('q3')]);
      const lines = batchLines(h, start);
      const reacts = lines.filter((x) => / TAGMSG /.test(x) && x.includes(id));
      expect(reacts.length, 'every reaction once').toBe(N_CTX);
      const plainRows = reacts.filter((x) => !/draft\/chathistory-context/.test(x));
      expect(plainRows, 'no reaction is an ordinary row').toEqual([]);
      const qi = lines.findIndex((x) => x.includes(t('q3')));
      expect(lines.slice(qi + 1).every((x) => / TAGMSG /.test(x)), 'all after their parent').toBe(true);
      expect(page.end, 'its rows are complete: the end tag stays').toBe(true);
      expect(page.partial).toBe(false);
    }, 60_000);
  });
});
