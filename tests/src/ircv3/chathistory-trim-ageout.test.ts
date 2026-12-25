/**
 * Chathistory trim, Task 7 (Task 5 review M2): an aged-out REDACT row takes
 * its redaction catch-up row (redact_index) with it.
 *
 * The store keys a REDACT's redact_index row at htc_parse_ms(<the row's own
 * timestamp>) -- the same ms it puts at the head of the row's by_time key --
 * and the trimmer's one delete rebuilds the redact_index key from that
 * by_time ms.  Any drift between the two leaves the redact_index row behind
 * forever, still served by the redaction catch-up (`CH Q * D`) for a
 * message the store no longer holds.  This pins both halves end to end,
 * with a timestamp in the non-canonical `<sec>.5` form a CH W may carry
 * (stored verbatim; 500 ms).
 *
 * The REDACT is written by the fake P10 leaf 20 s inside retention, seen
 * in the catch-up, and then left to cross the cutoff: the next maintenance
 * tick (set to 60 s here) starts the age-out pass that deletes it.
 */
import { describe, it, expect } from 'vitest';
import { RawSocketClient, PRIMARY_SERVER, uniqueId } from '../helpers/index.js';
import { createIrcOper } from '../helpers/s2s-wire.js';
import { linkFakeServer, type FakeServer } from '../helpers/fake-server.js';
import { trimStats, setFeature } from '../helpers/trim-stats.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The redact msgids `CH Q * D <since>` answers with (the hub's catch-up
 * scan of redact_index from `since` on, in time order). */
async function redactionsSince(fake: FakeServer, since: number): Promise<string[]> {
  const reqid = `trd${uniqueId()}`;
  const from = fake.mark();
  fake.send(`${fake.numeric} CH Q * D ${since} 500 ${reqid} ${fake.hubNumeric}`);
  await fake.waitFor(l => l.includes(` CH E ${reqid} `) || l.endsWith(` CH E ${reqid}`), 60_000, from);
  const ids: string[] = [];
  for (const l of fake.lines.slice(from)) {
    const m = new RegExp(` CH D ${reqid} \\d+ (\\S+) `).exec(l);
    if (m) ids.push(m[1]);
  }
  return ids;
}

describe('chathistory trim: age-out and the redaction index', () => {
  it('an aged-out REDACT row takes its redact_index row', async () => {
    const op: RawSocketClient = await createIrcOper(PRIMARY_SERVER);
    let fake: FakeServer | null = null;
    try {
      const s0 = await trimStats(op);
      const days = s0.retentionDays ?? 7;
      fake = await linkFakeServer();
      const chan = `#trimrdx-${uniqueId()}`;
      /* 20 s inside retention, at <sec>.500. */
      const sec = Math.floor((Date.now() - days * 86_400_000 + 20_000) / 1000);
      const ms = sec * 1000 + 500;
      const redactId = fake.msgid(1, ms);
      const parentId = fake.msgid(2, ms - 1000);
      fake.send(`${fake.numeric} CH W ${chan} ${redactId} ${sec}.5 fz!fz@fuzz.example * R :${parentId} trim pin`);
      await fake.roundTrip(30_000);

      expect(await redactionsSince(fake, ms - 1), 'the REDACT is in the catch-up index').toContain(redactId);

      await setFeature(op, 'CHATHISTORY_MAINTENANCE_INTERVAL', 60);
      const deadline = Date.now() + 300_000;
      let gone = false;
      while (!gone && Date.now() < deadline) {
        await sleep(5000);
        gone = !(await redactionsSince(fake, ms - 1)).includes(redactId);
      }
      const s1 = await trimStats(op);
      console.log(`rdx pin: ${redactId} at ${sec}.5 gone=${gone}; ageout ${s0.deleted?.ageout} -> ${s1.deleted?.ageout}`);
      expect(gone, 'the aged-out REDACT left the catch-up index').toBe(true);
      expect((s1.deleted?.ageout ?? 0) - (s0.deleted?.ageout ?? 0), 'age-out deleted it').toBeGreaterThanOrEqual(1);
    } finally {
      try { await setFeature(op, 'CHATHISTORY_MAINTENANCE_INTERVAL', 300); } catch { /* */ }
      if (fake) { try { await fake.squit(); } catch { /* */ } }
      try { op.send('QUIT'); op.close(); } catch { /* */ }
    }
  }, 600_000);
});
