/**
 * Hotfix 6: CLIENTTAGDENY entries are written WITHOUT the client-only `+`
 * prefix per the IRCv3 message-tags spec (e.g. `*,-draft/react,-draft/reply`).
 *
 * Before the fix (60241cee), the fork's two halves disagreed with each
 * other and with the spec: is_client_tag_denied() (ircd.c) only honoured a
 * positive entry that started with a literal `+`, while
 * set_isupport_clienttagdeny() (ircd_features.c) advertised the operator's
 * string verbatim in the 005. So a spec-form config (`draft/language`, no
 * `+`) was advertised as blocking the tag, but the server actually relayed
 * it -- and a fork-form config (`+draft/language`) blocked the tag, but
 * advertised `+draft/language`, which a spec client compares without the
 * `+`, so the client thought it was allowed.
 *
 * ircd_clienttagdeny_match() (ircd_string.c) now normalises one optional
 * leading `+` away on both positive and negated entries before comparing
 * (spec form and fork form name the same tag), and
 * set_isupport_clienttagdeny() strips it from the 005 too, so both halves
 * agree with each other and with the spec.  RED at 60241cee: case 1 (the
 * tag relayed instead of dropped) and case 2 (the 005 still carrying the
 * `+`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  uniqueNick,
  PRIMARY_SERVER,
} from '../helpers/index.js';
import { operOn, tagOf } from '../helpers/chathistory-bed.js';
import { setFeature } from '../helpers/trim-stats.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** message-tags only -- this suite doesn't need the full chathistory cap set. */
const CAPS = ['message-tags'];

/** Connect, negotiate `caps`, register as `uniqueNick(prefix)`, settle. Returns
 * the client and the nick it registered (RawSocketClient doesn't track its
 * own nick, and the PM target needs it). */
async function connect(prefix: string): Promise<{ c: RawSocketClient; nick: string }> {
  const c = await createRawSocketClient(PRIMARY_SERVER.host, PRIMARY_SERVER.port);
  await c.capLs();
  await c.capReq(CAPS);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001');
  await sleep(300);
  return { c, nick };
}

/** `GET <name>` on a FEAT_STR feature: its string value, or '' if unset
 * (ircd_features.c feature_get: "String value of X: Y" / "String value
 * for X not set"). */
async function getStr(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 5000);
  if (/not set/.test(r.raw)) return '';
  const m = /value of \S+:\s?(.*)$/.exec(r.raw);
  return m ? m[1].trim() : '';
}

/** `SET CLIENTTAGDENY <value>`, or bare (resets to default) when `value` is
 * empty -- feature_set's FEAT_STR case treats a missing argument as "reset
 * to default", which for CLIENTTAGDENY is unset. */
async function setCTD(op: RawSocketClient, value: string): Promise<void> {
  if (value) await setFeature(op, 'CLIENTTAGDENY', value);
  else {
    op.send('SET CLIENTTAGDENY');
    await sleep(500);
  }
}

/** CLIENTTAGDENY's value on a fresh client's 005, or undefined if absent. */
function ctdToken(lines: string[]): string | undefined {
  for (const l of lines) {
    if (!/ 005 /.test(l)) continue;
    const body = l.replace(/^(@\S+ )?:\S+ 005 \S+ /, '').replace(/ :are supported.*$/, '');
    for (const t of body.split(' ')) {
      if (t.startsWith('CLIENTTAGDENY=')) return t.slice('CLIENTTAGDENY='.length);
    }
  }
  return undefined;
}

describe('CLIENTTAGDENY follows the message-tags spec (hotfix 6)', () => {
  const clients: RawSocketClient[] = [];
  const track = (c: RawSocketClient): RawSocketClient => {
    clients.push(c);
    return c;
  };
  let opHub: RawSocketClient;
  let original = '';

  beforeAll(async () => {
    opHub = track(await operOn(PRIMARY_SERVER));
    original = await getStr(opHub, 'CLIENTTAGDENY');
  });

  afterAll(async () => {
    await setCTD(opHub, original);
    expect(await getStr(opHub, 'CLIENTTAGDENY'), 'CLIENTTAGDENY restored to its original value').toBe(original);
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
  });

  it('spec form (no +) blocks the tag, and a fresh 005 advertises it in spec form', async () => {
    await setCTD(opHub, 'draft/language');
    expect(await getStr(opHub, 'CLIENTTAGDENY')).toBe('draft/language');

    const { c: a } = await connect('ctda');
    track(a);
    const { c: b, nick: bNick } = await connect('ctdb');
    track(b);
    expect(ctdToken(a.allLines), `005 CLIENTTAGDENY present:\n${a.allLines.filter((l) => / 005 /.test(l)).join('\n')}`)
      .toBe('draft/language');

    // One TAGMSG carrying both tags: the denied one must be dropped, the
    // other must still arrive (a TAGMSG with no surviving client-only tags
    // is never sent at all -- m_tagmsg.c -- so testing them together avoids
    // ambiguity between "dropped" and "no TAGMSG received for other reasons").
    b.clearRawBuffer();
    a.send(`@+draft/language=x;+draft/react=y TAGMSG ${bNick}`);
    const line = await b.waitForLine(/ TAGMSG /, 8000);
    expect(tagOf(line, '+draft/language'), `+draft/language must not reach B:\n${line}`).toBeUndefined();
    expect(tagOf(line, '+draft/react'), `+draft/react must reach B intact:\n${line}`).toBe('y');
  });

  it('fork form (+tag) still blocks, and the 005 strips the leading +', async () => {
    await setCTD(opHub, '+draft/language');
    expect(await getStr(opHub, 'CLIENTTAGDENY')).toBe('+draft/language');

    const { c: a } = await connect('ctdc');
    track(a);
    const { c: b, nick: bNick } = await connect('ctdd');
    track(b);
    expect(ctdToken(a.allLines), `005 must advertise the spec form, no leading +:\n${a.allLines.filter((l) => / 005 /.test(l)).join('\n')}`)
      .toBe('draft/language');

    b.clearRawBuffer();
    a.send(`@+draft/language=x;+draft/react=y TAGMSG ${bNick}`);
    const line = await b.waitForLine(/ TAGMSG /, 8000);
    expect(tagOf(line, '+draft/language'), `+draft/language must still be blocked:\n${line}`).toBeUndefined();
    expect(tagOf(line, '+draft/react'), `+draft/react must reach B intact:\n${line}`).toBe('y');
  });

  it('*,-draft/react exempts react only', async () => {
    await setCTD(opHub, '*,-draft/react');
    expect(await getStr(opHub, 'CLIENTTAGDENY')).toBe('*,-draft/react');

    const { c: a } = await connect('ctde');
    track(a);
    const { c: b, nick: bNick } = await connect('ctdf');
    track(b);

    b.clearRawBuffer();
    a.send(`@+draft/language=w;+draft/react=z TAGMSG ${bNick}`);
    const line = await b.waitForLine(/ TAGMSG /, 8000);
    expect(tagOf(line, '+draft/language'), `+draft/language must be dropped (deny-all):\n${line}`).toBeUndefined();
    expect(tagOf(line, '+draft/react'), `+draft/react must pass (exempted):\n${line}`).toBe('z');
  });
});
