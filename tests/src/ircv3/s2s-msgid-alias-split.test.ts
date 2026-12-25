import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  SECONDARY_SERVER,
  connectClient,
  ownNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  getTestAccount,
  releaseTestAccount,
} from '../helpers/index.js';

/**
 * A link's saved tags count only while its line is handled; a local mint
 * wins (audit 0.4a).
 *
 * Each server link keeps the tags of the last line parsed off it (its
 * "stash": msgid, time, ,S). The stash is cleared only when the NEXT line
 * from that link is parsed, so outside its own line it holds whatever that
 * link sent last. `format_s2s_tags_with_client` preferred that stash over an
 * armed override whenever the tag source was a link:
 *
 * - The primary P is on the leaf, its alias A on the hub. When A speaks in
 *   a channel, `relay_channel_message` mints the message's msgid and arms it
 *   as the S2S override, then sends as P (the remote primary), so the
 *   channel sender takes the leaf link as the tag source -- and the leaf
 *   link's stash still held P's previous line. A's message reached the
 *   leaf under the msgid of P's message, not the one A's echo carries.
 * - A channel TAGMSG from A goes out through `sendcmdto_serv_butone_v3`
 *   (since W5 Task 13 `sendcmdto_channel_serv_butone_v3`, which builds
 *   its lines the same way and sends them only toward links with a
 *   member behind them -- the leaf has P and O) with the same tag source
 *   and leaked the same way.
 *
 * Now an armed override wins, a link's stash is read only while that
 * link's line is being handled (`packet.c` marks the inbound link around
 * `parse_server`), and otherwise the event is minted fresh.
 *
 * The DM case pins `sendcmdto_one_tags_with_client` (DM TAGMSG and
 * multiline), which takes its tag source only from `s2s_cptr_override`.
 * The local-origin DM paths never arm that with a link, so this case was
 * already green before the change; it guards the precedence there.
 *
 * Red-baseline note: the first message stored in a channel makes the
 * storing server broadcast `CH A` (a channel-has-history notice), which
 * the leaf sends right after P's first message; the hub then holds that
 * untagged line, not P's, in the leaf link's stash, and the leak is
 * invisible. So P warms the channel up first.
 */
describe("a link's saved tags count only while its line is handled (audit 0.4a)", () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];
  let primary: RawSocketClient | null = null;
  let acc: { account: string; password: string; fromPool: boolean };
  let chan: string;

  /** P's first message in the channel, seen by the observer, so the
   * leaf's CH A is out of the way before the line under test. */
  async function warmUp(from: RawSocketClient, to: RawSocketClient): Promise<void> {
    from.send(`PRIVMSG ${chan} :warm up`);
    await to.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'warm up', 5000);
    await sleep(500);
  }

  beforeEach(async () => {
    acc = await getTestAccount();
    chan = uniqueChannel('w2t2');
  });

  afterEach(async () => {
    if (primary) {
      try {
        await bouncerDisableHold(primary);
      } catch {
        /* best effort */
      }
      primary = null;
    }
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    if (acc?.fromPool) releaseTestAccount(acc.account);
  });

  it("an alias's channel message and TAGMSG carry the hub's own msgid, not the leaf's previous one", async () => {
    const caps = ['message-tags', 'echo-message'];
    const p = await createSaslBouncerClient(acc.account, acc.password, { host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port, extraCaps: caps });
    clients.push(p.client);
    primary = p.client;
    await bouncerEnableHold(p.client); p.client.send(`JOIN ${chan}`); await p.client.waitForJoin(chan);
    const o = await connectClient(SECONDARY_SERVER, 'a4o', ['message-tags']); o.send(`JOIN ${chan}`); await o.waitForJoin(chan);
    clients.push(o);
    const a = await createSaslBouncerClient(acc.account, acc.password, { extraCaps: caps });   // hub: attaches as alias
    clients.push(a.client);
    await sleep(1500);
    await warmUp(p.client, o);
    p.client.send(`PRIVMSG ${chan} :one`);
    const one = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'one', 5000);
    expect(one.tags.msgid, "P's message carried no msgid").toBeTruthy();
    await sleep(300);
    a.client.send(`PRIVMSG ${chan} :two`);
    const echo = await a.client.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'two', 5000);
    const two = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'two', 5000);
    expect(echo.tags.msgid, "A's echo carried no msgid").toBeTruthy();
    expect(two.tags.msgid).not.toBe(one.tags.msgid);
    expect(two.tags.msgid).toBe(echo.tags.msgid);
    p.client.send(`PRIVMSG ${chan} :three`);                                                  // serv_butone_v3 path
    const three = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'three', 5000);
    expect(three.tags.msgid, "P's message carried no msgid").toBeTruthy();
    await sleep(300);
    a.client.send(`@+draft/react=x TAGMSG ${chan}`);
    const tmEcho = await a.client.waitForParsedLine(m => m.command === 'TAGMSG' && m.params[0] === chan, 5000);
    const tm = await o.waitForParsedLine(m => m.command === 'TAGMSG' && m.params[0] === chan, 5000);
    expect(tm.tags.msgid, 'the TAGMSG carried no msgid').toBeTruthy();
    expect(tm.tags.msgid).not.toBe(three.tags.msgid);
    expect(tm.tags.msgid).toBe(tmEcho.tags.msgid);
  }, 90000);

  it("an alias's DM TAGMSG to a leaf user carries the hub's own msgid, not the leaf's previous one", async () => {
    const caps = ['message-tags', 'echo-message'];
    const p = await createSaslBouncerClient(acc.account, acc.password, { host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port, extraCaps: caps });
    clients.push(p.client);
    primary = p.client;
    await bouncerEnableHold(p.client); p.client.send(`JOIN ${chan}`); await p.client.waitForJoin(chan);
    const o = await connectClient(SECONDARY_SERVER, 'a4d', ['message-tags']); o.send(`JOIN ${chan}`); await o.waitForJoin(chan);
    clients.push(o);
    const oNick = ownNick(o);
    const a = await createSaslBouncerClient(acc.account, acc.password, { extraCaps: caps });   // hub: attaches as alias
    clients.push(a.client);
    await sleep(1500);
    await warmUp(p.client, o);
    p.client.send(`PRIVMSG ${chan} :one`);
    const one = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'one', 5000);
    expect(one.tags.msgid, "P's message carried no msgid").toBeTruthy();
    await sleep(300);
    a.client.send(`@+draft/react=y TAGMSG ${oNick}`);
    const echo = await a.client.waitForParsedLine(m => m.command === 'TAGMSG' && m.params[0] === oNick, 5000);
    const dm = await o.waitForParsedLine(m => m.command === 'TAGMSG' && m.params[0] === oNick, 5000);
    expect(echo.tags.msgid, "A's echo carried no msgid").toBeTruthy();
    expect(dm.tags.msgid).not.toBe(one.tags.msgid);
    expect(dm.tags.msgid).toBe(echo.tags.msgid);
  }, 90000);
});
