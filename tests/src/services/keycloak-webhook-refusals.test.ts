/**
 * What the Keycloak webhook listener refuses, and what it answers without
 * acting on (nefarious2 #325, #327).
 *
 *  - a signed event that names no id is refused 400: without an id nothing
 *    could tell a captured delivery played back from the original;
 *  - a POST that does not say its length (chunked encoding, no
 *    Content-Length) is answered 411 and counted as malformed;
 *  - a username that holds a comma is never used as an account name: the
 *    subject is found by the Keycloak id the event gives, and the relay to
 *    the other servers carries `*` or real account names only (its name slot
 *    is a comma list, which every receiver splits);
 *  - an event of a kind the server does nothing with (a login, a created
 *    user, a group change) is answered 200 and counted as "not acted on":
 *    it is not queued and its id takes no place in the replay store;
 *  - a replay of an event that IS acted on is still refused 401.
 *
 * Every event here is hand-made and signed the way the SPI signs
 * (webhook-post.ts); nothing changes in Keycloak.  The cases read the
 * counters of `STATS webhook` in one request, before and after.  On a build
 * from before these changes that reader already fails (the "not acted on",
 * "Replay guard" and "Not deliveries" texts did not exist); each case's
 * comment says what the server itself did differently then.
 *
 * "Nothing happened" is never a timeout here.  The listener queues what it
 * accepts and handles the queue in order, and a server link delivers in
 * order, so each such case sends a marker afterwards -- a disable for a
 * Keycloak id nobody has, which is acted on and relayed and touches no
 * session -- and reads the state once the marker has gone through.
 *
 * The relay cases need the linked bed (the leaf, nefarious2) and skip
 * without it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import {
  RawSocketClient,
  uniqueId,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerDisableHold,
  isSecondaryServerAvailable,
  SECONDARY_SERVER,
  ircOper,
  waitParsedServerLines,
} from '../helpers/index.js';
import { X3Client } from '../helpers/x3-client';
import {
  postWebhook, signWebhook, accountDisabledEvent, accountEventById, whoisAccount, nickPresent,
  type WebhookTarget,
} from '../helpers/webhook-post';
import { run } from '../helpers/bed-control';
import { getKeycloakAdminToken } from '../helpers/keycloak-sync';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';

// ---------------------------------------------------------------------------
// A POST the test writes byte for byte.  fetch() always sends a
// Content-Length and returns only what it parsed; the chunked case needs the
// request without one, and the refusals are checked by their body text too.
// ---------------------------------------------------------------------------

const CONF: Record<WebhookTarget, string> = {
  nefarious: '../data/ircd.conf',
  nefarious2: '../data/ircd2.conf',
};

/** Where a server's listener is and the secret it checks (as webhook-post.ts finds them). */
function listener(target: WebhookTarget): { host: string; port: number; secret: string } {
  const conf = fs.readFileSync(CONF[target], 'utf8');
  const port = /"WEBHOOK_PORT"\s*=\s*"(\d+)"/.exec(conf)?.[1];
  const secret = /"WEBHOOK_SECRET"\s*=\s*"([^"]+)"/.exec(conf)?.[1];
  if (!port || !secret) throw new Error(`WEBHOOK_PORT or WEBHOOK_SECRET not in ${CONF[target]}`);
  const host = run('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', target]).trim();
  return { host, port: parseInt(port, 10), secret };
}

interface HttpAnswer {
  status: number;
  reason: string;
  body: string;
}

/** Write `wire` to the listener in one piece and read its whole answer (it closes after answering). */
function rawRequest(host: string, port: number, wire: string): Promise<HttpAnswer> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host, port });
    let got = '';
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      sock.destroy();
      const head = /^HTTP\/1\.[01] (\d{3}) ([^\r\n]*)\r\n/.exec(got);
      if (!head) {
        reject(new Error(`no HTTP answer from ${host}:${port} (received ${JSON.stringify(got.slice(0, 120))})`));
        return;
      }
      const split = got.indexOf('\r\n\r\n');
      resolve({ status: parseInt(head[1], 10), reason: head[2], body: split === -1 ? '' : got.slice(split + 4) });
    };
    const timer = setTimeout(finish, 20_000);
    sock.on('data', (d: Buffer | string) => { got += d.toString(); });
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', finish);
    // One write: the listener answers a request without a length as soon as
    // its headers end, and closing with bytes still unread would reset the
    // connection under the answer.
    sock.on('connect', () => { sock.write(wire); });
  });
}

/**
 * POST `payload` signed as the SPI signs it.  `chunked` sends the body in
 * chunked transfer encoding with no Content-Length; the signature is over the
 * payload either way.
 */
function post(target: WebhookTarget, payload: string, o: { t?: number; chunked?: boolean } = {}): Promise<HttpAnswer> {
  const { host, port, secret } = listener(target);
  const t = o.t ?? Math.floor(Date.now() / 1000);
  const head = [
    'POST /keycloak-webhook HTTP/1.1',
    `Host: ${host}:${port}`,
    'Content-Type: application/json',
    `X-Webhook-Secret: ${secret}`,
    `X-Webhook-Signature: ${signWebhook(secret, t, payload)}`,
    'Connection: close',
  ];
  const bytes = Buffer.byteLength(payload);
  const wire = o.chunked
    ? [...head, 'Transfer-Encoding: chunked', '', `${bytes.toString(16)}\r\n${payload}\r\n0\r\n\r\n`].join('\r\n')
    : [...head, `Content-Length: ${bytes}`, '', payload].join('\r\n');
  return rawRequest(host, port, wire);
}

// ---------------------------------------------------------------------------
// STATS webhook, one request, every number a case here compares.
// ---------------------------------------------------------------------------

interface Counts {
  authenticated: number;     // Events: N authenticated (acted on or not)
  processed: number;         // Events: ... N processed (handed to the handler from the queue)
  notActed: number;          // Events: ... N not acted on
  badSignature: number;      // Refused: N bad or missing signature
  replayed: number;          // Refused: ... N replayed
  replayIds: number;         // Replay guard: N event ids remembered
  noId: number;              // Replay guard: ... N signed naming no id
  malformed: number;         // Not deliveries: ... N malformed
  userEvents: number;        // Handler: N user events
  credentialEvents: number;  // Handler: ... N credential events
  sessionEvents: number;     // Handler: ... N session events
  cachePurges: number;       // Handler: ... N cache purges
  deauths: number;           // Handler: ... N deauths or kills
  direct: number;            // Applied: N direct
  relay: number;             // Applied: ... N via relay
  alreadyDirect: number;     // already applied: N direct
  relaysSent: number;        // Relays: N sent
  lastRefusal: string;       // Last refusal: <cause>, or '' when there was none yet
}

async function counts(op: RawSocketClient): Promise<Counts> {
  const start = op.allLines.length;
  op.clearRawBuffer();
  op.send('STATS webhook');
  await op.waitForParsedLine((m) => m.command === '219', 20_000);
  const text = op.allParsedLines.slice(start)
    .filter((m) => m.command === '249')
    .map((m) => m.params[m.params.length - 1])
    .join('\n');
  const num = (re: RegExp): number => {
    const m = re.exec(text);
    // NaN would satisfy toBe(NaN), so a missing line must fail loudly.
    if (!m) throw new Error(`STATS webhook has no line matching ${re} (a build from before these counters?)\n${text}`);
    return parseInt(m[1], 10);
  };
  return {
    authenticated: num(/Events: (\d+) authenticated/),
    processed: num(/Events: \d+ authenticated, (\d+) processed/),
    notActed: num(/(\d+) not acted on \(answered/),
    badSignature: num(/Refused: (\d+) bad or missing signature/),
    replayed: num(/bad or missing signature, (\d+) replayed/),
    replayIds: num(/Replay guard: (\d+) event ids remembered/),
    noId: num(/events refused: (\d+) signed naming no id/),
    malformed: num(/Not deliveries: \d+ not a POST to the webhook path, (\d+) malformed/),
    userEvents: num(/Handler: (\d+) user events/),
    credentialEvents: num(/Handler: \d+ user events, (\d+) credential events/),
    sessionEvents: num(/(\d+) session events;/),
    cachePurges: num(/(\d+) cache purges/),
    deauths: num(/(\d+) deauths or kills/),
    direct: num(/Applied: (\d+) direct/),
    relay: num(/Applied: \d+ direct, (\d+) via relay/),
    alreadyDirect: num(/already applied: (\d+) direct/),
    relaysSent: num(/Relays: (\d+) sent/),
    lastRefusal: /Last refusal: (.+), -?\d+ s ago/.exec(text)?.[1] ?? '',
  };
}

/** Read STATS webhook until `ready` holds; the caller then asserts the exact numbers. */
async function settled(op: RawSocketClient, ready: (c: Counts) => boolean, what: string, ms = 15_000): Promise<Counts> {
  const deadline = Date.now() + ms;
  for (;;) {
    const c = await counts(op);
    if (ready(c)) return c;
    if (Date.now() >= deadline) throw new Error(`${what}: not within ${ms} ms; STATS webhook now: ${JSON.stringify(c)}`);
    await sleep(500);
  }
}

// ---------------------------------------------------------------------------
// Events.
// ---------------------------------------------------------------------------

type Event = Record<string, unknown> & { id: string };

const REALM = { realmId: 'testnet', realmName: 'testnet' };

/**
 * The SPI's user event for a changed credential (UPDATE_PASSWORD): it has a
 * `type` and no resourcePath, and names its subject by the root `userId`
 * and, for a change, by `username` as well.
 */
function credentialChanged(subject: { userId?: string; username?: string }): Event {
  return {
    id: `test-cred-${uniqueId()}`,
    time: Date.now(),
    ...REALM,
    type: 'UPDATE_PASSWORD',
    resourceType: 'CREDENTIAL',
    operationType: 'UPDATE',
    ...subject,
  };
}

/** A real-shaped disable (subject by Keycloak uuid only), with an id of its own. */
function disabledById(uuid: string): Event {
  return { ...accountEventById('disable', uuid), id: `test-dis-${uniqueId()}` };
}

/**
 * The marker: a disable for a Keycloak id no user has.  It is acted on
 * (handled from the queue, applied, relayed as `CI * <id> <event> X`) and
 * finds no session anywhere.
 */
function nobodyDisabled(): Event {
  return { ...accountEventById('disable', randomUUID()), id: `test-mark-${uniqueId()}` };
}

/** The compact form a Keycloak uuid travels in: its 16 bytes in unpadded base64url. */
function compact(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

/** The Keycloak uuid of an account.  Throws rather than skip: every case that asks needs it. */
async function keycloakId(account: string): Promise<string> {
  const token = await getKeycloakAdminToken();
  const res = await fetch(`${KC}/admin/realms/testnet/users?username=${encodeURIComponent(account)}&exact=true`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Keycloak user lookup for ${account}: HTTP ${res.status}`);
  const users = await res.json() as { id?: string }[];
  const id = users[0]?.id;
  if (!id) throw new Error(`${account} has no Keycloak user`);
  return id;
}

/**
 * The relay the leaf parsed for one event -- `CI <names|*> <id|*> <event>
 * <kind>` -- or null when its log holds none.
 */
function relayOf(lines: string[], eventId: string): { names: string; id: string; kind: string } | null {
  for (const l of lines) {
    const m = /(?:^| )CI (\S+) (\S+) (\S+) (\S+)\s*$/.exec(l);
    if (m && m[3] === eventId) return { names: m[1], id: m[2], kind: m[4] };
  }
  return null;
}

/** What the leaf has parsed from its uplink since `since`, read until the relay of `eventId` is there. */
function leafParsedUntilRelay(since: string, eventId: string): Promise<string[]> {
  return waitParsedServerLines('nefarious2', since, (ls) => relayOf(ls, eventId) !== null, 20_000);
}

/** Poll WHOIS until the nick shows no account, or give up. */
async function loggedOutWithin(c: RawSocketClient, nick: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await whoisAccount(c, nick)) === '') return true;
    await sleep(500);
  }
  return false;
}

describe('Webhook listener: what it refuses, and what it answers without acting', () => {
  const sessions: RawSocketClient[] = [];   // SASL logins: their hold goes off before they close
  const others: RawSocketClient[] = [];     // opers, AuthServ logins, logins already closed
  const poolAccounts: string[] = [];

  afterEach(async () => {
    for (const c of sessions) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...sessions, ...others]) {
      try { c.close(); } catch { /* closed */ }
    }
    sessions.length = 0;
    others.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  async function oper(where: 'hub' | 'leaf'): Promise<RawSocketClient> {
    const c = where === 'hub' ? await ircOper() : await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port);
    others.push(c);
    return c;
  }

  /** A pool account logged in with SASL on the hub: its client carries the account's Keycloak id. */
  async function loggedIn(prefix: string): Promise<{ client: RawSocketClient; nick: string; account: string }> {
    const { account, password } = await getTestAccount();
    poolAccounts.push(account);
    const c = await createSaslBouncerClient(account, password, { nick: uniqueNick(prefix) });
    sessions.push(c.client);
    expect(await whoisAccount(c.client, c.nick), 'logged in on the hub').toBe(account);
    return { client: c.client, nick: c.nick, account };
  }

  /**
   * A session on the leaf that carries the account and no Keycloak id: logged
   * in through AuthServ, not SASL.  An event reaches it only when a relay
   * names its account.
   */
  async function authServLoginOnLeaf(nick: string, account: string, password: string): Promise<X3Client> {
    const c = new X3Client();
    await c.connect(SECONDARY_SERVER.host, SECONDARY_SERVER.port);
    others.push(c);
    await c.capLs();
    c.capEnd();
    c.register(nick);
    await c.waitForLine(/ 001 /, 15_000);
    await sleep(1000);   // the welcome burst gets in the way of AuthServ's reply (as the fan-out suite waits)
    const auth = await c.auth(account, password, 15_000);
    expect(auth.success, `AuthServ login of ${account} on the leaf: ${auth.error ?? auth.lines.join(' / ')}`).toBe(true);
    expect(await whoisAccount(c, nick), 'the leaf session carries the account').toBe(account);
    return c;
  }

  /** Wait until WHOIS no longer finds the nick. */
  async function gone(observer: RawSocketClient, nick: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (await nickPresent(observer, nick)) {
      if (Date.now() >= deadline) throw new Error(`${nick} is still on the network`);
      await sleep(500);
    }
  }

  /**
   * A pool account that an event giving only its Keycloak id can be traced to
   * in exactly one place, the hub's cache of accepted logins:
   *  - on the leaf, a session logged in through AuthServ (the account's name,
   *    no id);
   *  - on the hub, a SASL login that has left again without a held session:
   *    no client carries the id, and the cache keeps id and name.
   * So a disable by id deauths the leaf session if, and only if, the hub's
   * cache still holds the account when the disable arrives (the hub resolves
   * the name from it and puts it on the relay).
   */
  async function knownOnlyThroughTheLoginCache(prefix: string, hubOp: RawSocketClient) {
    const { account, password } = await getTestAccount();
    poolAccounts.push(account);
    const uuid = await keycloakId(account);

    const leafNick = uniqueNick(prefix);
    const leaf = await authServLoginOnLeaf(leafNick, account, password);

    const cached = await createSaslBouncerClient(account, password, { nick: uniqueNick(`${prefix}c`) });
    others.push(cached.client);
    expect(await bouncerDisableHold(cached.client), 'hold off for the cache login').toBe(true);
    cached.client.close();
    await gone(hubOp, cached.nick);

    return { account, uuid, leaf, leafNick };
  }

  // Before the change a signed event without an id was accepted (200) and
  // acted on, and nothing told a captured copy of it from the original for
  // the whole signature window: the account below would be logged out.
  it('refuses a signed event that names no id with 400, and does not act on it', async () => {
    const op = await oper('hub');
    const { client, nick, account } = await loggedIn('whnoid');
    const before = await counts(op);

    const event: Record<string, unknown> = { ...accountDisabledEvent(account) };
    delete event.id;
    const answer = await post('nefarious', JSON.stringify(event));
    expect(answer.status, 'a signed event with no id').toBe(400);
    expect(answer.reason).toBe('Bad Request');
    expect(answer.body).toBe('Bad Request');

    // Had the id-less event been queued, it would be handled before the marker.
    expect(await postWebhook(nobodyDisabled()), 'the marker').toBe(200);
    const after = await settled(op, (c) => c.processed >= before.processed + 1, 'the marker was handled');
    expect(after.processed, 'only the marker was handled').toBe(before.processed + 1);
    expect(after.userEvents, 'only the marker reached the user-event handler').toBe(before.userEvents + 1);
    expect(after.noId, 'counted as a signed event naming no id').toBe(before.noId + 1);
    expect(after.lastRefusal, 'the refusal an oper is shown').toBe('no id');
    expect(after.deauths, 'nobody was logged out').toBe(before.deauths);
    expect(await whoisAccount(client, nick), 'the account the refused event names is untouched').toBe(account);
  }, 90_000);

  // Before the change the listener took a request without a Content-Length
  // for one with an empty body, so the signature did not match: 401, counted
  // under "bad or missing signature".
  it('answers a chunked POST without a Content-Length 411 and counts it as malformed', async () => {
    const op = await oper('hub');
    const before = await counts(op);
    const payload = JSON.stringify(nobodyDisabled());
    const t = Math.floor(Date.now() / 1000);

    const chunked = await post('nefarious', payload, { t, chunked: true });
    expect(chunked.status, 'chunked, no Content-Length').toBe(411);
    expect(chunked.reason).toBe('Length Required');
    expect(chunked.body).toBe('Length Required');

    // The same bytes under the same signature, now with their length: a first
    // delivery.  The 411 was never an accepted event, so it took no place in
    // the replay store (it would make this one a replay, 401).
    const withLength = await post('nefarious', payload, { t });
    expect(withLength.status, 'the same event with a Content-Length').toBe(200);

    const after = await settled(op, (c) => c.processed >= before.processed + 1, 'the delivery with a length was handled');
    expect(after.malformed, 'the chunked request is counted as malformed').toBe(before.malformed + 1);
    expect(after.badSignature, 'its signature was never judged').toBe(before.badSignature);
    expect(after.replayed).toBe(before.replayed);
    expect(after.processed, 'one event was handled').toBe(before.processed + 1);
  }, 60_000);

  // Before the change the event's root userId was not read and its username
  // was used as it came: the purge and the relay were for "a,b"
  // (`CI a,b * <event> P`), which every server reads as the accounts a and
  // b, and nothing was purged for the real user.  Here that shows twice: in
  // the relay line the leaf parsed, and in the subject's cached login still
  // being there afterwards, so that the disable that follows names the
  // subject on its relay and logs the subject's leaf session out.
  it('a credential event whose username holds a comma purges by the user id alone and relays no name', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const op = await oper('hub');
    const leafOp = await oper('leaf');
    const subject = await knownOnlyThroughTheLoginCache('whcs', op);
    // The same state with no credential event: shows, in this run, that the
    // cache does hold such a login and that a disable by id then reaches the
    // leaf session.  Without it the subject keeping its account would prove
    // nothing.
    const control = await knownOnlyThroughTheLoginCache('whcc', op);

    const hub0 = await counts(op);
    const leaf0 = await counts(leafOp);
    const since = new Date(Date.now() - 1000).toISOString();

    const changed = credentialChanged({ userId: subject.uuid, username: 'a,b' });
    const subjectDisabled = disabledById(subject.uuid);
    const controlDisabled = disabledById(control.uuid);
    expect(await postWebhook(changed), 'the credential event').toBe(200);
    expect(await postWebhook(subjectDisabled), "a disable by id for the credential event's user").toBe(200);
    expect(await postWebhook(controlDisabled), 'a disable by id for the control').toBe(200);

    // The control is the last of the three: when its leaf session has lost
    // the account, the leaf has applied the two relays before it.
    expect(await loggedOutWithin(control.leaf, control.leafNick, 15_000),
      'the control, whose cached login was not purged, is logged out on the leaf').toBe(true);
    expect(await whoisAccount(subject.leaf, subject.leafNick),
      'the cached login of the credential event\'s user was purged: nothing named it for the disable').toBe(subject.account);

    const lines = await leafParsedUntilRelay(since, controlDisabled.id);
    expect(relayOf(lines, changed.id), 'the credential relay: no name, the id, a purge')
      .toEqual({ names: '*', id: compact(subject.uuid), kind: 'P' });
    expect(relayOf(lines, subjectDisabled.id), 'the disable after the purge: nothing left to name the subject')
      .toEqual({ names: '*', id: compact(subject.uuid), kind: 'X' });
    const controlRelay = relayOf(lines, controlDisabled.id);
    expect(controlRelay?.names.toLowerCase(), 'the control was named from the cache').toBe(control.account.toLowerCase());
    expect(lines.filter((l) => / CI a,b /.test(l)), 'no relay names "a,b"').toEqual([]);

    const hub1 = await settled(op, (c) => c.processed >= hub0.processed + 3, 'the three events were handled');
    expect(hub1.processed).toBe(hub0.processed + 3);
    expect(hub1.credentialEvents, 'one credential event').toBe(hub0.credentialEvents + 1);
    expect(hub1.userEvents, 'two user events').toBe(hub0.userEvents + 2);
    expect(hub1.direct, 'each applied once').toBe(hub0.direct + 3);
    expect(hub1.cachePurges, 'each purged').toBe(hub0.cachePurges + 3);
    expect(hub1.relaysSent, 'each relayed once').toBe(hub0.relaysSent + 3);
    const leaf1 = await settled(leafOp, (c) => c.relay >= leaf0.relay + 3, 'the leaf applied the three relays');
    expect(leaf1.relay).toBe(leaf0.relay + 3);
    expect(leaf1.deauths, 'the leaf logged out the control only').toBe(leaf0.deauths + 1);
  }, 150_000);

  // Before the change this event was applied and relayed as
  // `CI a,b * <event> P`: two applied events, two purges and two relays here
  // instead of the marker's one each, and a CI line with its id on the leaf.
  it('a credential event with a comma in its username and no user id is answered 200 and relays nothing', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const op = await oper('hub');
    const leafOp = await oper('leaf');
    const hub0 = await counts(op);
    const leaf0 = await counts(leafOp);
    const since = new Date(Date.now() - 1000).toISOString();

    const nameless = credentialChanged({ username: 'a,b' });
    const marker = nobodyDisabled();
    expect(await postWebhook(nameless), 'the event that names nobody').toBe(200);
    expect(await postWebhook(marker), 'the marker').toBe(200);

    // The link delivers in order: a relay for the first event would be in
    // the leaf's log before the marker's.
    const lines = await leafParsedUntilRelay(since, marker.id);
    expect(relayOf(lines, marker.id), 'the leaf parsed the marker relay').not.toBeNull();
    expect(lines.filter((l) => l.includes(nameless.id)), 'nothing about the event reached the leaf').toEqual([]);
    expect(lines.filter((l) => / CI a,b( |$)/.test(l)), 'no relay names "a,b"').toEqual([]);

    const hub1 = await settled(op, (c) => c.processed >= hub0.processed + 2, 'both events were handled');
    expect(hub1.processed).toBe(hub0.processed + 2);
    expect(hub1.credentialEvents, 'it reached the credential handler').toBe(hub0.credentialEvents + 1);
    expect(hub1.userEvents, 'the marker').toBe(hub0.userEvents + 1);
    expect(hub1.direct, 'only the marker was applied').toBe(hub0.direct + 1);
    expect(hub1.cachePurges, 'only the marker purged').toBe(hub0.cachePurges + 1);
    expect(hub1.relaysSent, 'only the marker was relayed').toBe(hub0.relaysSent + 1);
    const leaf1 = await settled(leafOp, (c) => c.relay >= leaf0.relay + 1, 'the leaf applied the marker relay');
    expect(leaf1.relay, 'the leaf applied one relay').toBe(leaf0.relay + 1);
  }, 90_000);

  // Before the change the payload's username went onto the relay as it came,
  // ahead of the name resolved by id: `CI <bystander>,zz,<subject> <id>
  // <event> X`.  The leaf split that list and logged out the bystander, whose
  // session there has no Keycloak id to tell it from the subject.
  it('a disable whose username holds a comma finds its subject by id, and the relay lists real account names only', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const op = await oper('hub');
    const leafOp = await oper('leaf');

    // The bystander: the account the first half of the event's username
    // spells, with a session the leaf can match by name alone.
    const bystander = await getTestAccount();
    poolAccounts.push(bystander.account);
    const bystanderNick = uniqueNick('whby');
    const bystanderLeaf = await authServLoginOnLeaf(bystanderNick, bystander.account, bystander.password);

    // The subject: logged in with SASL on the hub, named by the event's
    // resourcePath only.
    const subject = await loggedIn('whsub');
    const uuid = await keycloakId(subject.account);

    const hub0 = await counts(op);
    const leaf0 = await counts(leafOp);
    const since = new Date(Date.now() - 1000).toISOString();

    const event: Event = {
      ...accountEventById('disable', uuid),
      id: `test-comma-${uniqueId()}`,
      username: `${bystander.account},zz`,
    };
    expect(await postWebhook(event)).toBe(200);
    expect(await loggedOutWithin(subject.client, subject.nick, 15_000), 'the subject, found by id, is logged out').toBe(true);

    const lines = await leafParsedUntilRelay(since, event.id);
    const relay = relayOf(lines, event.id);
    expect(relay, 'the leaf parsed the relay').not.toBeNull();
    expect(relay?.names.toLowerCase(), "the relay's name slot holds the subject's account and nothing else")
      .toBe(subject.account.toLowerCase());
    expect(relay?.id).toBe(compact(uuid));
    expect(relay?.kind).toBe('X');

    // The leaf applies a relay in one step, deauths included: once it counts
    // the relay as applied, the bystander's session has been judged.
    const leaf1 = await settled(leafOp, (c) => c.relay >= leaf0.relay + 1, 'the leaf applied the relay');
    expect(leaf1.relay).toBe(leaf0.relay + 1);
    expect(leaf1.deauths, 'the leaf logged nobody out').toBe(leaf0.deauths);
    expect(await whoisAccount(bystanderLeaf, bystanderNick), 'the bystander keeps its account').toBe(bystander.account);
    const hub1 = await counts(op);
    expect(hub1.userEvents, 'one user event').toBe(hub0.userEvents + 1);
    expect(hub1.relaysSent, 'one relay').toBe(hub0.relaysSent + 1);
  }, 120_000);

  // Before the change every accepted event was queued and its id kept: the
  // second copy of each event below was refused 401 as a replay, and STATS
  // webhook had no "not acted on" count.  (An SPI set to send every event
  // delivers far more logins than anything the server acts on; kept, their
  // ids could fill the replay store and have a delete or a disable refused.)
  it('answers events of kinds it does not act on, counts them, and keeps neither them nor their ids', async () => {
    const op = await oper('hub');
    const quiet: Event[] = [
      // a login, as the SPI sends it when set to send every event
      {
        id: `test-login-${uniqueId()}`, time: Date.now(), ...REALM,
        type: 'LOGIN', resourceType: 'USER_SESSION', operationType: 'ACTION',
        userId: randomUUID(), clientId: 'irc', ipAddress: '192.0.2.1', sessionId: randomUUID(),
      },
      // a user created in the admin console
      {
        id: `test-create-${uniqueId()}`, time: Date.now(), ...REALM,
        resourceType: 'USER', operationType: 'CREATE', resourcePath: `users/${randomUUID()}`,
        representation: JSON.stringify({ username: `u${uniqueId()}`, enabled: true }),
      },
      // a user put into a group
      {
        id: `test-group-${uniqueId()}`, time: Date.now(), ...REALM,
        resourceType: 'GROUP_MEMBERSHIP', operationType: 'CREATE',
        resourcePath: `users/${randomUUID()}/groups/${randomUUID()}`,
      },
    ];

    const before = await counts(op);
    const t = Math.floor(Date.now() / 1000);
    for (const event of quiet) {
      expect(await postWebhook(event, 'nefarious', { t }), `${event.resourceType}/${event.operationType}`).toBe(200);
      // The same bytes under the same signature: its id was not kept, so it is answered again.
      expect(await postWebhook(event, 'nefarious', { t }), `${event.resourceType}/${event.operationType}, the same delivery again`).toBe(200);
    }
    // Counted while each request was answered: no wait is needed.
    const answered = await counts(op);
    expect(answered.notActed, 'six deliveries not acted on').toBe(before.notActed + 6);
    expect(answered.authenticated, 'each counted as an authenticated delivery').toBe(before.authenticated + 6);
    expect(answered.sessionEvents, 'the login, twice').toBe(before.sessionEvents + 2);
    expect(answered.replayIds, 'no id was kept').toBe(before.replayIds);
    expect(answered.replayed, 'none was taken for a replay').toBe(before.replayed);

    // None was queued: the marker is the only event the handler is given.
    expect(await postWebhook(nobodyDisabled()), 'the marker').toBe(200);
    const after = await settled(op, (c) => c.processed >= before.processed + 1, 'the marker was handled');
    expect(after.processed, 'only the marker was handled').toBe(before.processed + 1);
    expect(after.userEvents, 'only the marker reached the user-event handler').toBe(before.userEvents + 1);
    expect(after.credentialEvents).toBe(before.credentialEvents);
    expect(after.direct, 'only the marker was applied').toBe(before.direct + 1);
    expect(after.relaysSent, 'only the marker was relayed').toBe(before.relaysSent + 1);
    expect(after.notActed, 'the marker is not one of them').toBe(before.notActed + 6);
    expect(after.authenticated).toBe(before.authenticated + 7);
  }, 60_000);

  // The build before the change answers the same.  The case is here because
  // the change answers some events without keeping their ids: an event that
  // is acted on must not have become one of them.
  it('still refuses a replay of an event it acts on with 401', async () => {
    const op = await oper('hub');
    const before = await counts(op);
    const payload = JSON.stringify(nobodyDisabled());
    const t = Math.floor(Date.now() / 1000);

    const first = await post('nefarious', payload, { t });
    expect(first.status, 'the original').toBe(200);
    const again = await post('nefarious', payload, { t });
    expect(again.status, 'the same delivery again').toBe(401);
    expect(again.reason).toBe('Unauthorized');
    expect(again.body).toBe('Unauthorized');

    // A second marker: had the replayed copy been queued, it would be handled before it.
    expect(await postWebhook(nobodyDisabled()), 'the marker').toBe(200);
    const after = await settled(op, (c) => c.processed >= before.processed + 2, 'the original and the marker were handled');
    expect(after.processed, 'the replayed copy was not handled').toBe(before.processed + 2);
    expect(after.direct, 'two events applied').toBe(before.direct + 2);
    expect(after.alreadyDirect, 'no copy reached the handler to be dropped there').toBe(before.alreadyDirect);
    expect(after.replayed, 'counted as replayed').toBe(before.replayed + 1);
    expect(after.lastRefusal, 'the refusal an oper is shown').toBe('replay');
  }, 60_000);
});
