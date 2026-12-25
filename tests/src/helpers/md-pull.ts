/**
 * Read an account's STORED metadata rows over S2S, as a fake P10 leaf
 * (helpers/fake-server.ts) pulling them from the hub.
 *
 * Fingerprinted wire: `MD ? <seq> R <account>=<fp>` (fingerprint
 * `0.0000000000000000` = "I hold nothing, send everything"); the answer is a
 * page of rows, then `MD + <seq> <account> <last key>` when more remain, then
 * `MD . <seq>`.  The next page is `MD ? <seq> R <account>=+<last key>`.
 */
import type { FakeServer } from './fake-server.js';

const MAX_PAGES = 64;
const NEW_WIRE_WAIT_MS = 1500;
const END_WAIT_MS = 10000;

// Set once the fallback has answered: later pulls in this process (a test polling
// for a value pulls many times) go straight to the old form instead of paying the
// new form's silence wait each time.  Part of the removable fallback.
let oldWire = false;
let nextSeq = 100000 + Math.floor(Math.random() * 800000);

export const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Send one request and wait for its `MD . <seq>`; returns the lines of the
 * answer.  null only when the server stayed silent: nothing for this pull
 * (an `MD =<account>` row or an `MD + <seq>` line) arrived within `wait`.  An
 * answer that has begun is waited out up to END_WAIT_MS, never abandoned. */
async function ask(fake: FakeServer, seq: number, account: string, target: string, wait: number): Promise<string[] | null> {
  const from = fake.mark();
  const endRe = new RegExp(` MD \\. ${seq}(\\s|$)`);
  const begunRe = new RegExp(` MD (=${reEscape(account)} |\\+ ${seq} )`, 'i');
  fake.send(`${fake.numeric} MD ? ${seq} R ${target}`);
  try {
    await fake.waitFor((l) => endRe.test(l), wait, from);
  } catch (e) {
    if (!fake.alive) throw e;
    if (!fake.lines.slice(from).some((l) => begunRe.test(l))) return null;
    await fake.waitFor((l) => endRe.test(l), END_WAIT_MS, from);
  }
  return fake.lines.slice(from);
}

/** Every `MD =<account> ...` row line the hub stores for `account`, in the order
 * received.  Each request (pages, the old-wire retry) takes a fresh sequence
 * number from a module counter, so two pulls on one link never share one. */
export async function pullAccountRows(fake: FakeServer, account: string): Promise<string[]> {
  const rowRe = new RegExp(` MD =${reEscape(account)} `, 'i');
  const rows: string[] = [];
  let target = `${account}=0.0000000000000000`;
  if (oldWire) {
    const old = await ask(fake, nextSeq++, account, account, END_WAIT_MS);
    if (old !== null) return old.filter((l) => rowRe.test(l));
    oldWire = false; // the hub no longer answers the old form: try the new one again
  }
  for (let page = 0; page < MAX_PAGES; page++) {
    const s = nextSeq++;
    const plusRe = new RegExp(` MD \\+ ${s} ${reEscape(account)} (\\S+)`, 'i');
    const ans = await ask(fake, s, account, target, page === 0 ? NEW_WIRE_WAIT_MS : END_WAIT_MS);
    if (ans === null) {
      if (page > 0) throw new Error(`md-pull: no end of page ${page} for ${account}`);
      // Fallback: it exists so the tests also run against a build without the
      // fingerprinted pull (a bare account name is the old request); it can
      // be removed once that has shipped on the bed.
      const old = await ask(fake, nextSeq++, account, account, END_WAIT_MS);
      if (old === null) throw new Error(`md-pull: no answer to a pull of ${account} on either wire`);
      oldWire = true;
      return old.filter((l) => rowRe.test(l));
    }
    let more: string | null = null;
    for (const l of ans) {
      if (rowRe.test(l)) rows.push(l);
      const m = l.match(plusRe);
      if (m) more = m[1];
    }
    if (more === null) return rows;
    target = `${account}=+${more}`;
  }
  throw new Error(`md-pull: more than ${MAX_PAGES} pages for ${account}`);
}

/** `key`'s stored row as the pulled lines show it: the stamp token and the
 * value reassembled from its pieces (a flags token ending `+` = more follow);
 * value null for a tombstone (`D`).  null when there is no row for the key. */
export function storedRow(
  rows: string[], account: string, key: string,
): { stamp: string; value: string | null } | null {
  const row = new RegExp(`MD =${reEscape(account)} (\\S+) ${reEscape(key)} (\\S+)(?: :(.*))?$`, 'i');
  let acc = '';
  let out: { stamp: string; value: string | null } | null = null;
  for (const line of rows) {
    const m = line.match(row);
    if (!m) continue;
    if (m[2] === 'D') { acc = ''; out = { stamp: m[1], value: null }; continue; }
    acc += m[3] ?? '';
    if (!m[2].endsWith('+')) { out = { stamp: m[1], value: acc }; acc = ''; }
  }
  return out;
}

/** `key`'s stored value, whole; null when there is no live row. */
export function storedValue(rows: string[], account: string, key: string): string | null {
  return storedRow(rows, account, key)?.value ?? null;
}
