import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  SECONDARY_SERVER,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  getTestAccount,
  releaseTestAccount,
  parsedServerLines,
  waitParsedServerLines,
  connectClient,
  connectSlotClient,
  fenceSlot,
  ownNick,
  SLOT,
} from '../helpers/index.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * W1 Task 9: only `BX P` (BOUNCER_TRANSFER subcommand P -- the in-place
 * numeric swap / membership transfer) reaches a legacy (non-IRCv3-aware)
 * server link. Every other BX subcommand (C, U, X, N, V, and the
 * unknown-subcommand relay) is fork-only noise to a legacy peer: its
 * `m_bouncer_transfer.c` processes only P and silently relays the rest
 * unexamined -- `.claude/para/areas/bouncer-design-intent.md` invariant #7
 * ("Legacy wire vocabulary is BX P only"), confirmed complete by the
 * 2026-10-24 bouncer-analyst review this task's brief carries.
 *
 * Before the fix: every BX site but the handful already gated (K, and
 * the dedicated legacy-P-pair sites) rode the unconditional
 * `sendcmdto_serv_butone()`, so the slot (the bed's stock
 * evilnet/nefarious2 comparison link, port 6671) received BX C, BX U
 * (cc=/ta=/kcid=/caps=/aw=/la=), BX X, BX N and BX V lines its own
 * handler never acts on -- bytes spent for nothing, and in the BX X
 * case, a destroy token with no legacy-side effect at all: the slot
 * never knew an alias (aliases are introduced by BX C alone), and a
 * face it knew leaves it with a Q.
 *
 * invariant #10 (bouncer-architecture skill): the alias->primary egress
 * rewrite in sendcmdto_serv_butone()/_v3() is preserved verbatim by this
 * task -- gating by next-hop IRCv3-awareness happens entirely inside the
 * dispatch loop, after the alias/primary `from` rewrite runs, so no
 * alias numeric is newly exposed to (or newly hidden from) a legacy peer
 * by this change. No BX C is paired with a BX P any more (W3 Task 8b):
 * an alias introduced by BX C alone was never known to the slot, and a
 * client the slot knew by its N that a merge converts to an alias leaves
 * it with a QUIT; a promotion still reaches it as BX P.
 */
describe('only BX P goes to legacy links (noise)', () => {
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
    'an alias attach on the hub sends the slot no BX line other than P, while the leaf gets BX C',
    async () => {
      const since = new Date().toISOString();

      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);

      const p = await createSaslBouncerClient(acc.account, acc.password, {});
      clients.push(p.client);
      await bouncerEnableHold(p.client);

      const a = await createSaslBouncerClient(acc.account, acc.password, {}); // second hub connection: alias
      clients.push(a.client);

      await sleep(1500);
      a.client.send('QUIT :bx probe');
      await sleep(1500);

      expect(parsedServerLines('nefarious2', since).some(l => / BX C /.test(l))).toBe(true);
      expect(
        parsedServerLines(SLOT.container, since).filter(l => / BX /.test(l) && !/ BX P /.test(l)),
      ).toEqual([]);
    },
    60000,
  );

  /**
   * Positive control (bouncer-analyst review 2026-10-24, item 3): BX P
   * itself is unaffected by this task -- it stayed on the unconditional
   * `sendcmdto_serv_butone()` path before and after, so this case is
   * expected to PASS both before and after the fix (no RED/GREEN delta
   * here; it's a guard against the gating accidentally swallowing P
   * too).
   *
   * Two connections on the hub (primary + alias), then the primary
   * cleanly QUITs: the alias promotes locally (bounce_promote_alias),
   * broadcasting BX P to all peers including the slot, which processes
   * it as an in-place numeric swap.
   *
   * What this does NOT assert: that X3 (which sits behind the slot, not
   * the hub, per the bed's prod topology) itself re-points its internal
   * numeric<->account binding to the promoted connection. No helper in
   * tests/src/helpers queries X3's own view of a numeric over IRC (only
   * AuthServ/ChanServ/OpServ service-level commands and the oper-side
   * `/CHECK -b` parser exist, and the latter reads the IRCd's own
   * replica state, not X3's) -- grepped x3-client.ts and check-parser.ts
   * for an "x3Numnick"-shaped helper and found none. The closest
   * available proxy is the slot itself resolving the nick post-
   * promotion, which only holds if the slot's BX P handler did the
   * swap correctly.
   */
  it(
    'positive control: a hub primary QUIT while a hub alias exists promotes locally, and the slot still parses BX P with distinct old/new numerics and resolves the nick afterward',
    async () => {
      const since = new Date().toISOString();

      const slot = await connectSlotClient('bxpc');
      clients.push(slot);

      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);

      const p = await createSaslBouncerClient(acc.account, acc.password, {});
      clients.push(p.client);
      await bouncerEnableHold(p.client);

      const a = await createSaslBouncerClient(acc.account, acc.password, {}); // second hub connection: alias
      clients.push(a.client);
      await sleep(1500);

      p.client.send('QUIT :promote probe');
      await sleep(1500);
      const pIdx = clients.indexOf(p.client);
      if (pIdx >= 0) clients.splice(pIdx, 1);

      const bxpLines = parsedServerLines(SLOT.container, since).filter(l => / BX P /.test(l));
      expect(bxpLines.length).toBeGreaterThan(0);

      // Wire format: <server> BX P <old_numeric> <new_numeric> <sessid> <nick>
      const parts = bxpLines[0].trim().split(/\s+/);
      const pTokenIdx = parts.indexOf('P');
      expect(pTokenIdx).toBeGreaterThanOrEqual(0);
      const oldNumeric = parts[pTokenIdx + 1];
      const newNumeric = parts[pTokenIdx + 2];
      expect(oldNumeric).toBeTruthy();
      expect(newNumeric).toBeTruthy();
      expect(oldNumeric).not.toBe(newNumeric);

      // The slot's m_bouncer_transfer.c applied the in-place swap: WHOIS
      // of the (now-promoted) alias's nick must resolve on the slot.
      slot.clearRawBuffer();
      slot.send(`WHOIS ${a.nick}`);
      const w = await slot.waitForParsedLine(x => x.command === '311' || x.command === '401', 5000);
      expect(w.command, 'WHOIS on the slot after promotion').toBe('311');
    },
    60000,
  );

  /**
   * Leaf-originated alias (bouncer-analyst review 2026-10-24, item 3):
   * the prod F2 shape -- primary on the hub (F1), alias attaching on the
   * leaf (F2). F2 has no direct link to the slot (deployment rule, item
   * 4: fork servers stay contiguous, so a legacy hop never sits between
   * two fork servers), so every BX line the leaf alias generates reaches
   * the slot only by the hub relaying it onward -- exactly the forward
   * sites inside the BX handlers (`bounce_alias_create`'s forward at
   * :9208/:9213, `bounce_alias_destroy`'s forward at :9422,
   * `bounce_alias_update`'s forwards at :9632/:9665), as opposed to the
   * direct-emission sites the first test above exercises. The alias
   * attach sends the slot nothing at all (no BX C is paired with a BX P:
   * the alias was never introduced to the slot, so there is no face of
   * its to change); a BX P could still reach it only from a promotion,
   * which this case does not make. It proves that no other BX subcommand
   * reaches the slot, with a positive control that the hub did parse the
   * leaf's BX C, so the slot check is not vacuous.
   */
  it(
    'a leaf-originated alias (primary on the hub, alias attaching on the leaf) has its BX C/U/X relayed through the hub without the slot ever seeing anything but P',
    async () => {
      const since = new Date().toISOString();

      const acc = await getTestAccount();
      if (acc.fromPool) pool.push(acc.account);

      const primary = await createSaslBouncerClient(acc.account, acc.password, {});
      clients.push(primary.client);
      await bouncerEnableHold(primary.client);

      // A slot client to fence on, and a plain leaf client to send the
      // fence from: the BX lines under test originate on the leaf, so the
      // fence must too (leaf -> hub -> slot is FIFO end to end).
      const slot = await connectSlotClient('bxls');
      clients.push(slot);
      const leafFence = await connectClient(SECONDARY_SERVER, 'bxlf', []);
      clients.push(leafFence);

      const aliasOnLeaf = await createSaslBouncerClient(acc.account, acc.password, {
        host: SECONDARY_SERVER.host,
        port: SECONDARY_SERVER.port,
      });
      clients.push(aliasOnLeaf.client);

      // Positive control: the alias really attached on the leaf -- the hub
      // parsed the leaf's BX C for this account.
      const isOurBxC = (l: string): boolean =>
        / BX C /.test(l) && l.toLowerCase().includes(` ${acc.account.toLowerCase()} `);
      const hubBxC = (
        await waitParsedServerLines('nefarious', since, ls => ls.some(isOurBxC))
      ).filter(isOurBxC);
      expect(hubBxC.length, 'the hub never parsed the leaf alias BX C').toBeGreaterThan(0);

      // Exercise a BX U relay (aw=) from the leaf alias through the hub.
      aliasOnLeaf.client.send('AWAY :leaf alias bx relay probe');
      await sleep(1000);
      aliasOnLeaf.client.send('AWAY');
      await sleep(1000);

      // Exercise a BX X relay (alias destroy) through the hub.
      aliasOnLeaf.client.send('QUIT :bx relay probe');
      await sleep(1500);
      const aliasIdx = clients.indexOf(aliasOnLeaf.client);
      if (aliasIdx >= 0) clients.splice(aliasIdx, 1);

      const before = await fenceSlot(leafFence, ownNick(slot), since);
      expect(before.filter(l => / BX /.test(l) && !/ BX P /.test(l))).toEqual([]);
    },
    60000,
  );
});
