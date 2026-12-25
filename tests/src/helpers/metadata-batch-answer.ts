/**
 * Reading the answer to a client metadata batch
 * (evilnet.github.io/metadata-batch, docs/specs/metadata-batch.md,
 * "Sent by servers").
 *
 * The server sends no batch of the client's type.  After the client's
 * BATCH -, it sends one batch per kind of command the batch held, each with
 * the target (as the replies name it) as its one parameter:
 *
 *   BATCH +<s> evilnet.github.io/metadata-batch-set <name>   (if any SET)
 *   @batch=<s> ... one 761 / 766 / FAIL METADATA per SET, in order
 *   BATCH -<s>
 *   BATCH +<u> evilnet.github.io/metadata-batch-sub <name>   (if any SUB/UNSUB)
 *   @batch=<u> ... the 770 / 771 / FAIL METADATA of the SUBs and UNSUBs
 *   BATCH -<u>
 *
 * Unlabeled, both are top-level.  Labeled, they are the labeled response to
 * the client's BATCH +, made by the server's labeled-response machinery: a
 * `labeled-response` batch carrying the label, the two nested in it (their
 * BATCH lines tagged with it), or -- one batch alone -- the label on that
 * batch's own BATCH +.  A line a SET causes that is not a reply (a
 * mode-synced key's MODE) is never in the -set batch: untagged when
 * unlabeled, directly inside the labeled-response batch when labeled.
 * Notifications are untagged.
 *
 * With no enclosing batch of its own the answer has no end of its own: the
 * reader knows which kinds the batch it sent holds, so it waits for exactly
 * those batches (and, when they are nested, the frame enclosing them) to
 * close.  An empty batch is answered by nothing (unlabeled) or an ACK
 * (labeled); it is not read here.  The helper asserts nothing: it returns
 * the batches, the frame, and the lines directly inside the frame.
 */
import type { IRCMessage, RawSocketClient } from './ircv3-client.js';

export const METADATA_BATCH_CAP = 'evilnet.github.io/metadata-batch';
export const METADATA_BATCH_SET = 'evilnet.github.io/metadata-batch-set';
export const METADATA_BATCH_SUB = 'evilnet.github.io/metadata-batch-sub';

export interface MetadataBatchChild {
  /** The batch's BATCH + line. */
  open: IRCMessage;
  /** Its BATCH - line (undefined: it never ended among the lines read). */
  close?: IRCMessage;
  /** Its reference. */
  id: string;
  /** Its type (params[1]). */
  type: string;
  /** The parameters after the type (the target's name). */
  params: string[];
  /** The lines tagged with its reference, in order. */
  lines: IRCMessage[];
}

/** The batch enclosing the answer: the labeled response's. */
export interface MetadataBatchFrame {
  open: IRCMessage;
  close?: IRCMessage;
  id: string;
  /** Its type (labeled-response expected). */
  type: string;
  /** The label on its BATCH +. */
  label?: string;
}

export interface MetadataBatchAnswer {
  /** The -set and -sub batches, in the order they were opened. */
  children: MetadataBatchChild[];
  /** The -set batch, undefined when there is none. */
  setChild?: MetadataBatchChild;
  /** The -set batch's lines, null when there is no -set batch. */
  set: IRCMessage[] | null;
  /** The -sub batch's lines, null when there is no -sub batch. */
  sub: IRCMessage[] | null;
  /** Every reply in wire order: the batches' lines, flattened. */
  replies: IRCMessage[];
  /** The frame enclosing the batches (their BATCH lines' tag), undefined when
   * they are top-level. */
  frame?: MetadataBatchFrame;
  /** The lines tagged with the frame's reference that are not BATCH lines of
   * the batches nested in it, in order; [] without a frame. */
  direct: IRCMessage[];
  /** The answer's first line: the frame's BATCH +, else the first batch's. */
  first: IRCMessage;
  /** Its last line: the frame's BATCH -, else the last batch's. */
  last: IRCMessage;
  /** Every line read, from the mark to the answer's last line. */
  all: IRCMessage[];
}

/** Read the answer whose batches are of @a kinds (in that order: -set before
 * -sub) out of @a lines (everything received from a mark taken before the
 * client's batch was sent): the first batch of each kind opened among them,
 * and the frame enclosing them. */
export function readMetadataBatchAnswer(lines: IRCMessage[], kinds: string[]): MetadataBatchAnswer {
  const children: MetadataBatchChild[] = [];
  for (const kind of kinds) {
    const open = lines.find(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === kind
      && !children.some(ch => ch.open === m));
    if (!open) throw new Error(`no ${kind} batch among the lines`);
    const id = open.params[0].slice(1);
    const at = lines.indexOf(open);
    children.push({
      open, id, type: kind, params: open.params.slice(2),
      close: lines.find((m, i) => i > at && m.command === 'BATCH' && m.params[0] === `-${id}`),
      lines: lines.filter(m => m.tags.batch === id && !(m.command === 'BATCH' && m.params[0] === `-${id}`)),
    });
  }
  let frame: MetadataBatchFrame | undefined;
  const parent = children[0]?.open.tags.batch;
  if (parent !== undefined) {
    const open = lines.find(m => m.command === 'BATCH' && m.params[0] === `+${parent}`);
    if (!open) throw new Error(`no BATCH +${parent} enclosing the answer`);
    frame = {
      open, id: parent, type: open.params[1] ?? '', label: open.tags.label,
      close: lines.find(m => m.command === 'BATCH' && m.params[0] === `-${parent}`),
    };
  }
  const childIds = new Set(children.map(ch => ch.id));
  const direct = frame
    ? lines.filter(m => m.tags.batch === frame!.id
      && !(m.command === 'BATCH' && childIds.has((m.params[0] ?? '').slice(1))))
    : [];
  const first = frame ? frame.open : children[0].open;
  const lastLine = frame ? frame.close : children[children.length - 1].close;
  const end = lastLine ? lines.indexOf(lastLine) : lines.length - 1;
  const linesOf = (type: string): IRCMessage[] | null => {
    const c = children.find(x => x.type === type);
    return c ? c.lines : null;
  };
  return {
    children, setChild: children.find(x => x.type === METADATA_BATCH_SET),
    set: linesOf(METADATA_BATCH_SET), sub: linesOf(METADATA_BATCH_SUB),
    replies: children.flatMap(c => c.lines),
    frame, direct, first, last: lines[end], all: lines.slice(0, end + 1),
  };
}

/** The kinds of answer batch a metadata batch of @a lines ("SET k :v",
 * "SUB a b", "UNSUB c", ...) gets, in the order they come. */
export function answerKinds(lines: string[]): string[] {
  const verb = (l: string): string => (l.split(' ')[0] ?? '').toUpperCase();
  const kinds: string[] = [];
  if (lines.some(l => verb(l) === 'SET')) kinds.push(METADATA_BATCH_SET);
  if (lines.some(l => verb(l) === 'SUB' || verb(l) === 'UNSUB')) kinds.push(METADATA_BATCH_SUB);
  return kinds;
}

/** Wait for the answer of @a kinds (at least one) that @a c receives after
 * @a mark (an index into c.allParsedLines taken before the batch was sent):
 * each batch's BATCH + and BATCH -, then, when they are nested, the frame's
 * BATCH -.  Then read it (readMetadataBatchAnswer()). */
export async function awaitMetadataBatchAnswer(c: RawSocketClient, mark: number, kinds: string[],
                                               timeout = 10000): Promise<MetadataBatchAnswer> {
  if (!kinds.length) throw new Error('an answer of no batch: nothing to wait for');
  const since = (m: IRCMessage): boolean => c.allParsedLines.indexOf(m) >= mark;
  let parent: string | undefined;
  for (const kind of kinds) {
    const open = await c.waitForParsedLine(
      m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === kind && since(m), timeout);
    const id = open.params[0].slice(1);
    parent ??= open.tags.batch;
    await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${id}`, timeout);
  }
  if (parent !== undefined)
    await c.waitForParsedLine(m => m.command === 'BATCH' && m.params[0] === `-${parent}`, timeout);
  return readMetadataBatchAnswer(c.allParsedLines.slice(mark), kinds);
}

/** The BATCH + lines among @a lines that the server must not send for a
 * metadata batch: one of the client's own type (the server sends none), or
 * a `metadata` batch standing in for the -set batch (a type a superseded
 * revision used; nothing in this server's answer is one today -- the
 * draft/metadata-3 synchronization is not implemented).  [] when none. */
export function foreignAnswerBatches(lines: IRCMessage[]): string[] {
  return lines.filter(m => m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+')
    && (m.params[1] === METADATA_BATCH_CAP || m.params[1] === 'metadata')).map(m => m.raw);
}
