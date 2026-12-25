import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  LEAF_NAME,
  HUB_NAME,
  ircOper,
  linkPresent,
  restoreLinks,
  SLOT_NAME,
  type CheckBouncerState,
  type IRCMessage,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';
import { hub2Away, hub2Back } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMERIC = /^[A-Za-z0-9[\]]{5}$/;
const HUB2_NAME = 'hub2.fractalrealities.net';

/**
 * A session's realname is the same, whole, on every server and on every
 * device (W3 Task 9, 1.8; T9b).
 *
 * Prod shape: F2 (the leaf) links directly to F1 (the hub); L (the stock
 * slot, X3 behind it) hangs off the hub. A session's primary P is on the
 * hub and its second device A is an alias of P on the leaf (or on the hub).
 *
 *  - Task 9: the hub tells the leaf's copy of A a new realname by
 *    `BX U <A> realname=<value>`. The value went on the wire as a middle
 *    parameter, so the receiver read its first word only: A's realname
 *    became "Two", on the leaf and -- through the leaf's own echo of the
 *    same BX U, split the same way -- on the hub. When P quits, A takes
 *    over the session's face (BX P carries no realname), so the face
 *    WHOIS shows on both fork servers is "Two" from then on, and the
 *    record persists it (#15). Every BX U now carries its value as a
 *    trailing parameter, and the primary's server updates its own copies
 *    of other servers' devices itself.
 *  - T9b: A's own SETNAME on the leaf was rewritten to P before it went
 *    out, so the hub received a SETNAME sourced as its own client P from
 *    the leaf's link and dropped it as a fake direction; the echo went to
 *    P (with P remote, nowhere) instead of the connection that typed it.
 *    It now goes out as the alias toward the primary's server (which
 *    files it under P), is echoed to the device that sent it, and the
 *    primary's own connection is told.
 *
 * Divergent, registered and not asserted: L and X3 never learn any
 * SETNAME (it goes to IRCv3-aware servers only), so the slot keeps the
 * realname the user registered with.
 *
 * The bed's multi profile also links hub2 (an older third fork server) to
 * the hub; the prod graph has two fork servers, so hub2's container is
 * stopped while this file runs.
 */

/** The realname (311) and the server (312) `op`'s WHOIS shows for `nick`; nulls when there is no such nick. */
async function whoisRealServer(op: RawSocketClient, nick: string): Promise<{ real: string | null; server: string | null }> {
  op.clearRawBuffer();
  const start = op.allParsedLines.length;
  op.send(`WHOIS ${nick}`);
  await op.waitForLine(new RegExp(` (318|401) \\S+ ${reEscape(nick)} `, 'i'), 8000);
  const lines = op.allParsedLines.slice(start);
  op.clearRawBuffer();
  const same = (m: IRCMessage) => (m.params[1] ?? '').toLowerCase() === nick.toLowerCase();
  const u = lines.find(m => m.command === '311' && same(m));
  const s = lines.find(m => m.command === '312' && same(m));
  return { real: u ? (u.params[u.params.length - 1] ?? '') : null, server: s ? (s.params[2] ?? '') : null };
}

/**
 * The realname `op`'s CHECK <chan> shows on `nick`'s alias row (`~`):
 * RPL_CHANUSER ": <oplvl> <status><nick> (<user>@<host>)   (<info>^O) <account>",
 * the trailing COLOR_OFF (m_check.c) stripped. null when there is no `~` row.
 */
async function aliasRowInfo(op: RawSocketClient, chan: string, nick: string): Promise<string | null> {
  op.clearRawBuffer();
  const start = op.allLines.length;
  op.send(`CHECK ${chan}`);
  await op.waitForLine(/ 29[12] /, 10_000);
  const lines = op.allLines.slice(start);
  op.clearRawBuffer();
  const row = new RegExp(` 287 \\S+ :.*~${reEscape(nick)} \\([^)]*\\)   \\((.*)\\) ?\\S*\\s*$`, 'i');
  for (const l of lines) {
    const m = row.exec(l);
    if (m) return m[1].replace(/\x0f$/, '');
  }
  return null;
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

/** The SETNAME lines `c` got after line `mark`, as their realnames. */
function setnamesSince(c: RawSocketClient, mark: number): string[] {
  return c.allParsedLines.slice(mark)
    .filter(m => m.command === 'SETNAME')
    .map(m => m.params[m.params.length - 1] ?? '');
}

/** Wait up to `ms` for `c` to get a SETNAME of `name` after line `mark`. */
async function toldSetname(c: RawSocketClient, mark: number, name: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (setnamesSince(c, mark).includes(name)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

/** A plain client with setname on `host`:`port` that joined `chan`. */
async function channelObserver(chan: string, host = PRIMARY_SERVER.host, port = PRIMARY_SERVER.port): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  await c.capReq(['setname']);
  c.capEnd();
  c.register(uniqueNick('rno'));
  await c.waitForNumeric('001', 20_000);
  await sleep(300);
  c.send(`JOIN ${chan}`);
  await c.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
  return c;
}

describe('bouncer: a session\'s realname crosses whole, and a device\'s own SETNAME reaches the primary', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;

  // The cases assert the prod graph of two fork servers: hub2 is stopped
  // while this file runs, and the file ends when the bed is whole again.
  beforeAll(() => { hub2Stopped = hub2Away(); }, 90_000);
  afterAll(async () => { await hub2Back(hub2Stopped); }, 300_000);

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of bouncers) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    await sleep(1000);
    // Leave the pool account with no session on either server.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('rnc') });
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
  }, 180_000);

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

  /** An oper on the hub and one on the leaf; hub2 is not linked. */
  async function opers(): Promise<{ hubOp: RawSocketClient; leafOp: RawSocketClient }> {
    const hubOp = await ircOper();
    clients.push(hubOp);
    expect(await linkPresent(hubOp, HUB2_NAME, 5000), 'hub2 is not linked').not.toBe(true);
    const { host, port } = leafAddress();
    const leafOp = (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
    clients.push(leafOp);
    return { hubOp, leafOp };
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

  /** P on the hub (hold on, setname), in `chan` when given; its device A on `where` (setname). */
  async function session(account: string, password: string, hubOp: RawSocketClient, chan: string | null,
    where: 'leaf' | 'hub'): Promise<{ p: RawSocketClient; a: RawSocketClient; X: string }> {
    const caps = ['setname', 'message-tags'];
    const X = uniqueNick('rn');
    const rp = await createSaslBouncerClient(account, password, { nick: X, extraCaps: caps });
    const p = rp.client;
    bouncers.push(p);
    expect(rp.nick, 'P registered as X').toBe(X);
    expect(await bouncerEnableHold(p), 'hold on').toBe(true);
    if (chan) {
      p.send(`JOIN ${chan}`);
      await p.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    }
    const at = where === 'leaf' ? leafAddress() : { host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port };
    const ra = await createSaslBouncerClient(account, password,
      { host: at.host, port: at.port, nick: uniqueNick('rna'), extraCaps: caps });
    const a = ra.client;
    bouncers.push(a);
    expect(await liveCount(p, 2), `A attached on the ${where} (live=2)`).toBe(2);
    expect(await aliasOn(hubOp, X, where === 'leaf' ? LEAF_NAME : HUB_NAME),
      `A is the hub session's alias on the ${where}`).toMatch(NUMERIC);
    return { p, a, X };
  }

  it('T9-1: the primary\'s SETNAME reaches its device on the other server whole, and the face stays whole when the device takes over', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const chan = uniqueChannel();
    const { p, X } = await session(account, password, hubOp, chan, 'leaf');
    await sleep(1500);
    // A is a member of #c on both servers (the mirror invariant, #17).
    expect(await aliasRowInfo(leafOp, chan, X), "the leaf's CHECK has A's ~ row").not.toBeNull();
    expect(await aliasRowInfo(hubOp, chan, X), "the hub's CHECK has A's ~ row").not.toBeNull();

    const name = 'Two Words Here';
    const mP = p.allParsedLines.length;
    p.send(`SETNAME :${name}`);
    expect(await toldSetname(p, mP, name, 5000), 'P got its echo').toBe(true);
    await sleep(1500);

    const leafRow = await aliasRowInfo(leafOp, chan, X);
    const hubRow = await aliasRowInfo(hubOp, chan, X);

    // P leaves; A, the leaf's device, takes over the session's face.
    p.send('QUIT :rn t9-1');
    p.close();
    bouncers.splice(bouncers.indexOf(p), 1);
    let fromHub = { real: null as string | null, server: null as string | null };
    let fromLeaf = { real: null as string | null, server: null as string | null };
    const deadline = Date.now() + 5000;
    for (;;) {
      fromHub = await whoisRealServer(hubOp, X);
      fromLeaf = await whoisRealServer(leafOp, X);
      if ((fromHub.server === LEAF_NAME && fromLeaf.server === LEAF_NAME) || Date.now() >= deadline) break;
      await sleep(300);
    }

    expect({
      leafAliasRow: leafRow,
      hubAliasRow: hubRow,
      hubWhois: fromHub,
      leafWhois: fromLeaf,
    }, 'the realname is whole on both servers, before and after the promote').toEqual({
      leafAliasRow: name,
      hubAliasRow: name,
      hubWhois: { real: name, server: LEAF_NAME },
      leafWhois: { real: name, server: LEAF_NAME },
    });
  }, 120_000);

  it('T9-2: a device\'s own SETNAME on the other server reaches the primary\'s server and is echoed to the device', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    const chan = uniqueChannel();
    const { p, a, X } = await session(account, password, hubOp, chan, 'leaf');
    const obs = await channelObserver(chan);
    clients.push(obs);
    await sleep(1500);

    const name = 'Three Word Name';
    const mA = a.allParsedLines.length;
    const mP = p.allParsedLines.length;
    const mO = obs.allParsedLines.length;
    a.send(`SETNAME :${name}`);
    const aEcho = await toldSetname(a, mA, name, 5000);
    // P is told exactly once (asserted below); this only waits for it.
    await toldSetname(p, mP, name, 3000);
    const obsTold = await toldSetname(obs, mO, name, 3000);
    await sleep(1500);

    const hubWhois = await whoisRealServer(hubOp, X);
    const hubRow = await aliasRowInfo(hubOp, chan, X);
    const leafRow = await aliasRowInfo(leafOp, chan, X);

    expect({
      aEcho,
      aSetnames: setnamesSince(a, mA),
      pSetnames: setnamesSince(p, mP),
      obsTold,
      hubWhois,
      hubAliasRow: hubRow,
      leafAliasRow: leafRow,
    }, "A's SETNAME is the session's on the hub, and each connection is told once").toEqual({
      aEcho: true,
      aSetnames: [name],
      pSetnames: [name],
      obsTold: true,
      hubWhois: { real: name, server: HUB_NAME },
      hubAliasRow: name,
      leafAliasRow: name,
    });
  }, 120_000);

  it('T9-3: a device\'s SETNAME on the primary\'s own server is echoed to the device that sent it', async (ctx) => {
    const { account, password } = await twoServers(ctx);
    const { hubOp, leafOp } = await opers();
    // No channel: a channel would tell A through its own membership and hide the echo.
    const { p, a, X } = await session(account, password, hubOp, null, 'hub');
    await sleep(1000);

    const name = 'Four Words Of Name';
    const mA = a.allParsedLines.length;
    const mP = p.allParsedLines.length;
    a.send(`SETNAME :${name}`);
    const aEcho = await toldSetname(a, mA, name, 5000);
    await toldSetname(p, mP, name, 3000);
    await sleep(1500);

    const hubWhois = await whoisRealServer(hubOp, X);
    const leafWhois = await whoisRealServer(leafOp, X);

    expect({
      aEcho,
      aSetnames: setnamesSince(a, mA),
      pSetnames: setnamesSince(p, mP),
      hubWhois,
      leafWhois,
    }, 'the echo goes to A, the device that typed it; P, the other device, is told once').toEqual({
      aEcho: true,
      aSetnames: [name],
      pSetnames: [name],
      hubWhois: { real: name, server: HUB_NAME },
      leafWhois: { real: name, server: HUB_NAME },
    });
  }, 120_000);
});
