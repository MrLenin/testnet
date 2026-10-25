import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  longLine,
} from '../helpers/index.js';

/**
 * S2S wire hygiene, audit 0.1 (W1 Task 5): multiline (`ML`) lines between
 * fork servers carry their framing in the S2S tag region, not the body.
 *
 * Before: every ML line put its batch reference and flag in the body
 * (`<num> ML +<batchref> <target> :<text>`, 16 bytes more than the
 * client's PRIVMSG on a start line, 15 on a continuation), and a start
 * line also put the client-only tags there (`+<ref> @<ctags> <target>`).
 * Task 3's sender cap then cut any line whose body passed 512 (tagged) /
 * 510 (untagged), so a long first line -- or any line near the client
 * maximum -- lost its tail on the other fork server.
 *
 * After (user decision 2026-10-24): the framing rides in the tag region
 * as `,M<flag><batchref>` (flag `+` start, `c` concat, `-` end, `.`
 * plain), placed before `,C<client tags>` (which stays last). The body is
 * `<num> ML <target> :<text>`, one byte longer than the client's
 * `PRIVMSG <target> :<text>`, so a 510-byte client line is a 511-byte
 * S2S body and arrives whole under the 512-byte tagged cap.
 */
describe('multiline framing rides in the S2S tag region (audit 0.1)', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];

  afterEach(() => {
    for (const client of clients) {
      try {
        client.send('QUIT');
        client.close();
      } catch {
        /* ignore */
      }
    }
    clients.length = 0;
  });

  async function joinPair(prefix: string): Promise<{
    chan: string;
    hub: RawSocketClient;
    leaf: RawSocketClient;
  }> {
    const chan = uniqueChannel(prefix);
    const caps = ['batch', 'draft/multiline', 'message-tags', 'server-time'];
    const hub = await connectClient(PRIMARY_SERVER, `${prefix}h`, caps);
    clients.push(hub);
    const leaf = await connectClient(SECONDARY_SERVER, `${prefix}l`, caps);
    clients.push(leaf);
    hub.send(`JOIN ${chan}`);
    leaf.send(`JOIN ${chan}`);
    await hub.waitForJoin(chan);
    await leaf.waitForJoin(chan);
    await sleep(1000);
    return { chan, hub, leaf };
  }

  it('a multiline batch keeps its client tags and its first line when both are long', async () => {
    const { chan, hub, leaf } = await joinPair('w1t5ct');
    const pad = 'p'.repeat(100);
    // Client line 470 bytes. In the old body form the start line carried
    // `+<ref> @+example.com/pad=<100> ` in the body as well: 605 bytes,
    // cut to 512. With the framing and the tags in the tag region the
    // body is 471 bytes.
    const first = longLine(`PRIVMSG ${chan} :`, 'END-FIRST', 470);
    leaf.send(`@+example.com/pad=${pad} BATCH +ml2 draft/multiline ${chan}`);
    leaf.send(`@batch=ml2 PRIVMSG ${chan} :${first}`);
    leaf.send(`@batch=ml2 PRIVMSG ${chan} :tail`);
    leaf.send('BATCH -ml2');

    const open = await hub.waitForParsedLine(
      x => x.command === 'BATCH' && x.params[1] === 'draft/multiline',
      8000,
    );
    expect(open.tags['+example.com/pad']).toBe(pad);
    const b = await hub.waitForBatch('draft/multiline', 8000);
    expect(b.messages.map(m => m.params[1])).toEqual([first, 'tail']);
  }, 30000);

  it('a 3-line batch whose every line is 510 bytes arrives whole on the hub', async () => {
    const { chan, hub, leaf } = await joinPair('w1t5ml');
    // Each client line is exactly 510 bytes (`PRIVMSG <chan> :<text>`).
    // Start, plain and concat continuation each become a 511-byte S2S
    // body (`<num> ML <chan> :<text>`), within the 512-byte tagged cap.
    const lines = [
      longLine(`PRIVMSG ${chan} :`, 'END-ONE'),
      longLine(`PRIVMSG ${chan} :`, 'END-TWO'),
      longLine(`PRIVMSG ${chan} :`, 'END-THREE'),
    ];
    for (const l of lines) {
      expect(`PRIVMSG ${chan} :${l}`.length).toBe(510);
    }
    leaf.send(`BATCH +ml3 draft/multiline ${chan}`);
    leaf.send(`@batch=ml3 PRIVMSG ${chan} :${lines[0]}`);
    leaf.send(`@batch=ml3 PRIVMSG ${chan} :${lines[1]}`);
    leaf.send(`@batch=ml3;draft/multiline-concat PRIVMSG ${chan} :${lines[2]}`);
    leaf.send('BATCH -ml3');

    const b = await hub.waitForBatch('draft/multiline', 8000);
    expect(b.messages.map(m => m.params[1])).toEqual(lines);
    expect(b.messages[2].tags['draft/multiline-concat']).toBeDefined();
  }, 30000);

  it('a multiline DM whose lines are 510 bytes arrives whole on the other server', async () => {
    const caps = ['batch', 'draft/multiline', 'message-tags', 'server-time'];
    const hub = await connectClient(PRIMARY_SERVER, 'w1t5dh', caps);
    clients.push(hub);
    const leaf = await connectClient(SECONDARY_SERVER, 'w1t5dl', caps);
    clients.push(leaf);
    const welcome = hub.allLines.map(l => / 001 (\S+) /.exec(l)).find(m => m);
    if (!welcome) throw new Error('hub client saw no 001');
    const nick = welcome[1];
    await sleep(1000);

    // The remote-DM sender (m_batch.c's target_server relay), not the
    // channel one: same framing, nick target.
    const lines = [
      longLine(`PRIVMSG ${nick} :`, 'END-DM-ONE'),
      longLine(`PRIVMSG ${nick} :`, 'END-DM-TWO'),
    ];
    const pad = 'q'.repeat(100);
    leaf.send(`@+example.com/pad=${pad} BATCH +ml4 draft/multiline ${nick}`);
    leaf.send(`@batch=ml4 PRIVMSG ${nick} :${lines[0]}`);
    leaf.send(`@batch=ml4 PRIVMSG ${nick} :${lines[1]}`);
    leaf.send('BATCH -ml4');

    // The start line's client tag crossed too (,C on the DM sender), and
    // lands on the hub's BATCH opener.
    const open = await hub.waitForParsedLine(
      x => x.command === 'BATCH' && x.params[1] === 'draft/multiline',
      8000,
    );
    expect(open.tags['+example.com/pad']).toBe(pad);
    const b = await hub.waitForBatch('draft/multiline', 8000);
    expect(b.messages.map(m => m.params[1])).toEqual(lines);
  }, 30000);
});
