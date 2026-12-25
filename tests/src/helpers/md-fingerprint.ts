/**
 * The account-metadata fingerprint fork servers compare before a pull
 * (`MD ? <seq> <A|R> <acct>=<fp>`), as the IRCd computes it
 * (md_fp_add / md_fp_format in nefarious ircd/metadata_lww.c).
 *
 * Per row: FNV-1a 64 over the UTF-8 bytes of the key (as the store folds
 * it), a 0 byte, the stamp text `<ms>.<logical>.<node>`, a 0 byte, the
 * visibility letter (`*` public, `P` private, `D` deletion marker), a 0 byte,
 * then the value bytes (none for `D`).  The row hashes are added modulo
 * 2^64.  Text: `<rows>.<16 lowercase hex>`; no rows is `0.0000000000000000`.
 */

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK64 = (1n << 64n) - 1n;

export interface MdFpRow {
  /** The key as the store folds it (the `MD =` row line carries it so). */
  key: string;
  /** `<ms>.<logical>.<node>`. */
  stamp: string;
  /** `*` public, `P` private, `D` deletion marker. */
  vis: '*' | 'P' | 'D';
  /** The whole value; ignored for `D`. */
  value?: string;
}

function fnv1a64(h: bigint, bytes: Uint8Array): bigint {
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME) & MASK64;
  }
  return h;
}

const ZERO = new Uint8Array([0]);
const enc = new TextEncoder();

/** The fingerprint text of `rows` (order free). */
export function mdFingerprint(rows: MdFpRow[]): string {
  let sum = 0n;
  for (const r of rows) {
    let h = FNV_OFFSET;
    h = fnv1a64(h, enc.encode(r.key));
    h = fnv1a64(h, ZERO);
    h = fnv1a64(h, enc.encode(r.stamp));
    h = fnv1a64(h, ZERO);
    h = fnv1a64(h, enc.encode(r.vis));
    h = fnv1a64(h, ZERO);
    if (r.vis !== 'D')
      h = fnv1a64(h, enc.encode(r.value ?? ''));
    sum = (sum + h) & MASK64;
  }
  return `${rows.length}.${sum.toString(16).padStart(16, '0')}`;
}
