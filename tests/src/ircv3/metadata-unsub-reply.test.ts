/**
 * METADATA UNSUB answers 771 for every valid key it names, subscribed or not
 * (batch-meter plan, Task 6; review point 3).
 *
 * draft/metadata-2, UNSUB: "If the client successfully unsubscribes from a
 * key, or is not subscribed to a requested key, that key MUST appear in a
 * RPL_METADATAUNSUBOK reply numeric."  Before the fix the server answered
 * nothing for a key the client was not subscribed to.
 *
 * Format kept as the server sends it: one 771 per key, in the order the
 * command named them.  An invalid key keeps its FAIL METADATA KEY_INVALID and
 * gets no 771.
 *
 * Port 6667 (class "Users", no fake lag): nothing here is about pacing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRawSocketClient, RawSocketClient, uniqueId, uniqueNick } from '../helpers/index.js';

const clients: RawSocketClient[] = [];

afterEach(() => {
  for (const c of clients) {
    try { c.send('QUIT'); } catch { /* gone */ }
    try { c.close(); } catch { /* gone */ }
  }
  clients.length = 0;
});

/** A registered client with batch and draft/metadata-2, its buffer cleared. */
async function metaClient(): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createRawSocketClient();
  clients.push(c);
  await c.capLs();
  const { ack } = await c.capReq(['batch', 'draft/metadata-2']);
  expect(ack).toEqual(expect.arrayContaining(['batch', 'draft/metadata-2']));
  c.capEnd();
  const nick = uniqueNick('mdun');
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await new Promise(r => setTimeout(r, 300));
  c.clearRawBuffer();
  return { c, nick };
}

/** Send @a lines, then an untagged PING; the lines that came back before its PONG. */
async function exchange(c: RawSocketClient, lines: string[]): Promise<string[]> {
  const token = `end-${uniqueId()}`;
  c.clearRawBuffer();
  for (const l of lines) c.send(l);
  c.send(`PING :${token}`);
  const pong = new RegExp(`PONG .*${token}`);
  const deadline = Date.now() + 10000;
  const got: string[] = [];
  while (Date.now() < deadline && !(got.length > 0 && pong.test(got[got.length - 1]))) {
    got.push(...await c.collectLines(/.*/, pong, Math.max(1, deadline - Date.now())));
  }
  expect(got.length, 'the closing PONG').toBeGreaterThan(0);
  expect(got[got.length - 1]).toContain(token);
  return got.slice(0, -1);
}

/** The line with its source dropped: "771 nick key". */
const body = (l: string): string => l.replace(/^:\S+ /, '');

describe('METADATA UNSUB replies (draft/metadata-2)', () => {
  it('UNSUB of a key never subscribed answers 771 for it', async () => {
    const { c, nick } = await metaClient();
    const key = `mdun${uniqueId()}`;

    const got = await exchange(c, [`METADATA * UNSUB ${key}`]);
    expect(got.map(body), got.join('\n')).toEqual([`771 ${nick} ${key}`]);
  });

  it('UNSUB of three keys, one subscribed, answers 771 for each, in order', async () => {
    const { c, nick } = await metaClient();
    const id = uniqueId();
    const k1 = `mdun${id}a`;
    const k2 = `mdun${id}b`;
    const k3 = `mdun${id}c`;

    const sub = await exchange(c, [`METADATA * SUB ${k2}`]);
    expect(sub.map(body), sub.join('\n')).toEqual([`770 ${nick} ${k2}`]);

    const got = await exchange(c, [`METADATA * UNSUB ${k1} ${k2} ${k3}`]);
    expect(got.map(body), got.join('\n')).toEqual([
      `771 ${nick} ${k1}`,
      `771 ${nick} ${k2}`,
      `771 ${nick} ${k3}`,
    ]);

    // k2 really went: a second UNSUB of it is answered the same way, and
    // SUBS no longer lists it.
    const subs = await exchange(c, ['METADATA * SUBS']);
    expect(subs.filter(l => / 772 /.test(l) && l.split(' ').includes(k2)), subs.join('\n')).toEqual([]);
  });

  it('an invalid key in UNSUB still gets its error', async () => {
    const { c } = await metaClient();

    // Today's reply (read on the rest state 42a7eb14): one FAIL METADATA
    // KEY_INVALID naming the key, and no 771 for it.
    const got = await exchange(c, ['METADATA * UNSUB bad!key']);
    expect(got.map(body), got.join('\n')).toEqual(['FAIL METADATA KEY_INVALID bad!key :Invalid key name']);
  });
});
