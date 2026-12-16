/**
 * CLEARMODE and the extended channel modes' letters (2026-12-16).
 *
 * CLEARMODE's table listed the letter Q with +N's flag.  `CLEARMODE #c Q`
 * took +N on every server, told the channel -N and left +Q set; nothing
 * took +Q.  The line sent on to the other servers names every row whose
 * flag went, and N and Q had one flag, so a CLEARMODE of either was sent
 * on as "NQ".
 *
 * Fixed: Q takes +Q, N takes +N, and the other server is told the letter
 * that was asked for.  Checked from an oper on the hub and a member on
 * the leaf: both hear the same MODE, and both servers answer the same
 * modes afterwards.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createRawSocketClient, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER, IRC_OPER,
  uniqueChannel, uniqueNick, isSecondaryServerAvailable,
} from '../helpers/index.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/* A plain oper, not createOperClient (which also logs in to the shared X3
 * admin account and can land as a device of a session left by another
 * file). */
async function operOn(server: typeof PRIMARY_SERVER): Promise<RawSocketClient> {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs(); c.capEnd();
  c.register(uniqueNick('cmo'));
  await c.waitForNumeric('001');
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 8000);
  return c;
}

async function userOn(server: typeof PRIMARY_SERVER): Promise<RawSocketClient> {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs(); c.capEnd();
  c.register(uniqueNick('cmu'));
  await c.waitForNumeric('001');
  return c;
}

/** The mode letters `c`'s server answers for `chan` (324), without the `+`. */
async function modesOf(c: RawSocketClient, chan: string): Promise<string> {
  c.clearRawBuffer();
  c.send(`MODE ${chan}`);
  const m = await c.waitForParsedLine(p => p.command === '324' && (p.params[1] ?? '').toLowerCase() === chan.toLowerCase(), 5000);
  return (m.params[2] ?? '').replace(/^\+/, '');
}

/** The mode changes of `chan` that `c` was sent after `mark` (the MODE lines' change words). */
function modeChanges(c: RawSocketClient, mark: number, chan: string): string[] {
  return c.allParsedLines.slice(mark)
    .filter(m => m.command === 'MODE' && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase())
    .map(m => m.params[1] ?? '');
}

describe('CLEARMODE takes the extended mode its letter names', () => {
  const clients: RawSocketClient[] = [];
  afterEach(() => { for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } } clients.length = 0; });

  it('CLEARMODE Q takes +Q and leaves +N, CLEARMODE N takes +N, and the hub and the leaf agree', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the leaf');
      ctx.skip();
    }
    const chan = uniqueChannel('cmq');
    const oper = await operOn(PRIMARY_SERVER);
    const far = await userOn(SECONDARY_SERVER);
    clients.push(oper, far);

    oper.send(`JOIN ${chan}`); await oper.waitForJoin(chan);
    far.send(`JOIN ${chan}`); await far.waitForJoin(chan);
    oper.send(`MODE ${chan} +tNQ`);
    await far.waitForParsedLine(m => m.command === 'MODE' && /N/.test(m.params[1] ?? '') && /Q/.test(m.params[1] ?? ''), 8000);
    expect(await modesOf(oper, chan), 'setup: the hub has +N and +Q').toMatch(/^(?=.*N)(?=.*Q)(?=.*t)/);
    expect(await modesOf(far, chan), 'setup: the leaf has +N and +Q').toMatch(/^(?=.*N)(?=.*Q)(?=.*t)/);

    // Q: +Q goes, +N stays, on both servers, and both are told -Q.
    let mo = oper.allParsedLines.length;
    let mf = far.allParsedLines.length;
    oper.send(`CLEARMODE ${chan} Q`);
    await far.waitForParsedLine(m => m.command === 'MODE' && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
      && (m.params[1] ?? '').startsWith('-'), 8000);
    await sleep(500);
    expect(modeChanges(oper, mo, chan), 'the hub member is told -Q').toEqual(['-Q']);
    expect(modeChanges(far, mf, chan), 'the leaf member is told -Q').toEqual(['-Q']);
    let hubModes = await modesOf(oper, chan);
    let leafModes = await modesOf(far, chan);
    expect(hubModes, 'the hub: +Q gone').not.toMatch(/Q/);
    expect(hubModes, 'the hub: +N stays').toMatch(/N/);
    expect(leafModes, 'the leaf: +Q gone').not.toMatch(/Q/);
    expect(leafModes, 'the leaf: +N stays (the line sent on named Q alone)').toMatch(/N/);

    // N: put +Q back first, so the leaf shows whether the line named Q too.
    oper.send(`MODE ${chan} +Q`);
    await far.waitForParsedLine(m => m.command === 'MODE' && (m.params[1] ?? '') === '+Q', 8000);
    mo = oper.allParsedLines.length;
    mf = far.allParsedLines.length;
    oper.send(`CLEARMODE ${chan} N`);
    await far.waitForParsedLine(m => m.command === 'MODE' && (m.params[0] ?? '').toLowerCase() === chan.toLowerCase()
      && (m.params[1] ?? '').startsWith('-'), 8000);
    await sleep(500);
    expect(modeChanges(oper, mo, chan), 'the hub member is told -N').toEqual(['-N']);
    expect(modeChanges(far, mf, chan), 'the leaf member is told -N').toEqual(['-N']);
    hubModes = await modesOf(oper, chan);
    leafModes = await modesOf(far, chan);
    expect(hubModes, 'the hub: +N gone').not.toMatch(/N/);
    expect(hubModes, 'the hub: +Q stays').toMatch(/Q/);
    expect(leafModes, 'the leaf: +N gone').not.toMatch(/N/);
    expect(leafModes, 'the leaf: +Q stays (the line sent on named N alone)').toMatch(/Q/);
    expect(hubModes, '+t was never touched').toMatch(/t/);
  }, 60_000);
});
