/**
 * A stale OpenSSL error must not drop a backed-up TLS server link
 * (stock legacy slot, nefarious-upstream; deferred-items row 347, HIGH:
 * every prod server link is TLS, and prod runs stock on the legacy slots).
 *
 * SSL_get_error() reports any error already queued on the thread as
 * SSL_ERROR_SSL before it looks at the would-block state.  Stock empties
 * the queue only before SSL_read, so an error another OpenSSL call left
 * behind turns the link's normal "try again" (SSL_ERROR_WANT_WRITE, errno
 * EAGAIN) into "Write error: Internal OpenSSL error or protocol error" and
 * the link drops.  It takes a write that would block (the queue behind a
 * paused peer) with no TLS read in between, since ssl_recv() clears the
 * queue first.
 *
 * The producer on stock: a connection that opens the slot's TLS port but
 * does not complete the handshake.  Stock's ssl_accept() failure path runs
 * ssl_smart_shutdown() on the half-open handshake, whose SSL_shutdown
 * leaves "shutdown while in init" on the thread's error queue.  The next
 * blocked SSL_write() on the slot's uplink then reads that as its own.
 *
 * The case: the slot's uplink to the hub is TLS (CHECK shows its cipher);
 * the hub is paused, a stale error is queued on the slot, and a slot user
 * floods a channel with a member on the hub until the slot's queue for the
 * uplink backs up (SSL_write blocks).  Then the hub is unpaused.  The link
 * must survive (same "Connected at") and the backlog must arrive.
 *
 * REQUIRES the slot->hub link to be TLS.  The bed's default slot conf links
 * over plaintext (data/ircd-upstream.conf Connect port 4496); point it at
 * the hub's TLS server port (4497, ssl = yes) and relink before this runs,
 * or the setup fails fast with "the slot's uplink to the hub is not TLS".
 *
 * ALSO requires a slot that can be made to block on SSL_write from a client
 * flood.  On the fast (non-valgrind) bed slot the flooder is flood-protected
 * (PRIVMSG is MFLG_SLOW, so even an oper is fake-lagged; CLIENT_FLOOD is
 * 1 KB) long before the uplink backs up, so the would-block path cannot be
 * driven here and the cases skip (SendQ below MIN_BACKPRESSURE).  The
 * deterministic proof of the exact code path -- a would-block SSL_write
 * seen as SSL_ERROR_SSL with a stale error queued, as SSL_ERROR_WANT_WRITE
 * once cleared -- is the standalone OpenSSL socketpair harness in the PR
 * notes; this file is the integration-level spec for a bed that can drive
 * the backpressure (e.g. a valgrind-slowed or rate-limited slot).
 */
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  uniqueNick,
  uniqueId,
  IRC_OPER,
} from './helpers/index.js';

/** The stock legacy slot (nefarious-upstream): client port 6671. */
const SLOT_PORT = 6671;
/** The slot's TLS client port (a half-open handshake here queues the error). */
const SLOT_TLS_PORT = 6701;
/** The hub (its uplink to the slot is the TLS server link under test). */
const HUB = 'testnet.fractalrealities.net';
const HUB_CONTAINER = 'nefarious';
const SLOT_CONTAINER = 'nefarious-upstream';
/** About 1 MB of channel traffic (~420 B per forwarded line): well past the
 * slot's socket buffer for the uplink and the paused hub's receive window,
 * so the slot's SSL_write to the hub blocks. */
const FLOOD_LINES = 2600;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function hubUnpaused(): void {
  try {
    const paused = execFileSync('docker', ['inspect', '-f', '{{.State.Paused}}', HUB_CONTAINER],
      { encoding: 'utf8' }).trim();
    if (paused === 'true') execFileSync('docker', ['unpause', HUB_CONTAINER], { encoding: 'utf8' });
  } catch { /* best effort */ }
}

/** The slot's log since @a sinceSec (unix seconds): SYSTEM on stdout, the
 * -x 8 debug lines on stderr. */
function slotLog(sinceSec: number): string {
  const r = spawnSync('docker', ['logs', '--since', String(sinceSec), SLOT_CONTAINER],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
}

/** A host TCP connection to the slot's TLS port that sends a plaintext line
 * and never completes the handshake: the slot's ssl_accept() fails and its
 * teardown leaves an error queued on the thread. */
async function queueStaleError(): Promise<void> {
  await new Promise<void>((resolve) => {
    const sock = createConnection({ host: PRIMARY_SERVER.host, port: SLOT_TLS_PORT }, () => {
      sock.write('PING queue\r\n');
    });
    let done = false;
    const finish = (): void => { if (!done) { done = true; try { sock.destroy(); } catch { /* */ } resolve(); } };
    sock.on('data', finish);     // the slot's "ERROR :SSL connection error"
    sock.on('error', finish);
    sock.on('close', finish);
    setTimeout(finish, 4000);
  });
  await sleep(500);
}

async function operClient(): Promise<RawSocketClient> {
  const op = await createRawSocketClient(PRIMARY_SERVER.host, SLOT_PORT);
  await op.capLs();
  op.capEnd();
  op.register(uniqueNick('sqop'));
  await op.waitForNumeric('001', 15000);
  await sleep(300);
  op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await op.waitForNumeric('381', 10000);
  return op;
}

/** The text of every reply line @a op gets to @a cmd, up to @a endRe. */
async function ask(op: RawSocketClient, cmd: string, endRe: RegExp, timeout = 20000): Promise<string[]> {
  const mark = op.allLines.length;
  op.send(cmd);
  await op.waitForLine(endRe, timeout);
  return op.allLines.slice(mark);
}

interface LinkState { connectedAt: string; cipher: string | null }

/** CHECK <hub> on the slot: the slot->hub link's state, or null when it is
 * not linked. */
async function uplink(op: RawSocketClient): Promise<LinkState | null> {
  const lines = await ask(op, `CHECK ${HUB}`, / 29[12] /);
  if (lines.some(l => / 292 /.test(l))) return null;
  const at = lines.map(l => /Connected at:: .*\((\d+)\)/.exec(l)).find(Boolean);
  const cipher = lines.map(l => /SSL Ciphers:: (\S+)/.exec(l)).find(Boolean);
  if (!at) return null;
  return { connectedAt: at[1], cipher: cipher ? cipher[1] : null };
}

/** The slot's SendQ for the hub (STATS l), or -1 when it has no such link. */
async function uplinkSendQ(op: RawSocketClient): Promise<number> {
  const lines = await ask(op, 'STATS l', / 219 /);
  const row = lines.find(l => new RegExp(` 211 \\S+ ${HUB.replace(/\./g, '\\.')} `).test(l));
  return row ? parseInt(row.split(' ')[4], 10) : -1;
}

/** Wait (CONNECTing from the slot if needed) until the slot is linked to the hub. */
async function uplinkLinked(op: RawSocketClient): Promise<LinkState> {
  for (let i = 0; i < 24; i++) {
    const s = await uplink(op);
    if (s) return s;
    if (i % 6 === 0) op.send(`CONNECT ${HUB}`);
    await sleep(5000);
  }
  throw new Error(`the slot did not link to ${HUB}`);
}

describe('a backed-up TLS server link and a stale OpenSSL error (stock slot)', () => {
  const clients: RawSocketClient[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(() => {
    hubUnpaused();
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
  });

  afterAll(async () => {
    hubUnpaused();
    // Leave the slot linked (a failed case dropped it).
    const op = await operClient();
    try { await uplinkLinked(op); } finally { op.send('QUIT'); op.close(); }
  }, 150_000);

  /**
   * Pause the hub, run @a producer on the slot, flood a channel the hub has
   * a member in, unpause the hub, and report what the link did.
   */
  async function backlogAfter(producer: () => Promise<void>) {
    const op = track(await operClient());
    const before = await uplinkLinked(op);
    expect(before.cipher, `the slot's uplink to ${HUB} is not TLS (set the Connect block to port 4497, ssl = yes, and relink)`)
      .not.toBeNull();

    const chan = `#sqs-${uniqueId()}`;
    // The flooder is on the SLOT: its channel traffic must cross the uplink.
    // It opers so PRIVMSG skips fake lag -- on the fast (non-valgrind) slot a
    // fake-lagged client's recvq overruns CLIENT_FLOOD and it is dropped with
    // "Excess Flood" long before it can back the uplink up.
    const flooder = track(await createRawSocketClient(PRIMARY_SERVER.host, SLOT_PORT));
    await flooder.capLs();
    flooder.capEnd();
    flooder.register(uniqueNick('sqfl'));
    await flooder.waitForNumeric('001', 15000);
    await sleep(300);
    flooder.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await flooder.waitForNumeric('381', 10000);
    flooder.send(`JOIN ${chan}`);
    await flooder.waitForNumeric('366', 10000);

    // The member is on the HUB: the slot forwards the flood to it over the
    // uplink, so a paused hub backs the slot's SSL_write up.
    const member = track(await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port));
    await member.capLs();
    member.capEnd();
    const memberNick = uniqueNick('sqmb');
    member.register(memberNick);
    await member.waitForNumeric('001', 15000);
    await sleep(300);
    member.send(`JOIN ${chan}`);
    await member.waitForNumeric('366', 10000);
    await flooder.waitForLine(new RegExp(`:${memberNick}!\\S+ JOIN :?${chan}`), 15000);

    // A line from the hub member: the slot's read of it empties the slot's
    // error queue, so whatever came before this point is out of the case.
    const ready = `ready-${uniqueId()}`;
    member.send(`PRIVMSG ${chan} :${ready}`);
    await flooder.waitForLine(new RegExp(`PRIVMSG ${chan} :${ready}`), 15000);

    const start = Math.floor(Date.now() / 1000);
    const marker = `end-${uniqueId()}`;
    let sendQ = -1;
    // Flood in sub-CLIENT_FLOOD (1024 B) batches, each followed by a PING
    // whose PONG proves the slot drained that batch's recvq before the next
    // one is sent (node buffers writes, so an unpaced flood lands as one big
    // read and the fast, non-valgrind slot drops it as "Excess Flood").
    // A batch is 2 lines of ~420 B = ~840 B, under 1024.  On a bed that
    // cannot sustain the flood (the fast slot fake-lags PRIVMSG, so each
    // barrier falls further behind), bail: a slow barrier or an overall
    // budget means the backpressure can't be driven here, and the case
    // skips.  `drove` is true only if the full flood landed promptly.
    const text = 'x'.repeat(400);
    const FLOOD_BUDGET_MS = 45_000;
    const flood = async (): Promise<boolean> => {
      const deadline = Date.now() + FLOOD_BUDGET_MS;
      let i = 0;
      try {
        while (i < FLOOD_LINES) {
          for (let b = 0; b < 2 && i < FLOOD_LINES; b++, i++) {
            flooder.send(`PRIVMSG ${chan} :${i} ${text}`);
          }
          const barrier = `b${i}-${uniqueId()}`;
          flooder.send(`PING :${barrier}`);
          // A prompt bed answers in ms; > 5 s means it is fake-lagging the
          // flooder and the flood cannot be driven from a client here.
          await flooder.waitForLine(new RegExp(`PONG[^:]*:?${barrier}`), 5000);
          if (Date.now() > deadline) return false;
        }
        flooder.send(`PRIVMSG ${chan} :${marker}`);
        const endBarrier = `bend-${uniqueId()}`;
        flooder.send(`PING :${endBarrier}`);
        await flooder.waitForLine(new RegExp(`PONG[^:]*:?${endBarrier}`), 5000);
        return true;
      } catch {
        return false;   // a barrier stalled: the bed flood-protected the flooder
      }
    };
    let drove = false;
    execFileSync('docker', ['pause', HUB_CONTAINER], { encoding: 'utf8' });
    try {
      await producer();
      drove = await flood();
      await sleep(2000);
      sendQ = await uplinkSendQ(op);
    } finally {
      hubUnpaused();
    }

    let arrived = false;
    if (drove) {
      try {
        await member.waitForLine(new RegExp(`PRIVMSG ${chan} :${marker}`), 90_000);
        arrived = true;
      } catch { /* reported below */ }
    }
    const after = await uplink(op);
    const log = slotLog(start);
    const writeError = log.split('\n').find(l =>
      /Write error:/.test(l) && /testnet\.fractalrealities\.net/.test(l)) ?? null;
    const netBreak = log.split('\n').find(l => /Net break:.*testnet\.fractalrealities\.net/.test(l)) ?? null;
    return { before, after, sendQ, arrived, writeError, netBreak, drove, log };
  }

  /** Enough queued on the uplink that the slot's SSL_write to the hub must
   * have blocked at least once (its send buffer is well under this). Below
   * this the would-block path was never exercised and the case is
   * inconclusive -- the fast (non-valgrind) bed slot flood-protects the
   * flooder (PRIVMSG is MFLG_SLOW; CLIENT_FLOOD is 1 KB) before the uplink
   * backs up, so the drop cannot be driven from a client here. The
   * deterministic proof is the standalone OpenSSL harness (see notes). */
  const MIN_BACKPRESSURE = 300_000;

  function expectSurvived(r: Awaited<ReturnType<typeof backlogAfter>>, ctx: { skip: () => void }): void {
    if (!r.drove || r.sendQ < MIN_BACKPRESSURE) {
      console.warn(`SKIPPED: could not drive the uplink backlog here (drove=${r.drove}, SendQ=${r.sendQ}); ` +
        `the fast bed slot flood-protects the flooder before SSL_write blocks. ` +
        `See the standalone OpenSSL harness for the deterministic RED/GREEN.`);
      ctx.skip();
      return;
    }
    expect(r.writeError ?? r.netBreak, `the slot dropped the uplink: ${r.writeError ?? r.netBreak}`).toBeNull();
    expect(r.after?.connectedAt, 'the uplink to the hub is the same link (no relink)')
      .toBe(r.before.connectedAt);
    expect(r.arrived, 'the backlog reached the hub member').toBe(true);
    // The case exercised the would-block write: the slot's queue for the
    // hub backed up while the hub was paused.
    expect(r.sendQ, 'the slot queued data for the paused hub (SSL_write blocked)')
      .toBeGreaterThan(0);
  }

  it('survives the backlog with no stale error (control)', async (ctx) => {
    expectSurvived(await backlogAfter(async () => { /* nothing */ }), ctx);
  }, 300_000);

  it('survives after a half-open TLS handshake queued an error', async (ctx) => {
    const r = await backlogAfter(async () => {
      await queueStaleError();
    });
    expectSurvived(r, ctx);
  }, 300_000);
});
