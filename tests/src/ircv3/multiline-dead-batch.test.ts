import { describe, it, expect, afterEach } from 'vitest';
import {
  uniqueChannel,
  uniqueId,
  uniqueNick,
  X3Client,
  setupTestAccount,
  releaseTestAccount,
  PRIMARY_SERVER,
} from '../helpers/index.js';

/**
 * Dead-batch line swallowing (client-batch spec: after a FAIL, "all
 * past and future messages in this batch will be ignored").
 *
 * Previously, once a multiline batch died (limit exceeded, bad
 * reftag, timeout), the connection's active-batch state was cleared --
 * and every subsequent `@batch=<dead-ref>` PRIVMSG fell through to
 * NORMAL DELIVERY, spraying the client's half-batch into the channel
 * line by line.  Red on pre-fix binaries.
 */

describe('multiline dead-batch swallowing', () => {
  const clients: X3Client[] = [];
  const poolAccounts: string[] = [];
  const track = (c: X3Client): X3Client => { clients.push(c); return c; };

  afterEach(async () => {
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* */ }
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  async function mk(prefix: string, caps: string[]): Promise<X3Client> {
    const c = new X3Client();
    track(c);
    await c.connect(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
    await c.capLs();
    await c.capReq(caps);
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001');
    await new Promise(r => setTimeout(r, 400));
    c.clearRawBuffer();
    const acct = await setupTestAccount(c);
    if (acct.fromPool) poolAccounts.push(acct.account);
    return c;
  }

  it('lines tagged with a FAILed batch ref are ignored, not delivered', async () => {
    const s = await mk('dbs', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    const w = await mk('dbw', ['batch', 'server-time', 'message-tags']);

    const channel = uniqueChannel('dbat');
    s.send(`JOIN ${channel}`);
    await s.waitForJoin(channel);
    w.send(`JOIN ${channel}`);
    await w.waitForJoin(channel);
    await new Promise(r => setTimeout(r, 300));

    // Kill a batch deliberately: bogus reftag charset triggers
    // FAIL INVALID_REFTAG without ever opening the batch.
    const deadRef = 'bad!ref';
    s.clearRawBuffer();
    s.send(`BATCH +${deadRef} draft/multiline ${channel}`);
    const fail = await s.waitForParsedLine(
      m => m.command === 'FAIL' && m.params[0] === 'BATCH',
      5000
    );
    expect(fail.params[1]).toBe('INVALID_REFTAG');

    // The client keeps streaming into the dead batch.
    const leakId = uniqueId();
    w.clearRawBuffer();
    s.send(`@batch=${deadRef} PRIVMSG ${channel} :leaked ${leakId}`);
    s.send(`@batch=${deadRef} PRIVMSG ${channel} :leaked2 ${leakId}`);

    // Control message proves the witness pipeline is live.
    const okId = uniqueId();
    s.send(`PRIVMSG ${channel} :control ${okId}`);
    const ctrl = await w.waitForParsedLine(
      m => m.command === 'PRIVMSG' && (m.params[1] ?? '').includes(okId),
      5000
    );
    expect(ctrl).toBeTruthy();

    // The dead-batch lines must never have reached the channel.
    const raw = (w as unknown as { lines?: Array<{ raw: string }> }).lines ?? [];
    const leaked = raw.some(l => l.raw.includes(leakId));
    expect(
      leaked,
      'dead-batch lines were delivered to the channel as ordinary messages'
    ).toBe(false);
  });

  /* FAIL BATCH UNKNOWN_TYPE carries the reference tag, as the client-batch
   * framework defines it: UNKNOWN_TYPE <reference-tag> <type>, the reference
   * as the client sent it without its '+'.  Two senders reach it: a client
   * with draft/multiline in use (m_batch(), after the reference check), and
   * one with no client batch type in use (the early refusal; its reference is
   * not checked there, so it may be empty, and is then sent as '*'). */
  const UNKNOWN = 'example.org/no-such-batch-type';
  const lines = (c: X3Client): Array<{ raw: string }> =>
    (c as unknown as { lines?: Array<{ raw: string }> }).lines ?? [];

  it('with draft/multiline in use, an unknown type is refused FAIL BATCH UNKNOWN_TYPE <reference> <type>, its lines ignored', async () => {
    const s = await mk('dbu', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    const w = await mk('dbv', ['batch', 'server-time', 'message-tags']);

    const channel = uniqueChannel('dbut');
    s.send(`JOIN ${channel}`);
    await s.waitForJoin(channel);
    w.send(`JOIN ${channel}`);
    await w.waitForJoin(channel);
    await new Promise(r => setTimeout(r, 300));

    const ref = `u${uniqueId().slice(0, 6)}`;
    s.clearRawBuffer();
    s.send(`BATCH +${ref} ${UNKNOWN} ${channel}`);
    const fail = await s.waitForParsedLine(
      m => m.command === 'FAIL' && m.params[0] === 'BATCH',
      10000
    );
    expect(fail.params, 'FAIL BATCH UNKNOWN_TYPE <reference> <type> :<description>')
      .toEqual(['BATCH', 'UNKNOWN_TYPE', ref, UNKNOWN, 'Unknown batch type']);

    const leakId = uniqueId();
    w.clearRawBuffer();
    s.send(`@batch=${ref} PRIVMSG ${channel} :leaked ${leakId}`);
    const okId = uniqueId();
    s.send(`PRIVMSG ${channel} :control ${okId}`);
    await w.waitForParsedLine(
      m => m.command === 'PRIVMSG' && (m.params[1] ?? '').includes(okId),
      10000
    );
    expect(
      lines(w).some(l => l.raw.includes(leakId)),
      'a refused batch\'s line was delivered to the channel'
    ).toBe(false);
  });

  it('with no client batch type in use, an empty reference is sent as * : FAIL BATCH UNKNOWN_TYPE * <type>', async () => {
    const s = await mk('dbe', ['batch', 'server-time', 'message-tags']);
    s.clearRawBuffer();
    s.send(`BATCH + ${UNKNOWN}`);
    const fail = await s.waitForParsedLine(
      m => m.command === 'FAIL' && m.params[0] === 'BATCH',
      10000
    );
    expect(fail.params, 'FAIL BATCH UNKNOWN_TYPE * <type> :<description>')
      .toEqual(['BATCH', 'UNKNOWN_TYPE', '*', UNKNOWN, 'Unknown batch type']);
  });

  /* A reference (or, in UNKNOWN_TYPE, a type) that cannot be sent whole as a
   * middle parameter -- empty, starting with ':', holding a space, or longer
   * than a reference may be (64) -- is not echoed: '*' stands in its place,
   * so the reply line is neither cut short nor read with the wrong
   * parameters.  A reference may not start with ':' (it would be read as the
   * trailing parameter): such an opening is refused INVALID_REFTAG and no
   * batch is open under it.  Each reply is asserted whole, description
   * included (the line was not cut). */
  const failBatch = (c: X3Client) => c.waitForParsedLine(
    m => m.command === 'FAIL' && m.params[0] === 'BATCH',
    10000
  );
  const longRef = `r${'x'.repeat(199)}`;   // 200 characters

  it('T1 no client batch type in use: BATCH +:x <type> is answered UNKNOWN_TYPE * <type>', async () => {
    const s = await mk('dbt1', ['batch', 'server-time', 'message-tags']);
    s.clearRawBuffer();
    s.send('BATCH +:x foo');
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'UNKNOWN_TYPE', '*', 'foo', 'Unknown batch type']);
  });

  it('T2 no client batch type in use: a 200-character reference is answered UNKNOWN_TYPE * <type>', async () => {
    const s = await mk('dbt2', ['batch', 'server-time', 'message-tags']);
    s.clearRawBuffer();
    s.send(`BATCH +${longRef} foo`);
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'UNKNOWN_TYPE', '*', 'foo', 'Unknown batch type']);
  });

  it('T3 no client batch type in use: a type sent as a trailing parameter with a space is answered UNKNOWN_TYPE <ref> *', async () => {
    const s = await mk('dbt3', ['batch', 'server-time', 'message-tags']);
    s.clearRawBuffer();
    s.send('BATCH +x :a b');
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'UNKNOWN_TYPE', 'x', '*', 'Unknown batch type']);
  });

  it('T4 draft/multiline in use: BATCH +:x draft/multiline is refused INVALID_REFTAG *, no batch open under it', async () => {
    const s = await mk('dbt4', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    const w = await mk('dbt4w', ['batch', 'server-time', 'message-tags']);
    const channel = uniqueChannel('dbt4');
    s.send(`JOIN ${channel}`);
    await s.waitForJoin(channel);
    w.send(`JOIN ${channel}`);
    await w.waitForJoin(channel);
    await new Promise(r => setTimeout(r, 300));

    s.clearRawBuffer();
    const mark = s.allParsedLines.length;
    s.send(`BATCH +:x draft/multiline ${channel}`);
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'INVALID_REFTAG', '*', 'Invalid batch reference tag']);

    const leakId = uniqueId();
    w.clearRawBuffer();
    s.send(`@batch=:x PRIVMSG ${channel} :leaked ${leakId}`);
    s.send('BATCH -:x');
    // The closing BATCH -:x names no open batch: a dead line, dropped
    // quietly (batch meter, dead lines) -- no FAIL.
    const okId = uniqueId();
    s.send(`PRIVMSG ${channel} :control ${okId}`);
    await w.waitForParsedLine(
      m => m.command === 'PRIVMSG' && (m.params[1] ?? '').includes(okId),
      10000
    );
    expect(
      lines(w).some(l => l.raw.includes(leakId)),
      'a line of the refused batch reached the channel'
    ).toBe(false);
    expect(
      s.allParsedLines.slice(mark).filter(m => m.command === 'FAIL' && m.params[0] === 'BATCH').map(m => m.params),
      'every FAIL BATCH the sender got'
    ).toEqual([
      ['BATCH', 'INVALID_REFTAG', '*', 'Invalid batch reference tag'],
    ]);
  });

  it('T5 draft/multiline in use: an over-long reference is refused INVALID_REFTAG *', async () => {
    const s = await mk('dbt5', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    const channel = uniqueChannel('dbt5');
    s.send(`JOIN ${channel}`);
    await s.waitForJoin(channel);
    s.clearRawBuffer();
    s.send(`BATCH +${longRef} draft/multiline ${channel}`);
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'INVALID_REFTAG', '*', 'Invalid batch reference tag']);
  });

  it('T5b draft/multiline in use: the end of a batch whose reference is sent as a trailing parameter with a space is dropped quietly', async () => {
    const s = await mk('dbt5b', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    s.clearRawBuffer();
    const mark = s.allParsedLines.length;
    s.send('BATCH :-a b');
    // It names no open batch: a dead line (batch meter, dead lines), no FAIL.
    const token = `t5b${uniqueId().slice(0, 6)}`;
    s.send(`PING :${token}`);
    await s.waitForParsedLine(m => m.command === 'PONG' && m.params.includes(token), 10000);
    expect(s.allParsedLines.slice(mark).filter(m => m.command === 'FAIL').map(m => m.raw)).toEqual([]);
  });

  /* Only printable ASCII (0x21-0x7e) is echoed: a reference or type holding
   * any other byte -- here 'é', sent as its UTF-8 bytes 0xc3 0xa9 -- is
   * answered with '*'. */
  it('U1 no client batch type in use: a type with a non-ASCII byte is answered UNKNOWN_TYPE <ref> *', async () => {
    const s = await mk('dbu1', ['batch', 'server-time', 'message-tags']);
    s.clearRawBuffer();
    s.send('BATCH +x typ\u00e9');
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'UNKNOWN_TYPE', 'x', '*', 'Unknown batch type']);
  });

  it('U2 no client batch type in use: a reference with a non-ASCII byte is answered UNKNOWN_TYPE * <type>', async () => {
    const s = await mk('dbu2', ['batch', 'server-time', 'message-tags']);
    s.clearRawBuffer();
    s.send('BATCH +r\u00e9 foo');
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'UNKNOWN_TYPE', '*', 'foo', 'Unknown batch type']);
  });

  it('U3 draft/multiline in use: a reference with a non-ASCII byte is refused INVALID_REFTAG *', async () => {
    const s = await mk('dbu3', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    s.clearRawBuffer();
    s.send(`BATCH +r\u00e9 draft/multiline ${uniqueChannel('dbu3')}`);
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'INVALID_REFTAG', '*', 'Invalid batch reference tag']);
  });

  it('G1 draft/multiline in use: a type over 64 characters, after the reference check, is answered UNKNOWN_TYPE <ref> *', async () => {
    const s = await mk('dbg1', [
      'batch', 'server-time', 'message-tags', 'draft/multiline',
    ]);
    s.clearRawBuffer();
    // A target follows the type, or the opening is answered 461 before the type is read.
    s.send(`BATCH +x ${'t'.repeat(65)} ${uniqueChannel('dbg1')}`);
    const fail = await failBatch(s);
    expect(fail.params).toEqual(['BATCH', 'UNKNOWN_TYPE', 'x', '*', 'Unknown batch type']);
  });
});
