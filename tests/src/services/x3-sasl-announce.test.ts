/**
 * X3 announces the SASL mechanisms it serves on the network:
 * `<X3> SASL * * M :PLAIN,EXTERNAL`, once its own link is up and again,
 * once per batch, after servers link (a hub that does not store the line
 * cannot hand it to a server that links later).  x3
 * feature/keycloak-backend, Task 10 (design §6.10).
 *
 * The line crosses the bed's production graph: X3 -> stock legacy slot
 * (unmodified master ms_sasl relays "SASL * ..." unchanged) -> fork hub ->
 * fork leaf, and the hub hands it to the fake server this file links in
 * (helpers/fake-server.ts, `fuzz.fractalrealities.net`).
 *
 * The fork servers' reader (fork branch fix/sasl-mech-list-reader) stores a
 * valid list and tells cap-notify clients only what changes in what CAP LS
 * says.  The client-visible cases run on the LEAF: the hub's IAuth handles
 * SASL on the bed, the leaf has none.
 *
 * Three cases edit the live /x3/data/x3.conf (sasl_announce 0; an empty
 * sasl_announce; keycloak_enable 0 for a moment, which puts X3 in local
 * mode until the conf is restored) and REHASH X3; another SETs SASL_LOCAL /
 * SASL_DEFAULT_MECHANISMS on the leaf; all are restored afterwards (the
 * leaf by REHASH).  sasl_announce absent or empty follows keycloak_enable
 * (final-review ruling R2).  Run it ALONE:
 *   IRC_HOST=localhost npm test -- src/services/x3-sasl-announce.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import {
  createRawSocketClient, createClientOnServer, RawSocketClient, SECONDARY_SERVER, uniqueNick,
} from '../helpers/index.js';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';
import { SLOT, createIrcOper } from '../helpers/s2s-wire.js';
import { X3Client, createOperClient, OPSERV_NICK } from '../helpers/x3-client.js';
import { makeCert } from '../helpers/cert-client.js';
import { run } from '../helpers/bed-control.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const HOST = process.env.IRC_HOST || 'localhost';
const SLOT_TLS_PORT = 6701;
const LIST = 'PLAIN,EXTERNAL';
const ANNOUNCE = / SASL \* \* M :PLAIN,EXTERNAL$/;
const ANY_ANNOUNCE = / SASL \* \* M :/;
const SASL_NOTIFY = /CAP \S+ (NEW|DEL) :?sasl/;

const CONF = '/x3/data/x3.conf';
const CONF_BACKUP = '/x3/data/x3.conf.task10-test-backup';
const SECRET_LINE = /"keycloak_client_secret" "[^"]*";/;

function x3sh(script: string): string {
  return run('docker', ['exec', 'x3', 'sh', '-c', script]);
}

/** Rewrite the live x3.conf in place (same inode), keeping a backup. */
function editConf(edit: (text: string) => string): void {
  x3sh(`test -e ${CONF_BACKUP} || cp -p ${CONF} ${CONF_BACKUP}`);
  const text = x3sh(`cat ${CONF_BACKUP}`);
  const next = edit(text);
  if (next === text) throw new Error('conf edit changed nothing');
  execFileSync('docker', ['exec', '-i', 'x3', 'sh', '-c', `cat > ${CONF}`],
    { input: next, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Put the backup back (in place) and drop it; true if there was one. */
function restoreConf(): boolean {
  const had = x3sh(`test -e ${CONF_BACKUP} && echo yes || echo no`).trim() === 'yes';
  if (had) x3sh(`cat ${CONF_BACKUP} > ${CONF} && rm -f ${CONF_BACKUP}`);
  return had;
}

/** X3's P10 numeric, from the SERVER line for x3.services in the fake's burst. */
function x3Numeric(f: FakeServer): string {
  for (const l of f.lines) {
    const w = l.split(' ');
    if (w[1] === 'S' && w[2] === 'x3.services') return w[7].slice(0, 2);
  }
  throw new Error('x3.services is not in the hub\'s burst');
}

function announcements(f: FakeServer, from = 0): string[] {
  return f.lines.slice(from).filter((l) => ANY_ANNOUNCE.test(l));
}

/** A client on a TLS port presenting a certificate, CAP sasl before registering. */
class TlsCertClient {
  readonly lines: string[] = [];
  private sock!: tls.TLSSocket;
  private buf = '';
  private closed = false;

  constructor(private readonly dir: string, private readonly name: string) {}

  async connect(port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.sock = tls.connect({
        host: HOST,
        port,
        cert: fs.readFileSync(path.join(this.dir, `${this.name}.crt`)),
        key: fs.readFileSync(path.join(this.dir, `${this.name}.key`)),
        rejectUnauthorized: false,          // the bed's own self-signed chain
      }, () => resolve());
      this.sock.once('error', reject);
      this.sock.on('data', (d) => this.onData(d.toString()));
      this.sock.on('close', () => { this.closed = true; });
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      const ping = /^PING :?(\S+)/.exec(line);
      if (ping) { this.send(`PONG :${ping[1]}`); continue; }
      this.lines.push(line);
    }
  }

  send(line: string): void { if (!this.closed) this.sock.write(line + '\r\n'); }

  async waitFor(re: RegExp, timeout = 10000): Promise<string> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const hit = this.lines.find((l) => re.test(l));
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${re}; saw:\n${this.lines.slice(-12).join('\n')}`);
  }

  close(): void {
    if (this.closed) return;
    try { this.send('QUIT'); this.sock.end(); } catch { /* */ }
    this.closed = true;
  }
}

describe('X3 announces its SASL mechanism list', () => {
  let fake: FakeServer | null = null;
  const closers: Array<{ close(): void }> = [];
  const track = <T extends { close(): void }>(c: T): T => { closers.push(c); return c; };

  afterEach(async () => {
    if (fake) { try { await fake.squit(); } catch { /* */ } fake = null; }
    for (const c of closers) { try { c.close(); } catch { /* */ } }
    closers.length = 0;
  }, 30_000);

  it('a server that links later receives the mechanism list once', async () => {
    fake = await linkFakeServer({});
    fake.finish();                                           // its end of burst (already sent)
    const x3 = x3Numeric(fake);
    const line = await fake.waitFor((l) => ANNOUNCE.test(l), 10000);
    expect(line.split(' ')[0], 'sent by X3').toBe(x3);
    await sleep(5000);                                       // nothing more follows
    expect(announcements(fake)).toEqual([`${x3} SASL * * M :${LIST}`]);
  }, 40_000);

  it('servers linking within the delay get one line between them', async () => {
    // Two links close together (the fake leaf, squit and linked again at
    // once): X3 sends one line for both.  Without coalescing it sends one
    // per link, and the second link would see two (the first link's, then
    // its own).
    let attempts = 0;
    for (;;) {
      attempts++;
      const first = await linkFakeServer({});
      const t0 = Date.now();                                 // its EB went before connect() returned
      await first.squit('relinking at once');
      fake = await linkFakeServer({});
      const linkedAfter = Date.now() - t0;
      const line = await fake.waitFor((l) => ANNOUNCE.test(l), 10000);
      const seenAfter = Date.now() - t0;
      await sleep(5000);
      const all = announcements(fake);
      // Meaningful only when the second EB reached X3 before the line the
      // first EB armed (which goes 1-2 s after it, X3's clock is in seconds).
      if (linkedAfter < 900) {
        expect(line).toBeTruthy();
        expect(all.length, `second link ${linkedAfter} ms after the first; line after ${seenAfter} ms`).toBe(1);
        return;
      }
      await fake.squit();
      fake = null;
      if (attempts >= 3)
        throw new Error(`could not relink the fake server within 900 ms (last: ${linkedAfter} ms)`);
      await sleep(3000);
    }
  }, 120_000);

  it('an unknown mechanism is answered with the list, without EXTERNAL when there is no certificate', async () => {
    const c = track(await createRawSocketClient(SLOT.host, SLOT.port));
    await c.capLs();
    const caps = await c.capReq(['sasl']);
    expect(caps.ack).toContain('sasl');
    c.send('AUTHENTICATE BOGUS');
    const r908 = await c.waitForNumeric('908', 10000);
    expect(r908.params[1]).toBe('PLAIN');
    await c.waitForNumeric('904', 10000);
  }, 30_000);

  it('an unknown mechanism from a client with a certificate lists EXTERNAL too', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3ann-'));
    try {
      makeCert(dir, 'ann');
      const c = track(new TlsCertClient(dir, 'ann'));
      await c.connect(SLOT_TLS_PORT);
      c.send('CAP LS 302');
      c.send('CAP REQ :sasl');
      await c.waitFor(/CAP \S+ ACK :?sasl/);
      c.send('AUTHENTICATE BOGUS');
      const r908 = await c.waitFor(/ 908 /);
      expect(r908).toMatch(/ 908 \S+ PLAIN,EXTERNAL :/);
      await c.waitFor(/ 904 /);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  describe('sasl_announce', () => {
    let oper: X3Client;

    async function rehash(): Promise<void> {
      const out = (await oper.serviceCmd(OPSERV_NICK, 'REHASH')).join('\n');
      expect(out, 'O3 REHASH').toMatch(/Completed rehash/i);
    }

    beforeAll(async () => { oper = await createOperClient(); }, 60_000);
    afterAll(async () => {
      try { if (restoreConf() && oper) await rehash(); } catch { /* */ }
      try { oper?.close(); } catch { /* */ }
    }, 60_000);

    it('with sasl_announce 0 nothing is sent; turning it on by rehash sends one line', async () => {
      editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "sasl_announce" "0";`));
      await rehash();
      fake = await linkFakeServer({});
      await sleep(6000);
      expect(announcements(fake), 'a link with sasl_announce 0').toEqual([]);

      const mark = fake.mark();
      expect(restoreConf()).toBe(true);
      await rehash();
      await fake.waitFor((l) => ANNOUNCE.test(l), 10000, mark);
      await sleep(5000);
      expect(announcements(fake, mark).length).toBe(1);
    }, 90_000);

    it('an empty sasl_announce is the default: on in Keycloak mode', async () => {
      editConf((t) => t.replace(SECRET_LINE, (m) => `${m}\n        "sasl_announce" "";`));
      await rehash();
      fake = await linkFakeServer({});
      await fake.waitFor((l) => ANNOUNCE.test(l), 10000);
      expect(restoreConf()).toBe(true);
      await rehash();
    }, 90_000);

    it('without sasl_announce and with Keycloak off nothing is sent; Keycloak back on announces', async () => {
      editConf((t) => t.replace(/"keycloak_enable" "1";/, '"keycloak_enable" "0";'));
      await rehash();
      fake = await linkFakeServer({});
      await sleep(6000);
      expect(announcements(fake), 'a link with Keycloak off and no sasl_announce').toEqual([]);

      const mark = fake.mark();
      expect(restoreConf()).toBe(true);
      await rehash();
      await fake.waitFor((l) => ANNOUNCE.test(l), 10000, mark);
      await sleep(5000);
      expect(announcements(fake, mark).length).toBe(1);
    }, 90_000);
  });

  describe('on a fork leaf (the reader, fork branch fix/sasl-mech-list-reader)', () => {
    let leafOp: RawSocketClient;
    let changed = false;

    async function getFeature(name: string): Promise<string> {
      leafOp.clearRawBuffer();
      leafOp.send(`GET ${name}`);
      const r = await leafOp.waitForNumeric('284', 5000);
      return r.params[r.params.length - 1];
    }

    async function rehashLeaf(): Promise<void> {
      leafOp.clearRawBuffer();
      leafOp.send('REHASH');
      await leafOp.waitForLine(/ 382 /, 15_000);
    }

    beforeAll(async () => { leafOp = await createIrcOper(SECONDARY_SERVER); }, 30_000);
    afterAll(async () => {
      try { if (changed) await rehashLeaf(); } catch { /* */ }
      try { leafOp?.close(); } catch { /* */ }
    }, 30_000);

    it('a cap-notify client is told only what changes in CAP LS', async () => {
      const c = track(await createClientOnServer(SECONDARY_SERVER));
      const caps = await c.capLs(302);                       // 302: cap-notify is implicit
      const local = caps.get('sasl') ?? '';
      // The leaf's own Keycloak tier is healthy: its local list (only that lists OAUTHBEARER).
      expect(local).toMatch(/OAUTHBEARER/);
      c.capEnd();
      c.register(uniqueNick('annc'));
      await c.waitForNumeric('001');
      c.clearRawBuffer();

      // 1. X3 re-announces after a link: the leaf's local tier comes first, nothing is told.
      fake = await linkFakeServer({});
      await fake.waitFor((l) => ANNOUNCE.test(l), 10000);
      await sleep(2000);                                      // the leaf has it too by now
      expect(c.getUnconsumedLines().filter((l) => SASL_NOTIFY.test(l)), 'healthy local tier').toEqual([]);
      const again = await c.capLs(302);
      expect(again.get('sasl')).toBe(local);
      await fake.squit();
      fake = null;

      // 2. The leaf hands SASL to X3: its local tier off, a default list.
      changed = true;
      leafOp.send('SET SASL_LOCAL FALSE');
      leafOp.send('SET SASL_DEFAULT_MECHANISMS PLAIN');
      expect(await getFeature('SASL_LOCAL')).toMatch(/FALSE|OFF/i);
      expect(await getFeature('SASL_DEFAULT_MECHANISMS')).toMatch(/PLAIN$/);
      // Each SET tells cap-notify clients the difference at once (fork
      // 12404db2).  The first fake server's leaving can still reach the
      // leaf after the SETs (the hub runs under Valgrind) and tells the
      // list X3 announced in step 1.
      await sleep(3000);

      // A held burst: before its EB the fake server withdraws the list
      // services announced (an empty list, which the reader takes from any
      // server), so the leaf offers its default; then its EB makes X3
      // announce again, and only that announcement can bring X3's list.
      fake = await linkFakeServer({ holdBurst: true });
      fake.send(`${fake.numeric} SASL * * M :`);
      await fake.roundTrip();
      await c.waitForLine(/CAP \S+ NEW :?sasl=PLAIN$/, 10000);     // the default
      c.clearRawBuffer();
      const mark = fake.mark();
      fake.finish();
      await fake.waitFor((l) => ANNOUNCE.test(l), 10000, mark);
      await c.waitForLine(new RegExp(`CAP \\S+ NEW :?sasl=${LIST}$`), 10000);
      await sleep(4000);
      expect(c.getUnconsumedLines().filter((l) => SASL_NOTIFY.test(l)), 'told once').toEqual([]);
      const now = await c.capLs(302);
      expect(now.get('sasl')).toBe(LIST);

      // Restore the leaf (REHASH sets features from its config).
      await rehashLeaf();
      changed = false;
      expect(await getFeature('SASL_LOCAL')).toMatch(/TRUE|ON/i);
    }, 120_000);
  });
});
