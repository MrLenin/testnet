/**
 * PR #155 (refs #154): when the trim deletes a REDACT row it deletes the
 * original it redacts in the same batch, so the redacted text never comes
 * back.
 *
 * A redaction lives only in its REDACT row (replay hides the original
 * because the REDACT row is its reply_index child).  Before #155, any trim
 * delete that took the REDACT row and left the original brought the
 * redacted text back.  The simplest bed shape: a peer whose clock runs
 * behind stamps the REDACT older than the hub's retention.  The hub stores
 * it under that time (one event, one time), so the next age-out pass takes
 * the REDACT row at once while the original, stored just now, is well
 * inside retention.
 *
 * Here the fake P10 leaf (fake-server.ts) plays that peer: its user, logged
 * into a throwaway account, redacts the hub user's message
 * with an `@A` time of (retention + 1) days ago.  Filler rows written
 * forward by the fake, older than the original, keep the hub's own LATEST
 * page full, so it answers from the hub's store alone and never federates
 * to the leaf (which may hold its own REDACT row on another schedule).
 *
 * The age-out pass is kicked by moving CHATHISTORY_RETENTION up one day and
 * back (a retention change starts a pass at the next trim tick); retention
 * ends where it started.  No ircd.conf change.
 *
 * Before #155 (tip 7f53d940) the last expectation fails: the page shows the
 * redacted text.  Scratch-server run of the same shape (one server, a fake
 * services link): tip "original BACK", #155 "original gone".
 *
 * Links a fake server: RUN_RESTART_TESTS=1, run alone.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { RawSocketClient, uniqueChannel, uniqueId, releaseTestAccount } from '../helpers/index.js';
import { HUB, authed, operOn, say, sleep, tagOf, pageView } from '../helpers/chathistory-bed.js';
import { linkFakeServer, p10b64, type FakeServer } from '../helpers/fake-server.js';
import { trimStats, setFeature, chW } from '../helpers/trim-stats.js';

const RUN = process.env.RUN_RESTART_TESTS === '1';
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DAY_MS = 86_400_000;
/** One maintenance interval (300 s on the bed) plus slices under valgrind. */
const AGEOUT_WAIT_MS = 480_000;

(RUN ? describe : describe.skip)('#155: a trimmed REDACT row takes its original with it', () => {
  const pool: string[] = [];
  const clients: RawSocketClient[] = [];
  let fake: FakeServer | null = null;

  afterAll(async () => {
    if (fake) {
      try { await fake.squit(); } catch { /* */ }
      fake = null;
    }
    for (const c of clients) {
      try { c.send('QUIT'); c.close(); } catch { /* already gone */ }
    }
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  it('a REDACT row stamped before retention ages out; the redacted text does not come back', async () => {
    const chan = uniqueChannel('rd155');
    const text = `rd155 secret ${uniqueId()}`;
    const acct = `rd155r${uniqueId()}`;

    const op = await operOn(HUB);
    clients.push(op);
    const days = (await trimStats(op)).configuredDays;
    expect(days, 'STATS chathistory names the configured retention').toBeGreaterThan(0);

    const H = await authed(HUB, 'rd155h', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(500);
    const start = H.allLines.length;
    const M = await say(H, chan, text);
    const echo = H.allLines.slice(start).find(l => / PRIVMSG /.test(l) && l.includes(text))!;
    const mMs = Date.parse(tagOf(echo, 'time')!);

    fake = await linkFakeServer();
    const f = fake;
    /* Filler rows older than M: the hub's LATEST * 30 stays full from its
     * own store, before and after M goes. */
    for (let i = 0; i < 40; i++)
      chW(f, chan, f.msgid(200 + i, mMs - 60000 + i * 10), mMs - 60000 + i * 10, '*', `rd155 filler ${i}`);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, M, text), 'the original is stored and shown').toEqual({ contentVisible: true, redactRows: 0 });

    /* The fake's user, logged into its own account, redacts M with a time
     * one day before the retention cutoff (its clock runs behind). */
    const uNum = f.numeric + p10b64(900, 3);
    const uNick = `rd155u${uniqueId().slice(0, 4)}`;
    f.send(`${f.numeric} N ${uNick} 1 ${Math.floor(Date.now() / 1000)} fz fuzz.example +r ${acct} B]AAAB ${uNum} :fake redacter`);
    const oldMs = Date.now() - (days! + 1) * DAY_MS;
    const rMsgid = f.msgid(1, oldMs);
    f.send(`${f.tag([rMsgid], oldMs)}${uNum} RD ${chan} ${M} :rd155`);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, M, text), 'redacted: hidden, and the REDACT row is on the page')
      .toEqual({ contentVisible: false, redactRows: 1 });

    /* Kick an age-out pass; retention ends where it started. */
    await setFeature(op, 'CHATHISTORY_RETENTION', days! + 1);
    await setFeature(op, 'CHATHISTORY_RETENTION', days!);

    /* The signal that the age-out took the REDACT row is the page itself:
     * the row is gone from it.  (The row's owner bytes are no signal on the
     * bed: STATS showed 0 bytes for the fake user's account while the row
     * was on the page, 2026-11-14.) */
    const deadline = Date.now() + AGEOUT_WAIT_MS;
    let rows = -1;
    while (Date.now() < deadline) {
      rows = (await pageView(HUB, chan, M, text)).redactRows;
      if (rows === 0) break;
      await sleep(10000);
    }
    expect(rows, 'the age-out took the REDACT row (it is no longer on the page)').toBe(0);

    /* The original, well inside retention, went with its REDACT row. */
    expect(await pageView(HUB, chan, M, text), 'the redacted text stays gone').toEqual({ contentVisible: false, redactRows: 0 });
  }, AGEOUT_WAIT_MS + 180_000);
});
