import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  SERVERS,
  type ServerConfig,
  connectClient,
  connectSlotClient,
  createIrcOper,
  ensureLinked,
  linkPresentSettled,
  fenceSlot,
  ownNick,
  LEAF_NAME,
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
      await ensureLinked(oper, LEAF_NAME);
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
      expect(await linkPresentSettled(oper, LEAF_NAME)).toBe(true);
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
      // Fence from the hub client: the hub-slot link is FIFO, so anything
      // the hub sent the slot for this TAGMSG is parsed before the fence.
      const before = await fenceSlot(hub, slotNick, since);

      expect(before.filter(l => / TM /.test(l))).toEqual([]);
    },
    30000,
  );
});

/**
 * With P10_MESSAGE_TAGS off no S2S tag region is built on any link, so
 * there is no `,C` segment to carry the client tags. TAGMSG then keeps
 * the body form `TM @<client tags> <target>` toward an IRCv3-aware next
 * hop -- what every sender used before `,C`, and what every receiver
 * still reads (`ms_tagmsg`'s `parv[1][0] == '@'` branch). The `,C` change
 * had sent a bare `TM <target>` there instead, which the receiver drops
 * ("No tags via either form"): typing indicators and reactions stopped
 * crossing servers, channel and DM, at the origin and on a relay.
 *
 * The relay legs go through the hub to `hub2` (nefarious3, a fork server
 * linked to the hub, reachable on 6669): the only third fork server on
 * the bed, since the stock slot never takes a TAGMSG.
 */
describe('TAGMSG keeps the body form when P10_MESSAGE_TAGS is off', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];
  const HUB2: ServerConfig = SERVERS.hub2;

  /** SET P10_MESSAGE_TAGS on `server` and read it back with GET. The bed's
   * confs set it TRUE while the compiled default is FALSE, so RESET would
   * leave it off: restore with SET TRUE. */
  async function setMessageTags(server: ServerConfig, value: 'TRUE' | 'FALSE'): Promise<string> {
    const oper = await createIrcOper(server);
    try {
      oper.send(`SET P10_MESSAGE_TAGS ${value}`);
      await sleep(300);
      oper.send('GET P10_MESSAGE_TAGS');
      const r = await oper.waitForParsedLine(
        x => x.command === '284' && /P10_MESSAGE_TAGS/.test(x.params[x.params.length - 1]),
        5000,
      );
      return r.params[r.params.length - 1];
    } finally {
      oper.send('QUIT');
      oper.close();
    }
  }

  beforeAll(async () => {
    for (const server of [PRIMARY_SERVER, SECONDARY_SERVER]) {
      expect(await setMessageTags(server, 'FALSE'), server.name).toMatch(/: FALSE$/);
    }
  }, 30_000);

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
    const restored: string[] = [];
    for (const server of [PRIMARY_SERVER, SECONDARY_SERVER]) {
      restored.push(`${server.name}: ${await setMessageTags(server, 'TRUE')}`);
    }
    // Loud on purpose: the bed must not be left with S2S tags off.
    for (const r of restored) expect(r).toMatch(/: TRUE$/);
  }, 30_000);

  it(
    'a channel TAGMSG from the leaf reaches a hub user (origin) and a hub2 user (relayed by the hub)',
    async () => {
      const chan = uniqueChannel('w1f2ch');
      const leaf = await connectClient(SECONDARY_SERVER, 'w1f2l', ['message-tags']);
      clients.push(leaf);
      const hub = await connectClient(PRIMARY_SERVER, 'w1f2h', ['message-tags']);
      clients.push(hub);
      const hub2 = await connectClient(HUB2, 'w1f2x', ['message-tags']);
      clients.push(hub2);
      for (const c of [leaf, hub, hub2]) c.send(`JOIN ${chan}`);
      for (const c of [leaf, hub, hub2]) await c.waitForJoin(chan);
      await sleep(1000);

      leaf.send(`@+typing=active TAGMSG ${chan}`);
      for (const [who, c] of [['hub', hub], ['hub2', hub2]] as const) {
        const m = await c.waitForParsedLine(
          x => x.command === 'TAGMSG' && x.params[0] === chan,
          5000,
        );
        expect(m.tags['+typing'], who).toBe('active');
      }
    },
    40000,
  );

  it(
    'a DM TAGMSG from the leaf reaches a hub user (origin) and a hub2 user (relayed by the hub)',
    async () => {
      const leaf = await connectClient(SECONDARY_SERVER, 'w1f2dl', ['message-tags']);
      clients.push(leaf);
      const hub = await connectClient(PRIMARY_SERVER, 'w1f2dh', ['message-tags']);
      clients.push(hub);
      const hub2 = await connectClient(HUB2, 'w1f2dx', ['message-tags']);
      clients.push(hub2);
      await sleep(500);

      for (const [who, c] of [['hub', hub], ['hub2', hub2]] as const) {
        const nick = ownNick(c);
        leaf.send(`@+draft/react=ok TAGMSG ${nick}`);
        const m = await c.waitForParsedLine(
          x => x.command === 'TAGMSG' && x.params[0] === nick,
          5000,
        );
        expect(m.tags['+draft/react'], who).toBe('ok');
      }
    },
    40000,
  );
});
