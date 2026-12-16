/**
 * +Z, CHMODE_Z_STRICT and a session's plaintext device.
 *
 * CHMODE_Z_STRICT (the bed runs it at its default, TRUE) refuses +Z from a
 * local user while a non-TLS user is in the channel.  For a while (#162) it
 * also refused +Z over a plaintext bouncer device, which no member can see
 * (a device is hidden from NAMES and WHO): "Mode cannot be set while a
 * member has a non-SSL bouncer connection" (974).  That refusal is gone
 * (#321).  +Z is judged per connection now: the mode goes on, and it takes
 * the plaintext device out of the channel on every server (its hidden
 * membership is dropped; the device is told by a PART under its nick), while
 * the TLS primary and everyone else stay.  A plaintext member the channel
 * can see still blocks a strict +Z; plusz-plaintext-device-leaves.test.ts
 * has that case and what the device is told, line by line.
 *
 * Cases 1 and 2 here keep the #162 worlds and pin the new answer by what an
 * oper's CHECK shows: the device's row is there before +Z and gone after.
 * Case 3 is the device that attaches after +Z: it is kept out, and the
 * primary, judged by its own TLS connection, can leave and come back
 * (the JOIN check judged the whole session before, and answered 469).
 *
 * Prod graph on the bed: hub `nefarious` (F1), leaf `nefarious2` (F2).
 */
import { describe, it, expect, afterEach } from 'vitest';
import tls from 'node:tls';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  uniqueChannel,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerDisableHold,
  isSecondaryServerAvailable,
  ircOper,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HUB_TLS_PORT = 6697;
const LEAF_TLS_PORT = 6698;

interface TlsIrc {
  nick: string;
  send: (l: string) => void;
  lines: () => string[];
  since: (from: number, re: RegExp) => string[];
  waitFor: (re: RegExp, from?: number, ms?: number) => Promise<string>;
  close: () => void;
}

/** A TLS connection, logged in with SASL PLAIN when `login` is given (as plusz-speak-per-device.test.ts). */
async function tlsClient(host: string, port: number, nick: string,
  login?: { account: string; password: string }): Promise<TlsIrc> {
  const lines: string[] = [];
  let buf = '';
  const sock = tls.connect({ host, port, rejectUnauthorized: false });
  const send = (l: string): void => { if (!sock.destroyed) sock.write(l + '\r\n'); };
  sock.on('data', (d) => {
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
  const since = (from: number, re: RegExp): string[] => lines.slice(from).filter((l) => re.test(l));
  const waitFor = async (re: RegExp, from = 0, ms = 15_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = lines.slice(from).find((l) => re.test(l));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; last: ${JSON.stringify(lines.slice(-6))}`);
  };
  if (login) {
    send('CAP REQ :sasl');
    send(`NICK ${nick}`);
    send(`USER ${nick} 0 * :zstrict tls`);
    await waitFor(/ CAP .* ACK /);
    send('AUTHENTICATE PLAIN');
    await waitFor(/^AUTHENTICATE/);
    send('AUTHENTICATE ' + Buffer.from(`${login.account}\0${login.account}\0${login.password}`).toString('base64'));
    await waitFor(/ 903 /);
    send('CAP END');
  } else {
    send(`NICK ${nick}`);
    send(`USER ${nick} 0 * :zstrict tls`);
  }
  const welcome = await waitFor(/ 001 /);
  await sleep(500);
  return {
    nick: welcome.split(' ')[2] ?? nick,
    send,
    lines: () => lines,
    since,
    waitFor,
    close: () => { try { send('QUIT'); sock.end(); } catch { /* gone */ } },
  };
}

/** The member rows (287) of an oper's CHECK `chan`; an alias row is marked `~`. */
async function checkRows(op: RawSocketClient, chan: string): Promise<string[]> {
  const head = new RegExp(` 286 \\S+ :Information for channel ${reEscape(chan)}\\s*$`, 'i');
  for (let attempt = 0; attempt < 3; attempt++) {
    op.clearRawBuffer();
    const m0 = op.allLines.length;
    op.send(`CHECK ${chan}`);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const lines = op.allLines.slice(m0);
      const start = lines.findIndex((l) => head.test(l));
      const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && / 291 /.test(l));
      if (end > 0) {
        op.clearRawBuffer();
        return lines.slice(start, end + 1).filter((l) => / 287 /.test(l));
      }
      await sleep(200);
    }
  }
  throw new Error(`CHECK ${chan} unanswered (3 x 15 s)`);
}

function aliasRows(rows: string[], nick: string): string[] {
  return rows.filter((l) => new RegExp(`~${reEscape(nick)} `, 'i').test(l));
}

/** Wait until `op`'s CHECK of `chan` shows `want` alias rows of `nick`. */
async function waitAliasRows(op: RawSocketClient, chan: string, nick: string, want: number): Promise<string[]> {
  let rows: string[] = [];
  for (let i = 0; i < 20; i++) {
    rows = aliasRows(await checkRows(op, chan), nick);
    if (rows.length === want) break;
    await sleep(500);
  }
  return rows;
}

/** `c` sends MODE `chan` +Z; returns the MODE echo or the 974 refusal, whichever comes. */
async function tryPlusZ(c: TlsIrc, chan: string): Promise<string> {
  const from = c.lines().length;
  c.send(`MODE ${chan} +Z`);
  return c.waitFor(new RegExp(` MODE ${reEscape(chan)} \\+Z| 974 \\S+ ${reEscape(chan)} Z `, 'i'), from, 10_000);
}

describe('+Z over a plaintext bouncer device: the mode goes on and the device leaves', () => {
  const tlsSocks: TlsIrc[] = [];
  const clients: RawSocketClient[] = [];
  const devices: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const t of tlsSocks) t.send('BOUNCER SET HOLD off');
    for (const d of devices) {
      try { await bouncerDisableHold(d); } catch { /* gone */ }
    }
    for (const t of tlsSocks) t.close();
    for (const c of [...devices, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    tlsSocks.length = 0;
    devices.length = 0;
    clients.length = 0;
    await sleep(1000);
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 60_000);

  /**
   * Same server.  O (TLS, the channel's creator and op) and P (TLS, logged
   * in) on the hub; P's plaintext device D attaches on the hub and is filed
   * in the channel as an alias.  O's +Z goes on (every member the channel
   * can see is TLS) and the device's row is gone; P is still a member and
   * still speaks there.  Before #321 the MODE was answered 974.
   */
  it('same server: +Z goes on over a plaintext device, and the device leaves the channel', async () => {
    const chan = uniqueChannel('zsa');
    const op = await ircOper();
    clients.push(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);

    const O = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('zso'));
    tlsSocks.push(O);
    O.send(`JOIN ${chan}`);
    await O.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    const P = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('zsp'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    P.send(`JOIN ${chan}`);
    await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));

    const d = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('zsd') });
    const D = d.client;
    devices.push(D);
    expect(await waitAliasRows(op, chan, X, 1), 'the hub files the plaintext device in the channel').toHaveLength(1);

    const dMark = D.allLines.length;
    const pMark = P.lines().length;
    const set = await tryPlusZ(O, chan);
    expect(set, '+Z goes on over the hidden plaintext device').toMatch(new RegExp(` MODE ${reEscape(chan)} \\+Z`, 'i'));
    expect(await waitAliasRows(op, chan, X, 0), '+Z took the plaintext device out of the channel').toHaveLength(0);
    await D.waitForLine(new RegExp(`^(@\\S+ )?:${reEscape(X)}!\\S+ PART :?${reEscape(chan)}`, 'i'), 8000);
    expect(D.allLines.slice(dMark).filter((l) => new RegExp(` PART :?${reEscape(chan)}`, 'i').test(l)),
      'the device is told once that it left').toHaveLength(1);

    // The primary stays: it speaks and the op hears it; nothing took it out.
    const oMark = O.lines().length;
    const text = `zs-line-${Date.now()}`;
    P.send(`PRIVMSG ${chan} :${text}`);
    await O.waitFor(new RegExp(` PRIVMSG ${reEscape(chan)} :${text}$`), oMark, 8000);
    expect(P.since(pMark, new RegExp(` (PART|KICK) :?${reEscape(chan)}`, 'i')), 'the TLS primary is not taken out').toEqual([]);
  }, 120_000);

  /**
   * Across servers, through the mirror.  P (TLS) and its plaintext device D
   * on the leaf; O (TLS, op) on the hub.  The hub learns D by BX C (FLAG_SSL
   * off in its umodes) and mirrors it into the channel.  O's +Z on the hub
   * goes on; the hub drops its mirror of the device and the leaf, where the
   * device is, drops the membership and tells it.  Before #321 the MODE was
   * answered 974 on the hub.
   */
  it('cross-server: +Z set here takes another server\'s plaintext device out, on both servers', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('zsm');
    const { host: leafHost, port: leafPort } = leafAddress();
    const op = await ircOper();
    clients.push(op);
    const leafOp = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);

    const O = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('zmo'));
    tlsSocks.push(O);
    O.send(`JOIN ${chan}`);
    await O.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    const P = await tlsClient(leafHost, LEAF_TLS_PORT, uniqueNick('zmp'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    P.send(`JOIN ${chan}`);
    await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    await O.waitFor(new RegExp(`^:${reEscape(X)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'));

    const d = await createSaslBouncerClient(acc.account, acc.password,
      { host: leafHost, port: leafPort, nick: uniqueNick('zmd') });
    const D = d.client;
    devices.push(D);
    expect(await waitAliasRows(leafOp, chan, X, 1), 'the leaf files its device').toHaveLength(1);
    expect(await waitAliasRows(op, chan, X, 1), 'the hub mirrors the leaf\'s device').toHaveLength(1);

    const dMark = D.allLines.length;
    const set = await tryPlusZ(O, chan);
    expect(set, '+Z on the hub goes on over the mirrored plaintext device')
      .toMatch(new RegExp(` MODE ${reEscape(chan)} \\+Z`, 'i'));
    expect(await waitAliasRows(op, chan, X, 0), 'the hub drops its mirror of the device').toHaveLength(0);
    expect(await waitAliasRows(leafOp, chan, X, 0), 'the leaf takes its device out').toHaveLength(0);
    await D.waitForLine(new RegExp(`^(@\\S+ )?:${reEscape(X)}!\\S+ PART :?${reEscape(chan)}`, 'i'), 8000);
    expect(D.allLines.slice(dMark).filter((l) => new RegExp(` PART :?${reEscape(chan)}`, 'i').test(l)),
      'the leaf tells its device once that it left').toHaveLength(1);
  }, 150_000);

  /**
   * Attach after +Z (the rest of #159, tracked as #165).  O sets +Z with
   * only TLS members; P's plaintext device D then attaches and is kept out
   * ("Not joining"); P keeps speaking there and is not KICKed (the per-device
   * speak rule).  The JOIN check judges P's own connection too (#165, closed
   * by #321): P PARTs and JOINs back while D is attached.  It judged the
   * whole session before, and answered 469 (ERR_SSLONLYCHAN).
   */
  it('attach after +Z: the device is kept out, the primary is not kicked and can leave and rejoin', async () => {
    const chan = uniqueChannel('zsk');
    const op = await ircOper();
    clients.push(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);

    const O = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('zko'));
    tlsSocks.push(O);
    O.send(`JOIN ${chan}`);
    await O.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    const P = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('zkp'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    P.send('BOUNCER SET HOLD on');
    await P.waitFor(/ (NOTE|FAIL) BOUNCER /);
    P.send(`JOIN ${chan}`);
    await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    expect(await tryPlusZ(O, chan), 'only TLS members: +Z goes on')
      .toMatch(new RegExp(` MODE ${reEscape(chan)} \\+Z`, 'i'));

    const d = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('zkd') });
    const D = d.client;
    devices.push(D);
    await sleep(1500);
    expect.soft(D.allLines.some((l) => new RegExp(`Not joining ${reEscape(chan)} `, 'i').test(l)),
      'the plaintext device is told it is not joining the +Z channel').toBe(true);
    expect(aliasRows(await checkRows(op, chan), X), 'no plaintext device is filed in the +Z channel').toEqual([]);

    const pMark = P.lines().length;
    const oMark = O.lines().length;
    const text = `zk-line-${Date.now()}`;
    P.send(`PRIVMSG ${chan} :${text}`);
    await O.waitFor(new RegExp(` PRIVMSG ${reEscape(chan)} :${text}$`), oMark, 8000);
    await sleep(1000);
    expect.soft(P.since(pMark, new RegExp(` KICK ${reEscape(chan)} ${reEscape(X)}( |$)`, 'i')),
      'P is not KICKed').toEqual([]);

    P.send(`PART ${chan}`);
    await P.waitFor(new RegExp(` PART :?${reEscape(chan)}`, 'i'), pMark);
    const jMark = P.lines().length;
    P.send(`JOIN ${chan}`);
    const answer = await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}| 469 \\S+ ${reEscape(chan)} `, 'i'), jMark, 8000);
    expect(answer, 'the TLS primary rejoins while its plaintext device is attached: +Z judges its own connection')
      .toMatch(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    expect(aliasRows(await checkRows(op, chan), X), 'the plaintext device is still not filed in the +Z channel').toEqual([]);
  }, 120_000);
});
