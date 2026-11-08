/**
 * W5 Task 5: a write-forwarded REDACT follows the rule every REDACT that
 * reaches a store from elsewhere follows (a peer's live REDACT, a catch-up
 * row), and a REDACT that reached a store before its message is a tombstone
 * that hides the message when it is stored late.
 *
 * A server with no store of its own write-forwards each channel event to a
 * store (`CH W <target> <msgid> <ts> <sender> <account> <type> :<content>`),
 * a REDACT as type `R` with the redacted msgid first in its content. The
 * store keeps ONE REDACT row per message (rdx_row_decide): beside the
 * message when it holds it, else as a tombstone (user decision 2026-11-08,
 * superseding the 2026-10-24 no-orphan rule). A repeat under another
 * REDACT msgid, of a held message or of a tombstoned one, stores nothing.
 *
 * The late write-forward (the reviewer's O-T-S case): a leaf without a
 * store relays a message M it received from its uplink T and write-forwards
 * M back to T. T has no member, so it stored nothing from the relay. A
 * REDACT of M through T can reach T before that CH W does. T keeps the
 * REDACT as a tombstone, and when the CH W stores M, M stays hidden. Here
 * the hub is T: a member of the fake server makes the hub relay a leaf
 * user's M without storing it, the leaf user redacts M at once, and then
 * the fake sends the CH W a storeless server would. The hub's own page is
 * read with no federation (filler rows make its local page full), because
 * the leaf, which stored M and its REDACT, would hide M in a merged page.
 *
 * The fake P10 leaf (fuzz.fractalrealities.net, fake-server.ts) plays the
 * storeless server. Links a fake server: RUN_RESTART_TESTS=1, run alone.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { RawSocketClient, uniqueChannel, releaseTestAccount } from '../helpers/index.js';
import { HUB, LEAF, authed, operOn, say, sleep, tagOf, pageView } from '../helpers/chathistory-bed.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';

const RUN = process.env.RUN_RESTART_TESTS === '1';
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function chwTs(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}`;
}

/** The fake server write-forwards a REDACT of `parent` under `redactMsgid`. */
function chWRedact(f: FakeServer, chan: string, redactMsgid: string, parent: string): void {
  f.send(`${f.numeric} CH W ${chan} ${redactMsgid} ${chwTs(Date.now())} fz!fz@fuzz.example * R :${parent}`);
}

(RUN ? describe : describe.skip)('a write-forwarded REDACT: one row per message, a tombstone when the message is not here (W5 Task 5)', () => {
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

  it('a REDACT of a message the store never held is kept as a tombstone', async () => {
    const f = fake!;
    const orphan = f.msgid(100);   /* well-formed, never stored anywhere */
    chWRedact(f, chan, f.msgid(1), orphan);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, orphan, 'no such row')).toEqual({ contentVisible: false, redactRows: 1 });
    /* a second REDACT of it, under another msgid: no second tombstone */
    chWRedact(f, chan, f.msgid(4), orphan);
    await f.roundTrip(30000);
    expect(await pageView(HUB, chan, orphan, 'no such row')).toEqual({ contentVisible: false, redactRows: 1 });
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

  it('a message write-forwarded after its REDACT reached the store stays hidden', async () => {
    const f = fake!;
    const c = uniqueChannel('w5wl');
    const text = `w5wl late ${Math.random().toString(36).slice(2, 8)}`;
    /* L on the leaf owns the channel; the fake's member makes the hub relay
     * L's lines to it, while the hub itself has no member and stores none. */
    const L = await authed(LEAF, 'w5l', pool);
    clients.push(L);
    L.send(`JOIN ${c}`);
    await L.waitForLine(new RegExp(` JOIN :?${reEscape(c)}`, 'i'), 8000);
    await sleep(1500);
    const u = f.introduceUser(`fzm${Math.random().toString(36).slice(2, 7)}`);
    f.send(`${u.numeric} J ${c} ${Math.floor(Date.now() / 1000)}`);
    await f.roundTrip(30000);

    const from = f.mark();
    const start = L.allLines.length;
    const M = await say(L, c, text);
    await f.waitFor(l => / P /.test(l) && l.includes(text), 15000, from);   /* the hub relayed it */
    L.send(`REDACT ${c} ${M} :at once`);
    await L.waitForLine(new RegExp(reEscape(` REDACT ${c} ${M}`)), 8000);
    /* The hub has processed L's REDACT once it answers a line the leaf
     * routes to it later (the leaf queued the RD before echoing to L; the
     * leaf->hub link is in order): a leaf oper's remote TIME, answered by
     * the hub (a plain user's remote TIME is refused, 481). */
    const LO = await operOn(LEAF);
    clients.push(LO);
    LO.send(`TIME ${f.hubName}`);
    expect(await LO.waitForLine(/ 391 /, 15000), 'the hub answered').toMatch(new RegExp(`^(@\\S+ )?:${reEscape(f.hubName)} 391 `));

    /* Filler rows, older than M, fill the hub's own page: its LATEST then
     * answers from its store alone and does not federate to the leaf. */
    const echo = L.allLines.slice(start).find(l => / PRIVMSG /.test(l) && l.includes(text))!;
    const mMs = Date.parse(tagOf(echo, 'time')!);
    for (let i = 0; i < 40; i++)
      f.send(`${f.numeric} CH W ${c} ${f.msgid(200 + i, mMs - 60000 + i * 10)} ${chwTs(mMs - 60000 + i * 10)} fz!fz@fuzz.example * P :filler ${i}`);
    /* ... then the CH W of M a storeless leaf would send, after the REDACT */
    const lmask = echo.replace(/^@\S+ /, '').split(' ')[0].replace(/^:/, '');
    f.send(`${f.numeric} CH W ${c} ${M} ${chwTs(mMs)} ${lmask} * P :${text}`);
    await f.roundTrip(30000);

    expect(await pageView(HUB, c, M, text)).toEqual({ contentVisible: false, redactRows: 1 });
  }, 120000);
});
