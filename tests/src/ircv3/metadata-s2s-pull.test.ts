/**
 * W4 Task 4: the `MD !sessid` receiver and the `MD ?` pull responder
 * (ms_metadata_session / ms_metadata_pull / mdsync_answer_pull).
 *
 * Tasks 8-10 add the senders of `!sessid` and `?`; today nothing on the
 * bed emits either form, so every case here drives the hub directly
 * through the fake P10 leaf (helpers/fake-server.ts, Connect block
 * `fuzz.fractalrealities.net`) the way a real sender will once Tasks 8-10
 * land:
 *
 *  1. `MD !<sessid> <key> * :v` applied to an Fz-introduced unauthenticated
 *     user that is actually behind Fz (the only legitimate shape -- the
 *     origin guard in case 7 requires it), visible via GET.
 *  2. 0 matches, and >=2 matches (a second client introduced by the fake
 *     server sharing the first one's session id via its own `,S` tag):
 *     neither is applied.
 *  3. An authenticated (SASL) client's session id is never written
 *     through the session form -- the account form exists for that.
 *  4. `MD ? <seq> A <account>=<fp>` -- the fake server (linked IRCv3-aware,
 *     flags `v`) gets the account's rows (including a tombstone) via
 *     `MD =account ...`, page by page (`MD +` / `<account>=+<key>`), its
 *     marker via `MR account target ts` with the first answer, then
 *     `MD . <seq>`.
 *  5. `MD ?` whose P10 prefix is not the direct link (here: the hub's own
 *     numeric, arriving over the fake server's connection) is ignored.
 *  6. A pull reply never reaches a non-IRCv3-aware link (fake server
 *     linked with no flags): nothing comes back at all, not even `MD .`.
 *  7. (security fix round 1, HIGH) `MD !sessid` for a client that lives on
 *     the HUB, not on Fz, is not applied -- and the leaf never even sees
 *     it relayed (grepped from the leaf container's own DEBUG parse log,
 *     not just "the leaf didn't apply it").
 *  8. (security fix round 1, MEDIUM) an over-limit value from a
 *     legitimate sender (an Fz-introduced user, same shape as case 1) is
 *     not applied.
 *  9-11. (W4 push-1 fix-wave N3) stamped-row reassembly against a
 *     non-compliant sender: a head with no flags token does not leave its
 *     tail to be merged (9); a refused last piece does not swallow the
 *     row's next delivery (10); nested interruptions discard every
 *     interrupted row, not only the latest (11).
 *  12. (push-2 final fix wave, M-2) the internal key last_present never
 *     rides a burst row or a pull reply, and a METADATA CLEAR leaves it
 *     (no tombstone goes out).  An ordinary key beside it rides the pull
 *     reply and gets the CLEAR tombstone; it stays out of the burst, since
 *     it counts toward the key cap (the end-of-burst pull brings it).
 *
 *  13-17. (metadata settings store, Part B, Task B4) the answer to a pull
 *     item: an asker whose fingerprint equals the hub's gets no rows (13,
 *     scope A still carries the read markers); otherwise rows in store key
 *     order, one page of 128 at a time, `MD + <seq> <acct> <last key>` when
 *     more remain (14), the next page after `<acct>=+<key>` (15); a deletion
 *     marker takes its place on a page like a row (16); the old bare-name
 *     form is refused without an answer (17).  Cases 13-16 use accounts
 *     REGISTERed for the run (deleted from Keycloak afterwards), so their
 *     rows are known; 14-16 raise the hub's METADATA_MAX_KEYS to 200 for
 *     their 140 keys and restore it.
 *
 *  18-20. (Part B, Task B5) the hub as the ASKER: the fake server stands
 *     for the answering peer.  A user the fake introduces with an account
 *     attaches it on the hub, which pulls it at sequence 0 scope R from
 *     every direct fork link, the fake included.  The ask carries the
 *     hub's fingerprint of the rows it holds (18); `MD + 0 <acct> <key>` is
 *     followed by `<acct>=+<key>` and the next page is taken (19); a
 *     continuation key that does not move past the last one asked is not
 *     followed (20).
 *
 * A pull answer is paged, so the cases that read a pool account's rows (4,
 * 12) follow `MD +` to the end: a pool account carries rows from earlier
 * runs, more than one page of them.
 *
 * The session id for a real HUB-local client comes from the hub's own
 * burst of its N introduction to the fake server: every N carries a
 * `,S<sessid>` compact-tag segment (bounce_set_n_sessid_hint;
 * P10_MESSAGE_TAGS is on in data/ircd.conf and data/ircd2.conf). For an
 * Fz-introduced user (cases 1, 8) the sessid is instead chosen by the test
 * and placed on Fz's own N line's `,S` tag -- make_client's remote-client
 * branch adopts `cli_s2s_sessid` verbatim regardless of which link carried
 * it, so this gives full, deterministic control over the sessid without
 * needing to discover a hub-minted one.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  RawSocketClient, createRawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel,
  getTestAccount, releaseTestAccount,
  createClientOnServer, IRC_OPER, getKeycloakAdminToken,
} from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { FakeServer, linkFakeServer, p10b64 } from '../helpers/fake-server.js';
import { mdFingerprint, type MdFpRow } from '../helpers/md-fingerprint.js';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The combined stdout+stderr of `docker logs --since <since> <container>`.
 * nefarious/nefarious2 log every incoming S2S line verbatim at DEBUG
 * ("Server Parsing: <line>", ircd/parse.c) -- used to prove a line was
 * never even RECEIVED by the leaf, which checking its applied state alone
 * cannot: the leaf runs the identical origin guard, so even a hub bug that
 * incorrectly relayed a line would likely be caught again at the leaf,
 * masking the hub-side regression this case exists to catch. */
function dockerLogsSince(container: string, since: string): string {
  const r = spawnSync('docker', ['logs', '--since', since, container], { encoding: 'utf8' });
  return (r.stdout ?? '') + (r.stderr ?? '');
}

/** The session id out of a `,S<sessid>` compact-tag segment on a raw P10
 * line (the `@A<time_7><msgid_14>,S<sessid>[,...]` format; see send.c). */
function sessidFromLine(line: string): string | undefined {
  const m = line.match(/,S([^,\s]+)/);
  return m?.[1];
}

/** Wait for the hub's burst of `nick`'s N introduction to `fake` (from
 * index `from` on), and pull the session id off its `,S` tag. */
async function sessidOfNick(fake: FakeServer, nick: string, from: number): Promise<string> {
  const line = await fake.waitFor(l => new RegExp(` N ${nick} `).test(l), 10000, from);
  const sessid = sessidFromLine(line);
  if (!sessid) throw new Error(`no ,S segment on N line for ${nick}: ${line}`);
  return sessid;
}

/** True if `c` does NOT see a line matching `pattern` within `ms` --
 * the negative-result counterpart to waitForLine, for "this must not be
 * applied/relayed" assertions. */
async function neverSees(c: Client, pattern: RegExp, ms = 1500): Promise<boolean> {
  try {
    await c.waitForLine(pattern, ms);
    return false;
  } catch {
    return true;
  }
}

/** A real, unauthenticated local client with draft/metadata-2, living on
 * the HUB (never on Fz) -- i.e. NOT a legitimate target of an
 * Fz-attributed `MD !sessid` write (see the origin guard, case 7).
 * Returns the client, its nick and (once the fake server has seen its
 * burst N) its session id. */
async function hubLocalClient(fake: FakeServer, nickPrefix = 'w4hl'): Promise<{ c: Client; nick: string; sessid: string }> {
  const from = fake.mark();
  const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  await c.capLs();
  await c.capReq(['batch', 'draft/metadata-2']);
  c.capEnd();
  const nick = uniqueNick(nickPrefix);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  const sessid = await sessidOfNick(fake, nick, from);
  c.clearRawBuffer();
  return { c, nick, sessid };
}

/** hubLocalClient, additionally subscribed to `key` so it sees its own
 * session-targeted notify live (used by cases 2 and 3, which test
 * "never applied" shapes the origin guard never even reaches). */
async function sessionClient(fake: FakeServer, key: string, nickPrefix = 'w4se'): Promise<{ c: Client; nick: string; sessid: string }> {
  const { c, nick, sessid } = await hubLocalClient(fake, nickPrefix);
  c.send(`METADATA * SUB ${key}`);
  await c.waitForLine(/ 770 /, 5000); // RPL_METADATASUBOK
  c.clearRawBuffer();
  return { c, nick, sessid };
}

/** Introduce a brand-new user ON Fz carrying `sessid` via Fz's own N
 * line's `,S` compact-tag segment -- a legitimate target for an
 * Fz-attributed `MD !sessid` write, since `cli_user(this)->server` really
 * is Fz. @returns the introduced user's nick and P10 numeric. */
function introduceSessionUser(fake: FakeServer, nick: string, sessid: string): { nick: string; numeric: string } {
  const numeric = fake.numeric + p10b64(Math.floor(Math.random() * 4096), 3);
  const ts = Math.floor(Date.now() / 1000);
  const tag = `@A${p10b64(BigInt(Date.now()), 7)}${fake.msgid(Math.floor(Math.random() * 4096))},S${sessid} `;
  fake.send(`${tag}${fake.numeric} N ${nick} 1 ${ts} fz fuzz.example +i B]AAAB ${numeric} :fake user`);
  return { nick, numeric };
}

/** A plain local client with draft/metadata-2, for GET-only observation
 * (no SUB, no particular nick). */
async function plainClient(): Promise<Client> {
  const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  await c.capLs();
  await c.capReq(['batch', 'draft/metadata-2']);
  c.capEnd();
  c.register(uniqueNick('w4ob'));
  await c.waitForNumeric('001', 15000);
  c.clearRawBuffer();
  return c;
}

/** A SASL-authenticated client with draft/metadata-2 (+batch,
 * draft/read-marker for the pull-responder cases), bouncer hold off so
 * no ghost is left behind. */
async function saslClient(acct: { account: string; password: string }, nick: string,
                          caps: string[] = ['sasl', 'batch', 'draft/metadata-2']): Promise<Client> {
  const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  await c.capLs();
  await c.capReq(caps);
  const result = await authenticateSaslPlain(c, acct.account, acct.password);
  if (!result.success) {
    c.close();
    throw new Error(`SASL auth failed for ${acct.account}: ${result.error}`);
  }
  c.capEnd();
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await bouncerDisableHold(c);
  c.clearRawBuffer();
  return c;
}

/** METADATA <target> GET <key>: the 761 value, or null on 766/FAIL. */
async function mdGet(c: Client, target: string, key: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${target} GET ${key}`);
  const msg = await c.waitForParsedLine(
    m => m.command === '761' || m.command === '766' || m.command === 'FAIL', 5000,
  );
  if (msg.command !== '761') return null;
  return msg.trailing ?? '';
}

/** The fingerprint of an account the asker holds nothing of: asks for every row. */
const FP_NONE = '0.0000000000000000';

/** One answer to `MD ? <seq> ...` for `acct`, read from index `from` up to
 * and including `MD . <seq>`: the account's rows (the key as the row line
 * carries it, which is the store's folded key; a value sent in pieces --
 * flags `*+`/`P+` on every piece but the last -- put back together, as a
 * pool account's long profile row is), the key of `MD + <seq>` when one
 * came, and the answer's raw lines. */
interface PullAnswer { rows: MdFpRow[]; more: string | null; lines: string[] }

async function readAnswer(fake: FakeServer, acct: string, seq: number, from: number,
                          timeout = 20000): Promise<PullAnswer> {
  const endRe = new RegExp(` MD \\. ${seq}(\\s|$)`);
  await fake.waitFor(l => endRe.test(l), timeout, from);
  let end = from;
  while (!endRe.test(fake.lines[end])) end++;
  const lines = fake.lines.slice(from, end + 1);
  const rowRe = new RegExp(` MD =${acct} (\\S+) (\\S+) (\\S+)(?: :(.*))?$`);
  const moreRe = new RegExp(` MD \\+ ${seq} ${acct} (\\S+)$`);
  const rows: MdFpRow[] = [];
  let more: string | null = null;
  let piece: { key: string; stamp: string; vis: string; value: string } | null = null;
  for (const l of lines) {
    const m = rowRe.exec(l);
    if (m) {
      const [, stamp, key, flags, value] = m;
      if (flags === 'D') {
        if (piece) throw new Error(`a deletion marker inside a value in pieces: ${l}`);
        rows.push({ key, stamp, vis: 'D' });
        continue;
      }
      const vis = flags.endsWith('+') ? flags.slice(0, -1) : flags;
      if (vis !== '*' && vis !== 'P') throw new Error(`a row with flags ${flags}: ${l}`);
      if (piece && (piece.key !== key || piece.stamp !== stamp || piece.vis !== vis))
        throw new Error(`a piece of another row inside a value in pieces: ${l}`);
      piece = { key, stamp, vis, value: (piece?.value ?? '') + (value ?? '') };
      if (!flags.endsWith('+')) {
        rows.push({ key, stamp, vis: vis as MdFpRow['vis'], value: piece.value });
        piece = null;
      }
      continue;
    }
    const mm = moreRe.exec(l);
    if (mm) {
      if (more !== null) throw new Error(`two MD + lines in one answer: ${l}`);
      more = mm[1];
    }
  }
  if (piece) throw new Error(`a value in pieces with no last piece: ${piece.key}`);
  return { rows, more, lines };
}

/** Every row of `acct` the hub holds: an ask holding nothing (seq `seq`,
 * scope `scope`), then `<acct>=+<key>` (scope R, seq + 1, ...) after each
 * `MD +`, one page in flight at a time. */
async function pullAll(fake: FakeServer, acct: string, scope: 'A' | 'R', seq: number):
    Promise<{ rows: MdFpRow[]; first: PullAnswer; pages: number; lines: string[] }> {
  let from = fake.mark();
  fake.send(`${fake.numeric} MD ? ${seq} ${scope} ${acct}=${FP_NONE}`);
  const first = await readAnswer(fake, acct, seq, from);
  const rows = [...first.rows];
  const lines = [...first.lines];
  let more = first.more;
  let pages = 1;
  while (more !== null) {
    if (pages >= 64) throw new Error(`still more rows after ${pages} pages`);
    seq++;
    from = fake.mark();
    fake.send(`${fake.numeric} MD ? ${seq} R ${acct}=+${more}`);
    const next = await readAnswer(fake, acct, seq, from);
    rows.push(...next.rows);
    lines.push(...next.lines);
    more = next.more;
    pages++;
  }
  return { rows, first, pages, lines };
}

/** One SET (a value) or delete (none), its 761/766 or FAIL; a RATE_LIMITED
 * FAIL is pacing, retried (as metadata-key-cap.test.ts paces). */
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

/** An oper's `SET`/`RESET` of a feature, confirmed: the server answers
 * neither, so a `GET` follows and its 284 (sent after the change, on the
 * same connection) is awaited.  @returns the value the GET reports. */
async function operFeature(o: Client, command: string, name: string): Promise<string> {
  o.clearRawBuffer();
  o.send(command);
  o.send(`GET ${name}`);
  const line = await o.waitForLine(new RegExp(` 284 \\S+ :\\S+ value of ${name}: `), 10000);
  return line.slice(line.lastIndexOf(': ') + 2).trim();
}

/** Introduce, on the fake server, a user logged into `acct` (`N ... +r
 * <acct>`): the hub attaches the account and pulls it at sequence 0,
 * scope R, from every direct fork link -- the fake among them. */
function introduceAccountUser(fake: FakeServer, acct: string): { nick: string; numeric: string } {
  const nick = `b5u${uniqueId().slice(0, 6)}`;
  const numeric = fake.numeric + p10b64(Math.floor(Math.random() * 4096), 3);
  const ts = Math.floor(Date.now() / 1000);
  fake.send(`${fake.numeric} N ${nick} 1 ${ts} fz fuzz.example +r ${acct} B]AAAB ${numeric} :fake user`);
  return { nick, numeric };
}

/** Wait (from index `from`) for the hub's `MD ? <seq> <scope> <acct>=<item>`
 * and return the item text after the `=` (a fingerprint, or `+<key>`). */
async function hubAsk(fake: FakeServer, acct: string, from: number, timeout = 10000):
    Promise<{ seq: string; scope: string; item: string }> {
  const re = new RegExp(` MD \\? (\\d+) ([AR]) ${acct}=(\\S+)$`);
  const line = await fake.waitFor(l => re.test(l), timeout, from);
  const m = re.exec(line)!;
  return { seq: m[1], scope: m[2], item: m[3] };
}

/** One request of the hub's end-of-burst sweep as the fake saw it. */
interface SweepAsk { seq: string; scope: string; items: string }

/** The hub's closing line for its sweep of the fake (Task B5's figures). */
interface SweepEnd { accounts: number; requests: number; pages: number; inStep: number; rows: number }

/** Answer the hub's end-of-burst sweep of `fake` (its requests with a
 * non-zero sequence, from the first line the fake received) until the
 * hub logs the sweep's closing line: a request naming `acct` goes to
 * `onAsk`, which answers it; every other one is answered `MD . <seq>`
 * (no rows: in step).  @returns the requests in the order they came and
 * the closing line's figures. */
async function runSweep(fake: FakeServer, acct: string, since: string,
                        onAsk: (a: SweepAsk) => void, timeout = 90000):
    Promise<{ asks: SweepAsk[]; end: SweepEnd }> {
  const askRe = / MD \? ([1-9]\d*) ([AR]) (\S+)$/;
  const endRe = new RegExp(`metadata sync with ${fake.name.replace(/\./g, '\\.')}: (\\d+) accounts in (\\d+) requests, (\\d+) pages \\((\\d+) in step, (\\d+) rows\\)`);
  const asks: SweepAsk[] = [];
  const deadline = Date.now() + timeout;
  let i = 0;
  let lastLogCheck = 0;
  for (;;) {
    for (; i < fake.lines.length; i++) {
      const m = askRe.exec(fake.lines[i]);
      if (!m) continue;
      const a: SweepAsk = { seq: m[1], scope: m[2], items: m[3] };
      asks.push(a);
      if (a.items.split(',').some(it => it.startsWith(`${acct}=`))) onAsk(a);
      else fake.send(`${fake.numeric} MD . ${a.seq}`);
    }
    if (Date.now() - lastLogCheck > 1000) {
      lastLogCheck = Date.now();
      const m = endRe.exec(dockerLogsSince('nefarious', since));
      if (m) {
        const [, accounts, requests, pages, inStep, rows] = m.map(Number);
        return { asks, end: { accounts, requests, pages, inStep, rows } };
      }
    }
    if (Date.now() > deadline)
      throw new Error(`no sweep closing line; ${asks.length} requests seen`);
    try { await fake.waitFor(() => true, 500, fake.lines.length); } catch { /* quiet */ }
  }
}

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';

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

/** A client on the hub logged into an account REGISTERed for this run (no
 * rows from earlier runs), bouncer hold off.  The account goes on
 * `created` for deletion from Keycloak. */
async function registeredClient(prefix: string, created: string[], caps: string[] = []):
    Promise<{ c: Client; acct: string }> {
  const acct = `${prefix}${uniqueId()}`.slice(0, 15);
  const c = await createClientOnServer(PRIMARY_SERVER);
  await c.capLs();
  await c.capReq(['draft/account-registration', 'batch', 'draft/metadata-2', ...caps]);
  c.send(`REGISTER ${acct} * pw${uniqueId()}x`);
  await c.waitForParsedLine(m => m.command === 'REGISTER' && m.params[0] === 'SUCCESS', 20000);
  created.push(acct);
  c.capEnd();
  c.register(uniqueNick(prefix));
  await c.waitForNumeric('001', 15000);
  await bouncerDisableHold(c);
  await sleep(300);
  c.clearRawBuffer();
  return { c, acct };
}

describe('mdFingerprint (the IRCd\'s vectors, metadata_lww_cmocka)', () => {
  const r1: MdFpRow = { key: 'seance/theme', stamp: '1795000000000.0.1', vis: 'P', value: 'dark' };
  const r2: MdFpRow = { key: 'seance/old', stamp: '1795000000001.2.3', vis: 'D' };
  const r3: MdFpRow = { key: 'avatar', stamp: '0.0.0', vis: '*', value: 'https://example.org/a.png' };

  it('matches the three vectors, in any order', () => {
    expect(mdFingerprint([])).toBe('0.0000000000000000');
    expect(mdFingerprint([r1])).toBe('1.d5b15c998cb72163');
    expect(mdFingerprint([r1, r2])).toBe('2.bcff924e82b14471');
    expect(mdFingerprint([r1, r2, r3])).toBe('3.85478f32340baf25');
    expect(mdFingerprint([r3, r2, r1])).toBe('3.85478f32340baf25');
  });
});

describe('MD !sessid and MD ? pull (W4 Task 4)', () => {
  const cleanup: Array<() => unknown> = [];
  const poolAccounts: string[] = [];
  /** Accounts REGISTERed by cases 13-16, deleted from Keycloak at the end. */
  const created: string[] = [];

  afterAll(async () => {
    if (!created.length) return;
    const token = await getKeycloakAdminToken();
    for (const a of created) await kcDeleteUser(token, a);
  });

  afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) {
      try { await f(); } catch { /* */ }
    }
    for (const a of poolAccounts.splice(0)) releaseTestAccount(a);
  });

  async function fakeLink(flags = ''): Promise<FakeServer> {
    const fake = await linkFakeServer({ flags });
    cleanup.push(() => fake.squit());
    return fake;
  }

  function track<T extends Client>(c: T): T {
    cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
    return c;
  }

  it('1: MD !sessid applies to an Fz-introduced user that is actually behind Fz', async () => {
    // 'v': the hub sends NO compact @A tag at all -- so no ,S sessid
    // segment either -- to a link that is not IRCv3-aware (matching
    // fake-server.ts's own doc comment); we need to plant our own ,S tag
    // on Fz's own N for the introduced user below.
    const fake = await fakeLink('v');
    const key = `w4s1${uniqueId().slice(0, 6)}`;
    const nick = `fzu1${uniqueId().slice(0, 6)}`;
    const sessid = `w4fzs1${uniqueId()}`;
    introduceSessionUser(fake, nick, sessid);
    await fake.roundTrip(); // the N above is fully processed before the next line

    fake.send(`${fake.numeric} MD !${sessid} ${key} * :hello-session`);
    await fake.roundTrip();

    const obs = track(await plainClient());
    expect(await mdGet(obs, nick, key)).toBe('hello-session');
  });

  it('2: 0 matches, and >=2 matches, are neither applied nor seen', async () => {
    const fake = await fakeLink('v'); // needs the ,S tag on N bursts -- see case 1

    // Zero matches: a session id nobody holds.
    const key0 = `w4s2z${uniqueId().slice(0, 6)}`;
    const { c: c0 } = await sessionClient(fake, key0, 'w4s2z');
    track(c0);
    fake.send(`${fake.numeric} MD !nosuchsession${uniqueId()} ${key0} * :zero-match`);
    expect(await neverSees(c0, new RegExp(`${key0} \\* :zero-match`))).toBe(true);
    await fake.roundTrip();
    expect(fake.alive).toBe(true);

    // >= 2 matches: a second (fake-introduced) client adopts the SAME
    // session id via its own N's ,S tag -- now two IsUser && !IsAccount
    // clients share it.
    const key2 = `w4s2m${uniqueId().slice(0, 6)}`;
    const { c: c2, sessid: sessid2 } = await sessionClient(fake, key2, 'w4s2m');
    track(c2);
    const remoteNick = `fzsh${uniqueId().slice(0, 6)}`;
    const remoteNumeric = fake.numeric + p10b64(77, 3);
    const ts = Math.floor(Date.now() / 1000);
    const tag = `@A${p10b64(BigInt(Date.now()), 7)}${fake.msgid(50)},S${sessid2} `;
    fake.send(`${tag}${fake.numeric} N ${remoteNick} 1 ${ts} fz fuzz.example +i B]AAAB ${remoteNumeric} :fake user`);
    await fake.roundTrip(); // the N above is fully processed before the next line

    fake.send(`${fake.numeric} MD !${sessid2} ${key2} * :multi-match`);
    expect(await neverSees(c2, new RegExp(`${key2} \\* :multi-match`))).toBe(true);
    await fake.roundTrip();
    expect(fake.alive).toBe(true);
  });

  it('3: an authenticated client is never written from a session target', async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const fake = await fakeLink('v'); // needs the ,S tag on N bursts -- see case 1
    const key = `w4s3${uniqueId().slice(0, 6)}`;
    const nick = uniqueNick('w4s3');
    const from = fake.mark();
    const c = track(await saslClient(A, nick, ['sasl', 'batch', 'draft/metadata-2']));
    const sessid = await sessidOfNick(fake, nick, from);

    fake.send(`${fake.numeric} MD !${sessid} ${key} * :should-not-apply`);
    await fake.roundTrip();

    expect(await mdGet(c, '*', key)).toBeNull();
  });

  it('4: MD ? seq A account returns rows, a tombstone, a marker and MD .', async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const fake = await fakeLink('v'); // IRCv3-aware: the hub will reply
    const key1 = `w4p1${uniqueId().slice(0, 6)}`;
    const key2 = `w4p2${uniqueId().slice(0, 6)}`;
    const chan = uniqueChannel('w4pc');
    const c = track(await saslClient(A, uniqueNick('w4p4'),
      ['sasl', 'draft/metadata-2', 'batch', 'draft/read-marker']));

    c.send(`METADATA * SET ${key1} :pull-value-1`);
    await c.waitForLine(new RegExp(` 761 .*${key1}`), 5000);
    c.send(`METADATA * SET ${key2} :temp`);
    await c.waitForLine(new RegExp(` 761 .*${key2}`), 5000);
    c.send(`METADATA * SET ${key2}`); // delete -> tombstone
    await c.waitForLine(new RegExp(` 766 .*${key2}`), 5000);
    c.send(`JOIN ${chan}`);
    await c.waitForLine(new RegExp(` 366 \\S+ ${chan} `), 10000);
    c.send(`MARKREAD ${chan} timestamp=2025-01-01T00:00:01.000Z`);
    await c.waitForLine(/MARKREAD/, 5000);
    await sleep(500); // let the stamped writes settle before pulling

    // Every page: a pool account holds more than one page of rows.
    const { rows, first } = await pullAll(fake, A.account, 'A', 7);

    expect(rows.some(r => r.key === key1 && r.vis === '*' && r.value === 'pull-value-1')).toBe(true);
    expect(rows.some(r => r.key === key2 && r.vis === 'D')).toBe(true);
    expect(first.lines.some(l => new RegExp(`MR ${A.account} ${chan} `).test(l)),
      'the marker comes with the first answer').toBe(true);
    expect(first.lines.some(l => / MD \. 7(\s|$)/.test(l))).toBe(true);

    c.send(`METADATA * SET ${key1}`); // cleanup
  });

  it('5: MD ? from a non-direct source (not the link itself) is ignored', async () => {
    const fake = await fakeLink('v');
    const from = fake.mark();
    // The prefix is the HUB's own numeric, not the fake server's -- sptr
    // resolves to something other than cptr (the link this arrived on).
    fake.send(`${fake.hubNumeric} MD ? 99 A nosuch${uniqueId()}=${FP_NONE}`);
    await fake.roundTrip();

    const anyReply = fake.lines.slice(from).some(l => / MD \. 99(\s|$)/.test(l));
    expect(anyReply).toBe(false);
    expect(fake.alive).toBe(true);
  });

  it('6: a pull reply never reaches a non-IRCv3-aware link', async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const fake = await fakeLink(); // no 'v' flag: not IRCv3-aware
    const key = `w4p6${uniqueId().slice(0, 6)}`;
    const c = track(await saslClient(A, uniqueNick('w4p6'), ['sasl', 'batch', 'draft/metadata-2']));
    c.send(`METADATA * SET ${key} :x`);
    await c.waitForLine(new RegExp(` 761 .*${key}`), 5000);

    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? 5 A ${A.account}=${FP_NONE}`);
    await fake.roundTrip();

    const anyMd = fake.lines.slice(from).some(l => / MD [=.]/.test(l) || / MR /.test(l));
    expect(anyMd).toBe(false);

    c.send(`METADATA * SET ${key}`); // cleanup
  });

  it('7: MD !sessid for a hub-local client is not applied, and the leaf never sees it', async () => {
    const fake = await fakeLink('v');
    const key = `w4o7${uniqueId().slice(0, 6)}`;
    const { c, sessid } = await hubLocalClient(fake, 'w4o7');
    track(c);

    const since = new Date().toISOString();
    // h lives on the HUB, not on Fz -- cli_user(h)->server is the hub's
    // own Client, never Fz's, so the origin guard must drop this
    // regardless of the (correct) single-match count.
    fake.send(`${fake.numeric} MD !${sessid} ${key} * :illegal-write`);
    await fake.roundTrip();
    await sleep(500); // let the leaf's own log catch up

    expect(await mdGet(c, '*', key)).toBeNull();

    const leafLog = dockerLogsSince('nefarious2', since);
    expect(leafLog.includes(key), 'the leaf never parsed a line naming this key').toBe(false);
  });

  it('8: a value over this server\'s limit from a legitimate sender is applied and relayed (the limit is the writing server\'s)', async () => {
    const fake = await fakeLink('v');
    const key = `w4o8${uniqueId().slice(0, 6)}`;
    const nick = `fzu8${uniqueId().slice(0, 6)}`;
    const sessid = `w4fzo8${uniqueId()}`;
    introduceSessionUser(fake, nick, sessid);
    await fake.roundTrip();

    // FEAT_METADATA_MAX_VALUE_BYTES defaults to 300.
    const big = 'x'.repeat(400);
    const since = new Date().toISOString();
    fake.send(`${fake.numeric} MD !${sessid} ${key} * :${big}`);
    await fake.roundTrip();

    // The limits are the writing server's (owner, 2026-11-24; metadata
    // audit item 3): a peer's row over this server's own
    // METADATA_MAX_VALUE_BYTES is applied -- refusing it would leave the
    // hub apart from the rest of the network for good.  Only a value that
    // cannot be a row (not UTF-8, over 1023 bytes) or a key past the
    // ceiling is refused, and still relayed.
    const obs = track(await plainClient());
    expect(await mdGet(obs, nick, key)).toBe(big);

    // Relayed to the hub's other IRCv3-aware server link (nefarious2,
    // kept up and linked for this file's bed).
    await sleep(500); // let nefarious2's own parse log catch up
    const leafLog = dockerLogsSince('nefarious2', since);
    expect(leafLog.includes(key), 'nefarious2 receives the relayed line').toBe(true);
  });

  /* W4 push-1 fix-wave N3: the stamped "=account" row's chunk reassembly
   * against a NON-compliant sender (a compliant one never interleaves two
   * rows' pieces on one link, never drops a flags token). Rows go to a
   * pool account with a live client on the hub, read back with GET *. */

  /** A stamp the hub will not refuse as ahead of its clock (same host). */
  function stampNow(offsetMs = 0): string {
    return `${Date.now() + offsetMs}.0.4093`;
  }

  it('9: a row whose head has no flags token is not merged from its tail (N3(c))', async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const fake = await fakeLink('v');
    const key = `w4n3c${uniqueId().slice(0, 6)}`;
    const c = track(await saslClient(A, uniqueNick('w4n3c'), ['sasl', 'batch', 'draft/metadata-2']));
    const st = stampNow();

    fake.send(`${fake.numeric} MD =${A.account} ${st} ${key}`);          // head: no flags token
    fake.send(`${fake.numeric} MD =${A.account} ${st} ${key} * :tail`);  // its tail
    await fake.roundTrip();
    expect(await mdGet(c, '*', key), "the tail was not taken as the row's whole value").toBeNull();

    // Positive control: a whole row (a newer stamp) on the same link is taken.
    fake.send(`${fake.numeric} MD =${A.account} ${stampNow(1)} ${key} * :whole`);
    await fake.roundTrip();
    expect(await mdGet(c, '*', key)).toBe('whole');
    fake.send(`${fake.numeric} MD =${A.account} ${stampNow(2)} ${key} D`); // cleanup
    await fake.roundTrip();
  });

  it("10: a refused last piece does not swallow the row's next delivery (N3(b))", async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const fake = await fakeLink('v');
    const key = `w4n3b${uniqueId().slice(0, 6)}`;
    const c = track(await saslClient(A, uniqueNick('w4n3b'), ['sasl', 'batch', 'draft/metadata-2']));
    const st = stampNow();

    // "x" is no flags token, and a one-character token carries no "+":
    // refused, and no piece of the row follows it.
    fake.send(`${fake.numeric} MD =${A.account} ${st} ${key} x :v1`);
    await fake.roundTrip();
    expect(await mdGet(c, '*', key), 'the refused line was not applied').toBeNull();
    // The same row again, well-formed: taken, not swallowed.
    fake.send(`${fake.numeric} MD =${A.account} ${st} ${key} * :v1`);
    await fake.roundTrip();
    expect(await mdGet(c, '*', key)).toBe('v1');
    fake.send(`${fake.numeric} MD =${A.account} ${stampNow(1)} ${key} D`); // cleanup
    await fake.roundTrip();
  });

  it('11: nested interruptions discard each interrupted row (N3(a))', async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const fake = await fakeLink('v');
    const id = uniqueId().slice(0, 6);
    const kx = `w4n3x${id}`, ky = `w4n3y${id}`, kz = `w4n3z${id}`;
    const c = track(await saslClient(A, uniqueNick('w4n3a'), ['sasl', 'batch', 'draft/metadata-2']));
    const st = stampNow();
    const md = (k: string, flags: string, piece: string) =>
      fake.send(`${fake.numeric} MD =${A.account} ${st} ${k} ${flags} :${piece}`);

    md(kx, '*+', 'xh'); // X starts
    md(ky, '*+', 'yh'); // Y interrupts X
    md(kz, '*+', 'zh'); // Z interrupts Y
    md(kx, '*', 'xt');  // X's tail
    md(ky, '*', 'yt');  // Y's tail
    md(kz, '*', 'zt');  // Z completes
    await fake.roundTrip();
    expect(await mdGet(c, '*', kx), "X's tail was not taken as X's whole value").toBeNull();
    expect(await mdGet(c, '*', ky), "Y's tail was not taken as Y's whole value").toBeNull();
    expect(await mdGet(c, '*', kz), 'Z, never interrupted, arrives whole').toBe('zhzt');
    fake.send(`${fake.numeric} MD =${A.account} ${stampNow(1)} ${kz} D`); // cleanup
    await fake.roundTrip();
  });

  it('12: last_present rides no burst row or pull reply, and CLEAR leaves it (M-2)', async () => {
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const ctl = `w4m2${uniqueId().slice(0, 6)}`;
    const c = track(await saslClient(A, uniqueNick('w4m2'),
      ['sasl', 'draft/metadata-2', 'batch']));
    // The account has a last_present row (the only live way to make one:
    // account_conn.c, its old writer, is not in the build) and an
    // ordinary key beside it.
    c.send('METADATA * SET last_present :1700000000');
    await c.waitForLine(/ 761 .*last_present/, 5000);
    c.send(`METADATA * SET ${ctl} :control`);
    await c.waitForLine(new RegExp(` 761 .*${ctl}`), 5000);
    await sleep(500);
    cleanup.push(() => {
      try { c.send('METADATA * SET last_present'); c.send(`METADATA * SET ${ctl}`); } catch { /* */ }
    });

    // Burst: the fake links after the writes, so the hub bursts c with
    // the account's rows -- the ones outside the key cap.
    const fake = await fakeLink('v');
    const lp = new RegExp(`MD =${A.account} \\S+ last_present `, 'i');
    const ctlRow = new RegExp(`MD =${A.account} \\S+ ${ctl} `, 'i');
    // The burst is everything up to the hub's EB.
    const eb = await fake.waitFor(l => / EB$/.test(l) || / EB /.test(l), 15000, 0);
    const burst = fake.lines.slice(0, fake.lines.indexOf(eb));
    expect(burst.some(l => ctlRow.test(l)),
      'the burst leaves out the ordinary key: it counts toward the key cap, so the end-of-burst pull brings it').toBe(false);
    expect(fake.lines.filter(l => lp.test(l)), 'the burst carries no last_present row').toHaveLength(0);

    // Pull reply.
    const reply = (await pullAll(fake, A.account, 'R', 12)).lines;
    expect(reply.some(l => ctlRow.test(l)), 'the pull reply carries the ordinary key').toBe(true);
    expect(reply.filter(l => lp.test(l)), 'the pull reply carries no last_present row').toHaveLength(0);

    // CLEAR: the ordinary key goes out as a tombstone, last_present does not.
    const from2 = fake.mark();
    c.send('METADATA * CLEAR');
    await fake.waitFor(l => new RegExp(`MD =${A.account} \\S+ ${ctl} D(\\s|$)`, 'i').test(l), 10000, from2);
    await sleep(1500);
    expect(fake.lines.slice(from2).filter(l => lp.test(l)), 'CLEAR sends no last_present tombstone').toHaveLength(0);
  });
  it("13: in step: an asker whose fingerprint equals the hub's gets no rows (scope A keeps the markers)", async () => {
    const { c, acct } = await registeredClient('b4s', created, ['draft/read-marker']);
    track(c);
    const id = uniqueId().slice(0, 6);
    // The third key is set in mixed case: the store folds it, and so does
    // the row line (the answer walks the store's own keys).
    const keys = [`b4sa${id}`, `b4sb${id}`, `B4Mix${id}`];
    for (const k of keys) expect(await setKeyPaced(c, k, `v-${k}`)).toMatch(/ 761 /);
    const chan = uniqueChannel('b4s');
    c.send(`JOIN ${chan}`);
    await c.waitForLine(new RegExp(` 366 \\S+ ${chan} `), 10000);
    c.send(`MARKREAD ${chan} timestamp=2025-01-01T00:00:01.000Z`);
    await c.waitForLine(/MARKREAD/, 5000);
    await sleep(500); // let the stamped writes settle before pulling

    const fake = await fakeLink('v');
    const all = await pullAll(fake, acct, 'A', 21);
    expect(all.pages, 'a few rows fit one page: no MD +').toBe(1);
    for (const k of keys)
      expect(all.rows.some(r => r.key === k.toLowerCase() && r.vis === '*' && r.value === `v-${k}`),
        `row ${k}`).toBe(true);
    expect(all.rows.some(r => r.key === keys[2]), 'the row line carries the folded key').toBe(false);

    // Asked again with the fingerprint of what arrived: nothing but the
    // marker and the end.
    const fp = mdFingerprint(all.rows);
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? 22 A ${acct}=${fp}`);
    const again = await readAnswer(fake, acct, 22, from);
    expect(again.rows, `no rows for an asker in step (${fp})`).toHaveLength(0);
    expect(again.more).toBeNull();
    // The answer's own lines are those naming the account or sequence 22
    // (other traffic -- the client's away change, an attach ask of another
    // account, a relayed row -- may fall in the window): nothing but MR
    // lines and MD . among them.
    const own = new RegExp(` MD =${acct} | MD \\+ 22 | MR ${acct} | MD \\. 22(\\s|$)`);
    expect(again.lines.filter(l => own.test(l))
                      .filter(l => !/ MR /.test(l) && !/ MD \. 22(\s|$)/.test(l)),
      'the answer holds nothing but MR lines and MD .').toEqual([]);
    expect(again.lines.some(l => new RegExp(`MR ${acct} ${chan} `).test(l)),
      'scope A still carries the read marker').toBe(true);

    // A fingerprint that differs (one row short) gets the rows again.
    const from2 = fake.mark();
    fake.send(`${fake.numeric} MD ? 23 R ${acct}=${mdFingerprint(all.rows.slice(1))}`);
    const differs = await readAnswer(fake, acct, 23, from2);
    expect(differs.rows).toHaveLength(all.rows.length);
  }, 90000);

  describe('a page at a time (140 keys on one account)', () => {
    const N = 140;
    /** Sorts before any key the server writes for an account by itself. */
    const keyOf = (i: number): string => `a0pg${String(i).padStart(3, '0')}`;
    let oper: Client | null = null;
    let owner: Client | null = null;
    let acct = '';

    beforeAll(async () => {
      const o = await createClientOnServer(PRIMARY_SERVER);
      oper = o;
      await o.capLs();
      o.capEnd();
      o.register(uniqueNick('b4op'));
      await o.waitForNumeric('001', 15000);
      o.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await o.waitForNumeric('381', 20000);
      // 140 keys on one account: over the default cap of 20.
      expect(await operFeature(o, 'SET METADATA_MAX_KEYS 200', 'METADATA_MAX_KEYS')).toBe('200');

      const r = await registeredClient('b4p', created);
      owner = r.c;
      acct = r.acct;
      for (let i = 0; i < N; i++) {
        const raw = await setKeyPaced(owner, keyOf(i), `v${i}`);
        if (!/ 761 /.test(raw)) throw new Error(`SET ${keyOf(i)}: ${raw}`);
      }
      await sleep(500);
    }, 300000);

    afterAll(async () => {
      try {
        if (oper) await operFeature(oper, 'RESET METADATA_MAX_KEYS', 'METADATA_MAX_KEYS');
      } catch { /* gone */ }
      for (const c of [owner, oper]) {
        try { c?.send('QUIT'); } catch { /* gone */ }
        try { c?.close(); } catch { /* gone */ }
      }
    });

    it('14: differs: the first page, 128 rows in key order, then MD +', async () => {
      const fake = await fakeLink('v');
      const from = fake.mark();
      fake.send(`${fake.numeric} MD ? 31 R ${acct}=${FP_NONE}`);
      const page = await readAnswer(fake, acct, 31, from);

      expect(page.rows.map(r => r.key)).toEqual(Array.from({ length: 128 }, (_, i) => keyOf(i)));
      expect(page.rows.every((r, i) => r.vis === '*' && r.value === `v${i}`)).toBe(true);
      expect(page.more, 'MD + names the last key sent').toBe(keyOf(127));
      const lastRow = page.lines.map(l => / MD =/.test(l)).lastIndexOf(true);
      const plus = page.lines.findIndex(l => / MD \+ 31 /.test(l));
      expect(plus, 'MD + after the rows, before MD .').toBeGreaterThan(lastRow);
      expect(plus).toBeLessThan(page.lines.length - 1);
    });

    it('15: continuation: the rows after the key, and no MD +', async () => {
      const fake = await fakeLink('v');
      const from = fake.mark();
      fake.send(`${fake.numeric} MD ? 32 R ${acct}=+${keyOf(127)}`);
      const page = await readAnswer(fake, acct, 32, from);

      expect(page.rows.slice(0, N - 128).map(r => r.key))
        .toEqual(Array.from({ length: N - 128 }, (_, i) => keyOf(128 + i)));
      // Anything after them is a key the server wrote itself, never one of ours.
      expect(page.rows.slice(N - 128).filter(r => r.key.startsWith('a0pg'))).toHaveLength(0);
      expect(page.rows.every(r => r.key > keyOf(127)), 'strictly after the key').toBe(true);
      expect(page.more, 'the end reached: no MD +').toBeNull();
    });

    it('16: a deletion marker is paged like a row', async () => {
      const gone = keyOf(64);
      expect(await setKeyPaced(owner!, gone, null)).toMatch(/ 766 /);
      await sleep(500);

      const fake = await fakeLink('v');
      const all = await pullAll(fake, acct, 'R', 41);
      expect(all.pages).toBe(2);
      // Still 128 rows on the first page, the marker at its key's place.
      expect(all.first.rows.map(r => r.key)).toEqual(Array.from({ length: 128 }, (_, i) => keyOf(i)));
      expect(all.first.rows[64]).toMatchObject({ key: gone, vis: 'D' });
      expect(all.rows.filter(r => r.key === gone)).toHaveLength(1);
      const live = all.rows.filter(r => r.key.startsWith('a0pg') && r.vis !== 'D').map(r => r.key);
      expect(live).toEqual(Array.from({ length: N }, (_, i) => keyOf(i)).filter(k => k !== gone));
    }, 60000);
  });

  it('17: the old form (a bare account name) is refused: no answer, the link stays, a later ask is answered', async () => {
    const fake = await fakeLink('v');
    const acct = `nosuch${uniqueId()}`;
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? 5 A ${acct}`);
    await fake.roundTrip();
    expect(fake.lines.slice(from).some(l => / MD \. 5(\s|$)/.test(l)), 'no answer to the old form').toBe(false);
    expect(fake.alive).toBe(true);

    const from2 = fake.mark();
    fake.send(`${fake.numeric} MD ? 6 R ${acct}=${FP_NONE}`);
    const ans = await readAnswer(fake, acct, 6, from2);
    expect(ans.rows).toHaveLength(0);
  });

  /* Task B5: the hub is the asker.  Each case uses an account name made
   * for the run (no Keycloak account: a fake-introduced user carries it),
   * so the hub holds exactly the rows the case gives it, and no earlier
   * pull of it sits in the hub's 60 s attach-pull window. */

  it('18: the hub asks with a fingerprint of the rows it holds', async () => {
    const fake = await fakeLink('v');
    const acct = `b5f${uniqueId()}`.slice(0, 15);
    const id = uniqueId().slice(0, 6);
    // One key in mixed case: the hub stores (and fingerprints) it folded.
    const keys = [`b5fa${id}`, `b5fb${id}`, `B5Fc${id}`];
    keys.forEach((k, i) => fake.send(`${fake.numeric} MD =${acct} ${stampNow(i)} ${k} * :v-${k}`));
    await fake.roundTrip();

    // The fake reads back what the hub holds, and fingerprints it.
    const all = await pullAll(fake, acct, 'R', 51);
    expect(all.rows.map(r => r.key).sort()).toEqual(keys.map(k => k.toLowerCase()).sort());
    const fp = mdFingerprint(all.rows);
    expect(fp.startsWith('3.')).toBe(true);

    const from = fake.mark();
    introduceAccountUser(fake, acct);
    const ask = await hubAsk(fake, acct, from);
    expect(ask.seq).toBe('0');
    expect(ask.scope).toBe('R');
    expect(ask.item, "the ask carries the hub's fingerprint of the account").toBe(fp);
  });

  it('19: the hub follows MD + to the next page and takes its rows', async () => {
    const fake = await fakeLink('v');
    const acct = `b5m${uniqueId()}`.slice(0, 15);
    const id = uniqueId().slice(0, 6);
    const keys = [`b5ma${id}`, `b5mb${id}`, `b5mc${id}`];

    const from = fake.mark();
    const { nick } = introduceAccountUser(fake, acct);
    const ask = await hubAsk(fake, acct, from);
    expect(ask.item, 'the hub holds nothing of a new account').toBe(FP_NONE);

    // The first page: two rows, then "more after the second".
    const from2 = fake.mark();
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(0)} ${keys[0]} * :v0`);
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(1)} ${keys[1]} * :v1`);
    fake.send(`${fake.numeric} MD + 0 ${acct} ${keys[1]}`);
    fake.send(`${fake.numeric} MD . 0`);
    const next = await hubAsk(fake, acct, from2);
    expect(next.seq).toBe('0');
    expect(next.scope).toBe('R');
    expect(next.item, 'the continuation names the key MD + named').toBe(`+${keys[1]}`);

    // The last page.
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(2)} ${keys[2]} * :v2`);
    fake.send(`${fake.numeric} MD . 0`);
    await fake.roundTrip();

    const obs = track(await plainClient());
    for (let i = 0; i < keys.length; i++)
      expect(await mdGet(obs, nick, keys[i]), keys[i]).toBe(`v${i}`);
  });

  it('20: no progress, no loop: MD + naming the key just asked is not followed', async () => {
    const fake = await fakeLink('v');
    const acct = `b5n${uniqueId()}`.slice(0, 15);
    const id = uniqueId().slice(0, 6);
    const keys = [`b5na${id}`, `b5nb${id}`];

    const from = fake.mark();
    introduceAccountUser(fake, acct);
    await hubAsk(fake, acct, from);

    const from2 = fake.mark();
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(0)} ${keys[0]} * :v0`);
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(1)} ${keys[1]} * :v1`);
    fake.send(`${fake.numeric} MD + 0 ${acct} ${keys[1]}`);
    fake.send(`${fake.numeric} MD . 0`);
    const next = await hubAsk(fake, acct, from2);
    expect(next.item).toBe(`+${keys[1]}`);

    // The continuation's answer names the same key again: no progress.
    const from3 = fake.mark();
    fake.send(`${fake.numeric} MD + 0 ${acct} ${keys[1]}`);
    fake.send(`${fake.numeric} MD . 0`);
    await fake.roundTrip();
    await sleep(3000);
    const asks = fake.lines.slice(from3).filter(l => new RegExp(` MD \\? \\S+ \\S+ ${acct}=`).test(l));
    expect(asks, 'no further ask for the account').toEqual([]);
    expect(fake.alive).toBe(true);
  });

  /* Task B5 fix round 1: the end-of-burst sweep's pages (the fake answers
   * the hub's sweep of it: a user logged in on the hub before the fake
   * links is among the accounts asked, with a non-zero sequence). */

  it('21: the sweep follows MD + once the answer ends, one request in flight', async () => {
    const { c, acct } = await registeredClient('b5w', created);
    track(c);
    const id = uniqueId().slice(0, 6);
    const keys = [`b5wa${id}`, `b5wb${id}`, `b5wc${id}`];
    const since = new Date().toISOString();
    const fake = await fakeLink('v');
    const row = (i: number) =>
      fake.send(`${fake.numeric} MD =${acct} ${stampNow(i)} ${keys[i]} * :v${i}`);

    const { asks, end } = await runSweep(fake, acct, since, (a) => {
      if (a.items === `${acct}=+${keys[1]}`) {     // the continuation
        row(2);
        fake.send(`${fake.numeric} MD . ${a.seq}`);
      } else {                                     // the batch with the account
        row(0);
        row(1);
        fake.send(`${fake.numeric} MD + ${a.seq} ${acct} ${keys[1]}`);
        fake.send(`${fake.numeric} MD . ${a.seq}`);
      }
    });

    const mine = asks.findIndex(a => a.items.split(',').some(it => it.startsWith(`${acct}=`) && !it.startsWith(`${acct}=+`)));
    expect(mine, 'the sweep asks for the account').toBeGreaterThanOrEqual(0);
    const next = asks[mine + 1];
    expect(next?.items, 'the next request is the continuation, nothing between').toBe(`${acct}=+${keys[1]}`);
    expect(next.scope).toBe('R');
    expect(Number(next.seq)).toBeGreaterThan(Number(asks[mine].seq));
    // Two answers carried rows (2, then 1): 2 pages, 3 rows; every other
    // account was answered with nothing: in step.
    expect(end.requests).toBe(asks.length);
    expect(end.pages).toBe(2);
    expect(end.rows).toBe(3);
    expect(end.inStep).toBe(end.accounts - 1);
    for (let i = 0; i < keys.length; i++)
      expect(await mdGet(c, '*', keys[i]), keys[i]).toBe(`v${i}`);
  }, 120000);

  it('22: the sweep does not follow a repeated key, and still finishes', async () => {
    const { c, acct } = await registeredClient('b5r', created);
    track(c);
    const id = uniqueId().slice(0, 6);
    const keys = [`b5ra${id}`, `b5rb${id}`];
    const since = new Date().toISOString();
    const fake = await fakeLink('v');

    const { asks, end } = await runSweep(fake, acct, since, (a) => {
      if (a.items === `${acct}=+${keys[1]}`) {     // the continuation: the same key again, no row
        fake.send(`${fake.numeric} MD + ${a.seq} ${acct} ${keys[1]}`);
        fake.send(`${fake.numeric} MD . ${a.seq}`);
      } else {
        keys.forEach((k, i) => fake.send(`${fake.numeric} MD =${acct} ${stampNow(i)} ${k} * :v${i}`));
        fake.send(`${fake.numeric} MD + ${a.seq} ${acct} ${keys[1]}`);
        fake.send(`${fake.numeric} MD . ${a.seq}`);
      }
    });

    const cont = asks.findIndex(a => a.items === `${acct}=+${keys[1]}`);
    expect(cont, 'the first MD + is followed').toBeGreaterThanOrEqual(0);
    expect(asks.slice(cont + 1).filter(a => a.items.includes(`${acct}=`)), 'no further ask').toEqual([]);
    await sleep(3000);
    expect(fake.lines.filter(l => new RegExp(` MD \\? \\S+ \\S+ ${acct}=\\+`).test(l)),
      'one continuation ask, no second').toHaveLength(1);
    expect(end.pages).toBe(1);
    expect(end.rows).toBe(2);
    expect(dockerLogsSince('nefarious', since)).toContain(
      `named key ${keys[1]} for more of account ${acct}, not past the last key asked after (${keys[1]})`);
  }, 120000);

  it('23: a sequence-0 continuation that brings no row and says more is not followed', async () => {
    const fake = await fakeLink('v');
    const acct = `b5e${uniqueId()}`.slice(0, 15);
    const id = uniqueId().slice(0, 6);
    const keys = [`b5ea${id}`, `b5eb${id}`, `b5ez${id}`];
    const since = new Date().toISOString();

    const from = fake.mark();
    introduceAccountUser(fake, acct);
    await hubAsk(fake, acct, from);
    const from2 = fake.mark();
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(0)} ${keys[0]} * :v0`);
    fake.send(`${fake.numeric} MD =${acct} ${stampNow(1)} ${keys[1]} * :v1`);
    fake.send(`${fake.numeric} MD + 0 ${acct} ${keys[1]}`);
    fake.send(`${fake.numeric} MD . 0`);
    expect((await hubAsk(fake, acct, from2)).item).toBe(`+${keys[1]}`);

    // The continuation's answer: no row, and "more after" a later key.
    const from3 = fake.mark();
    fake.send(`${fake.numeric} MD + 0 ${acct} ${keys[2]}`);
    fake.send(`${fake.numeric} MD . 0`);
    await fake.roundTrip();
    await sleep(3000);
    expect(fake.lines.slice(from3).filter(l => new RegExp(` MD \\? \\S+ \\S+ ${acct}=`).test(l)),
      'no further ask for the account').toEqual([]);
    expect(dockerLogsSince('nefarious', since)).toContain(
      `named key ${keys[2]} for more of account ${acct} after a page with no row - not followed`);
  });

  it('24: an MD + 0 that matches no pull in progress is logged at INFO', async () => {
    const fake = await fakeLink('v');
    const acct = `b5q${uniqueId()}`.slice(0, 15);
    const since = new Date().toISOString();
    fake.send(`${fake.numeric} MD + 0 ${acct} b5qkey`);
    await fake.roundTrip();
    await sleep(500);
    expect(dockerLogsSince('nefarious', since)).toMatch(new RegExp(
      `\\[INFO\\]: metadata sync with ${fake.name.replace(/\./g, '\\.')}: MD \\+ 0 for account ${acct} matches no pull of it in progress - dropped`));
    expect(fake.lines.some(l => new RegExp(` MD \\? \\S+ \\S+ ${acct}=`).test(l)), 'nothing asked').toBe(false);
  });
});
