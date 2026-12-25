/**
 * An account-metadata delete made while servers are split away reaches them at
 * relink, on three fork servers (legacy-sunset Phase 0, Task 4).
 *
 * Bed tree: hub1 (nefarious, 6667) -- hub2 (nefarious3, 6669) -- leaf2
 * (nefarious4, 6670).  The pool account U is logged in on hub1; the key is
 * `bed-del3`.  Each case sets it, waits for the watchers (an unauthenticated
 * client on each of hub2 and leaf2, reading U's hub1 client by nick) to see
 * the value, splits, deletes on hub1, waits for the relink in hub1's LINKS and
 * expects "key not set" (766) on hub2 and leaf2.
 *
 *  - leaf2 split: `SQUIT leaf2` from hub1; hub2 stays linked and gets the
 *    delete live, leaf2 gets it at relink;
 *  - hub2 and leaf2 split: `SQUIT hub2` from hub1 (leaf2 stays on hub2's side
 *    and drops off hub1's view with it); both get it at relink.
 *
 * Every server's uplink Connect autoconnects (30 s), so a split is healed by
 * the server itself; the delete is made within seconds of the SQUIT and the
 * test asserts the server is still absent from LINKS after it.  afterAll
 * relinks anything still split (oper CONNECT on the parent).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient, createClientOnServer, PRIMARY_SERVER, uniqueNick, IRC_OPER,
  getTestAccount, releaseTestAccount, type ServerConfig,
} from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { SERVERS, SERVER_NAMES, TOPOLOGY } from '../helpers/multiserver.js';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const KEY = 'bed-del3';
const KEEP = 'bed-keep3';          // control key: set before the split, never deleted
const KEEP_VALUE = 'keep-v3';
const SERVER_LINK_PORT = 4497;      // every bed server's server-link listener
const HUB2 = SERVER_NAMES.hub2;
const LEAF2 = SERVER_NAMES.leaf2;
const NOT_SET: unique symbol = Symbol('766 key not set');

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
  const c = await mdClient(server, 'd3op');
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 15000);
  return c;
}

/** One SET (a value) or delete (none); a RATE_LIMITED FAIL is pacing, retried. */
async function setKey(c: Client, value: string | null, key = KEY): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    c.send(value === null ? `METADATA * SET ${key}` : `METADATA * SET ${key} :${value}`);
    const r = await c.waitForParsedLine(
      m => (m.command === 'FAIL' && m.params[0] === 'METADATA') ||
           ((m.command === '761' || m.command === '766') && m.params[2]?.toLowerCase() === key),
      10000);
    if (r.command === 'FAIL') {
      if (r.raw.includes('RATE_LIMITED')) { await sleep(1100); continue; }
      throw new Error(`SET ${key} refused: ${r.raw}`);
    }
    return;
  }
  throw new Error(`SET ${key}: still RATE_LIMITED`);
}

/** `METADATA <target> GET bed-del3`: the value, or NOT_SET; any other FAIL throws. */
async function getKey(c: Client, target: string, key = KEY): Promise<string | typeof NOT_SET> {
  for (let attempt = 0; attempt < 8; attempt++) {
    c.clearRawBuffer();
    c.send(`METADATA ${target} GET ${key}`);
    const m = await c.waitForParsedLine(
      x => (x.command === 'FAIL' && x.params[0] === 'METADATA') ||
           ((x.command === '761' || x.command === '766') && x.params[2]?.toLowerCase() === key),
      5000);
    if (m.command === '761') return m.trailing ?? '';
    if (m.command === '766') return NOT_SET;
    if (m.raw.includes('RATE_LIMITED')) { await sleep(1100); continue; }
    throw new Error(`GET ${target} ${key} refused: ${m.raw}`);
  }
  throw new Error(`GET ${target} ${key}: still RATE_LIMITED`);
}

/** Poll `fn` every 500 ms until `ok` or `ms` passes; a rejection is "not yet". */
async function pollUntil<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      if (ok(await fn())) return true;
      lastError = null;
    } catch (e) {
      lastError = (e as Error).message;
    }
    await sleep(500);
  }
  if (lastError) console.log(`[del3] poll gave up after ${ms} ms; last attempt failed: ${lastError}`);
  return false;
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

/** The oper CONNECT that relinks `name`, issued through its parent in TOPOLOGY. */
function connectVia(op: Client, name: string): void {
  const key = Object.keys(SERVER_NAMES).find(k => SERVER_NAMES[k] === name)!;
  const parent = TOPOLOGY[key].uplink;
  if (!parent || parent === 'hub1') op.send(`CONNECT ${name}`);
  else op.send(`CONNECT ${name} ${SERVER_LINK_PORT} ${SERVER_NAMES[parent]}`);
}

const linkedWithin = (op: Client, name: string, want: boolean, ms: number): Promise<boolean> =>
  pollUntil(() => serverLinked(op, name), v => v === want, ms);

describe('metadata delete across a split, on three servers', () => {
  let available = false;
  let hubOper!: Client;
  let device!: Client;           // U, logged in on hub1
  let deviceNick = '';
  let watchHub2!: Client;        // unauthenticated, on hub2
  let watchLeaf2!: Client;       // unauthenticated, on leaf2
  let acct: { account: string; password: string; fromPool: boolean } | null = null;

  beforeAll(async () => {
    // The multi profile (hub2, leaf2) must be up and linked to hub1.
    try {
      hubOper = await operOn(SERVERS.hub1);
      available = (await serverLinked(hubOper, HUB2)) && (await serverLinked(hubOper, LEAF2));
    } catch { available = false; }
    if (!available) {
      console.log('[del3] SKIPPED -- hub2 and leaf2 are not both linked to hub1; the multi profile is not up');
      return;
    }
    acct = await getTestAccount();
    device = await createClientOnServer(SERVERS.hub1);
    await device.capLs();
    await device.capReq(['sasl', 'batch', 'draft/metadata-2']);
    const r = await authenticateSaslPlain(device, acct.account, acct.password);
    if (!r.success) throw new Error(`SASL failed for ${acct.account}: ${r.error}`);
    device.capEnd();
    deviceNick = uniqueNick('d3u');
    device.register(deviceNick);
    await device.waitForNumeric('001', 15000);
    await bouncerDisableHold(device);
    await sleep(300);
    watchHub2 = await mdClient(SERVERS.hub2, 'd3h');
    watchLeaf2 = await mdClient(SERVERS.leaf2, 'd3l');
  }, 90000);

  afterAll(async () => {
    if (!available) { try { hubOper?.close(); } catch { /* gone */ } return; }
    try { await setKey(device, null); await setKey(device, null, KEEP); } catch { /* best effort */ }
    for (const c of [device, watchHub2, watchLeaf2]) {
      try { c?.send('QUIT'); } catch { /* gone */ }
      try { c?.close(); } catch { /* gone */ }
    }
    if (acct?.fromPool) releaseTestAccount(acct.account);
    // Relink anything still split: the parent CONNECTs it.
    try {
      if (!(await serverLinked(hubOper, HUB2))) {
        connectVia(hubOper, HUB2);
        console.log(`[del3] afterAll: hub2 relinked: ${await linkedWithin(hubOper, HUB2, true, 60000)}`);
      }
      if (!(await serverLinked(hubOper, LEAF2))) {
        connectVia(hubOper, LEAF2);
        console.log(`[del3] afterAll: leaf2 relinked: ${await linkedWithin(hubOper, LEAF2, true, 60000)}`);
      }
    } catch (e) {
      console.warn(`[del3] afterAll: link check failed: ${(e as Error).message}`);
    } finally {
      try { hubOper.send('QUIT'); hubOper.close(); } catch { /* gone */ }
    }
  }, 180000);

  /** Set the key, wait for both watchers, split with `squit`, delete, relink. */
  async function deleteAcrossSplit(squit: string, splitServers: string[]): Promise<void> {
    await setKey(device, 'before-split');
    await setKey(device, KEEP_VALUE, KEEP);
    for (const [name, w] of [['hub2', watchHub2], ['leaf2', watchLeaf2]] as const)
      expect(await pollUntil(() => getKey(w, deviceNick), v => v === 'before-split', 15000),
        `${name} sees the value before the split`).toBe(true);

    hubOper.send(squit);
    for (const s of splitServers)
      expect(await linkedWithin(hubOper, s, false, 20000), `${s} split away`).toBe(true);
    await setKey(device, null);
    expect(await getKey(device, '*'), 'deleted on hub1').toBe(NOT_SET);
    for (const s of splitServers)
      expect(await serverLinked(hubOper, s), `${s} still split after the delete`).toBe(false);

    // The relink: autoconnect (30 s), or an oper CONNECT on the parent as recovery.
    for (const s of splitServers) {
      if (await linkedWithin(hubOper, s, true, 90000)) continue;
      connectVia(hubOper, s);
      expect(await linkedWithin(hubOper, s, true, 60000), `${s} came back`).toBe(true);
    }
    for (const [name, w] of [['hub2', watchHub2], ['leaf2', watchLeaf2]] as const)
      expect(await pollUntil(async () => [await getKey(w, deviceNick), await getKey(w, deviceNick, KEEP)],
        v => v[0] === NOT_SET && v[1] === KEEP_VALUE, 30000),
        `${name} after the relink: ${KEY} not set and ${KEEP} still ${KEEP_VALUE}`).toBe(true);
    await sleep(3000);
    for (const [name, w] of [['hub2', watchHub2], ['leaf2', watchLeaf2]] as const) {
      expect(await getKey(w, deviceNick), `${name} still not set`).toBe(NOT_SET);
      expect(await getKey(w, deviceNick, KEEP), `${name} still holds the control key`).toBe(KEEP_VALUE);
    }
  }

  it('a delete made while leaf2 is split reaches leaf2 at relink', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    await deleteAcrossSplit(`SQUIT ${LEAF2} :phase0`, [LEAF2]);
  }, 300000);

  it('a delete made while hub2 and leaf2 are split reaches both', async (ctx) => {
    if (!available) { ctx.skip(); return; }
    await deleteAcrossSplit(`SQUIT ${HUB2} :phase0`, [HUB2, LEAF2]);
  }, 300000);
});
