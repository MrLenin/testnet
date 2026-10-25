import { describe, it, expect, afterAll } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  connectSlotClient,
  createIrcOper,
  ensureLinked,
  linkPresentSettled,
  LEAF_NAME,
  longLine,
  parsedServerLines,
  waitParsedServerLines,
  SLOT,
} from '../helpers/index.js';

/**
 * S2S wire hygiene, audit 0.1 (sender cap): no S2S line body may exceed
 * the receiving fork server's 512-byte body cap. Before this fix an
 * over-long S2S body (server framing adds bytes the client never sent --
 * an ML start line adds 16, a NOTICE adds 1 -- on top of a client body
 * that may itself already be the full 512 bytes, `recv_classify.c:43`)
 * made the peer drop the whole link with "Excess Flood: S2S body exceeds
 * 512" (`s_bsd.c:1206-1207`).
 *
 * Ruling P1 (controller, 2026-10-24): the cap depends on whether the
 * line is tagged. A tagged S2S line is capped at 512 body bytes (the
 * fork receiver's `msg_cap = BUFSIZE`); an untagged line keeps the
 * pre-existing 510-byte rule for legacy peers. `msgq_vmake` applies
 * `ircd_line_body_clamp(line, len, tagged ? BUFSIZE : BUFSIZE - 2)` to
 * every line bound for a server (or &me) -- truncating, never FAILing,
 * since the overflow comes from server-side framing the client could
 * not have predicted.
 */
describe('no S2S line body exceeds the receiving fork server\'s cap (audit 0.1)', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];

  afterAll(async () => {
    for (const client of clients) {
      try {
        client.send('QUIT');
        client.close();
      } catch {
        /* ignore */
      }
    }
    clients.length = 0;

    // This suite's whole point is to probe the hub-leaf link under an
    // over-long S2S body; a bug here drops the link outright. Leave the
    // bed in a good state for whoever runs next.
    try {
      const oper = await createIrcOper(PRIMARY_SERVER);
      await ensureLinked(oper, LEAF_NAME);
      oper.send('QUIT');
      oper.close();
    } catch {
      /* best-effort relink; nothing more to do if this fails */
    }
  }, 90_000);

  it(
    'a multiline batch whose first line is at the client maximum keeps the hub-leaf link',
    async () => {
      const chan = uniqueChannel('w1t3ml');
      const oper = await createIrcOper(PRIMARY_SERVER);
      clients.push(oper);
      const hub = await connectClient(PRIMARY_SERVER, 'w1t3h', [
        'batch',
        'draft/multiline',
        'message-tags',
        'server-time',
      ]);
      clients.push(hub);
      const leaf = await connectClient(SECONDARY_SERVER, 'w1t3l', [
        'batch',
        'draft/multiline',
        'message-tags',
      ]);
      clients.push(leaf);
      hub.send(`JOIN ${chan}`);
      leaf.send(`JOIN ${chan}`);
      await hub.waitForJoin(chan);
      await leaf.waitForJoin(chan);
      await sleep(1000);

      // Client body 510 bytes. With the ML framing in the body this was a
      // 526-byte S2S body (16-byte overhead), over the 512-byte fork cap;
      // Task 5 moved the framing into the tag region (`,M<flag><ref>`), so
      // it is a 511-byte body and arrives whole.
      const first = longLine(`PRIVMSG ${chan} :`, 'END-FIRST');
      leaf.send(`BATCH +ml1 draft/multiline ${chan}`);
      leaf.send(`@batch=ml1 PRIVMSG ${chan} :${first}`);
      leaf.send(`@batch=ml1 PRIVMSG ${chan} :second line`);
      leaf.send('BATCH -ml1');

      const b = await hub.waitForBatch('draft/multiline', 8000);
      const got = b.messages.map(m => m.params[1]);
      // Task 5 (audit 0.1): the ML framing rides in the tag region, so
      // the first line arrives whole, not cut by the framing overhead.
      expect(got[0]).toBe(first);
      expect(got[1]).toBe('second line');
      expect(await linkPresentSettled(oper, LEAF_NAME)).toBe(true);
    },
    30000,
  );

  it(
    'a 512-byte channel NOTICE from a leaf user keeps the link and arrives cut to a 512-byte S2S body',
    async () => {
      const since = new Date().toISOString();
      const chan = uniqueChannel('w1t3no');
      const oper = await createIrcOper(PRIMARY_SERVER);
      clients.push(oper);
      const hub = await connectClient(PRIMARY_SERVER, 'w1t3nh', []);
      clients.push(hub);
      const leaf = await connectClient(SECONDARY_SERVER, 'w1t3nl', []);
      clients.push(leaf);
      hub.send(`JOIN ${chan}`);
      leaf.send(`JOIN ${chan}`);
      await hub.waitForJoin(chan);
      await leaf.waitForJoin(chan);
      await sleep(1000);

      // Client body 512 bytes (recv_classify.c's msg_cap) -> S2S body
      // 513 bytes (`<num> O ` is one byte longer than `NOTICE `), cut
      // to 512 (the hub-leaf link is a fork-to-fork, IRCv3-aware link,
      // so the wire line is tagged -- Ruling P1: cut by exactly one
      // byte off the body).
      //
      // Measured on the wire (the hub's "Server Parsing:" debug log for
      // what it parsed off the leaf link), not via the hub's own re-send
      // to a local client: that re-send carries its own ":nick!user@host"
      // prefix, which on this bed's cloaked hostnames is long enough to
      // trip the pre-existing, unrelated client-bound 510-byte *total
      // line* clamp well before the S2S-level cut point -- a different
      // concern from the one this task fixes.
      const text = longLine(`NOTICE ${chan} :`, 'END-NOTICE', 512);
      leaf.send(`NOTICE ${chan} :${text}`);
      await sleep(1500);

      const marker = `${chan} :`;
      const lines = parsedServerLines('nefarious', since).filter(l => l.includes(marker));
      expect(lines.length, 'the hub parsed no S2S line for the NOTICE').toBeGreaterThanOrEqual(1);
      const line = lines[0];
      const body = line.slice(line.indexOf(marker) + marker.length);
      expect(body).toBe(text.slice(0, text.length - 1));
      expect(await linkPresentSettled(oper, LEAF_NAME)).toBe(true);
    },
    30000,
  );

  it(
    'the S2S cut never splits a UTF-8 sequence',
    async () => {
      const since = new Date().toISOString();
      const chan = uniqueChannel('w1t3u8');
      const oper = await createIrcOper(PRIMARY_SERVER);
      clients.push(oper);
      const hub = await connectClient(PRIMARY_SERVER, 'w1t3u8h', []);
      clients.push(hub);
      const leaf = await connectClient(SECONDARY_SERVER, 'w1t3u8l', []);
      clients.push(leaf);
      hub.send(`JOIN ${chan}`);
      leaf.send(`JOIN ${chan}`);
      await hub.waitForJoin(chan);
      await leaf.waitForJoin(chan);
      await sleep(1000);

      // uniqueChannel always returns a 16-byte name ("#" + a 6-char
      // prefix + "-" + 8 hex), so head = "NOTICE " (7) + chan (16) +
      // " :" (2) = 25 bytes -- verify that rather than trust it, since
      // the whole point of this case depends on the exact byte count.
      const head = `NOTICE ${chan} :`;
      if (head.length !== 25) {
        throw new Error(`expected a 25-byte head, got ${head.length} (${head})`);
      }

      // Client line: head(25) + 'a'(1) + 243 x 'e-acute' (486 UTF-8
      // bytes) = 512 bytes -- exactly recv_classify's client cap, not
      // over it. The S2S relay's header is 1 byte longer than the
      // client's ("<5-char numnick> O " vs "NOTICE "), so the body on
      // the wire is 513 bytes -- 1 OVER the tagged 512-byte cap, and
      // that 513th byte is a continuation byte: body byte 512
      // (1-indexed) is the lead byte of the last 'e-acute' and byte 513
      // is its continuation. The clamp's back-off drops that whole last
      // char, keeping 511 body bytes -- 'a' + 242 x 'e-acute' once the
      // fixed 26-byte S2S header ("<numnick> O <chan> :") is stripped
      // back off.
      const text = 'a' + 'é'.repeat(243);
      leaf.send(`${head}${text}`);
      await sleep(1500);

      // Read the body at wire level (the hub's "Server Parsing:" debug
      // log for what it parsed off the leaf link), same as the NOTICE
      // case above -- the hub's own re-send to a local client is cut
      // again by the unrelated, pre-existing client-bound total-line
      // clamp (the cloaked-host prefix), which would make an exact-match
      // assertion against that re-send meaningless here.
      const marker = `${chan} :`;
      const lines = parsedServerLines('nefarious', since).filter(l => l.includes(marker));
      expect(lines.length, 'the hub parsed no S2S line for the NOTICE').toBeGreaterThanOrEqual(1);
      const line = lines[0];
      const body = line.slice(line.indexOf(marker) + marker.length);
      expect(body).not.toContain('�');
      expect(body).toBe(text.slice(0, text.length - 1)); // drops the last whole 'e-acute'
      expect(await linkPresentSettled(oper, LEAF_NAME)).toBe(true);
    },
    30000,
  );

  it(
    'the untagged cut toward the legacy slot never leaves a dangling UTF-8 lead byte',
    async () => {
      const since = new Date().toISOString();
      const chan = uniqueChannel('w1f1u8');
      const slot = await connectSlotClient('w1f1s');
      clients.push(slot);
      const hub = await connectClient(PRIMARY_SERVER, 'w1f1h', []);
      clients.push(hub);
      slot.send(`JOIN ${chan}`);
      hub.send(`JOIN ${chan}`);
      await slot.waitForJoin(chan);
      await hub.waitForJoin(chan);
      await sleep(1000);

      // head = "NOTICE " (7) + chan (16) + " :" (2) = 25 bytes; checked,
      // not assumed -- every byte count below hangs on it.
      const head = `NOTICE ${chan} :`;
      if (head.length !== 25) {
        throw new Error(`expected a 25-byte head, got ${head.length} (${head})`);
      }

      // Client line: head (25) + 483 x 'a' + 'e-acute' (2 UTF-8 bytes) =
      // 510 bytes. Toward the slot the hub sends the UNTAGGED copy (the
      // slot is not IRCv3-aware), whose header "<5-char numnick> O " is one
      // byte longer than "NOTICE ": a 511-byte body, one over the 510-byte
      // untagged cap. Body byte 511 (1-indexed) is the continuation byte of
      // the 'e-acute' and byte 510 its lead byte, so a byte-exact cut keeps
      // a dangling 0xC3; the UTF-8 back-off drops the whole character and
      // the slot parses exactly the 483 'a's.
      const text = 'a'.repeat(483) + 'é';
      if (Buffer.byteLength(head + text) !== 510) {
        throw new Error(`expected a 510-byte client line, got ${Buffer.byteLength(head + text)}`);
      }
      hub.send(`${head}${text}`);

      const marker = `${chan} :`;
      const lines = (
        await waitParsedServerLines(SLOT.container, since, ls =>
          ls.some(l => l.includes(marker)),
        )
      ).filter(l => l.includes(marker));
      expect(lines.length, 'the slot parsed no S2S line for the NOTICE').toBeGreaterThanOrEqual(1);
      const line = lines[0];
      expect(line.startsWith('@'), 'the slot got a tagged line').toBe(false);
      const body = line.slice(line.indexOf(marker) + marker.length);
      // A dangling 0xC3 before the line end reads back as U+FFFD.
      expect(body).not.toContain('�');
      expect(body).toBe('a'.repeat(483));
    },
    30000,
  );
});
