import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { createConnection } from 'node:net';
import {
  RawSocketClient,
  type IRCMessage,
  type ServerConfig,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  SERVERS,
  LEAF_NAME,
  uniqueId,
  connectClient,
  connectSlotClient,
  ownNick,
  createIrcOper,
  linkPresentSettled,
  runCheck,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  getTestAccount,
  releaseTestAccount,
  type BouncerClientResult,
} from '../helpers/index.js';

/**
 * PM relays and alias forwards carry the event's `@A` (audit 0.4c).
 *
 * A PM to a bouncer session reaches its primary and, through
 * `bounce_forward_pm_to_aliases`, every alias. Both are one event, so every
 * connection must see one msgid and one time. Before the change:
 *
 * - `server_relay_private_message` / `_notice` sent the onward relay to a
 *   remote target with `sendcmdto_one_tags_ext`, which builds client tags
 *   only: toward a server it sent the bare line, and the next server minted
 *   its own msgid.
 * - `bounce_forward_pm_to_aliases` sent to a remote alias the same way, so
 *   the alias's server minted another one; a local alias got a wall-clock
 *   `@time` (the caller had already cleared the event) and none of the
 *   client tags the primary got.
 * - Every server on the path forwarded to every alias in its replica, so an
 *   alias that another path server also serves got the PM twice: once from
 *   its own server's forward and once over the link.
 * - A local sender's PM reached a local recipient, the sender's echo and the
 *   session's other local connections with a wall-clock `@time` (only a
 *   client-tag delivery armed the event), a millisecond or two after the
 *   time its alias elsewhere and its stored row carry.
 * - With a third fork direction (the bed's hub2), the server that forwards
 *   to an alias sourced the copy from the sender's session primary even when
 *   that primary is in the alias's direction, where the copy is dropped as a
 *   fake direction -- and the server that used to deliver it now skips it.
 *
 * Topology (the prod graph): hub = F1 (6667), leaf = F2 (6668), stock slot
 * = L (6671, legacy, X3 behind it); hub2 (6669, multi profile) is a third
 * fork server behind the hub.
 *
 * The "exactly one copy" cases are fenced, not timed: after the PM under
 * test a uniquely marked line travels the same links after it, and the
 * count is taken once that line has arrived. A server link is FIFO, so any
 * duplicate is already in the buffer by then.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const HUB: ServerConfig = { ...PRIMARY_SERVER, name: 'testnet.fractalrealities.net' };
const LEAF: ServerConfig = { ...SECONDARY_SERVER, name: LEAF_NAME };
const HUB2: ServerConfig = SERVERS.hub2;
const CAPS = ['message-tags', 'server-time'];

const privmsg = (text: string) => (m: IRCMessage): boolean =>
  m.command === 'PRIVMSG' && m.params[1] === text;
const notice = (text: string) => (m: IRCMessage): boolean =>
  m.command === 'NOTICE' && m.params[1] === text;
const count = (c: RawSocketClient, text: string): number =>
  c.allParsedLines.filter(privmsg(text)).length;

/** Clients, pool accounts and the opers that watch the session replicas. */
class Bed {
  clients: RawSocketClient[] = [];
  primaries: RawSocketClient[] = [];
  accounts: { account: string; password: string; fromPool: boolean }[] = [];
  opers = new Map<string, RawSocketClient>();

  constructor(private watch: ServerConfig[]) {}

  track<T extends RawSocketClient>(c: T): T {
    this.clients.push(c);
    return c;
  }

  /** A session: primary on `at` (hold on), alias on `aliasAt`; returns once
   * every watched server's replica lists the alias (BX C has arrived). */
  async session(
    at: ServerConfig,
    aliasAt: ServerConfig,
    caps: string[] = CAPS,
  ): Promise<{ p: BouncerClientResult; a: BouncerClientResult }> {
    const acc = await getTestAccount();
    this.accounts.push(acc);
    const p = await createSaslBouncerClient(acc.account, acc.password, { host: at.host, port: at.port, extraCaps: caps });
    this.track(p.client);
    this.primaries.push(p.client);
    expect(await bouncerEnableHold(p.client), 'hold could not be enabled').toBe(true);
    await this.sessionKnown(p.nick, aliasAt);
    const a = await createSaslBouncerClient(acc.account, acc.password, { host: aliasAt.host, port: aliasAt.port, extraCaps: caps });
    this.track(a.client);
    expect(a.nick, 'the second connection did not attach to the session').toBe(p.nick);
    await this.aliasKnown(p.nick, aliasAt.name);
    return { p, a };
  }

  /** The oper client for `server`, opened on first use and kept for the run
   * (`aliasAt` may be a server the bed does not watch). */
  private async operFor(server: ServerConfig): Promise<RawSocketClient> {
    let oper = this.opers.get(server.name);
    if (!oper) {
      oper = await createIrcOper(server);
      this.opers.set(server.name, oper);
    }
    return oper;
  }

  /** Poll `server`'s CHECK -b until its copy of `nick`'s primary carries the
   * session id, that is until the primary's `BS C` has reached it. A second
   * connection that registers before then finds no session there and mints
   * its own; the primary's `BS C` takes one hop from the hub but two from
   * hub2 to the leaf. */
  async sessionKnown(nick: string, server: ServerConfig): Promise<void> {
    const oper = await this.operFor(server);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const state = await runCheck(oper, nick, 5000).catch(() => null);
      if (state?.primary && state.primary.sessid !== '-') return;
      if (Date.now() > deadline) {
        throw new Error(`the session did not reach ${server.name} before the second connection`);
      }
      await sleep(250);
    }
  }

  /** Poll each watched server's CHECK -b until its replica of `nick`'s
   * session lists an alias on `aliasServer`. */
  async aliasKnown(nick: string, aliasServer: string): Promise<void> {
    for (const server of this.watch) {
      const oper = await this.operFor(server);
      const deadline = Date.now() + 15_000;
      for (;;) {
        const state = await runCheck(oper, nick, 5000).catch(() => null);
        if (state?.aliases.some(x => x.server === aliasServer)) break;
        if (Date.now() > deadline) {
          throw new Error(`${server.name} never listed ${nick}'s alias on ${aliasServer}`);
        }
        await sleep(250);
      }
    }
  }

  async cleanup(): Promise<void> {
    for (const p of this.primaries) {
      try {
        await bouncerDisableHold(p);
      } catch {
        /* best effort */
      }
    }
    for (const c of this.clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    for (const acc of this.accounts) {
      if (acc.fromPool) releaseTestAccount(acc.account);
    }
    this.clients = [];
    this.primaries = [];
    this.accounts = [];
  }

  close(): void {
    for (const o of this.opers.values()) {
      try {
        o.send('QUIT');
        o.close();
      } catch {
        /* already gone */
      }
    }
    this.opers.clear();
  }
}

describe("PM relays and alias forwards carry the event's msgid and time (audit 0.4c)", () => {
  const bed = new Bed([HUB, LEAF]);
  afterEach(() => bed.cleanup());
  afterAll(() => bed.close());

  it('a PM from the slot to a session with its primary on the leaf and an alias on the hub has one msgid on both', async () => {
    const { p, a } = await bed.session(LEAF, HUB);
    const l = bed.track(await connectSlotClient('w2t3l'));
    const text = `pm one ${uniqueId()}`;
    l.send(`PRIVMSG ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(privmsg(text), 5000);
    const onA = await a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
    expect(onA.tags.time).toBe(onP.tags.time);
  }, 90000);

  it('a PM from the slot to a session with its primary on the hub and an alias on the leaf has one msgid on both', async () => {
    const { p, a } = await bed.session(HUB, LEAF);
    const l = bed.track(await connectSlotClient('w2t3m'));
    const text = `pm two ${uniqueId()}`;
    l.send(`PRIVMSG ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(privmsg(text), 5000);
    const onA = await a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
    expect(onA.tags.time).toBe(onP.tags.time);
  }, 90000);

  it("a hub user's PM to a hub primary with a leaf alias has one msgid and one time on both and on the echo", async () => {
    // The alias's time is the event's (it rides the tag); the primary's and
    // the echo's were the wall clock at their send. The echo always trails
    // the mint by a millisecond or two; the primary only sometimes crosses a
    // millisecond, so a short run of PMs makes that half show too.
    const { p, a } = await bed.session(HUB, LEAF);
    const h = bed.track(await connectClient(HUB, 'w2t3h', ['message-tags', 'server-time', 'echo-message']));
    const id = uniqueId();
    const texts = Array.from({ length: 10 }, (_, i) => `pm three ${id} ${i}`);
    for (const text of texts) h.send(`PRIVMSG ${p.nick} :${text}`);
    const onP: IRCMessage[] = [];
    const onA: IRCMessage[] = [];
    const echo: IRCMessage[] = [];
    for (const text of texts) {
      onP.push(await p.client.waitForParsedLine(privmsg(text), 10000));
      onA.push(await a.client.waitForParsedLine(privmsg(text), 10000));
      echo.push(await h.waitForParsedLine(privmsg(text), 10000));
    }
    expect(onP[0].tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.map(m => m.tags.msgid)).toEqual(onP.map(m => m.tags.msgid));
    expect.soft(onA.map(m => m.tags.time), "the alias's times against the primary's").toEqual(onP.map(m => m.tags.time));
    expect.soft(echo.map(m => m.tags.time), "the echo's times against the primary's").toEqual(onP.map(m => m.tags.time));
  }, 90000);

  it('a NOTICE from the slot to a session with its primary on the leaf and an alias on the hub has one msgid on both', async () => {
    const { p, a } = await bed.session(LEAF, HUB);
    const l = bed.track(await connectSlotClient('w2t3n'));
    const text = `notice one ${uniqueId()}`;
    l.send(`NOTICE ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(notice(text), 5000);
    const onA = await a.client.waitForParsedLine(notice(text), 5000);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
    expect(onA.tags.time).toBe(onP.tags.time);
  }, 90000);

  it("a leaf user's PM with a client tag reaches a hub primary's hub alias with the tag, the msgid and the time", async () => {
    const { p, a } = await bed.session(HUB, HUB);
    const s = bed.track(await connectClient(LEAF, 'w2t3c', ['message-tags']));
    const id = uniqueId();
    const text = `pm tagged ${id}`;
    s.send(`@+reply=r${id} PRIVMSG ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(privmsg(text), 5000);
    const onA = await a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onP.tags['+reply'], 'the primary got no client tag').toBe(`r${id}`);
    expect(onA.tags['+reply'], 'the alias got no client tag').toBe(`r${id}`);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
    expect(onA.tags.time).toBe(onP.tags.time);
  }, 90000);

  it("a session member's PM has one time on the recipient, its own echo and the session's other local connection", async () => {
    // Sender session: primary and alias both on the hub, both with
    // echo-message, so the alias gets the session echo
    // (bounce_echo_pm_to_session's local send).
    const s = await bed.session(HUB, HUB, [...CAPS, 'echo-message']);
    const r = bed.track(await connectClient(HUB, 'w2t3r', CAPS));
    const rNick = ownNick(r);
    const text = `pm echo ${uniqueId()}`;
    s.p.client.send(`PRIVMSG ${rNick} :${text}`);
    const onR = await r.waitForParsedLine(privmsg(text), 5000);
    const self = await s.p.client.waitForParsedLine(privmsg(text), 5000);
    const session = await s.a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onR.tags.msgid, 'the recipient got no msgid').toBeTruthy();
    expect(self.tags.msgid).toBe(onR.tags.msgid);
    expect(session.tags.msgid).toBe(onR.tags.msgid);
    expect.soft(self.tags.time, "the sender's echo").toBe(onR.tags.time);
    expect.soft(session.tags.time, "the session's other connection").toBe(onR.tags.time);
  }, 90000);

  it('a PM from the slot to a session whose primary and alias are both on the leaf reaches the alias once', async () => {
    // The hub relays the PM to the primary and also forwarded it to the
    // alias over the same link, while the leaf forwards to its local alias.
    const { p, a } = await bed.session(LEAF, LEAF);
    const l = bed.track(await connectSlotClient('w2t3d'));
    const id = uniqueId();
    const text = `pm dup ${id}`;
    const fence = `fence ${id}`;
    l.send(`PRIVMSG ${p.nick} :${text}`);
    l.send(`PRIVMSG ${p.nick} :${fence}`);
    // Every copy of the PM crosses slot->hub->leaf ahead of the fence.
    await a.client.waitForParsedLine(privmsg(fence), 5000);
    await p.client.waitForParsedLine(privmsg(fence), 5000);
    expect(count(a.client, text), 'copies of the PM on the alias').toBe(1);
    expect(count(p.client, text), 'copies of the PM on the primary').toBe(1);
  }, 90000);

  it("a leaf alias's PM to a hub primary with a leaf alias reaches the target's alias once", async () => {
    // Sender session S: primary on the hub, alias on the leaf. Target
    // session T: the same. The leaf forwards S's PM to T's alias locally,
    // and the hub also forwarded it back over the link it came in on.
    const s = await bed.session(HUB, LEAF);
    const t = await bed.session(HUB, LEAF);
    const id = uniqueId();
    const text = `pm dup2 ${id}`;
    const fence = `fence ${id}`;
    s.a.client.send(`PRIVMSG ${t.p.nick} :${text}`);
    // Once T's primary has it, the hub has queued whatever it forwards
    // toward the leaf. The fence goes from the sender's own hub connection
    // (the same nick), so the hub forwards it to T's alias over that link
    // after any duplicate.
    await t.p.client.waitForParsedLine(privmsg(text), 5000);
    s.p.client.send(`PRIVMSG ${t.p.nick} :${fence}`);
    await t.a.client.waitForParsedLine(privmsg(fence), 5000);
    expect(count(t.a.client, text), "copies of the PM on the target's alias").toBe(1);
    expect(count(t.p.client, text), "copies of the PM on the target's primary").toBe(1);
  }, 120000);
});

/**
 * A third fork direction: hub2 (nefarious3, 6669), which only the multi
 * profile runs, linked behind the hub. The sender's primary and the target's
 * alias are on hub2, the sender's alias on the leaf, the target's primary on
 * the hub. The leaf skips the target's alias (it is in the target's
 * direction); the hub, where the alias's direction leaves the path, must
 * send it from the sender's alias, not from its primary on hub2.
 */
describe("an alias forward never sources from the alias's own direction (needs hub2)", () => {
  const bed = new Bed([HUB, LEAF, HUB2]);
  afterEach(() => bed.cleanup());
  afterAll(() => bed.close());

  /** Fail loudly (in the test, where the reporter shows it) when hub2 is
   * not up and linked to the hub. */
  async function requireHub2(): Promise<void> {
    const why = await new Promise<string | null>(resolve => {
      const sock = createConnection({ host: HUB2.host, port: HUB2.port });
      const done = (r: string | null): void => {
        sock.destroy();
        resolve(r);
      };
      sock.setTimeout(3000, () => done('connect timed out'));
      sock.once('error', err => done(err.message));
      sock.once('connect', () => done(null));
    });
    if (why) throw new Error(`needs hub2 (multi profile, ${HUB2.host}:${HUB2.port}): ${why}`);
    const oper = await createIrcOper(HUB);
    try {
      if (!(await linkPresentSettled(oper, HUB2.name))) {
        throw new Error(`needs hub2 (multi profile): ${HUB2.name} is not linked to the hub`);
      }
    } finally {
      oper.send('QUIT');
      oper.close();
    }
  }

  it("a leaf alias's PM to a hub primary reaches the target's hub2 alias once when the sender's primary is on hub2", async () => {
    await requireHub2();
    const s = await bed.session(HUB2, LEAF);
    const t = await bed.session(HUB, HUB2);
    const h = bed.track(await connectClient(HUB, 'w2t3f', []));
    const id = uniqueId();
    const text = `pm third ${id}`;
    const fence = `fence ${id}`;
    s.a.client.send(`PRIVMSG ${t.p.nick} :${text}`);
    // Once T's primary has it, the hub has queued its copy toward hub2. A
    // hub user's PM to T then reaches T's hub2 alias over the same link
    // after it, whichever source that copy had.
    await t.p.client.waitForParsedLine(privmsg(text), 5000);
    h.send(`PRIVMSG ${t.p.nick} :${fence}`);
    await t.a.client.waitForParsedLine(privmsg(fence), 5000);
    expect(count(t.a.client, text), "copies of the PM on the target's hub2 alias").toBe(1);
    expect(count(t.p.client, text), "copies of the PM on the target's primary").toBe(1);
  }, 120000);
});
