import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { createConnection } from 'node:net';
import {
  RawSocketClient,
  uniqueChannel,
  uniqueId,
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
  setP10MessageTags,
  restoreP10MessageTags,
  parsedServerLines,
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
 * override (`sendcmdto_set_s2s_client_tags`, consumed by the channel
 * sender -- `sendcmdto_serv_butone_v3` then, since W5 Task 13
 * `sendcmdto_channel_serv_butone_v3`, which builds the same lines but
 * sends them only toward IRCv3-aware links with a member of the channel
 * behind them) or route the DM through
 * `sendcmdto_one_tags_with_client`, so client tags ride `,C` -- always
 * the last tag-region segment, per Task 4 -- instead of the body; the
 * channel relay also restates the origin's msgid via
 * `sendcmdto_set_s2s_cptr`. A DM TAGMSG is now gated on
 * `IsIRCv3Aware(cli_from(acptr))` at both the origin and relay sites,
 * so a legacy next hop gets nothing instead of a body it can't frame.
 * Every channel case here has a member on the receiving server.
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
 * the bed, since the stock slot never takes a TAGMSG. They need the multi
 * profile and fail saying so when hub2 is not reachable.
 *
 * The body form has no tag region, so the whole line is cut at 510 bytes
 * (msgq_vmake), and the target is its LAST word: a client tag sized to
 * put the cut inside the target turned `#x-long` into `#x`, and the
 * receiver (`ms_tagmsg`, no membership check) delivered the tags to `#x`.
 * A body-form TAGMSG goes out only when its whole line fits; otherwise
 * the S2S copy is dropped.
 */
describe('TAGMSG keeps the body form when P10_MESSAGE_TAGS is off', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];
  const HUB2: ServerConfig = SERVERS.hub2;


  /** The relay legs need hub2 (nefarious3, 6669), which only the multi
   * profile runs: probe it first and fail saying so, rather than timing
   * out on a TAGMSG that had nowhere to go. */
  async function requireHub2(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection({ host: HUB2.host, port: HUB2.port });
      const fail = (why: string): void => {
        sock.destroy();
        reject(new Error(
          `needs the multi profile (nefarious3/hub2 on ${HUB2.host}:${HUB2.port}): ${why}`,
        ));
      };
      sock.setTimeout(3000, () => fail('connect timed out'));
      sock.once('error', err => fail(err.message));
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
    });
  }

  beforeAll(async () => {
    for (const server of [PRIMARY_SERVER, SECONDARY_SERVER]) {
      expect(await setP10MessageTags(server, 'FALSE'), server.name).toMatch(/: FALSE$/);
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
    // Each server restored on its own and retried until GET reads TRUE: a
    // failed hub restore must never leave the leaf at FALSE (or the other
    // way round). Loud on purpose (it throws): the bed must not be left
    // with S2S tags off (register row 424).
    await restoreP10MessageTags([PRIMARY_SERVER, SECONDARY_SERVER]);
  }, 90_000);

  it(
    'a channel TAGMSG from the leaf reaches a hub user (origin) and a hub2 user (relayed by the hub)',
    async () => {
      await requireHub2();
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
      await requireHub2();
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

  it(
    'a body-form TAGMSG whose 510-byte cut would land inside its target never reaches the channel the cut names',
    async () => {
      const short = uniqueChannel('w2p1');
      const long = `${short}-long-name`;
      const hub = await connectClient(PRIMARY_SERVER, 'w2p1h', ['message-tags']);
      clients.push(hub);
      const leafLong = await connectClient(SECONDARY_SERVER, 'w2p1l', ['message-tags']);
      clients.push(leafLong);
      const leafShort = await connectClient(SECONDARY_SERVER, 'w2p1s', ['message-tags']);
      clients.push(leafShort);
      hub.send(`JOIN ${long}`);
      leafLong.send(`JOIN ${long}`);
      leafShort.send(`JOIN ${short}`);
      await hub.waitForJoin(long);
      await leafLong.waitForJoin(long);
      await leafShort.waitForJoin(short);
      await sleep(1000);

      // Positive control: a small tag crosses in the body form.
      hub.send(`@+typing=active TAGMSG ${long}`);
      const ok = await leafLong.waitForParsedLine(
        x => x.command === 'TAGMSG' && x.params[0] === long,
        5000,
      );
      expect(ok.tags['+typing']).toBe('active');

      // The hub's S2S line is "<numeric> TM @<tags> <target>" with a
      // 5-byte user numeric. Size the tags so the line's first 510 bytes
      // end exactly at the short name: the cut drops "-long-name".
      const key = '+example.com/pad=';
      const tagLen = 510 - 5 - ' TM @'.length - ' '.length - short.length;
      const tags = key + 'p'.repeat(tagLen - key.length);
      expect(5 + ' TM @'.length + tags.length + 1 + short.length).toBe(510);
      hub.send(`@${tags} TAGMSG ${long}`);

      // Fence: the same hub client then DMs the short-channel member. The
      // hub handles that client's lines in order and the hub-leaf link is
      // FIFO, so a TAGMSG relayed toward #short arrives before the fence.
      const fence = `fence-${short}`;
      hub.send(`PRIVMSG ${ownNick(leafShort)} :${fence}`);
      await leafShort.waitForParsedLine(
        x => x.command === 'PRIVMSG' && x.params[1] === fence,
        5000,
      );
      const leaked = leafShort.allLines.filter(l => / TAGMSG /.test(l));
      expect(leaked, `${short} received a TAGMSG meant for ${long}`).toEqual([]);
    },
    40000,
  );

  it(
    'a body-form DM TAGMSG whose 510-byte cut would land inside the target numeric is not sent at all',
    async () => {
      const since = new Date().toISOString();
      const hub = await connectClient(PRIMARY_SERVER, 'w2m3h', ['message-tags']);
      clients.push(hub);
      const leaf = await connectClient(SECONDARY_SERVER, 'w2m3l', ['message-tags']);
      clients.push(leaf);
      const leafNick = ownNick(leaf);
      await sleep(500);

      // Positive control: a small tag crosses in the body form.
      hub.send(`@+typing=active TAGMSG ${leafNick}`);
      const ok = await leaf.waitForParsedLine(
        x => x.command === 'TAGMSG' && x.params[0] === leafNick,
        5000,
      );
      expect(ok.tags['+typing']).toBe('active');

      // The hub's S2S line is "<numeric> TM @<tags> <target numeric>",
      // both numerics 5 bytes. 512 bytes in all: a 510 cut would leave
      // 3 bytes of the target numeric.
      const key = '+example.com/dmpad=';
      const tagLen = 512 - 5 - ' TM @'.length - ' '.length - 5;
      const tags = key + 'd'.repeat(tagLen - key.length);
      expect(5 + ' TM @'.length + tags.length + 1 + 5).toBe(512);
      hub.send(`@${tags} TAGMSG ${leafNick}`);

      // Fence: a DM from the same hub client (its lines are handled in
      // order, and the hub-leaf link is FIFO).
      const fence = `fence-${uniqueId()}`;
      hub.send(`PRIVMSG ${leafNick} :${fence}`);
      await leaf.waitForParsedLine(
        x => x.command === 'PRIVMSG' && x.params[1] === fence,
        5000,
      );
      const parsed = parsedServerLines('nefarious2', since);
      const upTo = parsed.findIndex(l => l.includes(fence));
      expect(upTo, 'the leaf never parsed the fence').toBeGreaterThanOrEqual(0);
      expect(
        parsed.slice(0, upTo).filter(l => /example\.com\/dmpad/.test(l)),
        'the over-long body-form DM TAGMSG crossed the link (cut or whole)',
      ).toEqual([]);
      expect(
        leaf.allLines.filter(l => /example\.com\/dmpad/.test(l)),
        'the leaf user received the over-long TAGMSG',
      ).toEqual([]);
    },
    40000,
  );
});
