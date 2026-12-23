import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  connectSlotClient,
  ownNick,
} from '../helpers/index.js';

/**
 * A multiline batch gets exactly the send checks its lines get as
 * single-line PRIVMSGs / NOTICEs from the same sender to the same target,
 * once, at the origin, before anything is delivered, echoed, stored or
 * relayed (fix/multiline-send-checks).  Before the fix m_batch.c made none
 * of them: a multiline DM passed the target's +R, +D, +q and SILENCE, and a
 * channel batch passed +m (no voice), +b and the other channel modes.
 *
 * Refused, the sender gets the numeric a single line gets (486 +R, 404 a
 * channel it may not speak in), ONCE for the batch -- not once per line --
 * and nothing of the batch goes anywhere: no recipient, no echo.  A
 * SILENCEd sender is answered as for a delivered batch (the echo, with a
 * msgid) while nothing reaches the target, as for a single line: a
 * missing echo would tell the sender it is on the target's list.
 *
 * Bed shape: leaf (nefarious2, fork) -> hub (nefarious, fork) -> stock
 * slot (nefarious-upstream, legacy, port 6671).  The sender is on the leaf
 * and its target on the hub, so the batch would cross as ML; a slot target
 * would get the origin's single-line fallback.
 */
describe('multiline: a batch gets the send checks of its lines', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];
  const ML_CAPS = ['draft/multiline', 'batch', 'message-tags', 'standard-replies', 'echo-message'];

  afterEach(() => {
    for (const client of clients) {
      try {
        client.send('QUIT');
        client.close();
      } catch {
        /* ignore */
      }
    }
    clients.length = 0;
  });

  const track = (c: RawSocketClient): RawSocketClient => {
    clients.push(c);
    return c;
  };

  const sendBatch = (c: RawSocketClient, ref: string, target: string, lines: string[], cmd = 'PRIVMSG'): void => {
    c.send(`BATCH +${ref} draft/multiline ${target}`);
    for (const l of lines) c.send(`@batch=${ref} ${cmd} ${target} :${l}`);
    c.send(`BATCH -${ref}`);
  };

  /** Lines `c` got that carry `from`'s message (a batch or single lines). */
  const fromSender = (c: RawSocketClient, from: string): string[] =>
    c.allLines.filter(l => new RegExp(`^(@\\S+ )?:${from}!\\S+ (PRIVMSG|NOTICE|BATCH) `, 'i').test(l));

  /** Numerics `numeric` the client got. */
  const numerics = (c: RawSocketClient, numeric: string): string[] =>
    c.allLines.filter(l => new RegExp(`^(@\\S+ )?:\\S+ ${numeric} `).test(l));

  /** The sender's own echo of its batch (echo-message). */
  const echoes = (c: RawSocketClient): string[] =>
    c.allLines.filter(l => / BATCH \+\S+ draft\/multiline /.test(l));

  it('a DM batch to a +R user from an unauthenticated sender is refused with one 486', async () => {
    const target = track(await connectClient(PRIMARY_SERVER, 'mscr', ML_CAPS));
    const tnick = ownNick(target);
    target.send(`MODE ${tnick} +R`);
    await target.waitForLine(new RegExp(` MODE ${tnick} :?\\+R`, 'i'), 5000);
    const sender = track(await connectClient(SECONDARY_SERVER, 'mscs', ML_CAPS));
    const snick = ownNick(sender);
    await sleep(500);

    sendBatch(sender, 'r1', tnick, ['one', 'two', 'three']);
    const reply = await sender.waitForNumeric('486', 8000);
    expect(reply.raw).toMatch(/PRIVMSG/);
    await sleep(1500);
    expect(numerics(sender, '486')).toHaveLength(1);
    expect(echoes(sender)).toEqual([]);
    expect(fromSender(target, snick)).toEqual([]);
  });

  it('a NOTICE batch to a +R user is refused the same way, the 486 naming NOTICE', async () => {
    const target = track(await connectClient(PRIMARY_SERVER, 'mscn', ML_CAPS));
    const tnick = ownNick(target);
    target.send(`MODE ${tnick} +R`);
    await target.waitForLine(new RegExp(` MODE ${tnick} :?\\+R`, 'i'), 5000);
    const sender = track(await connectClient(SECONDARY_SERVER, 'mscs', ML_CAPS));
    const snick = ownNick(sender);
    await sleep(500);

    sendBatch(sender, 'n1', tnick, ['one', 'two'], 'NOTICE');
    const reply = await sender.waitForNumeric('486', 8000);
    expect(reply.raw).toMatch(/NOTICE/);
    await sleep(1500);
    expect(numerics(sender, '486')).toHaveLength(1);
    expect(fromSender(target, snick)).toEqual([]);
  });

  it('a DM batch to a +R user on the stock slot is refused at the origin: no fallback line goes out', async () => {
    const slot = track(await connectSlotClient('mscl'));
    const tnick = ownNick(slot);
    slot.send(`MODE ${tnick} +R`);
    await slot.waitForLine(new RegExp(` MODE ${tnick} :?\\+R`, 'i'), 5000);
    const sender = track(await connectClient(SECONDARY_SERVER, 'mscs', ML_CAPS));
    const snick = ownNick(sender);
    await sleep(1000);

    sendBatch(sender, 'l1', tnick, ['one', 'two', 'three']);
    await sender.waitForNumeric('486', 8000);
    await sleep(2000);
    expect(numerics(sender, '486')).toHaveLength(1);
    expect(fromSender(slot, snick)).toEqual([]);
    // No fallback went out, so no WARN about one either.
    expect(sender.allLines.some(l => / WARN BATCH MULTILINE_FALLBACK /.test(l))).toBe(false);
  });

  it('a DM batch to a user who SILENCEs the sender reaches no one, and the sender is answered as for a delivered one', async () => {
    const sender = track(await connectClient(SECONDARY_SERVER, 'mscs', ML_CAPS));
    const snick = ownNick(sender);
    const target = track(await connectClient(PRIMARY_SERVER, 'mscz', ML_CAPS));
    const tnick = ownNick(target);
    target.send(`SILENCE +${snick}!*@*`);
    await target.waitForLine(new RegExp(` SILENCE :?\\+${snick}!\\*@\\*`, 'i'), 5000);
    await sleep(1000);

    // Only what arrives AFTER the batch counts: the registration burst has
    // 4xx numerics of its own (422 on this bed).
    const before = sender.allLines.length;
    sendBatch(sender, 's1', tnick, ['one', 'two', 'three']);
    // The echo a delivered batch gets: one batch, opened with a msgid.
    // (Before the answer was made the same as a delivered one's, the sender
    // got nothing at all, which told it that the target silences it.)
    const opened = await sender.waitForLine(new RegExp(` BATCH \\+\\S+ draft/multiline ${tnick}`, 'i'), 8000);
    expect(opened).toMatch(/^@\S*msgid=[^; ]+/);
    await sender.waitForLine(/ BATCH -\S+/, 8000);
    // A single line is answered the same way.
    sender.send(`PRIVMSG ${tnick} :single`);
    await sender.waitForLine(new RegExp(`:${snick}!\\S+ PRIVMSG ${tnick} :single`, 'i'), 8000);
    // The marker: somebody the target does not silence writes to it from the
    // sender's server, after the batch and the single line.  Once that is
    // at the target, anything of the sender's would have been there too.
    const other = track(await connectClient(SECONDARY_SERVER, 'msco', ML_CAPS));
    other.send(`PRIVMSG ${tnick} :marker`);
    await target.waitForLine(new RegExp(` PRIVMSG ${tnick} :marker`, 'i'), 8000);
    expect(echoes(sender)).toHaveLength(1);
    expect(sender.allLines.slice(before).filter(l => /^(@\S+ )?:\S+ (FAIL|4\d\d) /.test(l))).toEqual([]);
    expect(fromSender(target, snick)).toEqual([]);
  });

  it('a channel batch from a member without voice in a +m channel is refused with one 404', async () => {
    const chan = uniqueChannel('mscm');
    const op = track(await connectClient(PRIMARY_SERVER, 'mscop', ML_CAPS));
    op.send(`JOIN ${chan}`);
    await op.waitForJoin(chan);
    op.send(`MODE ${chan} +m`);
    await op.waitForLine(new RegExp(` MODE ${chan} :?\\+m`, 'i'), 5000);
    const member = track(await connectClient(PRIMARY_SERVER, 'mscmb', ML_CAPS));
    member.send(`JOIN ${chan}`);
    await member.waitForJoin(chan);
    const sender = track(await connectClient(SECONDARY_SERVER, 'mscs', ML_CAPS));
    const snick = ownNick(sender);
    sender.send(`JOIN ${chan}`);
    await sender.waitForJoin(chan);
    await sleep(1000);

    sendBatch(sender, 'm1', chan, ['one', 'two', 'three']);
    await sender.waitForNumeric('404', 8000);
    await sleep(1500);
    expect(numerics(sender, '404')).toHaveLength(1);
    expect(echoes(sender)).toEqual([]);
    expect(fromSender(member, snick)).toEqual([]);
    expect(fromSender(op, snick)).toEqual([]);
  });

  it('a channel batch from a banned member is refused with one 404', async () => {
    const chan = uniqueChannel('mscb');
    const op = track(await connectClient(PRIMARY_SERVER, 'mscop', ML_CAPS));
    op.send(`JOIN ${chan}`);
    await op.waitForJoin(chan);
    const member = track(await connectClient(PRIMARY_SERVER, 'mscmb', ML_CAPS));
    member.send(`JOIN ${chan}`);
    await member.waitForJoin(chan);
    const sender = track(await connectClient(SECONDARY_SERVER, 'mscs', ML_CAPS));
    const snick = ownNick(sender);
    sender.send(`JOIN ${chan}`);
    await sender.waitForJoin(chan);
    op.send(`MODE ${chan} +b ${snick}!*@*`);
    await sender.waitForLine(new RegExp(` MODE ${chan} :?\\+b `, 'i'), 5000);
    await sleep(500);

    sendBatch(sender, 'b1', chan, ['one', 'two', 'three']);
    await sender.waitForNumeric('404', 8000);
    await sleep(1500);
    expect(numerics(sender, '404')).toHaveLength(1);
    expect(echoes(sender)).toEqual([]);
    expect(fromSender(member, snick)).toEqual([]);
    // The same sender's single line is refused the same way.
    sender.send(`PRIVMSG ${chan} :single`);
    await sleep(1000);
    expect(numerics(sender, '404')).toHaveLength(2);
  });
});
