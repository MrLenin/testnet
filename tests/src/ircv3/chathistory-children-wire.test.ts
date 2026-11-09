/**
 * W5 Task 14, on the wire: the children request (`CH Q <chan> K`), its
 * capability (`CH A S <days> K`), and the middle hop that carries a CH Q's
 * trailing parameter.
 *
 *   - A store whose CH A S lacks K is never sent a children request: the
 *     leaf's CHATHISTORY_FED_CHILDREN switch drops K from its CH A S at its
 *     next link, so the hub asks it nothing and the residue's reaction stays
 *     missing; with the switch back on and a relink it is asked again.
 *   - The hub forwards a K line addressed to the leaf whole -- its msgid
 *     list is the line's trailing parameter, which a middle hop used to drop
 *     (it re-emitted the parameters only up to the type mask).  The leaf
 *     answers from its reply index: a CH C declaration of each child under
 *     the parent it was asked about, the child row, and one E after the
 *     request's last (`*`) line.
 *   - The same forward fix keeps a federated SEARCH's selectors (F-1): the
 *     far store used to get none and matched every row.
 *
 * A fake server linked to the hub (flags `v`) is the requester.  It never
 * sends `CH A S`: a storage ad would leave an absence open on the hub and
 * the leaf after its SQUIT (clear_server_ad), and every later page on the
 * bed would be partial.  Runs alone, under RUN_RESTART_TESTS=1 (fake link,
 * leaf SQUITs).
 *
 * Not built on the bed (pinned by review; no-silent-defer):
 *   - a K-capable store that never answers K: it needs a K-capable store
 *     that ignores K, and a fake store leaves an open absence (the
 *     fed_timeout_callback count and the both-legs completion rule);
 *   - the K-alone start (a page no store's retention covers, K still sent):
 *     it needs stores with different retention;
 *   - the K-leg declaration table overflowing (more than 16 in flight).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  uniqueChannel,
  uniqueId,
  releaseTestAccount,
  bouncerDisableHold,
  parsedServerLines,
  RawSocketClient,
} from '../helpers/index.js';
import {
  LEAF_NAME,
  history,
  sleep,
  splitLeaf,
  healLeaf,
  buildResidue,
  type Residue,
} from '../helpers/chathistory-bed.js';
import { restoreLinks } from '../helpers/topology.js';
import { setFeature, adFeatures } from '../helpers/trim-stats.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN_RESTART = process.env.RUN_RESTART_TESTS === '1';

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The value a boolean feature has on `op`'s server (GET), 'TRUE' or 'FALSE'. */
async function featureNow(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 5000);
  return /: TRUE/.test(r.raw) ? 'TRUE' : 'FALSE';
}

/**
 * After a relink the leaf's absence stays open until its burst has ended
 * (Task 12), and a page then is partial: wait (<= 60 s) until a probe page
 * on a fresh channel of `c`'s is not (chathistory-recv-windows.test.ts).
 */
async function waitLeafAbsenceClosed(c: RawSocketClient): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const probe = uniqueChannel('kwp');
    c.send(`JOIN ${probe}`);
    await c.waitForJoin(probe);
    const p = await history(c, `LATEST ${probe} * 10`);
    c.send(`PART ${probe}`);
    if (!p.partial) return;
    if (Date.now() >= deadline) throw new Error('the leaf\'s absence never closed');
    await sleep(2000);
  }
}

/** SQUIT the leaf from the hub and CONNECT it back, then wait for its absence to close. */
async function relinkLeaf(opHub: RawSocketClient, c: RawSocketClient): Promise<void> {
  let linked = true;
  try {
    await splitLeaf(opHub);
    linked = false;
    await sleep(1000);
    await healLeaf(opHub);
    linked = true;
  } finally {
    if (!linked) await restoreLinks([LEAF_NAME]);
  }
  await waitLeafAbsenceClosed(c);
}

/** A reply line from the leaf to the fake (an optional `@tags ` prefix). */
const reply = (body: string): RegExp => new RegExp(`^(?:@\\S+ )?\\S+ CH ${body}`);

describe.skipIf(!RUN_RESTART)('the children request on the wire (W5 Task 14)', () => {
  let fake: FakeServer;
  let leafNum = '';
  let r: Residue;
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    fake = await linkFakeServer({ flags: 'v' });
    const s = fake.lines
      .map((l) => / S leaf\.fractalrealities\.net \d+ \d+ \d+ [JP]\d+ (\S\S)/.exec(l))
      .find((m) => m);
    if (!s) throw new Error(`the hub's burst named no leaf: ${fake.lines.slice(0, 20).join(' | ')}`);
    leafNum = s[1];
    r = await buildResidue(pool, { track, holds, prefix: 'kw' });
  }, 240_000);

  afterAll(async () => {
    if (fake) await fake.squit('children wire done');
    if (r) {
      try {
        r.opLeaf.send('SET CHATHISTORY_FED_CHILDREN TRUE');
      } catch {
        /* gone */
      }
    }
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
    for (const a of pool) releaseTestAccount(a);
  }, 60_000);

  it('the hub forwards a children request to the leaf whole, and the leaf answers it', async () => {
    const num = fake.numeric;
    const reqid = `${num}7K`;
    const from = fake.mark();
    fake.send(`${num} CH Q ${r.chan} K * 500 ${reqid} ${leafNum} * P${num}AAA 0 :${r.parent}`);
    const e = await fake.waitFor((l) => reply(`E ${reqid} `).test(l), 15_000, from);
    const lines = fake.lines.slice(from);
    const ci = lines.findIndex((l) => reply(`C ${reqid} ${esc(r.parent)} \\S+ :`).test(l));
    expect(ci, `the leaf declared a child of parent: ${lines.join(' | ')}`).toBeGreaterThanOrEqual(0);
    expect(lines[ci]).toContain(`draft/react=${r.t('r')}`);
    const rid = /C \S+ \S+ (\S+) :/.exec(lines[ci])![1];
    const ri = lines.findIndex((l) => reply(`(R|Z|B) ${reqid} ${esc(rid)} `).test(l));
    expect(ri, 'the child row follows its declaration').toBeGreaterThan(ci);
    expect(e).toMatch(reply(`E ${reqid} :?1(\\s|$)`));
  }, 60_000);

  it('a children request whose list is split over lines is answered once, after the last', async () => {
    const num = fake.numeric;
    const reqid = `${num}8K`;
    const from = fake.mark();
    fake.send(`${num} CH Q ${r.chan} K + 500 ${reqid} ${leafNum} * P${num}AAA 0 :${r.p0}`);
    fake.send(`${num} CH Q ${r.chan} K * 500 ${reqid} ${leafNum} * P${num}AAA 0 :${r.parent}`);
    await fake.waitFor((l) => reply(`E ${reqid} `).test(l), 15_000, from);
    await sleep(2000);   // a second E would have come by now
    const lines = fake.lines.slice(from);
    const es = lines.map((l, i) => (reply(`E ${reqid} `).test(l) ? i : -1)).filter((i) => i >= 0);
    expect(es.length, 'one E for the request').toBe(1);
    const ci = lines.findIndex((l) => reply(`C ${reqid} ${esc(r.parent)} \\S+ :`).test(l));
    expect(ci, `the reaction is declared: ${lines.join(' | ')}`).toBeGreaterThanOrEqual(0);
    const rid = /C \S+ \S+ (\S+) :/.exec(lines[ci])![1];
    const ri = lines.findIndex((l) => reply(`(R|Z|B) ${reqid} ${esc(rid)} `).test(l));
    expect(ri, 'the child row').toBeGreaterThan(ci);
    expect(es[0], 'the E comes after the declaration and the row').toBeGreaterThan(ri);
  }, 60_000);

  it('a SEARCH relayed through the hub keeps its selectors', async () => {
    const num = fake.numeric;
    const nowSec = Math.floor(Date.now() / 1000) + 5;
    // A selector nothing matches: no row.
    let reqid = `${num}9`;
    let from = fake.mark();
    fake.send(`${num} CH Q ${r.chan} S ${nowSec}.000 10 ${reqid} ${leafNum} * P${num}AAA 0 :text=nomatch-${uniqueId()}`);
    let e = await fake.waitFor((l) => reply(`E ${reqid} `).test(l), 15_000, from);
    let rows = fake.lines.slice(from).filter((l) => reply(`(R|Z|B) ${reqid} `).test(l));
    expect(rows, 'no row matches the selector').toEqual([]);
    expect(e).toMatch(reply(`E ${reqid} :?0(\\s|$)`));
    // l2's text: exactly that row.
    reqid = `${num}10`;
    from = fake.mark();
    fake.send(`${num} CH Q ${r.chan} S ${nowSec}.000 10 ${reqid} ${leafNum} * P${num}AAA 0 :text=${r.t('l2')}`);
    e = await fake.waitFor((l) => reply(`E ${reqid} `).test(l), 15_000, from);
    rows = fake.lines.slice(from).filter((l) => reply(`(R|Z|B) ${reqid} `).test(l));
    expect(rows.length, `one row: ${rows.join(' | ')}`).toBe(1);
    expect(rows[0]).toContain(r.t('l2'));
  }, 60_000);

  it('a store whose ad lacks K is asked no children; with K back it is', async () => {
    const page = async (): Promise<{ lines: string[]; end: boolean; partial: boolean; rows: string[]; mark: string }> => {
      await sleep(1000);
      const mark = new Date().toISOString();
      const start = r.h2.allLines.length;
      const p = await history(r.h2, `BEFORE ${r.chan} timestamp=${r.tMid} 50`);
      await sleep(500);
      return {
        lines: r.h2.allLines.slice(start)
          .filter((x) => /^@[^ ]*batch=hist/.test(x) && / TAGMSG /.test(x) && x.includes(r.t('r'))),
        end: p.end,
        partial: p.partial,
        rows: p.rows.map((x) => x.text),
        mark,
      };
    };
    const kRe = new RegExp(` CH Q ${esc(r.chan)} K `, 'i');
    const bRe = new RegExp(` CH Q ${esc(r.chan)} B `, 'i');

    await setFeature(r.opLeaf, 'CHATHISTORY_FED_CHILDREN', 'FALSE');
    try {
      expect(await featureNow(r.opLeaf, 'CHATHISTORY_FED_CHILDREN'), 'the switch is off on the leaf').toBe('FALSE');
      await relinkLeaf(r.opHub, r.h2);
      expect(await adFeatures(r.opHub, LEAF_NAME), 'the leaf\'s ad has no K').not.toContain('K');

      const off = await page();
      expect(off.rows).toEqual([r.t('p0'), r.t('parent')]);
      expect(off.lines, 'no children asked: no reaction').toEqual([]);
      expect(off.end).toBe(true);
      expect(off.partial).toBe(false);
      const parsed = parsedServerLines('nefarious2', off.mark);
      expect(parsed.filter((l) => bRe.test(l)).length, 'the page query still went to the leaf').toBe(1);
      expect(parsed.filter((l) => kRe.test(l)), 'no children request').toEqual([]);
    } finally {
      await setFeature(r.opLeaf, 'CHATHISTORY_FED_CHILDREN', 'TRUE');
    }
    expect(await featureNow(r.opLeaf, 'CHATHISTORY_FED_CHILDREN'), 'the switch restored').toBe('TRUE');
    await relinkLeaf(r.opHub, r.h2);
    expect(await adFeatures(r.opHub, LEAF_NAME), 'K is back in the leaf\'s ad').toContain('K');

    const on = await page();
    expect(on.rows).toEqual([r.t('p0'), r.t('parent')]);
    expect(on.lines.length, 'the reaction is back as context').toBe(1);
    expect(on.lines[0]).toMatch(/draft\/chathistory-context/);
    expect(parsedServerLines('nefarious2', on.mark).filter((l) => kRe.test(l)).length,
      'one children request').toBe(1);
  }, 600_000);
});
