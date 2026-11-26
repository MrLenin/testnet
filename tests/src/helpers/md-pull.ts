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

let nextSeq = 100000 + Math.floor(Math.random() * 800000);

export const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Send one request and wait for its `MD . <seq>`; returns the lines of the
 * answer, or null when no end arrived within `wait`. */
async function ask(fake: FakeServer, seq: number, target: string, wait: number): Promise<string[] | null> {
  const from = fake.mark();
  fake.send(`${fake.numeric} MD ? ${seq} R ${target}`);
  try {
    await fake.waitFor((l) => new RegExp(` MD \\. ${seq}(\\s|$)`).test(l), wait, from);
  } catch (e) {
    if (!fake.alive) throw e;
    return null;
  }
  return fake.lines.slice(from);
}

/** Every `MD =<account> …` row line the hub stores for `account`, in the order
 * received.  `seq` (optional) is the first sequence number; later requests
 * (pages, the old-wire retry) take fresh ones from a module counter, so two
 * pulls on one link never share a number. */
export async function pullAccountRows(fake: FakeServer, account: string, seq?: number): Promise<string[]> {
  const rowRe = new RegExp(` MD =${reEscape(account)} `, 'i');
  const plusRe = new RegExp(` MD \\+ \\d+ ${reEscape(account)} (\\S+)`, 'i');
  const rows: string[] = [];
  let target = `${account}=0.0000000000000000`;
  for (let page = 0; page < MAX_PAGES; page++) {
    const s = page === 0 && seq !== undefined ? seq : nextSeq++;
    const ans = await ask(fake, s, target, page === 0 ? NEW_WIRE_WAIT_MS : END_WAIT_MS);
    if (ans === null) {
      if (page > 0) throw new Error(`md-pull: no end of page ${page} for ${account}`);
      // Fallback: it exists so the tests also run against a build without the
      // fingerprinted pull (a bare account name is the old request); it can
      // be removed once that has shipped on the bed.
      const old = await ask(fake, nextSeq++, account, END_WAIT_MS);
      if (old === null) throw new Error(`md-pull: no answer to a pull of ${account} on either wire`);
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
