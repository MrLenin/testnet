/**
 * W5 Task 14: a federated channel page asks the stores that can answer it
 * for the children (reactions, REDACTs) of its own rows.
 *
 * Since W5 Task 13 a channel TAGMSG goes only toward links with a member
 * behind them, so a store holds a reaction only if it had a member when it
 * was said (or made it).  A reaction said on the leaf, while the hub had no
 * member, to a row only the hub holds (said while the leaf had no member)
 * reached no hub page: the page federated for its context (the hub did not
 * receive [row, now]), but the leaf's own page holds no such row, so the
 * leaf never declared the reaction as context -- and the page kept its end
 * tag.
 *
 * Now the hub lists, with the page query, the msgids of its own page rows
 * whose context range [row, now] it did not receive (newest first, the first
 * rejection takes every older row) and asks every store that advertised the
 * children feature (`CH A S <days> K`) for their children: `CH Q <chan> K`.
 * The leaf's reply index is keyed by the parent's msgid and written when the
 * child is stored, so it answers for a parent it never held.  The children
 * are spliced in as context, never counted, never partial, filtered at the
 * hub exactly as locally attached context (redaction, strict presence, the
 * client's caps).
 *
 * The residue (buildResidue): the hub holds p0 and parent (the leaf had no
 * member), both hold l1..l3, the leaf alone holds the reaction to parent.
 * Requesters negotiate CH_MSG_CAPS (no event-playback), so JOIN/PART rows
 * never fill a page.
 *
 * The capability-off path through a relink (the leaf's switch, its ad
 * without K) and the wire (a fake requester through the hub) are in
 * chathistory-children-wire.test.ts (RUN_RESTART_TESTS=1, alone).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  releaseTestAccount,
  bouncerDisableHold,
  parsedServerLines,
  ownNick,
  HUB_NAME,
  RawSocketClient,
  type ServerConfig,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_CAPS,
  CH_MSG_CAPS,
  LEAF_NAME,
  authed,
  plain,
  operOn,
  say,
  history,
  sleep,
  buildResidue,
  type Residue,
} from '../helpers/chathistory-bed.js';
import { setFeature, adFeatures } from '../helpers/trim-stats.js';

/** How long one STATS reply may take (the bed hub runs under valgrind). */
const STATS_REPLY_MS = 45_000;

/** Regex-escape a channel name (uniqueChannel: `#prefix-hex`). */
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The value a boolean feature has on `op`'s server (GET), 'TRUE' or 'FALSE'. */
async function featureNow(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 5000);
  return /: TRUE/.test(r.raw) ? 'TRUE' : 'FALSE';
}

function quit(c: RawSocketClient): void {
  try {
    c.send('QUIT');
    c.close();
  } catch {
    /* already gone */
  }
}

/**
 * `server`'s own store for `chan` (chathistory-local-interest.test.ts): an
 * oper there sets CHATHISTORY_FEDERATION FALSE (restored in finally), and a
 * fresh client with CH_CAPS joins and asks `CHATHISTORY LATEST chan * 100`.
 * Returns the batch's lines, minus the page client's own (its JOIN).
 */
async function localPage(server: ServerConfig, chan: string): Promise<string[]> {
  const op = await operOn(server);
  const prior = await featureNow(op, 'CHATHISTORY_FEDERATION');
  try {
    await setFeature(op, 'CHATHISTORY_FEDERATION', 'FALSE');
    const c = await plain(server, 'kpg', CH_CAPS);
    try {
      const me = ownNick(c);
      c.send(`JOIN ${chan}`);
      await c.waitForJoin(chan);
      await sleep(500);
      const start = c.allLines.length;
      c.send(`CHATHISTORY LATEST ${chan} * 100`);
      await c.waitForLine(/ BATCH -\S+\s*$|FAIL CHATHISTORY/, 15000);
      await sleep(200);
      return c.allLines
        .slice(start)
        .filter((l) => /^@[^ ]*batch=/.test(l) && !/ BATCH [+-]/.test(l))
        .filter((l) => !new RegExp(`^@\\S+ :${esc(me)}!`, 'i').test(l));
    } finally {
      quit(c);
    }
  } finally {
    op.send(`SET CHATHISTORY_FEDERATION ${prior === 'FALSE' ? 'FALSE' : 'TRUE'}`);
    await sleep(300);
    quit(op);
  }
}

/** `STATS chathistory <hub>`'s 249 texts. */
async function statsH(op: RawSocketClient): Promise<string[]> {
  op.clearRawBuffer();
  op.send(`STATS chathistory ${HUB_NAME}`);
  const lines: string[] = [];
  for (;;) {
    const m = await op.waitForParsedLine(
      (x) => x.command === '249' || x.command === '219', STATS_REPLY_MS);
    if (m.command === '219') break;
    lines.push(m.params[m.params.length - 1] ?? '');
  }
  return lines;
}

/** The Federation line's `started` and `context` counts (recv-windows' fedCounts). */
async function fedCounts(op: RawSocketClient): Promise<{ started: number; context: number }> {
  const lines = await statsH(op);
  const f = lines
    .map((l) => /Federation: started (\d+) \(unreceived \d+, short \d+, absence \d+, context (\d+)\), slot misses \d+/.exec(l))
    .find((m) => m);
  if (!f) throw new Error(`no Federation line in STATS chathistory:\n${lines.join('\n')}`);
  return { started: Number(f[1]), context: Number(f[2]) };
}

/** `H :  Federation children: asked N (lines N), rows N, dropped N, unanswered N`. */
async function fedChildren(op: RawSocketClient): Promise<{ asked: number; lines: number; rows: number } | undefined> {
  const m = (await statsH(op))
    .map((l) => /Federation children: asked (\d+) \(lines (\d+)\), rows (\d+), dropped \d+, unanswered \d+/.exec(l))
    .find((x) => x);
  return m ? { asked: Number(m[1]), lines: Number(m[2]), rows: Number(m[3]) } : undefined;
}

/** The chathistory batch lines on `c` since `start` that carry `text` as a TAGMSG. */
function reactionLines(c: RawSocketClient, start: number, text: string): string[] {
  return c.allLines.slice(start)
    .filter((x) => /^@[^ ]*batch=hist/.test(x) && / TAGMSG /.test(x) && x.includes(text));
}

/** The leaf's parsed `CH Q <chan> <sub> ` lines since `mark` (ISO). */
function leafQueries(chan: string, sub: string, mark: string): string[] {
  const re = new RegExp(` CH Q ${esc(chan)} ${sub} `, 'i');
  return parsedServerLines('nefarious2', mark).filter((l) => re.test(l));
}

/** A children request line: its msgid list.  The request id ends in K,
 * and, since a query goes out under an id of the store asked, in
 * `.<store>` after it. */
const K_LINE = (chan: string): RegExp =>
  new RegExp(` CH Q ${esc(chan)} K \\* \\d+ \\S+?K(?:\\.\\S+)? \\S+ \\* [PF]\\S+ \\S+ :(.*)$`, 'i');

/** A reply's request id without the store it was asked of. */
const legOf = (reqid: string): string => reqid.replace(/\.[^.]+$/, '');

describe('chathistory: a federated page asks K-capable stores for its rows\' children (W5 Task 14)', () => {
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };
  let r: Residue;
  let ops: RawSocketClient[] = [];
  const prior: Record<string, string> = {};

  beforeAll(async () => {
    const oh = track(await operOn(HUB));
    const ol = track(await operOn(LEAF));
    ops = [oh, ol];
    for (const [k, op] of [['hub', oh], ['leaf', ol]] as const) {
      for (const f of ['CHATHISTORY_FEDERATION', 'CHATHISTORY_STRICT_PRESENCE'])
        prior[`${k}:${f}`] = await featureNow(op, f);
    }
    r = await buildResidue(pool, { track, holds, prefix: 'kc' });
  }, 180_000);

  afterAll(async () => {
    // Restore what a case may have left: the switch defaults to TRUE.
    for (const [k, op] of [['hub', ops[0]], ['leaf', ops[1]]] as const) {
      if (!op) continue;
      try {
        op.send(`SET CHATHISTORY_FEDERATION ${prior[`${k}:CHATHISTORY_FEDERATION`] ?? 'TRUE'}`);
        op.send(`SET CHATHISTORY_STRICT_PRESENCE ${prior[`${k}:CHATHISTORY_STRICT_PRESENCE`] ?? 'FALSE'}`);
        op.send('SET CHATHISTORY_FED_CHILDREN TRUE');
      } catch {
        /* gone */
      }
    }
    await sleep(500);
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

  it('the residue holds: the leaf stores the reaction but not its parent, the hub the parent but not the reaction', async () => {
    const leaf = await localPage(LEAF, r.chan);
    expect(leaf.filter((l) => / TAGMSG /.test(l) && l.includes(r.t('r'))).length,
      'the leaf stored the reaction').toBe(1);
    expect(leaf.filter((l) => l.includes(r.t('parent')) || l.includes(r.t('p0'))),
      'the leaf holds neither p0 nor parent').toEqual([]);
    const hub = await localPage(HUB, r.chan);
    expect(hub.filter((l) => / PRIVMSG /.test(l) && l.includes(r.t('parent'))).length,
      'the hub stored parent').toBe(1);
    expect(hub.filter((l) => l.includes(r.t('r'))), 'the hub stored no reaction').toEqual([]);
  }, 90_000);

  it('the hub holds the leaf\'s storage ad with the children feature', async () => {
    expect(await adFeatures(r.opHub, LEAF_NAME)).toContain('K');
  }, 60_000);

  it('a reaction the leaf holds, to a row only the hub holds, reaches a hub BEFORE page as context', async () => {
    const before = await fedCounts(r.opHub);
    const kBefore = await fedChildren(r.opHub);
    await sleep(1000);
    const mark = new Date().toISOString();
    const start = r.h2.allLines.length;
    const page = await history(r.h2, `BEFORE ${r.chan} timestamp=${r.tMid} 50`);
    expect(page.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent')]);
    const react = reactionLines(r.h2, start, r.t('r'));
    expect(react[0], 'the reaction reaches the hub page as context').toBeTruthy();
    expect(react.length, 'once').toBe(1);
    expect(react[0]).toMatch(/draft\/chathistory-context/);
    expect(react[0]).toContain(`+draft/reply=${r.parent}`);
    expect(page.end, 'its rows are complete: the end tag stays').toBe(true);
    expect(page.partial).toBe(false);
    const after = await fedCounts(r.opHub);
    expect(after.context, 'the page fanned out for its context').toBe(before.context + 1);
    const kAfter = await fedChildren(r.opHub);
    expect(kAfter, 'STATS has the children line').toBeTruthy();
    // Every K-capable store linked is asked: one on a two-server bed.
    expect(kAfter!.asked, 'the stores were asked').toBeGreaterThanOrEqual((kBefore?.asked ?? 0) + 1);
    expect(kAfter!.rows, 'one child came back').toBe((kBefore?.rows ?? 0) + 1);

    await sleep(500);
    // One request lists the page's rows.  (A second, for rows only a peer
    // returned, lists others.)
    const k = leafQueries(r.chan, 'K', mark).map((l) => K_LINE(r.chan).exec(l)).filter((m) => m)
      .filter((m) => m![1].split(' ').includes(r.parent));
    expect(k.length, 'the leaf was sent one children request line for the page\'s rows').toBe(1);
    const listed = k[0]![1].split(' ');
    expect(listed).toContain(r.p0);
    expect(listed).toContain(r.parent);
  }, 90_000);

  it('... and an AFTER, a BETWEEN and an AROUND page whose newest row is before it get it too', async () => {
    // AFTER (full: the leaf's own AFTER page is l1 l2, no reaction).
    let start = r.h2.allLines.length;
    const after = await history(r.h2, `AFTER ${r.chan} timestamp=${r.tStart} 2`);
    expect(after.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent')]);
    let react = reactionLines(r.h2, start, r.t('r'));
    expect(react[0], 'AFTER: the reaction reaches the hub page as context').toBeTruthy();
    expect(react[0]).toMatch(/draft\/chathistory-context/);
    expect(after.partial).toBe(false);

    // BETWEEN (short: complete).
    start = r.h2.allLines.length;
    const between = await history(r.h2, `BETWEEN ${r.chan} timestamp=${r.tStart} timestamp=${r.tMid} 50`);
    expect(between.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent')]);
    react = reactionLines(r.h2, start, r.t('r'));
    expect(react[0], 'BETWEEN: the reaction reaches the hub page as context').toBeTruthy();
    expect(react[0]).toMatch(/draft\/chathistory-context/);
    expect(between.end).toBe(true);
    expect(between.partial).toBe(false);

    // AROUND (full: the leaf's own AROUND page fills with l1 l2 l3 first).
    start = r.h2.allLines.length;
    const around = await history(r.h2, `AROUND ${r.chan} msgid=${r.parent} 3`);
    expect(around.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent'), r.t('l1')]);
    react = reactionLines(r.h2, start, r.t('r'));
    expect(react[0], 'AROUND: the reaction reaches the hub page as context').toBeTruthy();
    expect(react[0]).toMatch(/draft\/chathistory-context/);
    expect(around.partial).toBe(false);
  }, 90_000);

  it('a LATEST page shows the reaction once', async () => {
    // An own-span merge gets it as the leaf's row; K's copy is deduplicated.
    const start = r.h2.allLines.length;
    await history(r.h2, `LATEST ${r.chan} * 50`);
    const lines = r.h2.allLines.slice(start)
      .filter((x) => /^@[^ ]*batch=hist/.test(x) && x.includes(r.t('r')));
    expect(lines.length).toBe(1);
  }, 60_000);

  it('a child both the page leg and the children request bring shows once', async () => {
    // r2 reacts to l1, which both stores hold.  The leaf's own AROUND page
    // (l1 l2 l3) holds l1, so it declares r2 as l1's context on the page
    // leg (CH C <reqid>); the hub also lists l1 in its children request,
    // which brings r2 again (CH C <reqid>K).  The splice keeps one.
    await sleep(1000);
    const mark = new Date().toISOString();
    const start = r.h2.allLines.length;
    const page = await history(r.h2, `AROUND ${r.chan} msgid=${r.parent} 3`);
    expect(page.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent'), r.t('l1')]);
    const lines = r.h2.allLines.slice(start).filter((x) => /^@[^ ]*batch=hist/.test(x));
    const r2 = lines.filter((x) => x.includes(r.t('r2')));
    expect(r2.length, 'r2 once').toBe(1);
    expect(r2[0]).toMatch(/draft\/chathistory-context/);
    const ri = lines.findIndex((x) => x.includes(r.t('r2')));
    expect(lines[ri - 1], 'after its parent').toContain(r.t('l1'));
    await sleep(500);
    // The hub received it on both legs.
    const decl = new RegExp(` CH C (\\S+) ${esc(r.l1)} (\\S+)`);
    const legs = parsedServerLines('nefarious', mark)
      .map((l) => decl.exec(l)).filter((m) => m).map((m) => legOf(m![1]));
    expect(legs.some((q) => !q.endsWith('K')), `the page leg declared it: ${legs.join(' ')}`).toBe(true);
    expect(legs.some((q) => q.endsWith('K')), `the children leg brought it: ${legs.join(' ')}`).toBe(true);
  }, 60_000);

  it('with CHATHISTORY_FED_CHILDREN off the hub asks no children and the page is as before', async () => {
    await setFeature(r.opHub, 'CHATHISTORY_FED_CHILDREN', 'FALSE');
    try {
      expect(await featureNow(r.opHub, 'CHATHISTORY_FED_CHILDREN'), 'the switch is off on the hub').toBe('FALSE');
      await sleep(1000);
      const mark = new Date().toISOString();
      const start = r.h2.allLines.length;
      const page = await history(r.h2, `BEFORE ${r.chan} timestamp=${r.tMid} 50`);
      expect(page.rows.map((x) => x.text)).toEqual([r.t('p0'), r.t('parent')]);
      expect(reactionLines(r.h2, start, r.t('r')), 'no children asked: no reaction').toEqual([]);
      expect(page.end).toBe(true);
      expect(page.partial).toBe(false);
      await sleep(500);
      expect(leafQueries(r.chan, 'B', mark).length, 'the page query still went out').toBe(1);
      expect(leafQueries(r.chan, 'K', mark), 'no children request').toEqual([]);
    } finally {
      await setFeature(r.opHub, 'CHATHISTORY_FED_CHILDREN', 'TRUE');
      expect(await featureNow(r.opHub, 'CHATHISTORY_FED_CHILDREN'), 'the switch restored').toBe('TRUE');
    }
  }, 60_000);

  it('rows said after the hub\'s window reopened are not asked about', async () => {
    // The hub's window reopened 30 s after H2 joined: n1's [n1, now] was
    // received, so the AFTER page (whose own span crosses the hub's gap)
    // federates as a page and lists no row for children.
    const wait = r.tH2 + 32_000 - Date.now();
    if (wait > 0) await sleep(wait);
    await say(r.l, r.chan, r.t('n1'));
    await sleep(1000);
    const mark = new Date().toISOString();
    const page = await history(r.h2, `AFTER ${r.chan} msgid=${r.l3} 10`);
    expect(page.rows.map((x) => x.text)).toEqual([r.t('n1')]);
    await sleep(500);
    expect(leafQueries(r.chan, 'A', mark).length, 'the page federated').toBe(1);
    // n1 is not asked about.  A children request may still go out for rows
    // only the leaf returned (the reactions, said in the hub's gap).
    const n1 = page.rows[0]!.msgid;
    expect(n1, 'n1 has a msgid').toBeTruthy();
    for (const l of leafQueries(r.chan, 'K', mark))
      expect(l, 'n1 is not asked about').not.toContain(n1);
  }, 90_000);

  describe('under strict presence', () => {
    let s: Residue;

    beforeAll(async () => {
      for (const op of ops) await setFeature(op, 'CHATHISTORY_STRICT_PRESENCE', 'TRUE');
      for (const op of ops)
        expect(await featureNow(op, 'CHATHISTORY_STRICT_PRESENCE'), 'strict presence on').toBe('TRUE');
      s = await buildResidue(pool, { track, holds, prefix: 'ks' });
    }, 180_000);

    afterAll(async () => {
      for (const [k, op] of [['hub', ops[0]], ['leaf', ops[1]]] as const)
        await setFeature(op, 'CHATHISTORY_STRICT_PRESENCE', prior[`${k}:CHATHISTORY_STRICT_PRESENCE`] ?? 'FALSE');
    }, 30_000);

    it('an account present when the reaction was said sees it', async () => {
      // acctA was on the hub for p0/parent (H1) and on the leaf for the
      // reaction (A2): it sees all three.
      const a3 = track(await authed(HUB, 'ksa', pool, s.acctA, CH_MSG_CAPS));
      holds.push(a3);
      a3.send(`JOIN ${s.chan}`);
      await a3.waitForJoin(s.chan);
      await sleep(500);
      const start = a3.allLines.length;
      const page = await history(a3, `BEFORE ${s.chan} timestamp=${s.tMid} 50`);
      expect(page.rows.map((x) => x.text)).toEqual([s.t('p0'), s.t('parent')]);
      const react = reactionLines(a3, start, s.t('r'));
      expect(react[0], 'the reaction reaches the hub page as context').toBeTruthy();
      expect(react[0]).toMatch(/draft\/chathistory-context/);
    }, 90_000);

    it('an account absent when the reaction was said does not see it', async () => {
      // acctB (H3) parted before the reaction: its rows, not the reaction.
      // The children were still asked for (and the leaf answers without a
      // presence filter): the hub's own filter is what drops the reaction.
      s.h3.send(`JOIN ${s.chan}`);
      await s.h3.waitForJoin(s.chan);
      await sleep(1000);
      const mark = new Date().toISOString();
      const start = s.h3.allLines.length;
      const page = await history(s.h3, `BEFORE ${s.chan} timestamp=${s.tMid} 50`);
      expect(page.rows.map((x) => x.text)).toEqual([s.t('p0'), s.t('parent')]);
      expect(reactionLines(s.h3, start, s.t('r'))).toEqual([]);
      await sleep(500);
      expect(leafQueries(s.chan, 'K', mark).length, 'the children were asked for').toBe(1);
    }, 90_000);
  });
});
