/**
 * W5 Task 2: federated rows carry their client-only tags.
 *
 * A CHATHISTORY page that a server fills from a peer's store reaches it as
 * CH R / CH B / CH Z lines.  The responder's row keeps its client-only tags
 * (+reply=<msgid>, reactions, ...), but the R line and the B lines went out
 * with no tag region, so the requester rebuilt the row without them: a
 * reply fetched through federation lost its +reply.  The R line and the
 * first B line now carry them in the compact tag region,
 * `@A<row time><row msgid>,C<client tags>` (,C is the terminal segment, so a
 * tag value may hold a comma), and the requester's row keeps them.
 *
 * Shape: the hub stores (an authenticated member is there); the leaf has
 * no member while the rows are said, so it stores nothing and a member who
 * joins later can see them only through federation from the hub.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { uniqueChannel, releaseTestAccount, RawSocketClient } from '../helpers/index.js';
import { HUB, LEAF, authed, plain, say, history, sleep } from '../helpers/chathistory-bed.js';

describe('chathistory federation: client-only tags survive the CH reply', () => {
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

  it('rows federated from the hub keep +reply', async () => {
    const chan = uniqueChannel();
    const h = await authed(HUB, 'fth', pool);
    clients.push(h);
    h.send(`JOIN ${chan}`);
    await sleep(800); // leaf has no member: it stores nothing
    const parent = await say(h, chan, 'parent');
    const child = await say(h, chan, 'child', `+reply=${parent}`);

    const l = await plain(LEAF, 'ftl');
    clients.push(l);
    l.send(`JOIN ${chan}`);
    await sleep(1000);
    const r = (await history(l, `LATEST ${chan} * 10`)).rows.find((x) => x.msgid === child);
    expect(r, 'child reached the leaf by federation').toBeTruthy();
    expect(r!.tags['+reply']).toBe(parent);
  });

  it('a tag value with a comma survives federation', async () => {
    const chan = uniqueChannel();
    const h = await authed(HUB, 'fth', pool);
    clients.push(h);
    h.send(`JOIN ${chan}`);
    await sleep(800); // leaf has no member: it stores nothing
    const parent = await say(h, chan, 'parent');
    const child = await say(h, chan, 'child', `+reply=${parent};+w5/t=a,b`);

    // The hub's own row holds the tag, so a miss on the leaf is the wire's.
    const own = (await history(h, `LATEST ${chan} * 10`)).rows.find((x) => x.msgid === child);
    expect(own, 'the hub stored the child').toBeTruthy();
    expect(own!.tags['+w5/t'], 'the hub stored the tag').toBe('a,b');

    const l = await plain(LEAF, 'ftl');
    clients.push(l);
    l.send(`JOIN ${chan}`);
    await sleep(1000);
    const r = (await history(l, `LATEST ${chan} * 10`)).rows.find((x) => x.msgid === child);
    expect(r, 'child reached the leaf by federation').toBeTruthy();
    expect(r!.tags['+reply']).toBe(parent);
    expect(r!.tags['+w5/t']).toBe('a,b');
  });
});
