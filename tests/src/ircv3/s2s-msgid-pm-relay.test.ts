import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  RawSocketClient,
  type IRCMessage,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  uniqueId,
  connectClient,
  connectSlotClient,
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
 *
 * Topology (the prod graph): hub = F1 (6667), leaf = F2 (6668), stock slot
 * = L (6671, legacy, X3 behind it).
 *
 * The "exactly one copy" cases are fenced, not timed: after the PM under
 * test the same sender sends a uniquely marked line that travels the same
 * links after it, and the count is taken once that line has arrived. A
 * server link is FIFO, so any duplicate is already in the buffer by then.
 */
describe("PM relays and alias forwards carry the event's msgid and time (audit 0.4c)", () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const caps = ['message-tags', 'server-time'];
  const clients: RawSocketClient[] = [];
  const primaries: RawSocketClient[] = [];
  const accounts: { account: string; password: string; fromPool: boolean }[] = [];

  const LEAF = { host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port };

  async function account(): Promise<{ account: string; password: string }> {
    const acc = await getTestAccount();
    accounts.push(acc);
    return acc;
  }

  /** A session: primary `where` (with hold on), alias `aliasWhere`. */
  async function session(
    where: { host?: string; port?: number },
    aliasWhere: { host?: string; port?: number },
  ): Promise<{ p: BouncerClientResult; a: BouncerClientResult }> {
    const acc = await account();
    const p = await createSaslBouncerClient(acc.account, acc.password, { ...where, extraCaps: caps });
    clients.push(p.client);
    primaries.push(p.client);
    expect(await bouncerEnableHold(p.client), 'hold could not be enabled').toBe(true);
    const a = await createSaslBouncerClient(acc.account, acc.password, { ...aliasWhere, extraCaps: caps });
    clients.push(a.client);
    expect(a.nick, 'the second connection did not attach to the session').toBe(p.nick);
    await sleep(1500);   // BX C reaches the other server
    return { p, a };
  }

  const privmsg = (text: string) => (m: IRCMessage): boolean =>
    m.command === 'PRIVMSG' && m.params[1] === text;

  const count = (c: RawSocketClient, text: string): number =>
    c.allParsedLines.filter(privmsg(text)).length;

  beforeEach(() => {
    clients.length = 0;
    primaries.length = 0;
    accounts.length = 0;
  });

  afterEach(async () => {
    for (const p of primaries) {
      try {
        await bouncerDisableHold(p);
      } catch {
        /* best effort */
      }
    }
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    for (const acc of accounts) {
      if (acc.fromPool) releaseTestAccount(acc.account);
    }
  });

  it('a PM from the slot to a session with its primary on the leaf and an alias on the hub has one msgid on both', async () => {
    const { p, a } = await session(LEAF, {});
    const l = await connectSlotClient('w2t3l');
    clients.push(l);
    const text = `pm one ${uniqueId()}`;
    l.send(`PRIVMSG ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(privmsg(text), 5000);
    const onA = await a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
    expect(onA.tags.time).toBe(onP.tags.time);
  }, 90000);

  it('a PM from the slot to a session with its primary on the hub and an alias on the leaf has one msgid on both', async () => {
    const { p, a } = await session({}, LEAF);
    const l = await connectSlotClient('w2t3m');
    clients.push(l);
    const text = `pm two ${uniqueId()}`;
    l.send(`PRIVMSG ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(privmsg(text), 5000);
    const onA = await a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
    expect(onA.tags.time).toBe(onP.tags.time);
  }, 90000);

  it("a hub user's PM to a hub primary with a leaf alias has one msgid on both", async () => {
    const { p, a } = await session({}, LEAF);
    const h = await connectClient(PRIMARY_SERVER, 'w2t3h', []);
    clients.push(h);
    const text = `pm three ${uniqueId()}`;
    h.send(`PRIVMSG ${p.nick} :${text}`);
    const onP = await p.client.waitForParsedLine(privmsg(text), 5000);
    const onA = await a.client.waitForParsedLine(privmsg(text), 5000);
    expect(onP.tags.msgid, 'the primary got no msgid').toBeTruthy();
    expect(onA.tags.msgid).toBe(onP.tags.msgid);
  }, 90000);

  it('a PM from the slot to a session whose primary and alias are both on the leaf reaches the alias once', async () => {
    // The hub relays the PM to the primary and also forwarded it to the
    // alias over the same link, while the leaf forwards to its local alias.
    const { p, a } = await session(LEAF, LEAF);
    const l = await connectSlotClient('w2t3d');
    clients.push(l);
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
    const s = await session({}, LEAF);
    const t = await session({}, LEAF);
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
