import { describe, it, expect, afterAll } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  connectSlotClient,
  createIrcOper,
  linkPresent,
  LEAF_NAME,
  SLOT,
  parsedServerLines,
} from '../helpers/index.js';

/**
 * S2S wire hygiene, audit 0.1 (W1 Task 6): TAGMSG's client-only tags
 * ride the compact `,C` tag-region segment instead of the message
 * body, and a DM TAGMSG goes only toward an IRCv3-aware next hop.
 *
 * Before: every S2S TAGMSG -- channel and DM, origin (m_tagmsg) and
 * relay (ms_tagmsg) -- put the client-only tags in the body as
 * `@<tags> <target>`. A large client tag (a 3000-byte one is within
 * the 4094-byte IRCv3 client-tag maximum) pushed that body past the
 * receiving fork server's 512-byte cap, and the receiver dropped the
 * whole link ("Excess Flood: S2S body exceeds 512", `s_bsd.c`). The
 * channel relay also always sent untagged, losing the msgid. A DM
 * TAGMSG went toward every next hop unconditionally, including a
 * legacy peer that has no TAGMSG handler at all.
 *
 * After: the channel/DM origin and relay sites arm the new `,C`
 * override (`sendcmdto_set_s2s_client_tags`, consumed by
 * `sendcmdto_serv_butone_v3`) or route the DM through
 * `sendcmdto_one_tags_with_client`, so client tags ride `,C` -- always
 * the last tag-region segment, per Task 4 -- instead of the body; the
 * channel relay also restates the origin's msgid via
 * `sendcmdto_set_s2s_cptr`. A DM TAGMSG is now gated on
 * `IsIRCv3Aware(cli_from(acptr))` at both the origin and relay sites,
 * so a legacy next hop gets nothing instead of a body it can't frame.
 */
describe("TAGMSG client tags ride ,C; a DM TAGMSG only reaches an IRCv3-aware next hop (audit 0.1)", () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];
  const big = 'b'.repeat(3000);

  /** Read a RawSocketClient's own nick back off its 001 welcome line.
   * RawSocketClient.register() never stores the nick on the instance
   * (confirmed against the current helper -- same finding as W1 Task 5's
   * remote-DM case), so every site that needs "my own nick" after
   * connecting reads it back out of allLines instead. */
  function ownNick(client: RawSocketClient): string {
    const welcome = client.allLines.map(l => / 001 (\S+) /.exec(l)).find(m => m);
    if (!welcome) throw new Error('client saw no 001');
    return welcome[1];
  }

  afterAll(async () => {
    for (const client of clients) {
      try {
        client.send('QUIT');
        client.close();
      } catch {
        /* ignore */
      }
    }
    clients.length = 0;

    // Case 1 sends an over-the-cap S2S body toward the hub-leaf link
    // before the fix lands (red baseline), which drops the link
    // outright. Leave the bed in a good state for whoever runs next,
    // whether this run was red or green.
    try {
      const oper = await createIrcOper(PRIMARY_SERVER);
      if (!(await linkPresent(oper, LEAF_NAME))) {
        oper.send(`CONNECT ${LEAF_NAME}`);
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          if (await linkPresent(oper, LEAF_NAME, 3000)) break;
        }
      }
      oper.send('QUIT');
      oper.close();
    } catch {
      /* best-effort relink; nothing more to do if this fails */
    }
  }, 90_000);

  it(
    'a channel TAGMSG with a 3000-byte client tag crosses leaf to hub and the link stays',
    async () => {
      const oper = await createIrcOper(PRIMARY_SERVER);
      clients.push(oper);
      const chan = uniqueChannel('w1t6ct');
      const hub = await connectClient(PRIMARY_SERVER, 'w1t6h', ['message-tags']);
      clients.push(hub);
      const leaf = await connectClient(SECONDARY_SERVER, 'w1t6l', ['message-tags']);
      clients.push(leaf);
      hub.send(`JOIN ${chan}`);
      leaf.send(`JOIN ${chan}`);
      await hub.waitForJoin(chan);
      await leaf.waitForJoin(chan);
      await sleep(1000);

      leaf.send(`@+example.com/big=${big} TAGMSG ${chan}`);
      const m = await hub.waitForParsedLine(
        x => x.command === 'TAGMSG' && x.params[0] === chan,
        5000,
      );
      expect(m.tags['+example.com/big']).toBe(big);
      expect(await linkPresent(oper, LEAF_NAME)).toBe(true);
    },
    30000,
  );

  it(
    'a DM TAGMSG with a 3000-byte client tag reaches a hub user',
    async () => {
      const hub = await connectClient(PRIMARY_SERVER, 'w1t6dh', ['message-tags']);
      clients.push(hub);
      const leaf = await connectClient(SECONDARY_SERVER, 'w1t6dl', ['message-tags']);
      clients.push(leaf);
      const hubNick = ownNick(hub);
      await sleep(500);

      leaf.send(`@+example.com/big=${big} TAGMSG ${hubNick}`);
      const m = await hub.waitForParsedLine(
        x => x.command === 'TAGMSG' && x.params[0] === hubNick,
        5000,
      );
      expect(m.tags['+example.com/big']).toBe(big);
    },
    30000,
  );

  it(
    'a DM TAGMSG toward a stock-slot user never reaches the slot',
    async () => {
      const since = new Date().toISOString();
      const hub = await connectClient(PRIMARY_SERVER, 'w1t6sh', ['message-tags']);
      clients.push(hub);
      const slot = await connectSlotClient('w1t6s');
      clients.push(slot);
      const slotNick = ownNick(slot);
      await sleep(500);

      hub.send(`@+typing=active TAGMSG ${slotNick}`);
      await sleep(1500);

      expect(parsedServerLines(SLOT.container, since).filter(l => / TM /.test(l))).toEqual([]);
    },
    30000,
  );
});
