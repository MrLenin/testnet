/**
 * Shared helpers for the W5 history-federation suite (chathistory federation
 * between the hub `nefarious` (F1) and the leaf `nefarious2` (F2) on the bed's
 * prod graph). Every W5 task file imports from here instead of redefining its
 * own connect/query/split plumbing.
 *
 * `HUB` / `LEAF` are the existing primary/secondary server records
 * (ircv3-client.ts), under the names the bed topology itself uses (hub
 * `nefarious`, leaf `nefarious2`). `LEAF_NAME`, `acrossLeafSplit`,
 * `leafLinked`, `waitLink` and `ircOper` are re-exported from the existing
 * s2s-wire/bed-control/topology helpers so a W5 test needs only this one
 * import.
 *
 * Bodies lifted from chathistory-partial.test.ts:29-80 (query/authed/plain/
 * operOn/splitLeaf/healLeaf) and chathistory-redact-catchup.test.ts:27-96
 * (tag/say/pageView/until), generalized where the brief calls for it
 * (history() reports NOTICE rows too, not just PRIVMSG; authed() takes an
 * optional given account and a caps override; splitLeaf/healLeaf take only
 * the hub's oper and skip the extra settle, for Task 7's back-to-back
 * relink).
 */
import { expect } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  type ServerConfig,
} from './ircv3-client.js';
import { uniqueNick } from './cap-bundles.js';
import { getTestAccount, IRC_OPER } from './x3-client.js';
import { authenticateSaslPlain } from './sasl.js';
import { LEAF_NAME } from './s2s-wire.js';
import { acrossLeafSplit, leafLinked } from './bed-control.js';
import { waitLink, ircOper } from './topology.js';

export { LEAF_NAME, acrossLeafSplit, leafLinked, waitLink, ircOper };

/** The bed's hub (nefarious, F1) -- the existing primary server record. */
export const HUB: ServerConfig = PRIMARY_SERVER;
/** The bed's leaf (nefarious2, F2) -- the existing secondary server record. */
export const LEAF: ServerConfig = SECONDARY_SERVER;

/** draft/chathistory-partial, the partial-page tag. */
const PARTIAL = 'evilnet.github.io/chathistory-partial';

/** The full chathistory-relevant cap set W5 tests negotiate by default. */
export const CH_CAPS = [
  'draft/chathistory',
  'batch',
  'server-time',
  'message-tags',
  'echo-message',
  'draft/event-playback',
  'draft/message-redaction',
];

/**
 * CH_CAPS without draft/event-playback, for tests whose page counts must not
 * include JOIN/PART rows (those are stored and counted toward a page limit
 * even though they are only emitted with that cap -- see test-writing skill).
 */
export const CH_MSG_CAPS = CH_CAPS.filter((c) => c !== 'draft/event-playback');

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Poll `fn` every 2s until `ok(result)` holds or `timeoutMs` passes.
 * Throws with the last value seen on timeout.
 */
export async function until<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  for (;;) {
    last = await fn();
    if (ok(last)) return last;
    if (Date.now() >= deadline) {
      throw new Error(`until: still ${JSON.stringify(last)} after ${timeoutMs}ms`);
    }
    await sleep(2000);
  }
}

/** The value of message tag `name` on a raw `@tags ... ` line, or undefined. */
export function tagOf(line: string, name: string): string | undefined {
  if (!line.startsWith('@')) return undefined;
  for (const kv of line.slice(1).split(' ', 1)[0].split(';')) {
    if (kv.startsWith(name + '=')) return kv.slice(name.length + 1);
  }
  return undefined;
}

/** Every message tag on a raw `@tags ... ` line, keyed by name ('' for a bare tag). */
function allTags(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!line.startsWith('@')) return out;
  for (const kv of line.slice(1).split(' ', 1)[0].split(';')) {
    const i = kv.indexOf('=');
    out[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? '' : kv.slice(i + 1);
  }
  return out;
}

/**
 * Connect a raw client to `server` with `caps` (no SASL), register as
 * `uniqueNick(prefix)`, and settle 300ms past 001.
 */
export async function plain(
  server: ServerConfig,
  prefix: string,
  caps: string[] = CH_CAPS,
): Promise<RawSocketClient> {
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs();
  await c.capReq(caps);
  c.capEnd();
  c.register(uniqueNick(prefix));
  await c.waitForNumeric('001');
  await sleep(300);
  return c;
}

/**
 * Connect a raw client to `server`, SASL-authenticate (a given
 * `{account, password}`, else a fresh pool account -- pushed onto `pool` so
 * the caller's afterEach can release it), register as `uniqueNick(prefix)`,
 * and settle 300ms past 001.
 */
export async function authed(
  server: ServerConfig,
  prefix: string,
  pool: string[],
  acct?: { account: string; password: string },
  caps: string[] = CH_CAPS,
): Promise<RawSocketClient> {
  let account: string;
  let password: string;
  if (acct) {
    account = acct.account;
    password = acct.password;
  } else {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    account = a.account;
    password = a.password;
  }
  const c = await createRawSocketClient(server.host, server.port);
  await c.capLs();
  await c.capReq([...caps, 'sasl']);
  const r = await authenticateSaslPlain(c, account, password);
  if (!r.success) throw new Error(`SASL failed: ${r.error}`);
  c.capEnd();
  c.register(uniqueNick(prefix));
  await c.waitForNumeric('001');
  await sleep(300);
  return c;
}

/** A plain client on `server`, OPERed up (IRC_OPER, no AuthServ login). */
export async function operOn(server: ServerConfig): Promise<RawSocketClient> {
  const c = await plain(server, 'pop');
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 8000);
  return c;
}

/**
 * SQUIT the leaf from the hub's oper, wait (<=20s) for it to leave LINKS.
 * No settle sleep -- for Task 7's back-to-back relink, which chains this
 * with healLeaf() without the extra wait acrossLeafSplit() adds.
 */
export async function splitLeaf(opHub: RawSocketClient): Promise<void> {
  opHub.send(`SQUIT ${LEAF_NAME} :w5 history federation test`);
  const gone = await waitLink(opHub, LEAF_NAME, false, 20000);
  if (!gone) throw new Error(`${LEAF_NAME} did not leave LINKS within 20s of SQUIT`);
}

/**
 * CONNECT the leaf back from the hub's oper, wait (<=60s) for it to return
 * to LINKS. No settle sleep -- see splitLeaf().
 */
export async function healLeaf(opHub: RawSocketClient): Promise<void> {
  opHub.send(`CONNECT ${LEAF_NAME}`);
  const back = await waitLink(opHub, LEAF_NAME, true, 60000);
  if (!back) throw new Error(`${LEAF_NAME} did not return to LINKS within 60s of CONNECT`);
}

/**
 * Send `cmd` (PRIVMSG by default) with optional client-only `clientTags`
 * (e.g. `+reply=<msgid>`) to `target` on `c`, and return the msgid from its
 * own echo.
 */
export async function say(
  c: RawSocketClient,
  target: string,
  text: string,
  clientTags?: string,
  cmd = 'PRIVMSG',
): Promise<string> {
  const start = c.allLines.length;
  const prefix = clientTags ? `@${clientTags} ` : '';
  c.send(`${prefix}${cmd} ${target} :${text}`);
  const deadline = Date.now() + 5000;
  const cmdRe = new RegExp(` ${cmd} `);
  while (Date.now() < deadline) {
    await sleep(100);
    const echo = c.allLines.slice(start).find((l) => cmdRe.test(l) && l.includes(text));
    if (echo) {
      const id = tagOf(echo, 'msgid');
      expect(id, `echo carries a msgid:\n${echo}`).toBeTruthy();
      return id!;
    }
  }
  throw new Error(`no echo for "${text}"`);
}

/** One stored row: its command, msgid, full tag set, and text. */
export interface Row {
  cmd: string;
  msgid: string;
  tags: Record<string, string>;
  text: string;
}

/**
 * Run `CHATHISTORY <args>` on `c` and parse the reply: every PRIVMSG/NOTICE
 * row in the batch (with its tags), whether the opening batch tags carry
 * draft/chathistory-partial, and whether they carry draft/chathistory-end.
 */
export async function history(
  c: RawSocketClient,
  args: string,
): Promise<{ rows: Row[]; partial: boolean; end: boolean }> {
  const start = c.allLines.length;
  c.send(`CHATHISTORY ${args}`);
  await c.waitForLine(/:\S+ BATCH -hist\d+\s*$|FAIL CHATHISTORY/, 12000);
  const lines = c.allLines.slice(start);
  const opener = lines.find((l) => /BATCH \+hist\d+ chathistory/.test(l)) ?? '';
  const rows: Row[] = lines
    .filter((l) => /^@[^ ]*batch=hist/.test(l) && / (PRIVMSG|NOTICE) /.test(l))
    .map((l) => {
      const m = / (PRIVMSG|NOTICE) \S+ :/.exec(l);
      const cmd = m ? m[1] : '';
      const text = l.replace(/^.* (PRIVMSG|NOTICE) \S+ :/, '');
      const tags = allTags(l);
      return { cmd, msgid: tags.msgid ?? '', tags, text };
    });
  const openerTags = opener.startsWith('@') ? opener.slice(1).split(' ', 1)[0] : '';
  const parts = openerTags.split(';');
  return { rows, partial: parts.includes(PARTIAL), end: parts.includes('draft/chathistory-end') };
}

/** How a fresh member's page on `server` sees the row at `msgid`/`text`. */
export async function pageView(
  server: ServerConfig,
  chan: string,
  msgid: string,
  text: string,
): Promise<{ contentVisible: boolean; redactRows: number }> {
  const c = await plain(server, 'rcp', CH_MSG_CAPS);
  try {
    c.send(`JOIN ${chan}`);
    await sleep(700);
    const start = c.allLines.length;
    c.send(`CHATHISTORY LATEST ${chan} * 30`);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await sleep(150);
      if (c.allLines.slice(start).some((l) => / BATCH -/.test(l))) break;
    }
    const lines = c.allLines.slice(start);
    return {
      contentVisible: lines.some((l) => / PRIVMSG /.test(l) && l.includes(text)),
      redactRows: lines.filter((l) => / REDACT /.test(l) && l.includes(msgid)).length,
    };
  } finally {
    try {
      c.send('QUIT');
      c.close();
    } catch {
      /* already gone */
    }
  }
}
