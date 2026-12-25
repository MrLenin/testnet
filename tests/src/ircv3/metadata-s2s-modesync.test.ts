/**
 * W4 Task 8 fix round 2: mode-synced keys are account-wide AND echoed.
 *
 * A mode-synced key (metadata_mode_sync[]: umode.*, chathistory.*,
 * draft/persistence/hold) is one setting of the account.  A server that
 * applies the account's row changes it on its OWN connections of the
 * account whose mode differs, the way a self MODE looks: the client is
 * told (`MODE <nick> +i`), the counts follow, and an M line tells every
 * server.  Remote copies change by that M line only, never by the row.
 * Session devices follow their primary through the existing session mode
 * mirror: exactly one MODE line each.
 *
 *  1. Two independent connections of one account, A on the hub and B on
 *     the leaf (hold off: no session): A's MODE +i reaches B as B's own
 *     MODE +i; LUSERS on each server counts both as invisible; -i back,
 *     and the invisible count returns to where it started.
 *  2. METADATA SET umode.invisible from A: A itself is told (MODE +i), and
 *     so is B.
 *  3. A bouncer session (primary on the hub, devices on the hub and on the
 *     leaf): the primary's MODE +i gives each device exactly one MODE line.
 *
 * Push-2 final fix wave (I-1 + M-d): a NEW connection of the account
 * registers with the account's modes (on the other server and on the
 * same one), and nobody else is told anything; a client's own MODE +i
 * right after connect, when the account is already +i, writes no row; a
 * login after registration takes the account's modes with an echo.
 *
 * Needs the linked bed (nefarious2); skips when the leaf is unreachable.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  createClientOnServer,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  type ServerConfig,
} from '../helpers/ircv3-client.js';
import { uniqueNick } from '../helpers/cap-bundles.js';
import { getTestAccount, releaseTestAccount } from '../helpers/x3-client.js';
import { authenticateSaslPlain } from '../helpers/sasl.js';
import {
  bouncerDisableHold,
  bouncerEnableHold,
  bouncerInfo,
  createSaslBouncerClient,
} from '../helpers/bouncer.js';
import { leafAddress } from '../helpers/webhook-post.js';
import { linkFakeServer } from '../helpers/fake-server.js';
import { IRC_OPER } from '../helpers/x3-client.js';
import { createRawSocketClient } from '../helpers/ircv3-client.js';

type Client = RawSocketClient;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A SASL client with draft/metadata-2, hold off (no bouncer session). */
async function saslClient(server: ServerConfig, acct: { account: string; password: string },
                          nick: string): Promise<{ c: Client; nick: string }> {
  const c = await createClientOnServer(server);
  await c.capLs();
  await c.capReq(['sasl', 'draft/metadata-2', 'batch']);
  const r = await authenticateSaslPlain(c, acct.account, acct.password);
  if (!r.success) {
    c.close();
    throw new Error(`SASL auth failed for ${acct.account}: ${r.error}`);
  }
  c.capEnd();
  c.register(nick);
  const welcome = await c.waitForNumeric('001', 15000);
  await bouncerDisableHold(c);
  return { c, nick: welcome.params[0] || nick };
}

/** A plain observer on `server`. */
async function observer(server: ServerConfig): Promise<Client> {
  const c = await createClientOnServer(server);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('w4ob'));
  await c.waitForNumeric('001', 15000);
  return c;
}

/** LUSERS' invisible count (251 "There are N users and M invisible ..."). */
async function invisibleCount(c: Client): Promise<number> {
  c.clearRawBuffer();
  c.send('LUSERS');
  const line = await c.waitForLine(/ 251 /, 5000);
  const m = line.match(/and (\d+) invisible/);
  if (!m) throw new Error(`no invisible count in: ${line}`);
  return Number(m[1]);
}

/** The MODE lines `c` received for its own nick since `from` (its raw
 * buffer index), matching `change` (e.g. "+i"). */
function modeLines(c: Client, nick: string, change: string, from = 0): string[] {
  const re = new RegExp(` MODE ${reEscape(nick)} :?${reEscape(change)}(\\s|$)`, 'i');
  return c.allLines.slice(from).filter((l) => re.test(l));
}

/** Re-check `fn` every 500ms until `ok` holds, or `ms` runs out. */
async function poll<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (ok(await fn())) return true;
    } catch { /* not yet */ }
    await sleep(500);
  }
  return false;
}

/** The combined stdout+stderr of `docker logs --since <since> <container>`
 * (the ircd logs every parsed S2S line at DEBUG: "Server Parsing: ..."). */
function dockerLogsSince(container: string, since: string): string {
  const r = spawnSync('docker', ['logs', '--since', since, container], { encoding: 'utf8' });
  return (r.stdout ?? '') + (r.stderr ?? '');
}

/** An oper on host:port. */
async function oper(host: string, port: number): Promise<Client> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('w4op'));
  await c.waitForNumeric('001', 15000);
  await sleep(1000);
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForLine(/ 381 /, 5000);
  return c;
}

/** The hub's STORED value of `account`'s `key`, read whole over S2S by a
 * fake P10 leaf's pull (`MD ? <seq> R`, pieces reassembled); null when no
 * live row. */
async function hubStoredValue(account: string, key: string): Promise<string | null> {
  const fake = await linkFakeServer({ flags: 'v' });
  try {
    const seq = Math.floor(Math.random() * 1e6);
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? ${seq} R ${account}`);
    await fake.waitFor((l) => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), 10000, from);
    const row = new RegExp(`MD =${reEscape(account)} \\S+ ${reEscape(key)} (\\S+)(?: :(.*))?$`, 'i');
    let acc = '';
    let value: string | null = null;
    for (const line of fake.lines.slice(from)) {
      const m = line.match(row);
      if (!m) continue;
      if (m[1] === 'D') { acc = ''; value = null; continue; }
      acc += m[2] ?? '';
      if (!m[1].endsWith('+')) { value = acc; acc = ''; }
    }
    return value;
  } finally {
    await fake.squit();
  }
}

/** The hub's STORED row of `account`'s `key` as a fake leaf's pull sees
 * it: the stamp token and the reassembled value (null for a tombstone);
 * null when the reply has no row for the key. */
async function hubStoredRow(account: string, key: string): Promise<{ stamp: string; value: string | null } | null> {
  const fake = await linkFakeServer({ flags: 'v' });
  try {
    const seq = Math.floor(Math.random() * 1e6);
    const from = fake.mark();
    fake.send(`${fake.numeric} MD ? ${seq} R ${account}`);
    await fake.waitFor((l) => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), 10000, from);
    const row = new RegExp(`MD =${reEscape(account)} (\\S+) ${reEscape(key)} (\\S+)(?: :(.*))?$`, 'i');
    let acc = '';
    let out: { stamp: string; value: string | null } | null = null;
    for (const line of fake.lines.slice(from)) {
      const m = line.match(row);
      if (!m) continue;
      if (m[2] === 'D') { acc = ''; out = { stamp: m[1], value: null }; continue; }
      acc += m[3] ?? '';
      if (!m[2].endsWith('+')) { out = { stamp: m[1], value: acc }; acc = ''; }
    }
    return out;
  } finally {
    await fake.squit();
  }
}

/** `c`'s own user modes (221 RPL_UMODEIS for MODE <nick>). */
async function ownModes(c: Client, nick: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`MODE ${nick}`);
  const line = await c.waitForLine(/ 221 /, 5000);
  return line.split(' ').slice(3).join(' ').replace(/^:/, '');
}

describe('mode-synced keys: account-wide, echoed (W4 Task 8 fix round 2)', () => {
  let secondaryAvailable = false;
  const clients: Client[] = [];
  const bouncers: Client[] = [];
  const poolAccounts: string[] = [];

  function track<T extends Client>(c: T): T {
    clients.push(c);
    return c;
  }

  beforeAll(async () => {
    secondaryAvailable = await isSecondaryServerAvailable();
  }, 30_000);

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
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  it("A's MODE +i on the hub reaches B on the leaf as B's own MODE, and the counts follow", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const a = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4ma'));
    track(a.c);
    const b = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4mb'));
    track(b.c);
    const hubObs = track(await observer(PRIMARY_SERVER));
    const leafObs = track(await observer(SECONDARY_SERVER));

    // Both start -i.
    a.c.send(`MODE ${a.nick} -i`);
    b.c.send(`MODE ${b.nick} -i`);
    await sleep(2000);
    const hub0 = await invisibleCount(hubObs);
    const leaf0 = await invisibleCount(leafObs);

    const fromB = b.c.allLines.length;
    a.c.send(`MODE ${a.nick} +i`);
    expect(await poll(() => modeLines(b.c, b.nick, '+i', fromB).length, (n) => n >= 1, 8000),
      'B is told MODE +i').toBe(true);
    await sleep(1500);
    expect(modeLines(b.c, b.nick, '+i', fromB), 'exactly once').toHaveLength(1);
    expect(await invisibleCount(hubObs), 'hub: A and B invisible').toBe(hub0 + 2);
    expect(await invisibleCount(leafObs), 'leaf: A and B invisible').toBe(leaf0 + 2);

    const fromB2 = b.c.allLines.length;
    a.c.send(`MODE ${a.nick} -i`);
    expect(await poll(() => modeLines(b.c, b.nick, '-i', fromB2).length, (n) => n >= 1, 8000),
      'B is told MODE -i').toBe(true);
    await sleep(1500);
    expect(await invisibleCount(hubObs), 'hub: invisible count back to its start').toBe(hub0);
    expect(await invisibleCount(leafObs), 'leaf: invisible count back to its start').toBe(leaf0);
  });

  it('METADATA SET umode.invisible from A: A itself and B are both told MODE +i', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const a = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4ma'));
    track(a.c);
    const b = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4mb'));
    track(b.c);
    a.c.send(`MODE ${a.nick} -i`);
    b.c.send(`MODE ${b.nick} -i`);
    await sleep(2000);

    const fromA = a.c.allLines.length;
    const fromB = b.c.allLines.length;
    a.c.send('METADATA * SET umode.invisible :1');
    expect(await poll(() => modeLines(a.c, a.nick, '+i', fromA).length, (n) => n >= 1, 8000),
      'A is told MODE +i').toBe(true);
    expect(await poll(() => modeLines(b.c, b.nick, '+i', fromB).length, (n) => n >= 1, 8000),
      'B is told MODE +i').toBe(true);
    await sleep(1500);
    expect(modeLines(a.c, a.nick, '+i', fromA), 'A: exactly once').toHaveLength(1);
    expect(modeLines(b.c, b.nick, '+i', fromB), 'B: exactly once').toHaveLength(1);

    const fromA2 = a.c.allLines.length;
    const fromB2 = b.c.allLines.length;
    a.c.send('METADATA * SET umode.invisible');
    expect(await poll(() => modeLines(a.c, a.nick, '-i', fromA2).length, (n) => n >= 1, 8000),
      'A is told MODE -i').toBe(true);
    expect(await poll(() => modeLines(b.c, b.nick, '-i', fromB2).length, (n) => n >= 1, 8000),
      'B is told MODE -i').toBe(true);
  });

  it("a session's devices are told the primary's MODE +i exactly once", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const p = await createSaslBouncerClient(A.account, A.password, { nick: uniqueNick('w4mp') });
    bouncers.push(p.client);
    expect(await bouncerEnableHold(p.client), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p.client))?.sessionId ?? '';
    expect(sess, 'a session').not.toBe('');
    const dHub = await createSaslBouncerClient(A.account, A.password, { nick: uniqueNick('w4md') });
    bouncers.push(dHub.client);
    const { host, port } = leafAddress();
    const dLeaf = await createSaslBouncerClient(A.account, A.password, { host, port, nick: uniqueNick('w4me') });
    bouncers.push(dLeaf.client);
    await sleep(1500);
    expect((await bouncerInfo(dHub.client))?.sessionId, "the hub device is in P's session").toBe(sess);
    expect((await bouncerInfo(dLeaf.client))?.sessionId, "the leaf device is in P's session").toBe(sess);

    p.client.send(`MODE ${p.nick} -i`);
    await sleep(2000);
    const fromH = dHub.client.allLines.length;
    const fromL = dLeaf.client.allLines.length;
    p.client.send(`MODE ${p.nick} +i`);
    await sleep(3000);
    // A device carries its primary's nick.
    expect(modeLines(dHub.client, p.nick, '+i', fromH), 'the hub device: one MODE +i').toHaveLength(1);
    expect(modeLines(dLeaf.client, p.nick, '+i', fromL), 'the leaf device: one MODE +i').toHaveLength(1);
    p.client.send(`MODE ${p.nick} -i`);
    await sleep(1000);
  });

  /* Fix round 3 (re-review of rounds 1 and 2). */

  it("N1: a leaf device subscribed to the hold key is told when its hub primary sets it", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const p = await createSaslBouncerClient(A.account, A.password, { nick: uniqueNick('w4n1') });
    bouncers.push(p.client);
    expect(await bouncerEnableHold(p.client), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p.client))?.sessionId ?? '';
    const { host, port } = leafAddress();
    const d = await createSaslBouncerClient(A.account, A.password,
      { host, port, nick: uniqueNick('w4n1d'), extraCaps: ['draft/metadata-2', 'batch'] });
    bouncers.push(d.client);
    await sleep(1500);
    expect((await bouncerInfo(d.client))?.sessionId, "D is P's device on the leaf").toBe(sess);
    d.client.clearRawBuffer();
    d.client.send('METADATA * SUB draft/persistence/hold');
    await d.client.waitForLine(/ 770 /, 5000);

    const from = d.client.allLines.length;
    p.client.send('PERSISTENCE SET ON');
    expect(await poll(() => d.client.allLines.slice(from)
      .filter((l) => / METADATA \S+ draft\/persistence\/hold /i.test(l)).length, (n) => n >= 1, 8000),
      'the device gets a METADATA line for draft/persistence/hold').toBe(true);
  });

  it("N2: with DERESTRICT_HIDECHANS off, an unprivileged user's +p is refused, writes no row, and METADATA SET umode.nochan does not grant it", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const { host, port } = leafAddress();
    const hubOp = track(await oper(PRIMARY_SERVER.host, PRIMARY_SERVER.port));
    const leafOp = track(await oper(host, port));
    hubOp.send('SET DERESTRICT_HIDECHANS FALSE');
    leafOp.send('SET DERESTRICT_HIDECHANS FALSE');
    await sleep(1000);
    try {
      const x = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4n2'));
      track(x.c);
      x.c.send('METADATA * SET umode.nochan');
      x.c.send(`MODE ${x.nick} -p`);
      await sleep(1500);

      const from = x.c.allLines.length;
      x.c.send(`MODE ${x.nick} +p`);
      await sleep(2000);
      expect(modeLines(x.c, x.nick, '+p', from), 'no MODE +p told').toHaveLength(0);
      expect(await ownModes(x.c, x.nick), 'x is not +p').not.toMatch(/p/);
      expect(await hubStoredValue(A.account, 'umode.nochan'), 'no umode.nochan=1 row').not.toBe('1');

      const from2 = x.c.allLines.length;
      x.c.send('METADATA * SET umode.nochan :1');
      await x.c.waitForLine(/ 761 .*umode\.nochan/, 5000);
      await sleep(2000);
      expect(modeLines(x.c, x.nick, '+p', from2), 'METADATA SET: no MODE +p told').toHaveLength(0);
      expect(await ownModes(x.c, x.nick), 'METADATA SET did not grant +p').not.toMatch(/p/);
      x.c.send('METADATA * SET umode.nochan');
      await sleep(500);
    } finally {
      hubOp.send('RESET DERESTRICT_HIDECHANS');
      leafOp.send('RESET DERESTRICT_HIDECHANS');
      await sleep(500);
    }
  });

  it("M-a: a leaf device's hold flag follows its hub primary's PERSISTENCE SET DEFAULT / ON", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const p = await createSaslBouncerClient(A.account, A.password, { nick: uniqueNick('w4ma') });
    bouncers.push(p.client);
    expect(await bouncerEnableHold(p.client), 'P turns hold on').toBe(true);
    const sess = (await bouncerInfo(p.client))?.sessionId ?? '';
    const { host, port } = leafAddress();
    const d = await createSaslBouncerClient(A.account, A.password, { host, port, nick: uniqueNick('w4mad') });
    bouncers.push(d.client);
    await sleep(1500);
    expect((await bouncerInfo(d.client))?.sessionId, "D is P's device on the leaf").toBe(sess);

    p.client.send('PERSISTENCE SET DEFAULT');
    await sleep(2000);
    expect(await ownModes(d.client, d.nick), 'DEFAULT: the device is -b').not.toMatch(/b/);
    expect((await bouncerInfo(d.client))?.holdSource, 'DEFAULT: the device reads no account setting').not.toBe('account');

    p.client.send('PERSISTENCE SET ON');
    await sleep(2000);
    expect(await ownModes(d.client, d.nick), 'ON: the device is +b').toMatch(/b/);
    const info = await bouncerInfo(d.client);
    expect(`${info?.hold}(${info?.holdSource})`, 'ON: the device reads the account setting on').toBe('on(account)');
  });

  it("N3: the user's own M line reaches the hub before the account row for the same MODE", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const x = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4n3'));
    track(x.c);
    x.c.send(`MODE ${x.nick} -i`);
    await sleep(1500);

    const since = new Date(Date.now() - 1000).toISOString();
    x.c.send(`MODE ${x.nick} +i`);
    await sleep(2500);
    const lines = dockerLogsSince('nefarious', since).split('\n').filter((l) => l.includes('Server Parsing:'));
    const mIdx = lines.findIndex((l) => new RegExp(` M ${reEscape(x.nick)} :?\\+i`, 'i').test(l));
    const rowIdx = lines.findIndex((l) => new RegExp(` MD =${reEscape(A.account)} \\S+ umode\\.invisible `, 'i').test(l));
    expect(mIdx, "the hub parsed the user's M +i").toBeGreaterThanOrEqual(0);
    expect(rowIdx, 'the hub parsed the umode.invisible row').toBeGreaterThanOrEqual(0);
    expect(mIdx, 'the M line came first').toBeLessThan(rowIdx);
    x.c.send(`MODE ${x.nick} -i`);
    await sleep(500);
  });

  /* Push-2 final fix wave: I-1 (connect-time restore) and M-d (a letter
   * that leaves the flag where it was writes nothing). */

  it("I-1: a new connection registers with the account's modes, on either server, and nobody else is told", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const a = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4ra'));
    track(a.c);
    try {
      a.c.send(`MODE ${a.nick} -iY`);
      await sleep(1000);
      a.c.send(`MODE ${a.nick} +iY`);
      expect(await poll(() => ownModes(a.c, a.nick), (m) => /i/.test(m) && /Y/.test(m), 8000),
        'A is +iY').toBe(true);
      await sleep(1500);

      const fromA = a.c.allLines.length;
      const b = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4rb'));
      track(b.c);
      const c = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4rc'));
      track(c.c);
      expect(await ownModes(b.c, b.nick), 'the leaf connection registered +i').toMatch(/i/);
      expect(await ownModes(b.c, b.nick), 'the leaf connection registered +Y').toMatch(/Y/);
      expect(await ownModes(c.c, c.nick), 'the hub connection registered +i').toMatch(/i/);
      expect(await ownModes(c.c, c.nick), 'the hub connection registered +Y').toMatch(/Y/);
      await sleep(1500);
      expect(a.c.allLines.slice(fromA).filter((l) => new RegExp(` MODE ${reEscape(a.nick)} `, 'i').test(l)),
        'A is told nothing').toHaveLength(0);
    } finally {
      a.c.send(`MODE ${a.nick} -iY`);
      await sleep(1000);
    }
  });

  it("I-1/M-d: a client's MODE +i right after connect, with the account already +i, writes no row and tells no one", async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const a = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4da'));
    track(a.c);
    try {
      a.c.send(`MODE ${a.nick} -i`);
      await sleep(1000);
      a.c.send(`MODE ${a.nick} +i`);
      await sleep(1500);
      const before = await hubStoredRow(A.account, 'umode.invisible');
      expect(before?.value, 'the account is +i').toBe('1');

      const fromA = a.c.allLines.length;
      const d = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4dd'));
      track(d.c);
      d.c.send(`MODE ${d.nick} +i`);   // a client's auto-mode at connect
      await sleep(2000);
      const after = await hubStoredRow(A.account, 'umode.invisible');
      expect(after?.stamp, 'the stored stamp is unchanged').toBe(before?.stamp);
      expect(await ownModes(d.c, d.nick), 'the new connection is +i').toMatch(/i/);
      expect(a.c.allLines.slice(fromA).filter((l) => new RegExp(` MODE ${reEscape(a.nick)} `, 'i').test(l)),
        'A is told nothing').toHaveLength(0);
    } finally {
      a.c.send(`MODE ${a.nick} -i`);
      await sleep(1000);
    }
  });

  it('I-1: a login after registration takes the account\'s modes, with an echo', async (ctx) => {
    if (!secondaryAvailable) { ctx.skip(); return; }

    const A = await getTestAccount();
    if (A.fromPool) poolAccounts.push(A.account);
    const a = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4la'));
    track(a.c);
    try {
      a.c.send(`MODE ${a.nick} -i`);
      await sleep(1000);
      a.c.send(`MODE ${a.nick} +i`);
      await sleep(1500);

      // Registered with no account, then logged in by SASL.
      const e = track(await createClientOnServer(SECONDARY_SERVER));
      await e.capLs();
      await e.capReq(['sasl']);
      e.capEnd();
      const enick = uniqueNick('w4le');
      e.register(enick);
      const welcome = await e.waitForNumeric('001', 15000);
      const nick = welcome.params[0] || enick;
      e.send(`MODE ${nick} -i`);
      await sleep(1500);
      expect(await ownModes(e, nick), 'not +i before the login').not.toMatch(/i/);

      const from = e.allLines.length;
      const r = await authenticateSaslPlain(e, A.account, A.password);
      expect(r.success, 'the post-registration login succeeds').toBe(true);
      expect(await poll(() => modeLines(e, nick, '+i', from).length, (n) => n >= 1, 8000),
        'told MODE +i at the login').toBe(true);
      expect(await ownModes(e, nick), '+i after the login').toMatch(/i/);
    } finally {
      a.c.send(`MODE ${a.nick} -i`);
      await sleep(1000);
    }
  });
});
