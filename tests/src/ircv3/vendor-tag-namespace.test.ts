/**
 * Hotfix 6, part 2 (2026-11-09): is_reserved_vendor_tag() (ircd.c) used to
 * drop EVERY client-sent tag starting with `+evilnet.github.io/`, reserving
 * the whole namespace to the server. That namespace is this fork's own
 * (evilnet), so Seance -- itself an evilnet project -- legitimately wants
 * ordinary client-only tags under it too, e.g.
 * `+evilnet.github.io/machine-translated`. User decision: reserve only the
 * specific NAMES the server itself writes and trusts there --
 * `sid` (the PM-history auth marker; SECURITY-relevant, forging it would
 * grant access to another session's PM history), `ssid`, `rsid`, and
 * `chathistory-gap` -- and let the rest of the namespace through as an
 * ordinary client-only tag. `+afternet.org/` stays reserved whole (legacy).
 *
 * ircd_reserved_vendor_tag() (ircd_string.c) is the single source of truth
 * both parse.c's capture-time gate (is_reserved_vendor_tag) and
 * m_chathistory.c's strip_internal_tags() now call.
 *
 * RED at 60241cee: `+evilnet.github.io/machine-translated` never reaches
 * the other client at all (dropped silently, same as a reserved `sid`).
 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  uniqueNick,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  type ServerConfig,
} from '../helpers/index.js';
import { tagOf } from '../helpers/chathistory-bed.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CAPS = ['message-tags'];

/** Connect to `server`, negotiate `CAPS`, register as `uniqueNick(prefix)`,
 * settle. Returns the client and the nick it registered (RawSocketClient
 * doesn't track its own nick, and the PM target needs it). */
async function connect(server: ServerConfig, prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs();
  await c.capReq(CAPS);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001');
  await sleep(300);
  return { c, nick };
}

describe('reserved vendor tags: only the server-written NAMES, not the whole namespace (hotfix 6 part 2)', () => {
  const clients: RawSocketClient[] = [];
  const track = (c: RawSocketClient): RawSocketClient => {
    clients.push(c);
    return c;
  };

  afterAll(() => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
  });

  it('an ordinary +evilnet.github.io/ tag reaches the other client, same server (TAGMSG and PRIVMSG)', async () => {
    const { c: a } = await connect(PRIMARY_SERVER, 'vtna');
    track(a);
    const { c: b, nick: bNick } = await connect(PRIMARY_SERVER, 'vtnb');
    track(b);

    b.clearRawBuffer();
    a.send(`@+evilnet.github.io/machine-translated=1 TAGMSG ${bNick}`);
    const tagLine = await b.waitForLine(/ TAGMSG /, 8000);
    expect(tagOf(tagLine, '+evilnet.github.io/machine-translated'),
      `machine-translated must reach B via TAGMSG, same server:\n${tagLine}`).toBe('1');

    b.clearRawBuffer();
    a.send(`@+evilnet.github.io/machine-translated=1 PRIVMSG ${bNick} :hola`);
    const privLine = await b.waitForLine(/ PRIVMSG /, 8000);
    expect(tagOf(privLine, '+evilnet.github.io/machine-translated'),
      `machine-translated must reach B via PRIVMSG, same server:\n${privLine}`).toBe('1');
  });

  it('an ordinary +evilnet.github.io/ tag reaches the other client across the hub and the leaf', async () => {
    if (!(await isSecondaryServerAvailable())) return;

    const { c: a } = await connect(PRIMARY_SERVER, 'vtnc');
    track(a);
    const { c: b, nick: bNick } = await connect(SECONDARY_SERVER, 'vtnd');
    track(b);
    await sleep(500); // let the leaf's NICK burst to the hub settle

    b.clearRawBuffer();
    a.send(`@+evilnet.github.io/machine-translated=1 TAGMSG ${bNick}`);
    const tagLine = await b.waitForLine(/ TAGMSG /, 8000);
    expect(tagOf(tagLine, '+evilnet.github.io/machine-translated'),
      `machine-translated must reach B via TAGMSG, hub -> leaf:\n${tagLine}`).toBe('1');

    b.clearRawBuffer();
    a.send(`@+evilnet.github.io/machine-translated=1 PRIVMSG ${bNick} :hola`);
    const privLine = await b.waitForLine(/ PRIVMSG /, 8000);
    expect(tagOf(privLine, '+evilnet.github.io/machine-translated'),
      `machine-translated must reach B via PRIVMSG, hub -> leaf:\n${privLine}`).toBe('1');
  });

  it('+evilnet.github.io/sid is still dropped (the PM-history auth marker stays unforgeable)', async () => {
    const { c: a } = await connect(PRIMARY_SERVER, 'vtne');
    track(a);
    const { c: b, nick: bNick } = await connect(PRIMARY_SERVER, 'vtnf');
    track(b);

    // Paired with an ordinary tag so the TAGMSG still has a surviving
    // client-only tag and is relayed at all (m_tagmsg.c drops the whole
    // message, silently, when every client-only tag was denied/reserved).
    b.clearRawBuffer();
    a.send(`@+evilnet.github.io/sid=forged;+evilnet.github.io/machine-translated=1 TAGMSG ${bNick}`);
    const line = await b.waitForLine(/ TAGMSG /, 8000);
    expect(tagOf(line, '+evilnet.github.io/sid'), `a client-forged sid must be dropped:\n${line}`).toBeUndefined();
    expect(tagOf(line, '+evilnet.github.io/machine-translated'),
      `the ordinary tag alongside it must still pass:\n${line}`).toBe('1');
  });
});
