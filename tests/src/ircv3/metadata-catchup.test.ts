/**
 * Catch-up of an account's metadata across a split, at size (metadata
 * settings store, Part B, Task B6; design sections 3 and 4).
 *
 * With a store open the link burst no longer carries the keys that count
 * toward the key cap; the end-of-burst pull brings them.  Each server sweeps
 * every attached account on the network -- its own users' and the ones the
 * other side's burst just introduced -- asking the link with its fingerprint
 * of the account's rows; an answerer in step sends nothing, otherwise pages
 * of 128 rows, `MD +` until the end.
 *
 * The account here is online only on the hub (one writer client): after a
 * relink the leaf has no client of it of its own, so only the leaf's sweep
 * (asking the hub about the hub user its burst introduced) can bring the
 * rows.  The leaf's view is read first through an unauthenticated observer
 * on the leaf (`METADATA <writer> LIST`, the leaf's copy of the remote
 * user), so a device's own attach pull plays no part; then a device of the
 * account logs in on the leaf and lists its keys.
 *
 * Cases (in order; they share the account):
 *  - written during a split: 300 keys written on the hub while the leaf is
 *    split -> the leaf lists all 300 after the relink;
 *  - deleted during a split: 5 of them deleted on the hub while split ->
 *    absent on the leaf after the relink;
 *  - in step relink: a split and relink with no writes -> the hub's sweep
 *    of the leaf logs `0 pages`;
 *  - a server that holds nothing: a fake server asks with the empty
 *    fingerprint and follows each `MD +` -> all 300 keys, in key order,
 *    none twice (stands in for a restart on an empty store);
 *  - a stale server does not undo a delete: with the leaf split, a fake
 *    server holding the pre-delete live row of a key sends it to the hub and
 *    asks with that row's fingerprint -> the hub answers with the deletion
 *    marker, still reports the key absent, and after the relink the leaf has
 *    it absent too;
 *  - a server that never saw a key: with the leaf split, a NEW key is set and
 *    deleted on the hub -> after the relink the leaf's sweep of the hub takes
 *    rows, the deletion marker among them (the leaf's DEBUG parse log shows
 *    it), and the key is not set on the leaf; then a fake server linked to
 *    the hub sends the key's old live row -> not set on the hub or the leaf,
 *    and the leaf never receives that row.  The bed's fake server can link
 *    only to the hub (the leaf has no Connect block for it), so the stale
 *    row is sent to the hub, not to the leaf: this proves the marker reached
 *    a server that never held the key (only a fingerprint that counts
 *    markers makes the two sides differ there) and that the hub neither
 *    takes nor relays the stale row; it does not prove that the leaf itself
 *    refuses that row when it arrives on a link of its own;
 *  - three servers: only with the multi profile up (skipped, with the
 *    reason logged, otherwise).
 *
 * The split is held with a local JUPE of the leaf on the hub inside
 * acrossLeafSplit's `during`: the leaf autoconnects every 30 s on the bed,
 * and writing 300 keys at the METADATA rate limit takes longer.  The jupe is
 * lifted before acrossLeafSplit's CONNECT; afterAll lifts it again and
 * relinks if the link is not there.
 *
 * METADATA_MAX_KEYS is raised to 400 on all three servers (server 3 only when it is up and
 * linked) by oper SET (confirmed
 * by GET) and RESET in afterAll (confirmed).  The account is REGISTERed for
 * the run and deleted from Keycloak afterwards.
 *
 * Measured, not asserted (printed): the seconds from the relink (CONNECT)
 * until the leaf shows all the keys, the leaf's longest PING round trip in
 * that window, and both servers' sweep closing lines.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  RawSocketClient, createClientOnServer, PRIMARY_SERVER, SECONDARY_SERVER,
  isSecondaryServerAvailable, uniqueId, uniqueNick, IRC_OPER, getKeycloakAdminToken,
  type ServerConfig,
} from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { acrossLeafSplit, leafLinked, LEAF_NAME } from '../helpers/bed-control.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { pullAccountRows, storedRow, reEscape } from '../helpers/md-pull.js';
import { mdFingerprint } from '../helpers/md-fingerprint.js';
import { SERVERS } from '../helpers/multiserver.js';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const HUB_NAME = 'testnet.fractalrealities.net';
const CAP = 400;
const N = 300;
const KEYS = Array.from({ length: N }, (_, i) => `cu/k${String(i).padStart(3, '0')}`);
const valueOf = (k: string): string => `v${k.slice(-3)}`;
const DELETED = ['cu/k007', 'cu/k100', 'cu/k128', 'cu/k255', 'cu/k299'];
const STALE_KEY = 'cu/stale';

async function kcDeleteUser(token: string, username: string): Promise<void> {
  const res = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}/users?username=${encodeURIComponent(username)}&exact=true`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return;
  const users: Array<{ id: string }> = await res.json();
  for (const u of users) {
    await fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}/users/${u.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  }
}

/** `docker logs --since <since> <container>`, stdout and stderr, bounded to 30 s.
 * The ircds log every parsed S2S line at DEBUG: a minute is megabytes. */
function dockerLogsSince(container: string, since: string): string {
  const r = spawnSync('docker', ['logs', '--since', since, container],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 512 * 1024 * 1024 });
  return (r.stdout ?? '') + (r.stderr ?? '');
}

/** The last sweep closing line `container` logged for its sweep of `peer` since `since`, or null. */
function sweepLine(container: string, peer: string, since: string): string | null {
  const re = new RegExp(`metadata sync with ${reEscape(peer)}: \\d+ accounts in \\d+ requests, \\d+ pages[^\\n]*`, 'g');
  const all = dockerLogsSince(container, since).match(re);
  return all ? all[all.length - 1] : null;
}

/** Poll `sweepLine` until a line is there or `ms` passes. */
async function waitSweepLine(container: string, peer: string, since: string, ms: number): Promise<string | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const l = sweepLine(container, peer, since);
    if (l || Date.now() > deadline) return l;
    await sleep(1000);
  }
}

/** A client on `server` with metadata (and batch, for LIST's batch). */
async function mdClient(server: ServerConfig, prefix: string): Promise<Client> {
  const c = await createClientOnServer(server);
  await c.capLs();
  await c.capReq(['batch', 'draft/metadata-2']);
  c.capEnd();
  c.register(uniqueNick(prefix));
  await c.waitForNumeric('001', 15000);
  await sleep(300);
  return c;
}

async function operOn(server: ServerConfig): Promise<Client> {
  const c = await mdClient(server, 'cuop');
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 15000);
  return c;
}

/** An oper's SET/RESET of a feature, confirmed by the GET that follows it. */
async function operFeature(o: Client, command: string | null, name: string): Promise<string> {
  o.clearRawBuffer();
  if (command) o.send(command);
  o.send(`GET ${name}`);
  const line = await o.waitForLine(new RegExp(` 284 \\S+ :\\S+ value of ${name}: `), 10000);
  return line.slice(line.lastIndexOf(': ') + 2).trim();
}

/** A client on `server` logged into `acct` by SASL PLAIN, bouncer hold off. */
async function saslDevice(server: ServerConfig, acct: string, password: string): Promise<Client> {
  const c = await createClientOnServer(server);
  await c.capLs();
  await c.capReq(['sasl', 'batch', 'draft/metadata-2']);
  const r = await authenticateSaslPlain(c, acct, password);
  if (!r.success) {
    c.close();
    throw new Error(`SASL failed for ${acct}: ${r.error}`);
  }
  c.capEnd();
  c.register(uniqueNick('cud'));
  await c.waitForNumeric('001', 15000);
  await bouncerDisableHold(c);
  await sleep(300);
  return c;
}

/** One SET (a value) or delete (none); a RATE_LIMITED FAIL is pacing, retried. */
async function setKeyPaced(c: Client, key: string, value: string | null): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    c.send(value === null ? `METADATA * SET ${key}` : `METADATA * SET ${key} :${value}`);
    const r = await c.waitForParsedLine(
      m => (m.command === 'FAIL' && m.params[0] === 'METADATA') ||
           ((m.command === '761' || m.command === '766') &&
            m.params[2]?.toLowerCase() === key.toLowerCase()),
      10000);
    if (r.command === 'FAIL' && r.raw.includes('RATE_LIMITED')) {
      await sleep(1100);
      continue;
    }
    return r.raw;
  }
  throw new Error(`still RATE_LIMITED: ${key}`);
}

/** `METADATA <target> LIST`: key -> value, up to the batch's end; null when
 * the target is refused (FAIL, e.g. not on this server yet) or rate limited. */
async function listKeys(c: Client, target: string): Promise<Map<string, string> | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${target} LIST`);
  const out = new Map<string, string>();
  for (;;) {
    const m = await c.waitForParsedLine(
      x => x.command === '761' || x.command === 'FAIL' ||
           (x.command === 'BATCH' && (x.params[0] ?? '').startsWith('-')),
      10000);
    if (m.command === 'FAIL') return null;
    if (m.command === 'BATCH') return out;
    if (m.params[2]) out.set(m.params[2], m.trailing ?? '');
  }
}

/** What getKey returns for a key the server says is not set (766). */
const NOT_SET: unique symbol = Symbol('766 key not set');

/** `METADATA <target> GET <key>`: the value (761), or NOT_SET (766) -- both
 * for this key.  A RATE_LIMITED FAIL is pacing, retried; any other FAIL
 * (the GET refused: no such target, ...) throws with its text, so an
 * "absent" check never passes on a refused GET. */
async function getKey(c: Client, target: string, key: string): Promise<string | typeof NOT_SET> {
  for (let attempt = 0; attempt < 8; attempt++) {
    c.clearRawBuffer();
    c.send(`METADATA ${target} GET ${key}`);
    const m = await c.waitForParsedLine(
      x => (x.command === 'FAIL' && x.params[0] === 'METADATA') ||
           ((x.command === '761' || x.command === '766') &&
            x.params[2]?.toLowerCase() === key.toLowerCase()),
      5000);
    if (m.command === '761') return m.trailing ?? '';
    if (m.command === '766') return NOT_SET;
    if (m.raw.includes('RATE_LIMITED')) {
      await sleep(1100);
      continue;
    }
    throw new Error(`GET ${target} ${key} refused: ${m.raw}`);
  }
  throw new Error(`GET ${target} ${key}: still RATE_LIMITED`);
}

/** Poll `fn` every 500 ms until `ok` or `ms` passes; a rejection is "not yet"
 * (the last one is printed when the poll gives up).
 * @returns when `ok` first held (ms since epoch), or null. */
async function pollUntil<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      if (ok(await fn())) return Date.now();
      lastError = null;
    } catch (e) {
      lastError = (e as Error).message;
    }
    await sleep(500);
  }
  if (lastError) console.log(`[catchup] poll gave up after ${ms} ms; last attempt failed: ${lastError}`);
  return null;
}

/** Whether `name` is in the LINKS `op` sees. */
async function serverLinked(op: Client, name: string): Promise<boolean> {
  op.clearRawBuffer();
  op.send('LINKS');
  const lines: string[] = [];
  for (;;) {
    const l = await op.waitForLine(/ 36[45] /, 8000);
    lines.push(l);
    if (/ 365 /.test(l)) break;
  }
  return lines.some(l => / 364 /.test(l) && l.includes(` ${name} `));
}

/** Poll serverLinked (pollUntil's pace) until it reads `want` or `ms` passes. */
async function linkedWithin(op: Client, name: string, want: boolean, ms: number): Promise<boolean> {
  return (await pollUntil(() => serverLinked(op, name), v => v === want, ms)) !== null;
}

/** The longest PING round trip `c` sees, PING after PING, until `stop()`. */
async function worstPing(c: Client, stop: () => boolean): Promise<number> {
  let worst = 0;
  let n = 0;
  while (!stop()) {
    const token = `cu${Date.now()}x${n++}`;
    const t0 = Date.now();
    c.send(`PING :${token}`);
    try {
      await c.waitForLine(new RegExp(`PONG .*${token}`), 20000);
    } catch { /* counted as 20 s below */ }
    worst = Math.max(worst, Date.now() - t0);
    await sleep(250);
  }
  return worst;
}

/** Whether a map holds exactly the expected keys with their values. */
function holds(m: Map<string, string> | null, want: string[], absent: string[] = []): boolean {
  if (!m) return false;
  return want.every(k => m.get(k) === valueOf(k)) && absent.every(k => !m.has(k));
}

/** acrossLeafSplit with the split held by a local JUPE of the leaf while
 * `work` runs (the leaf autoconnects every 30 s); the jupe is lifted before
 * acrossLeafSplit's CONNECT.  `atConnect` is called just before it. */
async function heldSplit(hubOper: Client, work: () => Promise<void>, atConnect?: () => void): Promise<void> {
  await acrossLeafSplit(hubOper, async () => {
    hubOper.send(`JUPE +${LEAF_NAME} 900 :metadata catch-up test (held split)`);
    try {
      await work();
    } finally {
      hubOper.send(`JUPE -${LEAF_NAME} 1 :held split over`);
      await sleep(500);
      atConnect?.();
    }
  });
}

/** Byte order of two keys as the store walks them (ASCII keys here). */
const keyBefore = (a: string, b: string): boolean => Buffer.compare(Buffer.from(a), Buffer.from(b)) < 0;

describe('metadata catch-up across a split, at size (B6)', () => {
  let available = false;
  let hubOper!: Client;
  let leafOper!: Client;
  let writer!: Client;
  let writerNick = '';
  let observer!: Client;          // unauthenticated, on the leaf
  let hubObserver!: Client;       // unauthenticated, on the hub
  const acct = `cu${uniqueId()}`.slice(0, 15);
  const password = `pw${uniqueId()}x`;
  let registered = false;
  const oldCap: { hub: string; leaf: string; hub2: string } = { hub: '', leaf: '', hub2: '' };
  let hub2Oper: Client | null = null;   // oper on server 3, only when it is up and linked
  const extra: Client[] = [];
  let hub2Held: string | null = null;   // server 3's name while its split may be held

  beforeAll(async () => {
    available = await isSecondaryServerAvailable();
    if (!available) return;
    hubOper = await operOn(PRIMARY_SERVER);
    leafOper = await operOn(SECONDARY_SERVER);
    oldCap.hub = await operFeature(hubOper, null, 'METADATA_MAX_KEYS');
    oldCap.leaf = await operFeature(leafOper, null, 'METADATA_MAX_KEYS');
    expect(await operFeature(hubOper, `SET METADATA_MAX_KEYS ${CAP}`, 'METADATA_MAX_KEYS')).toBe(String(CAP));
    expect(await operFeature(leafOper, `SET METADATA_MAX_KEYS ${CAP}`, 'METADATA_MAX_KEYS')).toBe(String(CAP));
    // Server 3, when it is up and linked: its receive ceiling is 4 x its cap,
    // and the account holds about 295 keys by the last case.
    try {
      const o3 = await operOn(SERVERS.hub2);
      if (await serverLinked(hubOper, SERVERS.hub2.name ?? 'hub2.fractalrealities.net')) {
        hub2Oper = o3;
        oldCap.hub2 = await operFeature(o3, null, 'METADATA_MAX_KEYS');
        expect(await operFeature(o3, `SET METADATA_MAX_KEYS ${CAP}`, 'METADATA_MAX_KEYS')).toBe(String(CAP));
      } else {
        try { o3.send('QUIT'); o3.close(); } catch { /* gone */ }
      }
    } catch (e) {
      if ((e as Error).name === 'AssertionError') throw e;
      /* server 3 not reachable: nothing to raise */
    }

    writer = await createClientOnServer(PRIMARY_SERVER);
    await writer.capLs();
    await writer.capReq(['draft/account-registration', 'batch', 'draft/metadata-2']);
    writer.send(`REGISTER ${acct} * ${password}`);
    await writer.waitForParsedLine(m => m.command === 'REGISTER' && m.params[0] === 'SUCCESS', 20000);
    registered = true;
    writer.capEnd();
    writerNick = uniqueNick('cuw');
    writer.register(writerNick);
    await writer.waitForNumeric('001', 15000);
    await bouncerDisableHold(writer);
    await sleep(300);

    observer = await mdClient(SECONDARY_SERVER, 'cuo');
    hubObserver = await mdClient(PRIMARY_SERVER, 'cuh');
  }, 90000);

  afterAll(async () => {
    if (!available) return;
    for (const c of [writer, observer, hubObserver, ...extra]) {
      try { c?.send('QUIT'); } catch { /* gone */ }
      try { c?.close(); } catch { /* gone */ }
    }
    // The link: no jupe left, the leaf linked.
    try {
      hubOper.send(`JUPE -${LEAF_NAME} 1 :held split over`);
      await sleep(500);
      if (!(await leafLinked(hubOper))) {
        hubOper.send(`CONNECT ${LEAF_NAME}`);
        const back = await pollUntil(() => leafLinked(hubOper), v => v, 60000);
        console.log(`[catchup] afterAll: leaf relinked: ${back !== null}`);
      }
      console.log(`[catchup] afterAll: leaf linked = ${await leafLinked(hubOper)}`);
      // Server 3, if its case stopped before the link came back.
      if (hub2Held) {
        hubOper.send(`JUPE -${hub2Held} 1 :held split over`);
        await sleep(500);
        if (!(await serverLinked(hubOper, hub2Held))) hubOper.send(`CONNECT ${hub2Held}`);
        console.log(`[catchup] afterAll: server 3 relinked: ${await linkedWithin(hubOper, hub2Held, true, 60000)}`);
      }
    } catch (e) {
      console.warn(`[catchup] afterAll: link check failed: ${(e as Error).message}`);
    }
    // The cap, back to its value on both, confirmed.
    try {
      const hub = await operFeature(hubOper, 'RESET METADATA_MAX_KEYS', 'METADATA_MAX_KEYS');
      const leaf = await operFeature(leafOper, 'RESET METADATA_MAX_KEYS', 'METADATA_MAX_KEYS');
      const hub2 = hub2Oper ? await operFeature(hub2Oper, 'RESET METADATA_MAX_KEYS', 'METADATA_MAX_KEYS') : null;
      console.log(`[catchup] afterAll: METADATA_MAX_KEYS hub ${hub} (was ${oldCap.hub}), leaf ${leaf} (was ${oldCap.leaf}), server 3 ${hub2} (was ${hub2Oper ? oldCap.hub2 : 'not raised'})`);
      expect(hub).toBe(oldCap.hub);
      expect(leaf).toBe(oldCap.leaf);
      if (hub2Oper) expect(hub2).toBe(oldCap.hub2);
    } finally {
      for (const c of [hubOper, leafOper, hub2Oper]) {
        if (!c) continue;
        try { c.send('QUIT'); } catch { /* gone */ }
        try { c.close(); } catch { /* gone */ }
      }
      if (registered) await kcDeleteUser(await getKeycloakAdminToken(), acct);
    }
  }, 120000);

  it('written during a split: the leaf lists all 300 after the relink', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    const since = new Date(Date.now() - 1000).toISOString();
    let connectAt = 0;
    let seenAt: number | null = null;
    let worst = 0;
    let watching: Promise<void> | null = null;
    const pinger = await mdClient(SECONDARY_SERVER, 'cup');
    extra.push(pinger);

    let writeMs = 0;
    await heldSplit(hubOper, async () => {
      const t0 = Date.now();
      for (const k of KEYS) expect(await setKeyPaced(writer, k, valueOf(k)), k).toMatch(/ 761 /);
      writeMs = Date.now() - t0;
      // Still split: nothing of it has reached the leaf.
      expect(await leafLinked(hubOper), 'still split after the writes').toBe(false);
    }, () => {
      connectAt = Date.now();
      let done = false;
      const ping = worstPing(pinger, () => done).then(w => { worst = w; });
      watching = pollUntil(() => listKeys(observer, writerNick), m => holds(m, KEYS), 90000)
        .then(at => { seenAt = at; done = true; return ping; });
    });
    await watching;

    console.log(`[catchup] 300 keys written on the hub in ${(writeMs / 1000).toFixed(1)} s`);
    console.log(`[catchup] written during a split: the leaf's observer saw all ${N} keys ${seenAt === null ? 'NEVER' : ((seenAt - connectAt) / 1000).toFixed(1) + ' s'} after CONNECT; the leaf's longest PING round trip meanwhile ${worst} ms`);
    // What brought them: the leaf's sweep of the hub (its pages and rows).
    console.log(`[catchup] written during a split: leaf sweep: ${await waitSweepLine('nefarious2', HUB_NAME, since, 30000)}`);
    console.log(`[catchup] written during a split: hub sweep: ${await waitSweepLine('nefarious', LEAF_NAME, since, 30000)}`);
    expect(seenAt, 'the leaf shows the hub user\'s 300 keys').not.toBeNull();

    // A device of the account on the leaf lists all 300.
    const device = await saslDevice(SECONDARY_SERVER, acct, password);
    extra.push(device);
    const listed = await pollUntil(() => listKeys(device, '*'), m => holds(m, KEYS), 30000);
    console.log(`[catchup] the leaf's device listed all ${N} keys ${listed === null ? 'NEVER' : ((listed - connectAt) / 1000).toFixed(1) + ' s'} after CONNECT`);
    expect(listed, 'a device on the leaf lists all 300').not.toBeNull();
    device.send('QUIT');
    await sleep(1500);
  }, 600000);

  it('deleted during a split: absent on the leaf after the relink', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    const kept = KEYS.filter(k => !DELETED.includes(k));
    const since = new Date(Date.now() - 1000).toISOString();
    // Precondition: the leaf has all 300 (the case above).
    expect(holds(await listKeys(observer, writerNick), KEYS)).toBe(true);

    let connectAt = 0;
    await heldSplit(hubOper, async () => {
      for (const k of DELETED) await setKeyPaced(writer, k, null);
      for (const k of DELETED) expect(await getKey(hubObserver, writerNick, k), k).toBe(NOT_SET);
    }, () => { connectAt = Date.now(); });

    const at = await pollUntil(() => listKeys(observer, writerNick), m => holds(m, kept, DELETED), 30000);
    console.log(`[catchup] deleted during a split: the leaf's observer saw the 5 deletes ${at === null ? 'NEVER' : ((at - connectAt) / 1000).toFixed(1) + ' s'} after CONNECT`);
    console.log(`[catchup] deleted during a split: leaf sweep: ${await waitSweepLine('nefarious2', HUB_NAME, since, 30000)}`);
    expect(at, 'the 5 keys deleted on the hub are gone on the leaf').not.toBeNull();

    const device = await saslDevice(SECONDARY_SERVER, acct, password);
    extra.push(device);
    expect(await pollUntil(() => listKeys(device, '*'), m => holds(m, kept, DELETED), 30000),
      'a device on the leaf lists the 295 and not the 5').not.toBeNull();
    device.send('QUIT');
    await sleep(1500);
  }, 300000);

  it('in step relink: the hub\'s sweep of the leaf sends no page', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    const kept = KEYS.filter(k => !DELETED.includes(k));
    let since = '';
    let connectAt = 0;
    let seenAt: number | null = null;
    let watching: Promise<void> | null = null;
    await acrossLeafSplit(hubOper, async () => {
      since = new Date(Date.now() - 1000).toISOString();
      connectAt = Date.now();
      watching = pollUntil(() => listKeys(observer, writerNick), m => holds(m, kept, DELETED), 90000)
        .then(at => { seenAt = at; });
    });
    await watching;
    console.log(`[catchup] in step relink: the leaf's observer saw all ${kept.length} keys ${seenAt === null ? 'NEVER' : ((seenAt - connectAt) / 1000).toFixed(1) + ' s'} after CONNECT`);

    const hub = await waitSweepLine('nefarious', LEAF_NAME, since, 60000);
    console.log(`[catchup] in step relink: hub sweep: ${hub}`);
    console.log(`[catchup] in step relink: leaf sweep: ${await waitSweepLine('nefarious2', HUB_NAME, since, 10000)}`);
    expect(hub, 'the hub logged its sweep of the leaf').not.toBeNull();
    expect(hub).toMatch(new RegExp(`metadata sync with ${reEscape(LEAF_NAME)}: \\d+ accounts in \\d+ requests, 0 pages`));
  }, 300000);

  it('a server that holds nothing: the pages hold all 300 keys, in key order, none twice', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    const fake = await linkFakeServer({ flags: 'v' });
    try {
      const from = fake.mark();
      const rows = await pullAccountRows(fake, acct);
      const more = fake.lines.slice(from).filter(l => new RegExp(` MD \\+ \\d+ ${reEscape(acct)} `, 'i').test(l));
      const keys = rows.map(l => l.split(' MD =')[1].split(' ')[2]);
      const flags = rows.map(l => l.split(' MD =')[1].split(' ')[3]);
      console.log(`[catchup] holds nothing: ${rows.length} rows in ${more.length + 1} pages`);

      expect(flags.every(f => f === '*' || f === 'P' || f === 'D'), 'whole rows, no pieces').toBe(true);
      for (let i = 1; i < keys.length; i++)
        expect(keyBefore(keys[i - 1], keys[i]), `${keys[i - 1]} before ${keys[i]}`).toBe(true);
      expect(keys.filter(k => k.startsWith('cu/k'))).toEqual(KEYS);
      for (const k of DELETED) expect(storedRow(rows, acct, k)?.value, k).toBeNull();
      for (const k of KEYS.filter(x => !DELETED.includes(x)))
        expect(storedRow(rows, acct, k)?.value, k).toBe(valueOf(k));
      expect(more.length, 'more than one page').toBeGreaterThanOrEqual(2);
    } finally {
      await fake.squit();
    }
  }, 120000);

  it('a stale server does not undo a delete (the fake plays a third server that missed it)', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    // The key on the hub and the leaf.
    expect(await setKeyPaced(writer, STALE_KEY, 'old-v')).toMatch(/ 761 /);
    expect(await pollUntil(() => getKey(observer, writerNick, STALE_KEY), v => v === 'old-v', 15000),
      'the leaf has the key').not.toBeNull();
    // Its row as stored before the delete: what a server that misses the delete keeps.
    let pre: { stamp: string; value: string | null } | null = null;
    {
      const f = await linkFakeServer({ flags: 'v' });
      try {
        pre = storedRow(await pullAccountRows(f, acct), acct, STALE_KEY);
      } finally {
        await f.squit();
      }
    }
    expect(pre?.value).toBe('old-v');
    const oldStamp = pre!.stamp;

    let fake: FakeServer | null = null;
    let answerRows: string[] = [];
    let answerRow: { stamp: string; value: string | null } | null = null;
    try {
      await heldSplit(hubOper, async () => {
        await setKeyPaced(writer, STALE_KEY, null);
        expect(await getKey(hubObserver, writerNick, STALE_KEY), 'deleted on the hub').toBe(NOT_SET);

        fake = await linkFakeServer({ flags: 'v' });
        // The stale live row, then the ask with its fingerprint.
        fake.send(`${fake.numeric} MD =${acct} ${oldStamp} ${STALE_KEY} * :old-v`);
        await fake.roundTrip();
        const fp = mdFingerprint([{ key: STALE_KEY, stamp: oldStamp, vis: '*', value: 'old-v' }]);
        let seq = 700000 + Math.floor(Math.random() * 100000);
        let target = `${acct}=${fp}`;
        for (let page = 0; page < 16; page++, seq++) {
          const from = fake.mark();
          fake.send(`${fake.numeric} MD ? ${seq} R ${target}`);
          await fake.waitFor(l => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), 20000, from);
          const lines = fake.lines.slice(from);
          answerRows.push(...lines.filter(l => new RegExp(` MD =${reEscape(acct)} `, 'i').test(l)));
          const m = lines.map(l => l.match(new RegExp(` MD \\+ ${seq} ${reEscape(acct)} (\\S+)`, 'i'))).find(x => x);
          if (!m) break;
          target = `${acct}=+${m[1]}`;
        }
        answerRow = storedRow(answerRows, acct, STALE_KEY);
        // Still absent on the hub, to its own client and to another.
        expect(await getKey(writer, '*', STALE_KEY), 'absent for the account').toBe(NOT_SET);
        expect(await getKey(hubObserver, writerNick, STALE_KEY), 'absent for another client').toBe(NOT_SET);
        await fake.squit();
      });
    } finally {
      await (fake as FakeServer | null)?.squit();
    }
    console.log(`[catchup] stale server: the hub answered ${answerRows.length} rows; ${STALE_KEY} -> ${JSON.stringify(answerRow)} (stale stamp ${oldStamp})`);
    expect(answerRow, 'the hub answered with a row for the key').not.toBeNull();
    expect(answerRow!.value, 'a deletion marker').toBeNull();
    expect(answerRow!.stamp).not.toBe(oldStamp);

    // After the relink the leaf has it absent too.
    expect(await pollUntil(() => getKey(observer, writerNick, STALE_KEY), v => v === NOT_SET, 30000),
      'absent on the leaf after the relink').not.toBeNull();
    await sleep(3000);
    expect(await getKey(observer, writerNick, STALE_KEY), 'still absent on the leaf').toBe(NOT_SET);
    expect(await getKey(hubObserver, writerNick, STALE_KEY), 'still absent on the hub').toBe(NOT_SET);
  }, 300000);

  it('a server that never saw a key keeps it deleted, after the relink and against a stale live row', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    const key = `cu/new${uniqueId().slice(0, 6)}`;
    const got: { live: { stamp: string; value: string | null } | null; since: string } = { live: null, since: '' };

    // Split: the key is set and deleted on the hub, the leaf never holds it.
    await heldSplit(hubOper, async () => {
      expect(await setKeyPaced(writer, key, 'never-v')).toMatch(/ 761 /);
      const f = await linkFakeServer({ flags: 'v' });
      try {
        got.live = storedRow(await pullAccountRows(f, acct), acct, key);
      } finally {
        await f.squit();
      }
      await setKeyPaced(writer, key, null);
      expect(await getKey(hubObserver, writerNick, key), 'deleted on the hub').toBe(NOT_SET);
    }, () => { got.since = new Date(Date.now() - 1000).toISOString(); });
    expect(got.live?.value, 'the live row as the hub stored it before the delete').toBe('never-v');
    const liveStamp = got.live!.stamp;

    // The leaf's sweep of the hub took rows, the deletion marker among them.
    const sweep = await waitSweepLine('nefarious2', HUB_NAME, got.since, 30000);
    console.log(`[catchup] never saw the key: leaf sweep: ${sweep}`);
    expect(sweep, 'the leaf logged its sweep of the hub').not.toBeNull();
    const rows = Number(sweep!.match(/, (\d+) rows\)/)?.[1] ?? NaN);
    expect(rows, 'the leaf took at least one row from the hub').toBeGreaterThanOrEqual(1);
    const marker = dockerLogsSince('nefarious2', got.since)
      .match(new RegExp(`MD =${reEscape(acct)} (\\d+)\\.\\S+ ${reEscape(key)} D(\\s|$)`, 'i'));
    console.log(`[catchup] never saw the key: marker on the leaf: ${marker ? marker[0] : 'NONE'} (live stamp ${liveStamp})`);
    expect(marker, 'the leaf received the deletion marker').not.toBeNull();
    expect(Number(marker![1]), 'the marker is newer than the live row').toBeGreaterThanOrEqual(Number(liveStamp.split('.')[0]));
    expect(marker![0], 'the marker is not the live row').not.toContain(` ${liveStamp} `);
    expect(await getKey(observer, writerNick, key), 'not set on the leaf').toBe(NOT_SET);

    // The old live row, from a fake server linked to the hub.
    const since2 = new Date(Date.now() - 1000).toISOString();
    const fake = await linkFakeServer({ flags: 'v' });
    try {
      fake.send(`${fake.numeric} MD =${acct} ${liveStamp} ${key} * :never-v`);
      await fake.roundTrip();
      await sleep(3000);
      expect(await getKey(hubObserver, writerNick, key), 'still not set on the hub').toBe(NOT_SET);
      expect(await getKey(observer, writerNick, key), 'still not set on the leaf').toBe(NOT_SET);
    } finally {
      await fake.squit();
    }
    const relayed = new RegExp(`MD =${reEscape(acct)} ${reEscape(liveStamp)} ${reEscape(key)} `, 'i')
      .test(dockerLogsSince('nefarious2', since2));
    expect(relayed, 'the hub did not pass the stale row to the leaf').toBe(false);
  }, 300000);

  it('three servers: a key deleted while server 3 was split stays deleted on all three', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    // The multi profile (nefarious3 = hub2, linked to the hub) must be up.
    let third: Client | null = null;
    try {
      third = await mdClient(SERVERS.hub2, 'cu3');
    } catch { /* not there */ }
    const hub2Name = SERVERS.hub2.name ?? 'hub2.fractalrealities.net';
    const linked = third ? await serverLinked(hubOper, hub2Name) : false;
    if (!third || !linked) {
      console.log(`[catchup] three servers: SKIPPED -- ${!third ? `server 3 (${hub2Name}, port ${SERVERS.hub2.port}) is not reachable` : `server 3 is not linked to the hub`}; the multi profile is not up`);
      try { third?.send('QUIT'); third?.close(); } catch { /* gone */ }
      ctx.skip();
      return;
    }
    extra.push(third);
    // Server 3 must hold the raised cap, or its ceiling (4 x 20) refuses the key.
    expect(hub2Oper, 'an oper on server 3').not.toBeNull();
    expect(await operFeature(hub2Oper!, null, 'METADATA_MAX_KEYS'), 'server 3 has the raised key cap').toBe(String(CAP));
    const key = 'cu/three';
    expect(await setKeyPaced(writer, key, 'three-v')).toMatch(/ 761 /);
    expect(await pollUntil(() => getKey(third!, writerNick, key), v => v === 'three-v', 15000)).not.toBeNull();

    // The split, proven by LINKS and held as heldSplit holds the leaf's: a
    // local JUPE of server 3 on the hub while the delete is made, so an
    // autoconnect cannot heal it first.  Lifted before the CONNECT.
    hub2Held = hub2Name;
    hubOper.send(`SQUIT ${hub2Name} :metadata catch-up test`);
    try {
      expect(await linkedWithin(hubOper, hub2Name, false, 20000), 'server 3 split away').toBe(true);
      hubOper.send(`JUPE +${hub2Name} 900 :metadata catch-up test (held split)`);
      await sleep(3000); // server 3's dead-link detection lags the hub's SQUIT
      await setKeyPaced(writer, key, null);
      expect(await getKey(hubObserver, writerNick, key), 'deleted on the hub').toBe(NOT_SET);
      expect(await serverLinked(hubOper, hub2Name), 'still split after the delete').toBe(false);
    } finally {
      hubOper.send(`JUPE -${hub2Name} 1 :held split over`);
      await sleep(500);
      hubOper.send(`CONNECT ${hub2Name}`);
    }
    expect(await linkedWithin(hubOper, hub2Name, true, 60000), 'server 3 came back').toBe(true);
    hub2Held = null;
    expect(await pollUntil(() => getKey(third!, writerNick, key), v => v === NOT_SET, 30000),
      'absent on server 3 after the relink').not.toBeNull();
    await sleep(3000);
    for (const [name, c] of [['server 1', hubObserver], ['server 2', observer], ['server 3', third]] as const)
      expect(await getKey(c, writerNick, key), name).toBe(NOT_SET);
  }, 180000);
});
