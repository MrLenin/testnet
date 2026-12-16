import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import tls from 'node:tls';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  authenticateSaslPlain,
  LEAF_NAME,
  HUB_NAME,
  SLOT,
  SLOT_NAME,
  ircOper,
  restoreLinks,
  whoisServer,
  closedOrKilled,
  disconnectAbruptly,
  linkPresent,
  waitLink,
  setP10MessageTags,
  restoreP10MessageTags,
  SECONDARY_SERVER,
  parsedServerLines,
  recountDrift,
  NO_DRIFT,
  type CheckBouncerState,
} from '../helpers/index.js';
import {
  createLeafOperClient,
  leafAddress,
  postWebhook,
  accountDisabledEvent,
} from '../helpers/webhook-post';
import { IRC_OPER } from '../helpers/x3-client';
import { bedWhole } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;

/**
 * A member's end of a session is carried to the server that holds it.
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A user's session has its primary
 * P on the hub (the hub holds the session), a device C on the hub and a
 * device A on the leaf, both aliases of P.
 *
 * Only the holder ends a session. A member's end issued on another server
 * -- BOUNCER DISCONNECT, MODE -b, PERSISTENCE SET OFF / DETACH (and BOUNCER
 * SET HOLD off, in bouncer-remote-member-end) -- goes to the holder, which
 * ends it there: every device of the session ends with it (a device has no
 * nick of its own; it cannot carry on outside a session), on the holder's
 * server and on the others (its BS X), and the live primary carries on
 * outside the session. RESET, an oper's ORESET and a ban are the
 * KILL-class ends: every connection of the session goes, the primary too
 * -- and a primary on another server is that server's to exit, so the end
 * goes there first (an exit of a remote client here would split the
 * network). A ban that matches only a device whose primary is on the
 * other server ends the whole session (user, 2026-10-27).
 *
 * A deauth is no member's end (user, 2026-10-27: the post-deauth limbo is
 * accepted): it disconnects nobody live; the devices end when their
 * primary leaves, and meanwhile they do not follow the primary's nick.
 *
 * Every case asserts BOUNCER STATUS's counter recount on both servers (no
 * drift). The bed's multi profile also links hub2 (an older third fork
 * server) to the hub; the prod graph has two fork servers, so hub2's
 * container is stopped while this file runs (started again at the end).
 */

const HUB2_NAME = 'hub2.fractalrealities.net';
const HUB2_CONTAINER = 'nefarious3';
const LEAF_CONTAINER = 'nefarious2';
const HUB_CONTAINER = 'nefarious';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NETEM = path.resolve(HERE, '../../../scripts/netem-link.sh');

/** Where the case's Kill block goes: an include every fork server's
 * ircd.conf reads (empty on the bed; gitsync is off).  It sits on a volume
 * the hub shares, so the block is not leaf-local by itself: only the leaf
 * is REHASHed, and the case asserts that the hub ended the session because
 * the leaf asked it to (its BS E), not by a K-line of its own. */
const LEAF_KILL_INCLUDE = '/home/nefarious/ircd/gitsync/gitsync.conf';

/** Clear every delay on both fork servers (never leave one behind). */
function netemOff(): void {
  for (const c of [LEAF_CONTAINER, HUB_CONTAINER]) {
    try { execFileSync(NETEM, ['off', c], { encoding: 'utf8' }); } catch { /* best effort */ }
  }
}

/** Unpause the leaf if a run left it paused. */
function leafUnpaused(): void {
  try {
    const paused = execFileSync('docker', ['inspect', '-f', '{{.State.Paused}}', LEAF_CONTAINER],
      { encoding: 'utf8' }).trim();
    if (paused === 'true') execFileSync('docker', ['unpause', LEAF_CONTAINER], { encoding: 'utf8' });
  } catch { /* best effort */ }
}

/** Write `text` into the leaf's Kill include ('' empties it). */
function leafKillInclude(text: string): void {
  execFileSync('docker', ['exec', LEAF_CONTAINER, 'sh', '-c', `printf '%s' "$1" > ${LEAF_KILL_INCLUDE}`, 'sh', text],
    { encoding: 'utf8' });
}

/** runCheck() on a clean wait buffer; null when the nick is not there. */
async function tryCheck(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** Whether `c` answers a PING within 8 s. */
async function answers(c: RawSocketClient, token: string): Promise<boolean> {
  c.send(`PING :${token}`);
  try {
    await c.waitForParsedLine(
      m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === token, 8000);
    return true;
  } catch {
    return false;
  }
}

/** The ERROR line `c` got after line `mark`, waiting up to `ms`; '' when none came. */
async function errorLine(c: RawSocketClient, mark: number, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const e = c.allParsedLines.slice(mark).find(m => m.command === 'ERROR');
    if (e) return e.raw;
    if (Date.now() >= deadline) return '';
    await sleep(200);
  }
}

/** The lines of a server's user log (ircd-user.log) that contain every one of `parts`. */
function userLog(container: string, parts: string[]): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['exec', container, 'cat', '/home/nefarious/ircd/ircd-user.log'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { /* no log */ }
  return out.split('\n').filter(l => parts.every(p => l.includes(p)));
}

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server that name `sessid`. */
async function sessionRows(op: RawSocketClient, sessid: string): Promise<string[]> {
  op.clearRawBuffer();
  const mark = op.allParsedLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  await op.waitForParsedLine(m => m.command === '782', 10_000);
  const rows = op.allParsedLines.slice(mark).filter(m => m.command === '780').map(m => m.raw);
  op.clearRawBuffer();
  return rows.filter(r => r.includes(sessid));
}

/** Send `line` from `c`; the first line `done` accepts (8 s). */
async function reply(c: RawSocketClient, line: string, done: (raw: string) => boolean): Promise<string> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send(line);
  const deadline = Date.now() + 8000;
  for (;;) {
    const m = c.allParsedLines.slice(mark).find(x => done(x.raw));
    if (m) return m.raw;
    if (Date.now() >= deadline) return '';
    await sleep(100);
  }
}

/** A TLS connection to the hub's Bouncer-class port (6697, a class that
 * enforces persistence) that logs in with SASL PLAIN. */
async function tlsSaslClient(account: string, password: string, nick: string): Promise<{
  sock: tls.TLSSocket; send: (l: string) => void; lines: string[];
  waitFor: (re: RegExp, from?: number, ms?: number) => Promise<string>;
}> {
  const lines: string[] = [];
  let buf = '';
  const sock = tls.connect({ host: '127.0.0.1', port: 6697, rejectUnauthorized: false });
  const send = (l: string): void => { sock.write(l + '\r\n'); };
  sock.on('data', d => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (line.startsWith('PING')) { send('PONG' + line.slice(4)); continue; }
      lines.push(line);
    }
  });
  sock.on('error', () => { /* closed under us */ });
  await new Promise<void>((res, rej) => { sock.once('secureConnect', () => res()); sock.once('error', rej); });
  const waitFor = async (re: RegExp, from = 0, ms = 10_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = lines.slice(from).find(l => re.test(l));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; since ${from}: ${JSON.stringify(lines.slice(from))}`);
  };
  send('CAP REQ :sasl');
  send(`NICK ${nick}`);
  send(`USER ${nick} 0 * :w3t12b enforced`);
  await waitFor(/ CAP .* ACK /);
  send('AUTHENTICATE PLAIN');
  await waitFor(/^AUTHENTICATE/);
  send('AUTHENTICATE ' + Buffer.from(`${account}\0${account}\0${password}`).toString('base64'));
  await waitFor(/ 903 /);
  send('CAP END');
  await waitFor(/ 001 /, 0, 15_000);
  await sleep(1000);
  return { sock, send, lines, waitFor };
}

/** A SASL client of `account` registered with realname `gecos` (createSaslBouncerClient's steps). */
async function saslWithRealname(account: string, password: string, nick: string, gecos: string,
  host = PRIMARY_SERVER.host, port = PRIMARY_SERVER.port): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  await c.capReq(['sasl', 'away-notify']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) {
    c.close();
    throw new Error(`SASL auth failed for ${account}: ${r.error}`);
  }
  c.capEnd();
  c.register(nick, 'w3t12b', gecos);
  await c.waitForNumeric('001');
  await sleep(300);
  return c;
}

describe("bouncer: a member's end of a session is carried to the server that holds it", () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  const tlsSocks: tls.TLSSocket[] = [];
  let hub2Stopped = false;
  /** The hub's S2S tags were turned off (no flag H): restore and relink. */
  let hubTagsOff = false;
  let leafKill = false;

  beforeAll(() => {
    // A run that died mid-case may have left the leaf paused, a delay on a
    // link, or a Kill block in the leaf's include.
    leafUnpaused();
    netemOff();
    try { leafKillInclude(''); } catch { /* best effort */ }
    try {
      const running = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', HUB2_CONTAINER],
        { encoding: 'utf8' }).trim();
      if (running === 'true') {
        execFileSync('docker', ['stop', HUB2_CONTAINER], { encoding: 'utf8' });
        hub2Stopped = true;
      }
    } catch (err) {
      console.warn(`could not stop hub2 (${HUB2_CONTAINER}): ${(err as Error).message}`);
    }
  }, 60_000);

  afterAll(async () => {
    leafUnpaused();
    netemOff();
    // Both fork servers read P10_MESSAGE_TAGS TRUE when the file ends (one
    // that had to be set again is relinked), or the file fails loudly
    // (register row 424).
    let changed: string[] = [];
    let failure: Error | null = null;
    try {
      changed = await restoreP10MessageTags([PRIMARY_SERVER, SECONDARY_SERVER]);
      if (changed.length) await relinkLeaf();
    } catch (err) {
      failure = err as Error;
    }
    if (hub2Stopped) {
      try {
        execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
      } catch (err) {
        console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
      }
      try { await bedWhole(); } catch (err) { failure ??= err as Error; }
    }
    if (failure) throw failure;
    expect(changed, 'P10_MESSAGE_TAGS was TRUE on both fork servers when the file ended').toEqual([]);
  }, 420_000);

  afterEach(async () => {
    leafUnpaused();
    netemOff();
    // Retried until GET reads TRUE; when it cannot, the case fails loudly
    // after the rest of the cleanup, never leaving the hub without flag H
    // for later files (register row 424). The leaf relinks so the link
    // announces H again.
    let tagsFailure: Error | null = null;
    if (hubTagsOff) {
      hubTagsOff = false;
      try {
        await restoreP10MessageTags([PRIMARY_SERVER]);
        await relinkLeaf();
      } catch (err) {
        tagsFailure = err as Error;
      }
    }
    if (leafKill) {
      // Take the Kill block out and have the leaf read its conf again.
      try {
        leafKillInclude('');
        const { host, port } = leafAddress();
        const op = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
        op.send('REHASH');
        await op.waitForLine(/ 382 /, 8000).catch(() => '');
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not clear the leaf's Kill block: ${(err as Error).message}`);
      }
      leafKill = false;
    }
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    for (const t of tlsSocks) {
      try { t.write('QUIT\r\n'); t.end(); } catch { /* gone */ }
    }
    tlsSocks.length = 0;
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('mec') });
          await bouncerDisableHold(r.client);
          const left = (await bouncerInfo(r.client))?.sessionId;
          if (left) {
            r.client.send(`BOUNCER RESET ${left}`);
            await sleep(1000);
          }
          try { r.client.send('QUIT'); } catch { /* reset closed it */ }
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
    if (tagsFailure) throw tagsFailure;
  }, 180_000);

  /** Drop the leaf's link and bring it back, so the hub announces its
   * current flags to it again. */
  async function relinkLeaf(): Promise<void> {
    const op = await ircOper();
    try {
      op.send(`SQUIT ${LEAF_NAME} :w3t12b relink`);
      await waitLink(op, LEAF_NAME, false, 15_000);
    } finally {
      try { op.send('QUIT'); op.close(); } catch { /* gone */ }
    }
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }

  /** Skip unless the hub and the leaf are up; a pool account. */
  async function twoServers(ctx: { skip: () => void }): Promise<{ account: string; password: string }> {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  /** An oper on the hub, one on the leaf and one on the slot; hub2 is not linked. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient; slotOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const { host, port } = leafAddress();
    const leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const slotOp = await ircOper(SLOT.host, SLOT.port);
    clients.push(slotOp);
    return { hubOp, leafOp, slotOp };
  }

  /** Wait until `c`'s session reports `n` live connections (up to ~5 s); the last count. */
  async function liveCount(c: RawSocketClient, n: number): Promise<number> {
    let live = 0;
    for (let i = 0; i < 10 && live !== n; i++) {
      live = (await bouncerInfo(c))?.live ?? 0;
      if (live !== n) await sleep(500);
    }
    return live;
  }

  /** The numeric of `nick`'s alias on `server`, as `op`'s CHECK lists it. */
  async function aliasOn(op: RawSocketClient, nick: string, server: string): Promise<string> {
    const st = await tryCheck(op, nick);
    return st?.aliases.find(al => al.server === server)?.numeric ?? '';
  }

  async function noDrift(hubOp: RawSocketClient, leafOp: RawSocketClient, when: string): Promise<void> {
    expect(await recountDrift(hubOp), `the hub's recount ${when}`).toEqual(NO_DRIFT);
    expect(await recountDrift(leafOp), `the leaf's recount ${when}`).toEqual(NO_DRIFT);
  }

  /**
   * P on the hub (hold on), C on the hub and A on the leaf, both its
   * devices. `gecos` is P's realname (a device takes its primary's).
   */
  async function threeDevices(account: string, password: string, hubOp: RawSocketClient, gecos?: string):
    Promise<{ p: RawSocketClient; c: RawSocketClient; a: RawSocketClient; X: string; sess: string;
      pNum: string; cNum: string; aNum: string }> {
    const { host: leafHost, port: leafPort } = leafAddress();
    const X = uniqueNick('me');
    const p = gecos
      ? await saslWithRealname(account, password, X, gecos)
      : (await createSaslBouncerClient(account, password, { nick: X })).client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    const rc = await createSaslBouncerClient(account, password, { nick: uniqueNick('mc') });
    const c = rc.client;
    bouncers.push(c);
    expect(await liveCount(p, 2), 'C attached on the hub (live=2)').toBe(2);
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('ma') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p, 3), 'A attached on the leaf (live=3)').toBe(3);
    const st = await tryCheck(hubOp, X);
    const pNum = st?.primary?.numeric ?? '';
    expect(pNum, "P's numeric").toMatch(NUMERIC);
    const cNum = st?.aliases.find(al => al.server === HUB_NAME)?.numeric ?? '';
    expect(cNum, "C is the hub session's local alias").toMatch(NUMERIC);
    const aNum = await aliasOn(hubOp, X, LEAF_NAME);
    expect(aNum, "A is the hub session's alias on the leaf").toMatch(NUMERIC);
    await sleep(500);
    return { p, c, a, X, sess, pNum, cNum, aNum };
  }

  /** No record of `sess` on either fork server. */
  async function noRecords(hubOp: RawSocketClient, leafOp: RawSocketClient, sess: string, when: string): Promise<void> {
    expect(await sessionRows(hubOp, sess), `the hub has no record of the session ${when}`).toEqual([]);
    expect(await sessionRows(leafOp, sess), `the leaf has no record of the session ${when}`).toEqual([]);
  }

  /**
   * The ends that keep the primary: A, the leaf's device, ends the session
   * by `how`. The hub, which holds it, ends it: C and A get "Bouncer session
   * ended", P carries on outside the session.
   */
  const keepEnds: { name: string; prep?: (a: RawSocketClient) => Promise<void>;
    send: (a: RawSocketClient, X: string, sess: string) => Promise<string>; ok: RegExp;
    /** The PERSISTENCE STATUS line the reply is followed by. */
    status?: RegExp;
    /** The end turns the hold preference off (written by the holder, to every server). */
    holdOff: boolean;
    /** Check the hub's next login of the account after the primary leaves. */
    nextLogin?: boolean }[] = [
    {
      name: 'BOUNCER DISCONNECT',
      prep: async (a) => {
        a.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
        await a.waitForLine(/ 381 /, 8000);
        await sleep(1000);
      },
      send: (a, _X, sess) => reply(a, `BOUNCER DISCONNECT ${sess}`, r => / (NOTE|FAIL) BOUNCER /.test(r)),
      ok: /SESSION_DISCONNECTED/,
      holdOff: false,
    },
    {
      // The session's hold preference puts +b on the primary; the echo of
      // its removal is the reply.
      name: 'MODE -b',
      send: (a, X) => reply(a, `MODE ${X} -b`, r => / MODE .*-b/.test(r) || / 50[12] /.test(r)),
      ok: /-b/,
      holdOff: true,
      nextLogin: true,
    },
    {
      name: 'PERSISTENCE SET OFF',
      send: (a) => reply(a, 'PERSISTENCE SET OFF', r => / PERSISTENCE SET /.test(r) || / FAIL PERSISTENCE /.test(r)),
      ok: /PERSISTENCE SET OFF/,
      status: /PERSISTENCE STATUS OFF OFF$/,
      holdOff: true,
    },
    {
      name: 'PERSISTENCE DETACH',
      send: (a) => reply(a, 'PERSISTENCE DETACH', r => / PERSISTENCE DETACH /.test(r) || / FAIL PERSISTENCE /.test(r)),
      ok: /PERSISTENCE DETACH OK/,
      status: /PERSISTENCE STATUS OFF OFF$/,
      holdOff: true,
    },
  ];

  for (const end of keepEnds) {
    it(`${end.name} from the leaf's device: the hub ends the session, every device on both servers; the primary carries on`, async (ctx) => {
      const { account, password } = await twoServers(ctx);
      const ops = await opers();
      const { p, c, a, X, sess } = await threeDevices(account, password, ops.hubOp);
      if (end.prep) await end.prep(a);

      const mP = p.allParsedLines.length;
      const mC = c.allParsedLines.length;
      const mA = a.allParsedLines.length;
      expect(await end.send(a, X, sess), `the leaf took the ${end.name}`).toMatch(end.ok);
      if (end.status) {
        // The status that follows the reply is the outcome it promises
        // (the holder applies the end; nothing on the leaf is off yet).
        let st = '';
        for (let i = 0; i < 25 && !st; i++) {
          st = a.allParsedLines.slice(mA).find(m => / PERSISTENCE STATUS /.test(m.raw))?.raw ?? '';
          if (!st) await sleep(200);
        }
        expect(st, 'the PERSISTENCE STATUS after the reply').toMatch(end.status);
      }

      // The holder ended the session: every device, on both servers.
      expect(await errorLine(a, mA, 6000), "A, the leaf's device (the one that asked), ended with the session")
        .toMatch(/Bouncer session ended/);
      expect(await errorLine(c, mC, 6000), "C, the hub's device, ended with the session")
        .toMatch(/Bouncer session ended/);
      bouncers.splice(bouncers.indexOf(a), 1);
      bouncers.splice(bouncers.indexOf(c), 1);
      // The primary carries on, outside the session.
      expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
      expect(await answers(p, 'me-keep-p'), 'P answers').toBe(true);
      expect((await bouncerInfo(p))?.state, 'P is in no session').toBe('none');
      expect(await whoisServer(ops.slotOp, X), 'the slot still places X on the hub').toBe(HUB_NAME);
      expect(await whoisServer(ops.leafOp, X), 'the leaf still places X on the hub').toBe(HUB_NAME);
      await sleep(1000);
      await noRecords(ops.hubOp, ops.leafOp, sess, `after the ${end.name}`);
      expect(userLog(HUB_CONTAINER, [LEAF_NAME, `session ${sess}`, 'it ends here']).length,
        'the hub (the holder) ended it at the leaf\'s request').toBeGreaterThan(0);
      await noDrift(ops.hubOp, ops.leafOp, `after the ${end.name}`);

      // The hold preference: an end that turns hold off has it written 0
      // by the holder, on the hub and (its METADATA) on every server; a
      // DISCONNECT writes none.
      expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub").toBe(end.holdOff ? 'off' : 'on');
      if (end.holdOff) {
        const { host: leafHost, port: leafPort } = leafAddress();
        const rl = await createSaslBouncerClient(account, password,
          { host: leafHost, port: leafPort, nick: uniqueNick('mh') });
        const li = await bouncerInfo(rl.client);
        try { rl.client.send('QUIT'); rl.client.close(); } catch { /* gone */ }
        expect(li?.hold, "the account's hold preference on the leaf").toBe('off');
        expect(li?.state, 'a login on the leaf starts no session').toBe('none');
      }
      if (end.nextLogin) {
        p.send('QUIT :w3t12b after -b');
        bouncers.splice(bouncers.indexOf(p), 1);
        await sleep(1500);
        const rn = await createSaslBouncerClient(account, password, { nick: uniqueNick('mn') });
        bouncers.push(rn.client);
        const ni = await bouncerInfo(rn.client);
        expect(ni?.state, "the hub's next login of the account resumes no session and starts none").toBe('none');
        expect(ni?.hold, 'its hold preference is off').toBe('off');
        rn.client.clearRawBuffer();
        rn.client.send(`MODE ${rn.nick}`);
        const um = await rn.client.waitForParsedLine(m => m.command === '221', 8000);
        expect(um.params[1] ?? '', 'its +b is off').not.toContain('b');
      }
    }, 120_000);
  }

  it("BOUNCER RESET from the leaf's device: the hub ends the session and every connection, its primary too; no phantom", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    const { p, c, a, X, sess, pNum } = await threeDevices(account, password, ops.hubOp);

    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    a.send(`BOUNCER RESET ${sess}`);
    expect(await errorLine(a, mA, 6000), 'A, which asked, is reset').toMatch(/Bouncer session reset/);
    expect(await errorLine(p, mP, 6000), 'P, the primary on the hub, is reset by the hub').toMatch(/Bouncer session reset/);
    expect(await errorLine(c, mC, 6000), "C, the hub's device, is reset").toMatch(/Bouncer session reset/);
    bouncers.length = 0;
    await sleep(1500);
    expect(await whoisServer(ops.hubOp, X), 'X is gone from the hub').toBeNull();
    expect(await whoisServer(ops.leafOp, X), 'X is gone from the leaf').toBeNull();
    expect(await whoisServer(ops.slotOp, X), 'X is gone from the slot').toBeNull();
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the RESET');
    // The primary left with its own QUIT from its own server; no server
    // removed it from another's side.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${reEscape(pNum)} Q `).test(l)).length,
      'the slot got a QUIT from P').toBeGreaterThan(0);
    expect(slotLines.filter(l => new RegExp(` D ${reEscape(pNum)} `).test(l)), 'no KILL of P reached the slot').toEqual([]);
    await noDrift(ops.hubOp, ops.leafOp, 'after the RESET');
  }, 120_000);

  it("an oper's BOUNCER ORESET on the leaf: the hub ends the session and every connection; no phantom", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    const { p, c, a, X, sess, pNum } = await threeDevices(account, password, ops.hubOp);

    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    const mO = ops.leafOp.allParsedLines.length;
    expect(await reply(ops.leafOp, `BOUNCER ORESET ${account} ${sess}`, r => / (NOTE|FAIL) BOUNCER /.test(r)),
      'the leaf took the ORESET').toMatch(/SESSION_RESET/);
    expect(await errorLine(p, mP, 6000), 'P, the primary on the hub, is reset by the hub').toMatch(/Bouncer session reset by oper/);
    expect(await errorLine(c, mC, 6000), "C, the hub's device, is reset").toMatch(/Bouncer session reset by oper/);
    expect(await errorLine(a, mA, 6000), "A, the leaf's device, ends with the session").toMatch(/Bouncer session (ended|reset)/);
    bouncers.length = 0;
    expect(closedOrKilled(ops.leafOp, mO), 'the oper is not closed').toEqual([]);
    await sleep(1500);
    expect(await whoisServer(ops.hubOp, X), 'X is gone from the hub').toBeNull();
    expect(await whoisServer(ops.leafOp, X), 'X is gone from the leaf').toBeNull();
    expect(await whoisServer(ops.slotOp, X), 'X is gone from the slot').toBeNull();
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the ORESET');
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${reEscape(pNum)} Q `).test(l)).length,
      'the slot got a QUIT from P').toBeGreaterThan(0);
    expect(slotLines.filter(l => new RegExp(` D ${reEscape(pNum)} `).test(l)), 'no KILL of P reached the slot').toEqual([]);
    await noDrift(ops.hubOp, ops.leafOp, 'after the ORESET');
  }, 120_000);

  it("a K-line on the leaf of the leaf's device ends the whole session: the hub ends it, its primary with the ban's reason", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    // P's realname is unique; A, its device on the leaf, takes it. A
    // Kill block by that realname, applied by a REHASH of the leaf only,
    // matches A alone there (every bed client shares one IP, so a G- or
    // Z-line cannot single a device out).
    const gecos = `w3t12b ban ${uniqueNick('rn')}`;
    const { p, c, a, X, sess, pNum } = await threeDevices(account, password, ops.hubOp, gecos);

    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    leafKill = true;
    leafKillInclude(`Kill { realname = "${gecos}"; reason = "w3 t12b kline"; };\n`);
    ops.leafOp.send('REHASH');
    expect(await errorLine(a, mA, 8000), 'A, the leaf\'s device, was K-lined').toMatch(/K-lined/);
    expect(await errorLine(p, mP, 6000), 'P, the primary on the hub, ended with the ban\'s reason').toMatch(/K-lined/);
    expect(await errorLine(c, mC, 6000), "C, the hub's device, ended with the ban's reason").toMatch(/K-lined/);
    // The hub ended it because the leaf carried the end to it, not by a
    // K-line of its own.
    expect(userLog(HUB_CONTAINER, [LEAF_NAME, `session ${sess} (reset): it ends here`]).length,
      'the hub ended the session at the leaf\'s request').toBeGreaterThan(0);
    bouncers.length = 0;
    await sleep(1500);
    expect(await whoisServer(ops.hubOp, X), 'X is gone from the hub').toBeNull();
    expect(await whoisServer(ops.leafOp, X), 'X is gone from the leaf').toBeNull();
    expect(await whoisServer(ops.slotOp, X), 'X is gone from the slot').toBeNull();
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the K-line');
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${reEscape(pNum)} Q `).test(l)).length,
      'the slot got a QUIT from P').toBeGreaterThan(0);
    expect(slotLines.filter(l => new RegExp(` D ${reEscape(pNum)} `).test(l)), 'no KILL of P reached the slot').toEqual([]);
    await noDrift(ops.hubOp, ops.leafOp, 'after the K-line');
  }, 120_000);

  it('after a deauth the devices stay until their primary leaves, and do not follow its nick (the accepted limbo)', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { p, c, a, sess } = await threeDevices(account, password, ops.hubOp);

    // The deauth (an account disable: connections stay, the session goes).
    expect(await postWebhook(accountDisabledEvent(account), 'nefarious')).toBe(200);
    await sleep(2500);
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the deauth');
    // Nobody live is disconnected by the deauth itself.
    expect(await answers(p, 'me-limbo-p1'), 'P is still connected').toBe(true);
    expect(await answers(c, 'me-limbo-c1'), 'C, the hub\'s device, is still connected').toBe(true);
    expect(await answers(a, 'me-limbo-a1'), 'A, the leaf\'s device, is still connected').toBe(true);

    // The primary's nick change: its devices do not follow (no session,
    // no account to key the lockstep on -- the accepted gap).
    const Y = uniqueNick('my');
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    p.send(`NICK ${Y}`);
    await p.waitForLine(new RegExp(` NICK :?${reEscape(Y)}`, 'i'), 8000);
    await sleep(3000);
    expect(c.allParsedLines.slice(mC).filter(m => m.command === 'NICK'), 'C was told no NICK').toEqual([]);
    expect(a.allParsedLines.slice(mA).filter(m => m.command === 'NICK'), 'A was told no NICK').toEqual([]);
    expect(await answers(c, 'me-limbo-c2'), 'C is still connected').toBe(true);
    expect(await answers(a, 'me-limbo-a2'), 'A is still connected').toBe(true);
    expect(await whoisServer(ops.slotOp, Y), 'the slot places Y on the hub').toBe(HUB_NAME);

    // The primary leaves: its devices end then (the orphan sweep).
    p.send('QUIT :w3 t12b limbo');
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(await errorLine(c, mC, 8000), 'C ended once its primary left').toMatch(/Bouncer session ended/);
    expect(await errorLine(a, mA, 8000), 'A ended once its primary left').toMatch(/Bouncer session ended/);
    bouncers.length = 0;
    await sleep(1500);
    expect(await whoisServer(ops.hubOp, Y), 'Y is gone from the hub').toBeNull();
    expect(await whoisServer(ops.leafOp, Y), 'Y is gone from the leaf').toBeNull();
    expect(await whoisServer(ops.slotOp, Y), 'Y is gone from the slot').toBeNull();
    await noDrift(ops.hubOp, ops.leafOp, 'after the primary left');
  }, 120_000);
  /** The session id `op`'s CHECK shows for the client `nick` itself ('' when none, or no such nick). */
  async function clientSessionId(op: RawSocketClient, nick: string): Promise<string> {
    const st = await tryCheck(op, nick);
    const line = st?.rawLines.find(l => /Session ID::/.test(l)) ?? '';
    return /Session ID::\s*(\S+)/.exec(line)?.[1] ?? '';
  }

  it("the hold turned off on the holder: the other server no longer takes the primary, which carries on, for a member by the ended id", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    // The hold preference on, then nothing left of that session: the next
    // login makes its session at registration, so its N carries the
    // session id to the leaf.
    const r0 = await createSaslBouncerClient(account, password, { nick: uniqueNick('mz') });
    expect(await bouncerEnableHold(r0.client), 'hold on').toBe(true);
    const s0 = (await bouncerInfo(r0.client))?.sessionId ?? '';
    r0.client.send(`BOUNCER RESET ${s0}`);
    await r0.client.waitForParsedLine(m => m.command === 'ERROR', 8000).catch(() => null);
    r0.client.close();
    await sleep(1500);

    const X = uniqueNick('mi');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    let sess = '';
    for (let i = 0; i < 10 && !sess; i++) {
      sess = (await bouncerInfo(p))?.sessionId ?? '';
      if (!sess) await sleep(500);
    }
    expect(sess, 'P made its session at registration').not.toBe('');
    await sleep(1000);
    expect(await clientSessionId(ops.leafOp, X), "the leaf's copy of P carries the session's id").toBe(sess);

    expect(await reply(p, 'BOUNCER SET HOLD off', r => / (NOTE|FAIL) BOUNCER /.test(r)), 'hold off')
      .toMatch(/SETTINGS_UPDATED/);
    await sleep(2000);
    expect((await bouncerInfo(p))?.state, 'P is in no session').toBe('none');
    const hubId = await clientSessionId(ops.hubOp, X);
    expect(hubId, 'P took an id of its own').not.toBe(sess);
    expect(await clientSessionId(ops.leafOp, X), "the leaf's copy of P no longer carries the ended id").not.toBe(sess);
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the hold-off');
    await noDrift(ops.hubOp, ops.leafOp, 'after the hold-off');
  }, 120_000);

  it('a same-account oper on the hub ends the session the hub holds as a ghost: the ghost leaves, it holds no nick with no session', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const X = uniqueNick('mg');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    await sleep(1000);
    disconnectAbruptly(p);
    let held = '';
    for (let i = 0; i < 20 && !/HOLDING/.test(held); i++) {
      held = (await tryCheck(ops.hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(held)) await sleep(500);
    }
    expect(held, 'the hub holds the session as a ghost').toMatch(/HOLDING/);

    // A login of the account on the hub that joins no session (an
    // AuthServ login: no SASL, so no resume), opered.
    const L = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    clients.push(L);
    await L.capLs();
    L.capEnd();
    L.register(uniqueNick('ml'));
    await L.waitForNumeric('001', 20_000);
    await sleep(500);
    L.send(`PRIVMSG AuthServ :AUTH ${account} ${password}`);
    await L.waitForParsedLine(m => m.command === 'NOTICE'
      && /recogni[sz]e you|now identified|authenticated/i.test(m.params[1] ?? ''), 15_000);
    await sleep(1000);
    L.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await L.waitForLine(/ 381 /, 8000);
    const mL = L.allParsedLines.length;
    expect(await reply(L, `BOUNCER DISCONNECT ${sess}`, r => / (NOTE|FAIL) BOUNCER /.test(r)),
      'the hub took the DISCONNECT').toMatch(/SESSION_DISCONNECTED/);

    let where: string | null = HUB_NAME;
    for (let i = 0; i < 20 && where !== null; i++) {
      where = await whoisServer(ops.hubOp, X);
      if (where !== null) await sleep(500);
    }
    expect(where, 'the ghost left the hub').toBeNull();
    expect(await whoisServer(ops.leafOp, X), 'the leaf has no X').toBeNull();
    expect(await whoisServer(ops.slotOp, X), 'the slot has no X').toBeNull();
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the DISCONNECT');
    expect(closedOrKilled(L, mL), 'L, which asked, is not closed').toEqual([]);
    await noDrift(ops.hubOp, ops.leafOp, 'after the DISCONNECT');
  }, 120_000);
  it("a device on the holder turns hold off: the session ends; that device goes once its command is done, the leaf's at once; the primary carries on", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { p, c, a, sess, cNum } = await threeDevices(account, password, ops.hubOp);

    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    expect(await reply(c, 'BOUNCER SET HOLD off', r => / (NOTE|FAIL) BOUNCER /.test(r)),
      'C, on the hub, turned hold off').toMatch(/SETTINGS_UPDATED/);
    expect(await errorLine(a, mA, 6000), "A, the leaf's device, ended with the session").toMatch(/Bouncer session ended/);
    // C asked: it is never exited under its own command; the orphan
    // sweep ends it within seconds.
    expect(await errorLine(c, mC, 8000), 'C ended with the session once its command was done')
      .toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(a), 1);
    bouncers.splice(bouncers.indexOf(c), 1);
    expect(userLog(HUB_CONTAINER, ['had no primary and its session', 'it leaves', cNum.slice(2)]).length,
      "the hub's orphan sweep ended C").toBeGreaterThan(0);
    expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
    expect(await answers(p, 'me-hubdev-p'), 'P answers').toBe(true);
    expect((await bouncerInfo(p))?.state, 'P is in no session').toBe('none');
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after the hold-off');
    await noDrift(ops.hubOp, ops.leafOp, 'after the hold-off');
  }, 120_000);
  it("PERSISTENCE DETACH from the leaf's device of a session the hub holds for an enforcing class: the hub refuses it, as its own command would be", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { host: leafHost, port: leafPort } = leafAddress();
    // P on the hub's Bouncer-class port: a class that enforces persistence,
    // so the hub's record is enforced (a DETACH there is refused).
    const X = uniqueNick('mt');
    const p = await tlsSaslClient(account, password, X);
    tlsSocks.push(p.sock);
    let sess = '';
    for (let i = 0; i < 10 && !sess; i++) {
      const mark = p.lines.length;
      p.send('BOUNCER INFO');
      const line = await p.waitFor(/state=/, mark, 5000).catch(() => '');
      sess = /session=(\S+)/.exec(line)?.[1] ?? '';
      if (!sess) {
        p.send('BOUNCER SET HOLD on');
        await sleep(500);
      }
    }
    expect(sess, "P's session on the hub").not.toBe('');
    // The account's hold preference on (the bed's pool accounts are left
    // with it off).
    const mH = p.lines.length;
    p.send('BOUNCER SET HOLD on');
    await p.waitFor(/BOUNCER (SETTINGS_UPDATED|SESSION_CREATED)/, mH, 5000);
    // A on the leaf's plain port (not enforcing) attaches as P's device.
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('mu') });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(a, 2), 'A attached on the leaf (live=2)').toBe(2);

    const mA = a.allParsedLines.length;
    const mP = p.lines.length;
    // The leaf's copy is not enforced, so it takes the DETACH and sends the
    // end to the hub, which refuses it.
    expect(await reply(a, 'PERSISTENCE DETACH', r => / PERSISTENCE DETACH /.test(r) || / FAIL PERSISTENCE /.test(r)),
      'the leaf took the DETACH').toMatch(/PERSISTENCE DETACH OK/);
    await sleep(3000);
    expect(closedOrKilled(a, mA), 'A is not closed').toEqual([]);
    expect(await answers(a, 'me-enf-a'), 'A answers').toBe(true);
    expect(p.lines.slice(mP).filter(l => /^ERROR/.test(l)), 'P is not closed').toEqual([]);
    expect(await sessionRows(ops.hubOp, sess), "the hub's record stands").not.toEqual([]);
    expect(await sessionRows(ops.leafOp, sess), "the leaf's record stands").not.toEqual([]);
    expect(await liveCount(a, 2), 'the session still has both connections').toBe(2);
    expect(userLog(HUB_CONTAINER, [LEAF_NAME, `session ${sess} (detach): refused`]).length,
      'the hub refused the end').toBeGreaterThan(0);
    await noDrift(ops.hubOp, ops.leafOp, 'after the refused DETACH');

    // Nothing of the refused end was applied anywhere: P's hold preference
    // is still on, so the session holds when P's connection drops.
    const mI = p.lines.length;
    p.send('BOUNCER INFO');
    expect(await p.waitFor(/state=/, mI, 5000).catch(() => ''), "P's hold preference is still on")
      .toMatch(/hold=on/);
    a.send('QUIT :w3t12b enforced done');
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(1500);
    p.sock.destroy();
    let state = '';
    for (let i = 0; i < 20 && !/HOLDING/.test(state); i++) {
      state = (await tryCheck(ops.hubOp, X))?.rawLines.find(l => /Session state::/.test(l)) ?? '';
      if (!/HOLDING/.test(state)) await sleep(500);
    }
    expect(state, "the hub holds the session when P's connection drops").toMatch(/HOLDING/);
  }, 120_000);

  it("MODE -b from the leaf's device toward a holder without the carry: the leaf ends its own copy, and the hub learns the preference", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    // The hub without flag H (S2S tags off, then the leaf relinks): the
    // leaf reads it as a server that would drop BS E, so a member's end on
    // the leaf ends only the leaf's copy (OWN_COPY), as toward an older
    // fork server.
    hubTagsOff = true;
    expect(await setP10MessageTags(PRIMARY_SERVER, 'FALSE'), "the hub's P10_MESSAGE_TAGS").toMatch(/: FALSE$/);
    await relinkLeaf();
    const ops = await opers();
    const { p, a, X } = await threeDevices(account, password, ops.hubOp);

    const mA = a.allParsedLines.length;
    expect(await reply(a, `MODE ${X} -b`, r => / MODE .*-b/.test(r) || / 50[12] /.test(r)),
      'the leaf took the -b').toMatch(/-b/);
    // The leaf ends its own copy: A, which asked, goes by the orphan sweep.
    expect(await errorLine(a, mA, 8000), "A ended with the leaf's copy").toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(a), 1);
    await sleep(1000);
    // The preference reached the hub, which the -b's own mode change never
    // does (its server drops it as a fake direction).
    expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub").toBe('off');
    await noDrift(ops.hubOp, ops.leafOp, 'after the -b');
  }, 180_000);

  /**
   * W3 12b fix round 4 (ruling W3-T12b-f4a): only the asking server tells
   * the other servers the hold preference for a -b, and only when the
   * asker is a device of a primary on another server. A server that
   * merely receives a remote user's -b (the primary's own mode line)
   * changes its own copy and tells nobody: before the fix the leaf sent
   * METADATA hold 0 back for the hub's own user, which landed after the
   * user's next +b and turned the preference off again.
   */
  it("MODE -b then MODE +b in one write on the holder: the preference stays on, and the leaf tells nobody the preference", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const X = uniqueNick('mf');
    const rp = await createSaslBouncerClient(account, password, { nick: X });
    const p = rp.client;
    bouncers.push(p);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    const sess = (await bouncerInfo(p))?.sessionId ?? '';
    expect(sess, "the session's id").not.toBe('');
    await sleep(1000);
    const sinceIso = new Date().toISOString();

    // One write: the -b ends the session the hub holds, the +b starts one.
    p.send(`MODE ${X} -b\r\nMODE ${X} +b`);
    await sleep(1500);
    expect((await bouncerInfo(p))?.hold, "P's hold preference on the hub").toBe('on');
    // The first command's end happened (12b fix-4 re-review, N1): the
    // session it named is gone on both servers, and P is in a new one.
    await noRecords(ops.hubOp, ops.leafOp, sess, 'after -b and +b');
    const now = (await bouncerInfo(p))?.sessionId ?? '';
    expect(now, 'P is in a session again').not.toBe('');
    expect(now, 'a new one').not.toBe(sess);
    const umode = await reply(p, `MODE ${X}`, r => / 221 /.test(r));
    expect(umode, 'P is +b').toMatch(/ 221 \S+ :?\+\S*b/);
    // The hub parsed no METADATA hold 0 for the account from the leaf (the
    // only fork link it has on this bed; the slot never sees the key).
    // Since d86c41a5/9b0d9177 this tell goes by account, never by nick;
    // since W4 Task 8 as the stamped row ("=<account> <stamp>"), so that
    // is the form a regression would reappear in.
    const md = new RegExp(`^(?:@\\S+ )?\\S+ MD =${reEscape(account)} \\S+ draft/persistence/hold P :0$`, 'i');
    expect(parsedServerLines(HUB_CONTAINER, sinceIso).filter(l => md.test(l)),
      'the leaf sent no hold 0 for the account').toEqual([]);

    // Positive control: a genuine device trigger on the leaf DOES produce
    // this same account-form line in this same capture (HUB_CONTAINER's
    // wire), proving the negative assertion above is live -- not vacuously
    // true because the capture or the regex never sees this tell at all.
    const { host: leafHost, port: leafPort } = leafAddress();
    const ra = await createSaslBouncerClient(account, password,
      { host: leafHost, port: leafPort, nick: uniqueNick('mfc') });
    const a = ra.client;
    bouncers.push(a);
    await sleep(1000);
    expect((await bouncerInfo(a))?.sessionId, "the control device joins P's current session").toBe(now);
    a.send(`MODE ${X} -y`);   // the +y below then changes the flag
    await sleep(1500);
    const since2 = new Date().toISOString();
    // The device's mode must really change a flag: since the push-2 final
    // fix wave (M-d) a letter that leaves its flag where it was -- a +b on
    // a session already +b, whose row already says 1 -- writes no row.
    // +y is a mode-synced key the device path writes the same way
    // (umode_md_write's device case), in the same account form.
    expect(await reply(a, `MODE ${X} +y`, r => / MODE /.test(r) || / FAIL /.test(r) || / 50[12] /.test(r)),
      'the leaf device took +y').not.toMatch(/FAIL/);
    await sleep(1500);
    const mdOn = new RegExp(`^(?:@\\S+ )?\\S+ MD =${reEscape(account)} \\S+ chathistory\\.pm \\* :0$`, 'i');
    expect(parsedServerLines(HUB_CONTAINER, since2).filter(l => mdOn.test(l)),
      'control: a genuine device mode change DOES reach this capture, so the assertion above is not blind').toHaveLength(1);
    a.send(`MODE ${X} -y`);
    await sleep(1000);

    await noDrift(ops.hubOp, ops.leafOp, 'after -b and +b');
  }, 120_000);

  /**
   * W3 12b fix round 4 (ruling W3-T12b-f4b): MODE P -b+b in one command is
   * no change -- the final state wins, as for any mode string: the +b
   * cancels the -b's end, and the session and every device of it stay.
   */
  it("MODE -b+b in one command on the holder is no change: the session and its devices stay", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { p, c, a, X, sess } = await threeDevices(account, password, ops.hubOp);

    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    p.send(`MODE ${X} -b+b`);
    await sleep(4000);
    expect(closedOrKilled(c, mC), 'C, the hub device, is not closed').toEqual([]);
    expect(closedOrKilled(a, mA), "A, the leaf's device, is not closed").toEqual([]);
    expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
    expect(await answers(c, 'me-mbb-c'), 'C answers').toBe(true);
    expect(await answers(a, 'me-mbb-a'), 'A answers').toBe(true);
    const info = await bouncerInfo(p);
    expect(info?.sessionId, 'P keeps its session').toBe(sess);
    expect(info?.hold, "P's hold preference").toBe('on');
    expect(await liveCount(p, 3), 'three live connections').toBe(3);
    expect(await sessionRows(ops.hubOp, sess), "the hub's record stands").not.toEqual([]);
    expect(await sessionRows(ops.leafOp, sess), "the leaf's record stands").not.toEqual([]);
    const umode = await reply(p, `MODE ${X}`, r => / 221 /.test(r));
    expect(umode, 'P is +b').toMatch(/ 221 \S+ :?\+\S*b/);
    await noDrift(ops.hubOp, ops.leafOp, 'after -b+b');
  }, 120_000);

  /**
   * 12b fix-4 re-review, N2: the same from the leaf's device -- MODE P
   * -b+b in one command on the leaf, whose -b alone is carried to the hub
   * (CARRY). The +b cancels the end there: no BS E leaves the leaf,
   * nothing ends, and the hub's preference stays on (a device's +b that
   * stands tells the holder, W3 12c-2b).
   */
  it("MODE -b+b in one command from the leaf's device is no change: nothing is carried, the session and its devices stay", async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const ops = await opers();
    const { p, c, a, X, sess } = await threeDevices(account, password, ops.hubOp);

    const mP = p.allParsedLines.length;
    const mC = c.allParsedLines.length;
    const mA = a.allParsedLines.length;
    const since = new Date().toISOString();
    a.send(`MODE ${X} -b+b`);
    await sleep(4000);
    expect(closedOrKilled(c, mC), 'C, the hub device, is not closed').toEqual([]);
    expect(closedOrKilled(a, mA), "A, the leaf's device, is not closed").toEqual([]);
    expect(closedOrKilled(p, mP), 'P is not closed').toEqual([]);
    expect(await answers(a, 'me-dbb-a'), 'A answers').toBe(true);
    // Nothing carried: the hub parsed no BS E from the leaf.
    expect(parsedServerLines(HUB_CONTAINER, since).filter(l => / BS E /.test(l)),
      'no BS E reached the hub').toEqual([]);
    const info = await bouncerInfo(p);
    expect(info?.sessionId, 'P keeps its session').toBe(sess);
    expect(info?.hold, "P's hold preference on the hub").toBe('on');
    expect(await liveCount(p, 3), 'three live connections').toBe(3);
    expect(await sessionRows(ops.hubOp, sess), "the hub's record stands").not.toEqual([]);
    expect(await sessionRows(ops.leafOp, sess), "the leaf's record stands").not.toEqual([]);
    await noDrift(ops.hubOp, ops.leafOp, 'after the leaf device -b+b');
  }, 120_000);
});
