import { describe, it, expect } from 'vitest';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { Duplex } from 'node:stream';
import { IRC_OPER, getTestAccount, releaseTestAccount } from './helpers/index.js';

/*
 * A TLS connection's teardown sends its close_notify BEFORE the socket is
 * closed, so the peer gets it.
 *
 * The bug: close_connection() closed the fd, and the SSL object lived on
 * until the socket's ET_DESTROY, whose SSL_shutdown wrote the close_notify
 * (24 bytes with TLS 1.3) to the fd NUMBER through the SSL BIO -- after the
 * close.  The peer never got it (it saw the last application record, then
 * a bare FIN), and anything that had opened a file in between got the 24
 * bytes at offset 0 (the bed's 11-04 RocksDB SST with a zero footer magic
 * fits that).  On the link's own SQ the ET_DESTROY waits for the rest of
 * the netsplit, so the window was milliseconds wide.
 *
 * What a client can see: the last TLS record before the FIN.  Fixed, it
 * is the close_notify; broken, it is whatever application data came last
 * (the ERROR line).  The cases observe the raw records under the TLS
 * socket:
 *  - TLS 1.2 sends an alert as its own record type (21).
 *  - TLS 1.3 hides the type inside an application-data record (23); an
 *    encrypted two-byte alert is 19 bytes long (alert 2 + inner type 1 +
 *    AEAD tag 16, no padding), a length no IRC line ever has.
 *
 * Paths: the client's own QUIT and a server link's own SQ (the ET_DESTROY
 * deferred to the end of the read callback), an oper's KILL from another
 * connection (the ET_DESTROY synchronous inside close_connection, which
 * also closed the fd twice), and a bouncer hold (close_connection on the
 * held primary; its revive moves a new socket and SSL onto the ghost).
 * A failed TLS accept (plaintext on the TLS port) is only provable by
 * strace: what the client sees depends on whether the bytes were there at
 * accept.
 *
 * A QUIT with more records behind it pins the drain and the one-way
 * close_notify (nefarious "ssl: a teardown's close_notify is one-way"): the
 * unread records are drained so the close sends a FIN, and the teardown
 * never reads after its close_notify.  The read it used to do is visible
 * only to strace (OpenSSL 3 sends no alert after its own close_notify), so
 * this case passed before that change too.
 */

const HOST = process.env.IRC_HOST ?? 'localhost';
const TLS_PORT = parseInt(process.env.IRC_TLS_PORT ?? '6697');
const PLAIN_PORT = parseInt(process.env.IRC_PORT ?? '6667');
const LINK_PORT = 4497; // the hub's TLS server port (fake-server.ts)
const TLS_ALERT = 21;
const TLS_APPDATA = 23;
const TLS13_ALERT_LEN = 19;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

interface Record { type: number; len: number }

interface Observed {
  s: tls.TLSSocket;
  raw: net.Socket;
  /** Every complete TLS record the server sent, in order. */
  records: Record[];
  /** Lines of plaintext the TLS socket delivered. */
  lines: string[];
  fin: () => boolean;
}

/** A TLS connection over an observed TCP socket. */
function observedTls(port: number, maxVersion?: tls.SecureVersion): Promise<Observed> {
  const raw = net.connect(port, HOST);
  const records: Record[] = [];
  const lines: string[] = [];
  let rbuf = Buffer.alloc(0);
  let fin = false;
  const duplex = new Duplex({
    read() { /* pushed from raw */ },
    write(chunk, _enc, cb) {
      if (raw.destroyed) cb(); else raw.write(chunk, () => cb());
    },
    final(cb) { raw.end(); cb(); },
    destroy(err, cb) { raw.destroy(); cb(err); },
  });
  raw.on('data', (d: Buffer) => {
    rbuf = Buffer.concat([rbuf, d]);
    while (rbuf.length >= 5) {
      const len = rbuf.readUInt16BE(3);
      if (rbuf.length < 5 + len) break;
      records.push({ type: rbuf[0], len });
      rbuf = rbuf.subarray(5 + len);
    }
    duplex.push(d);
  });
  raw.on('end', () => { fin = true; duplex.push(null); });
  // The peer's reply close_notify can meet our closed socket (RST): not
  // what is under test.
  raw.on('error', () => { /* */ });
  const s = tls.connect({ socket: duplex, rejectUnauthorized: false, ...(maxVersion ? { maxVersion } : {}) });
  s.on('error', () => { /* see raw */ });
  s.setEncoding('utf8');
  let buf = '';
  s.on('data', (c: string) => {
    buf += c;
    const parts = buf.split(/\r?\n/);
    buf = parts.pop() ?? '';
    for (const l of parts) {
      if (!l) continue;
      lines.push(l);
      if (l.startsWith('PING ')) s.write(`PONG ${l.slice(5)}\r\n`);
    }
  });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('TLS handshake timeout')), 15000);
    s.once('secureConnect', () => {
      clearTimeout(t);
      resolve({ s, raw, records, lines, fin: () => fin });
    });
  });
}

async function waitFor(pred: () => boolean, what: string, ms = 20000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function waitClosed(raw: net.Socket, ms = 20000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (raw.destroyed) return resolve();
    const t = setTimeout(() => reject(new Error('the server did not close the connection')), ms);
    raw.once('close', () => { clearTimeout(t); resolve(); });
  });
}

const uid = () => Math.random().toString(36).slice(2, 8);

/** Register a TLS client; returns it registered. */
async function tlsClient(maxVersion?: tls.SecureVersion): Promise<Observed & { nick: string }> {
  const c = await observedTls(TLS_PORT, maxVersion);
  const nick = `tcn${uid()}`;
  c.s.write(`NICK ${nick}\r\nUSER u 0 * :tls close_notify\r\n`);
  await waitFor(() => c.lines.some(l => / 001 /.test(l)), '001');
  return { ...c, nick };
}

/** A TLS client that logs in with SASL PLAIN; returns it registered and
 * the nick it ended up with (a revive gives it the held session's). */
async function tlsSaslClient(account: string, password: string): Promise<Observed & { nick: string }> {
  const c = await observedTls(TLS_PORT);
  const want = `tcb${uid()}`;
  c.s.write(`CAP REQ :sasl\r\nNICK ${want}\r\nUSER ${want} 0 * :tls close_notify\r\n`);
  await waitFor(() => c.lines.some(l => / CAP .* ACK /.test(l)), 'CAP ACK');
  c.s.write('AUTHENTICATE PLAIN\r\n');
  await waitFor(() => c.lines.some(l => l.startsWith('AUTHENTICATE')), 'AUTHENTICATE +');
  c.s.write(`AUTHENTICATE ${Buffer.from(`${account}\0${account}\0${password}`).toString('base64')}\r\n`);
  await waitFor(() => c.lines.some(l => / 903 /.test(l)), 'SASL 903');
  c.s.write('CAP END\r\n');
  await waitFor(() => c.lines.some(l => / 001 /.test(l)), '001', 30000);
  const welcome = c.lines.find(l => / 001 /.test(l))!;
  return { ...c, nick: welcome.split(' ')[2] };
}

/** Send a BOUNCER command and wait for its NOTE / FAIL reply. */
async function bouncerSet(c: Observed, value: 'on' | 'off'): Promise<string> {
  const from = c.lines.length;
  c.s.write(`BOUNCER SET HOLD ${value}\r\n`);
  await waitFor(() => c.lines.slice(from).some(l => /^(:\S+ )?(NOTE|FAIL) BOUNCER/.test(l)), 'BOUNCER reply');
  return c.lines.slice(from).find(l => /^(:\S+ )?(NOTE|FAIL) BOUNCER/.test(l))!;
}

/** The last record before the FIN is a close_notify. */
function expectCloseNotifyLast(c: Observed, protocol: string | null): void {
  expect(c.fin(), 'the server sent its FIN').toBe(true);
  const last = c.records[c.records.length - 1];
  const tail = JSON.stringify(c.records.slice(-3));
  if (protocol === 'TLSv1.3')
    expect(last, `last records ${tail}`).toEqual({ type: TLS_APPDATA, len: TLS13_ALERT_LEN });
  else
    expect(last?.type, `last records ${tail}`).toBe(TLS_ALERT);
}

describe('TLS teardown sends close_notify before the socket closes', () => {
  it('QUIT (TLS 1.3): the ERROR line, then close_notify, then FIN', async () => {
    const c = await tlsClient();
    expect(c.s.getProtocol()).toBe('TLSv1.3');
    c.s.write('QUIT :bye\r\n');
    await waitClosed(c.raw);
    expect(c.lines.some(l => l.startsWith('ERROR :Closing Link')), 'the ERROR line arrived first').toBe(true);
    expectCloseNotifyLast(c, 'TLSv1.3');
  });

  it('QUIT (TLS 1.2): the last record is an alert', async () => {
    const c = await tlsClient('TLSv1.2');
    expect(c.s.getProtocol()).toBe('TLSv1.2');
    c.s.write('QUIT :bye\r\n');
    await waitClosed(c.raw);
    expect(c.lines.some(l => l.startsWith('ERROR :Closing Link'))).toBe(true);
    expectCloseNotifyLast(c, 'TLSv1.2');
  });

  it('QUIT with more records behind it: the ERROR line, one close_notify and nothing after it, then FIN', async () => {
    // The records after the QUIT are still unread when close_connection()
    // runs: its raw drain takes them, so the close() sends a FIN, not an
    // RST that would discard the ERROR line and close_notify still in
    // flight; and the close_notify is one-way -- the teardown never reads
    // the peer's stream (a read after a drain that stopped inside a record
    // parses the record's middle as a header; OpenSSL 3 sends no alert
    // after its own close_notify, so the wire is the same either way).
    const c = await tlsClient();
    const junk = `PRIVMSG ${c.nick} :${'x'.repeat(400)}\r\n`;
    // One record each, written together: the server reads the QUIT's and
    // tears down with the rest in its socket.
    c.s.write('QUIT :bye\r\n');
    for (let i = 0; i < 40; i++)
      c.s.write(junk);
    await waitClosed(c.raw);
    expect(c.lines.some(l => l.startsWith('ERROR :Closing Link')), 'the ERROR line arrived first').toBe(true);
    expectCloseNotifyLast(c, 'TLSv1.3');
    const alerts = c.records.filter(r => r.type === TLS_APPDATA && r.len === TLS13_ALERT_LEN);
    expect(alerts.length, `one alert-sized record: ${JSON.stringify(c.records.slice(-4))}`).toBe(1);
  });

  it('KILL from another connection: close_notify, then FIN', async () => {
    const victim = await tlsClient();
    const op = net.connect(PLAIN_PORT, HOST);
    op.setEncoding('utf8');
    op.on('error', () => { /* */ });
    const opLines: string[] = [];
    let obuf = '';
    op.on('data', (d: string) => {
      obuf += d;
      const parts = obuf.split(/\r?\n/);
      obuf = parts.pop() ?? '';
      for (const l of parts) {
        opLines.push(l);
        if (l.startsWith('PING ')) op.write(`PONG ${l.slice(5)}\r\n`);
        if (/ 001 /.test(l)) op.write(`OPER ${IRC_OPER.name} ${IRC_OPER.password}\r\n`);
      }
    });
    try {
      op.write(`NICK tco${uid()}\r\nUSER o 0 * :oper\r\n`);
      await waitFor(() => opLines.some(l => / 381 /.test(l)), 'RPL_YOUREOPER');
      op.write(`KILL ${victim.nick} :tls close_notify test\r\n`);
      await waitClosed(victim.raw);
      expect(victim.lines.some(l => l.startsWith('ERROR :Closing Link'))).toBe(true);
      expectCloseNotifyLast(victim, 'TLSv1.3');
    } finally {
      op.end('QUIT\r\n');
    }
  });

  it("a TLS server link's own SQ: close_notify, then FIN", async () => {
    const c = await observedTls(LINK_PORT);
    const protocol = c.s.getProtocol();
    const name = 'fuzz.fractalrealities.net';
    const num = 'Fz';
    let hub = '';
    let hubEB = false;
    let hubEA = false;
    c.s.on('data', () => {
      for (const l of c.lines.splice(0)) {
        const body = l.startsWith('@') ? l.slice(l.indexOf(' ') + 1) : l;
        const w = body.split(' ');
        if (w[0] === 'SERVER' && !hub) {
          hub = w[6].slice(0, 2);
          c.s.write(`${num} EB\r\n`);
        } else if (w[0] === hub && w[1] === 'EB') {
          hubEB = true;
          c.s.write(`${num} EA\r\n`);
        } else if (w[0] === hub && w[1] === 'EA') {
          hubEA = true;
        } else if (w[1] === 'G') {
          c.s.write(`${num} Z ${num} ${(w[2] ?? '').replace(/^:/, '')}\r\n`);
        }
      }
    });
    const now = Math.floor(Date.now() / 1000);
    c.s.write(`PASS :fuzzlink-test-only\r\nSERVER ${name} 1 ${now} ${now} J10 ${num}]]] + :close_notify test\r\n`);
    await waitFor(() => hubEB && hubEA, 'the burst exchange', 30000);
    c.s.write(`${num} SQ ${name} 0 :close_notify test\r\n`);
    await waitClosed(c.raw);
    expectCloseNotifyLast(c, protocol);
  });

  it('a bouncer hold of a TLS primary: close_notify, then FIN; the revive on a new TLS connection works', async () => {
    const { account, password, fromPool } = await getTestAccount();
    let back: (Observed & { nick: string }) | undefined;
    try {
      const first = await tlsSaslClient(account, password);
      expect(await bouncerSet(first, 'on'), 'hold on').not.toMatch(/FAIL/);
      // A held QUIT: the session holds, the socket closes -- the hold
      // runs close_connection() inside the client's own read callback.
      first.s.write('QUIT :held\r\n');
      await waitClosed(first.raw);
      expectCloseNotifyLast(first, 'TLSv1.3');

      // The revive moves the new connection's socket and SSL onto the
      // held ghost (socket_del_keepfd with the SSL detached).
      back = await tlsSaslClient(account, password);
      expect(back.nick, 'the reconnect revived the held session').toBe(first.nick);
      const from = back.lines.length;
      back.s.write('PING :revived-tls\r\n');
      await waitFor(() => back!.lines.slice(from).some(l => / PONG .*revived-tls/.test(l)), 'PONG on the revived socket');
    } finally {
      // Never leave the pool account held with hold on: revive it (if a
      // failure came before the revive) and turn hold off.
      try {
        if (!back || back.raw.destroyed)
          back = await tlsSaslClient(account, password);
        await bouncerSet(back, 'off');
        back.s.write('QUIT\r\n');
        await waitClosed(back.raw);
      } catch { /* best effort */ }
      if (fromPool) releaseTestAccount(account);
    }
  }, 90_000);
});
