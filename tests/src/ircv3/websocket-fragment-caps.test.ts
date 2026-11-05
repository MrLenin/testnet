import { describe, it, expect, afterEach } from 'vitest';
import {
  uniqueNick,
  uniqueId,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerDisableHold,
} from '../helpers/index.js';
import {
  WebSocketTestClient,
  WebSocketFrame,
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
 *    region too large", with Close 1009 (a message too big; it was the
 *    farewell 1000).  A single WebSocket frame was classified; a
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
 *    did.
 *  - One Close per connection (§5.5.1).  exit_client() sends every
 *    WebSocket client a farewell Close 1000 on the way out, and a bouncer
 *    hold does too; after a refusal's coded Close, or the answer to the
 *    client's own Close, that made two.  The first Close is now the only
 *    one, and a WebSocket that revives a held session (whose old socket
 *    already sent its Close) still gets its own.  It is also the last
 *    frame: the "ERROR :Closing Link" line goes before it (it used to
 *    follow it; websocket-close-handshake.test.ts covers the order).
 */

describe('WebSocket fragmented messages: recv caps and framing refusals', () => {
  const clients: WebSocketTestClient[] = [];
  /** Pool accounts a test may have left with a held session. */
  const accounts: { account: string; password: string; nick: string }[] = [];

  afterEach(async () => {
    for (const c of clients) {
      try { c.disconnect(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of accounts) {
      // Revive whatever is held, turn hold off and quit, so the session ends.
      try {
        const r = await createSaslBouncerClient(a.account, a.password, { nick: a.nick });
        await bouncerDisableHold(r.client);
        r.client.send('QUIT');
        r.client.close();
      } catch { /* */ }
      releaseTestAccount(a.account);
    }
    accounts.length = 0;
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

  /** Wait for the server to drop `ws` and return the frames it sent since
   *  the last clearFrames(), checking that they end with exactly one Close
   *  and nothing after it (RFC 6455 §5.5.1), the ERROR line included. */
  async function framesToClose(ws: WebSocketTestClient, what: string): Promise<WebSocketFrame[]> {
    await ws.waitForDisconnect(8000)
      .catch(() => { throw new Error(`${what}: the server did not drop the connection`); });
    expect(ws.isConnected(), `${what} disconnected`).toBe(false);
    const frames = ws.getFrames();
    const closes = frames.flatMap((f, i) => (f.opcode === WS_OPCODE.CLOSE ? [i] : []));
    expect(closes.length, `${what}: exactly one Close`).toBe(1);
    expect(closes[0], `${what}: nothing after the Close (RFC 6455 §5.5.1)`).toBe(frames.length - 1);
    return frames;
  }

  /** Register a client, send it `line` in `pieces` frames, and return the
   *  reason it is dropped with.  The drop is the ERROR :Closing Link line,
   *  then one Close 1009 (a message too big) carrying the same reason. */
  async function dropReason(prefix: string, line: (nick: string) => string, pieces: number): Promise<string> {
    const { ws, nick } = await registered(prefix);
    sendMessage(ws, line(nick), pieces);
    const frames = await framesToClose(ws, `${nick} after a ${pieces}-frame message`);
    const err = frames.find(f => f.opcode === WS_OPCODE.TEXT
      && /(?:^|\n)ERROR :Closing Link: /.test(f.payload.toString()))?.payload.toString();
    expect(err, `${nick}: the ERROR :Closing Link before the Close`).toBeDefined();
    const m = /ERROR :Closing Link: \S+ by \S+ \((.*)\)/.exec(err!);
    expect(m, `ERROR line: ${err}`).not.toBeNull();
    const close = frames[frames.length - 1].payload;
    expect(close.length >= 2 ? close.readUInt16BE(0) : undefined, `${nick}: Close 1009`).toBe(1009);
    expect(close.subarray(2).toString('utf8'), `${nick}: the Close carries the reason`).toBe(m![1]);
    return m![1];
  }

  /** The status of the one Close frame the server sends before it drops
   *  `ws`.  A second Close, or any frame after it (RFC 6455 §5.5.1), fails. */
  async function closeStatus(ws: WebSocketTestClient): Promise<number | undefined> {
    const frames = await framesToClose(ws, 'the client');
    const close = frames[frames.length - 1].payload;
    return close.length >= 2 ? close.readUInt16BE(0) : undefined;
  }

  /** A WebSocket client logged in to `account` by SASL PLAIN, asking for
   *  `nick`.  Returns it with the nick its 001 names: a held session of the
   *  account revives into it, and then that is the ghost's nick, not the
   *  one asked for. */
  async function saslWs(account: string, password: string, nick: string):
      Promise<{ ws: WebSocketTestClient; welcomeNick: string }> {
    const ws = await connect();
    ws.send('CAP REQ :sasl');
    ws.send(`NICK ${nick}`);
    ws.send(`USER ${nick} 0 * :fragment-caps`);
    await ws.waitForText(/ CAP \S+ ACK /, 8000);
    ws.send('AUTHENTICATE PLAIN');
    await ws.waitForText(/AUTHENTICATE \+/, 8000);
    ws.send(`AUTHENTICATE ${Buffer.from(`${account}\0${account}\0${password}`).toString('base64')}`);
    await ws.waitForText(/ 903 /, 10_000);
    ws.send('CAP END');
    const welcome = await ws.waitForText(/(?:^|\n):\S+ 001 \S+ /, 10_000);
    const welcomeNick = /:\S+ 001 (\S+) /.exec(welcome)![1];
    await new Promise(r => setTimeout(r, 500));
    ws.clearFrames();
    return { ws, welcomeNick };
  }

  /** The session id BOUNCER INFO reports for `ws`'s session. */
  async function sessionId(ws: WebSocketTestClient): Promise<string> {
    ws.send('BOUNCER INFO');
    const info = await ws.waitForText(/state=\S+.*session=[A-Za-z0-9+/=]+/, 8000);
    return /session=([A-Za-z0-9+/=]+)/.exec(info)![1];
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

  describe('one Close per connection (RFC 6455 §5.5.1)', () => {
    it('a Close from the client is answered with exactly one Close, echoing its status', async () => {
      const ws = await connect();
      ws.close(1001, 'going away');
      expect(await closeStatus(ws)).toBe(1001);
    }, 30_000);

    it('a QUIT gets exactly one Close (1000)', async () => {
      const { ws } = await registered('wsfq');
      ws.send('QUIT :bye');
      expect(await closeStatus(ws)).toBe(1000);
    }, 30_000);

    it('a held session: the fault gets one Close, and the WebSocket that revives it gets its own on QUIT', async () => {
      const acc = await getTestAccount();
      const nick = uniqueNick('wsfh');
      accounts.push({ account: acc.account, password: acc.password, nick });
      const { ws: a, welcomeNick: aNick } = await saslWs(acc.account, acc.password, nick);
      expect(aNick, 'the first login registers as the nick it asked for').toBe(nick);
      a.send('BOUNCER SET HOLD on');
      await a.waitForText(/SESSION_CREATED|SETTINGS_UPDATED/, 8000);
      const sess = await sessionId(a);

      // A protocol error on the primary holds the session: its 1002 is the
      // one Close (the hold's farewell 1000 used to follow it).
      a.sendRaw(buildUnmaskedFrame('PING :held'));
      expect(await closeStatus(a)).toBe(1002);

      // A new WebSocket logs in asking for ANOTHER nick.  Only a revive of
      // the held ghost makes its 001 name the ghost's nick and keeps the
      // session id; a fresh registration would be welcomed as `other`, and
      // a new session would have a new id.  The ghost's Connection marked
      // its Close at the hold; the new socket must still send one.
      const other = uniqueNick('wsfr');
      const { ws: b, welcomeNick: bNick } = await saslWs(acc.account, acc.password, other);
      expect(bNick, 'the login revived the held session (welcomed as the ghost)').toBe(nick);
      expect(await sessionId(b), 'the same session').toBe(sess);
      b.send('BOUNCER SET HOLD off');
      const set = await b.waitForText(/SETTINGS_UPDATED|FAIL/, 8000);
      expect(set, 'hold off').not.toMatch(/FAIL/);
      b.clearFrames();
      b.send('QUIT :done');
      expect(await closeStatus(b)).toBe(1000);
    }, 90_000);
  });
});
