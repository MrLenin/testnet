/**
 * W5 Push F, I-2: the bouncer auto-replay on a store consults the receive
 * windows and the absence table, as on-demand pages do.
 *
 * A legacy client (no draft/chathistory: the server replays for it) whose
 * session is HELD on the hub logs in on the leaf: the leaf makes it an alias
 * of the hub's primary (bounce_setup_local_alias) and replays from its own
 * store, from when the session went idle.  The leaf had no member in the
 * channel meanwhile, so it was routed none of the channel's traffic: before
 * Push F that replay came from the leaf's store alone -- nothing, or part of
 * it, with draft/chathistory-end.  Single-line PRIVMSG has been member-routed
 * since 0801c214; since W5 Task 13 multiline batches, reactions and events
 * are too, so the gap covered them as well (a regression: multiline used to
 * be stored by every fork server).
 *
 * Now a channel whose [since, now] this store did not receive, or that
 * crosses a storage peer's absence, has its leg federated -- the local rows
 * merged with the peers' answers, through the storeless auto-replay's chain
 * (the same merge, children leg, redaction filters and presence) -- in the
 * same order and batching as before.  When the leg cannot be federated while
 * a storage peer that may hold it exists (here: federation turned off on the
 * leaf), the local rows are sent partial, with no end tag.
 *
 * Prod-shaped: every channel keeps an authenticated member.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  uniqueId,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  disconnectAbruptly,
} from '../helpers/index.js';
import { HUB, LEAF, CH_MSG_CAPS, authed, operOn, say, sleep } from '../helpers/chathistory-bed.js';

/** A legacy client's caps: no draft/chathistory, so the server replays. */
const LEGACY = ['batch', 'message-tags', 'server-time', 'draft/multiline', 'account-tag'];
const PARTIAL = 'evilnet.github.io/chathistory-partial';

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The opener tags and every line of the replay's chathistory batch for
 * `chan` in `lines` (nested multiline batches included), or null. */
function replayBatch(lines: string[], chan: string): { tags: string[]; lines: string[] } | null {
  const re = new RegExp(` BATCH \\+(\\S+) chathistory ${esc(chan)}\\s*$`, 'i');
  const open = lines.find((l) => re.test(l));
  if (!open) return null;
  const id = re.exec(open)![1];
  const tags = open.startsWith('@') ? open.slice(1).split(' ', 1)[0].split(';') : [];
  const inner = new Set<string>([id]);
  const out: string[] = [];
  for (const l of lines) {
    const b = /(?:^@|;)batch=([^; ]+)/.exec(l);
    if (!b || !inner.has(b[1])) continue;
    const nested = / BATCH \+(\S+) /.exec(l);
    if (nested) inner.add(nested[1]);
    out.push(l);
  }
  return { tags, lines: out };
}

describe('bouncer auto-replay on a store federates a channel leg it did not receive (W5 Push F, I-2)', () => {
  const clients: RawSocketClient[] = [];
  const holds: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(async () => {
    for (const c of holds) { try { await bouncerDisableHold(c); } catch { /* */ } }
    holds.length = 0;
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  async function account(): Promise<{ account: string; password: string }> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    return { account: a.account, password: a.password };
  }

  /** A's session, held on the hub, in `chan`, and B (authed, the hub) in it
   * too.  Returns B; A's connection is gone (the session is held). */
  async function heldOnHub(chan: string, acc: { account: string; password: string }): Promise<RawSocketClient> {
    const a = await createSaslBouncerClient(acc.account, acc.password, { extraCaps: LEGACY });
    track(a.client);
    expect(await bouncerEnableHold(a.client), 'hold on').toBe(true);
    a.client.send(`JOIN ${chan}`);
    await a.client.waitForJoin(chan);
    const b = track(await authed(HUB, 'arb', pool, undefined, [...CH_MSG_CAPS, 'draft/multiline']));
    holds.push(b);
    b.send(`JOIN ${chan}`);
    await b.waitForJoin(chan);
    await sleep(1500);
    disconnectAbruptly(a.client);
    await sleep(2500);
    return b;
  }

  /** A logs in on the leaf (an alias of the hub's held primary) and the
   * replay is given time to land (a federated leg answers within
   * CHATHISTORY_TIMEOUT). */
  async function attachOnLeaf(acc: { account: string; password: string }): Promise<RawSocketClient> {
    const a2 = await createSaslBouncerClient(acc.account, acc.password,
      { extraCaps: LEGACY, host: LEAF.host, port: LEAF.port });
    track(a2.client);
    holds.push(a2.client);
    await sleep(7000);
    return a2.client;
  }

  it('a single line, a multiline batch and a reaction said on the hub while the leaf had no member are all replayed on the leaf', async () => {
    const chan = uniqueChannel('arw');
    const id = uniqueId();
    const t = (s: string): string => `${s}-${id}`;
    const acc = await account();
    const b = await heldOnHub(chan, acc);

    // The leaf has no member in chan: none of this is routed to it.
    const single = await say(b, chan, t('single'));
    const ref = `ml${id.slice(0, 6)}`;
    b.send(`BATCH +${ref} draft/multiline ${chan}`);
    for (const s of ['ml1', 'ml2']) b.send(`@batch=${ref} PRIVMSG ${chan} :${t(s)}`);
    b.send(`BATCH -${ref}`);
    await b.waitForLine(new RegExp(esc(t('ml2'))), 8000);
    b.send(`@+draft/react=${t('rx')};+draft/reply=${single} TAGMSG ${chan}`);
    await sleep(1500);

    const a2 = await attachOnLeaf(acc);
    const batch = replayBatch(a2.allLines, chan);
    expect(batch, `a replay batch for ${chan}:\n${a2.allLines.join('\n')}`).not.toBeNull();
    const body = batch!.lines;
    expect(body.some((l) => / PRIVMSG /.test(l) && l.includes(t('single'))), 'the single line').toBe(true);
    expect(body.some((l) => / PRIVMSG /.test(l) && l.includes(t('ml1'))), 'the multiline batch, line 1').toBe(true);
    expect(body.some((l) => / PRIVMSG /.test(l) && l.includes(t('ml2'))), 'the multiline batch, line 2').toBe(true);
    expect(body.some((l) => / TAGMSG /.test(l) && l.includes(`+draft/react=${t('rx')}`)), 'the reaction').toBe(true);
    expect(batch!.tags, 'complete: both stores answered').toContain('draft/chathistory-end');
    expect(batch!.tags).not.toContain(PARTIAL);
  }, 120_000);

  it('with federation off on the leaf, the leg is the leaf\'s own rows, partial, with no end tag', async () => {
    const chan = uniqueChannel('arf');
    const id = uniqueId();
    const t = (s: string): string => `${s}-${id}`;
    const acc = await account();
    const b = await heldOnHub(chan, acc);
    await say(b, chan, t('hubonly'));
    await sleep(500);
    // A leaf member arrives after: the leaf stores what is said from now on.
    const m = track(await authed(LEAF, 'arm', pool, undefined, CH_MSG_CAPS));
    holds.push(m);
    m.send(`JOIN ${chan}`);
    await m.waitForJoin(chan);
    await sleep(800);
    await say(m, chan, t('leaflocal'));
    await sleep(1000);

    const opLeaf = track(await operOn(LEAF));
    opLeaf.send('SET CHATHISTORY_FEDERATION FALSE');
    await sleep(500);
    try {
      const a2 = await attachOnLeaf(acc);
      const batch = replayBatch(a2.allLines, chan);
      expect(batch, `a replay batch for ${chan}:\n${a2.allLines.join('\n')}`).not.toBeNull();
      expect(batch!.lines.some((l) => l.includes(t('leaflocal'))), 'the leaf\'s own row').toBe(true);
      expect(batch!.lines.some((l) => l.includes(t('hubonly'))), 'nothing asked of the hub').toBe(false);
      expect(batch!.tags, 'partial: a linked store that may hold the rest was not asked').toContain(PARTIAL);
      expect(batch!.tags, 'no end tag on a partial leg').not.toContain('draft/chathistory-end');
    } finally {
      opLeaf.send('SET CHATHISTORY_FEDERATION TRUE');
      await sleep(500);
    }
  }, 120_000);
});
