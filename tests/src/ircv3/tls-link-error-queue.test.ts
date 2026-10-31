/**
 * A stale OpenSSL error must not drop a backed-up TLS server link
 * (deferred-items row 347, HIGH: every prod server link is TLS).
 *
 * SSL_get_error() reports any error already queued on the thread as
 * SSL_ERROR_SSL before it looks at the would-block state.  The ircd emptied
 * the queue only before SSL_read, and several OpenSSL users leave errors
 * behind, so the link's normal "try again" (SSL_ERROR_WANT_WRITE, errno
 * EAGAIN) became "Write error: Internal OpenSSL error or protocol error"
 * and the link dropped.  It takes a write that would block (a netburst, or
 * the queue behind a main-loop stall) with no TLS read in between, since
 * ssl_recv() cleared the queue first.
 *
 * Each case: the leaf (linked to the hub over TLS; CHECK shows its cipher)
 * is paused, a stale error is queued on the hub, and a hub user floods a
 * channel with a member on the leaf until the hub's queue for the leaf
 * backs up (SSL_write blocks).  Then the leaf is unpaused.  The link must
 * survive (same "Connected at"), and the backlog must arrive.
 *
 * The producers, both seen on the bed:
 *  - a forged OAUTHBEARER token: kc_jwt's RSA verify of a bad signature
 *    leaves rsa errors queued.  Any unregistered client can send one.
 *  - GITSYNC: libssh2 (built on OpenSSL's libcrypto) reads the
 *    OpenSSH-format key through OpenSSL's PEM decoder first, which fails and
 *    leaves a DECODER error.  The periodic sync runs in the same timer pass
 *    as the chathistory purge that stalls the loop for ~20 s; that is how
 *    the hub->leaf link dropped in W3 Task 10.
 */
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  IRC_OPER,
  uniqueNick,
  uniqueId,
} from '../helpers/index.js';
import { authenticateSaslOAuthBearer } from '../helpers/sasl.js';

const LEAF = 'leaf.fractalrealities.net';
const HUB_CONTAINER = 'nefarious';
const LEAF_CONTAINER = 'nefarious2';
const KEYCLOAK = process.env.KEYCLOAK_URL || 'http://localhost:8080';
const REALM = process.env.KEYCLOAK_REALM || 'testnet';
/** About 1 MB of channel traffic: well past the hub's send buffer for the
 * link and the paused leaf's receive window (~250 KB on the bed). */
const FLOOD_LINES = 3000;
/** GITSYNC_INTERVAL on the bed; the purge runs in the same timer pass. */
const SYNC_INTERVAL_S = 300;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function leafUnpaused(): void {
  try {
    const paused = execFileSync('docker', ['inspect', '-f', '{{.State.Paused}}', LEAF_CONTAINER],
      { encoding: 'utf8' }).trim();
    if (paused === 'true') execFileSync('docker', ['unpause', LEAF_CONTAINER], { encoding: 'utf8' });
  } catch { /* best effort */ }
}

/** The hub's log since @a sinceSec (unix seconds): the SYSTEM lines reach
 * the container's stdout, the debug lines its stderr. */
function hubLog(sinceSec: number): string {
  const r = spawnSync('docker', ['logs', '--since', String(sinceSec), HUB_CONTAINER],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
}

/** Wait until the hub's periodic pass -- GitSync and the chathistory purge
 * share one timer second on the bed -- is neither due during the next
 * @a needS seconds nor still stalling the loop.  That pass queues a stale
 * error of its own: a case that overlaps it tests the timer, not its own
 * producer.  The purge line marks the phase (a GITSYNC force does not
 * move the periodic timer). */
async function clearOfPeriodicSync(needS: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const log = hubLog(now - SYNC_INTERVAL_S - 5);
  const stamps = [...log.matchAll(
    /^\[(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})\] DEBUG \[DEBUG\]: history: purging/gm)]
    .map(m => Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000);
  if (stamps.length === 0) return;
  const last = stamps[stamps.length - 1];
  const since = now - last;
  const next = last + SYNC_INTERVAL_S;
  if (since < 30) await sleep((30 - since) * 1000);
  else if (next - now < needS) await sleep((next - now + 30) * 1000);
}

async function operClient(): Promise<RawSocketClient> {
  const op = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  await op.capLs();
  op.capEnd();
  op.register(uniqueNick('tqop'));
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

/** CHECK <leaf> on the hub: null when the leaf is not linked. */
async function leafLink(op: RawSocketClient): Promise<LinkState | null> {
  const lines = await ask(op, `CHECK ${LEAF}`, / 29[12] /);
  if (lines.some(l => / 292 /.test(l))) return null;
  const at = lines.map(l => /Connected at:: .*\((\d+)\)/.exec(l)).find(Boolean);
  const cipher = lines.map(l => /SSL Ciphers:: (\S+)/.exec(l)).find(Boolean);
  if (!at) return null;
  return { connectedAt: at[1], cipher: cipher ? cipher[1] : null };
}

/** The hub's SendQ for the leaf (STATS l), or -1 when it has no such link. */
async function leafSendQ(op: RawSocketClient): Promise<number> {
  const lines = await ask(op, 'STATS l', / 219 /);
  const row = lines.find(l => new RegExp(` 211 \\S+ ${LEAF.replace(/\./g, '\\.')} `).test(l));
  return row ? parseInt(row.split(' ')[4], 10) : -1;
}

/** Wait (CONNECTing if needed) until the leaf is linked to the hub. */
async function leafLinked(op: RawSocketClient): Promise<LinkState> {
  for (let i = 0; i < 24; i++) {
    const s = await leafLink(op);
    if (s) return s;
    if (i % 6 === 0) op.send(`CONNECT ${LEAF}`);
    await sleep(5000);
  }
  throw new Error(`${LEAF} did not link back to the hub`);
}

/** A forged OAUTHBEARER token for the realm's RS256 key: a valid header
 * and claims, a random signature. */
async function forgedToken(): Promise<string> {
  const res = await fetch(`${KEYCLOAK}/realms/${REALM}/protocol/openid-connect/certs`);
  const jwks = await res.json() as { keys: Array<{ kid: string; alg?: string; use?: string }> };
  const key = jwks.keys.find(k => k.alg === 'RS256' && k.use !== 'enc');
  if (!key) throw new Error('the realm publishes no RS256 signing key');
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [
    b64({ alg: 'RS256', typ: 'JWT', kid: key.kid }),
    b64({ sub: 'tlsq', preferred_username: 'tlsq', iat: now, exp: now + 600 }),
    randomBytes(256).toString('base64url'),
  ].join('.');
}

describe('a backed-up TLS server link and a stale OpenSSL error', () => {
  const clients: RawSocketClient[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(() => {
    leafUnpaused();
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
  });

  afterAll(async () => {
    leafUnpaused();
    // Leave the leaf linked (a failed case dropped it).
    const op = await operClient();
    try { await leafLinked(op); } finally { op.send('QUIT'); op.close(); }
  }, 150_000);

  /**
   * Pause the leaf, run @a producer on the hub, flood a channel the leaf
   * has a member in, unpause the leaf, and report what the link did.
   */
  async function backlogAfter(producer: (op: RawSocketClient, start: number) => Promise<void>) {
    const op = track(await operClient());
    const before = await leafLinked(op);
    expect(before.cipher, `the hub's link to ${LEAF} is TLS`).not.toBeNull();

    const chan = `#tlsq-${uniqueId()}`;
    const flooder = track(await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port));
    await flooder.capLs();
    flooder.capEnd();
    flooder.register(uniqueNick('tqfl'));
    await flooder.waitForNumeric('001', 15000);
    await sleep(300);
    flooder.send(`JOIN ${chan}`);
    await flooder.waitForNumeric('366', 10000);
    // +P: the flood is not stored in chathistory.
    flooder.send(`MODE ${chan} +P`);
    await flooder.waitForLine(new RegExp(`MODE ${chan} \\+P`), 10000);

    const member = track(await createRawSocketClient(SECONDARY_SERVER.host, SECONDARY_SERVER.port));
    await member.capLs();
    member.capEnd();
    const memberNick = uniqueNick('tqlf');
    member.register(memberNick);
    await member.waitForNumeric('001', 15000);
    await sleep(300);
    member.send(`JOIN ${chan}`);
    await member.waitForNumeric('366', 10000);
    await flooder.waitForLine(new RegExp(`:${memberNick}!\\S+ JOIN :?${chan}`), 15000);

    await clearOfPeriodicSync(90);
    // A line from the leaf: the hub's read of it empties its error queue,
    // so whatever the hub did before (a periodic sync) is out of the case.
    const ready = `ready-${uniqueId()}`;
    member.send(`PRIVMSG ${chan} :${ready}`);
    await flooder.waitForLine(new RegExp(`PRIVMSG ${chan} :${ready}`), 15000);
    const start = Math.floor(Date.now() / 1000);
    const marker = `end-${uniqueId()}`;
    let sendQ = -1;
    execFileSync('docker', ['pause', LEAF_CONTAINER], { encoding: 'utf8' });
    try {
      await producer(op, start);
      const text = 'x'.repeat(300);
      for (let i = 0; i < FLOOD_LINES; i++) {
        flooder.send(`PRIVMSG ${chan} :${i} ${text}`);
        if (i % 500 === 499) await sleep(300);
      }
      flooder.send(`PRIVMSG ${chan} :${marker}`);
      await sleep(4000);
      sendQ = await leafSendQ(op);
    } finally {
      leafUnpaused();
    }

    let arrived = false;
    try {
      await member.waitForLine(new RegExp(`PRIVMSG ${chan} :${marker}`), 90_000);
      arrived = true;
    } catch { /* reported below */ }
    const after = await leafLink(op);
    const log = hubLog(start);
    const writeError = log.split('\n').find(l => /Write error: .* for leaf\./.test(l)) ?? null;
    return { before, after, sendQ, arrived, writeError, log };
  }

  function expectSurvived(r: Awaited<ReturnType<typeof backlogAfter>>): void {
    expect(r.writeError, `the hub dropped the link: ${r.writeError}`).toBeNull();
    expect(r.after?.connectedAt, 'the link to the leaf is the same link (no relink)')
      .toBe(r.before.connectedAt);
    expect(r.arrived, 'the backlog reached the leaf member').toBe(true);
    // The case exercised the would-block write: the hub's queue for the
    // leaf backed up while the leaf was paused.
    expect(r.sendQ, 'the hub queued data for the paused leaf (SSL_write blocked)')
      .toBeGreaterThan(0);
  }

  it('survives the backlog with no stale error (control)', async () => {
    expectSurvived(await backlogAfter(async () => { /* nothing */ }));
  }, 300_000);

  it('survives after a forged OAUTHBEARER token failed local validation', async () => {
    const r = await backlogAfter(async () => {
      const token = await forgedToken();
      const c = track(await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port));
      await c.capLs();
      await c.capReq(['sasl']);
      const res = await authenticateSaslOAuthBearer(c, token);
      expect(res.success, 'the forged token is refused').toBe(false);
      c.send('QUIT');
      await sleep(1000);
    });
    // The producer ran: the token reached the signature check and failed.
    expect(r.log, 'the token was rejected by the local JWT check')
      .toMatch(/SASL OAUTHBEARER: token rejected by local validation/);
    expectSurvived(r);
  }, 300_000);

  it('survives after a GITSYNC run (libssh2 key load)', async () => {
    const r = await backlogAfter(async (op) => {
      op.send('GITSYNC force');
      // The sync runs inline; its result notice follows (the log decides
      // below whether libssh2 got as far as the key).
      await op.waitForLine(/:GitSync (failed|completed)/, 60_000).catch(() => { /* */ });
      await sleep(1000);
    });
    // The producer ran: libssh2 got as far as loading the key.
    expect(r.log, 'GitSync loaded its SSH key (needs github.com:22 from the bed)')
      .toMatch(/GitSync: Using SSH key/);
    expectSurvived(r);
  }, 300_000);
});
