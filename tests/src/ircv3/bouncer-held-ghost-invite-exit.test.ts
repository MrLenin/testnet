import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  createClientOnServer,
  SECONDARY_SERVER,
  SLOT,
  LEAF_NAME,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  uniqueChannel,
  createSaslBouncerClient,
  bouncerEnableHold,
  ircOper,
  acrossASplit,
  restoreLinks,
  SLOT_NAME,
} from '../helpers/index.js';

/**
 * A held bouncer ghost that holds an INVITE leaves the server up when it is
 * killed (prod hotfix, exit cleanup; found in the W3 12c-2b re-review).
 *
 * A held ghost keeps its live face's INVITEs (holding clears none), and,
 * because MyConnect(ghost) is true, it is invited like any local user while
 * it is held. The hold branch of exit_one_client() freed no INVITE before
 * remove_client_from_list(), so free_user() failed
 * assert(0 == user->invited) and aborted the server (without asserts: a
 * use-after-free in destruct_channel). Every exit of a held ghost that
 * keeps the hold flag gets there: an oper's or services' KILL, an X3
 * GHOST, a nick collision. Live on prod (F1 runs ca213aa8 with asserts).
 *
 * The fix frees what a user holds (its INVITEs, its SILENCE list, its
 * MARKs) in remove_client_from_list(), the chokepoint no exit path
 * bypasses, before free_user().
 *
 * Each case: the client turns hold on, is invited to a +i channel, drops
 * (not a QUIT: it is held), and is invited to a second +i channel while
 * held; then the ghost goes:
 *  - KILLed by an oper on the hub;
 *  - KILLed by an oper on the stock slot (the KILL arrives over the legacy
 *    link, as a services or legacy-hub KILL does on prod);
 *  - collided: the leaf, split off, has an older claim on the nick from
 *    another user@host, and the relink's burst kills the ghost.
 * The hub stays up, answers, and logs no failed assertion.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The hub is still up after `since`: `op` (on it) gets an answer, its log
 * has no failed assertion, and its container runs. */
async function hubStillUp(op: RawSocketClient, since: string): Promise<void> {
  const tag = `hgi-${Date.now()}`;
  op.send(`PING :${tag}`);
  const pong = await op.waitForParsedLine(
    m => m.command === 'PONG' && (m.params[m.params.length - 1] ?? '') === tag, 8000).catch(() => null);
  expect(pong?.command, 'the hub answers').toBe('PONG');
  const log = spawnSync('docker', ['logs', '--since', since, 'nefarious'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const lines = `${log.stdout ?? ''}\n${log.stderr ?? ''}`.split('\n')
    .filter(l => /Assertion failure|Assertion .* failed|assertion failed|SIGABRT|core dumped/i.test(l));
  expect(lines, 'no failed assertion in the hub log').toEqual([]);
  const running = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', 'nefarious'],
    { encoding: 'utf8' }).trim();
  expect(running, 'the hub container is up').toBe('true');
}

/** CHECK -b's "Session state::" text for `nick` ('' when none). */
async function sessionState(op: RawSocketClient, nick: string): Promise<string> {
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${nick} -b`);
  await sleep(1500);
  return op.allParsedLines.slice(mark)
    .map(m => m.params[m.params.length - 1] ?? '').find(t => /Session state::/.test(t)) ?? '';
}

/** Wait up to `ms` for `nick`'s session to be HOLDING. */
async function held(op: RawSocketClient, nick: string, ms = 12_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (/HOLDING/.test(await sessionState(op, nick))) return true;
  }
  return false;
}

/** A fresh +i channel that `op` holds ops in. */
async function inviteOnlyChannel(op: RawSocketClient): Promise<string> {
  const chan = uniqueChannel('hgi');
  op.send(`JOIN ${chan}`);
  await op.waitForParsedLine(m => m.command === '366' && (m.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 8000);
  op.send(`MODE ${chan} +i`);
  await op.waitForParsedLine(m => m.command === 'MODE' && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
    && /\+[^-]*i/.test(m.params[1] ?? ''), 8000);
  return chan;
}

/** `op` invites `nick` to `chan`; resolves on RPL_INVITING (341). */
async function invite(op: RawSocketClient, nick: string, chan: string): Promise<void> {
  const mark = op.allParsedLines.length;
  op.send(`INVITE ${nick} ${chan}`);
  const r = await op.waitForParsedLine(m => (m.command === '341' && (m.params[1] ?? '').toLowerCase() === nick.toLowerCase())
    || (['401', '403', '439', '442', '443', '482'].includes(m.command)), 8000).catch(() => null);
  expect(r?.command, `setup: ${nick} is invited to ${chan} (${op.allParsedLines.slice(mark).map(m => m.raw).join(' | ')})`)
    .toBe('341');
}

/** The channels `c` holds an INVITE to (INVITE with no target: 336 ... 337). */
async function invitesOf(c: RawSocketClient): Promise<string[]> {
  c.clearRawBuffer();
  const mark = c.allParsedLines.length;
  c.send('INVITE');
  await c.waitForParsedLine(m => m.command === '337', 8000);
  return c.allParsedLines.slice(mark).filter(m => m.command === '336')
    .map(m => (m.params[m.params.length - 1] ?? '').toLowerCase());
}

/** Whether WHOIS from `op` finds `nick` (311) rather than 401. */
async function present(op: RawSocketClient, nick: string): Promise<boolean> {
  const mark = op.allParsedLines.length;
  op.send(`WHOIS ${nick}`);
  const end = await op.waitForParsedLine(m => (m.command === '318' || m.command === '401')
    && (m.params[1] ?? '').toLowerCase() === nick.toLowerCase(), 8000);
  if (end.command === '401') return false;
  return op.allParsedLines.slice(mark).some(m => m.command === '311');
}

describe('a held bouncer ghost that holds INVITEs leaves the hub up when it goes', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(async () => {
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* */ }
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // A case that took the hub down leaves the links to the next run's setup.
    await restoreLinks([SLOT_NAME, LEAF_NAME]);
  });

  /**
   * Turn hold on for a fresh client of a pool account as `nick` (ident
   * `user`), invite it to one +i channel, drop it and wait for the hold,
   * then invite the held ghost to a second +i channel. Returns the two
   * channels. (No SILENCE entry: X3 keeps a logged-in user's SILENCE
   * masks on the account and re-applies them at every login, so a test
   * mask would stay on the pool account.)
   */
  async function heldGhostWithInvites(op: RawSocketClient, nick: string, user: string):
    Promise<{ before: string; during: string }> {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) pool.push(account);
    const p = await createSaslBouncerClient(account, password, { nick, user });
    track(p.client);
    expect(p.nick, 'setup: the client has the nick').toBe(nick);
    expect(await bouncerEnableHold(p.client), 'setup: hold is on').toBe(true);

    const before = await inviteOnlyChannel(op);
    const during = await inviteOnlyChannel(op);
    await invite(op, nick, before);
    expect(await invitesOf(p.client), 'setup: the client holds the INVITE').toEqual([before.toLowerCase()]);

    p.client.close();   // a drop, not a QUIT: the session holds
    expect(await held(op, nick), 'setup: the session holds').toBe(true);
    await invite(op, nick, during);   // the held ghost is invited too
    return { before, during };
  }

  it('an oper KILL on the hub', async () => {
    const since = new Date().toISOString();
    const op = track(await ircOper());
    const nick = uniqueNick('hgk');
    await heldGhostWithInvites(op, nick, 'hgkuser');

    op.send(`KILL ${nick} :hotfix: a held ghost with INVITEs`);
    await sleep(2000);

    await hubStillUp(op, since);
    expect(await present(op, nick), 'the ghost is gone').toBe(false);
  }, 90_000);

  it('a KILL that arrives over the legacy link (an oper on the stock slot)', async () => {
    const since = new Date().toISOString();
    const op = track(await ircOper());
    const slotOp = track(await ircOper(SLOT.host, SLOT.port));
    const nick = uniqueNick('hgs');
    await heldGhostWithInvites(op, nick, 'hgsuser');

    slotOp.send(`KILL ${nick} :hotfix: a held ghost with INVITEs, from the slot`);
    await sleep(3000);

    await hubStillUp(op, since);
    expect(await present(op, nick), 'the ghost is gone').toBe(false);
  }, 90_000);

  it('a nick collision at a relink: an older claim from another user@host wins', async () => {
    const since = new Date().toISOString();
    const op = track(await ircOper());
    const nick = uniqueNick('hgc');
    let older: RawSocketClient | null = null;

    await acrossASplit(op, LEAF_NAME, async () => {
      // The older claim, on the leaf while it is split off.
      older = track(await createClientOnServer(SECONDARY_SERVER));
      await older.capLs();
      older.capEnd();
      older.register(nick, 'hgcolder');
      await older.waitForNumeric('001', 15_000);
      await sleep(1500);   // the hub's claim is strictly younger (TS in seconds)
      await heldGhostWithInvites(op, nick, 'hgcghost');
    });
    // The relink's burst collides the two: the ghost is the younger claim
    // from another user@host, and is killed on the hub.
    await sleep(3000);

    await hubStillUp(op, since);
    const leafOwner = older as RawSocketClient | null;
    expect(leafOwner, 'setup: the leaf client exists').not.toBeNull();
    leafOwner!.send(`PING :hgc-older`);
    const pong = await leafOwner!.waitForParsedLine(m => m.command === 'PONG'
      && (m.params[m.params.length - 1] ?? '') === 'hgc-older', 8000).catch(() => null);
    expect(pong?.command, 'the older claim keeps its connection').toBe('PONG');
    const whois = await (async () => {
      const mark = op.allParsedLines.length;
      op.send(`WHOIS ${nick}`);
      await op.waitForParsedLine(m => (m.command === '318' || m.command === '401')
        && (m.params[1] ?? '').toLowerCase() === nick.toLowerCase(), 8000);
      return op.allParsedLines.slice(mark).find(m => m.command === '311');
    })();
    expect(whois?.params[2], `${nick} is the older claim's`).toMatch(/hgcolder$/);
  }, 150_000);
});
