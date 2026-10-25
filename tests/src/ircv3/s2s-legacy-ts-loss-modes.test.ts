import { describe, it, expect, afterEach, afterAll } from 'vitest';
import {
  RawSocketClient,
  PRIMARY_SERVER,
  uniqueChannel,
  connectClient,
  connectSlotClient,
  createIrcOper,
  ensureLinked,
  splitAndHeal,
  SLOT,
} from '../helpers/index.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * W1 Task 10: a TS-loss to a legacy winner on relink wipes `mode.mode`
 * (m_burst.c:361-395, m_join.c:659-690) but never touches `mode.exmode`,
 * where the fork-only channel modes `+H` (EXMODE_PUBLICHISTORY) and `+P`
 * (EXMODE_NOSTORAGE) live. A pre-#114 legacy peer has no letters for
 * either -- `U:` 5c548b2 adds exactly those two -- so there is nothing a
 * legacy TS winner could have meant to clear here; the hub keeps them.
 *
 * This bed's stock slot (nefarious-upstream) already carries the
 * fork-letters PR, so it cannot reproduce a genuine pre-#114 legacy hub.
 * This test pins the fork side's TS-loss handling (the wipe paths
 * themselves, which never special-case exmode) rather than the slot's
 * behaviour. Expected to PASS unchanged -- no behaviour change, see the
 * comments added at both wipe sites in m_burst.c / m_join.c.
 */
describe('fork-only channel modes survive a TS loss to a legacy winner on relink', () => {
  const clients: RawSocketClient[] = [];

  afterEach(async () => {
    for (const c of clients) {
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
  });

  // splitAndHeal always re-CONNECTs, but throws if the slot is not back in
  // LINKS within 60 s; never leave the slot (and X3 behind it) split for
  // whoever uses the bed next.
  afterAll(async () => {
    try {
      const oper = await createIrcOper(PRIMARY_SERVER);
      await ensureLinked(oper, SLOT.name);
      oper.send('QUIT');
      oper.close();
    } catch {
      /* best-effort relink; nothing more to do if this fails */
    }
  }, 90_000);

  it(
    'the hub keeps +H and +P when the stock slot wins the channel TS on relink',
    async () => {
      const chan = uniqueChannel('tsl');
      const op = await createIrcOper(PRIMARY_SERVER);
      clients.push(op);
      const slot = await connectSlotClient('tsls');
      clients.push(slot);
      const hub = await connectClient(PRIMARY_SERVER, 'tslh', []);
      clients.push(hub);

      await splitAndHeal(op, SLOT.name, async () => {
        slot.send(`JOIN ${chan}`);
        await slot.waitForJoin(chan);
        await sleep(2000); // older TS on L

        hub.send(`JOIN ${chan}`);
        await hub.waitForJoin(chan); // newer TS on the hub

        hub.send(`MODE ${chan} +mHP`);
        await sleep(500);
      });

      hub.send(`MODE ${chan}`);
      const m = await hub.waitForNumeric('324', 5000);
      // The TS-loss wipe actually ran: the hub's own, newer-TS +m is gone.
      // If this doesn't hold, the rest of the assertions are vacuous --
      // the hub would just be reporting modes it set locally and never
      // lost.
      expect(m.params[2], 'the TS loss ran: the hub lost its +m').not.toMatch(/m/);
      expect(m.params[2]).toMatch(/H/);
      expect(m.params[2]).toMatch(/P/);
    },
    120000,
  );
});
