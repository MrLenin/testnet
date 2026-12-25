import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createClientOnServer,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  type ServerConfig,
  createBouncerClient,
  createSaslBouncerClient,
  bouncerDisableHold,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  connectClient,
  connectSlotClient,
  fenceSlot,
  ownNick,
  parsedServerLines,
  SLOT,
} from '../helpers/index.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * Like connectClient() (s2s-wire.ts), but returns the nick it actually
 * registered with -- connectClient() mints its own uniqueNick() internally
 * and doesn't hand it back, and these tests need to WHOIS the client by
 * name afterwards.
 */
async function connectNamedClient(
  server: ServerConfig,
  nickPrefix: string,
  caps: string[],
): Promise<{ client: RawSocketClient; nick: string }> {
  const client = await createClientOnServer(server);
  await client.capLs();
  if (caps.length > 0) await client.capReq(caps);
  client.capEnd();
  const nick = uniqueNick(nickPrefix);
  client.register(nick);
  await client.waitForNumeric('001');
  await sleep(300);
  return { client, nick };
}

/**
 * W1 Task 8: `AWAY *` (draft/pre-away "away, no message") reaches a
 * legacy (non-IRCv3-aware) server as the configured word
 * (FEAT_AWAY_STAR_MSG, "Away" on F1) instead of the literal star, and
 * `sendcmdto_legacy_serv_butone` -- the legacy-only sender -- never
 * builds a tagged line.
 *
 * "An away message of * should be treated as though the connection did
 * not exist at all": an IRCv3-aware peer keeps the star verbatim and does
 * its own per-viewer substitution (away_text_for); the stock slot L has
 * no such layer, stores and shows away text as-is, so the substitution
 * has to happen at the fork edge (away_send_to_servers, ircd/m_away.c).
 *
 * Before the fix: the star rode the wire unchanged to L, and L's WHOIS /
 * away-notify showed a bare "*" to every client connected to it, pre-away
 * aware or not.
 */
describe('AWAY * reaches the legacy slot as the configured word, untagged', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const c of clients) {
      try {
        await bouncerDisableHold(c as any);
      } catch {
        /* not every client is a bouncer client */
      }
      try {
        c.send('QUIT');
      } catch {
        /* already gone */
      }
      try {
        c.close();
      } catch {
        /* already closed */
      }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  it(
    "a lone AWAY * from a hub guest, a hub bouncer user and a leaf user reads as 'Away' on the slot, untagged",
    async () => {
      const since = new Date().toISOString();
      const slot = await connectSlotClient('aws');
      clients.push(slot);

      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);

      // m_away.c: away_apply's non-aggregated path (:445) -- a plain,
      // non-bouncer user typing AWAY * directly.
      const guest = await connectNamedClient(PRIMARY_SERVER, 'awg', ['draft/pre-away']);
      clients.push(guest.client);

      // m_away.c: away_apply's aggregated bsess path, the all-connections-
      // AWAY-* branch (:406/away_send_to_servers star branch).
      const bnc = await createBouncerClient(acc.account, acc.password, {
        extraCaps: ['draft/pre-away'],
      });
      clients.push(bnc.client);

      // m_away.c: ms_away's server relay (:564) -- a user local to the
      // leaf, so the hub (F1) receives this AWAY via S2S, not from a
      // locally-registered client.
      const leafU = await connectNamedClient(SECONDARY_SERVER, 'awl', ['draft/pre-away']);
      clients.push(leafU.client);

      for (const c of [guest.client, bnc.client, leafU.client]) c.send('AWAY :*');
      await sleep(1500);

      for (const nick of [guest.nick, bnc.nick, leafU.nick]) {
        slot.clearRawBuffer();
        slot.send(`WHOIS ${nick}`);
        const w = await slot.waitForParsedLine(x => x.command === '301', 5000);
        expect(w.params[2], nick).toBe('Away');
      }

      // sendcmdto_legacy_serv_butone must never build a tagged line: no
      // @-prefixed AWAY reached the slot at all. The WHOIS replies above
      // show the slot already applied all three AWAYs; the fence (from
      // the leaf, the farthest origin) proves its log caught up past them.
      const before = await fenceSlot(leafU.client, ownNick(slot), since);
      expect(before.filter(l => / A :/.test(l)).length).toBeGreaterThan(0);
      expect(before.filter(l => / A :/.test(l) && l.startsWith('@'))).toEqual([]);
    },
    60000,
  );

  it(
    "a two-device session: device A's AWAY * only takes effect once the present device B QUITs, and the slot's WHOIS then reads 'Away' (bounce_recompute_session_away)",
    async () => {
      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);

      const slot = await connectSlotClient('awr');
      clients.push(slot);

      // Device A: primary, draft/pre-away capable.
      const a = await createBouncerClient(acc.account, acc.password, {
        extraCaps: ['draft/pre-away'],
      });
      clients.push(a.client);

      // Device B: a second SASL connection on the same account while the
      // session is already ACTIVE (not holding) becomes an alias, not a
      // resume -- same pattern as pre-away-star-wire.test.ts's second
      // device. B stays present (no AWAY of its own).
      const b = await createSaslBouncerClient(acc.account, acc.password, {
        extraCaps: ['draft/pre-away'],
      });
      clients.push(b.client);
      await sleep(1000);

      // A goes AWAY * while B is present: the session aggregates to
      // "present" (at least one connection present), so nothing should
      // broadcast yet.
      slot.clearRawBuffer();
      a.client.send('AWAY :*');
      await sleep(1000);
      slot.send(`WHOIS ${a.nick}`);
      const stillPresent = await slot.waitForParsedLine(
        x => x.command === '301' || x.command === '318',
        5000,
      );
      expect(stillPresent.command, 'A should still read as present while B is up').toBe('318');

      // B QUITs -> bounce_alias_untrack -> bounce_recompute_session_away:
      // membership shrinks to just A, whose own state is AWAY * -- the
      // session's effective state flips from present to all-connections-
      // AWAY-*, which is the star branch inside bounce_recompute_session_away
      // (bouncer_session.c, away_send_to_servers).
      b.client.send('QUIT');
      await sleep(1500);

      slot.clearRawBuffer();
      slot.send(`WHOIS ${a.nick}`);
      const w = await slot.waitForParsedLine(x => x.command === '301', 5000);
      expect(w.params[2]).toBe('Away');
    },
    60000,
  );

  it(
    "a legacy user's literal AWAY * (typed on the slot itself) relays to the fork leaf unchanged, never substituted (ms_away origin check)",
    async () => {
      const since = new Date().toISOString();

      // A plain client connected directly to L: nothing about this
      // connection or its server link understands draft/pre-away, so its
      // AWAY * is ordinary away-message text, not the pre-away token.
      const legacy = await connectNamedClient(SLOT, 'awlit', []);
      clients.push(legacy.client);

      // A pre-away-capable viewer on the leaf (F2): if the hub wrongly
      // treated this literal star as the fork-origin pre-away token and
      // ran it through the legacy-substitution path meant for its OWN
      // further-downstream legacy peers, that would be a correctness bug
      // even though this bed's only legacy peer is L itself (the one
      // this message came FROM, and therefore always excluded from the
      // relay by `one`).  What must hold regardless: the body relayed
      // from F1 to F2 is the sender's own literal text, unchanged.
      const viewer = await connectNamedClient(SECONDARY_SERVER, 'awv', ['draft/pre-away']);
      clients.push(viewer.client);

      legacy.client.send('AWAY :*');
      await sleep(1500);

      viewer.client.clearRawBuffer();
      viewer.client.send(`WHOIS ${legacy.nick}`);
      const w = await viewer.client.waitForParsedLine(x => x.command === '301', 5000);
      expect(w.params[2]).toBe('*');

      const awayLines = parsedServerLines('nefarious2', since).filter(l => / A :/.test(l));
      expect(awayLines.length).toBeGreaterThan(0);
      expect(awayLines.every(l => / A :\*$/.test(l)), awayLines.join('\n')).toBe(true);
    },
    60000,
  );
});
