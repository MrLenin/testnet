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
 * S2S wire hygiene, audit 1.4: the fork's server-line reader
 * (`server_dopacket` in `ircd/packet.c`) must keep a full tagged line, up
 * to `FULL_MSG_SIZE - 1` (8702) bytes, tags included. Before this fix the
 * reader bounded `endp` at `BUFSIZE` (512) regardless of whether the line
 * carried S2S tags, so a tagged near-maximum line arriving from another
 * fork server lost its tail on the receiving side even though the
 * per-region caps in `recv_classify.c` (tag region <=8191, body <=512)
 * had already accepted it off the wire.
 *
 * This probe doesn't need a near-8KB tag -- a line carrying the S2S
 * message-id tag (~24 bytes: `@A<time_7><msgid_14> `) plus a 510-byte
 * body already exceeds the old 512-byte reader bound by 22 bytes, which
 * is enough to prove the reader keeps the whole line.
 */
describe("the fork's server reader keeps a full tagged line (audit 1.4)", () => {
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

  it('a 510-byte channel message from a leaf user reaches a hub client whole', async () => {
    const chan = uniqueChannel('l14');
    const hub = await connectClient(PRIMARY_SERVER, 'l14h', ['message-tags', 'server-time']);
    clients.push(hub);
    const leaf = await connectClient(SECONDARY_SERVER, 'l14l', ['message-tags']);
    clients.push(leaf);
    hub.send(`JOIN ${chan}`);
    leaf.send(`JOIN ${chan}`);
    await hub.waitForJoin(chan);
    await leaf.waitForJoin(chan);
    await sleep(1000);
    const text = longLine(`PRIVMSG ${chan} :`, 'END-OF-LONG-PROBE');
    leaf.send(`PRIVMSG ${chan} :${text}`);
    const m = await hub.waitForParsedLine(x => x.command === 'PRIVMSG' && x.params[0] === chan, 5000);
    expect(m.params[1]).toBe(text);
  }, 30000);
});
