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
    await resetAll();   // a defaulted start, whatever an earlier run left
  }, 90000);

  afterAll(async () => {
    try {
      oper.send('RESET METADATA_BATCH_MAX_LINES');
      oper.send('RESET METADATA_BATCH_MAX_BYTES');
      oper.send('RESET CAP_evilnet_metadata_batch');
      await operSync();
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

  /** Every setting back to its default, and a moment for the notices. */
  async function resetAll(): Promise<void> {
    oper.send('RESET METADATA_BATCH_MAX_LINES');
    oper.send('RESET METADATA_BATCH_MAX_BYTES');
    oper.send('RESET CAP_evilnet_metadata_batch');
    await operSync();
  }

  /** An oper is fake-lagged per command: the PONG says what it sent before is done. */
  async function operSync(): Promise<void> {
    const token = `sync${uniqueId().slice(0, 6)}`;
    oper.send(`PING :${token}`);
    await oper.waitForLine(new RegExp(`PONG .*${token}`), 30000);
    await sleep(500);
  }

  const isNew = (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && m.params[1] === 'NEW' && m.params[2].startsWith(CAP);
  const isDel = (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && m.params[1] === 'DEL' && m.params[2].includes(CAP);
  const isAny = (m: { command: string; params: string[] }): boolean =>
    m.command === 'CAP' && (m.params[1] === 'NEW' || m.params[1] === 'DEL') &&
    (m.params[2] ?? '').includes(CAP);

  /** No CAP NEW/DEL of the capability reaches @a c within @a ms. */
  async function expectSilent(c: RawSocketClient, ms: number): Promise<void> {
    let got: string | null = null;
    try {
      got = (await c.waitForParsedLine(isAny, ms)).raw;
    } catch { /* nothing came: what is wanted */ }
    expect(got, 'a CAP line for the capability while withdrawn').toBeNull();
  }

  it('a change while withdrawn is silent', async () => {
    await resetAll();
    const w = (await registered('mbq', ['cap-notify'])).c;
    oper.send('SET METADATA_BATCH_MAX_LINES 0');
    expect((await w.waitForParsedLine(isDel, 10000)).params[2]).toBe(CAP);
    await sleep(500);

    oper.send('SET METADATA_BATCH_MAX_BYTES 20000');
    oper.send('SET METADATA_BATCH_MAX_LINES 0');
    await operSync();
    await expectSilent(w, 2000);

    oper.send('SET METADATA_BATCH_MAX_LINES 40');
    const back = await w.waitForParsedLine(isNew, 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=40,max-bytes=20000`);
    await expectSilent(w, 1500);   // exactly one NEW
    await resetAll();
  }, 60000);

  it("the capability's own switch announces once, and is silent while off", async () => {
    await resetAll();
    const w = (await registered('mbs', ['cap-notify'])).c;
    oper.send('SET CAP_evilnet_metadata_batch FALSE');
    expect((await w.waitForParsedLine(isDel, 10000)).params[2]).toBe(CAP);
    await sleep(500);

    oper.send('SET METADATA_BATCH_MAX_BYTES 20000');
    oper.send('SET METADATA_BATCH_MAX_LINES 30');
    await operSync();
    await expectSilent(w, 2000);

    oper.send('SET CAP_evilnet_metadata_batch TRUE');
    const back = await w.waitForParsedLine(isNew, 10000);
    expect(back.params[2]).toBe(`${CAP}=max-lines=30,max-bytes=20000`);
    await expectSilent(w, 1500);
    await resetAll();
  }, 60000);
});
