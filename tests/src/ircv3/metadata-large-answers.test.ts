/**
 * What a client receives when the server sends it a lot of metadata at
 * once: an account at the key cap (500 keys of 280 bytes), written with
 * evilnet.github.io/metadata-batch (docs/specs/metadata-batch.md) and sent
 * back at sign-on (draft/metadata-2's own-metadata batch before the end of
 * the MOTD) and by METADATA * LIST.
 *
 * These cases RECORD how the server behaves today against a client's send
 * queue; they are not a fix's red phase.  Each asserts what was observed, so
 * a change of behaviour shows up as a failure:
 *
 *  - a full batch (100 SETs of 280 bytes, about 36 KB of answer: under the
 *    send queue) is answered whole to a client that reads at a normal pace:
 *    100 761 lines in one top-level -set batch, nothing else among them, and the
 *    client stays connected.  The five batches that store the 500 keys are those full
 *    batches (each waits out the metadata batch cooldown the server reports
 *    with FAIL BATCH METADATA_BATCH_COOLDOWN <seconds>).  A hard pin;
 *  - a client reading at a normal pace signs on holding those 500 keys and
 *    lists them with METADATA * LIST; a client that reads continuously
 *    through a small receive window (SO_RCVBUF 8192, 32768, 65536 asked,
 *    set before connect()) reading at once.  Each of those bursts (about
 *    180 KB) is larger than the send queue (160000), so the client keeps up
 *    only if about 21 KB of the burst leave the server while it is being
 *    written (why these readers manage that is not measured).  On an idle
 *    host every run so far kept up; on a loaded one a run may be dropped.
 *    These cases accept either of the two outcomes and log which
 *    they saw: (a) everything arrived (the counts and byte totals pinned)
 *    and the client is still connected, or (b) no 376 (no end of the LIST
 *    batch) and an exit with "Max sendQ exceeded";
 *  - pausing 500 ms once 001 arrived (4096 and 65536 asked) the client was
 *    dropped ("Max sendQ exceeded").  A hard pin;
 *  - a client that stops reading (a 4096-byte receive buffer, nothing read
 *    for 20 s after CAP END) while the same sign-on burst is sent: observed,
 *    and pinned, the server drops it during the burst ("Max sendQ
 *    exceeded"); it leaves the network at the server's next sweep of dead
 *    clients, which the case waits for.
 *
 * Every case after the first needs the 500 keys the first one stores: run
 * the file whole (each checks, and fails with that message otherwise).
 *
 * The clients connect to the hub's container address (HUB_CONTAINER_IP,
 * default 172.29.0.2), port 6667, not through the host's localhost port
 * map: the userland proxy behind localhost reads the server's side eagerly
 * and buffers megabytes, which a client on the Internet does not have.  The
 * hub's client sockets have a 2048-byte SO_SNDBUF (CLIENT_TCP_WINDOW), so
 * what the client does not take stays in the server's send queue.
 *
 * The send queue: the class a client on port 6667 lands in ("Users") has
 * sendq 160000 on the bed, and no class a test can reach has less (every
 * class in the bed's configuration sets 160000; DEFAULTMAXSENDQLENGTH,
 * 40000, applies only to a class without a sendq).  The case reads the
 * figure back (STATS y, TRACE) and asserts it, because every outcome here
 * depends on it.
 *
 * The client in the stall case is a small inline Python program, modelled on
 * helpers/stall_reader.py: that helper reads through registration (to its
 * JOIN's 366) and negotiates no metadata capability, so the sign-on burst
 * would be read before it stops.
 *
 * Settings changed and put back in afterAll (every RESET sent first, then
 * each read back with GET): METADATA_MAX_KEYS (500 here; the batch's SETs
 * need it), CONNEXIT_NOTICES (on here, so the oper sees an exit and its
 * reason), METADATA_BATCH_COOLDOWN_DISCOUNT (lowered, see COOLDOWN_DISCOUNT).
 * The account is a fresh Keycloak user; its keys are cleared and
 * the user deleted in afterAll.  The clearing client could itself be dropped
 * by the sign-on burst it would receive, so it asks for no metadata
 * capability before registering (no own-metadata batch at sign-on: that is
 * decided once, at registration), then requests batch and draft/metadata-2,
 * sends METADATA * CLEAR (answered with one 766 a key, about 35 KB, under the
 * send queue) and checks that a key is gone; up to three attempts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, ChildProcess } from 'node:child_process';
import {
  createClientOnServer, createRawSocketClient, RawSocketClient, PRIMARY_SERVER, uniqueId,
  uniqueNick, IRC_OPER, getKeycloakAdminToken, authenticateSaslPlain,
} from '../helpers/index.js';
import { bouncerDisableHold } from '../helpers/bouncer.js';
import { readMetadataBatchAnswer, foreignAnswerBatches, METADATA_BATCH_SET } from '../helpers/metadata-batch-answer.js';

const CAP = 'evilnet.github.io/metadata-batch';
const HUB = { host: process.env.HUB_CONTAINER_IP ?? '172.29.0.2', port: 6667 };
const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM ?? 'testnet';
const PASSWORD = 'Mdlarge!2026x';

/** The keys: 500 of them, 8 bytes each, values of 280 bytes. */
const KEY_COUNT = 500;
const VALUE_BYTES = 280;
const BATCH_LINES = 100;
const key = (i: number): string => `mla.k${String(i).padStart(3, '0')}`;
const value = (i: number): string =>
  (`${key(i)}=` + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(9)).slice(0, VALUE_BYTES);

/* What one SET line adds to max-bytes: "METADATA" (8) + " *" (2) + " SET" (4)
 * + " mla.k000" (9) + " " + the value (281) = 304; 100 lines = 30400 bytes,
 * within METADATA_BATCH_MAX_BYTES (32768); the cooldown after each is
 * (2 + 30400/128) x METADATA_BATCH_COOLDOWN_DISCOUNT / 100 s: 118 s at the
 * default discount of 50, which would make the five batches wait about
 * eight minutes; beforeAll lowers the discount to COOLDOWN_DISCOUNT for the
 * run (the case waits out whatever the server reports), afterAll puts it
 * back. */
// 2 s after each batch: (2 + 30400/128) x 1 / 100.  A cooldown that rounded to
// 0 would start none and the waits below would simply not happen.
const COOLDOWN_DISCOUNT = 1;
const LINE_BYTES = 8 + 1 + 1 + 1 + 3 + 1 + 8 + 1 + VALUE_BYTES;

/** The continuous-reader cases: the receive buffer asked for (the kernel
 * doubles it), how long after CAP END the client starts reading (0: at
 * once), and what is pinned: 'dropped' as observed every run; 'either' one
 * of the two outcomes (the header: kept on an idle host, dropped on a
 * loaded one can happen). */
const READ_CASES: Array<{ size: number; delay: number; pinned: 'either' | 'dropped' }> = [
  { size: 8192, delay: 0, pinned: 'either' },
  { size: 32768, delay: 0, pinned: 'either' },
  { size: 65536, delay: 0, pinned: 'either' },
  { size: 4096, delay: 500, pinned: 'dropped' },
  { size: 65536, delay: 500, pinned: 'dropped' },
];

/** Byte totals when everything arrived, as measured (bed 0aa0db53): the
 * sign-on from 001 to 376 181602-181606 (the counts in LUSERS vary), its
 * own-metadata batch 177701, METADATA * LIST 180196, the Python reader's
 * whole read 180887.  Pinned within about 1 %. */
const SIGNON_BYTES: [number, number] = [179800, 183400];
const SIGNON_BATCH_BYTES: [number, number] = [175900, 179500];
const LIST_BYTES: [number, number] = [178400, 182000];
const READER_BYTES: [number, number] = [179000, 182700];

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
type Msg = Awaited<ReturnType<RawSocketClient['waitForParsedLine']>>;
/** Bytes of a received line on the wire (its CR LF included). */
const wire = (m: Msg): number => Buffer.byteLength(m.raw) + 2;

/** The stalled client: SASL PLAIN, CAP END, then reads nothing until the
 * test writes a line on its stdin; then it reads what is there (10 s, or to
 * EOF) and prints a JSON summary. */
const STALL_PY = String.raw`
import base64, json, socket, sys
host, port, rcvbuf, nick, account, password = sys.argv[1:7]
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, int(rcvbuf))
s.connect((host, int(port)))
s.settimeout(30)
buf = b""
def send(line):
    s.sendall((line + "\r\n").encode())
def until(pred):
    global buf
    while True:
        while b"\r\n" in buf:
            raw, buf = buf.split(b"\r\n", 1)
            line = raw.decode(errors="replace")
            if line.startswith("PING"):
                send("PONG" + line[4:])
                continue
            if pred(line):
                return line
        data = s.recv(65536)
        if not data:
            raise SystemExit("closed before the stall")
        buf += data
send("CAP REQ :batch draft/metadata-2 sasl")
send("NICK " + nick)
send("USER " + nick + " 0 * :metadata stall")
ack = until(lambda l: " CAP " in l and (" ACK " in l or " NAK " in l))
if " NAK " in ack:
    raise SystemExit("CAP NAK: " + ack)
send("AUTHENTICATE PLAIN")
until(lambda l: l.startswith("AUTHENTICATE"))
send("AUTHENTICATE " + base64.b64encode((account + "\0" + account + "\0" + password).encode()).decode())
res = until(lambda l: " 903 " in l or " 904 " in l)
if " 904 " in res:
    raise SystemExit("SASL failed: " + res)
send("CAP END")
print("STALLED", flush=True)
sys.stdin.readline()
s.settimeout(10)
data = buf
eof = False
err = None
try:
    while True:
        d = s.recv(65536)
        if not d:
            eof = True
            break
        data += d
except socket.timeout:
    pass
except OSError as e:
    err = str(e)
lines = [l.decode(errors="replace") for l in data.split(b"\r\n") if l]
print(json.dumps({
    "bytes": len(data),
    "eof": eof,
    "error": err,
    "lines": len(lines),
    "metadata": sum(1 for l in lines if " METADATA " in l),
    "has001": any(" 001 " in l for l in lines),
    "has376": any(" 376 " in l or " 422 " in l for l in lines),
    "errorLine": next((l for l in lines if l.startswith("ERROR")), None),
    "last": lines[-1][:120] if lines else None,
}), flush=True)
sys.stdin.read()
s.close()
`;

/** A client that reads continuously, as fast as it can, through a receive
 * buffer of the size given (SO_RCVBUF set before connect(), so the TCP
 * window stays that small; the kernel doubles the figure, and the
 * effective size is reported).  SASL PLAIN, CAP END, then read until the
 * end of the MOTD, EOF, or 30 s -- with argv[7] > 0, pausing that many ms
 * once 001 has arrived (the sign-on burst is being written then); prints a
 * JSON summary. */
const READER_PY = String.raw`
import base64, json, socket, sys, time
host, port, rcvbuf, nick, account, password = sys.argv[1:7]
delay = int(sys.argv[7]) if len(sys.argv) > 7 else 0
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, int(rcvbuf))
effective = s.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
s.connect((host, int(port)))
s.settimeout(30)
buf = b""
def send(line):
    s.sendall((line + "\r\n").encode())
def until(pred):
    global buf
    while True:
        while b"\r\n" in buf:
            raw, buf = buf.split(b"\r\n", 1)
            line = raw.decode(errors="replace")
            if line.startswith("PING"):
                send("PONG" + line[4:])
                continue
            if pred(line):
                return line
        data = s.recv(65536)
        if not data:
            raise SystemExit("closed before CAP END")
        buf += data
send("CAP REQ :batch draft/metadata-2 sasl")
send("NICK " + nick)
send("USER " + nick + " 0 * :metadata reader")
ack = until(lambda l: " CAP " in l and (" ACK " in l or " NAK " in l))
if " NAK " in ack:
    raise SystemExit("CAP NAK: " + ack)
send("AUTHENTICATE PLAIN")
until(lambda l: l.startswith("AUTHENTICATE"))
send("AUTHENTICATE " + base64.b64encode((account + "\0" + account + "\0" + password).encode()).decode())
res = until(lambda l: " 903 " in l or " 904 " in l)
if " 904 " in res:
    raise SystemExit("SASL failed: " + res)
send("CAP END")
data = buf
eof = False
err = None
paused = False
end = time.time() + 30
try:
    while time.time() < end:
        d = s.recv(65536)
        if not d:
            eof = True
            break
        data += d
        if delay and not paused and b" 001 " in data:
            # The burst is being written now: stop reading for a while,
            # as a client whose acknowledgements take that long would.
            paused = True
            time.sleep(delay / 1000.0)
        tail = data[-4096:]
        if b" 376 " in tail or b" 422 " in tail:
            if data.endswith(b"\r\n"):
                break
except socket.timeout:
    pass
except OSError as e:
    err = str(e)
lines = [l.decode(errors="replace") for l in data.split(b"\r\n") if l]
connected = False
if not eof and err is None:
    try:
        send("PING :mlrdone")
        s.settimeout(10)
        more = b""
        while b"mlrdone" not in more:
            d = s.recv(65536)
            if not d:
                eof = True
                break
            more += d
        connected = b"mlrdone" in more
    except OSError as e:
        err = str(e)
print(json.dumps({
    "rcvbufEffective": effective,
    "bytes": len(data),
    "eof": eof,
    "error": err,
    "lines": len(lines),
    "metadata": sum(1 for l in lines if " METADATA " in l),
    "has001": any(" 001 " in l for l in lines),
    "has376": any(" 376 " in l or " 422 " in l for l in lines),
    "connected": connected,
}), flush=True)
sys.stdin.read()
try:
    send("QUIT :done")
except OSError:
    pass
s.close()
`;

interface ReaderSummary {
  rcvbufEffective: number; bytes: number; eof: boolean; error: string | null; lines: number;
  metadata: number; has001: boolean; has376: boolean; connected: boolean;
}

interface StallSummary {
  bytes: number; eof: boolean; error: string | null; lines: number; metadata: number;
  has001: boolean; has376: boolean; errorLine: string | null; last: string | null;
}

describe('metadata: large answers against a client send queue', () => {
  const clients: RawSocketClient[] = [];
  const procs: ChildProcess[] = [];
  let acct = '';
  let oper: RawSocketClient;
  let classSendq = 0;
  /** Keys the first case stored: the cases after it need all 500. */
  let seeded = 0;
  const needSeed = (): void => {
    expect(seeded, "this case needs the 500 keys the first case ('a full batch to a normal reader') "
      + 'stores: run the file whole').toBe(KEY_COUNT);
  };

  const track = (c: RawSocketClient): RawSocketClient => { clients.push(c); return c; };

  async function kcAdmin(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await getKeycloakAdminToken();
    return fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
  }

  /** A fresh oper on the hub: a kept one carries the bed's oper fake lag. */
  async function hubOper(): Promise<RawSocketClient> {
    const c = track(await createClientOnServer(PRIMARY_SERVER));
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('mlop'));
    await c.waitForNumeric('001', 15000);
    await sleep(300);
    c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await c.waitForNumeric('381', 20000);
    return c;
  }

  /** The setting's value, as GET reports it (284). */
  async function getFeature(op: RawSocketClient, name: string): Promise<string> {
    op.send(`GET ${name}`);
    const r = await op.waitForParsedLine(
      m => m.command === '284' && m.raw.includes(`value of ${name}: `), 15000);
    return r.raw.slice(r.raw.indexOf(`value of ${name}: `) + `value of ${name}: `.length).trim();
  }

  async function sync(c: RawSocketClient): Promise<void> {
    const token = `mls${uniqueId().slice(0, 6)}`;
    c.send(`PING :${token}`);
    await c.waitForLine(new RegExp(`PONG .*${token}`), 20000);
  }

  /** A client of the account on the hub's container address, logged in by
   * SASL PLAIN with batch, draft/metadata-2 and the capability.  It reads at
   * a normal pace (the test process reads its socket as data arrives).
   * @a ended whether the end of the MOTD arrived within 30 s. */
  async function signOn(prefix: string): Promise<{ c: RawSocketClient; nick: string; ended: boolean }> {
    const c = track(await createRawSocketClient(HUB.host, HUB.port));
    await c.capLs(302);
    const r = await c.capReq(['batch', 'draft/metadata-2', CAP, 'sasl']);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    const nick = uniqueNick(prefix);
    c.register(nick);
    const welcome = await c.waitForNumeric('001', 20000);
    let ended = true;
    try { await c.waitForNumeric(['376', '422'], 30000); } catch { ended = false; }
    return { c, nick: welcome.params[0] || nick, ended };
  }

  /** signOn() for a client whose sign-on must end (the account holds no
   * more than a batch's keys, or none). */
  async function accountClient(prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
    const s = await signOn(prefix);
    expect(s.ended, `${s.nick}: the end of the MOTD`).toBe(true);
    return { c: s.c, nick: s.nick };
  }

  /** The oper's exit notice for @a nick ("Client exiting: <nick> ..."),
   * whenever it comes (the server's next sweep of dead clients), or null
   * after @a ms. */
  async function exitNotice(nick: string, ms = 150000): Promise<string | null> {
    try {
      return (await oper.waitForParsedLine(
        m => m.command === 'NOTICE' && m.raw.includes(`Client exiting: ${nick} `), ms)).raw;
    } catch { return null; }
  }

  /** A client of the account that cannot be dropped by its own keys: no
   * metadata capability at registration, so no own-metadata batch then;
   * batch and draft/metadata-2 requested after 001. */
  async function quietClient(prefix: string): Promise<RawSocketClient> {
    const c = track(await createRawSocketClient(HUB.host, HUB.port));
    await c.capLs(302);
    const r = await c.capReq(['sasl']);
    expect(r.nak, 'CAP REQ').toEqual([]);
    const res = await authenticateSaslPlain(c, acct, PASSWORD);
    expect(res.success, `SASL PLAIN ${acct}: ${res.error ?? res.numeric}`).toBe(true);
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 20000);
    await c.waitForNumeric(['376', '422'], 30000);
    const r2 = await c.capReq(['batch', 'draft/metadata-2']);
    expect(r2.nak, 'CAP REQ after registration').toEqual([]);
    return c;
  }

  beforeAll(async () => {
    acct = `testml${uniqueId()}`.slice(0, 15);
    const res = await kcAdmin('/users', {
      method: 'POST',
      body: JSON.stringify({
        username: acct, enabled: true, emailVerified: true, email: `${acct}@example.com`,
        credentials: [{ type: 'password', value: PASSWORD, temporary: false }],
      }),
    });
    if (!res.ok) throw new Error(`create ${acct}: ${res.status} ${await res.text()}`);

    oper = await hubOper();
    oper.send(`SET METADATA_MAX_KEYS ${KEY_COUNT}`);
    expect(await getFeature(oper, 'METADATA_MAX_KEYS'), 'setup: METADATA_MAX_KEYS').toBe(String(KEY_COUNT));
    oper.send(`SET METADATA_BATCH_COOLDOWN_DISCOUNT ${COOLDOWN_DISCOUNT}`);
    expect(await getFeature(oper, 'METADATA_BATCH_COOLDOWN_DISCOUNT'), 'setup: the discount').toBe(String(COOLDOWN_DISCOUNT));
    oper.send('SET CONNEXIT_NOTICES TRUE');
    expect(await getFeature(oper, 'CONNEXIT_NOTICES'), 'setup: CONNEXIT_NOTICES').toBe('TRUE');
    oper.send(`MODE ${oper.allParsedLines.find(m => m.command === '001')!.params[0]} +s 16384`);
    const sno = await oper.waitForNumeric('008', 10000);
    expect(Number(sno.params[1]) & 16384, `snomask: ${sno.raw}`).toBe(16384);

    // The class of a client on port 6667 and its send queue.
    oper.send('STATS y');
    await oper.waitForNumeric('219', 15000);
    const users = oper.allParsedLines.find(m => m.command === '218' && m.params[2] === 'Users');
    expect(users, 'STATS y: class Users').toBeDefined();
    classSendq = Number(users!.params[6]);
    console.log(`[large-answers] class Users: ${users!.raw}`);
  }, 120000);

  afterAll(async () => {
    for (const p of procs) { try { p.stdin!.end(); p.kill(); } catch { /* gone */ } }
    // The keys go (through a client their sign-on burst cannot drop; up to
    // three attempts, each checked), then the settings come back: every
    // RESET first, then each read back.
    let cleared = false;
    for (let attempt = 1; attempt <= 3 && !cleared; attempt++) {
      try {
        const c = await quietClient('mlcl');
        c.send('METADATA * CLEAR');
        await sync(c);   // the PONG follows the CLEAR's answer
        c.send(`METADATA * GET ${key(0)}`);
        const g = await c.waitForParsedLine(
          m => (m.command === '761' || m.command === '766') && m.params[2] === key(0), 15000);
        cleared = g.command === '766';
        c.send('QUIT');
        if (!cleared) console.warn(`[cleanup] CLEAR ${acct}, attempt ${attempt}: ${g.raw}`);
      } catch (e) { console.warn(`[cleanup] CLEAR ${acct}, attempt ${attempt}: ${e}`); }
    }
    if (!cleared) console.warn(`[cleanup] ${acct}: its ${KEY_COUNT} keys may still be stored`);
    try {
      const op = await hubOper();
      op.send('RESET METADATA_MAX_KEYS');
      op.send('RESET CONNEXIT_NOTICES');
      op.send('RESET METADATA_BATCH_COOLDOWN_DISCOUNT');
      const wrong: string[] = [];
      for (const [name, want] of [['METADATA_MAX_KEYS', '20'], ['CONNEXIT_NOTICES', 'FALSE'],
                                  ['METADATA_BATCH_COOLDOWN_DISCOUNT', '50']]) {
        try {
          const got = await getFeature(op, name);
          if (got !== want) wrong.push(`${name} ${got}, wanted ${want}`);
        } catch (e) { wrong.push(`${name}: ${e}`); }
      }
      expect(wrong, 'restore: the settings read back').toEqual([]);
    } finally {
      for (const c of clients) {
        try { c.send('QUIT'); } catch { /* gone */ }
        try { c.close(); } catch { /* gone */ }
      }
      try {
        const res = await kcAdmin(`/users?username=${encodeURIComponent(acct)}&exact=true`);
        if (res.ok) {
          const users: Array<{ id: string }> = await res.json();
          for (const u of users) await kcAdmin(`/users/${u.id}`, { method: 'DELETE' });
        }
      } catch (e) { console.warn(`[cleanup] ${acct}: ${e}`); }
    }
  }, 120000);

  it('a full batch to a normal reader: 100 SETs of 280 bytes are answered whole, 100 761 lines in one batch (x5: the 500 keys)', async () => {
    expect(LINE_BYTES * BATCH_LINES, 'one batch within max-bytes').toBeLessThanOrEqual(32768);
    const { c, nick } = await accountClient('mlsd');
    await bouncerDisableHold(c);   // the account's later connections end when they go
    for (let b = 0; b < KEY_COUNT / BATCH_LINES; b++) {
      const lines = Array.from({ length: BATCH_LINES }, (_, j) => {
        const i = b * BATCH_LINES + j;
        return `SET ${key(i)} :${value(i)}`;
      });
      let answer: { id: string; inner: Msg[]; bytes: number } | null = null;
      for (let attempt = 0; attempt < 3 && !answer; attempt++) {
        const ref = `s${uniqueId().slice(0, 6)}`;
        const mark = c.allParsedLines.length;
        c.send(`BATCH +${ref} ${CAP} *`);
        for (const l of lines) c.send(`@batch=${ref} METADATA * ${l}`);
        c.send(`BATCH -${ref}`);
        const first = await c.waitForParsedLine(
          m => (m.command === 'FAIL' && m.params[0] === 'BATCH')
            || (m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === METADATA_BATCH_SET
              && c.allParsedLines.indexOf(m) >= mark), 20000);
        if (first.command === 'FAIL') {
          // The cooldown of the batch before: wait as long as it says, send again.
          expect(first.params[1], `batch ${b + 1}: ${first.raw}`).toBe('METADATA_BATCH_COOLDOWN');
          const secs = Number(first.params[2]);
          console.log(`[large-answers] batch ${b + 1}: METADATA_BATCH_COOLDOWN ${secs}`);
          await sync(c);
          await sleep(secs * 1000 + 1100);
          continue;
        }
        const sid = first.params[0].slice(1);
        await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${sid}`, 30000);
        const a = readMetadataBatchAnswer(c.allParsedLines.slice(mark), [METADATA_BATCH_SET]);
        const all = a.all;
        const open = all.indexOf(a.setChild!.open);
        const close = all.indexOf(a.setChild!.close!);
        // Whole: one top-level -set batch named by the nick, and nothing
        // between its BATCH + and BATCH - but its replies (no other line
        // interleaved); no batch of the client's type around it.
        expect(a.children.map(ch => ch.type), `batch ${b + 1}: batches`).toEqual([METADATA_BATCH_SET]);
        expect(a.setChild!.params, `batch ${b + 1}: BATCH +<id> -set <nick>`).toEqual([nick]);
        expect(a.frame, `batch ${b + 1}: top-level`).toBeUndefined();
        expect(foreignAnswerBatches(all), `batch ${b + 1}: no batch of the client's type`).toEqual([]);
        expect(close - open - 1, `batch ${b + 1}: lines inside`).toBe(BATCH_LINES);
        answer = { id: a.children[0].id, inner: a.set!, bytes: all.slice(open, close + 1).reduce((n, m) => n + wire(m), 0) };
      }
      expect(answer, `batch ${b + 1} answered`).not.toBeNull();
      const { id, inner, bytes } = answer!;
      // Its 100 replies, each in the -set batch, in the order sent, with the
      // value stored.
      expect(inner.length, `batch ${b + 1}: replies in the -set batch`).toBe(BATCH_LINES);
      expect(inner.every(m => m.command === '761' && m.tags.batch === id), `batch ${b + 1}: all 761 in it`).toBe(true);
      expect(inner.map(m => m.params[2])).toEqual(lines.map(l => l.split(' ')[1]));
      expect(inner.map(m => m.params[m.params.length - 1]))
        .toEqual(lines.map((_, j) => value(b * BATCH_LINES + j)));
      console.log(`[large-answers] batch ${b + 1}: ${inner.length} x 761 in the -set batch, ${bytes} bytes on the wire`);
      seeded += inner.length;
    }
    await sync(c);   // still connected
    expect(c.allParsedLines.filter(m => m.command === 'ERROR').map(m => m.raw)).toEqual([]);
    c.send('QUIT');
  }, 300000);

  it('a reader at normal pace: signs on with all 500 keys in its own-metadata batch and lists them, or is dropped for its send queue', async () => {
    needSeed();
    const { c, nick, ended } = await signOn('mlnp');
    if (!ended) {
      // Outcome (b): the sign-on (about 181 KB, over the send queue) did not
      // leave the server fast enough.
      const exit = await exitNotice(nick);
      console.log(`[large-answers] normal-pace reader: outcome (b) dropped at sign-on; exit: ${exit ?? 'none'}`);
      expect(c.allParsedLines.some(m => m.command === '376' || m.command === '422'), 'no 376').toBe(false);
      expect(exit, 'the exit notice').toContain('[Max sendQ exceeded]');
      return;
    }
    const lines = c.allParsedLines;
    // The own-metadata batch at sign-on: "BATCH +<id> metadata <nick>", before 376.
    const openIdx = lines.findIndex(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+')
      && m.params[1] === 'metadata' && m.params[2] === nick);
    expect(openIdx, 'the own-metadata batch at sign-on').toBeGreaterThanOrEqual(0);
    const id = lines[openIdx].params[0].slice(1);
    const closeIdx = lines.findIndex(m => m.command === 'BATCH' && m.params[0] === `-${id}`);
    const endIdx = lines.findIndex(m => m.command === '376' || m.command === '422');
    expect(closeIdx).toBeGreaterThan(openIdx);
    expect(lines.findIndex(m => m.command === '001')).toBeLessThan(openIdx);
    expect(endIdx, 'MOTD end after the batch').toBeGreaterThan(closeIdx);
    const burst = lines.slice(openIdx + 1, closeIdx).filter(m => m.command === 'METADATA' && m.tags.batch === id);
    const mine = new Map(burst.filter(m => m.params[1].startsWith('mla.k'))
      .map(m => [m.params[1], m.params[m.params.length - 1]]));
    expect(mine.size, 'keys in the sign-on batch').toBe(KEY_COUNT);
    for (let i = 0; i < KEY_COUNT; i += 37) expect(mine.get(key(i)), key(i)).toBe(value(i));
    const signOnBytes = lines.slice(0, endIdx + 1).reduce((n, m) => n + wire(m), 0);
    const burstBytes = lines.slice(openIdx, closeIdx + 1).reduce((n, m) => n + wire(m), 0);
    console.log(`[large-answers] normal-pace reader: outcome (a) sign-on whole: ${burst.length} METADATA lines `
      + `(${mine.size} of ours), batch ${burstBytes} bytes, 001..376 ${signOnBytes} bytes in all`);
    expect(signOnBytes, 'sign-on bytes').toBeGreaterThanOrEqual(SIGNON_BYTES[0]);
    expect(signOnBytes, 'sign-on bytes').toBeLessThanOrEqual(SIGNON_BYTES[1]);
    expect(burstBytes, 'own-metadata batch bytes').toBeGreaterThanOrEqual(SIGNON_BATCH_BYTES[0]);
    expect(burstBytes, 'own-metadata batch bytes').toBeLessThanOrEqual(SIGNON_BATCH_BYTES[1]);

    // The class it is in, and that class's send queue.
    oper.send(`TRACE ${nick}`);
    const tr = await oper.waitForParsedLine(m => m.command === '205' && m.raw.includes(nick), 15000);
    expect(tr.params[2], `TRACE: ${tr.raw}`).toBe('Users');
    // Every outcome in this file depends on this figure (see the header).
    expect(classSendq, 'class Users sendq').toBe(160000);

    // METADATA * LIST: one metadata batch of 761 lines -- about 180 KB, over
    // the send queue too: outcome (a) or (b) again.
    c.clearRawBuffer();   // the sign-on batch's lines are not the answer
    const mark = c.allParsedLines.length;
    c.send('METADATA * LIST');
    const lo = await c.waitForParsedLine(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+')
      && m.params[1] === 'metadata', 20000);
    const lid = lo.params[0].slice(1);
    let listEnded = true;
    try {
      await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${lid}`, 30000);
    } catch { listEnded = false; }
    if (!listEnded) {
      const exit = await exitNotice(nick);
      console.log(`[large-answers] normal-pace reader: LIST outcome (b) dropped; exit: ${exit ?? 'none'}`);
      expect(exit, 'the exit notice').toContain('[Max sendQ exceeded]');
      return;
    }
    const listed = c.allParsedLines.slice(mark);
    const lOpen = listed.indexOf(lo);
    const lClose = listed.findIndex(m => m.command === 'BATCH' && m.params[0] === `-${lid}`);
    const l761 = listed.slice(lOpen + 1, lClose).filter(m => m.command === '761' && m.params[2].startsWith('mla.k'));
    expect(l761.length, 'keys listed').toBe(KEY_COUNT);
    const listBytes = listed.slice(lOpen, lClose + 1).reduce((n, m) => n + wire(m), 0);
    console.log(`[large-answers] normal-pace reader: LIST outcome (a) whole: ${l761.length} x 761 of ours, ${listBytes} bytes`);
    expect(listBytes, 'LIST bytes').toBeGreaterThanOrEqual(LIST_BYTES[0]);
    expect(listBytes, 'LIST bytes').toBeLessThanOrEqual(LIST_BYTES[1]);

    await sync(c);   // still connected
    expect(c.allParsedLines.filter(m => m.command === 'ERROR').map(m => m.raw)).toEqual([]);
    c.send('QUIT');
  }, 120000);

  /* A client that reads continuously through a receive window held small
   * (SO_RCVBUF set before connect(): no autotuning), at once or from a
   * moment after CAP END.  The server writes the whole sign-on in one pass;
   * once a write would block, the rest of the pass waits in the send queue
   * (send_queued() returns while the socket is blocked).  Observed, on one
   * host, sendq 160000: reading at once, every size kept up in every run so
   * far (16384, 65536 and 131072 bytes effective): with sendq 160000 that
   * needs about 21000 bytes of the burst to leave the server while it is
   * written, and these readers took at least that much -- why is not
   * measured, and on a loaded host a run can be dropped, so those cases
   * accept either outcome (READ_CASES 'either') and log which.  Pausing
   * 500 ms once 001 has arrived, both 8192 and 131072 effective were dropped
   * ("Max sendQ exceeded") after 5751 and 7507 bytes: a large receive buffer
   * did not take the burst.  A hard pin. */
  for (const { size, delay, pinned } of READ_CASES) {
    it(`a client that reads continuously through a small receive window (SO_RCVBUF ${size}, ${delay ? `pausing ${delay} ms at 001` : 'reading at once'})`, async () => {
      needSeed();
      const nick = `mlrd${uniqueId().slice(0, 6)}`;
      const proc = spawn('python3', ['-I', '-c', READER_PY, HUB.host, String(HUB.port), String(size), nick, acct, PASSWORD, String(delay)],
        { stdio: ['pipe', 'pipe', 'pipe'] });
      procs.push(proc);
      let out = '';
      let errOut = '';
      proc.stdout!.on('data', d => { out += d.toString(); });
      proc.stderr!.on('data', d => { errOut += d.toString(); });
      const t0 = Date.now();
      while (!/^\{.*\}$/m.test(out)) {
        if (Date.now() - t0 > 60000 || proc.exitCode !== null)
          throw new Error(`reader gave no summary: ${out} ${errOut}`);
        await sleep(100);
      }
      const summary: ReaderSummary = JSON.parse(out.split('\n').find(l => l.startsWith('{'))!);
      // Dropped: the oper's exit notice carries the reason (it comes at the
      // server's next sweep of dead clients).
      let exitRaw: string | null = null;
      if (!summary.connected) {
        const exit = await oper.waitForParsedLine(
          m => m.command === 'NOTICE' && m.raw.includes(`Client exiting: ${nick} `), 150000);
        exitRaw = exit.raw;
      }
      console.log(`[large-answers] reader SO_RCVBUF ${size} (effective ${summary.rcvbufEffective}), delay ${delay} ms: `
        + `${JSON.stringify(summary)}; exit: ${exitRaw ?? 'none'}`);
      proc.stdin!.end();

      // Observed behaviour, pinned.
      if (pinned === 'either') {
        if (summary.connected) {
          console.log(`[large-answers] reader SO_RCVBUF ${size}: outcome (a) everything arrived, still connected`);
          expect(summary.has376, 'the end of the MOTD arrived').toBe(true);
          expect(summary.metadata, 'every key arrived').toBe(KEY_COUNT + 1);
          expect(summary.bytes, 'bytes read').toBeGreaterThanOrEqual(READER_BYTES[0]);
          expect(summary.bytes, 'bytes read').toBeLessThanOrEqual(READER_BYTES[1]);
        } else {
          console.log(`[large-answers] reader SO_RCVBUF ${size}: outcome (b) dropped`);
          expect(summary.has376, 'the end of the MOTD never arrived').toBe(false);
          expect(exitRaw).toContain('[Max sendQ exceeded]');
        }
      } else {
        expect(summary.connected, 'dropped').toBe(false);
        expect(summary.has376, 'the end of the MOTD never arrived').toBe(false);
        expect(exitRaw).toContain('[Max sendQ exceeded]');
      }
    }, 240000);
  }

  it('a reader that stops: the same sign-on, nothing read for 20 s', async () => {
    needSeed();
    const nick = `mlst${uniqueId().slice(0, 6)}`;
    const proc = spawn('python3', ['-I', '-c', STALL_PY, HUB.host, String(HUB.port), '4096', nick, acct, PASSWORD],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    procs.push(proc);
    let out = '';
    let errOut = '';
    proc.stdout!.on('data', d => { out += d.toString(); });
    proc.stderr!.on('data', d => { errOut += d.toString(); });
    const t0 = Date.now();
    while (!/STALLED/.test(out)) {
      if (Date.now() - t0 > 30000 || proc.exitCode !== null)
        throw new Error(`stalled client not ready: ${out} ${errOut}`);
      await sleep(100);
    }
    const stalledAt = Date.now();
    await sleep(20000);

    // At 20 s: still listed (311) or gone (401).  Recorded, not asserted:
    // a client the server has given up on is marked dead at once but leaves
    // the network only when the server next sweeps its dead clients (its
    // periodic client check), seconds or more later.
    oper.send(`WHOIS ${nick}`);
    const who = await oper.waitForParsedLine(m => (m.command === '311' || m.command === '401')
      && m.params[1].toLowerCase() === nick.toLowerCase(), 15000);
    // The exit notice, whenever it comes (within a ping period).
    const exit = await oper.waitForParsedLine(
      m => m.command === 'NOTICE' && m.raw.includes(`Client exiting: ${nick} `), 150000);
    const exitAfter = Math.round((Date.now() - stalledAt) / 1000);

    proc.stdin!.write('DRAIN\n');
    const t1 = Date.now();
    while (!/^\{.*\}$/m.test(out)) {
      if (Date.now() - t1 > 20000) throw new Error(`no summary: ${out} ${errOut}`);
      await sleep(100);
    }
    const summary: StallSummary = JSON.parse(out.split('\n').find(l => l.startsWith('{'))!);
    oper.send(`WHOIS ${nick}`);
    const after = await oper.waitForParsedLine(m => (m.command === '311' || m.command === '401')
      && m.params[1].toLowerCase() === nick.toLowerCase(), 15000);
    console.log(`[large-answers] stalled reader: WHOIS at 20 s ${who.command}; exit notice by ${exitAfter} s: `
      + `${exit.raw}; WHOIS then ${after.command}; drained: ${JSON.stringify(summary)}`);

    // Observed behaviour, pinned: the server drops the client during the
    // sign-on burst for its send queue -- the own-metadata batch alone is
    // about 178000 bytes against a sendq of 160000 -- with "Max sendQ
    // exceeded".  The client gets what the kernel held for it (a few KB:
    // the start of the burst, never its end or the MOTD's), then EOF.
    expect(exit.raw).toContain('[Max sendQ exceeded]');
    expect(after.command, 'WHOIS after the exit').toBe('401');
    expect(summary.eof, 'the socket was closed').toBe(true);
    expect(summary.has001, 'it got the start of the sign-on').toBe(true);
    expect(summary.has376, 'the end of the MOTD never reached it').toBe(false);
    expect(summary.metadata, 'METADATA lines that reached the client').toBeLessThan(KEY_COUNT);
  }, 300000);
});
