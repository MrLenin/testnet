import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  X3Client,
  type IRCMessage,
  uniqueChannel,
  uniqueId,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  ownNick,
  createOperClient,
} from '../helpers/index.js';

/**
 * A remote nick change takes its link's tags only from its own line
 * (audit 0.4a, SVSNICK).
 *
 * `set_nick_name` restates a remote nick change under the msgid and time
 * the NICK line carried, read from `cptr`'s S2S stash. That is right for
 * a NICK, where `cptr` is the link the line arrived on. But SVSNICK is
 * applied by every server, and `ms_svsnick` calls
 * `set_nick_name(target, target, ...)`: `cptr` is the target user, whose
 * stash is its OWN link's -- the last line that link sent, another event.
 *
 * Prod shape: services (X3) sit behind the stock slot. OpServ SVSNICKs a
 * user on the leaf; the line reaches the hub from the slot, and the hub
 * stamped the NICK -- live, in its stored rows and on its relay -- with
 * the msgid and time of the leaf user's previous message. The stored
 * NICK row then carried the message's msgid at the message's time.
 *
 * Now the hub takes the stash only while the target's link is the one
 * whose line is being handled, and mints otherwise.
 *
 * Red-baseline note: the leaf's `CH A` after a channel's first stored
 * message replaces the message in the hub's stash, so the leaf user
 * warms the channel up first. The oper is connected to the hub before
 * the message so nothing else arrives from the leaf in between.
 */
describe('a remote nick change takes its link\'s tags only from its own line (audit 0.4a)', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: (RawSocketClient | X3Client)[] = [];

  afterEach(() => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
  });

  /** One CHATHISTORY LATEST page: the rows inside its batch. */
  async function latest(c: RawSocketClient, chan: string): Promise<IRCMessage[]> {
    c.send(`CHATHISTORY LATEST ${chan} * 50`);
    const open = await c.waitForParsedLine(
      m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === 'chathistory',
      8000,
    );
    const ref = open.params[0].slice(1);
    const rows: IRCMessage[] = [];
    for (;;) {
      const m = await c.waitForParsedLine(
        x => (x.command === 'BATCH' && x.params[0] === `-${ref}`) || x.tags.batch === ref,
        8000,
      );
      if (m.command === 'BATCH') return rows;
      rows.push(m);
    }
  }

  it("an SVSNICK of a leaf user reaches a hub observer under its own msgid, not the user's last message's", async () => {
    const chan = uniqueChannel('w2sv');
    const u = await connectClient(SECONDARY_SERVER, 'w2svu', []);
    clients.push(u);
    const obs = await connectClient(PRIMARY_SERVER, 'w2svo', [
      'message-tags', 'batch', 'server-time', 'draft/chathistory', 'draft/event-playback',
    ]);
    clients.push(obs);
    const oper = await createOperClient();
    clients.push(oper);
    const uNick = ownNick(u);
    const newNick = `w2sn${uniqueId().slice(0, 6)}`;

    for (const c of [u, obs]) c.send(`JOIN ${chan}`);
    for (const c of [u, obs]) await c.waitForJoin(chan);
    await sleep(1000);

    u.send(`PRIVMSG ${chan} :warm up`);
    await obs.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'warm up', 5000);
    await sleep(500);

    const marker = `before svsnick ${uniqueId()}`;
    u.send(`PRIVMSG ${chan} :${marker}`);
    const msg = await obs.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === marker, 5000);
    expect(msg.tags.msgid, 'the message carried no msgid').toBeTruthy();
    await sleep(300);

    // OpServ (O3 on the bed) sends "<x3> SN <target numeric> <nick> <ts>"
    // through the slot; no reply on success.
    oper.send(`PRIVMSG O3 :SVSNICK ${uNick} ${newNick}`);
    const nick = await obs.waitForParsedLine(m => m.command === 'NICK' && m.params[0] === newNick, 10000);
    await sleep(500);
    obs.clearRawBuffer();
    const rows = await latest(obs, chan);

    expect(nick.source?.nick, 'the NICK came from someone else').toBe(uNick);
    expect(nick.tags.msgid, 'the NICK carried no msgid').toBeTruthy();
    expect(nick.tags.msgid).not.toBe(msg.tags.msgid);

    // The hub's stored rows: the message keeps its own row, and no NICK
    // row shares its msgid.
    const kept = rows.find(r => r.command === 'PRIVMSG' && r.params[1] === marker);
    expect(kept, `the hub's history lost "${marker}": ${rows.map(r => r.raw).join(' | ')}`).toBeTruthy();
    expect(kept!.tags.msgid).toBe(msg.tags.msgid);
    const nickRows = rows.filter(r => r.command === 'NICK');
    for (const r of nickRows) expect(r.tags.msgid, `a NICK row reuses the message's msgid: ${r.raw}`).not.toBe(msg.tags.msgid);
  }, 60000);

  it("a leaf user's own NICK keeps the leaf's msgid on the hub", async () => {
    // The ordinary remote NICK: ms_nick passes the link the line arrived
    // on, so the hub still restates the NICK line's own msgid.
    const chan = uniqueChannel('w2sn');
    const u = await connectClient(SECONDARY_SERVER, 'w2snu', []);
    clients.push(u);
    const leafObs = await connectClient(SECONDARY_SERVER, 'w2snl', ['message-tags']);
    clients.push(leafObs);
    const hubObs = await connectClient(PRIMARY_SERVER, 'w2snh', ['message-tags']);
    clients.push(hubObs);
    const newNick = `w2sm${uniqueId().slice(0, 6)}`;

    for (const c of [u, leafObs, hubObs]) c.send(`JOIN ${chan}`);
    for (const c of [u, leafObs, hubObs]) await c.waitForJoin(chan);
    await sleep(1000);

    u.send(`NICK ${newNick}`);
    const atLeaf = await leafObs.waitForParsedLine(m => m.command === 'NICK' && m.params[0] === newNick, 5000);
    const atHub = await hubObs.waitForParsedLine(m => m.command === 'NICK' && m.params[0] === newNick, 5000);
    expect(atLeaf.tags.msgid, 'the leaf NICK carried no msgid').toBeTruthy();
    expect(atHub.tags.msgid).toBe(atLeaf.tags.msgid);
  }, 30000);
});
