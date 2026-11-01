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

  it("MD over this server's limits is not applied and opers are told (W4 Task 5)", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const nick = uniqueNick('w4big');
    /* Lower the HUB's own METADATA_MAX_VALUE_BYTES well below the leaf's
     * (still-default 300) so a write the leaf happily applies locally
     * arrives at the hub, via the relayed MD, over the HUB's limit --
     * the "limits differ between servers" case ms_metadata's nick-form
     * branch now relays unapplied instead of silently dropping. */
    hubOper.send('SET METADATA_MAX_VALUE_BYTES 50');
    try {
      const u = track(await mdClient(SECONDARY_SERVER, { nick }));
      const big = 'a'.repeat(100);

      hubOper.clearRawBuffer();
      u.send(`METADATA * SET w4.big :${big}`);
      await u.waitForLine(/ 761 .*w4\.big/, 5000); // the leaf applied it fine, under its own (default) limit

      // mdsync_limit_notice's SNO_NETWORK notice -- throws (times out) if absent.
      await hubOper.waitForLine(/exceeds this server's METADATA limits/, 5000);

      const obs = track(await mdClient(PRIMARY_SERVER));
      expect(await mdGet(obs, nick, 'w4.big')).toBeNull(); // relayed, but not applied on the hub
    } finally {
      hubOper.send('RESET METADATA_MAX_VALUE_BYTES');
    }
  });
});
