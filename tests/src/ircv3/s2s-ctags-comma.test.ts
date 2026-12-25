import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
} from '../helpers/index.js';

/**
 * S2S wire hygiene, audit 0.1: in the compact S2S tag region, the `,C`
 * (client-only tags) segment must be the LAST segment and must run to
 * the end of the tag region. Before this fix, `parse_server`'s segment
 * walk ended every segment -- including `,C` -- at the next comma
 * (`ircd/parse.c`'s `case 'C'`, `seg_end = memchr(seg_data, ',', ...)`),
 * so a client-tag value containing a comma was cut there, and a
 * crafted value like `a,Sforged,b` could forge a trailing `,S<sessid>`
 * segment that was never sent.
 *
 * Fixed by making `,C`'s data run to `tagend` unconditionally and
 * stopping the segment walk once `,C` is seen -- stated as a sender
 * rule in `format_s2s_tags_with_client` (send.c): `,C` is always
 * emitted last.
 */
describe('a comma in a client-tag value crosses the link intact and cannot forge a ,S segment', () => {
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

  it('a comma in a client-tag value crosses the link intact and cannot forge a ,S segment', async () => {
    const chan = uniqueChannel('ctcma');
    const hub = await connectClient(PRIMARY_SERVER, 'ccs', ['message-tags']);
    clients.push(hub);
    const leaf = await connectClient(SECONDARY_SERVER, 'cco', ['message-tags']);
    clients.push(leaf);
    hub.send(`JOIN ${chan}`);
    leaf.send(`JOIN ${chan}`);
    await hub.waitForJoin(chan);
    await leaf.waitForJoin(chan);
    await sleep(1000);

    hub.send(`@+draft/react=a,Sforged,b PRIVMSG ${chan} :comma probe`);
    const m = await leaf.waitForParsedLine(
      msg => msg.command === 'PRIVMSG' && msg.params[1] === 'comma probe',
      5000,
    );
    expect(m.tags['+draft/react']).toBe('a,Sforged,b');
  }, 30000);
});
