import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  connectClient,
  connectSlotClient,
  waitParsedServerLines,
  longLine,
  SLOT,
} from '../helpers/index.js';

/**
 * S2S wire hygiene, audit 1.5 (live on prod today): a legacy
 * (non-IRCv3-aware) server link must receive an UNTAGGED copy of a
 * channel message. The bed's stock legacy slot (`nefarious-upstream`,
 * unmodified evilnet/nefarious2 master behind the hub on port 6671)
 * does not parse the `@A...` S2S tag prefix and keeps a hard 512-byte
 * line limit that counts the tag against it -- a client line near the
 * limit arrives with its tail cut once the tag is added. Probed
 * 2026-10-24: the slot parsed `@AaFvJHpgBjAAAaFvJHpgh2 BjAC9 P #tagprobe...
 * :short tagprobe line`, and a 510-byte client PRIVMSG arrived 512 bytes
 * long with its last 23 bytes missing.
 *
 * Fixed in `sendcmdto_channel_butone` / `_with_client_tags` (both the
 * plain-PRIVMSG/NOTICE path and the client-only-tags path, e.g.
 * `@+draft/react=...`), the services-forward arm of each, and
 * `reply_tags`'s remote branch: the next hop's `IsIRCv3Aware` now picks
 * an untagged twin buffer for a legacy link, same idiom as the existing
 * `serv_butone` family's alias/legacy split.
 */
describe('legacy links get untagged copies (audit 1.5)', () => {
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

  it('the stock slot parses no tagged line for a shared channel, and a 510-byte line arrives whole', async () => {
    const since = new Date().toISOString();
    const chan = uniqueChannel('l15');
    const slot = await connectSlotClient('l15s');
    clients.push(slot);
    const hub = await connectClient(PRIMARY_SERVER, 'l15h', ['message-tags']);
    clients.push(hub);
    slot.send(`JOIN ${chan}`);
    hub.send(`JOIN ${chan}`);
    await slot.waitForJoin(chan);
    await hub.waitForJoin(chan);
    await sleep(1000);
    hub.send(`PRIVMSG ${chan} :short probe`);
    hub.send(`PRIVMSG ${chan} :${longLine(`PRIVMSG ${chan} :`, 'END-OF-LONG-PROBE')}`);
    hub.send(`NOTICE ${chan} :notice probe`);
    hub.send(`@+draft/react=x PRIVMSG ${chan} :ctag probe`); // _with_client_tags path
    hub.send(`PRIVMSG ${chan} :.svc probe`); // Forwards "." -> x3.services, behind the slot
    // Each probe's own text, as the slot parses it (the long one by its
    // tail, which also proves the 510-byte line arrived whole).
    const probes = ['short probe', 'END-OF-LONG-PROBE', 'notice probe', 'ctag probe', '.svc probe'];
    const forChan = (ls: string[]): string[] => ls.filter(l => l.includes(chan));
    const ours = forChan(
      await waitParsedServerLines(SLOT.container as 'nefarious-upstream', since, ls =>
        probes.every(p => forChan(ls).some(l => l.endsWith(p))),
      ),
    );
    for (const p of probes) {
      expect(
        ours.some(l => l.endsWith(p)),
        `the slot parsed no channel line ending in "${p}"`,
      ).toBe(true);
    }
    expect(
      ours.filter(l => l.startsWith('@')),
      'tagged lines reached the legacy slot',
    ).toEqual([]);
  }, 60000);
});
