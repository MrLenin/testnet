import { describe, it, expect, afterAll } from 'vitest';
import {
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  createIrcOper,
  splitAndHeal,
  linkPresent,
  SLOT,
  parsedServerLines,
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
 * IRCv3-aware with 402; `ms_gitsync` drops such a forward silently;
 * the SSLCLIEXP/WEBSOCKET MARK sends (live and burst) are gated on
 * IRCv3 awareness; and the PRIVS broadcast/relay paths send the full
 * list only to IRCv3-aware peers and a GITSYNC-stripped list to legacy
 * ones.
 */
describe('GITSYNC, fork MARKs and the GITSYNC privilege stay off legacy links (noise)', () => {
  afterAll(async () => {
    // Leave the bed linked for whoever runs next, whether this run was
    // red or green or the WebSocket case's splitAndHeal threw.
    try {
      const oper = await createIrcOper(PRIMARY_SERVER);
      if (!(await linkPresent(oper, SLOT.name))) {
        oper.send(`CONNECT ${SLOT.name}`);
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          if (await linkPresent(oper, SLOT.name, 3000)) break;
        }
      }
      oper.send('QUIT');
      oper.close();
    } catch {
      /* best-effort relink; nothing more to do if this fails */
    }
  }, 90_000);

  it(
    'GITSYNC aimed at the stock slot is refused with 402 and never sent',
    async () => {
      const since = new Date().toISOString();
      const op = await createIrcOper(PRIMARY_SERVER);
      op.send(`GITSYNC ${SLOT.name} status`);
      const r = await op.waitForParsedLine(x => x.command === '402', 5000);
      expect(r.params[1]).toBe(SLOT.name);
      await sleep(1000);
      expect(parsedServerLines(SLOT.container, since).filter(l => / GS /.test(l))).toEqual([]);
      op.send('QUIT');
      op.close();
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
      const ws = new WebSocketTestClient(undefined, WS_PORT);
      await ws.connect();
      const ok = await ws.register(uniqueNick('wslegacy'));
      expect(ok).toBe(true);
      await sleep(1500);

      expect(
        parsedServerLines('nefarious2', since).some(l => / MK \S+ WEBSOCKET /.test(l)),
      ).toBe(true);
      expect(parsedServerLines(SLOT.container, since).filter(l => / WEBSOCKET /.test(l))).toEqual(
        [],
      );

      const since2 = new Date().toISOString();
      const oper = await createIrcOper(PRIMARY_SERVER);
      await splitAndHeal(oper, SLOT.name, async () => {});
      expect(parsedServerLines(SLOT.container, since2).filter(l => / WEBSOCKET /.test(l))).toEqual(
        [],
      );

      oper.send('QUIT');
      oper.close();
      ws.disconnect();
    },
    120000,
  );
});
