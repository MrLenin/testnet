import { describe, it, expect, afterEach } from 'vitest';
import { uniqueNick, uniqueId } from '../helpers/index.js';
import {
  WebSocketTestClient,
  WebSocketFrame,
  WS_OPCODE,
  buildUnmaskedFrame,
} from '../helpers/websocket-client.js';

/* The WSS port: 8443 inside the compose network, 9998 as mapped on the host
 * (Chromium refuses 6697, so the bed maps 9998; 8443 is not mapped). */
const WS_PORT = parseInt(process.env.WS_PORT ?? (process.env.IRC_HOST === 'localhost' ? '9998' : '8443'));

/** The largest WebSocket message the server accepts (WS_MAX_PAYLOAD). */
const WS_MAX_PAYLOAD = 16384;

/** Longest Close reason: a control frame carries 125 bytes, two of them the status. */
const WS_CLOSE_REASON_MAX = 123;

/**
 * The WebSocket close handshake (RFC 6455), as a client sees it on the way
 * out (evilnet/nefarious2 fix/websocket-close-handshake).
 *
 *  - §5.5.1: after sending a Close an endpoint sends no more data frames.
 *    exit_client() sent the farewell Close and then the "ERROR :Closing
 *    Link" line, and a protocol error's coded Close went out before the
 *    exit, so the ERROR text frame followed the Close.  Web IRC clients
 *    show the quit reason from the ERROR line, so it stays and goes first:
 *    every exit now ends with the ERROR line (if any), then exactly one
 *    Close, then nothing.  A client's own Close is answered the same way.
 *  - §7.4.1: 1005, 1006 and 1015 never go on the wire, and 1004, 0-999,
 *    1016-2999 and anything over 4999 are not assigned.  The answer to a
 *    client's Close echoed whatever status it carried; a Close carrying
 *    one of those, or a 1-byte body, is now answered with 1002, and one
 *    whose reason is not UTF-8 with 1007.
 *  - §5.5, §8.1: the Close reason must be UTF-8.  The farewell's reason
 *    (the exit comment, a QUIT's text in it) was cut at byte 123 wherever
 *    that fell and sent as it came, so a browser could fail the close and
 *    report 1006.  It is now made UTF-8 and cut at a character boundary.
 *  - §8.1: a reassembled TEXT message is checked for UTF-8 to its length;
 *    the check stopped at a NUL.  A single TEXT frame is still sanitised,
 *    not refused, and is now checked to its length too: one that is not
 *    UTF-8 is delivered only up to its first NUL (the bytes after it are
 *    the ones the sanitiser never sees); a valid one is delivered whole.
 */

/** How the server ended a connection. */
interface Ending {
  what: string;
  /** Every frame since the last clearFrames(), in order. */
  frames: WebSocketFrame[];
  /** Where the Close frames are in `frames`. */
  closeAt: number[];
  /** The first Close's status (undefined for an empty Close or none). */
  code?: number;
  /** The first Close's reason, as raw bytes. */
  reason: Buffer;
  /** The "ERROR :Closing Link" line, when there was one. */
  error?: string;
  /** Where the ERROR line is in `frames` (-1: none). */
  errorAt: number;
}

/** Bytes that are valid UTF-8 survive a decode/encode round trip
 *  (an invalid sequence decodes to U+FFFD). */
function isUtf8(bytes: Buffer): boolean {
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

describe('WebSocket close handshake (RFC 6455 §5.5.1, §7.4, §8.1)', () => {
  const clients: WebSocketTestClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      try { c.disconnect(); } catch { /* */ }
    }
    clients.length = 0;
  });

  async function connect(subprotocol = 'text.ircv3.net'): Promise<WebSocketTestClient> {
    const ws = new WebSocketTestClient(undefined, WS_PORT);
    clients.push(ws);
    await ws.connect(subprotocol);
    return ws;
  }

  /** A registered WebSocket client, its welcome burst settled and cleared. */
  async function registered(prefix: string, subprotocol?: string): Promise<{ ws: WebSocketTestClient; nick: string }> {
    const ws = await connect(subprotocol);
    const nick = uniqueNick(prefix);
    expect(await ws.register(nick), `${nick} registered over WebSocket`).toBe(true);
    await new Promise(r => setTimeout(r, 300));
    ws.clearFrames();
    return { ws, nick };
  }

  /** Wait for the server to drop `ws`, then read how it ended.  Nothing is
   *  asserted here but the drop: each case checks what it is about first,
   *  then the shape with expectOneCloseLast(). */
  async function ending(ws: WebSocketTestClient, what: string): Promise<Ending> {
    await ws.waitForDisconnect(8000)
      .catch(() => { throw new Error(`${what}: the server did not close the connection`); });
    const frames = ws.getFrames();
    const closeAt = frames.flatMap((f, i) => (f.opcode === WS_OPCODE.CLOSE ? [i] : []));
    const close = closeAt.length ? frames[closeAt[0]] : undefined;
    const errorAt = frames.findIndex(f => (f.opcode === WS_OPCODE.TEXT || f.opcode === WS_OPCODE.BINARY)
      && /(?:^|\n)ERROR :Closing Link: /.test(f.payload.toString('latin1')));
    return {
      what,
      frames,
      closeAt,
      code: close && close.payload.length >= 2 ? close.payload.readUInt16BE(0) : undefined,
      reason: close ? close.payload.subarray(2) : Buffer.alloc(0),
      error: errorAt >= 0 ? frames[errorAt].payload.toString('utf8') : undefined,
      errorAt,
    };
  }

  /** Exactly one Close, and it is the last frame (§5.5.1: nothing after
   *  it, the ERROR line included). */
  function expectOneCloseLast(e: Ending): void {
    expect(e.closeAt.length, `${e.what}: exactly one Close`).toBe(1);
    expect(e.closeAt[0], `${e.what}: nothing after the Close (RFC 6455 §5.5.1); opcodes `
      + e.frames.map(f => f.opcode.toString(16)).join(',')).toBe(e.frames.length - 1);
  }

  /** The ERROR line, before the one Close. */
  function expectErrorThenClose(e: Ending): void {
    expect(e.errorAt, `${e.what}: an ERROR :Closing Link line`).toBeGreaterThanOrEqual(0);
    expectOneCloseLast(e);
    expect(e.errorAt, `${e.what}: the ERROR line before the Close`).toBeLessThan(e.closeAt[0]);
  }

  /** The reason an "ERROR :Closing Link: <nick> by <server> (<reason>)" line gives. */
  function errorReason(line: string | undefined): string | undefined {
    return line === undefined ? undefined : /ERROR :Closing Link: \S+ by \S+ \((.*)\)/.exec(line)?.[1];
  }

  describe('the ERROR line comes first, then one Close, then nothing', () => {
    it('a QUIT: the ERROR line, then Close 1000 carrying the quit reason', async () => {
      const { ws, nick } = await registered('wschq');
      ws.send('QUIT :bye now');
      const e = await ending(ws, nick);
      expectErrorThenClose(e);
      expect(errorReason(e.error)).toBe('Quit: bye now');
      expect(e.code).toBe(1000);
      expect(e.reason.toString('utf8')).toBe('Quit: bye now');
    }, 30_000);

    it.each([
      ['an unmasked frame (§5.1)', 1002, 'WebSocket frame error',
        (ws: WebSocketTestClient) => ws.sendRaw(buildUnmaskedFrame('PING :unmasked'))],
      ['a TEXT frame inside a fragmented message (§5.4)', 1002, 'WebSocket data frame inside a fragmented message',
        (ws: WebSocketTestClient) => { ws.sendFrame('PING :half', WS_OPCODE.TEXT, false); ws.sendFrame('PING :other', WS_OPCODE.TEXT, true); }],
      ['a reassembled TEXT message that is not UTF-8 (§8.1)', 1007, 'WebSocket text frame: invalid UTF-8',
        (ws: WebSocketTestClient) => { ws.sendFrame(Buffer.from('PING :bad \xff', 'latin1'), WS_OPCODE.TEXT, false); ws.sendFrame('', WS_OPCODE.CONTINUATION, true); }],
      ['a reassembly past the message limit', 1009, 'WebSocket fragment overflow',
        (ws: WebSocketTestClient) => { ws.sendFrame(Buffer.alloc(WS_MAX_PAYLOAD, 'a'), WS_OPCODE.TEXT, false); ws.sendFrame('a', WS_OPCODE.CONTINUATION, true); }],
    ])('%s: the ERROR line, then Close %i', async (_what, code, comment, send) => {
      const { ws, nick } = await registered('wschp');
      send(ws);
      const e = await ending(ws, nick);
      expectErrorThenClose(e);
      expect(errorReason(e.error)).toBe(comment);
      expect(e.code).toBe(code);
    }, 30_000);

    it('an unregistered client gets the ERROR line before its Close too', async () => {
      const ws = await connect();
      ws.sendRaw(buildUnmaskedFrame('PING :unmasked'));
      const e = await ending(ws, 'unregistered');
      expectErrorThenClose(e);
      expect(errorReason(e.error)).toBe('WebSocket frame error');
      expect(e.code).toBe(1002);
    }, 30_000);

    it('a Close from the client: its answer is the last frame, the ERROR line before it', async () => {
      const { ws, nick } = await registered('wschc');
      ws.close(1001, 'going away');
      const e = await ending(ws, nick);
      expectErrorThenClose(e);
      expect(e.code, 'the status echoed').toBe(1001);
      expect(errorReason(e.error)).toBe('WebSocket closed');
    }, 30_000);

    it('a reassembled TEXT message with a bad byte after a NUL is refused with 1007', async () => {
      // The UTF-8 check stopped at the NUL: the message was delivered (the
      // parser ends the line there, so the PING was answered).
      const { ws, nick } = await registered('wschn');
      ws.sendFrame(Buffer.from('PING :nul\x00', 'latin1'), WS_OPCODE.TEXT, false);
      ws.sendFrame(Buffer.from([0xff]), WS_OPCODE.CONTINUATION, true);
      const e = await ending(ws, nick);
      expect(e.code).toBe(1007);
      expect(errorReason(e.error)).toBe('WebSocket text frame: invalid UTF-8');
      expectErrorThenClose(e);
    }, 30_000);
  });

  describe('the answer to a client Close (§7.4)', () => {
    it.each([1005, 1006, 1015, 1004, 999, 0, 2999, 5000])(
      'a Close carrying %i, which no Close may carry, is answered with 1002', async (status) => {
        const ws = await connect();
        ws.close(status);
        const e = await ending(ws, `Close ${status}`);
        expect(e.code, 'answered with 1002, not echoed').toBe(1002);
        expectOneCloseLast(e);
      }, 30_000);

    it.each([1000, 1001, 3000, 4999])('a Close carrying %i is echoed', async (status) => {
      const ws = await connect();
      ws.close(status, 'fine');
      const e = await ending(ws, `Close ${status}`);
      expect(e.code).toBe(status);
      expectOneCloseLast(e);
    }, 30_000);

    it('a Close with a 1-byte body is answered with 1002 (§5.5.1)', async () => {
      const ws = await connect();
      ws.sendFrame(Buffer.from([0x03]), WS_OPCODE.CLOSE);
      const e = await ending(ws, '1-byte Close');
      expect(e.closeAt.length, 'a Close').toBeGreaterThan(0);
      expect(e.code, 'answered with 1002, not an empty Close').toBe(1002);
      expectOneCloseLast(e);
    }, 30_000);

    it('a Close with no body is answered with an empty Close', async () => {
      const ws = await connect();
      ws.close();
      const e = await ending(ws, 'empty Close');
      expectOneCloseLast(e);
      expect(e.code).toBeUndefined();
      expect(e.reason.length).toBe(0);
    }, 30_000);

    it('a Close whose reason is not UTF-8 is answered with 1007 (§8.1)', async () => {
      const ws = await connect();
      ws.sendFrame(Buffer.from([0x03, 0xe8, 0x62, 0x79, 0x65, 0x20, 0xff]), WS_OPCODE.CLOSE);
      const e = await ending(ws, 'non-UTF-8 Close reason');
      expect(e.code, 'answered with 1007, not echoed').toBe(1007);
      expectOneCloseLast(e);
    }, 30_000);
  });

  describe('a single TEXT frame with a NUL in it (§8.1)', () => {
    it('an invalid frame is delivered only up to its first NUL; a valid one keeps the lines after it', async () => {
      const { ws, nick } = await registered('wschz');
      const pong = (token: string) => new RegExp(`PONG \\S+ :?${token}(?:\\r|\\n|$)`);
      const sawPong = (token: string) => ws.getFrames().some(f =>
        (f.opcode === WS_OPCODE.TEXT || f.opcode === WS_OPCODE.BINARY) && pong(token).test(f.payload.toString('utf8')));
      const [a, b, c, d, e2, f] = [0, 1, 2, 3, 4, 5].map(() => `z${uniqueId()}`);

      // Not UTF-8 (0xFF after the NUL), two lines: only "PING :a" is
      // delivered.  The check of the C string stopped at the NUL, so the
      // whole frame went through and both PINGs were answered.
      ws.sendFrame(Buffer.concat([Buffer.from(`PING :${a}`), Buffer.from([0x00, 0xff]),
        Buffer.from(`\r\nPING :${b}\r\n`)]), WS_OPCODE.TEXT, true);
      ws.send(`PING :${c}`);  // replies come in order: once c is answered, b would have been
      await ws.waitForText(pong(a), 8000)
        .catch(() => { throw new Error(`${nick}: no PONG for the line before the NUL`); });
      await ws.waitForText(pong(c), 8000)
        .catch(() => { throw new Error(`${nick}: no PONG for the next frame`); });
      expect(sawPong(b), 'the line after the NUL in an invalid frame is not delivered').toBe(false);

      // Valid UTF-8 with a NUL, two lines: the frame is delivered whole.  The
      // parser ends the first line at the NUL, and the second is answered.
      ws.clearFrames();
      ws.sendFrame(Buffer.concat([Buffer.from(`PING :${d}`), Buffer.from([0x00]),
        Buffer.from(`x\r\nPING :${e2}\r\n`)]), WS_OPCODE.TEXT, true);
      ws.send(`PING :${f}`);
      await ws.waitForText(pong(d), 8000)
        .catch(() => { throw new Error(`${nick}: no PONG for the line before the NUL (valid frame)`); });
      await ws.waitForText(pong(e2), 8000)
        .catch(() => { throw new Error(`${nick}: no PONG for the line after the NUL (valid frame)`); });
      await ws.waitForText(pong(f), 8000);

      expect(ws.isConnected(), `${nick} still connected`).toBe(true);
      expect(ws.getFrames().some(fr => fr.opcode === WS_OPCODE.CLOSE), 'no Close').toBe(false);
    }, 45_000);
  });

  describe('the Close reason is UTF-8 (§5.5, §8.1)', () => {
    it('a long multibyte QUIT reason arrives as a valid Close, cut at a character boundary', async () => {
      const { ws, nick } = await registered('wschm');
      // "Quit: x" (7 bytes) + 38 x U+20AC (3 bytes) = 121; the 39th would end at 124.
      const text = `x${'€'.repeat(100)}`;
      ws.send(`QUIT :${text}`);
      const e = await ending(ws, nick);
      expect(e.code).toBe(1000);
      expect(isUtf8(e.reason), `Close reason is UTF-8: ${e.reason.toString('hex')}`).toBe(true);
      expect(e.reason.length).toBeLessThanOrEqual(WS_CLOSE_REASON_MAX);
      expect(e.reason.toString('utf8')).toBe(`Quit: x${'€'.repeat(38)}`);
      expectErrorThenClose(e);
      expect(errorReason(e.error), 'the ERROR line carries the whole reason').toBe(`Quit: ${text}`);
    }, 30_000);

    it('a QUIT reason that is not UTF-8 arrives as a valid Close, invalid bytes as U+FFFD', async () => {
      // A BINARY frame's bytes are not checked for UTF-8, so the QUIT text
      // reaches the exit comment as it was sent.
      const { ws, nick } = await registered('wschb', 'binary.ircv3.net');
      ws.sendFrame(Buffer.concat([Buffer.from('QUIT :caf'), Buffer.from([0xe9, 0x20, 0xff, 0x21]), Buffer.from('\r\n')]),
        WS_OPCODE.BINARY, true);
      const e = await ending(ws, nick);
      expect(e.code).toBe(1000);
      expect(isUtf8(e.reason), `Close reason is UTF-8: ${e.reason.toString('hex')}`).toBe(true);
      expect(e.reason.toString('utf8')).toBe('Quit: caf\uFFFD \uFFFD!');
      expectErrorThenClose(e);
    }, 30_000);
  });
});
