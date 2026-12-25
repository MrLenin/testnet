import { describe, it, expect } from 'vitest';
import * as tls from 'node:tls';
import {
  RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  uniqueNick, uniqueId, getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import { SLOT, LEAF_NAME, ownNick } from '../helpers/s2s-wire.js';
import {
  SLOT_NAME, ircOper, waitLink, whoisServer, slotClient, closedOrKilled, restoreLinks,
} from '../helpers/topology.js';
import { createSaslBouncerClient, bouncerEnableHold, bouncerDisableHold } from '../helpers/bouncer.js';
import { X3Client, IRC_OPER, X3_ADMIN } from '../helpers/x3-client.js';

/**
 * What the hub sends a link whose burst is gated (W3 Task 14 + review R8,
 * nefarious `send: KILL, SQUIT and end-of-burst pass a burst gate; bans are
 * re-sent at its release (1.8)`).
 *
 * While a link's burst is gated (bouncer convergence in flight at its
 * server_estab), the hub holds back every serv_butone line toward it.
 * Since the change:
 *  (a) a KILL passes: a slot user killed by a hub oper during the window
 *      is disconnected on the slot (before, it lived on there);
 *  (b) a ban change is re-sent when the gate releases: an oper's JUPE made
 *      during the slot's window is on the slot afterwards, an O3 G-line
 *      made during the leaf's window is on the leaf afterwards (before,
 *      neither ever arrived); a ban the link already has is a no-op there;
 *  (c) another server's EB and EA pass: after the window no server shows
 *      as still bursting ('*') or awaiting its ack ('!') in MAP on the slot
 *      or the leaf (before, the server whose EB was relayed while the link
 *      was gated stayed '*' there until it split).
 *
 * The window.  A restored held session does NOT hold a gate for long: the
 * gated link's own EB runs bounce_post_burst_reconcile(), which clears
 * hs_restore_pending once no burst is in flight and releases the gate --
 * the window is that link's own burst, a fraction of a second.  What holds
 * a gate is another direct link still bursting (bounce_convergence_pending()
 * reads IsBurst; a direct link is IsBurst from its server_estab until its
 * EB).  So the test links a fake leaf (the hub's `fuzz.fractalrealities.net`
 * Connect block, as helpers/fake-server.ts does) that holds back its EB,
 * then splits and relinks the slot and the leaf: both are gated until the
 * fake sends its EB, or each link's 30 s tick.  The hub also needs a local
 * bouncer session (bounce_have_local_sessions()), so a hold-on session is
 * made first.  The gate is confirmed from each side: a hub user is unknown
 * there (WHOIS 401) while the hub's users are held back.
 *
 * Why the fake leaf's EB makes (c) deterministic: the slot and the leaf
 * both learn the fake as bursting (`S fuzz ... J`, the hub's SERVER lines
 * are never gated), and the fake's EB reaches the hub while both are still
 * gated (ms_end_of_burst relays it before it releases the gates).  The
 * leaf's own EB reaches the hub while the slot is gated, too.
 *
 * The bed oper cannot G-line (the Opers class sets gline = no, shun = no,
 * zline = no), so the oper-sourced ban is a JUPE; the G-line is O3's, made
 * from a client on the slot (X3 is behind the slot, so it reaches the hub
 * from the slot and is held toward the gated leaf).
 *
 * (a), (b) and (c) are soft assertions, so a build without the change
 * reports all three; the window's preconditions are hard.
 *
 * Disruptive (SQUITs the slot and the leaf, links a fake server): gated by
 * RUN_RESTART_TESTS=1, run alone.
 */
const RUN = process.env.RUN_RESTART_TESTS === '1';
const FAKE_NAME = 'fuzz.fractalrealities.net';
const FAKE_NUMERIC = 'Fz';
const HUB_SERVER_PORT = 4497;
/** A link's gate releases at its own deadline (BOUNCE_LEGACY_GATE_SECS, 30 s
 * after the link) whatever holds it.  The slot links after its CONNECT is
 * sent, so the fake leaf ends its burst within this many ms of that CONNECT
 * (the leaf links later still, so its deadline is later). */
const WINDOW_BUDGET_MS = 27_000;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const T0 = Date.now();
const phase = (what: string) => console.log(`[burst-gate +${((Date.now() - T0) / 1000).toFixed(1)}s] ${what}`);
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A fake leaf whose burst stays open until finish(): it links as
 * `fuzz.fractalrealities.net`, takes the hub's burst and EB, answers PINGs,
 * and sends its own EB (then the EA for the hub's EB, a real server's order)
 * only when told.  While it is open the hub has a direct link IsBurst.
 */
class StalledLeaf {
  readonly lines: string[] = [];
  private hubNumeric = '';
  private socket: tls.TLSSocket | null = null;
  private buf = '';
  private closed = false;
  private gotHubEB = false;
  private finished = false;

  get alive(): boolean { return !this.closed; }
  get isFinished(): boolean { return this.finished; }

  async link(timeout = 20_000): Promise<void> {
    const host = PRIMARY_SERVER.host;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stalled leaf: TLS connect timeout')), 10_000);
      const s = tls.connect({ host, port: HUB_SERVER_PORT, rejectUnauthorized: false }, () => {
        clearTimeout(t);
        resolve();
      });
      s.setEncoding('utf8');
      s.on('error', err => { clearTimeout(t); this.closed = true; reject(err); });
      s.on('close', () => { this.closed = true; });
      s.on('data', (chunk: string) => this.onData(chunk));
      this.socket = s;
    });
    const now = Math.floor(Date.now() / 1000);
    this.send('PASS :fuzzlink-test-only');
    this.send(`SERVER ${FAKE_NAME} 1 ${now} ${now} J10 ${FAKE_NUMERIC}]]] + :burst-gate test, burst held open`);
    const deadline = Date.now() + timeout;
    while (!this.gotHubEB) {
      if (this.closed)
        throw new Error(`stalled leaf: link closed during the handshake; last lines: ${this.lines.slice(-5).join(' | ')}`);
      if (Date.now() > deadline)
        throw new Error(`stalled leaf: no EB from the hub; last lines: ${this.lines.slice(-5).join(' | ')}`);
      await sleep(50);
    }
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    const parts = this.buf.split(/\r?\n/);
    this.buf = parts.pop() ?? '';
    for (const line of parts) {
      if (!line) continue;
      this.lines.push(line);
      this.handle(line);
    }
  }

  private handle(line: string): void {
    const body = line.startsWith('@') ? line.slice(line.indexOf(' ') + 1) : line;
    const w = body.split(' ');
    if (w[0] === 'SERVER' && !this.hubNumeric) {
      // SERVER <name> <hop> <start> <link> J10 <YY><CCC> +<flags> :<info>.
      // Unlike helpers/fake-server.ts, our (empty) burst is NOT ended here.
      this.hubNumeric = (w[6] ?? '').slice(0, 2);
      return;
    }
    if (w[0] === this.hubNumeric && w[1] === 'EB') {
      this.gotHubEB = true; // the EA waits for our own EB (finish())
      return;
    }
    if (w[1] === 'G') {
      const origin = (w[2] ?? '').replace(/^:/, '');
      this.send(`${FAKE_NUMERIC} Z ${FAKE_NUMERIC} ${origin}`);
    }
  }

  send(line: string): void {
    if (this.closed || !this.socket) return;
    this.socket.write(line + '\r\n');
  }

  /** End our burst: EB, then the EA for the hub's EB. */
  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.send(`${FAKE_NUMERIC} EB`);
    if (this.gotHubEB) this.send(`${FAKE_NUMERIC} EA`);
  }

  /** SQUIT ourselves and close. */
  async squit(): Promise<void> {
    if (this.closed) return;
    this.send(`${FAKE_NUMERIC} SQ ${FAKE_NAME} 0 :burst-gate test done`);
    const deadline = Date.now() + 3000;
    while (!this.closed && Date.now() < deadline) await sleep(100);
    this.close();
  }

  close(): void {
    this.closed = true;
    try { this.socket?.destroy(); } catch { /* */ }
  }
}

/** Link the stalled leaf, retrying while an earlier fuzz link is torn down. */
async function linkStalledLeaf(): Promise<StalledLeaf> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const leaf = new StalledLeaf();
    try {
      await leaf.link();
      return leaf;
    } catch (err) {
      lastErr = err;
      leaf.close();
      await sleep(2000);
    }
  }
  throw lastErr;
}

/** Every server `oper`'s MAP lists, with its burst marker: '*' still
 * bursting, '!' awaiting the end-of-burst ack, '' done (RPL_MAP, 015). */
async function mapMarks(oper: RawSocketClient): Promise<Map<string, string>> {
  oper.clearRawBuffer();
  const start = oper.allLines.length;
  oper.send('MAP');
  await oper.waitForLine(/ 017 /, 10_000);
  const marks = new Map<string, string>();
  for (const line of oper.allLines.slice(start)) {
    const m = / 015 \S+ :[|`\- ]*([*!]?)([A-Za-z0-9][A-Za-z0-9.-]*) /.exec(line);
    if (m) marks.set(m[2].toLowerCase(), m[1]);
  }
  return marks;
}

/** The server jupes `oper`'s server holds (JUPE with no argument: 282 rows, 283 end). */
async function jupeRows(oper: RawSocketClient): Promise<string[]> {
  oper.clearRawBuffer();
  const start = oper.allLines.length;
  oper.send('JUPE');
  await oper.waitForLine(/ 283 /, 10_000);
  return oper.allLines.slice(start).filter(l => / 282 /.test(l));
}

/** The G-lines `oper`'s server holds (STATS g: 247 rows, 219 end). */
async function glineRows(oper: RawSocketClient): Promise<string[]> {
  oper.clearRawBuffer();
  const start = oper.allLines.length;
  oper.send('STATS g');
  await oper.waitForLine(/ 219 /, 10_000);
  return oper.allLines.slice(start).filter(l => / 247 /.test(l));
}

const activeJupe = (rows: string[], name: string): boolean =>
  rows.some(l => new RegExp(` 282 \\S+ ${reEscape(name)} \\d+ \\S+ \\+ `, 'i').test(l));

const activeGline = (rows: string[], mask: string): boolean =>
  rows.some(l => new RegExp(` 247 \\S+ G ${reEscape(mask)} \\d+ \\d+ \\d+ [<>]?\\+ `, 'i').test(l));

/** An IRC operator on the slot, logged in to AuthServ as the X3 admin, for
 * O3 commands that must not depend on the hub (X3 is behind the slot). */
async function x3OperOnSlot(): Promise<X3Client> {
  const c = new X3Client();
  await c.connect(SLOT.host, SLOT.port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('t14x'));
  await c.waitForNumeric('001', 25_000);
  await sleep(1000);
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 5000);
  const auth = await c.auth(X3_ADMIN.account, X3_ADMIN.password, 15_000);
  if (!auth.success) {
    c.close();
    throw new Error(`AuthServ refused the X3 admin on the slot: ${auth.lines.join(' | ')}`);
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    if (await c.myAccess() >= 1000) return c;
    await sleep(300);
  }
  c.close();
  throw new Error('O3 never granted the X3 admin its oper level on the slot');
}

/** Poll `probe` until it answers true or `ms` pass. */
async function until(probe: () => Promise<boolean>, ms: number, stepMs = 500): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await probe()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}

(RUN ? describe : describe.skip)('A burst-gated link gets KILL, end-of-burst and (at release) bans', () => {
  it('kill passes, bans re-burst at release, no server stays bursting', async () => {
    const id = uniqueId().slice(0, 6).toLowerCase();
    const jupeDuring = `t14j-${id}.example.com`;   // oper JUPE made while the slot is gated
    const jupeBefore = `t14n-${id}.example.com`;   // already on the slot: the re-burst must be a no-op
    const glineDuring = `*@t14g-${id}.example.com`; // O3 G-line made while the leaf is gated

    const clients: RawSocketClient[] = [];
    const pool: string[] = [];
    let fake: StalledLeaf | null = null;
    let hubCmd: RawSocketClient | null = null;
    let x3s: X3Client | null = null;
    let gline = false;
    let bouncer: RawSocketClient | null = null;

    try {
      // ---- Setup: everything that registers on the hub happens before the
      // fake leaf links (a hub mid-burst defers bouncer logins).
      const acc = await getTestAccount(); if (acc.fromPool) pool.push(acc.account);
      const b = await createSaslBouncerClient(acc.account, acc.password,
        { nick: uniqueNick('t14b'), host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port });
      bouncer = b.client; clients.push(b.client);
      expect(await bouncerEnableHold(b.client), 'a local bouncer session (the gate needs one)').toBe(true);
      const probe = b.nick; // a hub user: unknown on a gated link
      phase(`hub session ${probe}`);

      hubCmd = await ircOper(); clients.push(hubCmd);                  // SQUIT/CONNECT/KILL/JUPE
      const hubLinks = await ircOper(); clients.push(hubLinks);        // LINKS/MAP/WHOIS
      const sop = await ircOper(SLOT.host, SLOT.port); clients.push(sop);
      sop.send(`MODE ${ownNick(sop)} +s +1024`); // server notices with SNO_NETWORK (jupes)
      const lop = await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port); clients.push(lop);
      const victim = await slotClient(uniqueNick('t14v')); clients.push(victim);
      const victimNick = ownNick(victim);
      x3s = await x3OperOnSlot(); clients.push(x3s);
      phase('opers on hub, slot and leaf; victim on the slot; O3 on the slot');

      expect(await waitLink(hubLinks, SLOT_NAME, true, 30_000), 'the slot starts linked').toBe(true);
      expect(await waitLink(hubLinks, LEAF_NAME, true, 30_000), 'the leaf starts linked').toBe(true);

      hubCmd.send(`JUPE +${jupeBefore} * 300 :burst-gate test (no-op re-burst)`);
      expect(await until(async () => activeJupe(await jupeRows(sop), jupeBefore), 15_000),
        'a jupe made before the window reaches the slot').toBe(true);

      // ---- The window opens: a direct link of the hub stays IsBurst.
      fake = await linkStalledLeaf();
      const hubMap = await mapMarks(hubLinks);
      expect(hubMap.get(FAKE_NAME), `the hub sees the fake leaf still bursting: ${JSON.stringify([...hubMap])}`).toBe('*');
      phase('fake leaf linked, burst held open');

      hubCmd.send(`SQUIT ${LEAF_NAME} :burst-gate test`);
      hubCmd.send(`SQUIT ${SLOT_NAME} :burst-gate test`);
      expect(await waitLink(hubLinks, LEAF_NAME, false, 20_000), 'the leaf split').toBe(true);
      expect(await waitLink(hubLinks, SLOT_NAME, false, 20_000), 'the slot split').toBe(true);
      const noopMark = sop.allLines.length;
      phase('slot and leaf split');

      // The slot links after this moment, so its gate holds until at least
      // 30 s after it (its own deadline) unless the fake ends its burst.
      const slotConnectSent = Date.now();
      hubCmd.send(`CONNECT ${SLOT_NAME}`);
      expect(await waitLink(hubLinks, SLOT_NAME, true, 20_000), 'the slot relinked').toBe(true);
      expect(await until(async () => (await whoisServer(hubLinks, victimNick))?.toLowerCase() === SLOT_NAME,
        10_000), 'the hub has the slot user from its burst').toBe(true);
      expect(await whoisServer(sop, probe),
        'the slot is burst-gated: the hub user is not introduced to it yet').toBeNull();
      phase('slot relinked and gated');

      // (a) A KILL during the window reaches the gated slot.
      const victimMark = victim.allLines.length;
      hubCmd.send(`KILL ${victimNick} :burst-gate test kill`);
      const killed = await until(async () => closedOrKilled(victim, victimMark).length > 0, 6000, 250);
      expect.soft(killed, '(a) the slot disconnects the user a hub oper killed during the gate').toBe(true);
      expect.soft(await whoisServer(sop, victimNick), '(a) the slot no longer has the killed user').toBeNull();
      phase(`(a) kill ${killed ? 'reached' : 'did NOT reach'} the gated slot`);

      // (b) An oper's ban change during the slot's window (held toward it).
      hubCmd.send(`JUPE +${jupeDuring} * 300 :burst-gate test`);

      // The leaf relinks while the slot is still gated: its EB is relayed to
      // the gated slot, and the leaf is gated too.
      expect(await whoisServer(sop, probe), 'the slot is still gated when the leaf relinks').toBeNull();
      hubCmd.send(`CONNECT ${LEAF_NAME}`);
      expect(await waitLink(hubLinks, LEAF_NAME, true, 20_000), 'the leaf relinked').toBe(true);
      expect(await whoisServer(lop, probe),
        'the leaf is burst-gated: the hub user is not introduced to it yet').toBeNull();
      phase('leaf relinked and gated');

      // (b) An O3 G-line during the leaf's window (X3 -> slot -> hub, held toward the leaf).
      const gl = await x3s.gline(glineDuring, '5m', 'burst-gate test');
      // O3 answers "G-line issued for <mask>." (the helper's success test
      // looks for "added"/"gline" only).
      expect(gl.success || gl.lines.some(l => /G-line (issued|added)/i.test(l)),
        `O3 GLINE: ${gl.lines.join(' | ')}`).toBe(true);
      gline = true;
      await sleep(1500); // X3 -> slot -> hub
      phase(`window so far ${((Date.now() - slotConnectSent) / 1000).toFixed(1)}s after the slot's CONNECT`);
      expect(Date.now() - slotConnectSent, 'the window lasted the whole test (the slot gate deadline not reached)')
        .toBeLessThan(WINDOW_BUDGET_MS);
      expect(await whoisServer(lop, probe), 'the leaf was still gated when the G-line passed the hub').toBeNull();
      expect(await whoisServer(sop, probe), 'the slot is still gated when the fake leaf ends its burst').toBeNull();
      phase('(b) G-line made while the leaf is gated');

      // ---- The window closes: the fake leaf's EB (relayed to both gated
      // links first), then the release.
      fake.finish();
      expect(await until(async () => (await whoisServer(sop, probe)) !== null, 20_000),
        'the slot gate released').toBe(true);
      expect(await until(async () => (await whoisServer(lop, probe)) !== null, 20_000),
        'the leaf gate released').toBe(true);
      phase('gates released');

      // (b) The bans the gate held came with the release.
      const jupeArrived = await until(async () => activeJupe(await jupeRows(sop), jupeDuring), 10_000);
      const glineArrived = await until(async () => activeGline(await glineRows(lop), glineDuring), 10_000);
      phase(`(b) jupe on the slot: ${jupeArrived}; G-line on the leaf: ${glineArrived}`);
      expect.soft(jupeArrived, '(b) the jupe made during the slot window is on the slot after release').toBe(true);
      expect.soft(glineArrived, '(b) the G-line made during the leaf window is on the leaf after release').toBe(true);
      // A ban the slot already had came again (at the relink and at the
      // release) with the same lastmod: no add/activate there.  The jupe
      // made during the window is the control: its add notice did arrive.
      const notices = sop.allLines.slice(noopMark);
      expect.soft(notices.some(l => l.includes(`JUPE for ${jupeDuring}`)),
        '(b) the slot oper gets jupe notices (control)').toBe(true);
      expect.soft(notices.filter(l => l.includes(`JUPE for ${jupeBefore}`)),
        '(b) the re-sent jupe the slot already had changed nothing there').toEqual([]);
      expect.soft(activeJupe(await jupeRows(sop), jupeBefore), '(b) the earlier jupe is still active on the slot').toBe(true);

      // (c) No server stays bursting on either gated link.
      await sleep(10_000);
      const slotMap = await mapMarks(sop);
      const leafMap = await mapMarks(lop);
      phase(`slot MAP ${JSON.stringify([...slotMap])}; leaf MAP ${JSON.stringify([...leafMap])}`);
      expect(slotMap.has(FAKE_NAME), 'the slot lists the fake leaf').toBe(true);
      expect(leafMap.has(FAKE_NAME), 'the leaf lists the fake leaf').toBe(true);
      const stuck = (m: Map<string, string>) => [...m].filter(([, mark]) => mark !== '').map(([n, mark]) => `${mark}${n}`);
      expect.soft(stuck(slotMap), '(c) servers still bursting or awaiting ack on the slot').toEqual([]);
      expect.soft(stuck(leafMap), '(c) servers still bursting or awaiting ack on the leaf').toEqual([]);
    } finally {
      // The fake must end its burst before anything else: until then every
      // new link of the hub is gated.
      if (fake) {
        try { fake.finish(); } catch { /* */ }
        await sleep(500);
        try { await fake.squit(); } catch { /* */ }
      }
      if (hubCmd) {
        try {
          hubCmd.send(`JUPE -${jupeDuring} * 300 :burst-gate test cleanup`);
          hubCmd.send(`JUPE -${jupeBefore} * 300 :burst-gate test cleanup`);
        } catch { /* */ }
      }
      if (x3s && gline) {
        try { await x3s.ungline(glineDuring); } catch { /* */ }
      }
      await restoreLinks([SLOT_NAME, LEAF_NAME]);
      if (bouncer) { try { await bouncerDisableHold(bouncer); } catch { /* */ } }
      for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
      for (const a of pool) releaseTestAccount(a);
    }
  }, 300_000);
});
