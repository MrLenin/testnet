/**
 * A channel's avatar on its LIST row (evilnet/nefarious2 PR #311 and its
 * fix-ups): a 322 row that names a channel carries
 * `@evilnet.github.io/avatar=<value>`, the channel's PUBLIC draft/metadata-2
 * `avatar` key, to a local client that
 *
 *  - has message-tags,
 *  - is metadata-aware (draft/metadata-2 AND batch), and
 *  - is subscribed to `avatar` (METADATA * SUB avatar),
 *
 * and only when METADATA <channel> GET avatar would give that client the
 * value (the one check, metadata_channel_key_viewable()): a +s channel the
 * client is only invited to is named by LIST but carries no tag.  A private
 * value never goes in the tag.  The operator's LIST_AVATAR_TAG feature
 * (default TRUE) turns the tag off.  No capability of its own.
 *
 * Both LIST paths are covered: the asynchronous one (the paged full list
 * `LIST >0`, and a `LIST #chan*` wildcard: list_next_channels()) and the
 * named one (`LIST #chan`: m_list()).
 *
 * Read against the bed's configuration (data/ircd.conf, data/ircd2.conf),
 * since this file cannot be run where it was written:
 *  - DEFAULT_LIST_PARAM ">4": a bare `LIST` shows only channels of 5 or
 *    more users, so it never names this file's 1-3-user channels.  Every
 *    LIST here carries its own parameter (any parameter replaces the
 *    default): `>0` for the full list.
 *  - LISTDELAY 2: a client may LIST 2 s after it connects (opers bypass).
 *  - LIST_PRIVATE_CHANNELS "(private)": +p channels a client may not see
 *    are listed under that name; row() matches the channel's own name, so
 *    such rows are never taken for ours (the cases use +s, not +p).
 *  - CAP_batch, CAP_message_tags, CAP_draft_metadata_2 are TRUE.
 *  - The `oper` Operator block (both host masks) has `set = yes`, so its
 *    SET / GET of LIST_AVATAR_TAG is allowed; GET answers
 *    `284 <nick> :Boolean value of LIST_AVATAR_TAG: TRUE`.
 *
 * Fresh nicks and channel names per case; the one feature change is
 * restored in `finally`; no KILL.  The bed's LISTDELAY (2 s) is waited out
 * after registration.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, uniqueId, uniqueNick,
  IRC_OPER, parseIRCMessage,
} from '../helpers/index.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const TAG = 'evilnet.github.io/avatar';
const FULL_CAPS = ['batch', 'message-tags', 'draft/metadata-2'];

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

interface Who { c: RawSocketClient; nick: string }

/** A registered client with @a caps, past the bed's LISTDELAY. */
async function client(prefix: string, caps: string[] = FULL_CAPS): Promise<Who> {
  const c = await createClientOnServer(PRIMARY_SERVER);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(caps);
  expect(r.nak, 'CAP REQ').toEqual([]);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await c.waitForNumeric(['376', '422'], 15000).catch(() => undefined);
  await sleep(3000);   // LISTDELAY 2 on the bed
  return { c, nick };
}

/** The lines @a c receives in answer to @a line: everything up to the
 * PONG of a PING sent right behind it (for synchronous commands only). */
async function ex(c: RawSocketClient, line: string, timeout = 15000): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `la${uniqueId()}`;
  c.send(line);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), timeout);
  await sleep(120);   // METADATA_RATE_LIMIT
  return c.allLines.slice(from);
}

/** The paged full list.  Never a bare `LIST`: the bed's DEFAULT_LIST_PARAM
 * (">4") would hide every channel of this file. */
const FULL = '>0';

/** Send `LIST <args>` and return every 322 line up to its 323 (a full or
 * wildcard LIST is answered over several event-loop rounds, so a PING
 * behind it may come back first). */
async function list(c: RawSocketClient, args: string, timeout = 30000): Promise<string[]> {
  const from = c.allLines.length;
  c.clearRawBuffer();
  c.send(`LIST ${args}`);
  await c.waitForLine(/ 323 /, timeout);
  return c.allLines.slice(from).filter(l => / 322 /.test(l));
}

const reChan = (chan: string): string => chan.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&');

/** The one 322 row of @a chan in @a rows (undefined when LIST did not name it). */
function row(rows: string[], chan: string): string | undefined {
  const re = new RegExp(` 322 \\S+ ${reChan(chan)} `, 'i');
  return rows.find(l => re.test(l));
}

/** The avatar tag of @a line, unescaped; undefined when it has none. */
function avatarOf(line: string): string | undefined {
  return parseIRCMessage(line).tags.get(TAG);
}

async function join(w: Who, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
  await w.c.waitForNumeric('366', 10000).catch(() => undefined);
}

async function setAvatar(op: Who, chan: string, rest: string): Promise<void> {
  const lines = await ex(op.c, `METADATA ${chan} SET avatar ${rest}`);
  expect(lines.some(l => / 761 /.test(l)), `SET ${chan} avatar ${rest}: ${lines.join(' | ')}`).toBe(true);
}

async function sub(w: Who): Promise<void> {
  const lines = await ex(w.c, 'METADATA * SUB avatar');
  expect(lines.some(l => / 770 /.test(l)) || lines.some(l => /avatar/.test(l)),
    `SUB avatar: ${lines.join(' | ')}`).toBe(true);
}

/** A channel of @a op's making (op), its avatar set to @a value. */
async function channelWithAvatar(op: Who, value: string, priv = false): Promise<string> {
  const chan = `#la-${uniqueId()}`;
  await join(op, chan);
  await setAvatar(op, chan, priv ? `private :${value}` : `:${value}`);
  return chan;
}

/** A fresh oper (the bed fake-lags an oper's lines). */
async function oper(): Promise<Who> {
  const w = await client('laop');
  w.c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await w.c.waitForNumeric('381', 20000);
  return w;
}

/** `GET <feature>`'s value (284 "... of NAME: VALUE"), '' when unanswered. */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const line = await op
    .waitForLine(new RegExp(` 284 \\S+ :.* of ${name}: `, 'i'), 10_000)
    .catch(() => '');
  return /: (\S+)\s*$/.exec(line)?.[1] ?? '';
}

/** `SET <feature> <value>`, then GET until it reads back (10 s). */
async function setFeature(op: RawSocketClient, name: string, value: string): Promise<void> {
  op.send(`SET ${name} ${value}`);
  for (let i = 0; i < 10; i++) {
    if ((await getFeature(op, name)).toUpperCase() === value.toUpperCase()) return;
    await sleep(1000);
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

describe('LIST rows carry the channel avatar (evilnet.github.io/avatar)', () => {
  it('to a subscribed metadata-aware client: LIST >0, LIST #chan and LIST #chan*, the value escaped on the wire', async () => {
    const id = uniqueId().slice(0, 6);
    // A space and a ';' : escaped as \s and \: on the wire.
    const value = `https://files.example/${id} a;b.webp`;
    const op = await client('lao');
    const chan = await channelWithAvatar(op, value);

    const viewer = await client('lav');
    await sub(viewer);

    // The asynchronous path: the paged full list.
    const all = await list(viewer.c, FULL);
    const r1 = row(all, chan);
    expect(r1, `LIST names ${chan}`).toBeDefined();
    expect(avatarOf(r1!), r1).toBe(value);
    expect(r1!, 'escaped on the wire').toContain(`${TAG}=https://files.example/${id}\\sa\\:b.webp`);

    // The named path: LIST #chan.
    const named = await list(viewer.c, chan);
    const r2 = row(named, chan);
    expect(r2, `LIST ${chan} names it`).toBeDefined();
    expect(avatarOf(r2!), r2).toBe(value);

    // The wildcard form is the asynchronous path too.
    const wild = await list(viewer.c, `${chan}*`);
    const r3 = row(wild, chan);
    expect(r3).toBeDefined();
    expect(avatarOf(r3!), r3).toBe(value);
  }, 120000);

  it('not to a client that is not subscribed to avatar', async () => {
    const op = await client('lao');
    const chan = await channelWithAvatar(op, `https://files.example/${uniqueId()}.webp`);

    // Control: a subscribed client sees it.
    const yes = await client('lay');
    await sub(yes);
    expect(avatarOf(row(await list(yes.c, chan), chan) ?? '')).toBeDefined();

    const no = await client('lan');   // all caps, no SUB
    for (const rows of [await list(no.c, chan), await list(no.c, FULL)]) {
      const r = row(rows, chan);
      expect(r, `LIST names ${chan}`).toBeDefined();
      expect(r!, 'no tag without the subscription').not.toContain(TAG);
    }
  }, 120000);

  it('not to a client without draft/metadata-2 (message-tags and batch only)', async () => {
    const op = await client('lao');
    const chan = await channelWithAvatar(op, `https://files.example/${uniqueId()}.webp`);

    const plain = await client('lam', ['batch', 'message-tags']);
    for (const rows of [await list(plain.c, chan), await list(plain.c, FULL)]) {
      const r = row(rows, chan);
      expect(r, `LIST names ${chan}`).toBeDefined();
      expect(r!, 'no tag without draft/metadata-2').not.toContain(TAG);
    }
  }, 120000);

  it('never a private value, not even to the chanop GET shows it to', async () => {
    const id = uniqueId();
    const op = await client('lao');
    const chan = await channelWithAvatar(op, `https://files.example/PRIV-${id}.webp`, true);
    await sub(op);

    // Control: GET gives the chanop the private value.
    const got = await ex(op.c, `METADATA ${chan} GET avatar`);
    expect(got.some(l => / 761 .* private :.*PRIV-/.test(l)), got.join(' | ')).toBe(true);

    const viewer = await client('lav');
    await sub(viewer);
    for (const w of [op, viewer]) {
      for (const rows of [await list(w.c, chan), await list(w.c, FULL)]) {
        const r = row(rows, chan);
        expect(r, `LIST names ${chan} to ${w.nick}`).toBeDefined();
        expect(r!, 'no tag for a private value').not.toContain(TAG);
        expect(r!).not.toContain(`PRIV-${id}`);
      }
    }
  }, 120000);

  it('not to one LIST names a +s channel to only because it was invited (GET refuses it)', async () => {
    const id = uniqueId();
    const op = await client('lao');
    const chan = await channelWithAvatar(op, `https://files.example/S-${id}.webp`);
    await ex(op.c, `MODE ${chan} +s`);

    // Control: a subscribed member gets the tag on the +s channel's row.
    const member = await client('lamb');
    await sub(member);
    await join(member, chan);
    const mrow = row(await list(member.c, `${chan}*`), chan);
    expect(mrow, 'LIST names the +s channel to a member').toBeDefined();
    expect(avatarOf(mrow!)).toBe(`https://files.example/S-${id}.webp`);

    const invited = await client('lai');
    await sub(invited);
    op.c.send(`INVITE ${invited.nick} ${chan}`);
    await invited.c.waitForLine(new RegExp(`INVITE ${invited.nick} :?${reChan(chan)}`, 'i'), 10000);

    // GET refuses the invited non-member: the channel is no target for it.
    const get = await ex(invited.c, `METADATA ${chan} GET avatar`);
    expect(get.some(l => /FAIL METADATA INVALID_TARGET/.test(l)), get.join(' | ')).toBe(true);

    // LIST still names it (IsInvited), without the tag.
    const r = row(await list(invited.c, `${chan}*`), chan);
    expect(r, 'LIST names the +s channel to the invited client').toBeDefined();
    expect(r!, 'no tag where GET refuses').not.toContain(TAG);
    expect(r!).not.toContain(`S-${id}`);
  }, 120000);

  it('not at all with LIST_AVATAR_TAG off (restored after)', async () => {
    const value = `https://files.example/${uniqueId()}.webp`;
    const op = await client('lao');
    const chan = await channelWithAvatar(op, value);
    const viewer = await client('lav');
    await sub(viewer);

    // Control: on (the default), the tag is there.
    expect(avatarOf(row(await list(viewer.c, chan), chan) ?? '')).toBe(value);

    const o = await oper();
    const before = (await getFeature(o.c, 'LIST_AVATAR_TAG')) || 'TRUE';
    try {
      await setFeature(o.c, 'LIST_AVATAR_TAG', 'FALSE');
      for (const rows of [await list(viewer.c, chan), await list(viewer.c, FULL)]) {
        const r = row(rows, chan);
        expect(r, `LIST names ${chan}`).toBeDefined();
        expect(r!, 'no tag with the setting off').not.toContain(TAG);
      }
    } finally {
      await setFeature(o.c, 'LIST_AVATAR_TAG', before);
    }

    // And back on.
    expect(avatarOf(row(await list(viewer.c, chan), chan) ?? '')).toBe(value);
  }, 150000);
});
