/**
 * W5 Task 1: relayed channel rows keep their client-only tags.
 *
 * A PRIVMSG/NOTICE relayed in from a fork peer carries its client-only tags
 * (e.g. +reply=<msgid>) in the S2S ,C segment; parse_server() stashes them
 * in cli_s2s_client_tags(link) while that line is handled
 * (ircd/parse.c:1874-1886). server_relay_channel_message/notice already
 * read them before the alias rewrite and use them on the live relay
 * (ircd/ircd_relay.c server_relay_channel_message, server_relay_channel_notice),
 * but passed NULL instead to store_channel_history(), so a federated row
 * lost its client-only tags on storage even though the client that
 * witnessed it live saw them. This asserts a leaf-stored row keeps +reply
 * when the message originated on the hub.
 *
 * Linked bed; `w` is a pool account so the leaf stores under prod's
 * CHATHISTORY_REQUIRE_AUTH as well (the bed runs it off by default, but
 * tests keep at least one authed member in every channel they store).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { uniqueChannel, releaseTestAccount, RawSocketClient } from '../helpers/index.js';
import { HUB, LEAF, authed, plain, say, history, sleep } from '../helpers/chathistory-bed.js';

describe('chathistory relay: client-only tags survive storage', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(() => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  it.each(['PRIVMSG', 'NOTICE'])(
    'a %s relayed from the hub keeps +reply in the leaf row',
    async (cmd) => {
      const chan = uniqueChannel();
      const w = await authed(LEAF, 'rtw', pool);
      clients.push(w);
      w.send(`JOIN ${chan}`);
      await sleep(800);
      const h = await plain(HUB, 'rth');
      clients.push(h);
      h.send(`JOIN ${chan}`);
      await sleep(1000);

      const parent = await say(h, chan, 'parent');
      const child = await say(h, chan, 'child', `+reply=${parent}`, cmd);
      const after = await say(w, chan, 'after');

      const page = await history(w, `BEFORE ${chan} msgid=${after} 1`); // full page: no federation
      expect(page.rows.map((r) => r.msgid)).toEqual([child]);
      expect(page.rows[0].tags['+reply']).toBe(parent);
    },
  );
});
