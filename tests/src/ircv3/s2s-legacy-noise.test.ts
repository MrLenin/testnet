import { describe, it, expect, afterAll } from 'vitest';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  createIrcOper,
  connectSlotClient,
  splitAndHeal,
  ensureLinked,
  fenceSlot,
  ownNick,
  LEAF_NAME,
  SLOT,
  parsedServerLines,
  waitParsedServerLines,
  uniqueNick,
} from '../helpers/index.js';
import { WebSocketTestClient } from '../helpers/websocket-client.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

// createWebSocketClient()'s module-level WS_PORT default (8443) is the
// bed's internal ircd websocket-ssl Port{} block, which docker-compose
// does not publish to the host -- only 9998 (ssl=yes; websocket=autodetect)
// is reachable here (see tests/src/ircv3/preauth-resource-limits.test.ts
// and tls-blocked-priority.test.ts for the same override; feedback note
// ws-test-client-gap). Construct the client with an explicit port instead
// of the brief's bare createWebSocketClient().
const WS_PORT = parseInt(
  process.env.WS_PORT ?? (process.env.IRC_HOST === 'localhost' ? '9998' : '8443'),
);

/**
 * S2S wire hygiene (W1 Task 7): GITSYNC, the fork-only MARK types
 * (SSLCLIEXP, WEBSOCKET) and the fork-only GITSYNC oper privilege stay
 * off a legacy (non-IRCv3-aware) server link.
 *
 * Before: `mo_gitsync`/`ms_gitsync` forwarded over the unconditional
 * `sendcmdto_one` path regardless of the next hop's awareness, so a
 * GITSYNC aimed at the stock slot reached it as a bare "GS" token the
 * slot doesn't know and silently drops; MARK SSLCLIEXP/WEBSOCKET rode
 * the unconditional `sendcmdto_serv_butone`, both live and in the
 * burst; and `client_sendtoserv_privs`/`ms_privs` broadcast the full
 * priv list -- including the fork-only GITSYNC priv -- to every link.
 * All noise, not breakage (the slot ignores what it can't parse), but
 * the design rule is that a legacy peer never receives what it does
 * not understand.
 *
 * After: `mo_gitsync` refuses a target whose next hop isn't
 * IRCv3-aware with 402; `ms_gitsync` drops such a forward and answers
 * the oper with the same 402 (a relayed GITSYNC from a leaf oper);
 * the SSLCLIEXP/WEBSOCKET MARK sends (live and burst) are gated on
 * IRCv3 awareness; and the PRIVS broadcast/relay paths send the full
 * list only to IRCv3-aware peers and a GITSYNC-stripped list to legacy
 * ones.
 */
describe('GITSYNC, fork MARKs and the GITSYNC privilege stay off legacy links (noise)', () => {
  const clients: RawSocketClient[] = [];

  afterAll(async () => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    // Leave the bed linked for whoever runs next, whether this run was
    // red or green or a splitAndHeal in the WebSocket case threw.
    try {
      const oper = await createIrcOper(PRIMARY_SERVER);
      await ensureLinked(oper, SLOT.name);
      await ensureLinked(oper, LEAF_NAME);
      oper.send('QUIT');
      oper.close();
    } catch {
      /* best-effort relink; nothing more to do if this fails */
    }
  }, 150_000);

  it(
    'GITSYNC aimed at the stock slot is refused with 402 and never sent',
    async () => {
      const since = new Date().toISOString();
      const slot = await connectSlotClient('gss');
      clients.push(slot);
      const op = await createIrcOper(PRIMARY_SERVER);
      clients.push(op);
      op.send(`GITSYNC ${SLOT.name} status`);
      const r = await op.waitForParsedLine(x => x.command === '402', 5000);
      expect(r.params[1]).toBe(SLOT.name);
      // Fence from the hub, where the GITSYNC was handled: the hub-slot
      // link is FIFO, so a GS sent toward the slot would precede it.
      const before = await fenceSlot(op, ownNick(slot), since);
      expect(before.filter(l => / GS /.test(l))).toEqual([]);
    },
    30000,
  );

  it(
    'GITSYNC from a leaf oper aimed at the stock slot is refused with 402 by the hub and never sent',
    async () => {
      // The leaf's own check passes (its next hop toward the slot is the
      // aware hub), so the hub's relay (ms_gitsync) is the hop that drops
      // the forward -- and must answer the oper, who otherwise hears
      // nothing at all.
      const since = new Date().toISOString();
      const slot = await connectSlotClient('gsls');
      clients.push(slot);
      const op = await createIrcOper(SECONDARY_SERVER);
      clients.push(op);
      op.send(`GITSYNC ${SLOT.name} status`);
      const r = await op.waitForParsedLine(x => x.command === '402', 5000);
      expect(r.params[1]).toBe(SLOT.name);
      expect(r.params[r.params.length - 1]).toMatch(/legacy link/);
      // Fence from the leaf, where the GITSYNC originated (leaf -> hub ->
      // slot is FIFO end to end).
      const before = await fenceSlot(op, ownNick(slot), since);
      expect(before.filter(l => / GS /.test(l))).toEqual([]);
    },
    30000,
  );

  it(
    'opering up on the hub and on the leaf never shows the slot the GITSYNC privilege',
    async () => {
      const since = new Date().toISOString();
      const operHub = await createIrcOper(PRIMARY_SERVER);
      const operLeaf = await createIrcOper(SECONDARY_SERVER);
      await sleep(1500);
      const privs = parsedServerLines(SLOT.container, since).filter(l => / PRIVS /.test(l));
      expect(privs.length).toBeGreaterThan(0);
      expect(privs.filter(l => /GITSYNC/.test(l))).toEqual([]);
      operHub.send('QUIT');
      operHub.close();
      operLeaf.send('QUIT');
      operLeaf.close();
    },
    30000,
  );

  it(
    "a WebSocket user's MARK WEBSOCKET reaches the leaf but not the slot, live and in a relink burst",
    async () => {
      const since = new Date().toISOString();
      const oper = await createIrcOper(PRIMARY_SERVER);
      clients.push(oper);
      const slot = await connectSlotClient('wss');
      clients.push(slot);
      const ws = new WebSocketTestClient(undefined, WS_PORT);
      await ws.connect();
      const wsNick = uniqueNick('wslegacy');
      const ok = await ws.register(wsNick);
      expect(ok).toBe(true);
      const mkWs = new RegExp(` MK ${wsNick} WEBSOCKET `);

      try {
        // Live: the leaf (aware) parses the MARK; the slot never does.
        const live = await waitParsedServerLines('nefarious2', since, ls =>
          ls.some(l => mkWs.test(l)),
        );
        expect(live.some(l => mkWs.test(l))).toBe(true);
        // The WebSocket user is on the hub: fence from the hub.
        const liveSlot = await fenceSlot(oper, ownNick(slot), since);
        expect(liveSlot.filter(l => / WEBSOCKET /.test(l))).toEqual([]);

        // Slot relink burst: still no WEBSOCKET MARK toward the slot.
        const since2 = new Date().toISOString();
        await splitAndHeal(oper, SLOT.name, async () => {});
        // A fresh slot client (one from before the split is only known to
        // the hub once the slot's own burst lands); the fence goes out
        // after the hub's burst toward the slot.
        const slot2 = await connectSlotClient('wss2');
        clients.push(slot2);
        const burstSlot = await fenceSlot(oper, ownNick(slot2), since2);
        expect(burstSlot.filter(l => / WEBSOCKET /.test(l))).toEqual([]);

        // Leaf relink burst: the gate keeps fork peers -- the leaf (aware)
        // must still get the WEBSOCKET MARK in the hub's burst.
        const since3 = new Date().toISOString();
        await splitAndHeal(oper, LEAF_NAME, async () => {});
        const burstLeaf = await waitParsedServerLines('nefarious2', since3, ls =>
          ls.some(l => mkWs.test(l)),
        );
        expect(
          burstLeaf.some(l => mkWs.test(l)),
          'the leaf parsed no MK WEBSOCKET in the relink burst',
        ).toBe(true);
      } finally {
        ws.disconnect();
      }
    },
    240000,
  );
});
