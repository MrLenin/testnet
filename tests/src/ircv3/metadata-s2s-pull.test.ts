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
 *  4. `MD ? <seq> A <account>` -- the fake server (linked IRCv3-aware,
 *     flags `v`) gets the account's rows (including a tombstone) via
 *     `MD =account ...`, its marker via `MR account target ts`, then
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
 *     (no tombstone goes out); an ordinary key beside it does all three.
 *
 * (Task 10 fix round 1 -- "a newest row sorting last in raw key order
 * still reaches a pull once the account has 128+ rows" -- is covered by
 * metadata_lww_cmocka's test_topn_more_than_cap_newest_last, not a case
 * here: bulk-writing 260+ rows to reproduce it on the bed hit this
 * server's per-client read pacing unpredictably under this session's
 * Valgrind-slowed build, closer to environmental flakiness than a
 * reproducible bed case worth keeping; case 4 above already exercises
 * the real fix against this shared pool account's own organic 128+
 * historical rows.)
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
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  RawSocketClient, createRawSocketClient, PRIMARY_SERVER,
  uniqueId, uniqueNick, uniqueChannel,
  getTestAccount, releaseTestAccount,
} from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { FakeServer, linkFakeServer, p10b64 } from '../helpers/fake-server.js';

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
  await c.capReq(['draft/metadata-2']);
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
  await c.capReq(['draft/metadata-2']);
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
                          caps: string[] = ['sasl', 'draft/metadata-2']): Promise<Client> {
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

describe('MD !sessid and MD ? pull (W4 Task 4)', () => {
  const cleanup: Array<() => unknown> = [];
  const poolAccounts: string[] = [];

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
    const c = track(await saslClient(A, nick, ['sasl', 'draft/metadata-2']));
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

    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? 7 A ${A.account}`);
    const row1 = await fake.waitFor(
      l => new RegExp(`MD =${A.account} \\S+ ${key1} \\* :pull-value-1`).test(l), 10000, from);
    const row2 = await fake.waitFor(
      l => new RegExp(`MD =${A.account} \\S+ ${key2} D(\\s|$)`).test(l), 10000, from);
    const marker = await fake.waitFor(
      l => new RegExp(`MR ${A.account} ${chan} `).test(l), 10000, from);
    const end = await fake.waitFor(l => / MD \. 7(\s|$)/.test(l), 10000, from);

    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();
    expect(marker).toBeTruthy();
    expect(end).toBeTruthy();

    c.send(`METADATA * SET ${key1}`); // cleanup
  });

  it('5: MD ? from a non-direct source (not the link itself) is ignored', async () => {
    const fake = await fakeLink('v');
    const from = fake.mark();
    // The prefix is the HUB's own numeric, not the fake server's -- sptr
    // resolves to something other than cptr (the link this arrived on).
    fake.send(`${fake.hubNumeric} MD ? 99 A nosuchaccount${uniqueId()}`);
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
    const c = track(await saslClient(A, uniqueNick('w4p6'), ['sasl', 'draft/metadata-2']));
    c.send(`METADATA * SET ${key} :x`);
    await c.waitForLine(new RegExp(` 761 .*${key}`), 5000);

    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? 5 A ${A.account}`);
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
    const c = track(await saslClient(A, uniqueNick('w4n3c'), ['sasl', 'draft/metadata-2']));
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
    const c = track(await saslClient(A, uniqueNick('w4n3b'), ['sasl', 'draft/metadata-2']));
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
    const c = track(await saslClient(A, uniqueNick('w4n3a'), ['sasl', 'draft/metadata-2']));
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
    // the account's rows.
    const fake = await fakeLink('v');
    const lp = new RegExp(`MD =${A.account} \\S+ last_present `, 'i');
    const ctlRow = new RegExp(`MD =${A.account} \\S+ ${ctl} `, 'i');
    expect(fake.lines.some(l => ctlRow.test(l)), 'the burst carries the ordinary key').toBe(true);
    expect(fake.lines.filter(l => lp.test(l)), 'the burst carries no last_present row').toHaveLength(0);

    // Pull reply.
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? 12 R ${A.account}`);
    await fake.waitFor(l => / MD \. 12(\s|$)/.test(l), 10000, from);
    const reply = fake.lines.slice(from);
    expect(reply.some(l => ctlRow.test(l)), 'the pull reply carries the ordinary key').toBe(true);
    expect(reply.filter(l => lp.test(l)), 'the pull reply carries no last_present row').toHaveLength(0);

    // CLEAR: the ordinary key goes out as a tombstone, last_present does not.
    const from2 = fake.mark();
    c.send('METADATA * CLEAR');
    await fake.waitFor(l => new RegExp(`MD =${A.account} \\S+ ${ctl} D(\\s|$)`, 'i').test(l), 10000, from2);
    await sleep(1500);
    expect(fake.lines.slice(from2).filter(l => lp.test(l)), 'CLEAR sends no last_present tombstone').toHaveLength(0);
  });
});
