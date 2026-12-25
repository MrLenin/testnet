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
import { execFileSync } from 'node:child_process';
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

/**
 * Fix round 1 (HIGH, blocker): init_isupport() (s_user.c) -- run at boot
 * and unconditionally on every REHASH (s_conf.c rehash()) -- used to
 * re-add FEAT_CLIENTTAGDENY's raw string verbatim, bypassing both the "+"
 * normalisation and the #600 dedup that set_isupport_clienttagdeny()'s
 * change notify applies.  A config-form "+draft/language" kept
 * advertising "+draft/language" after every REHASH.
 *
 * This needs a value that SURVIVES a REHASH's feature_unmark()/
 * feature_mark() pass (which resets any feature with no F: line back to
 * its default) -- a runtime SET alone does not, since nothing re-marks
 * it during the config re-read.  So this uses an actual `Features {}`
 * config block, injected via the gitsync include every fork container
 * mounts (same mechanism bouncer-self-ban.test.ts and
 * bouncer-member-end-carry.test.ts use for a Kill/Operator block) --
 * `data/ircd.conf` itself is never touched.  The include can be rewritten
 * by a real gitsync pull at any time (GITSYNC_ENABLE/300s on the hub), so
 * the window between append and cleanup is kept short, and a stray
 * marked region a dead run left behind is swept in beforeAll/afterAll.
 */
describe('CLIENTTAGDENY survives a REHASH when set through ircd.conf (hotfix 6 fix round 1, HIGH 1)', () => {
  const HUB_CONTAINER = 'nefarious';
  const HUB_INCLUDE = '/home/nefarious/ircd/gitsync/gitsync.conf';
  const MARK_BEGIN = '\n# clienttagdeny-rehash begin\n';
  const MARK_END = '# clienttagdeny-rehash end\n';

  function readInclude(): string {
    return execFileSync('docker', ['exec', HUB_CONTAINER, 'cat', HUB_INCLUDE], { encoding: 'utf8' });
  }
  function writeInclude(text: string): void {
    execFileSync('docker', ['exec', '-i', HUB_CONTAINER, 'sh', '-c', `cat > ${HUB_INCLUDE}`],
      { input: text, encoding: 'utf8' });
  }
  function withoutOurs(text: string): string {
    let rest = text;
    for (;;) {
      const b = rest.indexOf(MARK_BEGIN);
      if (b < 0) break;
      const e = rest.indexOf(MARK_END, b);
      const end = e < 0 ? rest.length : e + MARK_END.length;
      rest = rest.slice(0, b) + rest.slice(end);
    }
    return rest;
  }
  /** Removes a leftover marked region, if one is there; true if it was. */
  function sweepStrayRegion(): boolean {
    const before = readInclude();
    const swept = withoutOurs(before);
    if (swept === before) return false;
    writeInclude(swept);
    return true;
  }

  const clients: RawSocketClient[] = [];
  const track = (c: RawSocketClient): RawSocketClient => {
    clients.push(c);
    return c;
  };
  let opHub: RawSocketClient;

  async function rehash(): Promise<void> {
    opHub.clearRawBuffer();
    opHub.send('REHASH');
    await opHub.waitForLine(/ 382 /, 10_000);
  }

  beforeAll(async () => {
    opHub = track(await operOn(PRIMARY_SERVER));
    // A run that died mid-case may have left its region in the include
    // (shared by every fork image through the gitsync_data volume) --
    // same pattern as bouncer-self-ban.test.ts. REHASH only if the sweep
    // actually found something: its F: line, if any, is already gone
    // from the live feature until the next REHASH either way, but the
    // 005 token the stray value last set stays up until one happens.
    if (sweepStrayRegion()) await rehash();
  });

  afterAll(async () => {
    // REHASH also when the value is still set: a case's own sweep may have
    // removed the region and then failed before its REHASH, leaving the
    // config value live with nothing left for this sweep to find.
    const swept = sweepStrayRegion();
    if (swept || (await getStr(opHub, 'CLIENTTAGDENY')) !== '') await rehash();
    expect(await getStr(opHub, 'CLIENTTAGDENY'), 'CLIENTTAGDENY unset on the hub when this suite is done').toBe('');
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
  });

  it('a config-form CLIENTTAGDENY value keeps the 005 in spec form across a REHASH', async () => {
    const before = readInclude();
    try {
      writeInclude(before + MARK_BEGIN + 'Features { "CLIENTTAGDENY" = "+draft/language"; };\n' + MARK_END);
      await rehash();

      const { c: a } = await connect('ctdg');
      track(a);
      expect(ctdToken(a.allLines),
        `005 must stay in spec form after a REHASH loaded the config value:\n${a.allLines.filter((l) => / 005 /.test(l)).join('\n')}`)
        .toBe('draft/language');
    } finally {
      sweepStrayRegion();
      await rehash();
    }
  });
});

/**
 * Fix round 2 (MEDIUM, pre-existing): build_isupport_lines() (s_user.c)
 * trusted ircd_snprintf()'s "would-be length without truncation" return
 * value for `used += len` even when the write into `buf + used` was
 * actually truncated. `used`/`usable` were plain `int`, so one ISUPPORT
 * value longer than the room left on the line (~410 bytes on the bed)
 * made `usable - used` go negative -- a huge size_t the next time it
 * reached ircd_snprintf() as a buffer size, or at the final
 * `buf[used] = '\0'`, both landing past buf[BUFSIZE]. Reachable by an
 * operator via config or a runtime SET, no client cooperation needed --
 * CLIENTTAGDENY can run close to BUFSIZE since the rest of hotfix 6.
 *
 * Can't be covered by CMocka: build_isupport_lines() isn't pure (it
 * walks the live #isupport linked list and allocates #isupport_lines
 * SLinks via make_link()/DupString()). This drives it through the
 * ordinary CLIENTTAGDENY SET/005 path instead, with a value sized to
 * exceed one line's budget on its own.
 */
describe('an ISUPPORT value longer than the line budget gets its own line, not a buffer overflow (hotfix 6 fix round 2, stack overflow)', () => {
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

  it('a ~450-byte CLIENTTAGDENY still produces well-formed, in-budget 005 lines', async () => {
    // Distinct short entries (no dedup collapsing): 38 * 11 + 37 commas
    // =~ 455 bytes -- comfortably over the ~412-byte line budget
    // (BUFSIZE - 10 - server name - RPL_ISUPPORT format - NICKLEN) on
    // this bed on its own, the exact shape that used to run `used` past
    // `usable` and past BUFSIZE. Kept well under the 512-byte IRC wire
    // line limit for the SET command itself (`SET CLIENTTAGDENY ` + the
    // value is ~474 bytes here) -- a value that only overflows by being
    // too long to even SEND would test something else entirely.
    const longValue = Array.from({ length: 38 }, (_, i) => `draft/tag${String(i).padStart(2, '0')}`).join(',');
    expect(longValue.length).toBeGreaterThan(412);
    expect(`SET CLIENTTAGDENY ${longValue}`.length).toBeLessThan(500);
    await setCTD(opHub, longValue);
    expect(await getStr(opHub, 'CLIENTTAGDENY')).toBe(longValue);

    const { c } = await connect('ctdh');
    track(c);
    const lines005 = c.allLines.filter((l) => / 005 /.test(l));
    expect(lines005.length, 'at least one 005 line').toBeGreaterThan(0);
    for (const l of lines005) {
      expect(l.length, `005 line within the 512-byte IRC line limit:\n${l}`).toBeLessThanOrEqual(512);
      expect(l, `005 line well-formed (ends with the ISUPPORT trailer):\n${l}`).toMatch(/:are supported by this server$/);
    }

    // The server is still alive and responsive after rendering it --
    // the crash this guards against would have taken the connection
    // (and likely the process) down before this could ever run.
    c.clearRawBuffer();
    c.send('PING :still-here');
    const pong = await c.waitForLine(/PONG/, 5000);
    expect(pong).toMatch(/still-here/);
  });
});
