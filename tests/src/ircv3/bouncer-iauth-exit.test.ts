import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  IRC_OPER,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  isSecondaryServerAvailable,
  runCheck,
  type IRCMessage,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';
import { bedWhole } from '../helpers/bed-control.js';

/**
 * A closed user socket always tells iauth: "<fd> D", including a bouncer
 * hold and a BX X close.
 *
 * iauth knows a client by its descriptor number: the ircd introduces a
 * connection on a user port as "<fd> C ..." and owes "<fd> D" when that
 * socket closes. iauthd-ts and iauthd.pl both exit on a C for a number they
 * still hold, and the number is the next accept()'s once the socket is
 * closed. The D used to go from exit_client() alone, so two closes never
 * sent it:
 *  - the bouncer hold: the primary's socket closes and the client stays,
 *    a held ghost (bounce_hold_session());
 *  - BX X's close of a device of ours whose session ended on another
 *    server (bounce_alias_destroy()).
 * And a held ghost's own exit later (a KILL, the hold's expiry) sent
 * "-1 D". The D now goes from close_connection(), before the descriptor is
 * touched, for a user connection that still has one. A revive moves the
 * reviving login's socket onto the ghost without closing it: nothing is
 * owed until that socket closes.
 *
 * Only the hub runs an IAuth (data/ircd.conf), iauthd-ts with -v: its debug
 * lines reach opers as SNO_AUTH (0x40000) server notices. A connection's
 * descriptor is read from "Adding new entry for client <fd>" right after it
 * connects (nothing else connects to the hub meanwhile), its D from
 * "Client <fd> disconnected.". The bundled daemon drops its own entry when
 * it passes the client, so a missing D is normally harmless; it is not for
 * a client registered by T (the circuit breaker), a policy without R, or a
 * third-party iauth.
 *
 * The bed's multi profile links hub2 (an older fork server) to the hub; the
 * cross-server case runs in the prod graph, so hub2's container is stopped
 * while this file runs (started again at the end), as in
 * bouncer-session-end-devices.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** SNO_AUTH: the IAuth notices (include/client.h). */
const SNO_AUTH = 0x40000;
const HUB2_CONTAINER = 'nefarious3';

const ADDED = /\*\*\* Notice -- Adding new entry for client (-?\d+) /;
const GONE = /\*\*\* Notice -- Client (-?\d+) disconnected\.$/;

/** The text of a server notice. */
const noticeText = (m: IRCMessage): string =>
  m.command === 'NOTICE' ? (m.params[m.params.length - 1] ?? '') : '';

/** An oper on `host`:`port` whose snomask is SNO_AUTH alone. */
async function authOper(host = PRIMARY_SERVER.host, port = PRIMARY_SERVER.port): Promise<RawSocketClient> {
  const op = await createRawSocketClient(host, port);
  const nick = uniqueNick('iaop');
  await op.capLs();
  op.capEnd();
  op.register(nick);
  await op.waitForNumeric('001', 15_000);
  await sleep(300);
  op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await op.waitForNumeric('381', 5000);
  op.send(`MODE ${nick} +s ${SNO_AUTH}`);
  const reply = await op.waitForParsedLine(m => m.command === '008', 5000);
  expect(Number(reply.params[1]), 'setup: the oper hears SNO_AUTH').toBe(SNO_AUTH);
  return op;
}

/** The descriptor iauth was told of first on `op` after line `mark` (C), waiting up to `ms`. */
async function addedFd(op: RawSocketClient, mark: number, ms = 8000): Promise<number> {
  const deadline = Date.now() + ms;
  for (;;) {
    for (const m of op.allParsedLines.slice(mark)) {
      const hit = ADDED.exec(noticeText(m));
      if (hit) return Number(hit[1]);
    }
    if (Date.now() >= deadline)
      throw new Error('setup: no "Adding new entry for client <fd>" notice -- is the hub\'s iauthd-ts running with -v?');
    await sleep(100);
  }
}

/** The descriptors iauth was told are gone (D), in order, on `op` after line `mark`. */
function gone(op: RawSocketClient, mark: number): number[] {
  return op.allParsedLines.slice(mark)
    .map(m => GONE.exec(noticeText(m)))
    .filter((hit): hit is RegExpExecArray => hit !== null)
    .map(hit => Number(hit[1]));
}

/** How many D lines for `fd` `op` heard after `mark`, once `n` arrived or `ms` passed. */
async function goneCount(op: RawSocketClient, mark: number, fd: number, n: number, ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  let count = 0;
  while (Date.now() < deadline) {
    count = gone(op, mark).filter(x => x === fd).length;
    if (count >= n) break;
    await sleep(200);
  }
  return count;
}

/** CHECK's "Session state" for `nick` on `op`'s server, polled until HOLDING or `ms` passed. */
async function heldState(op: RawSocketClient, nick: string, ms = 15_000): Promise<string> {
  const deadline = Date.now() + ms;
  let state = '';
  while (Date.now() < deadline) {
    try {
      const st = await runCheck(op, nick, 8000);
      state = (/Session state:: (.*)$/.exec(st.rawLines.find(l => /Session state::/.test(l)) ?? '')?.[1] ?? '').trim();
    } catch { state = ''; }
    if (state === 'HOLDING') return state;
    await sleep(300);
  }
  return state;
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

/** Wait until `c`'s session reports `n` live connections (up to ~5 s); the last count. */
async function liveCount(c: RawSocketClient, n: number): Promise<number> {
  let live = 0;
  for (let i = 0; i < 10 && live !== n; i++) {
    live = (await bouncerInfo(c))?.live ?? 0;
    if (live !== n) await sleep(500);
  }
  return live;
}

describe('bouncer: a closed user socket tells iauth (<fd> D), a hold and a BX X close included', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: { account: string; password: string }[] = [];
  let hub2Stopped = false;

  const track = (c: RawSocketClient): RawSocketClient => { clients.push(c); return c; };

  async function account(): Promise<{ account: string; password: string }> {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push({ account: acc.account, password: acc.password });
    return { account: acc.account, password: acc.password };
  }

  beforeAll(() => {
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
    if (!hub2Stopped) return;
    try {
      execFileSync('docker', ['start', HUB2_CONTAINER], { encoding: 'utf8' });
    } catch (err) {
      console.warn(`could not start hub2 (${HUB2_CONTAINER}) again: ${(err as Error).message}`);
    }
    await bedWhole();
  }, 300_000);

  afterEach(async () => {
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    await sleep(1000);
    // Leave each account with no session on either server: revive what is
    // held, turn hold off (that ends the session), quit.
    for (const a of accounts) {
      for (const where of [PRIMARY_SERVER, leafAddress()]) {
        try {
          const r = await createSaslBouncerClient(a.account, a.password,
            { host: where.host, port: where.port, nick: uniqueNick('iac') });
          await bouncerDisableHold(r.client);
          r.client.send('QUIT');
          r.client.close();
          await sleep(500);
        } catch { /* best effort */ }
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 120_000);

  // RED before the fix: the hold's close_connection() sent no D. And the
  // held ghost's exit (here a KILL; the hold's expiry is the same exit)
  // sent "-1 D" from exit_client().
  it('a hold tells iauth the primary\'s descriptor is gone; the held ghost\'s own exit sends no "-1 D"', async () => {
    const { account: acct, password } = await account();
    const op = track(await authOper());

    const m0 = op.allParsedLines.length;
    const r = await createSaslBouncerClient(acct, password, { nick: uniqueNick('iah') });
    const p = r.client;
    const X = r.nick;
    const fd = await addedFd(op, m0);
    expect(await bouncerEnableHold(p), 'setup: hold on').toBe(true);
    await sleep(500);

    // The socket drops, no QUIT: the session holds.
    const m1 = op.allParsedLines.length;
    p.close();
    expect(await heldState(op, X), 'setup: the session holds').toBe('HOLDING');
    expect(await goneCount(op, m1, fd, 1, 8000),
      `the hold told iauth that client ${fd} is gone ("${fd} D")`).toBe(1);

    // The held ghost has no socket: its exit tells iauth nothing more.
    const m2 = op.allParsedLines.length;
    op.send(`KILL ${X} :iauth exit test`);
    await sleep(3000);
    expect(await heldState(op, X, 1000), 'setup: the KILL ended the held ghost').not.toBe('HOLDING');
    expect(gone(op, m2), 'the held ghost\'s exit sent no D (never "-1 D")').toEqual([]);
  }, 90_000);

  // GREEN before the fix (the guard): the revive moves the new login's
  // descriptor onto the ghost; it is not closed, so nothing is owed until
  // that socket closes, and then exactly one D -- whichever of
  // exit_client() and close_connection() sends it, never both.
  it('a revive sends no D for the reviving login; its later QUIT sends exactly one', async () => {
    const { account: acct, password } = await account();
    const op = track(await authOper());

    const m0 = op.allParsedLines.length;
    const r = await createSaslBouncerClient(acct, password, { nick: uniqueNick('iar') });
    const X = r.nick;
    const fd1 = await addedFd(op, m0);
    expect(await bouncerEnableHold(r.client), 'setup: hold on').toBe(true);
    await sleep(500);
    const mHold = op.allParsedLines.length;
    r.client.close();
    expect(await heldState(op, X), 'setup: the session holds').toBe('HOLDING');
    // The revive usually gets the same descriptor number back: let the
    // hold's own D (sent since the fix, none before it) arrive before the
    // mark, so it is never read as the revive's.
    await goneCount(op, mHold, fd1, 1, 5000);
    await sleep(500);

    const m1 = op.allParsedLines.length;
    const back = await createSaslBouncerClient(acct, password, { nick: uniqueNick('iab') });
    bouncers.push(back.client);
    expect(back.nick, 'setup: the reconnect revived the held session').toBe(X);
    const fd2 = await addedFd(op, m1);
    await sleep(3000);
    expect(gone(op, m1).filter(x => x === fd2),
      `no D for the reviving login's descriptor ${fd2}: the ghost has it now`).toEqual([]);
    expect(gone(op, m1).filter(x => x < 0), 'no "-1 D" at the revive').toEqual([]);

    // Hold off ends the session (the connection carries on outside it), so
    // the QUIT is a plain exit through exit_client().
    expect(await bouncerDisableHold(back.client), 'setup: hold off').toBe(true);
    await sleep(500);
    const m2 = op.allParsedLines.length;
    back.client.send('QUIT :iauth exit test');
    bouncers.splice(bouncers.indexOf(back.client), 1);
    await goneCount(op, m2, fd2, 1, 8000);
    await sleep(2000);
    expect(gone(op, m2).filter(x => x === fd2).length,
      `the QUIT told iauth once that client ${fd2} is gone`).toBe(1);
    expect(gone(op, m2).filter(x => x < 0), 'no "-1 D" at the QUIT').toEqual([]);
  }, 90_000);

  // RED before the fix: BX X's close of the hub's own device sent no D.
  // The mirror of bouncer-session-end-devices' "an oper's KILL of the
  // primary on the hub ends its device on the leaf": the leaf holds the
  // session, its device is on the hub, and the leaf's oper KILLs the
  // primary; the leaf ends the session and its BX X closes the hub's
  // device (whose ERROR says "Bouncer session ended": BX X's close, not
  // an exit_client()).
  it('BX X\'s close of a device on the hub tells iauth its descriptor is gone', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const { account: acct, password } = await account();
    const { host: leafHost, port: leafPort } = leafAddress();
    const hubOp = track(await authOper());
    const leafOp = track(await authOper(leafHost, leafPort));

    const rp = await createSaslBouncerClient(acct, password, { host: leafHost, port: leafPort, nick: uniqueNick('iax') });
    const p = rp.client;
    bouncers.push(p);
    const X = rp.nick;
    expect(await bouncerEnableHold(p), 'setup: hold on').toBe(true);
    await sleep(500);

    const m1 = hubOp.allParsedLines.length;
    const rd = await createSaslBouncerClient(acct, password, { nick: uniqueNick('iad') });
    const d = rd.client;
    bouncers.push(d);
    const fd = await addedFd(hubOp, m1);
    expect(await liveCount(p, 2), 'setup: the hub device attached to the leaf\'s session (live=2)').toBe(2);
    await sleep(1000);

    const m2 = hubOp.allParsedLines.length;
    const mD = d.allParsedLines.length;
    leafOp.send(`KILL ${X} :iauth exit test`);
    expect(await errorLine(d, mD, 8000),
      'setup: the hub device was closed by BX X ("Bouncer session ended")').toMatch(/Bouncer session ended/);
    bouncers.splice(bouncers.indexOf(d), 1);
    bouncers.splice(bouncers.indexOf(p), 1);
    expect(await goneCount(hubOp, m2, fd, 1, 8000),
      `BX X's close told iauth that client ${fd} is gone ("${fd} D")`).toBe(1);
    await sleep(2000);
    expect(gone(hubOp, m2).filter(x => x === fd).length, `exactly one D for ${fd}`).toBe(1);
    expect(gone(hubOp, m2).filter(x => x < 0), 'no "-1 D"').toEqual([]);
  }, 120_000);
});
