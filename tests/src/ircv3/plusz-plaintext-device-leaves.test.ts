/**
 * PR #321 (refs #165): a session's plaintext device leaves a channel that
 * turns +Z, and comes back when +Z goes.
 *
 * Channel mode +Z lets TLS connections only into a channel.  A bouncer
 * session may have a TLS primary and a plaintext device; the device is a
 * hidden member of the primary's channels (in neither NAMES nor WHO).  With
 * CHMODE_Z_STRICT on, +Z was refused while such a device was inside (974
 * "Mode cannot be set while a member has a non-SSL bouncer connection"), so
 * nobody in the channel could see what held the mode back.
 *
 * Now the mode is set and the device alone leaves: its own server sends it a
 * PART under its nick (the session's: a device has the primary's face) and a
 * NOTICE that says why, and removes its membership; the primary and everybody
 * else see only the MODE.  When +Z goes, by a MODE or by an oper's CLEARMODE,
 * the device is filed again and told by a JOIN of its own, the topic and
 * NAMES, before the MODE line.  CLEARMODE names the mode it cleared by its
 * own letter (-Z; it used to show -t).  A plaintext member the channel can
 * see still holds +Z back under CHMODE_Z_STRICT.
 *
 * The lines are the IRCd's: sslonly_drop_device(), sslonly_restore_devices()
 * and the 'Z' case of mode_parse() in ircd/channel.c, bounce_alias_join_echo()
 * in ircd/bouncer_session.c, do_clearmode() in ircd/m_clearmode.c.
 *
 * The cases need BOUNCER_REQUIRE_TLS FALSE (a plaintext login attaches as a
 * device; the bed's configuration) and CHMODE_Z_STRICT TRUE (the default):
 * each case reads both on every server it uses, sets what differs and puts it
 * back.  Bed graph: hub `nefarious` (plaintext 6667, TLS 6697), leaf
 * `nefarious2`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import tls from 'node:tls';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  uniqueChannel,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  isSecondaryServerAvailable,
  ircOper,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Where = 'hub' | 'leaf';

/** The refusal CHMODE_Z_STRICT gives for a plaintext member the channel can see. */
const STRICT_TEXT = 'Mode cannot be set while non-SSL members are present';

function plainAddr(where: Where): { host: string; port: number } {
  return where === 'hub' ? { host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port } : leafAddress();
}

async function operOn(where: Where): Promise<RawSocketClient> {
  if (where === 'hub') return ircOper();
  const { host, port } = leafAddress();
  return (await createLeafOperClient(host, port)) as unknown as RawSocketClient;
}

interface TlsIrc {
  nick: string;
  send: (l: string) => void;
  lines: () => string[];
  since: (from: number, re: RegExp) => string[];
  waitFor: (re: RegExp, from?: number, ms?: number) => Promise<string>;
  close: () => void;
}

/** A TLS connection to the hub (6697), logged in with SASL PLAIN when `login` is given
 * (the helpers' raw client is plaintext only). */
async function tlsClient(nick: string, login?: { account: string; password: string }): Promise<TlsIrc> {
  const lines: string[] = [];
  let buf = '';
  const sock = tls.connect({ host: PRIMARY_SERVER.host, port: 6697, rejectUnauthorized: false });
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
  const welcome = await waitFor(/^:\S+ 001 \S+ /, 0, 20_000);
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

function marker(): string {
  return `zdl${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Everything the server had to say to `c` so far has arrived: a PING of ours
 * is answered after the lines before it.  Returns the PONG's index in
 * `allLines`, so a caller can look at exactly the lines before it.
 */
async function settled(c: RawSocketClient, ms = 30_000): Promise<number> {
  const tok = marker();
  const from = c.allLines.length;
  c.send(`PING :${tok}`);
  const end = Date.now() + ms;
  for (;;) {
    const all = c.allLines;
    for (let i = from; i < all.length; i++)
      if (/ PONG /.test(all[i]) && all[i].includes(tok)) return i;
    if (Date.now() >= end) throw new Error(`no PONG in ${ms} ms; last: ${JSON.stringify(all.slice(-6))}`);
    await sleep(100);
  }
}

/** The same for a TLS client: the PONG's index in `lines()`. */
async function tlsSettled(c: TlsIrc, ms = 30_000): Promise<number> {
  const tok = marker();
  const from = c.lines().length;
  c.send(`PING :${tok}`);
  await c.waitFor(new RegExp(` PONG .*${tok}`), from, ms);
  return c.lines().findIndex((l, i) => i >= from && / PONG /.test(l) && l.includes(tok));
}

/** The first line of `c` from index `from` on that `re` accepts; throws when none came in `ms`. */
async function rawWait(c: RawSocketClient, from: number, re: RegExp, ms = 15_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const hit = c.allLines.slice(from).find((l) => re.test(l));
    if (hit) return hit;
    if (Date.now() >= end)
      throw new Error(`timed out waiting for ${re}; last: ${JSON.stringify(c.allLines.slice(-6))}`);
    await sleep(100);
  }
}

/** `GET <feature>` from `op`: the value its 284 reports ('' when none came). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  const from = op.allLines.length;
  op.send(`GET ${name}`);
  const line = await rawWait(op, from, new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000).catch(() => '');
  return /: (\S+)\s*$/.exec(line)?.[1] ?? '';
}

/** `SET <feature> <value>` from `op`, then `GET` until it reads `value`; throws otherwise. */
async function setFeature(op: RawSocketClient, name: string, value: string): Promise<void> {
  op.send(`SET ${name} ${value}`);
  for (let i = 0; i < 5; i++) {
    if ((await getFeature(op, name)).toUpperCase() === value.toUpperCase()) return;
    await sleep(1000);
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

/** The member rows (287) of an oper's CHECK `chan`; a session device's row is marked `~`. */
async function checkRows(op: RawSocketClient, chan: string): Promise<string[]> {
  const head = new RegExp(` 286 \\S+ :Information for channel ${reEscape(chan)}\\s*$`, 'i');
  for (let attempt = 0; attempt < 3; attempt++) {
    const m0 = op.allLines.length;
    op.send(`CHECK ${chan}`);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const lines = op.allLines.slice(m0);
      const start = lines.findIndex((l) => head.test(l));
      const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && / 291 /.test(l));
      if (end > 0) return lines.slice(start, end + 1).filter((l) => / 287 /.test(l));
      await sleep(200);
    }
  }
  throw new Error(`CHECK ${chan} unanswered (3 x 15 s)`);
}

/** Ask `op`'s CHECK of `chan` until it shows `want` device rows of `nick` (10 tries); the last rows read. */
async function waitDeviceRows(op: RawSocketClient, chan: string, nick: string, want: number): Promise<string[]> {
  const re = new RegExp(`~${reEscape(nick)} `, 'i');
  let rows: string[] = [];
  for (let i = 0; i < 10; i++) {
    rows = (await checkRows(op, chan)).filter((l) => re.test(l));
    if (rows.length === want) break;
    await sleep(500);
  }
  return rows;
}

/** A MODE line that shows exactly `change` on `chan` (the letter's case counts: -z is another mode). */
function modeLine(chan: string, change: string): RegExp {
  return new RegExp(` MODE ${reEscape(chan)} ${reEscape(change)}\\s*$`);
}

/** A JOIN of `chan`, by anyone. */
function joinOf(chan: string): RegExp {
  return new RegExp(` JOIN :?${reEscape(chan)}(?: |$)`);
}

/** The lines among `lines` in which somebody joins, leaves or is removed from `chan`, its mode
 * changes, or anybody quits. */
function channelEvents(lines: string[], chan: string): string[] {
  const re = new RegExp(` (?:JOIN|PART|KICK|MODE) :?${reEscape(chan)}(?: |$)| QUIT(?: |$)`);
  return lines.filter((l) => re.test(l));
}

/** `c` sends MODE `chan` +Z; the MODE line or the 974 refusal, whichever comes. */
async function tryPlusZ(c: TlsIrc, chan: string): Promise<string> {
  const from = c.lines().length;
  c.send(`MODE ${chan} +Z`);
  return c.waitFor(new RegExp(` MODE ${reEscape(chan)} \\+Z| 974 \\S+ ${reEscape(chan)} Z `), from, 15_000);
}

/** The channel's modes as `c` is told them (324). */
async function chanModes(c: TlsIrc, chan: string): Promise<string> {
  const from = c.lines().length;
  c.send(`MODE ${chan}`);
  const line = await c.waitFor(new RegExp(` 324 \\S+ ${reEscape(chan)} `), from, 15_000);
  return new RegExp(` 324 \\S+ ${reEscape(chan)} (\\S+)`).exec(line)?.[1] ?? '';
}

describe('+Z and a session\'s plaintext device: the device leaves the channel and returns with -Z', () => {
  const tlsSocks: TlsIrc[] = [];
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const accounts: string[] = [];
  /** A setting a case changed on a server and has not put back yet. */
  interface Flip { where: Where; name: string; old: string }
  const unrestored: Flip[] = [];

  /** Put a changed setting back, with `op` when it still answers, else a new oper. */
  async function putBack(f: Flip, op?: RawSocketClient): Promise<void> {
    let o = op;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!o) {
          o = await operOn(f.where);
          clients.push(o);
        }
        await setFeature(o, f.name, f.old);
        const i = unrestored.indexOf(f);
        if (i >= 0) unrestored.splice(i, 1);
        return;
      } catch {
        o = undefined;
      }
    }
    console.warn(`could not put ${f.name} back to ${f.old} on the ${f.where}: do it by hand (SET ${f.name} ${f.old})`);
  }

  /**
   * Run `body` with the two settings the cases stand on -- a plaintext login
   * attaches as a device (BOUNCER_REQUIRE_TLS FALSE), and +Z is refused over
   * a plaintext member the channel can see (CHMODE_Z_STRICT TRUE) -- on each
   * of `servers`, and put back whatever had to be changed.
   */
  async function onTheBed(servers: Where[], body: () => Promise<void>): Promise<void> {
    const want: Array<[string, string]> = [['BOUNCER_REQUIRE_TLS', 'FALSE'], ['CHMODE_Z_STRICT', 'TRUE']];
    const mine: { flip: Flip; op: RawSocketClient }[] = [];
    try {
      for (const where of servers) {
        const op = await operOn(where);
        clients.push(op);
        for (const [name, value] of want) {
          const old = (await getFeature(op, name)).toUpperCase();
          expect(old, `setup: GET ${name} on the ${where} answers`).toMatch(/^(TRUE|FALSE)$/);
          if (old === value) continue;
          const flip: Flip = { where, name, old };
          unrestored.push(flip);
          mine.push({ flip, op });
          await setFeature(op, name, value);
        }
      }
      await body();
    } finally {
      for (const m of mine.reverse()) await putBack(m.flip, m.op);
    }
  }

  afterEach(async () => {
    for (const f of [...unrestored]) await putBack(f);
    for (const t of tlsSocks) t.send('BOUNCER SET HOLD off');
    for (const t of tlsSocks) t.close();
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    tlsSocks.length = 0;
    clients.length = 0;
    await sleep(1000);
    // Leave no session of a case's account behind: the oper's reset ends
    // whatever a failed case left.
    if (accounts.length > 0) {
      try {
        const op = await ircOper();
        for (const a of accounts) {
          for (let i = 0; i < 3; i++) {
            const from = op.allLines.length;
            op.send(`BOUNCER ORESET ${a}`);
            const r = await rawWait(op, from, / (NOTE|FAIL) BOUNCER /, 10_000).catch(() => '');
            if (!/ NOTE BOUNCER SESSION_RESET /.test(r)) break;
            await sleep(500);
          }
        }
        op.send('QUIT');
        op.close();
      } catch (err) {
        console.warn(`could not reset the cases' sessions: ${(err as Error).message}`);
      }
    }
    accounts.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 180_000);

  interface Scene {
    /** An oper on the hub. */
    op: RawSocketClient;
    /** An oper on the device's server (the hub's when the device is there). */
    devOp: RawSocketClient;
    /** The session's primary: TLS, on the hub, the channel's creator and op. */
    P: TlsIrc;
    /** A watcher: TLS, on the hub, not logged in, a plain member. */
    W: TlsIrc;
    /** The session's plaintext device, on the hub or the leaf. */
    D: RawSocketClient;
    /** The session's nick: the primary's and, a device having its face, the device's. */
    X: string;
    chan: string;
    topic: string;
  }

  /**
   * P logs in on TLS, makes the channel and sets a topic; W joins; D logs in
   * to P's account in plaintext on `deviceOn` and is filed in the channel as
   * P's device (hidden: a `~` row of an oper's CHECK).
   */
  async function scene(deviceOn: Where): Promise<Scene> {
    const chan = uniqueChannel('zdl');
    const topic = `tls only ${marker()}`;
    const op = await ircOper();
    clients.push(op);
    let devOp = op;
    if (deviceOn === 'leaf') {
      devOp = await operOn('leaf');
      clients.push(devOp);
    }
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push(acc.account);

    const P = await tlsClient(uniqueNick('zdp'), acc);
    tlsSocks.push(P);
    const X = P.nick;
    const m = P.lines().length;
    P.send('BOUNCER SET HOLD on');
    await P.waitFor(/ (NOTE|FAIL) BOUNCER /, m);
    P.send(`JOIN ${chan}`);
    await P.waitFor(joinOf(chan), m);
    P.send(`TOPIC ${chan} :${topic}`);
    await P.waitFor(new RegExp(` TOPIC ${reEscape(chan)} :${reEscape(topic)}$`), m);
    const W = await tlsClient(uniqueNick('zdw'));
    tlsSocks.push(W);
    W.send(`JOIN ${chan}`);
    await W.waitFor(joinOf(chan));

    const { host, port } = plainAddr(deviceOn);
    const d = await createSaslBouncerClient(acc.account, acc.password, { host, port, nick: uniqueNick('zdd') });
    const D = d.client;
    clients.push(D);
    expect(d.nick, 'setup: the plaintext login is a device of the session (it has its nick)').toBe(X);
    await rawWait(D, 0, joinOf(chan));
    expect(await waitDeviceRows(devOp, chan, X, 1), 'setup: the device\'s server files it in the channel')
      .toHaveLength(1);
    if (deviceOn === 'leaf')
      expect(await waitDeviceRows(op, chan, X, 1), 'setup: the hub mirrors the leaf\'s device').toHaveLength(1);
    await settled(D);
    return { op, devOp, P, W, D, X, chan, topic };
  }

  /** The PART the device's server sends it when +Z takes it out. */
  function devicePart(s: Scene): RegExp {
    return new RegExp(`^:${reEscape(s.X)}!\\S+ PART ${reEscape(s.chan)} :Channel requires TLS \\(\\+Z\\)$`);
  }

  /** The NOTICE that follows it. */
  function deviceNotice(s: Scene): RegExp {
    return new RegExp(`^:\\S+ NOTICE ${reEscape(s.X)} :Left ${reEscape(s.chan)} (?:—|�+) channel now requires TLS `
      + '\\(\\+Z\\) but your connection is plaintext\\. Reconnect with TLS to join\\.$');
  }

  /** P sets +Z and the device has been taken out (setup for the cases about what follows). */
  async function takeOut(s: Scene): Promise<void> {
    const dm = s.D.allLines.length;
    expect(await tryPlusZ(s.P, s.chan), 'setup: +Z is set over the hidden device').toMatch(modeLine(s.chan, '+Z'));
    await rawWait(s.D, dm, devicePart(s));
    await settled(s.D);
  }

  /**
   * The device is back in the channel: since line `dm` it got one JOIN under
   * its nick, then the topic (332), NAMES (353, 366), and only then the MODE
   * line that shows -Z; nothing else happened to it in the channel.
   */
  async function expectDeviceBack(s: Scene, dm: number): Promise<void> {
    await rawWait(s.D, dm, modeLine(s.chan, '-Z'));
    const end = await settled(s.D);
    const win = s.D.allLines.slice(dm, end);
    const chan = reEscape(s.chan);
    const join = new RegExp(`^:${reEscape(s.X)}!\\S+ JOIN :?${chan}$`);
    const at = (re: RegExp): number => win.findIndex((l) => re.test(l));
    const iJoin = at(join);
    const iTopic = at(new RegExp(` 332 \\S+ ${chan} :${reEscape(s.topic)}$`));
    const iNames = at(new RegExp(` 353 \\S+ \\S ${chan} :`));
    const iEnd = at(new RegExp(` 366 \\S+ ${chan} `));
    const iMode = at(modeLine(s.chan, '-Z'));
    const where = `JOIN ${iJoin}, topic ${iTopic}, NAMES ${iNames}..${iEnd}, MODE ${iMode}`;
    expect([iJoin, iTopic, iNames, iEnd, iMode].every((i) => i >= 0),
      `the device got a JOIN, the topic, NAMES and the MODE (${where}; -1 = missing) in ${JSON.stringify(win)}`)
      .toBe(true);
    expect(iJoin < iTopic && iTopic < iNames && iNames < iEnd && iEnd < iMode, `in that order: ${where}`).toBe(true);
    expect(channelEvents(win, s.chan), 'one JOIN and the MODE, nothing else in the channel')
      .toEqual([expect.stringMatching(join), expect.stringMatching(modeLine(s.chan, '-Z'))]);
    const names = win.filter((l) => new RegExp(` 353 \\S+ \\S ${chan} :`).test(l))
      .flatMap((l) => l.slice(l.indexOf(' :') + 2).split(' ').filter(Boolean))
      .map((n) => n.replace(/^[~&@%+]+/, ''))
      .sort();
    expect(names, 'its NAMES lists the channel\'s members').toEqual([s.X, s.W.nick].sort());
  }

  /**
   * +Z with a hidden plaintext device inside.  The mode is set; the device
   * gets a PART under its nick and the NOTICE, and no MODE (it is out before
   * the mode is shown); the primary and the watcher see the MODE and nothing
   * else -- no PART, no QUIT; the device's hidden membership is gone and the
   * channel's NAMES is as it was.
   *
   * Before the change P's MODE was refused: 974 "Mode cannot be set while a
   * member has a non-SSL bouncer connection".
   */
  it('MODE +Z with a plaintext device inside: the mode is set, the device alone is told PART and why, the others see only the MODE', async () => {
    await onTheBed(['hub'], async () => {
      const s = await scene('hub');
      const pm = s.P.lines().length;
      const wm = s.W.lines().length;
      const dm = s.D.allLines.length;

      const set = await tryPlusZ(s.P, s.chan);
      expect(set, '+Z is set: the hidden device does not hold it back').toMatch(modeLine(s.chan, '+Z'));

      await rawWait(s.D, dm, devicePart(s));
      await rawWait(s.D, dm, deviceNotice(s));
      const dEnd = await settled(s.D);
      const dWin = s.D.allLines.slice(dm, dEnd);
      expect(channelEvents(dWin, s.chan), 'the device is told one PART under its nick, and no MODE')
        .toEqual([expect.stringMatching(devicePart(s))]);
      expect(dWin.filter((l) => / NOTICE /.test(l) && l.includes(s.chan)), 'and why, once')
        .toEqual([expect.stringMatching(deviceNotice(s))]);

      const pEnd = await tlsSettled(s.P);
      expect(channelEvents(s.P.lines().slice(pm, pEnd), s.chan), 'the primary sees only the MODE')
        .toEqual([expect.stringMatching(modeLine(s.chan, '+Z'))]);
      const wEnd = await tlsSettled(s.W);
      expect(channelEvents(s.W.lines().slice(wm, wEnd), s.chan), 'the watcher sees only the MODE')
        .toEqual([expect.stringMatching(modeLine(s.chan, '+Z'))]);

      expect(await chanModes(s.W, s.chan), 'the channel is +Z').toMatch(/Z/);
      expect(await waitDeviceRows(s.op, s.chan, s.X, 0), 'the device is no longer filed in the channel').toEqual([]);
    });
  }, 150_000);

  /**
   * -Z after that.  The device is filed again and told: a JOIN of its own,
   * the topic and NAMES, and then the MODE line; the primary and the watcher
   * see only the MODE (the device's JOIN is shown to nobody else).
   *
   * Before the change the +Z this starts from was refused (974).
   */
  it('MODE -Z: the device gets a JOIN, then the topic and NAMES, then the MODE; the others see no JOIN', async () => {
    await onTheBed(['hub'], async () => {
      const s = await scene('hub');
      await takeOut(s);
      const pm = s.P.lines().length;
      const wm = s.W.lines().length;
      const dm = s.D.allLines.length;

      s.P.send(`MODE ${s.chan} -Z`);
      await s.P.waitFor(modeLine(s.chan, '-Z'), pm, 15_000);
      await expectDeviceBack(s, dm);

      const pEnd = await tlsSettled(s.P);
      expect(channelEvents(s.P.lines().slice(pm, pEnd), s.chan), 'the primary sees only the MODE')
        .toEqual([expect.stringMatching(modeLine(s.chan, '-Z'))]);
      const wEnd = await tlsSettled(s.W);
      expect(channelEvents(s.W.lines().slice(wm, wEnd), s.chan), 'the watcher sees only the MODE, no JOIN')
        .toEqual([expect.stringMatching(modeLine(s.chan, '-Z'))]);
      expect(await chanModes(s.W, s.chan), 'the channel is no longer +Z').not.toMatch(/Z/);
      expect(await waitDeviceRows(s.op, s.chan, s.X, 1), 'the device is filed in the channel again').toHaveLength(1);
    });
  }, 150_000);

  /**
   * +Z taken off by an oper's CLEARMODE <channel> Z, which does not go
   * through the MODE code.  The device returns the same way, and the MODE
   * line the channel is shown names the mode: -Z.
   *
   * Before the change the line said -t (the extended mode's bit was read as
   * an ordinary mode's), and the +Z this starts from was refused (974).
   */
  it('CLEARMODE Z by an oper: the device returns the same way, and the channel is shown MODE -Z', async () => {
    await onTheBed(['hub'], async () => {
      const s = await scene('hub');
      await takeOut(s);
      const wm = s.W.lines().length;
      const dm = s.D.allLines.length;

      s.op.send(`CLEARMODE ${s.chan} Z`);
      const shown = await s.W.waitFor(new RegExp(` MODE ${reEscape(s.chan)} [-+]`), wm, 15_000);
      expect(shown, 'the channel is told which mode went, by its own letter').toMatch(modeLine(s.chan, '-Z'));
      await expectDeviceBack(s, dm);

      const wEnd = await tlsSettled(s.W);
      expect(channelEvents(s.W.lines().slice(wm, wEnd), s.chan), 'the watcher sees that one MODE, no JOIN')
        .toEqual([expect.stringMatching(modeLine(s.chan, '-Z'))]);
      expect(await chanModes(s.W, s.chan), 'the channel is no longer +Z').not.toMatch(/Z/);
      expect(await waitDeviceRows(s.op, s.chan, s.X, 1), 'the device is filed in the channel again').toHaveLength(1);
    });
  }, 150_000);

  /**
   * While it is out, the device is no member: a line the watcher says in the
   * channel reaches the primary and not the device, and the device's own
   * line there reaches nobody (it is answered 404).  After -Z a line the
   * watcher says reaches it again, and its own line reaches the watcher
   * under the session's nick.
   *
   * Before the change the +Z this starts from was refused (974).
   */
  it('while out, the device hears nothing of the channel and cannot speak there; after -Z it hears and speaks again', async () => {
    await onTheBed(['hub'], async () => {
      const s = await scene('hub');
      const chan = reEscape(s.chan);
      await takeOut(s);

      // Said by the watcher while +Z is set: the primary hears it, the device does not.
      const heard = `while-${marker()}`;
      let pm = s.P.lines().length;
      let dm = s.D.allLines.length;
      s.W.send(`PRIVMSG ${s.chan} :${heard}`);
      await s.P.waitFor(new RegExp(` PRIVMSG ${chan} :${heard}$`), pm, 15_000);
      let dEnd = await settled(s.D);
      expect(s.D.allLines.slice(dm, dEnd).filter((l) => l.includes(heard)),
        'a line said in the channel while the device is out does not reach it').toEqual([]);

      // Said by the device: it is refused, and the watcher hears only what the primary says after it.
      const said = `dev-${marker()}`;
      const after = `prim-${marker()}`;
      const wm = s.W.lines().length;
      dm = s.D.allLines.length;
      s.D.send(`PRIVMSG ${s.chan} :${said}`);
      dEnd = await settled(s.D);
      expect.soft(s.D.allLines.slice(dm, dEnd).filter((l) => new RegExp(` 404 \\S+ ${chan} `).test(l)),
        'the device is told it cannot send there (404)').toHaveLength(1);
      s.P.send(`PRIVMSG ${s.chan} :${after}`);
      await s.W.waitFor(new RegExp(` PRIVMSG ${chan} :${after}$`), wm, 15_000);
      expect(s.W.since(wm, new RegExp(reEscape(said))), 'the device\'s line reached nobody').toEqual([]);

      // -Z: the device is a member again.
      pm = s.P.lines().length;
      dm = s.D.allLines.length;
      s.P.send(`MODE ${s.chan} -Z`);
      await s.P.waitFor(modeLine(s.chan, '-Z'), pm, 15_000);
      await rawWait(s.D, dm, modeLine(s.chan, '-Z'));
      const again = `after-${marker()}`;
      dm = s.D.allLines.length;
      s.W.send(`PRIVMSG ${s.chan} :${again}`);
      await rawWait(s.D, dm, new RegExp(`^:${reEscape(s.W.nick)}!\\S+ PRIVMSG ${chan} :${again}$`));
      const back = `devback-${marker()}`;
      const wm2 = s.W.lines().length;
      s.D.send(`PRIVMSG ${s.chan} :${back}`);
      await s.W.waitFor(new RegExp(`^:${reEscape(s.X)}!\\S+ PRIVMSG ${chan} :${back}$`), wm2, 15_000);
    });
  }, 150_000);

  /**
   * The device on another server than the one the mode is set on.  Each
   * server acts on the memberships it holds when it applies the mode, and
   * nothing about the device goes over the link: the leaf tells its device
   * (PART and NOTICE, then at -Z the JOIN, topic, NAMES and MODE), the hub
   * drops and files its copy of it silently, and the hub's members see only
   * the MODE lines.
   *
   * Before the change P's MODE +Z was refused on the hub (974).
   */
  it('the device on the leaf, the mode set on the hub: the leaf tells its device at +Z and at -Z, and both servers file it alike', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf (the linked profile)');
      ctx.skip();
    }
    await onTheBed(['hub', 'leaf'], async () => {
      const s = await scene('leaf');
      let wm = s.W.lines().length;
      let dm = s.D.allLines.length;

      expect(await tryPlusZ(s.P, s.chan), '+Z is set on the hub').toMatch(modeLine(s.chan, '+Z'));
      await rawWait(s.D, dm, devicePart(s));
      await rawWait(s.D, dm, deviceNotice(s));
      const dEnd = await settled(s.D);
      expect(channelEvents(s.D.allLines.slice(dm, dEnd), s.chan), 'the leaf tells its device one PART, and no MODE')
        .toEqual([expect.stringMatching(devicePart(s))]);
      expect(await waitDeviceRows(s.devOp, s.chan, s.X, 0), 'the leaf no longer files the device').toEqual([]);
      expect(await waitDeviceRows(s.op, s.chan, s.X, 0), 'nor does the hub').toEqual([]);
      let wEnd = await tlsSettled(s.W);
      expect(channelEvents(s.W.lines().slice(wm, wEnd), s.chan), 'the watcher on the hub sees only the MODE')
        .toEqual([expect.stringMatching(modeLine(s.chan, '+Z'))]);

      wm = s.W.lines().length;
      dm = s.D.allLines.length;
      const pm = s.P.lines().length;
      s.P.send(`MODE ${s.chan} -Z`);
      await s.P.waitFor(modeLine(s.chan, '-Z'), pm, 15_000);
      await expectDeviceBack(s, dm);
      expect(await waitDeviceRows(s.devOp, s.chan, s.X, 1), 'the leaf files the device again').toHaveLength(1);
      expect(await waitDeviceRows(s.op, s.chan, s.X, 1), 'and so does the hub').toHaveLength(1);
      wEnd = await tlsSettled(s.W);
      expect(channelEvents(s.W.lines().slice(wm, wEnd), s.chan), 'the watcher on the hub sees only the MODE, no JOIN')
        .toEqual([expect.stringMatching(modeLine(s.chan, '-Z'))]);
    });
  }, 180_000);

  /**
   * CHMODE_Z_STRICT still stands for a plaintext member the channel can see:
   * U, an ordinary plaintext user with no session, is in the channel, and
   * O's +Z is refused with the members' text; once U has left, +Z goes on.
   *
   * The same on the build before the change: this pins that only the hidden
   * device stopped holding the mode back.
   */
  it('CHMODE_Z_STRICT: +Z over a plaintext member the channel can see is still refused (974)', async () => {
    await onTheBed(['hub'], async () => {
      const chan = uniqueChannel('zds');
      const O = await tlsClient(uniqueNick('zdo'));
      tlsSocks.push(O);
      O.send(`JOIN ${chan}`);
      await O.waitFor(joinOf(chan));
      const U = await createRawSocketClient();
      clients.push(U);
      await U.capLs();
      U.capEnd();
      const u = uniqueNick('zdu');
      U.register(u);
      await U.waitForNumeric('001', 20_000);
      const om = O.lines().length;
      U.send(`JOIN ${chan}`);
      await O.waitFor(new RegExp(`^:${reEscape(u)}!\\S+ JOIN :?${reEscape(chan)}`), om, 15_000);

      const refused = await tryPlusZ(O, chan);
      expect(refused, '+Z is refused while a plaintext member is in the channel')
        .toMatch(new RegExp(`^:\\S+ 974 ${reEscape(O.nick)} ${reEscape(chan)} Z :${reEscape(STRICT_TEXT)}$`));
      expect(await chanModes(O, chan), 'and the channel is not +Z').not.toMatch(/Z/);

      const om2 = O.lines().length;
      U.send(`PART ${chan}`);
      await O.waitFor(new RegExp(`^:${reEscape(u)}!\\S+ PART :?${reEscape(chan)}`), om2, 15_000);
      expect(await tryPlusZ(O, chan), '+Z goes on once that member has left').toMatch(modeLine(chan, '+Z'));
    });
  }, 120_000);
});
