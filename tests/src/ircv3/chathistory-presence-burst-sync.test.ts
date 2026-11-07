/**
 * W5 Task 7: the presence burst sync without a ceiling, paced by the link's sendq.
 *
 * At a direct peer's END_OF_BURST, presence_burst_sync (ircd/chathistory_presence.c,
 * called from ircd/m_endburst.c) sends that peer every account-anchored presence
 * window this server stores, as PN lines: windows that closed while the link
 * was down were never observed there, and their PN broadcasts were lost. It
 * used to walk the whole presence store synchronously at the EOB and stop at
 * 20 000 lines, so accounts that sort after the cut were never synced (and the
 * W4 metadata pull at the same EOB can queue about 1 MB on the same link).
 *
 * Now the sync runs in slices of CHATHISTORY_PRESENCE_SYNC_SLICE lines (default
 * 2000), one slice a second, resuming after the last key it sent, and holds
 * off while the link's sendq is over half its limit. A relink restarts it.
 *
 * The 20 000 ceiling cannot be reached on the bed; the slice knob set to 1
 * (one record per tick) makes multi-slice delivery observable instead. Each
 * case splits the leaf away, has three accounts open and close a window in a
 * channel on the hub, heals, then reconnects each account on the LEAF: with
 * strict presence on, the leaf shows a row only inside a window it knows of,
 * and these windows reach it only through the hub's sync.
 *
 * The channel keeps a member on each side for the whole scenario:
 *  - W on the leaf keeps it stored there;
 *  - K on the hub keeps the hub's copy of the channel alive through the
 *    split. An emptied channel is recreated with a newer creation time
 *    (destroyed, or a zannel's TS + 1), loses the heal's burst to the leaf's
 *    older TS, and the hub prunes that incarnation's rows
 *    (history_purge_incarnation, ircd/m_burst.c): the accounts' messages
 *    would be gone, whatever the presence sync did.
 * Both are authenticated (prod runs CHATHISTORY_REQUIRE_AUTH).
 *
 * This file splits and relinks the leaf repeatedly: run it alone.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  getTestAccount,
  releaseTestAccount,
  bouncerDisableHold,
  restoreLinks,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  LEAF_NAME,
  authed,
  say,
  history,
  until,
  sleep,
  splitLeaf,
  healLeaf,
  operOn,
} from '../helpers/chathistory-bed.js';

const SLICE = 'CHATHISTORY_PRESENCE_SYNC_SLICE';
const STRICT = 'CHATHISTORY_STRICT_PRESENCE';

interface Acct {
  account: string;
  password: string;
  text: string;
}

/** `GET <name>` on `op`: the feature's value as the server reports it (284), or throws on 493. */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  const start = op.allLines.length;
  op.send(`GET ${name}`);
  const re = new RegExp(` 284 \\S+ :\\S+ value of ${name}: (\\S+)| 493 \\S+ ${name} `);
  const line = await op.waitForLine(re, 8000);
  const all = op.allLines.slice(start).find((l) => re.test(l)) ?? line;
  if (/ 493 /.test(all)) throw new Error(`FAIL: GET ${name}: unknown feature`);
  return re.exec(all)![1];
}

/** Wait up to `ms` for a line after index `mark` of `c` that contains `text`. */
async function lineSince(c: RawSocketClient, mark: number, text: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (c.allLines.slice(mark).some((l) => l.includes(text))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

/** `SET <name> <value>` on `op`, confirmed by GET; throws "unknown feature" on 493. */
async function setFeature(op: RawSocketClient, name: string, value: string): Promise<void> {
  const start = op.allLines.length;
  op.send(`SET ${name} ${value}`);
  await sleep(300);
  if (op.allLines.slice(start).some((l) => new RegExp(` 493 \\S+ ${name} `).test(l))) {
    throw new Error(`FAIL: SET ${name}: unknown feature`);
  }
  const now = await getFeature(op, name);
  if (now.toUpperCase() !== value.toUpperCase()) {
    throw new Error(`SET ${name} ${value} did not take: GET says ${now}`);
  }
}

describe('presence burst sync: no ceiling, paced by the link sendq (W5 task 7)', () => {
  const clients: RawSocketClient[] = [];
  const authedClients: RawSocketClient[] = [];
  const pool: string[] = [];
  let opHub: RawSocketClient | null = null;
  let opLeaf: RawSocketClient | null = null;
  let hubStrict: string | null = null;
  let leafStrict: string | null = null;
  let sliceSet = false;

  beforeAll(async () => {
    opHub = await operOn(HUB);
    opLeaf = await operOn(LEAF);
    hubStrict = await getFeature(opHub, STRICT);
    leafStrict = await getFeature(opLeaf, STRICT);
    await setFeature(opHub, STRICT, 'TRUE');
    await setFeature(opLeaf, STRICT, 'TRUE');
    await setFeature(opHub, SLICE, '1');
    sliceSet = true;
  }, 60_000);

  afterAll(async () => {
    // A case that failed mid-split must not leave the leaf away.
    await restoreLinks([LEAF_NAME]);
    if (opHub && sliceSet) {
      try { opHub.send(`RESET ${SLICE}`); } catch { /* gone */ }
    }
    if (opHub && hubStrict) {
      try { opHub.send(`SET ${STRICT} ${hubStrict}`); } catch { /* gone */ }
    }
    if (opLeaf && leafStrict) {
      try { opLeaf.send(`SET ${STRICT} ${leafStrict}`); } catch { /* gone */ }
    }
    await sleep(500);
    for (const op of [opHub, opLeaf]) {
      if (!op) continue;
      try { op.send('QUIT'); op.close(); } catch { /* gone */ }
    }
  }, 90_000);

  afterEach(async () => {
    for (const c of authedClients) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of clients) {
      try { c.send('QUIT'); c.close(); } catch { /* gone */ }
    }
    clients.length = 0;
    authedClients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  /** An authenticated client, tracked for cleanup (hold off, QUIT). */
  async function member(
    server: typeof HUB,
    prefix: string,
    acct?: { account: string; password: string },
  ): Promise<RawSocketClient> {
    const c = await authed(server, prefix, pool, acct);
    clients.push(c);
    authedClients.push(c);
    return c;
  }

  /** Three pool accounts, each with the text its window's message carries. */
  async function threeAccounts(): Promise<Acct[]> {
    const out: Acct[] = [];
    for (let i = 1; i <= 3; i++) {
      const a = await getTestAccount();
      if (a.fromPool) pool.push(a.account);
      out.push({ account: a.account, password: a.password, text: `w5-ps-${i}` });
    }
    return out;
  }

  /** W on the leaf and K on the hub, both in `chan` for the whole scenario. */
  async function keepers(chan: string): Promise<void> {
    const w = await member(LEAF, 'psw');
    w.send(`JOIN ${chan}`);
    await sleep(800);
    const k = await member(HUB, 'psk');
    k.send(`JOIN ${chan}`);
    await sleep(1000);
  }

  /** While the leaf is away: each account joins `chan` on the hub, speaks, parts and leaves. */
  async function windowsOnHub(chan: string, accts: Acct[]): Promise<void> {
    for (const a of accts) {
      const c = await member(HUB, 'psa', a);
      c.send(`JOIN ${chan}`);
      await sleep(500);
      await say(c, chan, a.text);
      c.send(`PART ${chan}`);
      await sleep(500);
      try { await bouncerDisableHold(c); } catch { /* gone */ }
      c.send('QUIT');
      c.close();
      clients.splice(clients.indexOf(c), 1);
      authedClients.splice(authedClients.indexOf(c), 1);
    }
  }

  /** Each account reconnects on the LEAF as itself and must see its own split-time row. */
  async function everyWindowOnLeaf(chan: string, accts: Acct[]): Promise<void> {
    for (const a of accts) {
      const c = await member(LEAF, 'psy', a);
      c.send(`JOIN ${chan}`);
      await sleep(1000);
      const page = await until(
        () => history(c, `LATEST ${chan} * 20`),
        (p) => p.rows.some((r) => r.text === a.text),
        60_000,
      );
      // The leaf's presence filter shows the row only inside a window of a's
      // that it knows of; the hub's sync is the only source of that window.
      expect(page.rows.some((r) => r.text === a.text), `${a.account} sees ${a.text} on the leaf`).toBe(true);
    }
  }

  it('every split-time window reaches the leaf when the sync spans many slices', async () => {
    const chan = uniqueChannel('w5ps');
    await keepers(chan);
    const accts = await threeAccounts();

    await splitLeaf(opHub!);
    await windowsOnHub(chan, accts);
    await healLeaf(opHub!);

    await everyWindowOnLeaf(chan, accts);
  }, 300_000);

  it('a relink during a running sync still delivers every window', async () => {
    const chan = uniqueChannel('w5pr');
    await keepers(chan);
    const accts = await threeAccounts();

    await splitLeaf(opHub!);
    await windowsOnHub(chan, accts);
    const mark = opHub!.allLines.length;
    await healLeaf(opHub!);
    // The hub starts its sync at the leaf's END_OF_BURST; with one record a
    // second, three windows (plus whatever else the store holds) take
    // several seconds. Split and heal again while it runs.
    expect(
      await lineSince(opHub!, mark, `Completed net.burst from ${LEAF_NAME}`, 30_000),
      'the leaf finished its burst to the hub (the sync starts there)',
    ).toBe(true);
    await sleep(500);
    await splitLeaf(opHub!);
    await healLeaf(opHub!);

    await everyWindowOnLeaf(chan, accts);
  }, 300_000);
});
