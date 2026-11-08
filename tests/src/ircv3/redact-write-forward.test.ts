/**
 * W5 Task 5, ruling R21: a write-forwarded REDACT follows the same orphan
 * and repeat rule as every other REDACT that reaches a store from
 * elsewhere (a peer's live REDACT, a catch-up row).
 *
 * A server with no store of its own write-forwards each channel event to a
 * store (`CH W <target> <msgid> <ts> <sender> <account> <type> :<content>`),
 * a REDACT as type `R` with the redacted msgid first in its content. The
 * store kept every such REDACT row: one for a message it never held (an
 * orphan: a REDACT line in its pages for nothing), and a second one for a
 * message already redacted under another REDACT msgid. Now it stores the
 * row only when it holds the message and no REDACT row annotates it yet
 * (rdx_row_decide).
 *
 * The fake P10 leaf (fuzz.fractalrealities.net, fake-server.ts) plays the
 * storeless server: it links to the hub and sends the CH W lines. The hub's
 * authenticated H owns the channel's rows (the bed runs
 * CHATHISTORY_REQUIRE_AUTH at 0; prod at 1).
 *
 * The other half of R21, that a storeless server sends its CH W ahead of
 * the message's own relay, needs a real fork server without a store. The
 * bed has none, and making one at runtime (SET CHATHISTORY_STORE FALSE on
 * a bed server) withdraws and re-floods its storage advertisement and opens
 * an absence window on its peer that outlives the test. That half is pinned
 * by review (forward_channel_history, ircd_relay.c; ms_tagmsg).
 *
 * Links a fake server: RUN_RESTART_TESTS=1, run alone.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { RawSocketClient, uniqueChannel, releaseTestAccount } from '../helpers/index.js';
import { HUB, authed, say, sleep, pageView } from '../helpers/chathistory-bed.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN = process.env.RUN_RESTART_TESTS === '1';
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The fake server write-forwards a REDACT of `parent` under `redactMsgid`. */
function chWRedact(f: FakeServer, chan: string, redactMsgid: string, parent: string): void {
  const ms = Date.now();
  const ts = `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}`;
  f.send(`${f.numeric} CH W ${chan} ${redactMsgid} ${ts} fz!fz@fuzz.example * R :${parent}`);
}

(RUN ? describe : describe.skip)('a write-forwarded REDACT is stored only beside its message, once (W5 Task 5, R21)', () => {
  const pool: string[] = [];
  const clients: RawSocketClient[] = [];
  const chan = uniqueChannel('w5wf');
  const t1 = `w5wf held ${Math.random().toString(36).slice(2, 8)}`;
  const t2 = `w5wf redacted ${Math.random().toString(36).slice(2, 8)}`;
  let H: RawSocketClient;
  let M1 = '';
  let M2 = '';
  let fake: FakeServer | null = null;

  beforeAll(async () => {
    H = await authed(HUB, 'w5h', pool);
    clients.push(H);
    H.send(`JOIN ${chan}`);
    await H.waitForLine(new RegExp(` JOIN :?${reEscape(chan)}`, 'i'), 8000);
    await sleep(500);
    M1 = await say(H, chan, t1);
    M2 = await say(H, chan, t2);
    H.send(`REDACT ${chan} ${M2} :first`);
    await H.waitForLine(new RegExp(reEscape(` REDACT ${chan} ${M2}`)), 8000);
    await sleep(500);
    fake = await linkFakeServer();
  }, 90000);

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

  it('a REDACT of a message the store never held stores nothing', async () => {
    const f = fake!;
    const orphan = f.msgid(100);   /* well-formed, never stored anywhere */
    chWRedact(f, chan, f.msgid(1), orphan);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, orphan, 'no such row')).toEqual({ contentVisible: false, redactRows: 0 });
  }, 60000);

  it('a repeat under a new REDACT msgid stores no second row', async () => {
    const f = fake!;
    chWRedact(f, chan, f.msgid(2), M2);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, M2, t2)).toEqual({ contentVisible: false, redactRows: 1 });
  }, 60000);

  it('a REDACT of a message the store holds is stored', async () => {
    const f = fake!;
    chWRedact(f, chan, f.msgid(3), M1);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, M1, t1)).toEqual({ contentVisible: false, redactRows: 1 });
  }, 60000);
});
