import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  connectSlotClient,
  createIrcOper,
  ownNick,
  LEAF_NAME,
} from '../helpers/index.js';

/**
 * S2S tag overrides end with the event that armed them (audit 0.4b).
 *
 * `relay_channel_message` arms the S2S msgid/time override
 * (`sendcmdto_set_s2s_tags`) so the channel relay carries the msgid the
 * origin stores. The channel senders (`sendcmdto_channel_butone` and its
 * `_with_client_tags` twin) read that override but never cleared it, so
 * it outlived its message:
 *
 * - The next server-bound `sendcmdto_one` -- any token: a QUIT relay, a
 *   forwarded command, even a PING -- took its fast path and went out
 *   stamped with that message's msgid and time. A QUIT from a hub user
 *   right after a channel message reached the leaf wearing the message's
 *   msgid.
 * - A legacy user's channel message is minted into its link's stash with
 *   no time; the channel sender then fell back to the leftover override
 *   for the time, so the leaf showed it at the time of the hub's previous
 *   channel message.
 *
 * Now the channel senders consume the override once their tagged prefix
 * is built, every parsed line ends with every S2S override cleared, and a
 * link-stash mint stamps the stash with its own mint time.
 *
 * Red-baseline note: the hub relays a QUIT to its downlinks in the order
 * of its down list (most recently linked first), and ANY server-bound
 * send consumed the leaked override. Case 1 shows it at the leaf only
 * while the leaf is the first downlink (relinked last, as relink.py and
 * the split/heal suites leave it), so it checks that first with MAP,
 * which walks the same list in the same order, and fails loudly rather
 * than pass without discriminating. Case 2 shows it only while no
 * unrelated server-bound send ran in the 1.5 s gap.
 */
describe('S2S tag overrides end with their event (audit 0.4b)', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];

  /** The first message in a channel makes the hub advertise that the
   * channel now has history (`CH A`, a server broadcast that clears
   * every S2S override), which hid the leak. Send one first. */
  async function warmUp(from: RawSocketClient, to: RawSocketClient, chan: string): Promise<void> {
    from.send(`PRIVMSG ${chan} :warm up`);
    await to.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'warm up', 5000);
  }

  /** The hub's first downlink, read from MAP: dump_map walks the hub's
   * down list in order -- the list exit_client walks to relay a QUIT.
   * Its depth-1 entries are the trailing params starting "|-" or "`-"
   * (a "*" or "!" marks a server still bursting). */
  async function hubFirstDownlink(): Promise<string> {
    const oper = await createIrcOper(PRIMARY_SERVER);
    try {
      oper.send('MAP');
      await oper.waitForParsedLine(m => m.command === '017', 5000);
      for (const line of oper.allLines) {
        const m = / 015 \S+ :[|`]-[*!]?(\S+)/.exec(line);
        if (m) return m[1];
      }
      throw new Error('MAP listed no downlink of the hub');
    } finally {
      oper.send('QUIT');
      oper.close();
    }
  }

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

  it(
    'a QUIT relayed right after a channel message carries its own msgid',
    async () => {
      expect(
        await hubFirstDownlink(),
        'the leaf must be the hub\'s first downlink for this test to discriminate (relink it last)',
      ).toBe(LEAF_NAME);
      const chan = uniqueChannel('w2t1q');
      const a = await connectClient(PRIMARY_SERVER, 'w2t1a', []);
      clients.push(a);
      const b = await connectClient(PRIMARY_SERVER, 'w2t1b', []);
      clients.push(b);
      const o = await connectClient(SECONDARY_SERVER, 'w2t1o', ['message-tags']);
      clients.push(o);
      const bNick = ownNick(b);
      for (const c of [a, b, o]) c.send(`JOIN ${chan}`);
      for (const c of [a, b, o]) await c.waitForJoin(chan);
      await sleep(1000);
      await warmUp(a, o, chan);

      a.send(`PRIVMSG ${chan} :before quit`);
      const x = await o.waitForParsedLine(
        m => m.command === 'PRIVMSG' && m.params[1] === 'before quit',
        5000,
      );
      expect(x.tags.msgid, 'the channel message carried no msgid').toBeTruthy();

      b.send('QUIT :bye');
      const q = await o.waitForParsedLine(
        m => m.command === 'QUIT' && m.source?.nick === bNick,
        5000,
      );
      expect(q.tags.msgid, 'the QUIT carried no msgid').toBeTruthy();
      expect(q.tags.msgid).not.toBe(x.tags.msgid);
    },
    30000,
  );

  it(
    "a legacy user's channel message reaches the leaf with its own time",
    async () => {
      const chan = uniqueChannel('w2t1t');
      const a = await connectClient(PRIMARY_SERVER, 'w2t1h', []);
      clients.push(a);
      const o = await connectClient(SECONDARY_SERVER, 'w2t1r', ['message-tags', 'server-time']);
      clients.push(o);
      const l = await connectSlotClient('w2t1l');
      clients.push(l);
      for (const c of [a, o, l]) c.send(`JOIN ${chan}`);
      for (const c of [a, o, l]) await c.waitForJoin(chan);
      await sleep(1000);
      await warmUp(a, o, chan);

      a.send(`PRIVMSG ${chan} :hub first`);
      const h = await o.waitForParsedLine(
        m => m.command === 'PRIVMSG' && m.params[1] === 'hub first',
        5000,
      );
      await sleep(1500);

      const sentAt = Date.now();
      l.send(`PRIVMSG ${chan} :slot second`);
      const s = await o.waitForParsedLine(
        m => m.command === 'PRIVMSG' && m.params[1] === 'slot second',
        5000,
      );
      expect(s.tags.msgid, 'the slot message carried no msgid').toBeTruthy();
      expect(s.tags.msgid).not.toBe(h.tags.msgid);
      const at = Date.parse(s.tags.time);
      expect(
        Math.abs(at - sentAt),
        `@time ${s.tags.time} is ${at - sentAt} ms from the send (the hub message's time is ${h.tags.time})`,
      ).toBeLessThan(1000);
    },
    30000,
  );
});
