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
 * Needs the linked bed (nefarious2); skips when the leaf is unreachable.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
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
});
