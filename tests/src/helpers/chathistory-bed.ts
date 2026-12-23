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
import { uniqueNick, uniqueChannel, uniqueId } from './cap-bundles.js';
import { getTestAccount, IRC_OPER } from './x3-client.js';
import { authenticateSaslPlain } from './sasl.js';
import { bouncerDisableHold } from './bouncer.js';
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
 * Split the leaf and KEEP it split: a local JUPE of its name on the hub.
 * A plain SQUIT (splitLeaf) lasts at most the leaf's connect frequency
 * (30 s on the bed: it autoconnects); a jupe drops the link and refuses
 * every attempt until it is lifted (releaseLeaf) or `seconds` have passed.
 * The leaf keeps running with no server linked.
 */
export async function holdLeafSplit(opHub: RawSocketClient, seconds: number): Promise<void> {
  opHub.send(`JUPE +${LEAF_NAME} ${seconds} :held split (test)`);
  const gone = await waitLink(opHub, LEAF_NAME, false, 20000);
  if (!gone) throw new Error(`${LEAF_NAME} did not leave LINKS within 20s of the JUPE`);
}

/** Lift the jupe of holdLeafSplit (harmless when there is none) and relink. */
export async function releaseLeaf(opHub: RawSocketClient): Promise<void> {
  opHub.send(`JUPE -${LEAF_NAME} 1 :held split over (test)`);
  await sleep(500);
  await healLeaf(opHub);
}

/** releaseLeaf from a fresh oper, for afterAll: never throws. */
export async function releaseLeafQuietly(): Promise<void> {
  let op: RawSocketClient | null = null;
  try {
    op = await operOn(HUB);
    op.send(`JUPE -${LEAF_NAME} 1 :held split over (test)`);
    await sleep(500);
  } catch (err) {
    console.warn(`could not lift the leaf's jupe on the hub: ${(err as Error).message}`);
  } finally {
    if (op) { try { op.send('QUIT'); op.close(); } catch { /* gone */ } }
  }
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

/** An account the residue's clients log in as. */
export interface ResidueAccount {
  account: string;
  password: string;
}

/** What buildResidue() leaves behind (W5 Task 14). */
export interface Residue {
  chan: string;
  /** `${s}-<id>`: the texts the residue said. */
  t: (s: string) => string;
  /** ISO, 2 s before the channel was created (an AFTER/BETWEEN lower bound). */
  tStart: string;
  /** ISO, after p0/parent and before the leaf's first member joined. */
  tMid: string;
  /** Hub-only rows: said while the leaf had no member. */
  p0: string;
  parent: string;
  /** Rows both stores hold (said on the leaf while the hub still had members). */
  l1: string;
  l2: string;
  l3: string;
  /** The hub's member now (plain, CH_MSG_CAPS); joined at `tH2`. */
  h2: RawSocketClient;
  /** acctB on the hub; it PARTed before the reaction and is still connected. */
  h3: RawSocketClient;
  /** The leaf's member (authed, a pool account), still in the channel. */
  l: RawSocketClient;
  opHub: RawSocketClient;
  opLeaf: RawSocketClient;
  acctA: ResidueAccount;
  acctB: ResidueAccount;
  /** Epoch ms right after h2's JOIN on the hub. */
  tH2: number;
}

/**
 * The children residue (W5 Task 14): a reaction only the leaf holds, to a
 * row only the hub holds.
 *
 *   1. H1 (acctA) creates the channel on the hub; H3 (acctB) joins.
 *   2. H1 says p0 and parent: the leaf has no member, so neither reaches it.
 *   3. tMid; L joins on the leaf and says l1..l3 (both stores keep them).
 *   4. The hub stays a member until tMid + 33 s, so its receive window
 *      covers [creation, tMid] once it closes (a close is backdated 30 s).
 *   5. H3 PARTs, H1 QUITs: the hub has no member.
 *   6. A2 (acctA) joins on the leaf; L reacts to parent (`r`) and to l1
 *      (`r2`).  A channel TAGMSG goes only toward links with members (W5
 *      Task 13): the hub is not sent them and does not store them; the leaf
 *      does.  `r2`'s parent is a row both stores hold, so the leaf declares
 *      it on its own page too (the both-legs case).  A2 QUITs.
 *   7. H2 (plain) joins on the hub (tH2).
 *
 * Every authed client QUITs only after bouncerDisableHold (a held ghost on
 * the hub would keep its window open).  `track` registers each client for
 * the caller's cleanup; `holds` gets the authed ones that stay connected,
 * so the caller disables their hold before it QUITs them.
 */
export async function buildResidue(
  pool: string[],
  opts: {
    track: <T extends RawSocketClient>(c: T) => T;
    holds: RawSocketClient[];
    prefix?: string;
  },
): Promise<Residue> {
  const { track, holds } = opts;
  const prefix = opts.prefix ?? 'kr';
  const chan = uniqueChannel(prefix);
  const id = uniqueId();
  const t = (s: string): string => `${s}-${id}`;
  const account = async (): Promise<ResidueAccount> => {
    const a = await getTestAccount();
    if (a.fromPool) pool.push(a.account);
    return { account: a.account, password: a.password };
  };
  const acctA = await account();
  const acctB = await account();
  const opHub = track(await operOn(HUB));
  const opLeaf = track(await operOn(LEAF));

  const tStart = new Date(Date.now() - 2000).toISOString();
  const h1 = track(await authed(HUB, `${prefix}a`, pool, acctA, CH_MSG_CAPS));
  h1.send(`JOIN ${chan}`);
  await h1.waitForJoin(chan);
  const h3 = track(await authed(HUB, `${prefix}b`, pool, acctB, CH_MSG_CAPS));
  holds.push(h3);
  h3.send(`JOIN ${chan}`);
  await h3.waitForJoin(chan);
  await sleep(300);
  const p0 = await say(h1, chan, t('p0'));
  const parent = await say(h1, chan, t('parent'));
  await sleep(1100);
  const tMidMs = Date.now();
  const tMid = new Date(tMidMs).toISOString();
  await sleep(300);

  const l = track(await authed(LEAF, `${prefix}l`, pool, undefined, CH_MSG_CAPS));
  holds.push(l);
  l.send(`JOIN ${chan}`);
  await l.waitForJoin(chan);
  const l1 = await say(l, chan, t('l1'));
  const l2 = await say(l, chan, t('l2'));
  const l3 = await say(l, chan, t('l3'));

  // The hub's window covers [creation, tMid] once it closes 30 s back.
  const wait = tMidMs + 33_000 - Date.now();
  if (wait > 0) await sleep(wait);
  h3.send(`PART ${chan}`);
  await h3.waitForLine(/ PART /, 5000).catch(() => undefined);
  expect(await bouncerDisableHold(h1), 'H1 hold off').toBe(true);
  h1.send('QUIT');
  await sleep(1000);

  // Account A present via the leaf when the reaction is said.
  const a2 = track(await authed(LEAF, `${prefix}c`, pool, acctA, CH_MSG_CAPS));
  a2.send(`JOIN ${chan}`);
  await a2.waitForJoin(chan);
  await sleep(300);
  const seen = a2.allLines.length;
  l.send(`@+draft/reply=${parent};+draft/react=${t('r')} TAGMSG ${chan}`);
  l.send(`@+draft/reply=${l1};+draft/react=${t('r2')} TAGMSG ${chan}`);
  const deadline = Date.now() + 5000;
  while (!a2.allLines.slice(seen).some((x) => / TAGMSG /.test(x) && x.includes(t('r2')))) {
    if (Date.now() > deadline) throw new Error('the reactions never reached A2 on the leaf');
    await sleep(100);
  }
  await sleep(500);
  expect(await bouncerDisableHold(a2), 'A2 hold off').toBe(true);
  a2.send('QUIT');
  await sleep(1000);

  const h2 = track(await plain(HUB, `${prefix}h`, CH_MSG_CAPS));
  h2.send(`JOIN ${chan}`);
  await h2.waitForJoin(chan);
  const tH2 = Date.now();
  await sleep(300);
  return { chan, t, tStart, tMid, p0, parent, l1, l2, l3, h2, h3, l, opHub, opLeaf, acctA, acctB, tH2 };
}
