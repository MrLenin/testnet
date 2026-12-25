/**
 * W5 Task 12: a store's absence ends, and its redaction catch-up starts, at
 * its END_OF_BURST -- not at its `CH A S`.
 *
 * A storage peer's absence opens when its ad is cleared at the SQUIT
 * (clear_server_ad) and used to close at the peer's next `CH A S`, which also
 * kicked the REDACT catch-up (`CH Q * D`).  The peer sends that `CH A S` from
 * ms_end_of_burst as soon as OUR end of burst reaches it, with sendcmdto_one,
 * which no burst gate holds.  When the peer has gated its burst toward us
 * (another of its links still bursting while it has a bouncer session; W3
 * Task 14), its burst tail and its EB are held, and every serv_butone line
 * toward us (KICK, TOPIC, MODE, REDACT ...) is dropped meanwhile.  So the
 * absence closed while that window was still open (pages over it looked
 * whole), and the catch-up ran before the window's REDACTs, which then waited
 * for the next relink.
 *
 * Now a `CH A S` that arrives before the store's own EB (or before the EB of
 * any server on the path to it) only marks the ad pending; the absence
 * closes, and the catch-up starts, at that EB (chathistory_server_eob, from
 * ms_end_of_burst) -- at the later of that EB and the `CH A S`.
 *
 * The window (the burst-gate recipe of burst-gate-passes.test.ts): a hold-on
 * bouncer session on the hub, then a fake leaf (`fuzz.fractalrealities.net`)
 * that holds its burst open, so the hub has a direct link IsBurst; the leaf is
 * split and relinked, and the hub gates its burst toward the leaf until the
 * fake ends its burst (or the leaf link's 30 s deadline).  The window is
 * confirmed from the leaf: a hub user is unknown there (WHOIS 401), both
 * before and after the step that has to happen inside it.
 *
 * Every channel keeps an authenticated member on each side (prod runs
 * CHATHISTORY_REQUIRE_AUTH); the hub members also keep the hub's copy of the
 * channel alive through the splits.
 *
 * Disruptive (SQUITs the leaf twice, links a fake server): gated by
 * RUN_RESTART_TESTS=1, run alone.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient, uniqueChannel, uniqueNick, getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import {
  HUB, LEAF, LEAF_NAME, authed, plain, say, history, pageView, operOn,
  splitLeaf, healLeaf, sleep, until,
} from '../helpers/chathistory-bed.js';
import { whoisServer, restoreLinks } from '../helpers/topology.js';
import { createSaslBouncerClient, bouncerEnableHold, bouncerDisableHold } from '../helpers/bouncer.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN = process.env.RUN_RESTART_TESTS === '1';
/** The hub releases the leaf's gate at the leaf link's own deadline
 * (BOUNCE_LEGACY_GATE_SECS, 30 s after the link) whatever holds it; the step
 * that must happen inside the window happens within this many ms of the
 * leaf's CONNECT. */
const WINDOW_BUDGET_MS = 25_000;

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const T0 = Date.now();
const phase = (what: string) => console.log(`[gate-window +${((Date.now() - T0) / 1000).toFixed(1)}s] ${what}`);

(RUN ? describe : describe.skip)("a store's absence ends at its END_OF_BURST (W5 Task 12)", () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const chan = uniqueChannel('w5gw');    // case 1: the redaction
  const chan2 = uniqueChannel('w5gp');   // case 2: the partial page (few rows: the page is not full)
  const mText = `w5 gate window row ${Math.random().toString(36).slice(2, 8)}`;
  let M = '';
  let bouncer: RawSocketClient | null = null;
  let probe = '';                        // a hub user: unknown on the leaf while the hub's burst is gated
  let O: RawSocketClient;                // hub oper, member of chan: SQUIT/CONNECT and the REDACT
  let S: RawSocketClient;                // hub speaker (authed), member of both channels
  let W: RawSocketClient;                // leaf witness (authed, CH_CAPS), member of chan
  let W2: RawSocketClient;               // leaf asker (authed, CH_CAPS), member of chan2
  let L: RawSocketClient;                // leaf client for WHOIS
  let fake: FakeServer | null = null;

  /** Link the fake leaf with its burst held open, split and relink the leaf:
   * the hub gates its burst toward the leaf.  Returns when the CONNECT went. */
  async function openWindow(): Promise<number> {
    fake = await linkFakeServer({ holdBurst: true });
    phase('fake leaf linked, burst held open');
    await splitLeaf(O);
    const connectSent = Date.now();
    await healLeaf(O);
    expect(await whoisServer(L, probe),
      'the hub gates its burst toward the leaf: a hub user is not introduced there yet').toBeNull();
    phase('leaf relinked and gated');
    return connectSent;
  }

  /** End the fake's burst (the hub releases the leaf's gate), wait for the
   * release, SQUIT the fake.  Never throws: it runs in finally. */
  async function closeWindow(): Promise<void> {
    if (!fake) return;
    try { fake.finish(); } catch { /* closed */ }
    try { await until(() => whoisServer(L, probe), s => s !== null, 20_000); } catch {
      console.warn('gate-window: the leaf gate did not release within 20 s');
    }
    try { await fake.squit(); } catch { /* */ }
    fake = null;
    phase('window closed, fake gone');
  }

  beforeAll(async () => {
    // Everything that registers on the hub does so before a fake leaf links
    // (a hub mid-burst defers bouncer logins).
    const acc = await getTestAccount(); if (acc.fromPool) pool.push(acc.account);
    const b = await createSaslBouncerClient(acc.account, acc.password,
      { nick: uniqueNick('w5gb'), host: HUB.host, port: HUB.port });
    bouncer = b.client; clients.push(b.client);
    expect(await bouncerEnableHold(b.client), 'a local bouncer session on the hub (the gate needs one)').toBe(true);
    probe = b.nick;

    O = await operOn(HUB); clients.push(O);
    S = await authed(HUB, 'w5gs', pool); clients.push(S);
    W = await authed(LEAF, 'w5gw', pool); clients.push(W);
    W2 = await authed(LEAF, 'w5gv', pool); clients.push(W2);
    L = await plain(LEAF, 'w5gl'); clients.push(L);

    W.send(`JOIN ${chan}`);
    W2.send(`JOIN ${chan2}`);
    await sleep(800);
    S.send(`JOIN ${chan},${chan2}`);
    O.send(`JOIN ${chan}`);
    await sleep(1500);
    M = await say(S, chan, mText);
    await say(S, chan2, `w5 gate window page row ${Math.random().toString(36).slice(2, 8)}`);

    // Both stores hold M before the split.
    await until(() => pageView(LEAF, chan, M, mText), v => v.contentVisible, 20_000);
    await until(() => pageView(HUB, chan, M, mText), v => v.contentVisible, 20_000);
    phase(`setup done: ${chan} M=${M}, ${chan2}`);
  }, 120_000);

  afterAll(async () => {
    // The fake must end its burst before anything else: until then every
    // new link of the hub is gated.
    await closeWindow();
    await restoreLinks([LEAF_NAME]);
    if (bouncer) { try { await bouncerDisableHold(bouncer); } catch { /* */ } }
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    for (const a of pool) releaseTestAccount(a);
  }, 120_000);

  it('a REDACT made while the hub gates its burst toward the leaf reaches the leaf after the release', async () => {
    try {
      const connectSent = await openWindow();   // inside the try: a failed precondition still ends the fake's burst
      O.send(`REDACT ${chan} ${M} :w5-gate`);   // hub oper, member; the REDACT is dropped toward the gated leaf
      await S.waitForLine(new RegExp(` REDACT ${reEscape(chan)} ${reEscape(M)}`), 5000);   // the hub applied it
      await sleep(2000);
      expect(await whoisServer(L, probe), 'the REDACT was made inside the window').toBeNull();
      expect(Date.now() - connectSent, 'inside the leaf link\'s gate deadline').toBeLessThan(WINDOW_BUDGET_MS);
      phase('REDACT made inside the window');

      fake!.finish();                             // the hub's EB reaches the leaf now
      await W.waitForLine(new RegExp(` REDACT ${reEscape(chan)} ${reEscape(M)}`), 15_000);
      phase('the leaf applied the REDACT');
      expect(await pageView(LEAF, chan, M, mText)).toEqual({ contentVisible: false, redactRows: 1 });
    } finally {
      await closeWindow();
    }
  }, 180_000);

  it("the leaf's pages inside the window are partial", async () => {
    try {
      const connectSent = await openWindow();   // a second gate window, same recipe
      const p = await history(W2, `LATEST ${chan2} * 10`);   // asked on the leaf, inside the window
      expect(await whoisServer(L, probe), 'the page was asked inside the window').toBeNull();
      expect(Date.now() - connectSent, 'inside the leaf link\'s gate deadline').toBeLessThan(WINDOW_BUDGET_MS);
      phase(`page inside the window: ${p.rows.length} row(s), partial=${p.partial}`);
      expect(p.partial).toBe(true);               // the hub's absence is still open on the leaf

      fake!.finish();                             // the hub's EB closes the absence
      const after = await until(() => history(W2, `LATEST ${chan2} * 10`), r => !r.partial, 20_000);
      expect(after.partial, 'after the hub\'s EB the page is whole again').toBe(false);
    } finally {
      await closeWindow();
    }
  }, 180_000);
});
