/**
 * A netjoin's mode changes are not history.
 *
 * When a server takes in a BURST it shows the mode changes the BURST makes
 * there (the modes, bans, exempts and member statuses its copy lacked) to
 * its own members as a MODE from itself.  Each server that takes the BURST
 * makes its own lines, so before the fix each stored them under a msgid of
 * its own and federation showed one copy per server: prod #gamedev,
 * 2026-12-23, after Fractal's restart split giskard and Jetstream too
 * ("FractalRealities sets +s ...", "giskard gives ops ...", "Jetstream sets
 * +s ..." in one replay).  A netjoin's JOINs were never stored; its MODEs
 * now are not either.  The change itself stays in history once, as the
 * event of whoever made it, on the server where it was made.
 *
 * Two shapes:
 *   1. giskard's: the leaf keeps the channel through the split (a member of
 *      its own), the hub sets +m meanwhile; the BURST at equal timestamps
 *      adds +m and the hub member's op on the leaf.
 *   2. Jetstream's: the leaf has no member, so the channel goes away there
 *      in the split; the BURST makes it again with all its modes.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { uniqueChannel, RawSocketClient } from '../helpers/index.js';
import {
  HUB,
  LEAF,
  LEAF_NAME,
  plain,
  operOn,
  sleep,
  splitLeaf,
  healLeaf,
} from '../helpers/chathistory-bed.js';
import { restoreLinks } from '../helpers/topology.js';

/** One MODE row of a history page: who it is from and what it shows. */
interface ModeRow {
  source: string;
  modes: string;
}

/** Every MODE row of `CHATHISTORY LATEST <chan> * 100` on `c` (event-playback). */
async function modeRows(c: RawSocketClient, chan: string): Promise<ModeRow[]> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY LATEST ${chan} * 100`);
  await c.waitForLine(/:\S+ BATCH -hist\d+\s*$|FAIL CHATHISTORY/, 12000);
  const out: ModeRow[] = [];
  for (const l of c.allLines.slice(start)) {
    const m = /^@[^ ]*batch=hist\S* :(\S+) MODE \S+ (.*)$/.exec(l);
    if (m) out.push({ source: m[1], modes: m[2].trim() });
  }
  return out;
}

/** A row from a server, not a client (a client's source is nick!user@host). */
const fromServer = (r: ModeRow): boolean => !r.source.includes('!');

/** `c`'s nick, as its 001 named it. */
function nickOf(c: RawSocketClient): string {
  for (const l of c.allLines) {
    const m = /^(?:@\S+ )?:\S+ 001 (\S+) /.exec(l);
    if (m) return m[1];
  }
  throw new Error('no 001 seen');
}

/** Split the leaf, run `during`, link it back (always) and let its burst settle. */
async function acrossSplit(opHub: RawSocketClient, during: () => Promise<void>): Promise<void> {
  await splitLeaf(opHub);
  try {
    await sleep(3000); // the leaf's dead-link detection lags the hub's SQUIT
    await during();
  } finally {
    await healLeaf(opHub);
  }
  await sleep(5000); // the burst and its end settle
}

describe('chathistory: a netjoin\'s mode changes are not stored', () => {
  const clients: RawSocketClient[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  afterEach(async () => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    await restoreLinks([LEAF_NAME]);
  });

  it('a server that kept the channel through the split stores none of the burst\'s mode changes', async () => {
    const chan = uniqueChannel('njm');
    const h = track(await plain(HUB, 'njh'));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const l = track(await plain(LEAF, 'njl'));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    await sleep(1000);
    const opHub = track(await operOn(HUB));

    let mark = 0;
    await acrossSplit(opHub, async () => {
      h.send(`MODE ${chan} +m`);
      await h.waitForLine(new RegExp(` MODE ${chan} \\+m`), 5000);
      mark = l.allLines.length;
    });

    // The burst did change the leaf's copy: its member saw the server's +m.
    const live = l.allLines.slice(mark).filter((x) => new RegExp(` MODE ${chan} `).test(x));
    expect(live.some((x) => / MODE \S+ \+\S*m/.test(x)),
      `the leaf showed the burst's +m live:\n${live.join('\n')}`).toBe(true);

    const leafRows = await modeRows(l, chan);
    expect(leafRows.filter(fromServer), 'the leaf stored no MODE of its own from the burst')
      .toEqual([]);

    // The change stays in history as the hub member's own event, once.
    const hubRows = await modeRows(h, chan);
    expect(hubRows.filter(fromServer), 'the hub stored no MODE of its own from the burst')
      .toEqual([]);
    const own = hubRows.filter((r) => r.source.startsWith(`${nickOf(h)}!`) && r.modes === '+m');
    expect(own.length, `the hub member's +m is on the hub's page once:\n${JSON.stringify(hubRows)}`)
      .toBe(1);
  });

  it('a server the burst brings the channel back to stores none of its mode changes', async () => {
    const chan = uniqueChannel('njn');
    const h = track(await plain(HUB, 'njh'));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    h.send(`MODE ${chan} +m`);
    await h.waitForLine(new RegExp(` MODE ${chan} \\+m`), 5000);
    await sleep(1000);
    const opHub = track(await operOn(HUB));

    // No leaf member: the channel goes away on the leaf, and the burst makes it again.
    await acrossSplit(opHub, async () => { /* nothing meanwhile */ });

    const l = track(await plain(LEAF, 'njl'));
    l.send(`JOIN ${chan}`);
    await l.waitForJoin(chan);
    l.clearRawBuffer();
    l.send(`MODE ${chan}`);
    const modes = await l.waitForNumeric('324', 5000);
    expect(modes.raw, 'the burst gave the leaf the channel\'s modes').toMatch(/ \+\S*m/);

    const leafRows = await modeRows(l, chan);
    expect(leafRows.filter(fromServer), 'the leaf stored no MODE of its own from the burst')
      .toEqual([]);
  });
});
