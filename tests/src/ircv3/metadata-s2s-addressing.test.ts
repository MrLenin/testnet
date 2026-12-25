/**
 * W4 Task 3: stamped account metadata across the fork link.
 *
 * The stamped account store ("=account" MD rows, metadata_clock column
 * family) and the oper "*account" write now reach every client of an
 * account -- local or remote -- and a nick-addressed MD is applied only
 * when it actually comes from that nick's own server. Three cases:
 *
 *  1. A netjoin nick collision during a split: the loser's (A's) burst MD
 *     for the collided nick must not land on the survivor (B), locally or
 *     in B's own store -- the nick-form origin guard (ms_metadata).
 *  2. An oper "*account" write on the leaf reaches the account's replica
 *     on the hub -- metadata_account_put_versioned + apply_memory.
 *  3. A 64+ byte draft/persistence/... store key (from a long profile
 *     name) must not hide a later key at the next attach --
 *     metadata_account_list's break->continue fix.
 *
 * W4 Task 8 adds: a key set on one connection reaches the account's
 * connection on the other server; profile writes replicate (a profile
 * created on the leaf, a channels list longer than one S2S line); an
 * unauthenticated user's key still crosses (now by session id); and
 * METADATA * CLEAR leaves draft/persistence/ rows alone on both servers.
 *
 * Needs the linked bed (nefarious2); skips when the leaf is unreachable.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import {
  RawSocketClient,
  createClientOnServer,
  createRawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  type IRCMessage,
  type ServerConfig,
} from '../helpers/ircv3-client.js';
import { uniqueNick, uniqueId } from '../helpers/cap-bundles.js';
import { getTestAccount, releaseTestAccount, IRC_OPER } from '../helpers/x3-client.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { whoisAccount, leafAddress } from '../helpers/webhook-post.js';
import { acrossLeafSplit } from '../helpers/bed-control.js';
import { linkFakeServer } from '../helpers/fake-server.js';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A SASL-authenticated client with the draft/metadata-2 + persistence
 * caps W4 needs, with the bouncer hold preference turned off (pool
 * accounts must not keep a ghost around for the next checkout). */
async function saslClient(server: ServerConfig, acct: { account: string; password: string },
                          nick: string, ident: string): Promise<Client> {
  const client = await createClientOnServer(server);
  await client.capLs();
  await client.capReq(['sasl', 'draft/metadata-2', 'batch', 'draft/read-marker', 'draft/persistence']);

  const saslResult = await authenticateSaslPlain(client, acct.account, acct.password);
  if (!saslResult.success) {
    client.close();
    throw new Error(`SASL auth failed for ${acct.account}: ${saslResult.error}`);
  }

  client.capEnd();
  client.register(nick, ident);
  await client.waitForNumeric('001', 15000);
  await bouncerDisableHold(client);
  return client;
}

/** An unauthenticated client with draft/metadata-2 (plus batch: LIST's
 * replies are wrapped in a BATCH that send_batch_start/end silently skip
 * without CAP_BATCH active, including the +/- bracket itself, so a LIST
 * with zero visible keys would otherwise produce no wire output at all
 * for this client to terminate on). */
async function mdClient(server: ServerConfig, opts?: { nick?: string; ident?: string }): Promise<Client> {
  const client = await createClientOnServer(server);
  await client.capLs();
  await client.capReq(['draft/metadata-2', 'batch']);
  client.capEnd();
  client.register(opts?.nick ?? uniqueNick('w4o'), opts?.ident);
  await client.waitForNumeric('001', 15000);
  return client;
}

/** METADATA <target> GET <key>: the 761 value, or null on 766/FAIL. */
async function mdGet(c: Client, target: string, key: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`METADATA ${target} GET ${key}`);
  const msg: IRCMessage = await c.waitForParsedLine(
    (m) => m.command === '761' || m.command === '766' || m.command === 'FAIL',
    5000,
  );
  if (msg.command !== '761') return null;
  return msg.trailing ?? '';
}

/** METADATA <target> LIST: a key -> value map built from the 761 rows up to 762. */
async function mdList(c: Client, target: string): Promise<Record<string, string>> {
  /* LIST's replies are wrapped in a BATCH but RPL_METADATAEND (762) is
   * never actually sent anywhere in this codebase -- the only
   * terminator is the BATCH end line, which also fires for a target
   * with zero visible keys (no 761 lines at all). */
  c.clearRawBuffer();
  c.send(`METADATA ${target} LIST`);
  const result: Record<string, string> = {};
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const msg: IRCMessage = await c.waitForParsedLine(
      (m) => m.command === '761' || m.command === 'FAIL' ||
             (m.command === 'BATCH' && (m.params[0] ?? '').startsWith('-')),
      3000,
    );
    if (msg.command !== '761') break;
    const key = msg.params[2];
    if (key) result[key] = msg.trailing ?? '';
  }
  return result;
}

/** The raw lines of a WHOIS, up to (and including) 318 (RPL_ENDOFWHOIS). */
async function whoisLines(c: Client, nick: string): Promise<string[]> {
  c.clearRawBuffer();
  c.send(`WHOIS ${nick}`);
  const lines: string[] = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const line = await c.waitForLine(/ \d\d\d /, 8000);
    lines.push(line);
    if (/ 318 /.test(line)) break;
  }
  return lines;
}

/** Re-check `fn` every 500ms until `ok` holds, or `ms` runs out. A `fn`
 * rejection (e.g. mdList's own wait timing out because nothing matched
 * yet) counts as "not yet" rather than aborting the poll. */
async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (ok(await fn())) return true;
    } catch { /* not yet -- keep polling */ }
    await sleep(500);
  }
  return false;
}

/** PERSISTENCE PROFILE LIST: every profile line up to ENDOFLIST, joined
 * by newlines (`<name> parent=<parent>` per profile; `default` bare). */
async function profileList(c: Client): Promise<string> {
  c.clearRawBuffer();
  c.send('PERSISTENCE PROFILE LIST');
  const lines: string[] = [];
  for (;;) {
    const m: IRCMessage = await c.waitForParsedLine(
      (x) => x.command === 'PERSISTENCE' && x.params[0] === 'PROFILE' && x.params[1] !== undefined,
      5000,
    );
    if (m.params[1] === 'ENDOFLIST') break;
    lines.push(m.params.slice(1).join(' '));
  }
  return lines.join('\n');
}

/** PERSISTENCE PROFILE GET <name> <key>: the value ('' when unset), or
 * null on FAIL. */
async function profileGet(c: Client, name: string, key: string): Promise<string | null> {
  c.clearRawBuffer();
  c.send(`PERSISTENCE PROFILE GET ${name} ${key}`);
  const m: IRCMessage = await c.waitForParsedLine(
    (x) => (x.command === 'PERSISTENCE' && x.params[0] === 'PROFILE'
            && x.params[1] === name && x.params[2] === key) || x.command === 'FAIL',
    5000,
  );
  if (m.command === 'FAIL') return null;
  return m.params[3] ?? '';
}

/** The hub's STORED value of `account`'s `key`, read over S2S: a fake P10
 * leaf (helpers/fake-server.ts) pulls the account (`MD ? <seq> R`) and
 * reassembles the key's stamped row from its pieces (`*+`/`P+` = more
 * follow).  Unlike a client reply, which the 512-byte client line limit
 * cuts, this reads a value of any length whole.  null when the reply
 * has no live row for the key. */
async function hubStoredValue(account: string, key: string): Promise<string | null> {
  const fake = await linkFakeServer({ flags: 'v' });
  try {
    const seq = Math.floor(Math.random() * 1e6);
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? ${seq} R ${account}`);
    await fake.waitFor((l) => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), 10000, from);
    const row = new RegExp(`MD =${account} \\S+ ${key.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} (\\S+)(?: :(.*))?$`, 'i');
    let acc = '';
    let value: string | null = null;
    for (const line of fake.lines.slice(from)) {
      const m = line.match(row);
      if (!m) continue;
      const flags = m[1];
      if (flags === 'D') { acc = ''; value = null; continue; }
      acc += m[2] ?? '';
      if (!flags.endsWith('+')) { value = acc; acc = ''; }
    }
    return value;
  } finally {
    await fake.squit();
  }
}

/** PERSISTENCE REPLAY GET: the client setting (ON / OFF / DEFAULT). */
async function replaySetting(c: Client): Promise<string> {
  c.clearRawBuffer();
  c.send('PERSISTENCE REPLAY GET');
  const m: IRCMessage = await c.waitForParsedLine(
    (x) => x.command === 'PERSISTENCE' && x.params[0] === 'REPLAY' && x.params[1] === 'STATUS',
    5000,
  );
  return m.params[2] ?? '';
}

/**
 * An oper on `host`:`port` with draft/metadata-2 active -- the oper
 * "*account" write (mo_metadata) is gated on CapActive(sptr,
 * CAP_DRAFT_METADATA2) like every other METADATA subcommand, so a plain
 * createLeafOperClient() (no CAP REQ) can OPER but gets ERR_UNKNOWNCOMMAND
 * on METADATA.
 */
async function operClient(host: string, port: number): Promise<Client> {
  const client = await createRawSocketClient(host, port);
  await client.capLs();
  await client.capReq(['draft/metadata-2']);
  client.capEnd();
  client.register(uniqueNick('w4op'));
  await client.waitForNumeric('001', 15000);
  await sleep(1000); // let the post-001 welcome burst settle before OPER
  client.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await client.waitForLine(/ 381 /, 5000);
  return client;
}

describe('MD addressing across the fork link (W4)', () => {
  let hubOper!: Client;
  let leafOper!: Client;
  let secondaryAvailable = false;
  const clients: Client[] = [];
  const poolAccounts: string[] = [];

  function track<T extends Client>(c: T): T {
    clients.push(c);
    return c;
  }

  beforeAll(async () => {
    secondaryAvailable = await isSecondaryServerAvailable();
    if (!secondaryAvailable) return;
    hubOper = await operClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    const { host, port } = leafAddress();
    leafOper = await operClient(host, port);
  }, 30_000);

  afterEach(async () => {
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* already gone */ }
      try { c.close(); } catch { /* already closed */ }
    }
    clients.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  it('a burst MD for a collided nick does not land on the survivor', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    /* getTestAccount({requireFresh:true}) mints a name/password pair but
     * does not register it (that needs an X3Client + registerAndActivate,
     * ~15-20s) -- this test only needs two DISTINCT, already-active
     * accounts, which the pool already guarantees, so it checks out two
     * pool accounts instead and releases them afterward. */
    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const B = await getTestAccount();
    if (B.fromPool) poolAccounts.push(B.account);
    const X = uniqueNick('w4x');
    let b!: Client;

    /* Pool accounts recycle across runs and wipePoolAccountMetadata only
     * clears draft/persistence/hold -- an EARLIER run's "A" could have
     * left w4.collide on an account THIS run checks out as "B" (or vice
     * versa), which would make B's own GET fallback (metadata_get_client,
     * keyed by its own account) legitimately return it with no S2S
     * involved at all. Start clean on both accounts. */
    hubOper.send(`METADATA *${A.account} SET w4.collide`);
    hubOper.send(`METADATA *${B.account} SET w4.collide`);
    await sleep(300);

    await acrossLeafSplit(hubOper, async () => {
      b = track(await saslClient(PRIMARY_SERVER, B, X, 'w4b'));
      await sleep(1100); // A's nick TS strictly newer
      const a = track(await saslClient(SECONDARY_SERVER, A, X, 'w4a'));
      a.send('METADATA * SET w4.collide :from-A');
      await a.waitForLine(/ 761 .*w4\.collide/, 5000);
    });

    try {
      expect(await whoisAccount(hubOper, X), 'precondition: the hub kept B').toBe(B.account);
      const obs = track(await mdClient(PRIMARY_SERVER));
      expect(await mdGet(obs, X, 'w4.collide')).toBeNull();
      expect(Object.keys(await mdList(b, '*'))).not.toContain('w4.collide');
      b.send('QUIT');
      await sleep(1500);
      expect(await mdGet(obs, B.account, 'w4.collide')).toBeNull(); // B's store untouched
    } finally {
      // A's own write (the whole point of the test) must not leak into a
      // later run that recycles this pool account as someone else's "B".
      hubOper.send(`METADATA *${A.account} SET w4.collide`);
      hubOper.send(`METADATA *${B.account} SET w4.collide`);
    }
  }, 240_000);

  it("an oper *account write reaches the account's replica on the other server", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const X = uniqueNick('w4r');
    track(await saslClient(SECONDARY_SERVER, A, X, 'w4r'));
    const v = `v-${uniqueId()}`;

    leafOper.send(`METADATA *${A.account} SET w4.replica :${v}`);
    await leafOper.waitForLine(/ 761 .*w4\.replica/, 5000);

    const obs = track(await mdClient(PRIMARY_SERVER));
    expect(await poll(() => mdList(obs, X), (m) => m['w4.replica'] === v, 12000)).toBe(true);
    leafOper.send(`METADATA *${A.account} SET w4.replica`); // cleanup
  });

  it('a 64+ byte store key does not hide later keys at attach', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    /* uniqueId() is 8 hex chars (randomUUID().slice(0,8)): "w4long" + one
     * or two of them falls short of the 26+ name length needed to push
     * "draft/persistence/profile/<name>/auto-replay" past METADATA_KEY_LEN
     * (64) -- three gets to 30 chars, comfortably over that and under
     * PERSISTENCE_PROFILE_NAME_MAX (32). */
    const name = `w4long${uniqueId()}${uniqueId()}${uniqueId()}`.slice(0, 32);

    let c = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4l'), 'w4l'));
    c.send(`PERSISTENCE PROFILE CREATE ${name}`);
    await c.waitForLine(/PROFILE CREATED/, 5000);
    c.send(`PERSISTENCE PROFILE SET ${name} auto-replay on`);
    await sleep(500);
    c.send('METADATA * SET zz.after :still-here');
    await c.waitForLine(/ 761 .*zz\.after/, 5000);
    c.send('QUIT');
    await sleep(1000);

    c = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4l'), 'w4l'));
    expect((await mdList(c, '*'))['zz.after']).toBe('still-here');
    c.send(`PERSISTENCE PROFILE DELETE ${name}`);
    c.send('METADATA * SET zz.after');
  });

  it("MD over this server's own value limit is applied: the limit is the writing server's", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const nick = uniqueNick('w4big');
    /* Lower the HUB's own METADATA_MAX_VALUE_BYTES well below the leaf's
     * (still-default 300) so a write the leaf applies under its own limit
     * arrives at the hub over the HUB's.  The limits are the writing
     * server's (owner, 2026-11-24; metadata audit item 3): the hub
     * applies it, and tells opers nothing -- refusing it would leave the
     * hub apart from the rest of the network for good. */
    hubOper.send('SET METADATA_MAX_VALUE_BYTES 50');
    try {
      const u = track(await mdClient(SECONDARY_SERVER, { nick }));
      const big = 'a'.repeat(100);

      hubOper.clearRawBuffer();
      u.send(`METADATA * SET w4.big :${big}`);
      await u.waitForLine(/ 761 .*w4\.big/, 5000); // the leaf applied it fine, under its own (default) limit

      const obs = track(await mdClient(PRIMARY_SERVER));
      expect(await mdGet(obs, nick, 'w4.big')).toBe(big); // applied on the hub
      // No limit notice (mdsync_limit_notice's SNO_NETWORK line).
      expect(hubOper.allLines.some(l => /exceeds this server's METADATA limits/.test(l))).toBe(false);
    } finally {
      hubOper.send('RESET METADATA_MAX_VALUE_BYTES');
    }
  });

  /* W4 Task 8: every user-state MD names the account (=account, stamped)
   * or, for an unauthenticated user, the session (!sessid) -- never the
   * nick -- and PERSISTENCE profile writes replicate. */

  it("a key set on one connection reaches the same account's connection on the other server", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const x1 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4s'), 'w4s1'));
    const x2 = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4s'), 'w4s2'));
    const v = `v-${uniqueId()}`;
    x2.send(`METADATA * SET w4.sib :${v}`);
    await x2.waitForLine(/ 761 .*w4\.sib/, 5000);
    expect(await poll(() => mdList(x1, '*'), (m) => m['w4.sib'] === v, 5000)).toBe(true);
    x2.send('METADATA * SET w4.sib');
  });

  it('a profile created on the leaf is listed on the hub', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const name = `w4p${uniqueId().slice(0, 6)}`;
    const x1 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4p'), 'w4p1'));
    const x2 = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4p'), 'w4p2'));
    x2.send(`PERSISTENCE PROFILE CREATE ${name}`);
    await x2.waitForLine(/PROFILE CREATED/, 5000);
    expect(await poll(() => profileList(x1), (l) => l.includes(`${name} parent=default`), 5000)).toBe(true);
    x2.send(`PERSISTENCE PROFILE DELETE ${name}`);
  });

  it('a profile channels list longer than one S2S line arrives whole', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const name = `w4p${uniqueId().slice(0, 6)}`;
    const x1 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4p'), 'w4p1'));
    const x2 = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4p'), 'w4p2'));
    x2.send(`PERSISTENCE PROFILE CREATE ${name}`);
    await x2.waitForLine(/PROFILE CREATED/, 5000);
    // 30 names of 15 chars -> 479 bytes: two "=account" pieces (300 + 179).
    const chans = Array.from({ length: 30 }, (_, i) => `#w4chan${String(i).padStart(8, '0')}`);
    for (const ch of chans)
      x2.send(`PERSISTENCE PROFILE SET ${name} channels +${ch}`);
    await sleep(1000);
    const whole = chans.join(',');
    expect(whole.length).toBe(479);
    /* The leaf's own value, as far as a client can be shown it: a
     * PROFILE GET reply is cut at the 512-byte client line limit (at a
     * point that depends on the server name's length, so the hub's and
     * the leaf's replies for the same value differ and cannot be compared
     * to each other), so it is a prefix of the whole list. */
    const shown = (await profileGet(x2, name, 'channels')) ?? '';
    expect(shown.length, 'the leaf shows most of the list').toBeGreaterThan(400);
    expect(whole.startsWith(shown), "the leaf's value is the list").toBe(true);
    // The hub's stored value, read whole over S2S.
    expect(await poll(() => hubStoredValue(A.account, `draft/persistence/profile/${name}/channels`),
      (v) => v === whole, 8000), 'the hub stores the whole list').toBe(true);
    void x1;
    x2.send(`PERSISTENCE PROFILE DELETE ${name}`);
  });

  it("an unauthenticated user's key set on the leaf is readable on the hub", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    // Regression guard for "MD !sessid" (the nick form before Task 8).
    const nick = uniqueNick('w4an');
    const u = track(await mdClient(SECONDARY_SERVER, { nick }));
    const v = `v-${uniqueId()}`;
    u.send(`METADATA * SET w4.anon :${v}`);
    await u.waitForLine(/ 761 .*w4\.anon/, 5000);
    const obs = track(await mdClient(PRIMARY_SERVER));
    expect(await poll(() => mdGet(obs, nick, 'w4.anon'), (x) => x === v, 5000)).toBe(true);
  });

  it('METADATA * CLEAR leaves the persistence settings on both servers', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const name = `w4c${uniqueId().slice(0, 6)}`;
    const x1 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4c'), 'w4c1'));
    const x2 = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4c'), 'w4c2'));
    try {
      x1.send('PERSISTENCE REPLAY SET OFF');
      await x1.waitForLine(/PERSISTENCE REPLAY STATUS/, 5000);
      x1.send(`PERSISTENCE PROFILE CREATE ${name}`);
      await x1.waitForLine(/PROFILE CREATED/, 5000);
      x1.send('METADATA * SET w4.clr :gone-soon');
      await x1.waitForLine(/ 761 .*w4\.clr/, 5000);
      // Precondition: both servers hold the replay preference.
      expect(await poll(() => replaySetting(x2), (r) => r === 'OFF', 5000), 'precondition: leaf has it').toBe(true);
      expect(await replaySetting(x1), 'precondition: hub has it').toBe('OFF');

      x1.send('METADATA * CLEAR');
      await sleep(1500);
      // The CLEAR ran (a user key went) ...
      expect((await mdList(x1, '*'))['w4.clr'], 'CLEAR removed the user key').toBeUndefined();
      // ... and left the draft/persistence/ rows alone, here and there.
      expect(await replaySetting(x1), 'hub keeps the replay preference').toBe('OFF');
      expect(await replaySetting(x2), 'leaf keeps the replay preference').toBe('OFF');
      expect(await profileList(x1), 'hub keeps the profile').toContain(`${name} parent=default`);
      expect(await poll(() => profileList(x2), (l) => l.includes(`${name} parent=default`), 5000),
        'leaf has the profile').toBe(true);
    } finally {
      x1.send('PERSISTENCE REPLAY SET DEFAULT');
      x1.send(`PERSISTENCE PROFILE DELETE ${name}`);
    }
  });

  /* W4 Task 8 fix round 1, I1: a mode line and a stamped write of the same
   * key, sent in ONE socket write from a leaf user.  Only the user's own
   * server writes the store row of a mode-synced key (single writer per
   * mode event); a server that learns the mode from an IRCv3-aware link's
   * M line changes memory only.  Before, the hub stored the M line's value
   * under its OWN, later stamp, which beat the leaf's stamped row for the
   * user's next command: the hub kept the earlier value for good (and a
   * pull would spread it).  The hub's row is read whole over S2S. */

  /** The user's own reply to a command, or a FAIL for it. */
  async function replyOrFail(c: Client, ok: RegExp): Promise<string> {
    return c.waitForLine(new RegExp(`${ok.source}|FAIL `), 8000);
  }

  it('MODE -b then PERSISTENCE SET ON in one write: the hub stores hold 1 (I1)', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const nick = uniqueNick('w4ib');
    const x = track(await saslClient(SECONDARY_SERVER, A, nick, 'w4ib'));
    try {
      // +b first, so the -b below changes the mode and goes out as an M line.
      x.send('PERSISTENCE SET ON');
      expect(await replyOrFail(x, /PERSISTENCE SET ON/), 'precondition: hold on').not.toMatch(/FAIL /);
      await sleep(1500);
      expect(await poll(() => hubStoredValue(A.account, 'draft/persistence/hold'), (v) => v === '1', 8000),
        'precondition: the hub stores hold 1').toBe(true);

      x.clearRawBuffer();
      x.send(`MODE ${nick} -b\r\nPERSISTENCE SET ON`);
      expect(await replyOrFail(x, /PERSISTENCE SET ON/), 'the SET ON stands').not.toMatch(/FAIL /);
      await sleep(1500);
      expect(await poll(() => hubStoredValue(A.account, 'draft/persistence/hold'), (v) => v === '1', 8000),
        "the hub stores the user's last command: hold 1").toBe(true);
    } finally {
      x.send('PERSISTENCE SET OFF');
      await sleep(500);
    }
  });

  it('MODE +b then BOUNCER SET HOLD off in one write: the hub stores hold 0 (I1)', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const nick = uniqueNick('w4ic');
    const x = track(await saslClient(SECONDARY_SERVER, A, nick, 'w4ic')); // hold off, -b
    expect(await poll(() => hubStoredValue(A.account, 'draft/persistence/hold'), (v) => v === '0', 8000),
      'precondition: the hub stores hold 0').toBe(true);

    x.clearRawBuffer();
    x.send(`MODE ${nick} +b\r\nBOUNCER SET HOLD off`);
    expect(await replyOrFail(x, /SETTINGS_UPDATED|Hold mode disabled/i), 'the HOLD off stands').not.toMatch(/FAIL /);
    await sleep(1500);
    expect(await poll(() => hubStoredValue(A.account, 'draft/persistence/hold'), (v) => v === '0', 8000),
      "the hub stores the user's last command: hold 0").toBe(true);
  });

  it('MODE -i then METADATA SET umode.invisible in one write: the hub stores the SET (I1)', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const nick = uniqueNick('w4ii');
    const x = track(await saslClient(SECONDARY_SERVER, A, nick, 'w4ii'));
    try {
      // +i first, so the -i below changes the mode and goes out as an M line.
      x.send(`MODE ${nick} +i`);
      await sleep(1500);
      expect(await poll(() => hubStoredValue(A.account, 'umode.invisible'), (v) => v === '1', 8000),
        'precondition: the hub stores umode.invisible 1').toBe(true);

      x.clearRawBuffer();
      x.send(`MODE ${nick} -i\r\nMETADATA * SET umode.invisible :1`);
      await x.waitForLine(/ 761 .*umode\.invisible/, 5000);
      await sleep(1500);
      expect(await poll(() => hubStoredValue(A.account, 'umode.invisible'), (v) => v === '1', 8000),
        "the hub stores the user's last command: umode.invisible 1").toBe(true);
    } finally {
      x.send(`MODE ${nick} -i`);
      await sleep(500);
    }
  });
});
