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
 *
 * Every reply shape is covered: a short row (CH R), a long row (CH B,
 * chunked: only its first line carries the tags, the requester keeps them
 * for the final chunk) and a compressed row (CH Z: the stored record, tags
 * inside, which the requester used to drop).  Each long/compressed case
 * also checks, in the leaf's parsed server lines, that the hub answered
 * with that line type.  The S2S links are TLS, so the wire itself cannot
 * be read; the leaf runs at debug level and logs every line it parses
 * ("Server Parsing: ...") to its stdout, which `docker logs` reads.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { uniqueChannel, releaseTestAccount, RawSocketClient } from '../helpers/index.js';
import { HUB, LEAF, authed, plain, say, history, sleep } from '../helpers/chathistory-bed.js';
import { run } from '../helpers/bed-control.js';

const LEAF_CONTAINER = 'nefarious2';

/**
 * The CH reply lines for `msgid` the leaf parsed since `since` (ISO time),
 * from its debug log (the container's stdout; never read inside the
 * container).  Polls up to 5s for the log to catch up.
 */
async function leafChLines(since: string, msgid: string): Promise<string[]> {
  const deadline = Date.now() + 5000;
  for (;;) {
    let out = '';
    try {
      out = run('sh', ['-c',
        `docker logs --since ${since} ${LEAF_CONTAINER} 2>&1 | grep -F 'Server Parsing: ' | grep -F ' ${msgid} '`]);
    } catch {
      /* grep found nothing */
    }
    const lines = out.split('\n').filter((l) => / CH [RBZ] /.test(l));
    if (lines.length || Date.now() >= deadline) return lines;
    await sleep(500);
  }
}

/** The CH reply type (R, B or Z) of each line in `lines`, in order. */
function chTypes(lines: string[]): string[] {
  return lines.map((l) => / CH ([RBZ]) /.exec(l)![1]);
}

/**
 * Printable ASCII without the space, drawn at random: about 6.55 bits a
 * byte, so no compressor stores n of them in fewer than ~0.82n bytes.
 */
function noise(n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(0x21 + Math.floor(Math.random() * 94));
  return s;
}

/** Bytes of `c`'s echo of `text` ahead of the text: ":<mask> PRIVMSG <chan> :". */
function echoHead(c: RawSocketClient, text: string): number {
  const echo = c.allLines.find((l) => / PRIVMSG /.test(l) && l.endsWith(` :${text}`));
  if (!echo) throw new Error(`no echo of "${text}"`);
  const body = echo.startsWith('@') ? echo.slice(echo.indexOf(' ') + 1) : echo;
  return body.length - text.length;
}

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

  /*
   * CH B.  send_ch_response base64-encodes any content over 400 bytes
   * (ch_needs_encoding), so this row is never an R line.  Nor can it be a
   * Z line: Z is sent only when the base64 of the stored (compressed)
   * record fits one line beside this row's header -- about 396 base64
   * bytes here (reqid, msgid, time, a 39-byte sender, an account), i.e. a
   * record of at most ~297 bytes -- and over 400 random printable bytes
   * cannot compress below ~330.  Its ~570 base64 bytes take two B lines,
   * so the requester's chunk reassembly carries the first line's tags.
   * The text is sized to the hub's own echo so the line, and the leaf's
   * replay of it under the same mask, fits 510 bytes uncut.
   */
  it('a long reply row (CH B, chunked) keeps +reply', async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const chan = uniqueChannel();
    const h = await authed(HUB, 'fth', pool);
    clients.push(h);
    h.send(`JOIN ${chan}`);
    await sleep(800); // leaf has no member: it stores nothing
    const parent = await say(h, chan, 'parent');
    const text = noise(500 - echoHead(h, 'parent'));
    expect(text.length, 'over 400 bytes: send_ch_response base64-encodes it').toBeGreaterThan(400);
    const child = await say(h, chan, text, `+reply=${parent}`);

    const l = await plain(LEAF, 'ftl');
    clients.push(l);
    l.send(`JOIN ${chan}`);
    await sleep(1000);
    const r = (await history(l, `LATEST ${chan} * 10`)).rows.find((x) => x.msgid === child);
    expect(r, 'child reached the leaf by federation').toBeTruthy();
    expect(r!.text, 'the chunks reassembled whole').toBe(text);
    const types = chTypes(await leafChLines(since, child));
    expect(types, 'the hub answered with chunked CH B lines').toEqual(['B', 'B']);
    expect(r!.tags['+reply']).toBe(parent);
  });

  /*
   * CH Z.  A record over the hub's COMPRESS_THRESHOLD (256 bytes on the
   * bed) is stored compressed when that saves space; 300 'L's do, to well
   * under 150 bytes, whose base64 fits one line, and send_ch_response
   * tries Z before R.  The requester decodes the record, tags inside.
   */
  it('a compressed reply row (CH Z) keeps +reply', async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const chan = uniqueChannel();
    const h = await authed(HUB, 'fth', pool);
    clients.push(h);
    h.send(`JOIN ${chan}`);
    await sleep(800); // leaf has no member: it stores nothing
    const parent = await say(h, chan, 'parent');
    const text = 'L'.repeat(300);
    const child = await say(h, chan, text, `+reply=${parent}`);

    const l = await plain(LEAF, 'ftl');
    clients.push(l);
    l.send(`JOIN ${chan}`);
    await sleep(1000);
    const r = (await history(l, `LATEST ${chan} * 10`)).rows.find((x) => x.msgid === child);
    expect(r, 'child reached the leaf by federation').toBeTruthy();
    expect(r!.text, 'the record decoded whole').toBe(text);
    const types = chTypes(await leafChLines(since, child));
    expect(types, 'the hub answered with one CH Z line').toEqual(['Z']);
    expect(r!.tags['+reply']).toBe(parent);
  });
});
