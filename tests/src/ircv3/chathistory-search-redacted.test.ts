/**
 * Hotfix 3: SEARCH (soju.im/search) never returns a redacted message.
 *
 * A REDACT does not touch the message it redacts: history_redact_message is
 * a no-op, the original row keeps its text, and the REDACT is a child row
 * linked to it through the reply index. A CHATHISTORY page hides the parent
 * by attaching its REDACT children and filtering (redact_filter_messages).
 * SEARCH never attached them: its walk admits only PRIVMSG / NOTICE /
 * MULTILINE rows, so the filter it ran never saw a REDACT row, and SEARCH
 * returned redacted messages with their original text -- locally, and from
 * a storage peer answering the federated search (CH Q * S).
 *
 * Fixed in the search walk itself: a row whose msgid is redacted is never a
 * match, and does not count toward the search's limit (only its scan cap),
 * so the answer is the next non-redacted matches.
 *
 * Prod graph on the bed: hub `nefarious` (F1), leaf `nefarious2` (F2). Each
 * channel keeps an authenticated speaker (prod runs CHATHISTORY_REQUIRE_AUTH;
 * REDACT needs an account anyway).
 *
 *  1. Local: M1 and M2 match, M1 is redacted: only M2 comes back, with in=
 *     and without it (the walk over every channel the requester is in).
 *  2. Federated: the rows exist on the leaf only (the hub has no member while
 *     they are said and redacted), so a hub member finds them only by asking
 *     the leaf. The kept row comes back (the fan-out happened); the redacted
 *     one does not, and the hub's parsed wire shows the leaf never sent it:
 *     the responder filters, not just the requester's merge.
 *  3. Limit: five matches, the newest two redacted; limit=3 returns the
 *     three non-redacted ones, not the newest three rows less two.
 *  4. A pin: a match with a reply and a reaction under it (children in the
 *     reply index, not REDACTs) is still returned, and so is the reply.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  releaseTestAccount,
  parsedServerLines,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_CAPS,
  authed,
  plain,
  say,
  sleep,
  tagOf,
} from '../helpers/chathistory-bed.js';

const CAPS = [...CH_CAPS, 'soju.im/search'];

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Hit {
  msgid: string;
  text: string;
}

/** `SEARCH <selectors>` on `c`: the rows of its `search` batch, ascending. */
async function search(c: RawSocketClient, selectors: string): Promise<Hit[]> {
  const start = c.allLines.length;
  c.send(`SEARCH ${selectors}`);
  const deadline = Date.now() + 12000;
  let id: string | undefined;
  for (;;) {
    await sleep(150);
    const lines = c.allLines.slice(start);
    if (!id) {
      const open = lines.find((l) => / BATCH \+\S+ search\b/.test(l));
      if (open) id = / BATCH \+(\S+) /.exec(open)![1];
    }
    if (id && lines.some((l) => new RegExp(` BATCH -${reEscape(id!)}\\s*$`).test(l))) break;
    if (lines.some((l) => / FAIL SEARCH /.test(l)) || Date.now() >= deadline) {
      throw new Error(`no search batch for ${selectors}:\n${lines.join('\n')}`);
    }
  }
  return c.allLines
    .slice(start)
    .filter((l) => l.includes(`batch=${id}`) && / (PRIVMSG|NOTICE) /.test(l))
    .map((l) => ({ msgid: tagOf(l, 'msgid') ?? '', text: l.slice(l.lastIndexOf(' :') + 2) }));
}

/** REDACT `msgid` in `chan` from `c` and wait for its echo (not a FAIL). */
async function redact(c: RawSocketClient, chan: string, msgid: string): Promise<void> {
  c.send(`REDACT ${chan} ${msgid} :hotfix3`);
  const answer = await c.waitForLine(
    new RegExp(`${reEscape(` REDACT ${chan} ${msgid}`)}|FAIL REDACT`),
    12000,
  );
  expect(answer, 'the REDACT was accepted').not.toMatch(/FAIL/);
}

async function join(c: RawSocketClient, chan: string): Promise<void> {
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
}

describe('SEARCH never returns a redacted message (hotfix 3)', () => {
  const pool: string[] = [];
  const clients: RawSocketClient[] = [];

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

  describe('on one server', () => {
    const chan = uniqueChannel('w5srl');
    let S: RawSocketClient;
    let M1: string;
    let M2: string;
    const lim: string[] = [];
    let P: string;
    let R: string;

    beforeAll(async () => {
      S = await authed(HUB, 'w5ss', pool, undefined, CAPS);
      clients.push(S);
      await join(S, chan);
      await sleep(500);
      M1 = await say(S, chan, 'w5srch-secret-alpha');
      M2 = await say(S, chan, 'w5srch-secret-beta');
      for (let i = 1; i <= 5; i++) lim.push(await say(S, chan, `w5srch-lim-${i}`));
      await redact(S, chan, M1);
      await redact(S, chan, lim[3]);
      await redact(S, chan, lim[4]);
      /* P gets two children in the reply index, neither a REDACT: a reply
       * R and a reaction. */
      P = await say(S, chan, 'w5srch-pin-parent');
      R = await say(S, chan, 'w5srch-pin-reply', `+draft/reply=${P}`);
      S.send(`@+draft/react=w5;+draft/reply=${P} TAGMSG ${chan}`);
      await S.waitForLine(new RegExp(`draft/react=w5.* TAGMSG ${reEscape(chan)}`), 8000);
      await sleep(1000);
    }, 60000);

    it('a redacted match is not returned; the next one is', async () => {
      const hits = await search(S, `in=${chan} text=w5srch-secret`);
      expect(hits.map((h) => h.msgid), 'the redacted M1 is absent').not.toContain(M1);
      expect(hits).toEqual([{ msgid: M2, text: 'w5srch-secret-beta' }]);
    }, 30000);

    it('nor without in= (every channel the requester is in)', async () => {
      const hits = await search(S, 'text=w5srch-secret');
      expect(hits.map((h) => h.text)).toEqual(['w5srch-secret-beta']);
    }, 30000);

    it('redacted matches do not count toward the limit', async () => {
      const hits = await search(S, `in=${chan} text=w5srch-lim limit=3`);
      expect(hits.map((h) => h.text)).toEqual(['w5srch-lim-1', 'w5srch-lim-2', 'w5srch-lim-3']);
      expect(hits.map((h) => h.msgid)).toEqual(lim.slice(0, 3));
    }, 30000);

    /* A pin (green before and after the fix): the redaction check walks
     * every child of a match, and a reply or a reaction is one too.  Only a
     * REDACT child hides the match; reading the others is no error. */
    it('a match whose children are a reply and a reaction is still returned', async () => {
      const hits = await search(S, `in=${chan} text=w5srch-pin`);
      expect(hits).toEqual([
        { msgid: P, text: 'w5srch-pin-parent' },
        { msgid: R, text: 'w5srch-pin-reply' },
      ]);
    }, 30000);
  });

  describe('over federation', () => {
    const chan = uniqueChannel('w5srf');
    let S: RawSocketClient;
    let H: RawSocketClient;
    let K: string;
    let M: string;

    beforeAll(async () => {
      /* The leaf alone stores these rows: the hub has no member while they
       * are said.  S redacts M on the leaf (its own store's found path). */
      S = await authed(LEAF, 'w5sf', pool, undefined, CAPS);
      clients.push(S);
      await join(S, chan);
      await sleep(500);
      K = await say(S, chan, 'w5srch-fed-kept');
      M = await say(S, chan, 'w5srch-fed-secret');
      await redact(S, chan, M);
      await sleep(1000);
      H = await plain(HUB, 'w5sh', CAPS);
      clients.push(H);
      await join(H, chan);
      await sleep(1000);
    }, 60000);

    it('the leaf answers the hub with the kept row only', async () => {
      const since = new Date(Date.now() - 1000).toISOString();
      const hits = await search(H, `in=${chan} text=w5srch-fed`);
      /* K is on the leaf only: finding it proves the search asked the leaf. */
      expect(hits).toEqual([{ msgid: K, text: 'w5srch-fed-kept' }]);
      /* The leaf's CH reply rows (R/Z, and B continuations) as the hub
       * parsed them: K went out, M never did. */
      await sleep(500);
      const rows = parsedServerLines('nefarious', since).filter((l) => / CH [RZB] \S+ \S+/.test(l));
      expect(rows.some((l) => l.includes(` ${K} `)), `the leaf sent K:\n${rows.join('\n')}`).toBe(true);
      expect(rows.filter((l) => l.includes(` ${M} `)), 'the leaf sent the redacted M').toEqual([]);
    }, 30000);
  });
});
