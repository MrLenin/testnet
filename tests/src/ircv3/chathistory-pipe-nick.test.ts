import { describe, it, expect, afterEach } from 'vitest';
import {
  uniqueId,
  uniqueChannel,
  X3Client,
  setupTestAccount,
  releaseTestAccount,
  bouncerDisableHold,
  PRIMARY_SERVER,
} from '../helpers/index.js';

/**
 * A '|' in the nick no longer shifts the stored record (evilnet/nefarious2
 * #145, parsers fuzz F14).
 *
 * A history row is stored as type|sender|account|content and read back by
 * splitting on the first three '|'.  '|' is a legal nick character, so a
 * client named a|admin|b stored a row that replayed from sender "a" with
 * account=admin -- an account spoof in every CHATHISTORY replay, no login
 * needed -- with the rest of the header glued onto the text.  The fix
 * escapes '|' in the sender and account fields.
 *
 * Rows an older binary already wrote are repaired on read (the history
 * codec re-splits them); a bed running the new code writes no such rows,
 * so that repair is pinned by ircd/test/history_cmocka.c, not here.
 */

const OBSERVER_CAPS = ['draft/chathistory', 'batch', 'server-time', 'message-tags', 'account-tag'];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function tagsOf(l: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!l.startsWith('@')) return out;
  for (const kv of l.slice(1).split(' ')[0].split(';')) {
    const i = kv.indexOf('=');
    out[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? '' : kv.slice(i + 1);
  }
  return out;
}

/** The source of a line, after its tags: "nick!user@host". */
function sourceOf(l: string): string {
  const rest = l.startsWith('@') ? l.slice(l.indexOf(' ') + 1) : l;
  return rest.startsWith(':') ? rest.slice(1, rest.indexOf(' ')) : '';
}

async function connect(nick: string, caps: string[]): Promise<X3Client> {
  const c = new X3Client();
  await c.connect(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  await c.capLs();
  if (caps.length) await c.capReq(caps);
  c.capEnd();
  c.register(nick);
  await c.waitForNumeric('001');
  await sleep(300);
  c.clearRawBuffer();
  return c;
}

/** The trailing parameter of a line. */
function textOf(l: string): string {
  const rest = l.startsWith('@') ? l.slice(l.indexOf(' ') + 1) : l;
  const i = rest.indexOf(' :');
  return i < 0 ? '' : rest.slice(i + 2);
}

/** CHATHISTORY LATEST, read to the end of its batch: the replayed
 * PRIVMSG carrying `marker` (a mis-split row glues header bytes in front
 * of its text, so match on a unique part).  The wait is long enough to
 * span the hub's periodic history purge. */
async function replayedLine(c: X3Client, chan: string, marker: string): Promise<string> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY LATEST ${chan} * 20`);
  const deadline = Date.now() + 30000;
  let id: string | undefined;
  for (;;) {
    const lines = c.allLines.slice(start);
    const open = lines.find(l => / BATCH \+\S+ chathistory /.test(l));
    if (open) id = / BATCH \+(\S+) /.exec(open)![1];
    if (id && lines.some(l => l.includes(`BATCH -${id}`))) {
      const row = lines.find(l => l.includes(`batch=${id}`) && / PRIVMSG /.test(l)
                                  && l.includes(marker));
      expect(row, `no replayed row carrying "${marker}":\n${lines.join('\n')}`).toBeTruthy();
      return row!;
    }
    if (Date.now() > deadline)
      throw new Error(`CHATHISTORY LATEST ${chan} unanswered:\n${lines.join('\n')}`);
    await sleep(200);
  }
}

describe('chathistory: a | in the nick replays the true sender and account', () => {
  const clients: X3Client[] = [];
  const authed: X3Client[] = [];
  const poolAccounts: string[] = [];

  afterEach(async () => {
    // A pool account's login makes a bouncer session: end its hold so no
    // ghost stays behind for the next test.
    for (const c of authed) {
      try { await bouncerDisableHold(c); } catch { /* */ }
    }
    authed.length = 0;
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* */ }
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  it('an unauthenticated a|admin|b replays as itself, with no account tag', async () => {
    const chan = uniqueChannel('pipe');
    const id = uniqueId().slice(0, 5);
    const nick = `p|admin|${id}`;
    const text = `spoof? ${id} a|b|c`;

    const observer = await connect(`pobs${id}`, OBSERVER_CAPS);
    clients.push(observer);
    observer.send(`JOIN ${chan}`);
    await observer.waitForLine(new RegExp(`JOIN :?${chan}`), 10000);

    const speaker = await connect(nick, []);
    clients.push(speaker);
    speaker.send(`JOIN ${chan}`);
    await observer.waitForLine(new RegExp(`^(@\\S+ )?:${esc(nick)}!\\S+ JOIN `), 10000);
    speaker.send(`PRIVMSG ${chan} :${text}`);
    const live = await observer.waitForLine(new RegExp(` PRIVMSG ${chan} :`), 10000);
    expect(sourceOf(live).startsWith(`${nick}!`), live).toBe(true);
    await sleep(500);

    const row = await replayedLine(observer, chan, id);
    // The whole nick, and the source the live line carried.
    expect(sourceOf(row), row).toBe(sourceOf(live));
    // No account: before the fix this was account=admin.
    expect(tagsOf(row).account, row).toBeUndefined();
    // The text exactly, its own '|' included (no header bytes glued on).
    expect(textOf(row), row).toBe(text);
  }, 90000);

  it('an authenticated |-nick replays with its real account', async () => {
    const chan = uniqueChannel('pipe');
    const id = uniqueId().slice(0, 5);
    const nick = `q|${id}|z`;
    const text = `mine ${id}`;

    const observer = await connect(`qobs${id}`, OBSERVER_CAPS);
    clients.push(observer);
    observer.send(`JOIN ${chan}`);
    await observer.waitForLine(new RegExp(`JOIN :?${chan}`), 10000);

    const speaker = await connect(nick, ['message-tags']);
    clients.push(speaker);
    const { account, fromPool } = await setupTestAccount(speaker);
    authed.push(speaker);
    if (fromPool) poolAccounts.push(account);
    speaker.send(`JOIN ${chan}`);
    await observer.waitForLine(new RegExp(`^(@\\S+ )?:${esc(nick)}!\\S+ JOIN `), 10000);
    speaker.send(`PRIVMSG ${chan} :${text}`);
    const live = await observer.waitForLine(new RegExp(` PRIVMSG ${chan} :`), 10000);
    expect(sourceOf(live).startsWith(`${nick}!`), live).toBe(true);
    expect(tagsOf(live).account?.toLowerCase(), live).toBe(account.toLowerCase());
    await sleep(500);

    const row = await replayedLine(observer, chan, text);
    expect(sourceOf(row), row).toBe(sourceOf(live));
    // Before the fix: account=<the id between the two '|'>.
    expect(tagsOf(row).account?.toLowerCase(), row).toBe(account.toLowerCase());
    expect(textOf(row), row).toBe(text);
  }, 90000);
});
