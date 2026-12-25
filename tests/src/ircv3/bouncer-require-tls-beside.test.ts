/**
 * PR #321 (refs #308): BOUNCER_REQUIRE_TLS keeps a plaintext login beside the
 * account's bouncer session; it no longer refuses the login.
 *
 * With BOUNCER_REQUIRE_TLS TRUE a bouncer session takes TLS connections only.
 * A plaintext login of the account used to be turned away at registration when
 * the session was live (ERROR "Account already has an active session on this
 * network"), was handed the session when it was held on that server, and made
 * a session of its own when the account had none.  Now it goes into no
 * session and makes none, and it is not refused: it registers as an ordinary
 * user under the nick it asked for, beside the session, and is told why once
 * (NOTE BOUNCER TLS_REQUIRED, inside the registration line's labeled batch
 * when there is one).  It is no device of the session: it is in none of the
 * session's channels, and where it joins one the session is in, it is a
 * second member there.
 *
 * What a plaintext login is refused is turning hold on (BOUNCER SET HOLD on,
 * MODE +b, PERSISTENCE SET ON: TLS_REQUIRED), with a session or without: it
 * would put the plaintext connection into a session, or make one.  It keeps
 * the account's other bouncer commands, also beside a session (decided
 * 2026-12-16; a build that refused them all was made and not shipped):
 * PERSISTENCE STATUS and BOUNCER INFO answer it.  A client that is not
 * logged in keeps the answer it always had (ACCOUNT_REQUIRED).
 *
 * The texts and codes are the IRCd's: bounce_tls_login_note() and
 * bounce_hold_on_fail() in ircd/bouncer_session.c, and the +b case of
 * set_user_mode() in ircd/s_user.c.
 *
 * The bed runs BOUNCER_REQUIRE_TLS FALSE: each case turns it on with an
 * oper's SET on every server it uses and puts the old value back.  Bed
 * graph: hub `nefarious` (plaintext 6667, TLS 6697, an IAuth daemon), leaf
 * `nefarious2` (no IAuth).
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
  authenticateSaslPlain,
  isSecondaryServerAvailable,
  ircOper,
  closedOrKilled,
  IRC_OPER,
} from '../helpers/index.js';
import { createLeafOperClient, leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Where = 'hub' | 'leaf';
interface Acc { account: string; password: string }

/** The NOTE of a plaintext login whose account has a session a TLS login would go into. */
const NOTE_BESIDE = 'Connected beside your bouncer session, not in it: the session takes TLS '
  + 'connections only; reconnect with TLS to use it';
/** The NOTE of a plaintext login whose account has no session. */
const NOTE_NO_SESSION = 'Connected without a bouncer session: bouncer sessions require a TLS connection';
/** The text of every TLS_REQUIRED refusal of a command. */
const REFUSAL = 'Bouncer sessions require a TLS connection; reconnect with TLS';
const TLS_NOTE = / NOTE BOUNCER TLS_REQUIRED /;

/** A standard reply, whole line: `[@tags ]:server KIND COMMAND CODE [context ]:text`. */
function std(kind: string, command: string, code: string, context: string | null, text: string): RegExp {
  return new RegExp(`^(?:@\\S+ )?:\\S+ ${kind} ${command} ${code} ${context ? reEscape(context) + ' ' : ''}`
    + `:${reEscape(text)}$`);
}

/** A JOIN of `chan`, by anyone. */
function joinOf(chan: string): RegExp {
  return new RegExp(` JOIN :?${reEscape(chan)}(?: |$)`, 'i');
}

function plainAddr(where: Where): { host: string; port: number } {
  return where === 'hub' ? { host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port } : leafAddress();
}

/** The TLS port of `where`: 6697 on each server; a host-side run reaches the leaf's as 6698. */
function tlsAddr(where: Where): { host: string; port: number } {
  if (where === 'hub') return { host: PRIMARY_SERVER.host, port: 6697 };
  const leaf = leafAddress();
  return { host: leaf.host, port: leaf.port === 6667 ? 6697 : 6698 };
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
  /** QUIT and close. */
  close: () => void;
  /** Close the socket with no QUIT, as a lost connection does. */
  drop: () => void;
}

/**
 * A TLS connection, logged in with SASL PLAIN when `login` is given (the
 * helpers' raw client is plaintext only).  `nick` is the one the server's 001
 * names: the session's, for a login that goes into a session.
 */
async function tlsClient(host: string, port: number, nick: string, login?: Acc): Promise<TlsIrc> {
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
    send(`USER ${nick} 0 * :require-tls tls`);
    await waitFor(/ CAP .* ACK /);
    send('AUTHENTICATE PLAIN');
    await waitFor(/^AUTHENTICATE/);
    send('AUTHENTICATE ' + Buffer.from(`${login.account}\0${login.account}\0${login.password}`).toString('base64'));
    await waitFor(/ 903 /);
    send('CAP END');
  } else {
    send(`NICK ${nick}`);
    send(`USER ${nick} 0 * :require-tls tls`);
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
    drop: () => { try { sock.destroy(); } catch { /* gone */ } },
  };
}

function marker(): string {
  return `rtls${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Everything `c`'s server had to say to it so far has arrived: a PING of
 * ours is answered after the lines before it.  Returns the PONG's index in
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

/** Send `line` from `c`; the first later line `re` accepts, or '' when none came in `ms`. */
async function ask(c: RawSocketClient, line: string, re: RegExp, ms = 15_000): Promise<string> {
  const from = c.allLines.length;
  c.send(line);
  const end = Date.now() + ms;
  for (;;) {
    const hit = c.allLines.slice(from).find((l) => re.test(l));
    if (hit) return hit;
    if (Date.now() >= end) return '';
    await sleep(100);
  }
}

/**
 * What `c`'s commands since line `from` were answered with, up to line `to`:
 * standard replies, PERSISTENCE lines, the bouncer numerics and MODE lines.
 */
function answers(c: RawSocketClient, from: number, to: number): string[] {
  return c.allLines.slice(from, to).filter((l) => / (FAIL|WARN|NOTE) | PERSISTENCE | 7\d\d | MODE /.test(l));
}

/** `GET <feature>` from `op`: the value its 284 reports ('' when none came). */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  const line = await ask(op, `GET ${name}`, new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000);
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

/** The rows of `BOUNCER LISTSESSIONS *` on `op`'s server for `account`:
 * `780 <oper> <account> <session id> <name> <active|holding> [<n>m] connects:<n> aliases:<n>`. */
async function sessionRows(op: RawSocketClient, account: string): Promise<string[]> {
  const from = op.allLines.length;
  op.send('BOUNCER LISTSESSIONS *');
  const end = Date.now() + 20_000;
  for (;;) {
    const got = op.allLines.slice(from);
    if (got.some((l) => / 782 \S+ :End of session list/.test(l))) {
      const re = new RegExp(` 780 \\S+ ${reEscape(account)} `, 'i');
      return got.filter((l) => re.test(l));
    }
    if (Date.now() >= end) throw new Error('BOUNCER LISTSESSIONS * unanswered (20 s)');
    await sleep(100);
  }
}

/** Ask for the account's session rows until `ok` accepts them (6 s); the last rows read. */
async function waitRows(op: RawSocketClient, account: string, ok: (rows: string[]) => boolean): Promise<string[]> {
  let rows: string[] = [];
  for (let i = 0; i < 12; i++) {
    rows = await sessionRows(op, account);
    if (ok(rows)) break;
    await sleep(500);
  }
  return rows;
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

function aliasRows(rows: string[], nick: string): string[] {
  return rows.filter((l) => new RegExp(`~${reEscape(nick)} `, 'i').test(l));
}

interface SessionInfo { raw: string; state: string; hold: string; live: number; session: string }

/** `BOUNCER INFO` from a TLS client: `782 <nick> :state=... hold=...(...) ... live=<n> session=<id>`. */
async function tlsInfo(c: TlsIrc): Promise<SessionInfo> {
  const from = c.lines().length;
  c.send('BOUNCER INFO');
  const raw = await c.waitFor(/ 782 \S+ :state=| FAIL BOUNCER /, from, 15_000);
  return {
    raw,
    state: /state=(\w+)/.exec(raw)?.[1] ?? '',
    hold: /hold=(\w+)/.exec(raw)?.[1] ?? '',
    live: Number(/live=(\d+)/.exec(raw)?.[1] ?? -1),
    session: /session=(\S+)/.exec(raw)?.[1] ?? '',
  };
}

/** NAMES `chan` as the TLS client sees it: the nicks, lower case, sorted. */
async function tlsNames(c: TlsIrc, chan: string): Promise<string[]> {
  const from = c.lines().length;
  c.send(`NAMES ${chan}`);
  await c.waitFor(new RegExp(` 366 \\S+ ${reEscape(chan)} `, 'i'), from, 15_000);
  return c.since(from, new RegExp(` 353 \\S+ \\S ${reEscape(chan)} :`, 'i'))
    .flatMap((l) => l.slice(l.indexOf(' :') + 2).split(' ').filter(Boolean))
    .map((n) => n.replace(/^[~&@%+]+/, '').toLowerCase())
    .sort();
}

/** WHO `chan` as the TLS client sees it: the nick of each 352 row, lower case, sorted. */
async function tlsWho(c: TlsIrc, chan: string): Promise<string[]> {
  const from = c.lines().length;
  c.send(`WHO ${chan}`);
  await c.waitFor(/ 315 /, from, 15_000);
  return c.since(from, new RegExp(` 352 \\S+ ${reEscape(chan)} `, 'i'))
    .map((l) => (l.split(' ')[7] ?? '').toLowerCase())
    .sort();
}

/** `c`'s user modes, from MODE <nick> (221). */
async function umodes(c: RawSocketClient, nick: string): Promise<string> {
  const r = await ask(c, `MODE ${nick}`, / 221 /);
  return / 221 \S+ :?(\S*)/.exec(r)?.[1] ?? '';
}

describe('BOUNCER_REQUIRE_TLS: a plaintext login registers beside the account\'s bouncer session', () => {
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
   * Run `body` with BOUNCER_REQUIRE_TLS reading `value` on each of `servers`,
   * and put back what each server had, whatever `body` did.
   */
  async function withRequireTls(value: 'TRUE' | 'FALSE', servers: Where[], body: () => Promise<void>): Promise<void> {
    const name = 'BOUNCER_REQUIRE_TLS';
    const mine: { flip: Flip; op: RawSocketClient }[] = [];
    try {
      for (const where of servers) {
        const op = await operOn(where);
        clients.push(op);
        const old = (await getFeature(op, name)).toUpperCase();
        expect(old, `setup: GET ${name} on the ${where} answers`).toMatch(/^(TRUE|FALSE)$/);
        if (old === value) continue;
        const flip: Flip = { where, name, old };
        unrestored.push(flip);
        mine.push({ flip, op });
        await setFeature(op, name, value);
      }
      await body();
    } finally {
      for (const m of mine.reverse()) await putBack(m.flip, m.op);
    }
  }

  afterEach(async () => {
    // A setting a case could not put back itself goes first: nothing else
    // on the bed may meet it.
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
    // Leave no session of a case's account behind (a held one would keep its
    // nick and channels): the oper's reset ends whatever is left.
    if (accounts.length > 0) {
      try {
        const op = await ircOper();
        for (const a of accounts) {
          for (let i = 0; i < 3; i++) {
            const r = await ask(op, `BOUNCER ORESET ${a}`, / (NOTE|FAIL) BOUNCER /, 10_000);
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

  async function account(): Promise<Acc> {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    accounts.push(acc.account);
    return { account: acc.account, password: acc.password };
  }

  /**
   * The account's session: a TLS login on `where` with hold on, in `chan`
   * when one is given.  X is the session's nick, sid its id.
   */
  async function primary(where: Where, acc: Acc, chan?: string): Promise<{ P: TlsIrc; X: string; sid: string }> {
    const { host, port } = tlsAddr(where);
    const P = await tlsClient(host, port, uniqueNick('rtp'), acc);
    tlsSocks.push(P);
    const m = P.lines().length;
    P.send('BOUNCER SET HOLD on');
    await P.waitFor(/ (NOTE|FAIL) BOUNCER /, m);
    if (chan) {
      P.send(`JOIN ${chan}`);
      await P.waitFor(joinOf(chan), m);
    }
    const info = await tlsInfo(P);
    expect(info.state, `setup: the TLS login is in a session (${info.raw})`).toBe('active');
    expect(info.session, `setup: the session has an id (${info.raw})`).not.toBe('');
    return { P, X: P.nick, sid: info.session };
  }

  /**
   * A plaintext SASL PLAIN login of the account on `where`, asking for
   * `nick`.  `outcome` is what ended its registration: '001' (`nick` is
   * then the one the 001 names), 'ERROR' or '433'.
   */
  async function plainLogin(where: Where, acc: Acc, nick: string):
    Promise<{ c: RawSocketClient; nick: string; outcome: string; line: string }> {
    const { host, port } = plainAddr(where);
    const c = await createRawSocketClient(host, port);
    clients.push(c);
    await c.capLs();
    await c.capReq(['sasl']);
    const sasl = await authenticateSaslPlain(c, acc.account, acc.password);
    expect(sasl.success, `setup: SASL PLAIN for ${acc.account} over plaintext (${sasl.error ?? ''})`).toBe(true);
    c.capEnd();
    c.register(nick);
    const first = await c.waitForParsedLine(
      (m) => m.command === '001' || m.command === 'ERROR' || m.command === '433', 20_000);
    return {
      c,
      nick: first.command === '001' ? (first.params[0] ?? nick) : nick,
      outcome: first.command,
      line: first.raw,
    };
  }

  /** The session on the hub and a plaintext login of the account beside it. */
  async function beside(acc: Acc): Promise<{ P: TlsIrc; X: string; sid: string; j: RawSocketClient; J0: string }> {
    const { P, X, sid } = await primary('hub', acc);
    const J0 = uniqueNick('rtj');
    const l = await plainLogin('hub', acc, J0);
    expect(l.outcome, `setup: the plaintext login registers (${l.line})`).toBe('001');
    expect(l.nick, 'setup: under its own nick').toBe(J0);
    const end = await settled(l.c);
    expect(l.c.allLines.slice(0, end).filter((x) => TLS_NOTE.test(x)),
      'setup: it was told it is beside the session').toHaveLength(1);
    return { P, X, sid, j: l.c, J0 };
  }

  /** An oper on the hub that may write account metadata (draft/metadata-2). */
  async function metadataOper(): Promise<RawSocketClient> {
    const op = await createRawSocketClient();
    clients.push(op);
    await op.capLs();
    await op.capReq(['batch', 'draft/metadata-2']);
    op.capEnd();
    op.register(uniqueNick('rto'));
    await op.waitForNumeric('001', 20_000);
    await sleep(500);
    op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.waitForNumeric('381', 10_000);
    return op;
  }

  /** The account's stored hold preference: on, or (null) removed. */
  async function holdRow(op: RawSocketClient, account: string, value: '1' | null): Promise<void> {
    if (value === null) {
      op.send(`METADATA *${account} SET draft/persistence/hold`);
      await settled(op);
      return;
    }
    const r = await ask(op, `METADATA *${account} SET draft/persistence/hold private :${value}`,
      / 761 | FAIL METADATA /, 10_000);
    expect(r, `setup: the account's hold preference is on (${r})`).toMatch(/ 761 /);
  }

  /**
   * A live session, its primary P on TLS; J logs in to the same account in
   * plaintext on the hub.  J registers under the nick it asked for and is
   * told once that it is beside the session.  It is no device: it is sent
   * none of the session's channels, the session still has one connection
   * and no alias, and the channel has no device row.  When J then joins the
   * session's channel, P sees a JOIN from J (a device's is never shown), and
   * P's NAMES and WHO list two members.
   *
   * Twice: P on the hub (J meets the session on its own server) and P on the
   * leaf (the hub knows the session from the link only).
   *
   * Before the change the hub closed J at registration: ERROR "Account
   * already has an active session on this network".
   */
  for (const where of ['hub', 'leaf'] as const) {
    it(`beside a live session whose primary is on the ${where}: the login registers on its own, is told once, and is a second member of a shared channel`, async (ctx) => {
      if (where === 'leaf' && !(await isSecondaryServerAvailable())) {
        console.warn('SKIPPED: needs the leaf (the linked profile)');
        ctx.skip();
      }
      const acc = await account();
      const chan = uniqueChannel('rtl');
      await withRequireTls('TRUE', where === 'leaf' ? ['hub', 'leaf'] : ['hub'], async () => {
        const op = await ircOper();
        clients.push(op);
        const { P, X, sid } = await primary(where, acc, chan);
        const known = await waitRows(op, acc.account, (r) => r.length === 1);
        expect(known, 'setup: the hub knows the one session of the account').toHaveLength(1);
        expect(known[0], 'setup: it is the TLS login\'s').toContain(` ${sid} `);

        const J0 = uniqueNick('rtj');
        const j = await plainLogin('hub', acc, J0);
        expect(j.outcome, `the plaintext login registers (${j.line})`).toBe('001');
        expect(j.nick, 'under the nick it asked for, not the session\'s').toBe(J0);
        const end = await settled(j.c);
        const burst = j.c.allLines.slice(0, end);
        expect(burst.filter((l) => TLS_NOTE.test(l)), 'told once why it is in no session')
          .toEqual([expect.stringMatching(std('NOTE', 'BOUNCER', 'TLS_REQUIRED', null, NOTE_BESIDE))]);
        expect(burst.filter((l) => /^ERROR /.test(l)), 'no ERROR').toEqual([]);
        expect(burst.filter((l) => / NOTE BOUNCER ALIAS_ATTACHED /.test(l)), 'not attached to the session').toEqual([]);
        expect(burst.filter((l) => joinOf(chan).test(l)), 'sent none of the session\'s channels').toEqual([]);

        // The session is as it was: one connection, no device anywhere.
        expect(aliasRows(await checkRows(op, chan), X), 'the session\'s channel has no device of it').toEqual([]);
        const rows = await sessionRows(op, acc.account);
        expect(rows, 'the account still has one session').toHaveLength(1);
        expect(rows[0], 'the same one').toContain(` ${sid} `);
        expect(rows[0], 'live, with no device').toMatch(/ active .*aliases:0\b/);
        expect((await tlsInfo(P)).live, 'its only connection is its primary').toBe(1);

        // In a channel the session is in, J is a member of its own.
        const pm = P.lines().length;
        j.c.send(`JOIN ${chan}`);
        await P.waitFor(new RegExp(`^:${reEscape(J0)}!\\S+ JOIN :?${reEscape(chan)}`, 'i'), pm, 15_000);
        const two = [J0, X].map((n) => n.toLowerCase()).sort();
        expect(await tlsNames(P, chan), 'the primary\'s NAMES lists two members').toEqual(two);
        expect(await tlsWho(P, chan), 'the primary\'s WHO lists two members').toEqual(two);
        const members = await checkRows(op, chan);
        expect([...aliasRows(members, X), ...aliasRows(members, J0)], 'neither is filed as a device').toEqual([]);
        const last = await settled(j.c);
        expect(j.c.allLines.slice(0, last).filter((l) => TLS_NOTE.test(l)),
          'the NOTE came once for the connection').toHaveLength(1);
        expect(closedOrKilled(j.c, 0), 'the plaintext connection was not closed').toEqual([]);
      });
    }, 150_000);
  }

  /**
   * A held session: P logs in on TLS, joins a channel, and its connection is
   * lost, so the hub holds the session with nothing connected.  J's plaintext
   * login registers under its own nick, with the NOTE, and the session stays
   * held under the same id.  T, a TLS login after it, is the session again:
   * it is given the held nick and the session's channel, and the session is
   * live under the same id.
   *
   * Before the change J was handed the held session itself: its 001 named
   * the session's nick and it got no NOTE.
   */
  it('beside a held session: the login registers on its own and the session stays held; a TLS login after it revives the session', async () => {
    const acc = await account();
    const chan = uniqueChannel('rth');
    await withRequireTls('TRUE', ['hub'], async () => {
      const op = await ircOper();
      clients.push(op);
      const { P, X, sid } = await primary('hub', acc, chan);
      tlsSocks.splice(tlsSocks.indexOf(P), 1);
      P.drop();
      const heldRows = await waitRows(op, acc.account, (r) => r.length === 1 && / holding /.test(r[0]));
      expect(heldRows, 'setup: the hub holds the session').toEqual([expect.stringMatching(/ holding /)]);
      expect(heldRows[0], 'setup: the one the TLS login made').toContain(` ${sid} `);

      const J0 = uniqueNick('rtj');
      const j = await plainLogin('hub', acc, J0);
      expect(j.outcome, `the plaintext login registers (${j.line})`).toBe('001');
      expect(j.nick, 'under the nick it asked for: it did not take the held session').toBe(J0);
      const end = await settled(j.c);
      const burst = j.c.allLines.slice(0, end);
      expect(burst.filter((l) => TLS_NOTE.test(l)), 'told once why it is in no session')
        .toEqual([expect.stringMatching(std('NOTE', 'BOUNCER', 'TLS_REQUIRED', null, NOTE_BESIDE))]);
      expect(burst.filter((l) => /^ERROR /.test(l)), 'no ERROR').toEqual([]);
      expect(burst.filter((l) => joinOf(chan).test(l)), 'sent none of the session\'s channels').toEqual([]);
      const after = await sessionRows(op, acc.account);
      expect(after, 'the account still has one session').toHaveLength(1);
      expect(after[0], 'the same one').toContain(` ${sid} `);
      expect(after[0], 'still held').toMatch(/ holding /);

      const { host, port } = tlsAddr('hub');
      const T = await tlsClient(host, port, uniqueNick('rtt'), acc);
      tlsSocks.push(T);
      expect(T.nick, 'the TLS login is given the held nick').toBe(X);
      await T.waitFor(joinOf(chan), 0, 15_000);
      const info = await tlsInfo(T);
      expect(info.state, `the session is live again (${info.raw})`).toBe('active');
      expect(info.session, 'under the id it had').toBe(sid);
      expect(T.since(0, TLS_NOTE), 'the TLS login gets no such NOTE').toEqual([]);
      const revived = await sessionRows(op, acc.account);
      expect(revived, 'one session, the same').toEqual([expect.stringContaining(` ${sid} `)]);
      expect(revived[0], 'live').toMatch(/ active /);
      expect(closedOrKilled(j.c, 0), 'the plaintext connection is still there').toEqual([]);
    });
  }, 150_000);

  /**
   * No session at all: the account's hold preference is on (an oper writes
   * the row), so a TLS login would make a session.  J's plaintext login
   * registers, is told once it has no session, and none is made.
   *
   * Before the change this login made a session and was told nothing.
   */
  it('an account with no session: the login registers, is told once it has none, and none is made', async () => {
    const acc = await account();
    await withRequireTls('TRUE', ['hub'], async () => {
      const op = await metadataOper();
      await holdRow(op, acc.account, '1');
      try {
        expect(await sessionRows(op, acc.account), 'setup: the account has no session').toEqual([]);
        const J0 = uniqueNick('rtn');
        const j = await plainLogin('hub', acc, J0);
        expect(j.outcome, `the plaintext login registers (${j.line})`).toBe('001');
        expect(j.nick, 'under the nick it asked for').toBe(J0);
        const end = await settled(j.c);
        const burst = j.c.allLines.slice(0, end);
        expect(burst.filter((l) => TLS_NOTE.test(l)), 'told once it has no session')
          .toEqual([expect.stringMatching(std('NOTE', 'BOUNCER', 'TLS_REQUIRED', null, NOTE_NO_SESSION))]);
        expect(burst.filter((l) => /^ERROR /.test(l)), 'no ERROR').toEqual([]);
        expect(await sessionRows(op, acc.account), 'the login made no session').toEqual([]);
      } finally {
        await holdRow(op, acc.account, null).catch(() => { /* the pool wipes the row at its next checkout */ });
      }
    });
  }, 150_000);

  /**
   * The commands of that same login, an account with no session.  It is
   * beside nothing, so it keeps what an ordinary logged-in user has:
   * PERSISTENCE STATUS and BOUNCER INFO answer, and its own -b clears.  Only
   * turning hold on is refused, since that would make a session: BOUNCER SET
   * HOLD on and MODE +b answer TLS_REQUIRED, and no session is made.  The
   * hold-on answers come from the hold-on plan (BOUNCE_HOLD_REFUSE_TLS).
   *
   * Before the change this login made a session of its own (see the case
   * above): BOUNCER INFO read state=active and nothing was refused.
   */
  it('an account with no session: its plaintext login keeps the commands that read, and turning hold on is refused', async () => {
    const acc = await account();
    await withRequireTls('TRUE', ['hub'], async () => {
      const op = await metadataOper();
      await holdRow(op, acc.account, '1');
      try {
        const J0 = uniqueNick('rtc');
        const j = await plainLogin('hub', acc, J0);
        expect(j.outcome, `setup: the plaintext login registers (${j.line})`).toBe('001');
        expect(j.nick, 'setup: under its own nick').toBe(J0);
        await settled(j.c);
        expect(await sessionRows(op, acc.account), 'setup: the account has no session').toEqual([]);

        const status = await ask(j.c, 'PERSISTENCE STATUS', / PERSISTENCE STATUS | (FAIL|WARN) PERSISTENCE /);
        expect(status, 'PERSISTENCE STATUS answers').toMatch(/^(?:@\S+ )?:\S+ PERSISTENCE STATUS \S+ \S+$/);
        const info = await ask(j.c, 'BOUNCER INFO', / 782 | FAIL BOUNCER /);
        expect(info, 'BOUNCER INFO answers, with no session').toMatch(/ 782 \S+ :state=none /);

        const setOn = await ask(j.c, 'BOUNCER SET HOLD on', / (FAIL|NOTE) BOUNCER /);
        expect(setOn, 'BOUNCER SET HOLD on is refused').toMatch(std('FAIL', 'BOUNCER', 'TLS_REQUIRED', 'SET', REFUSAL));

        // Its own -b, where the stored preference gave it +b at login.
        if (/b/.test(await umodes(j.c, J0))) {
          const off = await ask(j.c, `MODE ${J0} -b`, new RegExp(` MODE ${reEscape(J0)} | FAIL MODE `, 'i'));
          expect(off, 'its own -b clears').toMatch(new RegExp(` MODE ${reEscape(J0)} :?-b`, 'i'));
        }
        const m = j.c.allLines.length;
        j.c.send(`MODE ${J0} +b`);
        expect(answers(j.c, m, await settled(j.c)), 'its own +b is refused, with one line')
          .toEqual([expect.stringMatching(std('FAIL', 'MODE', 'TLS_REQUIRED', J0, REFUSAL))]);
        expect(await umodes(j.c, J0), 'and sets nothing').not.toMatch(/b/);
        expect(await sessionRows(op, acc.account), 'no session was made').toEqual([]);
      } finally {
        await holdRow(op, acc.account, null).catch(() => { /* the pool wipes the row at its next checkout */ });
      }
    });
  }, 150_000);

  /**
   * The registration line may carry a label.  J has NICK and USER in and
   * its SASL exchange done, so its `@label=... CAP END` is the line that
   * registers it: the answer is one labeled-response batch, and the NOTE is
   * a line of that batch, as the 001 is.
   *
   * On the leaf: the hub's IAuth daemon is asked about every client when
   * its CAP END arrives, so on the hub that line is answered by an ACK and
   * the registration comes later, outside any label.  The leaf runs no
   * IAuth.  Should the leaf answer with an ACK all the same (a lookup of
   * its own still open), the login is tried again, three times in all.
   *
   * Before the change the login was closed with ERROR (see the live case).
   */
  it('a labelled line that completes registration: the NOTE is inside its labeled-response batch', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf (a server whose registration ends inside the CAP END line)');
      ctx.skip();
    }
    const acc = await account();
    await withRequireTls('TRUE', ['hub', 'leaf'], async () => {
      await primary('leaf', acc);
      const { host, port } = plainAddr('leaf');
      let inBatch = false;
      let lastAnswer = '';
      for (let attempt = 0; attempt < 3 && !inBatch; attempt++) {
        const c = await createRawSocketClient(host, port);
        clients.push(c);
        await c.capLs();
        const caps = await c.capReq(['sasl', 'batch', 'labeled-response', 'message-tags']);
        expect(caps.nak, 'setup: the leaf gives the four capabilities').toEqual([]);
        c.register(uniqueNick('rtb'));
        const sasl = await authenticateSaslPlain(c, acc.account, acc.password);
        expect(sasl.success, `setup: SASL PLAIN for ${acc.account} over plaintext (${sasl.error ?? ''})`).toBe(true);
        const label = `reg${attempt}${marker()}`;
        c.send(`@label=${label} CAP END`);
        const first = await c.waitForParsedLine(
          (m) => m.command === '001' || m.command === 'ERROR' || m.command === '433', 20_000);
        expect(first.command, `the plaintext login registers (${first.raw})`).toBe('001');
        const last = await settled(c);
        const all = c.allLines.slice(0, last);
        const labelled = all.filter((l) => l.includes(`label=${label}`));
        expect(labelled, 'the label is answered once').toHaveLength(1);
        lastAnswer = labelled[0];
        if (!/ BATCH \+\S+ labeled-response/.test(labelled[0])) continue;

        const bid = / BATCH \+(\S+)/.exec(labelled[0])![1];
        const tagged = new RegExp(`^@(?:\\S*;)?batch=${reEscape(bid)}(?:;\\S*)? `);
        const notes = all.filter((l) => TLS_NOTE.test(l));
        expect(notes, 'the NOTE came once').toHaveLength(1);
        expect(notes[0], 'with the text for a session a TLS login would get')
          .toMatch(new RegExp(` NOTE BOUNCER TLS_REQUIRED :${reEscape(NOTE_BESIDE)}$`));
        expect(notes[0], 'as a line of the registration\'s batch').toMatch(tagged);
        const open = all.indexOf(labelled[0]);
        const close = all.findIndex((l) => new RegExp(` BATCH -${reEscape(bid)}$`).test(l));
        const at = all.indexOf(notes[0]);
        expect(close, 'the batch is closed').toBeGreaterThan(open);
        expect(at > open && at < close, 'the NOTE lies between the batch\'s start and its end').toBe(true);
        const welcome = all.find((l) => / 001 /.test(l)) ?? '';
        expect(welcome, 'the 001 is in the same batch').toMatch(tagged);
        inBatch = true;
      }
      expect(inBatch, 'registration ended inside the CAP END line in one of three logins '
        + `(the last was answered: ${lastAnswer})`).toBe(true);
    });
  }, 150_000);

  /**
   * J is beside a live session.  Turning hold on is refused it: BOUNCER SET
   * HOLD on with FAIL BOUNCER TLS_REQUIRED SET, PERSISTENCE SET ON with a
   * WARN (that subcommand does not FAIL when it changes nothing; the
   * unchanged STATUS comes before it).  The commands that read answer it:
   * PERSISTENCE STATUS and BOUNCER INFO.  Afterwards the session is what it
   * was -- live, the same id, hold on, its primary its one connection --
   * and a TLS login of the account still attaches to it as a device.
   *
   * Not sent here: the commands by which this connection can change the
   * account's session (BOUNCER SET HOLD off, MODE -b, PERSISTENCE SET OFF,
   * BOUNCER RESET).  They are not refused it, and they would end or reset
   * the session this case goes on to read.  MODE +b is not sent either: J
   * has +b from the account's stored modes, so the line changes nothing.
   *
   * Before the change no plaintext login got this far beside a live session
   * (ERROR at registration).
   */
  it('beside a live session: turning hold on is refused (BOUNCER SET HOLD on, PERSISTENCE SET ON), STATUS and INFO answer, and the session is unchanged', async () => {
    const acc = await account();
    await withRequireTls('TRUE', ['hub'], async () => {
      const { P, X, sid, j, J0 } = await beside(acc);
      const modesBefore = await umodes(j, J0);

      const setOn = await ask(j, 'BOUNCER SET HOLD on', / (FAIL|NOTE) BOUNCER /);
      expect(setOn, 'BOUNCER SET HOLD on is refused').toMatch(std('FAIL', 'BOUNCER', 'TLS_REQUIRED', 'SET', REFUSAL));

      const status = await ask(j, 'PERSISTENCE STATUS', / PERSISTENCE STATUS | (FAIL|WARN) PERSISTENCE /);
      expect(status, 'PERSISTENCE STATUS answers').toMatch(/^(?:@\S+ )?:\S+ PERSISTENCE STATUS \S+ \S+$/);
      const info = await ask(j, 'BOUNCER INFO', / 782 | FAIL BOUNCER /);
      expect(info, 'BOUNCER INFO answers').toMatch(/ 782 /);

      const m = j.allLines.length;
      j.send('PERSISTENCE SET ON');
      const got = answers(j, m, await settled(j));
      expect(got.filter((l) => / FAIL /.test(l)), 'PERSISTENCE SET ON sends no FAIL').toEqual([]);
      expect(got.filter((l) => / WARN /.test(l)), 'one WARN says why')
        .toEqual([expect.stringMatching(std('WARN', 'PERSISTENCE', 'TLS_REQUIRED', 'SET', REFUSAL))]);
      expect(got.filter((l) => / PERSISTENCE STATUS /.test(l)).map((l) => l.replace(/^.* PERSISTENCE STATUS /, '')),
        'with the unchanged STATUS').toEqual([status.replace(/^.* PERSISTENCE STATUS /, '')]);

      expect(await umodes(j, J0), 'its modes are as they were').toBe(modesBefore);
      expect(closedOrKilled(j, 0), 'the plaintext connection was not closed').toEqual([]);

      const after = await tlsInfo(P);
      expect(after.state, `the session is live (${after.raw})`).toBe('active');
      expect(after.session, 'under the id it had').toBe(sid);
      expect(after.hold, 'its hold is on').toBe('on');
      expect(after.live, 'its primary is its one connection').toBe(1);
      expect(P.since(0, /^ERROR /), 'the primary was not closed').toEqual([]);

      const { host, port } = tlsAddr('hub');
      const T = await tlsClient(host, port, uniqueNick('rtd'), acc);
      tlsSocks.push(T);
      expect(T.nick, 'a TLS login is a device of the session: it has the session\'s nick').toBe(X);
      await T.waitFor(/ NOTE BOUNCER ALIAS_ATTACHED /, 0, 15_000);
      expect((await tlsInfo(P)).live, 'the session has two connections').toBe(2);
    });
  }, 150_000);

  /**
   * A plaintext client with no account is not what the setting is about:
   * its PERSISTENCE SET ON is answered ACCOUNT_REQUIRED, never TLS_REQUIRED,
   * while it is still registering and once it has registered.
   *
   * The same on the build before the change: this pins that the new
   * refusals did not take the answer over.
   */
  it('a plaintext client that is not logged in: PERSISTENCE SET ON answers ACCOUNT_REQUIRED, before and after registration', async () => {
    await withRequireTls('TRUE', ['hub'], async () => {
      const needAccount = std('FAIL', 'PERSISTENCE', 'ACCOUNT_REQUIRED', 'SET',
        'You must be authenticated to use PERSISTENCE');
      const c = await createRawSocketClient();
      clients.push(c);
      await c.capLs();
      const early = await ask(c, 'PERSISTENCE SET ON', / (FAIL|WARN|NOTE) PERSISTENCE | PERSISTENCE STATUS | 451 /);
      expect(early, 'before registration').toMatch(needAccount);
      c.capEnd();
      c.register(uniqueNick('rtu'));
      await c.waitForNumeric('001', 20_000);
      // Past the rest of the welcome (its MODE line among it) before asking.
      await settled(c);
      const m = c.allLines.length;
      c.send('PERSISTENCE SET ON');
      expect(answers(c, m, await settled(c)), 'after registration: that one line')
        .toEqual([expect.stringMatching(needAccount)]);
    });
  }, 120_000);

  /**
   * The control: with BOUNCER_REQUIRE_TLS FALSE the same plaintext login
   * goes into the session as a device, as it always did -- it is given the
   * session's nick and channel, is told ALIAS_ATTACHED and nothing about
   * TLS, and the session has two connections and one alias.
   *
   * The same on the build before the change.
   */
  it('the setting FALSE: the same plaintext login attaches to the session as a device', async () => {
    const acc = await account();
    const chan = uniqueChannel('rtf');
    await withRequireTls('FALSE', ['hub'], async () => {
      const op = await ircOper();
      clients.push(op);
      const { P, X, sid } = await primary('hub', acc, chan);
      const d = await plainLogin('hub', acc, uniqueNick('rtd'));
      expect(d.outcome, `the plaintext login registers (${d.line})`).toBe('001');
      expect(d.nick, 'as a device: it has the session\'s nick').toBe(X);
      await d.c.waitForLine(joinOf(chan), 15_000);
      const end = await settled(d.c);
      const burst = d.c.allLines.slice(0, end);
      expect(burst.filter((l) => TLS_NOTE.test(l)), 'nothing about TLS').toEqual([]);
      expect(burst.filter((l) => / NOTE BOUNCER ALIAS_ATTACHED /.test(l)), 'told it is attached').toHaveLength(1);
      let filed: string[] = [];
      for (let i = 0; i < 10; i++) {
        filed = aliasRows(await checkRows(op, chan), X);
        if (filed.length === 1) break;
        await sleep(500);
      }
      expect(filed, 'it is filed in the session\'s channel as a device').toHaveLength(1);
      expect((await tlsInfo(P)).live, 'the session has two connections').toBe(2);
      const rows = await sessionRows(op, acc.account);
      expect(rows, 'one session, the same').toEqual([expect.stringContaining(` ${sid} `)]);
      expect(rows[0], 'with one alias').toMatch(/ active .*aliases:1\b/);
    });
  }, 150_000);
});
