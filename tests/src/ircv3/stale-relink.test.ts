/**
 * STALE_AFTER at link time: a server split from every other server for
 * longer than the limit comes back with suspect stores and resyncs them,
 * per account, with the first directly linked server that claims its
 * stores current (the C flag).  Observed through STATS stale (oper-only),
 * METADATA GET on each server, and the hub's web push burst to a fake P10
 * leaf.
 *
 * One long split (the leaf has no server link at all for more than
 * STALE_AFTER = 60 s) carries cases (a), (b), (e) and (f):
 *  (a) A deleted key stays deleted.  Account A holds ka and kb on both
 *      servers; during the split the hub deletes ka and its tombstone is
 *      purged before the relink (METADATA_TOMBSTONE_TTL 1, so its lifetime
 *      is STALE_AFTER = 60 s, and METADATA_PURGE_FREQUENCY 60: purged
 *      within about 120 s of the delete; checked over S2S with a fake
 *      leaf's pull before relinking).  kb keeps A's answer non-empty
 *      (an account whose every key was deleted elsewhere can get its old
 *      values back: the owner's accepted weakness).  After the relink and
 *      the resync, A logs in on the hub (an attach pulls A from the leaf):
 *      ka is absent on BOTH servers.  The failure this guards, on a build
 *      without the resync: the leaf answers that pull with its old ka and
 *      ka comes back on the hub.
 *  (b) Sole copies survive.  B's kb2 is written on the leaf during the
 *      split (stamped after the boundary); D's kd is OLD and held only by
 *      the leaf (written by a leaf oper during an earlier short split,
 *      while D was logged in nowhere, so no pull ever took it to the hub;
 *      checked absent on the hub).  After the relink both stay on the
 *      leaf, and the hub gets each when its account logs in there.
 *  (e) STATS stale on the leaf: stale (no claim) during the split; then,
 *      in its decision list, suspect -> resyncing with the hub -> resynced
 *      (current), for metadata and web push; the hub claimed C, the leaf
 *      did not.
 *  (f) Web push: W's e1 is unregistered on the hub during the split, its
 *      e2 kept (so W is in the hub's burst); B registers e3 on the leaf
 *      during the split.  After the relink the hub's burst has e2 and e3,
 *      not e1.  The leaf's own copy of e1 is shown gone by a second,
 *      short split: the leaf (current by then, nothing withheld) bursts
 *      everything it holds to the hub, and e1 still does not appear.
 *
 * (c) Control: a split shorter than the limit changes nothing -- no
 *     suspect, and a row written on the leaf during it reaches the hub when
 *     its account is pulled, as today.
 * (d) Two suspects is covered by the state machine's unit table
 *     (ircd/test/stale_cmocka.c, two_stale_servers_neither_claims): making
 *     the hub isolated too would mean SQUITting the stock slot and
 *     services as well.
 *
 * Splits that must outlast the limit use holdLeafSplit (a local JUPE of
 * the leaf on the hub: the leaf autoconnects every 30 s, and a refused
 * attempt never reaches its link-up path, so it stays "no server linked").
 * afterAll lifts the jupe, relinks, and RESETs every feature set here.
 *
 * Right after a rebuild: a store younger than the limit never claims
 * current, so the hub's stores claim C only once they are older than
 * STALE_AFTER (60 s here) and have been seen linked.  Wait at least 60 s
 * after the hub starts before running this; the first check says so if
 * the hub's claim is missing.
 */
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import {
  RawSocketClient, getTestAccount, releaseTestAccount, bouncerDisableHold, uniqueId,
} from '../helpers/index.js';
import * as bed from '../helpers/chathistory-bed.js';
import { restoreLinks, SLOT_NAME, HUB_NAME } from '../helpers/topology.js';
import { linkFakeServer } from '../helpers/fake-server.js';
import { IRC_OPER } from '../helpers/x3-client.js';

const LIMIT_S = 60;
const META = 'draft/metadata-2';
const CAPS = [...bed.CH_MSG_CAPS, META, 'draft/webpush'];

type Acct = { account: string; password: string };

/** STATS stale's lines (the text after "249 <nick> "). */
async function staleStats(op: RawSocketClient): Promise<string[]> {
  const start = op.allLines.length;
  op.send('STATS stale');
  await op.waitForLine(/ 219 /, 8000);
  return op.allLines.slice(start)
    .filter(l => / 249 /.test(l))
    .map(l => l.replace(/^.* 249 \S+ :?/, ''));
}

function storeLine(lines: string[], store: string): string {
  return lines.find(l => l.includes(`  ${store}: `)) ?? '';
}

/** A store's decision lines, oldest first. */
function decisions(lines: string[], store: string): string[] {
  const out: string[] = [];
  let inStore = false;
  for (const l of lines) {
    if (/^S :  \S+: /.test(l)) inStore = l.includes(`  ${store}: `);
    else if (inStore && l.includes('decision (')) out.push(l);
  }
  return out;
}

/** An oper on `server` whose client can read and write metadata. */
async function operMeta(server: typeof bed.HUB): Promise<RawSocketClient> {
  const c = await bed.plain(server, 'sop', [...bed.CH_MSG_CAPS, META]);
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 8000);
  return c;
}

/** `account`'s `key` as `c`'s server holds it (null: not set). */
async function mdGet(c: RawSocketClient, account: string, key: string): Promise<string | null> {
  c.send(`METADATA ${account} GET ${key}`);
  const m = await c.waitForParsedLine(
    x => x.command === '761' || x.command === '766' || x.command === 'FAIL', 8000);
  return m.command === '761' ? m.params[m.params.length - 1] : null;
}

/** `c` (logged in) sets its own `key`. */
async function mdSetSelf(c: RawSocketClient, key: string, value: string): Promise<void> {
  c.send(`METADATA * SET ${key} :${value}`);
  const m = await c.waitForParsedLine(x => x.command === '761' || x.command === 'FAIL', 8000);
  expect(m.command, m.raw).toBe('761');
}

/** A real P-256 point (as webpush-attention.test.ts). */
function pushKeys(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const p256dh = Buffer.concat([
    Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
  return `p256dh=${p256dh};auth=${randomBytes(16).toString('base64url')}`;
}

async function wpRegister(c: RawSocketClient, endpoint: string): Promise<void> {
  c.send(`WEBPUSH REGISTER ${endpoint} ${pushKeys()}`);
  const m = await c.waitForParsedLine(
    x => (x.command === 'WEBPUSH' && x.params[0] === 'REGISTER') || x.command === 'FAIL', 8000);
  expect(m.command, m.raw).toBe('WEBPUSH');
}

async function wpUnregister(c: RawSocketClient, endpoint: string): Promise<void> {
  c.send(`WEBPUSH UNREGISTER ${endpoint}`);
  await bed.sleep(500);
}

/** The endpoints the hub bursts for `account` to a fake P10 leaf. */
async function hubBurstEndpoints(account: string): Promise<string[]> {
  const fake = await linkFakeServer({ flags: 'v' });
  try {
    const re = new RegExp(` WP B ${account} (\\S+) `, 'i');
    return fake.lines.map(l => re.exec(l)?.[1]).filter((x): x is string => !!x);
  } finally {
    await fake.squit();
  }
}

/** Whether the hub's store has any row (live or tombstone) for `account`'s
 * `key`, read over S2S by a fake leaf's pull. */
async function hubHasRow(account: string, key: string): Promise<boolean> {
  const fake = await linkFakeServer({ flags: 'v' });
  try {
    const seq = Math.floor(Math.random() * 1e6);
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? ${seq} R ${account}`);
    await fake.waitFor(l => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), 10000, from);
    const re = new RegExp(`MD =${account} \\S+ ${key} `, 'i');
    return fake.lines.slice(from).some(l => re.test(l));
  } finally {
    await fake.squit();
  }
}

async function resetAll(): Promise<void> {
  for (const server of [bed.HUB, bed.LEAF]) {
    let op: RawSocketClient | null = null;
    try {
      op = await bed.operOn(server);
      op.send('RESET STALE_AFTER');
      if (server === bed.HUB) {
        op.send('RESET METADATA_TOMBSTONE_TTL');
        op.send('RESET METADATA_PURGE_FREQUENCY');
      }
      await bed.sleep(300);
    } catch (err) {
      console.warn(`could not RESET the features: ${(err as Error).message}`);
    } finally {
      if (op) { try { op.send('QUIT'); op.close(); } catch { /* */ } }
    }
  }
}

describe('STALE_AFTER: a stale server resyncs per account on relink', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  const track = (c: RawSocketClient) => { clients.push(c); return c; };

  async function account(): Promise<Acct> {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    return { account: a.account, password: a.password };
  }

  async function login(server: typeof bed.HUB, a: Acct, prefix: string): Promise<RawSocketClient> {
    return track(await bed.authed(server, prefix, pool, a, CAPS));
  }

  async function quitHeld(c: RawSocketClient): Promise<void> {
    try { await bouncerDisableHold(c); } catch { /* */ }
    try { c.send('QUIT'); c.close(); } catch { /* */ }
  }

  afterEach(async () => {
    for (const f of cleanups) { try { await f(); } catch { /* */ } }
    cleanups.length = 0;
    for (const c of clients) { try { await bouncerDisableHold(c); } catch { /* */ } }
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
  });

  afterAll(async () => {
    await bed.releaseLeafQuietly();
    await restoreLinks([bed.LEAF_NAME, SLOT_NAME]);
    await resetAll();
    for (const a of pool) releaseTestAccount(a);
  }, 180_000);

  it('(a)(b)(e)(f) a split longer than the limit: the leaf resyncs with the hub', async () => {
    const opH = track(await operMeta(bed.HUB));
    const opL = track(await operMeta(bed.LEAF));
    opH.send(`SET STALE_AFTER ${LIMIT_S}`);
    opL.send(`SET STALE_AFTER ${LIMIT_S}`);
    await bed.sleep(500);
    expect((await staleStats(opH)).join('\n'),
      'the hub claims its stores current (see the header if not)').toMatch(/claim: C/);

    const rdH = track(await bed.plain(bed.HUB, 'srh', [...bed.CH_MSG_CAPS, META]));
    const rdL = track(await bed.plain(bed.LEAF, 'srl', [...bed.CH_MSG_CAPS, META]));
    const A = await account(), B = await account(), D = await account(), W = await account();
    const id = uniqueId().slice(0, 6);
    const e1 = `https://webhook.site/${id}-e1`, e2 = `https://webhook.site/${id}-e2`;
    const e3 = `https://webhook.site/${id}-e3`;

    // A: ka and kb on both servers.
    const a1 = await login(bed.HUB, A, 'sta');
    await mdSetSelf(a1, 'ka', 'old');
    await mdSetSelf(a1, 'kb', 'keep');
    await bed.until(async () => (await mdGet(rdL, A.account, 'ka')) === 'old'
      && (await mdGet(rdL, A.account, 'kb')) === 'keep', ok => ok, 20000);
    await quitHeld(a1);

    // W: e1 and e2, registered on the hub (they reach the leaf by WP R).
    const w = await login(bed.HUB, W, 'stw');
    await wpRegister(w, e1);
    await wpRegister(w, e2);
    cleanups.push(async () => { await wpUnregister(w, e2); });
    // B: logged in on the leaf, kept through the split.
    const b = await login(bed.LEAF, B, 'stb');
    cleanups.push(async () => { await wpUnregister(b, e3); });
    await bed.sleep(2000);

    // D: an OLD key held only by the leaf -- written by a leaf oper during
    // a short split while D is logged in nowhere.
    await bed.holdLeafSplit(opH, 30);
    opL.send(`METADATA *${D.account} SET kd :leaf-only`);
    await bed.sleep(1000);
    await bed.releaseLeaf(opH);
    await bed.sleep(3000);
    expect(await mdGet(rdL, D.account, 'kd'), 'the leaf holds D\'s kd').toBe('leaf-only');
    expect(await mdGet(rdH, D.account, 'kd'), 'the hub holds nothing for D').toBeNull();

    // The long split.
    opH.send('SET METADATA_TOMBSTONE_TTL 1');
    opH.send('SET METADATA_PURGE_FREQUENCY 60');
    await bed.holdLeafSplit(opH, 400);
    const splitAt = Date.now();
    let released = false;
    try {
      // (a) the hub deletes A's ka.
      opH.send(`METADATA *${A.account} SET ka`);
      const deleteAt = Date.now();
      // (f) the hub unregisters W's e1.
      await wpUnregister(w, e1);
      // (b) B writes kb2 and registers e3 on the leaf.
      await mdSetSelf(b, 'kb2', 'leaf-new');
      await wpRegister(b, e3);

      // (e) the leaf, alone past the limit: stale, no claim.
      await bed.sleep(Math.max(0, splitAt + 75_000 - Date.now()));
      const during = await staleStats(opL);
      expect(during.join('\n')).toMatch(/linked now: no/);
      expect(storeLine(during, 'metadata')).toMatch(/: stale/);
      expect(during.join('\n')).toMatch(/claim: none/);

      // (a) the tombstone is gone from the hub before the relink.
      await bed.sleep(Math.max(0, deleteAt + 120_000 - Date.now()));
      await bed.until(async () => !(await hubHasRow(A.account, 'ka')), gone => gone, 90_000);

      await bed.releaseLeaf(opH);
      released = true;
    } finally {
      if (!released) { try { await bed.releaseLeaf(opH); } catch { /* afterAll */ } }
    }

    // (e) suspect -> resyncing -> resynced, metadata (and web push when the
    // leaf has that store open).
    let after: string[] = [];
    await bed.until(async () => {
      after = await staleStats(opL);
      return after;
    }, l => /: current/.test(storeLine(l, 'metadata'))
      && decisions(l, 'metadata').some(d => d.includes(`resynced with ${HUB_NAME}`)), 180_000);
    const md = decisions(after, 'metadata').join('\n');
    const iSuspect = md.indexOf('(longer than STALE_AFTER)');
    const iResyncing = md.indexOf(`resyncing with ${HUB_NAME}`);
    const iDone = md.indexOf(`resynced with ${HUB_NAME}: current`);
    expect(iSuspect, md).toBeGreaterThanOrEqual(0);
    expect(iResyncing, md).toBeGreaterThan(iSuspect);
    expect(iDone, md).toBeGreaterThan(iResyncing);
    expect(after.join('\n'), 'the hub claimed C').toContain(`peer ${HUB_NAME}: claims C`);
    const webpushOpen = !/: closed/.test(storeLine(after, 'webpush'));
    if (webpushOpen) {
      expect(decisions(after, 'webpush').join('\n')).toContain(`resynced with ${HUB_NAME}: current`);
    }
    const hubNow = await staleStats(opH);
    expect(hubNow.join('\n'), 'the leaf sent no C').toContain(`peer ${bed.LEAF_NAME}: no C`);
    expect(storeLine(hubNow, 'metadata'), 'the hub was never isolated').toMatch(/: current/);

    // (a) ka gone on both, after A attaches on the hub (a pull from the leaf).
    const a2 = await login(bed.HUB, A, 'sta');
    await bed.sleep(3000);
    expect(await mdGet(rdH, A.account, 'ka'), 'ka stays deleted on the hub').toBeNull();
    expect(await mdGet(rdL, A.account, 'ka'), 'ka is gone on the leaf').toBeNull();
    expect(await mdGet(rdH, A.account, 'kb')).toBe('keep');
    await quitHeld(a2);

    // (b) the leaf's sole copies survive, and reach the hub on attach.
    expect(await mdGet(rdL, B.account, 'kb2')).toBe('leaf-new');
    expect(await mdGet(rdL, D.account, 'kd')).toBe('leaf-only');
    const b2 = await login(bed.HUB, B, 'stb');
    const d2 = await login(bed.HUB, D, 'std');
    await bed.sleep(3000);
    expect(await mdGet(rdH, B.account, 'kb2'), 'B\'s kb2 reached the hub').toBe('leaf-new');
    expect(await mdGet(rdH, D.account, 'kd'), 'D\'s kd reached the hub').toBe('leaf-only');
    await quitHeld(b2);
    await quitHeld(d2);

    // (f) web push.
    if (webpushOpen) {
      const wEps = await hubBurstEndpoints(W.account);
      expect(wEps, 'e2 kept').toContain(e2);
      expect(wEps, 'e1 stays unregistered on the hub').not.toContain(e1);
      expect(await hubBurstEndpoints(B.account), 'e3 from the leaf survives').toContain(e3);
      // The leaf's own e1: a short split, and its burst on the relink.
      await bed.holdLeafSplit(opH, 20);
      await bed.releaseLeaf(opH);
      await bed.sleep(3000);
      expect(await hubBurstEndpoints(W.account), 'the leaf no longer holds e1').not.toContain(e1);
    }
  }, 900_000);

  it('(c) a split shorter than the limit changes nothing', async () => {
    const opH = track(await operMeta(bed.HUB));
    const opL = track(await operMeta(bed.LEAF));
    opH.send(`SET STALE_AFTER ${LIMIT_S}`);
    opL.send(`SET STALE_AFTER ${LIMIT_S}`);
    await bed.sleep(500);
    const before = await staleStats(opL);
    // A suspect left from the case above lasts STALE_AFTER: wait it out.
    if (/: suspect/.test(storeLine(before, 'metadata'))) await bed.sleep((LIMIT_S + 10) * 1000);

    const rdH = track(await bed.plain(bed.HUB, 'src', [...bed.CH_MSG_CAPS, META]));
    const E = await account();
    await bed.holdLeafSplit(opH, 20);
    let released = false;
    try {
      opL.send(`METADATA *${E.account} SET ke :short-split`);
      await bed.sleep(1000);
      await bed.releaseLeaf(opH);
      released = true;
    } finally {
      if (!released) { try { await bed.releaseLeaf(opH); } catch { /* afterAll */ } }
    }
    await bed.sleep(3000);
    const after = await staleStats(opL);
    expect(storeLine(after, 'metadata'), 'not suspect after a short split').not.toMatch(/: suspect/);
    expect(after.join('\n')).toMatch(/linked now: yes/);
    const e = await login(bed.HUB, E, 'ste');
    await bed.sleep(3000);
    expect(await mdGet(rdH, E.account, 'ke'), 'merged as today').toBe('short-split');
    await quitHeld(e);
  }, 300_000);
});
