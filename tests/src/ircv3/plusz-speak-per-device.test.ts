/**
 * Hotfix 2 (after W5 Push A): +Z judges a member's own connection when it
 * speaks, and the can-send check no longer kicks.
 *
 * member_can_send_to_channel() (ircd/channel.c) judged +Z by the whole
 * bouncer session: a TLS primary whose session had a plaintext device was
 * "insecure", and the check KICKed it right there ("SSL-only channel
 * (insecure session)") -- the S2S KICK, the channel line, a history row and
 * make_zombie() -- then returned 0. Its callers went on using what the kick
 * freed: m_part read the channel's modes and handed it to joinbuf_join()
 * after a primary alone in its channel had destroyed it; the relays named
 * the channel in their 404; m_quit's walk read the next membership.
 * Reachable in normal use (register row 307): a TLS primary without voice
 * in its own +Z channel, a plaintext device attaches and is correctly kept
 * out of the channel (bouncer invariant #17), and the primary's next PART
 * or PRIVMSG there KICKed it.
 *
 * The rule now (user, 2026-11-06: +Z is judged per device; 2026-11-07: the
 * speak check first, as this hotfix): a member speaks in a +Z channel iff
 * its OWN connection is TLS, and the check has no side effect. A plaintext
 * device that is a member of a +Z channel anyway -- the channel went +Z
 * after the device attached: +Z going on removes no alias membership, and
 * CHMODE_Z_STRICT counts no alias -- is refused by its own connection (the
 * alias branch returned 1 for every alias, and before this fix only the
 * primary's next line, which KICKed the whole session out, ended that).
 * m_join, the D.2 swap and the Net Rider pass still judge +Z by the session
 * (row 307's rest); dropping such a device's membership when +Z goes on is
 * row 307's rest too, so case 3 does not assert what the device hears.
 *
 * Prod graph on the bed: hub `nefarious` (F1), leaf `nefarious2` (F2), stock
 * slot `nefarious-upstream` (L) with X3 behind it. Both fork servers run
 * under valgrind; each case asserts no new memory error on both.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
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
  bouncerInfo,
  isSecondaryServerAvailable,
  ircOper,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HUB_TLS_PORT = 6697;
const LEAF_TLS_PORT = 6698;

type Container = 'nefarious' | 'nefarious2';
interface VgMark { container: Container; log: string; at: number }

/**
 * A mark in `container`'s valgrind log. Warns, and returns null, when the
 * server does not run under valgrind or the log cannot be read -- the
 * caller's memory-error assertion is then vacuous, and says so.
 */
function valgrindMark(container: Container): VgMark | null {
  try {
    const cmd = execFileSync('docker', ['exec', container, 'cat', '/proc/1/cmdline'], { encoding: 'utf8' });
    const arg = cmd.split('\0').find((a) => a.startsWith('--log-file='));
    if (!arg) {
      console.warn(`${container} does not run under valgrind: its memory-error assertion is skipped`);
      return null;
    }
    const log = arg.slice('--log-file='.length);
    const size = execFileSync('docker', ['exec', container, 'stat', '-c', '%s', log], { encoding: 'utf8' });
    return { container, log, at: parseInt(size.trim(), 10) };
  } catch (err) {
    console.warn(`${container}: could not read its valgrind log (${(err as Error).message.split('\n')[0]}): `
      + 'its memory-error assertion is skipped');
    return null;
  }
}

/** The memory errors valgrind wrote since `mark` (invalid reads/writes/frees, jumps, a fatal signal). */
function valgrindErrors(mark: VgMark | null): string[] {
  if (!mark) return [];
  const r = spawnSync(
    'docker',
    [
      'exec', mark.container, 'sh', '-c',
      'tail -c +"$2" "$1" | grep -E -A6 "Invalid (read|write|free)|Jump to the invalid|Process terminating" || true',
      'sh', mark.log, String(mark.at + 1),
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0) {
    // A stopped container (the server aborted) cannot be read: that is a failure, never "no errors".
    return [`could not read ${mark.container}'s valgrind log: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`];
  }
  return (r.stdout ?? '').split('\n').filter((l) => l.trim() !== '');
}

/** A TLS connection (the shared clients speak plain TCP only), logged in with SASL PLAIN when `login` is given. */
interface TlsIrc {
  nick: string;
  send: (l: string) => void;
  lines: () => string[];
  /** The lines from index `from` on that match `re`. */
  since: (from: number, re: RegExp) => string[];
  waitFor: (re: RegExp, from?: number, ms?: number) => Promise<string>;
  close: () => void;
}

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
    send(`USER ${nick} 0 * :plusz tls`);
    await waitFor(/ CAP .* ACK /);
    send('AUTHENTICATE PLAIN');
    await waitFor(/^AUTHENTICATE/);
    send('AUTHENTICATE ' + Buffer.from(`${login.account}\0${login.account}\0${login.password}`).toString('base64'));
    await waitFor(/ 903 /);
    send('CAP END');
  } else {
    send(`NICK ${nick}`);
    send(`USER ${nick} 0 * :plusz tls`);
  }
  const welcome = await waitFor(/ 001 /);
  await sleep(500); // the welcome burst keeps coming after 001
  return {
    nick: welcome.split(' ')[2] ?? nick,
    send,
    lines: () => lines,
    since,
    waitFor,
    close: () => { try { send('QUIT'); sock.end(); } catch { /* gone */ } },
  };
}

/**
 * `c` (op in `chan`, as its creator) sets +Z and then takes its own op off:
 * a member with op or voice speaks before +Z is ever judged, so only an
 * unvoiced member reaches the +Z check (the bug's shape: "a TLS primary
 * without voice in its own +Z channel").
 */
async function plusZThenDeop(c: TlsIrc, chan: string): Promise<void> {
  const from = c.lines().length;
  c.send(`MODE ${chan} +Z`);
  await c.waitFor(new RegExp(` MODE ${reEscape(chan)} \\+Z`, 'i'), from);
  c.send(`MODE ${chan} -o ${c.nick}`);
  await c.waitFor(new RegExp(` MODE ${reEscape(chan)} -o ${reEscape(c.nick)}`, 'i'), from);
}

/** Whether a TLS client answers a PING within 8 s. */
async function tlsAnswers(c: TlsIrc): Promise<boolean> {
  const token = `pz${Date.now()}`;
  const from = c.lines().length;
  c.send(`PING :${token}`);
  try {
    await c.waitFor(new RegExp(` PONG .*${token}`), from, 8000);
    return true;
  } catch {
    return false;
  }
}

/** Whether `op`'s server has `chan` (oper CHECK: 286 for a channel, 292 for none). */
async function channelExists(op: RawSocketClient, chan: string): Promise<boolean> {
  op.clearRawBuffer();
  op.send(`CHECK ${chan}`);
  const line = await op.waitForLine(new RegExp(
    ` 286 \\S+ :Information for channel ${reEscape(chan)}\\s*$| 292 \\S+ :?CHECK ${reEscape(chan)} `, 'i'), 15_000);
  op.clearRawBuffer();
  return / 286 /.test(line);
}

/** The member rows (RPL_CHANUSER 287) of an oper's CHECK `chan`; an alias row is marked `~`. */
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

/** The alias rows ("~nick") of `nick` among CHECK rows. */
function aliasRows(rows: string[], nick: string): string[] {
  return rows.filter((l) => new RegExp(`~${reEscape(nick)} `, 'i').test(l));
}

/** Wait until `who`'s BOUNCER INFO counts `live` connections of its session. */
async function waitLive(who: RawSocketClient, live: number): Promise<void> {
  let n = 0;
  for (let i = 0; i < 20 && n !== live; i++) {
    n = (await bouncerInfo(who))?.live ?? 0;
    if (n !== live) await sleep(500);
  }
  expect(n, `the session counts ${live} live connections`).toBe(live);
}

/** KICK lines of `nick` from `chan` among `lines`. */
function kicksOf(lines: string[], chan: string, nick: string): string[] {
  const re = new RegExp(` KICK ${reEscape(chan)} ${reEscape(nick)}( |$)`, 'i');
  return lines.filter((l) => re.test(l));
}

describe('+Z: a member speaks by its own connection, and the can-send check never kicks', () => {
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
   * A TLS primary P on the hub (hold on) makes its own channel, sets +Z,
   * takes its own op off (op or voice speaks before +Z is judged) and is
   * alone in it. A plaintext device D of the same session attaches on
   * the hub and is kept out of the channel. P PARTs.
   *
   * Before: the PART's can-send check KICKed P, which destroyed the channel
   * (its last member), and m_part went on reading it (valgrind: Invalid
   * read on the hub; with asserts on, an abort). Now: a plain PART with its
   * comment (P may speak, so the comment is kept), no KICK, the channel
   * gone with its last member, no memory error.
   */
  it('a TLS primary alone in its +Z channel, with a plaintext device on the same server, PARTs cleanly', async () => {
    const chan = uniqueChannel('pzp');
    const op = await ircOper();
    clients.push(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);

    const P = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('pzp'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    P.send('BOUNCER SET HOLD on');
    await P.waitFor(/ (NOTE|FAIL) BOUNCER /);
    P.send(`JOIN ${chan}`);
    await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    await plusZThenDeop(P, chan);

    const d = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('pzd') });
    const D = d.client;
    devices.push(D);
    await waitLive(D, 2);
    await sleep(1000);
    expect.soft(D.allLines.some((l) => new RegExp(`Not joining ${reEscape(chan)} `, 'i').test(l)),
      'the plaintext device is told it is not joining the +Z channel').toBe(true);
    const rows = await checkRows(op, chan);
    expect(aliasRows(rows, X), 'the hub files no plaintext device in the +Z channel').toEqual([]);
    expect(rows, 'P is the only member').toHaveLength(1);

    const hubVg = valgrindMark('nefarious');
    const leafVg = valgrindMark('nefarious2');
    const pMark = P.lines().length;
    P.send(`PART ${chan} :pz-part`);
    try {
      await P.waitFor(new RegExp(` (PART|KICK) ${reEscape(chan)}`, 'i'), pMark, 8000);
    } catch { /* asserted below */ }
    await sleep(2000);
    const after = P.lines().slice(pMark);
    expect.soft(kicksOf(after, chan, X), 'P is not KICKed').toEqual([]);
    const parts = after.filter((l) => new RegExp(` PART ${reEscape(chan)}`, 'i').test(l));
    expect.soft(parts, 'P hears its PART once').toHaveLength(1);
    expect.soft(parts[0] ?? '', 'the PART keeps its comment (P may speak there)').toMatch(/pz-part/);
    expect.soft(await tlsAnswers(P), 'the hub still answers P').toBe(true);
    expect.soft(valgrindErrors(hubVg), "the hub's valgrind log has no new memory error").toEqual([]);
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
    const op2 = await ircOper();
    clients.push(op2);
    expect(await channelExists(op2, chan), 'the channel is gone with its last member').toBe(false);
  }, 120_000);

  /**
   * P, TLS on the hub (hold on), unopped in its own +Z channel; O, a TLS client on
   * the leaf, joins it; a plaintext device D of P's session attaches on the
   * leaf and is kept out of the channel on both servers. P speaks there,
   * then PARTs.
   *
   * Before: P's line drew the KICK (the hub counts the leaf's plaintext
   * device in the session) and was never delivered. Now: O hears P's line,
   * nobody is KICKed, D stays out (no alias row on either server; it hears
   * nothing and its own line is refused 404), P's PART is a PART.
   */
  it('a TLS primary with a plaintext device on the leaf speaks in its +Z channel, and a TLS member on the leaf hears it', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const chan = uniqueChannel('pzm');
    const { host: leafHost, port: leafPort } = leafAddress();
    const op = await ircOper();
    clients.push(op);
    const leafOp = (await createLeafOperClient(leafHost, leafPort)) as unknown as RawSocketClient;
    clients.push(leafOp);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);

    const P = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('pzm'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    P.send('BOUNCER SET HOLD on');
    await P.waitFor(/ (NOTE|FAIL) BOUNCER /);
    P.send(`JOIN ${chan}`);
    await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    await plusZThenDeop(P, chan);

    const O = await tlsClient(leafHost, LEAF_TLS_PORT, uniqueNick('pzo'));
    tlsSocks.push(O);
    const oNick = O.nick;
    O.send(`JOIN ${chan}`);
    await O.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    await P.waitFor(new RegExp(`^:${reEscape(oNick)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'));

    const d = await createSaslBouncerClient(acc.account, acc.password,
      { host: leafHost, port: leafPort, nick: uniqueNick('pze') });
    const D = d.client;
    devices.push(D);
    await waitLive(D, 2);
    await sleep(1500);
    expect.soft(D.allLines.some((l) => new RegExp(`Not joining ${reEscape(chan)} `, 'i').test(l)),
      'the plaintext device is told it is not joining the +Z channel').toBe(true);
    expect(aliasRows(await checkRows(op, chan), X), 'the hub files no plaintext device in the +Z channel').toEqual([]);
    expect(aliasRows(await checkRows(leafOp, chan), X), 'nor does the leaf').toEqual([]);

    const hubVg = valgrindMark('nefarious');
    const leafVg = valgrindMark('nefarious2');
    const pMark = P.lines().length;
    const oMark = O.lines().length;
    const dMark = D.allLines.length;
    const text = `pz-line-${Date.now()}`;
    P.send(`PRIVMSG ${chan} :${text}`);
    try {
      await O.waitFor(new RegExp(` PRIVMSG ${reEscape(chan)} :${text}$`), oMark, 8000);
    } catch { /* asserted below */ }
    await sleep(1500);
    expect.soft(O.since(oMark, new RegExp(`^:${reEscape(X)}!\\S+ PRIVMSG ${reEscape(chan)} :${text}$`, 'i')),
      "O, a TLS member on the leaf, hears P's line once").toHaveLength(1);
    expect.soft(kicksOf(P.lines().slice(pMark), chan, X), 'P is not KICKed').toEqual([]);
    expect.soft(kicksOf(O.lines().slice(oMark), chan, X), 'O sees no KICK of P').toEqual([]);
    expect.soft(P.since(pMark, / 404 /), 'P is not refused').toEqual([]);
    expect.soft(D.allLines.slice(dMark).filter((l) => l.includes(text)),
      "the plaintext device, not in the channel, hears nothing of it").toEqual([]);

    // From the device's side: it is not a member, so its own line is refused there.
    const dText = `pz-dev-${Date.now()}`;
    const dMark2 = D.allLines.length;
    D.send(`PRIVMSG ${chan} :${dText}`);
    try {
      await D.waitForLine(new RegExp(` 404 \\S+ ${reEscape(chan)} `, 'i'), 8000);
    } catch { /* asserted below */ }
    await sleep(1000);
    expect.soft(D.allLines.slice(dMark2).filter((l) => / 404 /.test(l)),
      "the plaintext device's line is refused (404)").toHaveLength(1);
    expect.soft(O.since(oMark, new RegExp(dText)), "O hears nothing of the device's line").toEqual([]);
    expect.soft(aliasRows(await checkRows(leafOp, chan), X), 'the leaf still files no plaintext device').toEqual([]);

    const pMark2 = P.lines().length;
    P.send(`PART ${chan} :pz-bye`);
    try {
      await P.waitFor(new RegExp(` (PART|KICK) ${reEscape(chan)}`, 'i'), pMark2, 8000);
    } catch { /* asserted below */ }
    await sleep(1500);
    expect.soft(kicksOf(P.lines().slice(pMark2), chan, X), 'P is not KICKed at its PART').toEqual([]);
    expect.soft(P.since(pMark2, new RegExp(` PART ${reEscape(chan)} :pz-bye`, 'i')),
      'P hears its PART, with its comment').toHaveLength(1);
    expect.soft(O.since(oMark, new RegExp(`^:${reEscape(X)}!\\S+ PART ${reEscape(chan)}`, 'i')),
      "O hears P's PART").toHaveLength(1);
    expect.soft(await tlsAnswers(P), 'the hub still answers P').toBe(true);
    expect.soft(await tlsAnswers(O), 'the leaf still answers O').toBe(true);
    expect.soft(valgrindErrors(hubVg), "the hub's valgrind log has no new memory error").toEqual([]);
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
  }, 150_000);

  /**
   * P, TLS on the hub, and O, a TLS client on the hub, are in a channel
   * without +Z. A plaintext device D of P's session attaches on the hub and
   * is filed in the channel as an alias. P sets +Z (CHMODE_Z_STRICT counts
   * no alias, so it may) and takes its own op off. D speaks there, then P.
   *
   * Before: the alias branch let D speak (O heard D's line, as P's), and
   * P's line KICKed the session out. Now: D's line is refused by its own
   * connection (404) and O hears nothing of it; P's line is delivered and
   * nobody is KICKed.
   */
  it('a plaintext device in a channel that went +Z after it attached does not speak there; its TLS primary does', async () => {
    const chan = uniqueChannel('pza');
    const op = await ircOper();
    clients.push(op);
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);

    const P = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('pza'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    P.send('BOUNCER SET HOLD on');
    await P.waitFor(/ (NOTE|FAIL) BOUNCER /);
    P.send(`JOIN ${chan}`);
    await P.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    const O = await tlsClient(PRIMARY_SERVER.host, HUB_TLS_PORT, uniqueNick('pzq'));
    tlsSocks.push(O);
    const oNick = O.nick;
    O.send(`JOIN ${chan}`);
    await O.waitFor(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'));
    await P.waitFor(new RegExp(`^:${reEscape(oNick)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'));

    const d = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('pzb') });
    const D = d.client;
    devices.push(D);
    await waitLive(D, 2);
    await sleep(1000);
    expect(aliasRows(await checkRows(op, chan), X), 'the hub files the device in the channel (no +Z yet)').toHaveLength(1);

    await plusZThenDeop(P, chan);
    await sleep(500);

    const hubVg = valgrindMark('nefarious');
    const leafVg = valgrindMark('nefarious2');
    const pMark = P.lines().length;
    const oMark = O.lines().length;

    const dText = `pz-dev-${Date.now()}`;
    const dMark = D.allLines.length;
    D.send(`PRIVMSG ${chan} :${dText}`);
    try {
      await D.waitForLine(new RegExp(` 404 \\S+ ${reEscape(chan)} `, 'i'), 6000);
    } catch { /* asserted below */ }
    await sleep(1000);
    expect.soft(D.allLines.slice(dMark).filter((l) => / 404 /.test(l)),
      "the plaintext device's line is refused by its own connection (404)").toHaveLength(1);
    expect.soft(O.since(oMark, new RegExp(dText)), "O hears nothing of the device's line").toEqual([]);

    const text = `pz-line-${Date.now()}`;
    P.send(`PRIVMSG ${chan} :${text}`);
    try {
      await O.waitFor(new RegExp(` PRIVMSG ${reEscape(chan)} :${text}$`), oMark, 8000);
    } catch { /* asserted below */ }
    await sleep(1500);
    expect.soft(O.since(oMark, new RegExp(`^:${reEscape(X)}!\\S+ PRIVMSG ${reEscape(chan)} :${text}$`, 'i')),
      "O hears P's line once").toHaveLength(1);
    expect.soft(kicksOf(P.lines().slice(pMark), chan, X), 'P is not KICKed').toEqual([]);
    expect.soft(kicksOf(O.lines().slice(oMark), chan, X), 'O sees no KICK of P').toEqual([]);
    expect.soft(await tlsAnswers(P), 'the hub still answers P').toBe(true);
    expect.soft(valgrindErrors(hubVg), "the hub's valgrind log has no new memory error").toEqual([]);
    expect.soft(valgrindErrors(leafVg), "the leaf's valgrind log has no new memory error").toEqual([]);
  }, 120_000);
});
