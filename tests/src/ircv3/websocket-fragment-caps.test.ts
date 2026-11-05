import { describe, it, expect, afterEach } from 'vitest';
import { uniqueNick, uniqueId } from '../helpers/index.js';
import {
  WebSocketTestClient,
  WS_OPCODE,
  buildFrame,
  buildUnmaskedFrame,
} from '../helpers/websocket-client.js';

/* The WSS port: 8443 inside the compose network, 9998 as mapped on the host
 * (Chromium refuses 6697, so the bed maps 9998; 8443 is not mapped). */
const WS_PORT = parseInt(process.env.WS_PORT ?? (process.env.IRC_HOST === 'localhost' ? '9998' : '8443'));

/** The largest WebSocket message the server accepts (WS_MAX_PAYLOAD). */
const WS_MAX_PAYLOAD = 16384;

/**
 * A WebSocket message split across continuation frames meets the same
 * per-class recv caps as one sent in a single frame (evilnet/nefarious2
 * #141), and every WebSocket protocol error the server drops a client for
 * is answered first with the Close status RFC 6455 gives it.
 *
 *  - Every client line meets two caps in read_packet (recv_classify): a
 *    tag region of at most 4095 bytes (with the `@`) and a body of at
 *    most 512.  A line over either is dropped as "Excess Flood: ...
 *    region too large".  A single WebSocket frame was classified; a
 *    message reassembled from fragments went straight to the recvQ, so
 *    splitting the same line across frames got it past both caps (bodies
 *    of several KB reached the command handlers).
 *  - RFC 6455 §5.4: only control frames may come between a fragmented
 *    message's frames.  A TEXT/BINARY frame there silently restarted the
 *    reassembly (or was delivered past the half-built message); it is now
 *    answered with Close 1002.  A CONTINUATION with no message started
 *    gets 1002 too.
 *  - RFC 6455 §5.5: control frames are never fragmented.  A PING without
 *    FIN was answered like any PING; it is now Close 1002.
 *  - The frame errors the server already dropped a client for (RSV bits,
 *    a reserved opcode, an unmasked frame, a control frame over 125
 *    bytes), a reassembled TEXT message that is not UTF-8, and a
 *    reassembly past WS_MAX_PAYLOAD closed only with the farewell Close
 *    1000 every WebSocket exit sends.  They now get 1002, 1007 (§8.1)
 *    and 1009 first, the last as a single frame over the limit already
 *    did.  The farewell still follows; RFC 6455 §7.1.5 takes the close
 *    code from the first Close frame, which is what waitForClose reads.
 */

describe('WebSocket fragmented messages: recv caps and framing refusals', () => {
  const clients: WebSocketTestClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      try { c.disconnect(); } catch { /* */ }
    }
    clients.length = 0;
  });

  async function connect(): Promise<WebSocketTestClient> {
    const ws = new WebSocketTestClient(undefined, WS_PORT);
    clients.push(ws);
    await ws.connect('text.ircv3.net');
    return ws;
  }

  /** A registered WebSocket client, its welcome burst settled and cleared. */
  async function registered(prefix: string): Promise<{ ws: WebSocketTestClient; nick: string }> {
    const ws = await connect();
    const nick = uniqueNick(prefix);
    expect(await ws.register(nick), `${nick} registered over WebSocket`).toBe(true);
    await new Promise(r => setTimeout(r, 300));
    ws.clearFrames();
    return { ws, nick };
  }

  /** Send `line` as one TEXT message: a single frame (pieces = 1), or a
   *  TEXT frame without FIN, CONTINUATION frames, and a final CONTINUATION
   *  with FIN (pieces > 1), each carrying a roughly equal share. */
  function sendMessage(ws: WebSocketTestClient, line: string, pieces: number): void {
    const bytes = Buffer.from(line, 'utf8');
    if (pieces <= 1) {
      ws.sendFrame(bytes, WS_OPCODE.TEXT, true);
      return;
    }
    const size = Math.ceil(bytes.length / pieces);
    for (let i = 0; i < pieces; i++) {
      const chunk = bytes.subarray(i * size, Math.min((i + 1) * size, bytes.length));
      ws.sendFrame(chunk, i === 0 ? WS_OPCODE.TEXT : WS_OPCODE.CONTINUATION, i === pieces - 1);
    }
  }

  /** Register a client, send it `line` in `pieces` frames, and return the
   *  reason of the ERROR :Closing Link it is dropped with (the connection
   *  must then close). */
  async function dropReason(prefix: string, line: (nick: string) => string, pieces: number): Promise<string> {
    const { ws, nick } = await registered(prefix);
    sendMessage(ws, line(nick), pieces);
    const err = await ws.waitForText(/(?:^|\n)ERROR :Closing Link: /, 8000)
      .catch(() => { throw new Error(`${nick}: no ERROR :Closing Link after a ${pieces}-frame message`); });
    const m = /ERROR :Closing Link: \S+ by \S+ \((.*)\)/.exec(err);
    expect(m, `ERROR line: ${err}`).not.toBeNull();
    await ws.waitForDisconnect(8000);
    expect(ws.isConnected(), `${nick} disconnected`).toBe(false);
    return m![1];
  }

  /** The Close status the server sends before it drops `ws`. */
  async function closeStatus(ws: WebSocketTestClient): Promise<number | undefined> {
    const close = await ws.waitForClose(8000)
      .catch(() => { throw new Error('no Close frame from the server'); });
    await ws.waitForDisconnect(8000);
    expect(ws.isConnected(), 'disconnected after the Close').toBe(false);
    return close.code;
  }

  describe('a reassembled message meets the recv caps', () => {
    it('a body over 512 bytes split across continuation frames is dropped as it is sent whole', async () => {
      const line = (nick: string) => `PRIVMSG ${nick} :${'x'.repeat(600)}`;
      const whole = await dropReason('wsfcw', line, 1);
      expect(whole).toBe('Excess Flood: message region too large');
      // Three frames of ~210 bytes: no frame is over the cap, the message is.
      expect(await dropReason('wsfcs', line, 3)).toBe(whole);
    }, 45_000);

    it('a tag region over 4095 bytes split across continuation frames is dropped as it is sent whole', async () => {
      const line = (nick: string) => `@+example.com/pad=${'t'.repeat(4200)} PRIVMSG ${nick} :hi`;
      const whole = await dropReason('wsftw', line, 1);
      expect(whole).toBe('Excess Flood: tag region too large');
      expect(await dropReason('wsfts', line, 3)).toBe(whole);
    }, 45_000);

    it('a fragmented line within the caps is still delivered whole', async () => {
      const { ws, nick } = await registered('wsfok');
      const token = `${uniqueId()}${'k'.repeat(380)}`;
      sendMessage(ws, `PING :${token}`, 3);
      const pong = await ws.waitForText(new RegExp(`PONG \\S+ :?${token}`), 8000)
        .catch(() => { throw new Error(`${nick}: no PONG with the whole token`); });
      expect(pong).toContain(token);
      expect(ws.isConnected(), `${nick} still connected`).toBe(true);
    }, 30_000);
  });

  describe('framing refusals answer with a Close status', () => {
    it('a TEXT frame inside a fragmented message is refused with Close 1002 (RFC 6455 §5.4)', async () => {
      const ws = await connect();
      ws.sendFrame('PING :half', WS_OPCODE.TEXT, false);
      ws.sendFrame('PING :other', WS_OPCODE.TEXT, false);
      expect(await closeStatus(ws)).toBe(1002);
    }, 30_000);

    it('a complete BINARY frame inside a fragmented message is refused with Close 1002 (RFC 6455 §5.4)', async () => {
      const ws = await connect();
      ws.sendFrame('PING :half', WS_OPCODE.TEXT, false);
      ws.sendFrame('PING :other', WS_OPCODE.BINARY, true);
      expect(await closeStatus(ws)).toBe(1002);
    }, 30_000);

    it('a CONTINUATION with no message started is refused with Close 1002 (RFC 6455 §5.4)', async () => {
      const ws = await connect();
      ws.sendFrame('PING :orphan', WS_OPCODE.CONTINUATION, true);
      expect(await closeStatus(ws)).toBe(1002);
    }, 30_000);

    it('a reassembled TEXT message that is not UTF-8 is refused with Close 1007 (RFC 6455 §8.1)', async () => {
      const ws = await connect();
      ws.sendFrame(Buffer.from('PING :bad \xff', 'latin1'), WS_OPCODE.TEXT, false);
      ws.sendFrame('', WS_OPCODE.CONTINUATION, true);
      expect(await closeStatus(ws)).toBe(1007);
    }, 30_000);

    it('a PING without FIN is refused with Close 1002 (RFC 6455 §5.5)', async () => {
      const ws = await connect();
      ws.sendFrame('frag', WS_OPCODE.PING, false);
      expect(await closeStatus(ws)).toBe(1002);
      expect(ws.getFrames().some(f => f.opcode === WS_OPCODE.PONG), 'no PONG for it').toBe(false);
    }, 30_000);

    it('a reassembly past the message limit is refused with Close 1009, as one frame over it is', async () => {
      const ws = await connect();
      ws.sendFrame(Buffer.alloc(WS_MAX_PAYLOAD, 'a'), WS_OPCODE.TEXT, false);
      ws.sendFrame('a', WS_OPCODE.CONTINUATION, true);
      expect(await closeStatus(ws)).toBe(1009);

      const single = await connect();
      single.sendFrame(Buffer.alloc(WS_MAX_PAYLOAD + 1, 'a'), WS_OPCODE.TEXT, true);
      expect(await closeStatus(single)).toBe(1009);
    }, 30_000);

    /* The decoder's protocol errors: each was already a drop. */
    const rsv1 = (): Buffer => {
      const f = buildFrame('PING :rsv');
      f[0] |= 0x40;
      return f;
    };
    it.each([
      ['an unmasked frame (§5.1)', () => buildUnmaskedFrame('PING :unmasked')],
      ['a frame with RSV1 set and no extension (§5.2)', rsv1],
      ['a reserved opcode (§5.2)', () => buildFrame('x', 0x03)],
      ['a control frame over 125 bytes (§5.5)', () => buildFrame(Buffer.alloc(126, 'p'), WS_OPCODE.PING)],
    ])('%s is refused with Close 1002', async (_what, frame) => {
      const ws = await connect();
      ws.sendRaw(frame());
      expect(await closeStatus(ws)).toBe(1002);
    }, 30_000);
  });
});
