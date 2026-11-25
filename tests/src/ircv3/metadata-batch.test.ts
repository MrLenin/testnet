/**
 * evilnet.github.io/metadata-batch: the capability and its settings
 * (docs/specs/metadata-batch.md, "Capabilities").
 *
 *  - CAP LS 302 lists it with `max-lines=<n>,max-bytes=<n>`, the values of
 *    METADATA_BATCH_MAX_LINES and METADATA_BATCH_MAX_BYTES.
 *  - Changing either setting sends cap-notify clients CAP NEW with the new value.
 *  - METADATA_BATCH_MAX_LINES 0 withdraws the capability (CAP DEL, and CAP LS
 *    no longer lists it); setting it back above 0 sends CAP NEW again.
 *
 * Runtime settings changes are put back in afterAll.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, uniqueId, IRC_OPER,
} from '../helpers/index.js';

const CAP = 'evilnet.github.io/metadata-batch';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const clients: RawSocketClient[] = [];

/** A registered client that negotiated CAP 302 (so it has cap-notify). */
async function registered(prefix: string, wantCaps: string[] = []): Promise<{ c: RawSocketClient; ls: Map<string, string | null> }> {
  const c = await createClientOnServer(PRIMARY_SERVER);
  clients.push(c);
  const ls = await c.capLs();
  if (wantCaps.length) await c.capReq(wantCaps);
  c.capEnd();
  c.register(`${prefix}${uniqueId().slice(0, 6)}`);
  await c.waitForNumeric('001', 15000);
  return { c, ls };
}

describe('evilnet.github.io/metadata-batch capability', () => {
  let oper: RawSocketClient;
  let watcher: RawSocketClient;

  beforeAll(async () => {
    oper = (await registered('mbop')).c;
    oper.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await oper.waitForNumeric('381', 20000);
    watcher = (await registered('mbw', ['cap-notify'])).c;
  }, 60000);

  afterAll(async () => {
    try {
      oper.send('RESET METADATA_BATCH_MAX_LINES');
      oper.send('RESET METADATA_BATCH_MAX_BYTES');
      await sleep(500);
    } catch { /* gone */ }
    for (const c of clients) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* gone */ }
    }
  });

  it('is advertised with its limits', async () => {
    const { ls } = await registered('mbls');
    expect(ls.get(CAP)).toBe('max-lines=100,max-bytes=32768');
  }, 30000);

  it('follows its settings', async () => {
    // A new value: CAP NEW with it.
    oper.send('SET METADATA_BATCH_MAX_LINES 50');
    const changed = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(changed.params[2]).toBe(`${CAP}=max-lines=50,max-bytes=32768`);

    oper.send('SET METADATA_BATCH_MAX_BYTES 4096');
    const bytes = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].includes('max-bytes=4096'), 10000);
    expect(bytes.params[2]).toBe(`${CAP}=max-lines=50,max-bytes=4096`);

    // A client connecting now is told the new value.
    expect((await registered('mbls2')).ls.get(CAP)).toBe('max-lines=50,max-bytes=4096');

    // 0 lines withdraws it: CAP DEL, and CAP LS no longer lists it.
    oper.send('SET METADATA_BATCH_MAX_LINES 0');
    const del = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'DEL' && m.params[2].includes(CAP), 10000);
    expect(del.params[2]).toBe(CAP);
    expect((await registered('mbls3')).ls.has(CAP)).toBe(false);

    // Back above 0: CAP NEW with the value.
    oper.send('SET METADATA_BATCH_MAX_LINES 100');
    const back = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(`${CAP}=`), 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=4096`);

    oper.send('RESET METADATA_BATCH_MAX_BYTES');
    const reset = await watcher.waitForParsedLine(
      m => m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].includes('max-bytes=32768'), 10000);
    expect(reset.params[2]).toBe(`${CAP}=max-lines=100,max-bytes=32768`);
    expect((await registered('mbls4')).ls.get(CAP)).toBe('max-lines=100,max-bytes=32768');
  }, 90000);
});
