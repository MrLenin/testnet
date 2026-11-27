/**
 * Reading the answer to a client metadata batch
 * (evilnet.github.io/metadata-batch, docs/specs/metadata-batch.md,
 * "Sent by servers").
 *
 * The answer is one batch of the capability's type whose parameter is the
 * batch's target, and it holds only child batches, each tagged with the
 * answer's reference:
 *
 *   BATCH +<a> evilnet.github.io/metadata-batch <target>
 *   @batch=<a> BATCH +<s> evilnet.github.io/metadata-batch-set   (if any SET)
 *   @batch=<s> ... one 761 / 766 / FAIL METADATA per SET, in order (a MODE a
 *              mode-synced key causes is here too, and is not a reply)
 *   @batch=<a> BATCH -<s>
 *   @batch=<a> BATCH +<u> evilnet.github.io/metadata-batch-sub   (if any SUB/UNSUB)
 *   @batch=<u> ... the 770 / 771 / FAIL METADATA of the SUBs and UNSUBs
 *   @batch=<a> BATCH -<u>
 *   BATCH -<a>
 *
 * Notifications stay untagged, outside it.  The one helper every case uses to
 * read an answer: it returns the answer's id, its children in order, each
 * child's lines, and whatever else was tagged with the answer's id (the
 * shape says nothing).
 */
import type { IRCMessage, RawSocketClient } from './ircv3-client.js';

export const METADATA_BATCH_CAP = 'evilnet.github.io/metadata-batch';
export const METADATA_BATCH_SET = 'evilnet.github.io/metadata-batch-set';
export const METADATA_BATCH_SUB = 'evilnet.github.io/metadata-batch-sub';

export interface MetadataBatchChild {
  /** The child's BATCH + line. */
  open: IRCMessage;
  /** Its BATCH - line (undefined: it never ended inside the answer). */
  close?: IRCMessage;
  /** Its reference. */
  id: string;
  /** Its type (params[1]). */
  type: string;
  /** The parameters after the type (none expected). */
  params: string[];
  /** The lines tagged with the child's reference, in order. */
  lines: IRCMessage[];
}

export interface MetadataBatchAnswer {
  /** The answering BATCH + line. */
  open: IRCMessage;
  /** Its BATCH - line. */
  close: IRCMessage;
  /** Its reference. */
  id: string;
  /** The child batches, in the order they were opened. */
  children: MetadataBatchChild[];
  /** The -set child's lines, null when there is no -set child. */
  set: IRCMessage[] | null;
  /** The -sub child's lines, null when there is no -sub child. */
  sub: IRCMessage[] | null;
  /** Every reply of the answer in wire order: the children's lines, flattened. */
  replies: IRCMessage[];
  /** Lines tagged with the answer's reference other than its children's BATCH
   * lines (the shape allows none). */
  direct: IRCMessage[];
  /** Every line from the first of @a lines to the answer's BATCH -. */
  all: IRCMessage[];
}

/** Read the answer whose BATCH + is @a open out of @a lines (lines received,
 * containing @a open and the answer's BATCH -). */
export function readMetadataBatchAnswer(lines: IRCMessage[], open: IRCMessage): MetadataBatchAnswer {
  const id = open.params[0].slice(1);
  const start = lines.indexOf(open);
  if (start < 0) throw new Error(`answer ${open.raw} not among the lines`);
  const end = lines.findIndex((m, i) => i > start && m.command === 'BATCH' && m.params[0] === `-${id}`);
  if (end < 0) throw new Error(`answer ${id}: no BATCH -${id}`);
  const children: MetadataBatchChild[] = [];
  const byId = new Map<string, MetadataBatchChild>();
  const direct: IRCMessage[] = [];
  for (const m of lines.slice(start + 1, end)) {
    const tag = m.tags.batch;
    if (tag === id) {
      const p0 = m.params[0] ?? '';
      if (m.command === 'BATCH' && p0.startsWith('+')) {
        const child: MetadataBatchChild = {
          open: m, id: p0.slice(1), type: m.params[1] ?? '', params: m.params.slice(2), lines: [],
        };
        children.push(child);
        byId.set(child.id, child);
      } else if (m.command === 'BATCH' && p0.startsWith('-') && byId.has(p0.slice(1))) {
        byId.get(p0.slice(1))!.close = m;
      } else {
        direct.push(m);
      }
    } else if (tag !== undefined && byId.has(tag)) {
      byId.get(tag)!.lines.push(m);
    }
  }
  const linesOf = (type: string): IRCMessage[] | null => {
    const c = children.find(x => x.type === type);
    return c ? c.lines : null;
  };
  return {
    open, close: lines[end], id, children,
    set: linesOf(METADATA_BATCH_SET), sub: linesOf(METADATA_BATCH_SUB),
    replies: children.flatMap(c => c.lines),
    direct, all: lines.slice(0, end + 1),
  };
}

/** Wait for the next answering metadata batch @a c receives (its BATCH +
 * and BATCH -) and read it out of everything received from @a mark (an index
 * into c.allParsedLines taken before the batch was sent). */
export async function awaitMetadataBatchAnswer(c: RawSocketClient, mark: number,
                                               timeout = 10000): Promise<MetadataBatchAnswer> {
  const open = await c.waitForParsedLine(
    m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === METADATA_BATCH_CAP, timeout);
  return answerOpenedBy(c, mark, open, timeout);
}

/** The answer whose BATCH + @a open the caller already has: wait for its
 * BATCH - and read it (see awaitMetadataBatchAnswer()). */
export async function answerOpenedBy(c: RawSocketClient, mark: number, open: IRCMessage,
                                     timeout = 10000): Promise<MetadataBatchAnswer> {
  const id = open.params[0].slice(1);
  await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${id}`, timeout);
  return readMetadataBatchAnswer(c.allParsedLines.slice(mark), open);
}
