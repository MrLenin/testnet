/**
 * A fake P10 leaf server for S2S handler tests.
 *
 * The test runner links into the hub as `fuzz.fractalrealities.net` (the
 * Connect block in data/ircd.conf: host "*", class LeafServer, no hub flag,
 * not U-lined) on the hub's TLS server port 4497, completes the handshake
 * and the end-of-burst exchange, and can then send any P10 line it likes --
 * including malformed ones a real server never sends.
 *
 * Handshake (what mr_server / server_estab expect):
 *   -> PASS :<password>
 *   -> SERVER <name> 1 <start_ts> <link_ts> J10 <YY><CCC> +<flags> :<info>
 *   <- PASS, SERVER, the hub's burst, <hub> EB
 *   -> <YY> EB          (our burst is empty)
 *   -> <YY> EA          (when the hub's EB arrives)
 *   <- <hub> EA         (the hub's ack of our EB)
 * With `holdBurst`, our EB and EA wait for finish() (a burst held open).
 * The hub's PING (`<hub> G ...`) is answered with a PONG (`<YY> Z ...`).
 *
 * Server flags: none by default.  No `h` (we are a leaf), no `s` (services),
 * no `v` (not IRCv3-aware: the hub then sends us no IRCv3 S2S traffic we
 * would have to answer).  The hub still parses @A tags on what we send.
 */
import * as tls from 'node:tls';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** P10 base64 alphabet (numnicks.c). */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789[]';

/** inttobase64_64: `count` P10 base64 chars, most significant first. */
export function p10b64(value: bigint | number, count: number): string {
  let v = BigInt(value);
  let out = '';
  for (let i = 0; i < count; i++) {
    out = B64[Number(v & 63n)] + out;
    v >>= 6n;
  }
  return out;
}

export interface FakeServerOptions {
  host?: string;
  port?: number;
  name?: string;
  /** Two-character P10 server numeric. */
  numeric?: string;
  password?: string;
  /** Server flags after the '+' (default none). */
  flags?: string;
  info?: string;
  /**
   * Hold our (empty) burst open: connect() returns once the hub's EB has
   * arrived, and our EB (then the EA for the hub's EB) goes only at
   * finish().  Until then the hub has a direct link IsBurst, which gates
   * the burst of any link it makes meanwhile while it has a bouncer session
   * (bounce_convergence_pending(); see burst-gate-passes.test.ts).
   */
  holdBurst?: boolean;
}

export class FakeServer {
  readonly name: string;
  readonly numeric: string;
  hubNumeric = '';
  hubName = '';
  /** Every line received from the hub, oldest first. */
  readonly lines: string[] = [];
  private socket: tls.TLSSocket | null = null;
  private buf = '';
  private closed = false;
  private gotHubEB = false;
  private gotHubEA = false;
  private finished = false;
  private listeners: Array<() => void> = [];
  private nextUser = 0;

  constructor(private readonly opts: FakeServerOptions = {}) {
    this.name = opts.name ?? 'fuzz.fractalrealities.net';
    this.numeric = opts.numeric ?? 'Fz';
  }

  /** Whether the TCP/TLS connection is still open. */
  get alive(): boolean {
    return !this.closed;
  }

  /** Link in and finish the burst exchange. */
  async connect(timeout = 20000): Promise<void> {
    const host = this.opts.host ?? (process.env.IRC_HOST ?? 'localhost');
    const port = this.opts.port ?? 4497;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('fake server: TLS connect timeout')), 10000);
      const s = tls.connect({ host, port, rejectUnauthorized: false }, () => {
        clearTimeout(t);
        resolve();
      });
      s.setEncoding('utf8');
      s.on('error', err => { clearTimeout(t); this.closed = true; reject(err); this.notify(); });
      s.on('close', () => { this.closed = true; this.notify(); });
      s.on('data', (chunk: string) => this.onData(chunk));
      this.socket = s;
    });

    const now = Math.floor(Date.now() / 1000);
    this.send(`PASS :${this.opts.password ?? 'fuzzlink-test-only'}`);
    this.send(`SERVER ${this.name} 1 ${now} ${now} J10 ${this.numeric}]]] +${this.opts.flags ?? ''} :${this.opts.info ?? 'fake leaf for S2S handler tests'}`);

    const deadline = Date.now() + timeout;
    while (!(this.gotHubEB && (this.gotHubEA || this.opts.holdBurst))) {
      if (this.closed)
        throw new Error(`fake server: link closed during handshake; last lines: ${this.lines.slice(-5).join(' | ')}`);
      if (Date.now() > deadline)
        throw new Error(`fake server: no EB/EA from the hub; last lines: ${this.lines.slice(-5).join(' | ')}`);
      await this.waitAny(deadline - Date.now());
    }
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    const parts = this.buf.split(/\r?\n/);
    this.buf = parts.pop() ?? '';
    for (const line of parts) {
      if (!line) continue;
      this.lines.push(line);
      this.handle(line);
    }
    this.notify();
  }

  private handle(line: string): void {
    // Strip @tags
    const body = line.startsWith('@') ? line.slice(line.indexOf(' ') + 1) : line;
    const w = body.split(' ');
    if (w[0] === 'SERVER' && !this.hubNumeric) {
      // SERVER <name> <hop> <start> <link> J10 <YY><CCC> +<flags> :<info>
      this.hubName = w[1];
      this.hubNumeric = w[6].slice(0, 2);
      // Our burst is empty: end it right away (held: at finish()).
      if (!this.opts.holdBurst) {
        this.finished = true;
        this.send(`${this.numeric} EB`);
      }
      return;
    }
    if (w[0] === 'ERROR' || w[0] === 'PASS') return;
    if (w[1] === 'EB' && w[0] === this.hubNumeric) {
      this.gotHubEB = true;
      if (this.finished) this.send(`${this.numeric} EA`); // held: the EA waits for our EB
    } else if (w[1] === 'EA' && w[0] === this.hubNumeric) {
      this.gotHubEA = true;
    } else if (w[1] === 'G') {
      // <hub> G !<ts> <ourname> <ts>   (AsLL)  or  <hub> G :<origin>
      const origin = (w[2] ?? '').replace(/^:/, '');
      this.send(`${this.numeric} Z ${this.numeric} ${origin}`);
    }
  }

  private notify(): void {
    const ls = this.listeners.splice(0);
    for (const l of ls) l();
  }

  private waitAny(ms: number): Promise<void> {
    return new Promise(resolve => {
      const t = setTimeout(() => { resolve(); }, Math.max(0, ms));
      this.listeners.push(() => { clearTimeout(t); resolve(); });
    });
  }

  send(line: string): void {
    if (this.closed || !this.socket) throw new Error(`fake server: send on a closed link: ${line}`);
    this.socket.write(line + '\r\n');
  }

  /** Whether our EB has gone (always, unless holdBurst and before finish()). */
  get isFinished(): boolean {
    return this.finished;
  }

  /**
   * End a held burst: our EB, then the EA for the hub's EB (a real server's
   * order).  A no-op once done, or on a closed link (safe in cleanup).
   */
  finish(): void {
    if (this.finished || this.closed) return;
    this.finished = true;
    this.send(`${this.numeric} EB`);
    if (this.gotHubEB) this.send(`${this.numeric} EA`);
  }

  /** Index to pass to waitFor() so only lines received from now on match. */
  mark(): number {
    return this.lines.length;
  }

  /** Wait for a received line (from index `from`) matching `pred`. */
  async waitFor(pred: (line: string) => boolean, timeout = 10000, from = 0): Promise<string> {
    const deadline = Date.now() + timeout;
    let i = from;
    for (;;) {
      for (; i < this.lines.length; i++)
        if (pred(this.lines[i])) return this.lines[i];
      if (this.closed) throw new Error('fake server: link closed while waiting');
      if (Date.now() > deadline) throw new Error('fake server: waitFor timed out');
      await this.waitAny(deadline - Date.now());
    }
  }

  /**
   * Round trip to the hub: send a PING it must answer and wait for the
   * PONG.  Proves the link is up and the hub processed everything sent
   * before it.
   */
  async roundTrip(timeout = 15000): Promise<void> {
    const from = this.mark();
    const token = `rt${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    this.send(`${this.numeric} G ${token} :${this.hubName}`);
    await this.waitFor(l => / Z /.test(l) && l.includes(token), timeout, from);
  }

  /**
   * Introduce a user on the fake server; returns its nick and numeric.
   * N <nick> <hop> <ts> <user> <host> +<modes> <b64ip> <YYXXX> :<info>
   */
  introduceUser(nick: string): { nick: string; numeric: string } {
    const numeric = this.numeric + p10b64(this.nextUser++, 3);
    const ts = Math.floor(Date.now() / 1000);
    this.send(`${this.numeric} N ${nick} 1 ${ts} fz fuzz.example +i B]AAAB ${numeric} :fake user`);
    return { nick, numeric };
  }

  /** A well-formed msgid as our server would mint one:
   * <YY><logical 3><time_ms 7><counter 2>. */
  msgid(counter: number, timeMs = Date.now()): string {
    return this.numeric + p10b64(0, 3) + p10b64(BigInt(timeMs), 7) + p10b64(counter & 0xfff, 2);
  }

  /** The compact S2S tag @A<time 7><msgid>[+<msgid>...] with a trailing space. */
  tag(msgids: string[], timeMs = Date.now()): string {
    return `@A${p10b64(BigInt(timeMs), 7)}${msgids.join('+')} `;
  }

  /** SQUIT ourselves and close. */
  async squit(reason = 'fake server done'): Promise<void> {
    if (this.closed) return;
    try { this.send(`${this.numeric} SQ ${this.name} 0 :${reason}`); } catch { /* closed */ }
    const deadline = Date.now() + 3000;
    while (!this.closed && Date.now() < deadline) await this.waitAny(deadline - Date.now());
    this.close();
  }

  close(): void {
    this.closed = true;
    try { this.socket?.destroy(); } catch { /* */ }
    this.notify();
  }
}

/** Create a fake server and link it in. Retries while a previous link of
 * the same name is still being torn down on the hub. */
export async function linkFakeServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const fs = new FakeServer(opts);
    try {
      await fs.connect();
      return fs;
    } catch (e) {
      lastErr = e;
      fs.close();
      await sleep(2000);
    }
  }
  throw lastErr;
}
