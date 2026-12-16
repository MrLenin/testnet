/**
 * A message the target's SILENCE list drops is answered to its sender as a
 * delivered one is.
 *
 * Until now a silenced PRIVMSG or NOTICE was refused without a word: no
 * echo-message echo, no 301 for an away target, and a labeled one got a bare
 * ACK -- so a client holding echo-message (or labels) could read off the
 * missing echo that it is on the target's SILENCE list.  A silenced INVITE
 * got no 341, a silenced multiline batch no echo, and a TAGMSG to a user was
 * not checked against SILENCE at all (it was delivered).
 *
 * Now (nefarious2 drafts 320, 326, 322; ircd_relay.c relay_private_refused()
 * and relay_private_silenced(), m_tagmsg.c, m_invite.c, m_batch.c, s_user.c
 * is_silenced_private()):
 *  - the sender's own server answers a silenced PRIVMSG, NOTICE, TAGMSG,
 *    INVITE or multiline batch with exactly the lines an accepted one gets
 *    (the echo with a msgid of its own and the label, 301 to a PRIVMSG for an
 *    away target, 341 for an INVITE), and nothing reaches the target;
 *  - a bouncer session's own traffic is never judged by its SILENCE list: a
 *    device's message to its own nick reaches the primary through `*!*@*`.
 *
 * How "the target gets nothing" is shown: never by waiting.  A witness on the
 * sender's server sends the target a marker after the sender's line was
 * answered (the sender's PING came back); the marker travels the same way as
 * the sender's line would have, so whatever the target holds before the
 * marker is all there is.  Every silenced case also has its control: the
 * same line with the mask removed is delivered, and its answer has the same
 * lines with the same tags as the silenced one.
 *
 * Needs the linked bed (hub + leaf) for the two cross-server cases; no
 * server setting is changed.
 *
 * Not covered here (reasons in the note at the end of this file): a device
 * that connects from another address than its primary, the first message to
 * a remote target whose mask the sender's server does not know yet, the
 * silenced message in the sender's own CHATHISTORY, and the refusals that
 * come before SILENCE (+R, +D, +q, target limit).
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createClientOnServer,
  isSecondaryServerAvailable,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  uniqueChannel,
  uniqueNick,
  uniqueId,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  createBouncerClient,
  bouncerDisableHold,
  bouncerInfo,
  ownNick,
  type ServerConfig,
  type IRCMessage,
} from '../helpers/index.js';

const HUB = PRIMARY_SERVER;
const LEAF = SECONDARY_SERVER;

/** Labels and the echo: a client that would notice a missing echo or a bare ACK. */
const ECHO = ['batch', 'echo-message', 'labeled-response', 'message-tags', 'server-time'];
/** Labels and tags without echo-message: an answer of no line is a labeled ACK. */
const NO_ECHO = ['batch', 'labeled-response', 'message-tags'];
/** Multiline batches, with the echo. */
const ML = ['batch', 'draft/multiline', 'echo-message', 'message-tags', 'standard-replies'];

/** A connection and the nick the server knows it by. */
interface Peer { c: RawSocketClient; nick: string }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const same = (a: string | undefined, b: string): boolean => (a ?? '').toLowerCase() === b.toLowerCase();
const last = (m: IRCMessage): string => m.params[m.params.length - 1] ?? '';
const raws = (ms: IRCMessage[]): string[] => ms.map((m) => m.raw);
const show = (ms: IRCMessage[]): string => JSON.stringify(raws(ms));

/**
 * The first of `c`'s lines from index `from` on that `pred` accepts, waiting
 * up to `ms` for it.  Returns undefined on a timeout: the caller asserts.
 * Reads the full log, so a line another wait already matched still counts.
 */
async function seen(c: RawSocketClient, from: number, pred: (m: IRCMessage) => boolean,
  ms = 15_000): Promise<IRCMessage | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const hit = c.allParsedLines.slice(from).find(pred);
    if (hit || Date.now() >= end) return hit;
    await sleep(50);
  }
}

/**
 * Send `lines` and a PING on `c`; return what `c` received before the PONG.
 * The server reads one connection's lines in order, so everything it
 * answered to `lines` on its own is in the result.
 */
async function answer(c: RawSocketClient, lines: string[], ms = 20_000): Promise<IRCMessage[]> {
  const from = c.allParsedLines.length;
  const token = `end${uniqueId()}`;
  for (const l of lines) c.send(l);
  c.send(`PING :${token}`);
  const end = Date.now() + ms;
  for (;;) {
    const got = c.allParsedLines.slice(from);
    const i = got.findIndex((m) => m.command === 'PONG' && m.raw.includes(token));
    if (i >= 0) return got.slice(0, i).filter((m) => m.command !== 'PING');
    if (Date.now() >= end)
      throw new Error(`no PONG within ${ms} ms after ${JSON.stringify(lines)}; received ${show(got)}`);
    await sleep(50);
  }
}

/**
 * `by` sends `to` a marker; return what `to` received from index `from` up
 * to that marker.  With `by` on the server a line under test was sent from,
 * and sent after that line was answered, the result is everything the line
 * under test brought to `to`.
 */
async function upTo(by: RawSocketClient, to: Peer, from: number, ms = 20_000): Promise<IRCMessage[]> {
  const token = `mark${uniqueId()}`;
  by.send(`PRIVMSG ${to.nick} :${token}`);
  const end = Date.now() + ms;
  for (;;) {
    const got = to.c.allParsedLines.slice(from);
    const i = got.findIndex((m) => m.command === 'PRIVMSG' && last(m) === token);
    if (i >= 0) return got.slice(0, i);
    if (Date.now() >= end)
      throw new Error(`the marker for ${to.nick} did not arrive within ${ms} ms; received ${show(got)}`);
    await sleep(50);
  }
}

/** The lines among `ms` that come from `nick` or carry one of `texts`. */
function fromOrAbout(ms: IRCMessage[], nick: string, ...texts: string[]): string[] {
  return raws(ms.filter((m) => same(m.source?.nick, nick) || texts.some((t) => m.raw.includes(t))));
}

/**
 * The shape of an answer: each line's command (a BATCH line with its sign and
 * type) and the names of its tags.  Two answers a client cannot tell apart
 * have the same shape.
 */
function form(ms: IRCMessage[]): string[] {
  return ms.map((m) => {
    const what = m.command === 'BATCH'
      ? `BATCH ${(m.params[0] ?? '').charAt(0)}${m.params[1] ?? ''}`
      : m.command;
    return `${what} [${Object.keys(m.tags).sort().join(',')}]`;
  });
}

/** Fail the case, loudly, on a bed without the second server. */
async function needLeaf(): Promise<void> {
  if (!(await isSecondaryServerAvailable()))
    throw new Error(`no second server at ${LEAF.host}:${LEAF.port}: this case needs the linked bed (scripts/dc.sh -l up -d)`);
}

describe('SILENCE: a silenced message is answered to its sender as a delivered one', () => {
  const clients: RawSocketClient[] = [];
  const sessions: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
    for (const s of sessions) {
      try { await bouncerDisableHold(s); } catch { /* gone */ }
    }
    for (const c of [...sessions, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    const hadSessions = sessions.length > 0;
    sessions.length = 0;
    clients.length = 0;
    // A session ends before its account goes back to the pool (as the neighbouring bouncer tests do).
    if (hadSessions) await sleep(1000);
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  }, 60_000);

  /** A registered client on `server` holding exactly `caps`. */
  async function connect(server: ServerConfig, prefix: string, caps: string[]): Promise<Peer> {
    const c = await createClientOnServer(server);
    clients.push(c);
    await c.capLs();
    if (caps.length > 0) {
      const res = await c.capReq(caps);
      expect([...res.ack].sort(), `the server grants ${caps.join(' ')}`).toEqual([...caps].sort());
    }
    c.capEnd();
    c.register(uniqueNick(prefix));
    await c.waitForNumeric('001', 15_000);
    await sleep(300); // the welcome burst keeps coming after 001
    return { c, nick: ownNick(c) };
  }

  /** `who` changes its SILENCE list (`+mask` or `-mask`) and is told so. */
  async function silence(who: Peer, change: string): Promise<void> {
    const from = who.c.allParsedLines.length;
    who.c.send(`SILENCE ${change}`);
    const told = await seen(who.c, from,
      (m) => m.command === 'SILENCE' && last(m).toLowerCase().split(',').includes(change.toLowerCase()));
    expect(told, `setup: ${who.nick}'s SILENCE ${change} took (received ${show(who.c.allParsedLines.slice(from))})`)
      .toBeDefined();
  }

  /** Wait until `who`'s BOUNCER INFO counts `live` connections of its session. */
  async function waitLive(who: RawSocketClient, live: number): Promise<void> {
    let n = 0;
    for (let i = 0; i < 20 && n !== live; i++) {
      n = (await bouncerInfo(who))?.live ?? 0;
      if (n !== live) await sleep(500);
    }
    expect(n, `setup: the session counts ${live} live connections`).toBe(live);
  }

  /*
   * Before the change: the silenced PRIVMSG and NOTICE were answered by a
   * bare labeled ACK and no echo, so "the sender gets its echo" fails.
   */
  it('a labeled PRIVMSG and a labeled NOTICE to a user who silences the sender get their echo, with a msgid and the label; the target gets neither', async () => {
    const target = await connect(HUB, 'sit', []);
    const sender = await connect(HUB, 'sis', ECHO);
    const witness = await connect(HUB, 'siw', []);
    const mask = `${sender.nick}!*@*`;
    const silenced: Record<string, string[]> = {};

    await silence(target, `+${mask}`);
    for (const cmd of ['PRIVMSG', 'NOTICE']) {
      const label = `s${uniqueId()}`;
      const text = `silenced-${cmd.toLowerCase()}-${uniqueId()}`;
      const mark = target.c.allParsedLines.length;
      const got = await answer(sender.c, [`@label=${label} ${cmd} ${target.nick} :${text}`]);
      const before = await upTo(witness.c, target, mark);
      const echoes = got.filter((m) => m.command === cmd && last(m) === text);
      expect(echoes.length, `silenced ${cmd}: the sender gets its echo (received ${show(got)})`).toBe(1);
      expect.soft(same(echoes[0].source?.nick, sender.nick) && same(echoes[0].params[0], target.nick),
        `silenced ${cmd}: the echo is the sender's own line to the target (${echoes[0].raw})`).toBe(true);
      expect.soft(echoes[0].tags.label, `silenced ${cmd}: the echo carries the label`).toBe(label);
      expect.soft(echoes[0].tags.msgid ?? '', `silenced ${cmd}: the echo carries a msgid`).not.toBe('');
      expect.soft(raws(got.filter((m) => m.command === 'ACK')), `silenced ${cmd}: no bare ACK`).toEqual([]);
      expect.soft(fromOrAbout(before, sender.nick, text), `silenced ${cmd}: the target gets nothing`).toEqual([]);
      silenced[cmd] = form(got);
    }

    // The control: with the mask removed the same line is delivered, and
    // its answer is, line for line and tag for tag, the silenced one's.
    await silence(target, `-${mask}`);
    for (const cmd of ['PRIVMSG', 'NOTICE']) {
      const label = `d${uniqueId()}`;
      const text = `delivered-${cmd.toLowerCase()}-${uniqueId()}`;
      const mark = target.c.allParsedLines.length;
      const got = await answer(sender.c, [`@label=${label} ${cmd} ${target.nick} :${text}`]);
      const arrived = await seen(target.c, mark, (m) => m.command === cmd && last(m) === text);
      expect(arrived, `mask removed: the ${cmd} reaches the target`).toBeDefined();
      expect.soft(same(arrived?.source?.nick, sender.nick), `mask removed: the ${cmd} comes from the sender`).toBe(true);
      const echoes = got.filter((m) => m.command === cmd && last(m) === text);
      expect(echoes.length, `mask removed: the ${cmd} is echoed (received ${show(got)})`).toBe(1);
      expect.soft(echoes[0].tags.label, `mask removed: the ${cmd} echo carries the label`).toBe(label);
      expect.soft(echoes[0].tags.msgid ?? '', `mask removed: the ${cmd} echo carries a msgid`).not.toBe('');
      expect.soft(silenced[cmd], `a silenced ${cmd} is answered with the same lines and tags as a delivered one`)
        .toEqual(form(got));
    }
  }, 90_000);

  /*
   * Before the change: no 301 and no echo for the silenced PRIVMSG (a bare
   * labeled ACK), so "301 naming the away target" fails.  The away state is
   * public (WHOIS, away-notify): a missing 301 told the sender.
   */
  it('an away target: the silenced PRIVMSG is answered with 301 and the echo, the silenced NOTICE with the echo alone', async () => {
    const target = await connect(HUB, 'sit', []);
    const sender = await connect(HUB, 'sis', ECHO);
    const witness = await connect(HUB, 'siw', []);
    const mask = `${sender.nick}!*@*`;

    const awayMark = target.c.allParsedLines.length;
    target.c.send(`AWAY :out-${uniqueId()}`);
    expect(await seen(target.c, awayMark, (m) => m.command === '306'), 'setup: the target is marked away (306)').toBeDefined();
    await silence(target, `+${mask}`);

    // PRIVMSG: 301 and the echo.  Two lines answer the label, so they come
    // in one labeled-response batch whose opening line carries the label.
    const pLabel = `s${uniqueId()}`;
    const pText = `silenced-away-privmsg-${uniqueId()}`;
    let mark = target.c.allParsedLines.length;
    const pGot = await answer(sender.c, [`@label=${pLabel} PRIVMSG ${target.nick} :${pText}`]);
    let before = await upTo(witness.c, target, mark);
    const aways = pGot.filter((m) => m.command === '301');
    expect(aways.length, `silenced PRIVMSG to an away target: one 301 (received ${show(pGot)})`).toBe(1);
    expect.soft(same(aways[0].params[1], target.nick), `the 301 names the target (${aways[0].raw})`).toBe(true);
    const pEcho = pGot.filter((m) => m.command === 'PRIVMSG' && last(m) === pText);
    expect(pEcho.length, `silenced PRIVMSG to an away target: the echo too (received ${show(pGot)})`).toBe(1);
    expect.soft(pEcho[0].tags.msgid ?? '', 'the echo carries a msgid').not.toBe('');
    const labelled = pGot.filter((m) => m.tags.label === pLabel);
    expect.soft(labelled.length, `the label is on one line of the answer (received ${show(pGot)})`).toBe(1);
    expect.soft(labelled[0]?.command === 'BATCH' && labelled[0]?.params[1] === 'labeled-response',
      `two lines answer the label, in one labeled-response batch (${labelled[0]?.raw})`).toBe(true);
    const ref = (labelled[0]?.params[0] ?? '').slice(1);
    expect.soft([aways[0].tags.batch, pEcho[0].tags.batch], 'the 301 and the echo are inside that batch').toEqual([ref, ref]);
    expect.soft(raws(pGot.filter((m) => m.command === 'ACK')), 'no bare ACK').toEqual([]);
    expect.soft(fromOrAbout(before, sender.nick, pText), 'silenced PRIVMSG: the away target gets nothing').toEqual([]);

    // NOTICE: never a 301; the echo, with the label on it.
    const nLabel = `s${uniqueId()}`;
    const nText = `silenced-away-notice-${uniqueId()}`;
    mark = target.c.allParsedLines.length;
    const nGot = await answer(sender.c, [`@label=${nLabel} NOTICE ${target.nick} :${nText}`]);
    before = await upTo(witness.c, target, mark);
    expect.soft(raws(nGot.filter((m) => m.command === '301')), 'silenced NOTICE to an away target: no 301').toEqual([]);
    const nEcho = nGot.filter((m) => m.command === 'NOTICE' && last(m) === nText);
    expect(nEcho.length, `silenced NOTICE to an away target: the echo (received ${show(nGot)})`).toBe(1);
    expect.soft(nEcho[0].tags.label, 'the NOTICE echo carries the label').toBe(nLabel);
    expect.soft(nEcho[0].tags.msgid ?? '', 'the NOTICE echo carries a msgid').not.toBe('');
    expect.soft(fromOrAbout(before, sender.nick, nText), 'silenced NOTICE: the away target gets nothing').toEqual([]);

    // The control: delivered to the away target, the answers have the same shape.
    await silence(target, `-${mask}`);
    for (const [cmd, was] of [['PRIVMSG', form(pGot)], ['NOTICE', form(nGot)]] as const) {
      const text = `delivered-away-${cmd.toLowerCase()}-${uniqueId()}`;
      mark = target.c.allParsedLines.length;
      const got = await answer(sender.c, [`@label=d${uniqueId()} ${cmd} ${target.nick} :${text}`]);
      expect(await seen(target.c, mark, (m) => m.command === cmd && last(m) === text),
        `mask removed: the ${cmd} reaches the away target`).toBeDefined();
      expect.soft(was, `a silenced ${cmd} to an away target is answered with the same lines and tags as a delivered one`)
        .toEqual(form(got));
    }
  }, 90_000);

  /*
   * Before the change: a TAGMSG to a user was not checked against SILENCE,
   * so the target received both of these; "the target gets neither TAGMSG"
   * fails (the senders' answers were already the delivered ones).
   */
  it('a labeled TAGMSG to a user who silences the sender: the echo with a msgid and the label, or a bare ACK without echo-message; the target gets nothing', async () => {
    const target = await connect(HUB, 'sit', ['message-tags']);
    const echoing = await connect(HUB, 'sia', ECHO);
    const plain = await connect(HUB, 'sib', NO_ECHO);
    const witness = await connect(HUB, 'siw', []);
    const typing = (label: string): string => `@+typing=active;label=${label} TAGMSG ${target.nick}`;
    const isTagmsgFrom = (who: Peer) => (m: IRCMessage): boolean =>
      m.command === 'TAGMSG' && same(m.source?.nick, who.nick) && m.tags['+typing'] === 'active';

    await silence(target, `+${echoing.nick}!*@*`);
    await silence(target, `+${plain.nick}!*@*`);

    const eLabel = `s${uniqueId()}`;
    const pLabel = `s${uniqueId()}`;
    const mark = target.c.allParsedLines.length;
    const eGot = await answer(echoing.c, [typing(eLabel)]);
    const pGot = await answer(plain.c, [typing(pLabel)]);
    const before = await upTo(witness.c, target, mark);

    const echoes = eGot.filter((m) => m.command === 'TAGMSG');
    expect(echoes.length, `with echo-message: the silenced TAGMSG is echoed (received ${show(eGot)})`).toBe(1);
    expect.soft(same(echoes[0].source?.nick, echoing.nick) && same(echoes[0].params[0], target.nick),
      `the echo is the sender's own TAGMSG to the target (${echoes[0].raw})`).toBe(true);
    expect.soft(echoes[0].tags['+typing'], 'the echo carries the client tag').toBe('active');
    expect.soft(echoes[0].tags.label, 'the echo carries the label').toBe(eLabel);
    expect.soft(echoes[0].tags.msgid ?? '', 'the echo carries a msgid').not.toBe('');
    expect.soft(raws(eGot.filter((m) => m.command === 'ACK')), 'with echo-message: no bare ACK').toEqual([]);

    const acks = pGot.filter((m) => m.command === 'ACK');
    expect(acks.length, `without echo-message: the silenced TAGMSG is answered by a labeled ACK (received ${show(pGot)})`).toBe(1);
    expect.soft(acks[0].tags.label, 'the ACK carries the label').toBe(pLabel);
    expect.soft(raws(pGot.filter((m) => m.command === 'TAGMSG')), 'without echo-message: no echo').toEqual([]);

    expect.soft(raws(before.filter((m) => m.command === 'TAGMSG')), 'the target gets neither TAGMSG').toEqual([]);
    expect.soft([...fromOrAbout(before, echoing.nick), ...fromOrAbout(before, plain.nick)],
      'the target gets nothing from either sender').toEqual([]);

    // The control: with the masks removed both are delivered (so the target
    // could have received them), and each answer has the silenced one's shape.
    await silence(target, `-${echoing.nick}!*@*`);
    await silence(target, `-${plain.nick}!*@*`);
    const mark2 = target.c.allParsedLines.length;
    const eGot2 = await answer(echoing.c, [typing(`d${uniqueId()}`)]);
    const pGot2 = await answer(plain.c, [typing(`d${uniqueId()}`)]);
    expect(await seen(target.c, mark2, isTagmsgFrom(echoing)), 'masks removed: the first TAGMSG reaches the target').toBeDefined();
    expect(await seen(target.c, mark2, isTagmsgFrom(plain)), 'masks removed: the second TAGMSG reaches the target').toBeDefined();
    expect.soft(form(eGot), 'with echo-message: silenced and delivered are answered alike').toEqual(form(eGot2));
    expect.soft(form(pGot), 'without echo-message: silenced and delivered are answered alike').toEqual(form(pGot2));
  }, 90_000);

  /*
   * Before the change: a silenced INVITE was dropped before any answer, so
   * the inviter got no 341 and "the inviter is told 341" fails.
   */
  it('an INVITE to a user who silences the inviter: the inviter is told 341, the invitee gets no INVITE', async () => {
    const inviter = await connect(HUB, 'sii', []);
    const invitee = await connect(HUB, 'sie', []);
    const witness = await connect(HUB, 'siw', []);
    const chan = uniqueChannel('sil');

    const joinMark = inviter.c.allParsedLines.length;
    inviter.c.send(`JOIN ${chan}`);
    expect(await seen(inviter.c, joinMark, (m) => m.command === '366' && same(m.params[1], chan)),
      `setup: the inviter joined ${chan}`).toBeDefined();
    const names = inviter.c.allParsedLines.slice(joinMark)
      .filter((m) => m.command === '353' && same(m.params[2], chan))
      .flatMap((m) => last(m).split(' '));
    expect(names, `setup: the inviter made ${chan} and is its op (INVITE needs op)`).toContain(`@${inviter.nick}`);

    await silence(invitee, `+${inviter.nick}!*@*`);
    const mark = invitee.c.allParsedLines.length;
    const got = await answer(inviter.c, [`INVITE ${invitee.nick} ${chan}`]);
    const before = await upTo(witness.c, invitee, mark);
    const told = got.filter((m) => m.command === '341');
    expect(told.length, `silenced INVITE: the inviter is told 341 (received ${show(got)})`).toBe(1);
    expect.soft(same(told[0].params[1], invitee.nick) && same(told[0].params[2], chan),
      `the 341 names the invitee and the channel (${told[0].raw})`).toBe(true);
    expect.soft(raws(before.filter((m) => m.command === 'INVITE')), 'silenced INVITE: the invitee gets no INVITE').toEqual([]);
    expect.soft(fromOrAbout(before, inviter.nick, chan), 'silenced INVITE: the invitee gets nothing from the inviter').toEqual([]);

    // The control: with the mask removed the INVITE arrives, and the inviter
    // is answered with the same lines.
    await silence(invitee, `-${inviter.nick}!*@*`);
    const mark2 = invitee.c.allParsedLines.length;
    const got2 = await answer(inviter.c, [`INVITE ${invitee.nick} ${chan}`]);
    const arrived = await seen(invitee.c, mark2, (m) => m.command === 'INVITE' && same(last(m), chan));
    expect(arrived, 'mask removed: the INVITE reaches the invitee').toBeDefined();
    expect.soft(same(arrived?.source?.nick, inviter.nick), 'mask removed: the INVITE comes from the inviter').toBe(true);
    expect.soft(form(got), 'a silenced INVITE is answered with the same lines as a delivered one').toEqual(form(got2));
  }, 90_000);

  /*
   * Before the change: a silenced multiline batch was dropped without its
   * echo, so "one draft/multiline echo batch" fails.
   *
   * Two senders, one batch each: a second batch on one connection would run
   * into the batch meter.  The sender the target does not silence is the
   * control (the target can receive a multiline DM, and what its sender
   * gets back).
   */
  it('a multiline DM batch to a user who silences the sender: one draft/multiline echo batch with a msgid; the target gets nothing', async () => {
    const target = await connect(HUB, 'sit', ML);
    const free = await connect(HUB, 'sif', ML);
    const sender = await connect(HUB, 'sis', ML);
    const witness = await connect(HUB, 'siw', []);
    const batch = (ref: string, texts: string[]): string[] => [
      `BATCH +${ref} draft/multiline ${target.nick}`,
      ...texts.map((t) => `@batch=${ref} PRIVMSG ${target.nick} :${t}`),
      `BATCH -${ref}`,
    ];
    const opening = (who: Peer) => (m: IRCMessage): boolean =>
      m.command === 'BATCH' && (m.params[0] ?? '').startsWith('+') && m.params[1] === 'draft/multiline'
      && same(m.source?.nick, who.nick);
    const trouble = (ms: IRCMessage[]): string[] =>
      raws(ms.filter((m) => m.command === 'FAIL' || m.command === 'WARN' || /^[45]\d\d$/.test(m.command)));

    await silence(target, `+${sender.nick}!*@*`);

    // The control first: a sender the target does not silence.
    const freeTexts = [1, 2, 3].map((i) => `delivered-ml-${i}-${uniqueId()}`);
    const mark0 = target.c.allParsedLines.length;
    const freeGot = await answer(free.c, batch(`f${uniqueId()}`, freeTexts), 30_000);
    const arrived = await seen(target.c, mark0, opening(free));
    expect(arrived, `control: the target receives a multiline batch from a sender it does not silence (the sender received ${show(freeGot)})`)
      .toBeDefined();
    const arrivedRef = (arrived?.params[0] ?? '').slice(1);
    expect(await seen(target.c, mark0, (m) => m.command === 'BATCH' && m.params[0] === `-${arrivedRef}`),
      'control: that batch is closed at the target').toBeDefined();
    expect(freeGot.filter(opening(free)).length, `control: its sender gets one echo batch (received ${show(freeGot)})`).toBe(1);

    // The silenced batch.
    const texts = [1, 2, 3].map((i) => `silenced-ml-${i}-${uniqueId()}`);
    const mark = target.c.allParsedLines.length;
    const got = await answer(sender.c, batch(`s${uniqueId()}`, texts), 30_000);
    const before = await upTo(witness.c, target, mark);
    const opens = got.filter(opening(sender));
    expect(opens.length, `silenced batch: one draft/multiline echo batch (received ${show(got)})`).toBe(1);
    const ref = (opens[0].params[0] ?? '').slice(1);
    expect.soft(same(opens[0].params[2], target.nick), `the echo batch is addressed to the target (${opens[0].raw})`).toBe(true);
    expect.soft(opens[0].tags.msgid ?? '', 'the echo batch carries a msgid').not.toBe('');
    expect.soft(got.filter((m) => m.command === 'PRIVMSG' && m.tags.batch === ref).map(last),
      'the echo batch holds the lines sent, in order').toEqual(texts);
    expect.soft(got.filter((m) => m.command === 'BATCH' && m.params[0] === `-${ref}`).length,
      'the echo batch is closed').toBe(1);
    expect.soft(trouble(got), 'silenced batch: no FAIL, WARN or error numeric').toEqual([]);
    expect.soft(fromOrAbout(before, sender.nick, ...texts), 'silenced batch: the target gets nothing').toEqual([]);
    expect.soft(form(got), 'a silenced batch is answered with the same lines and tags as a delivered one').toEqual(form(freeGot));
  }, 90_000);

  /*
   * A session's own traffic.  The primary silences everybody (`*!*@*`, which
   * also matches the session's own face); a device of the session writes to
   * the session's nick.  The stranger is the control that the mask is in
   * force: its line is processed first and must never show at the primary.
   *
   * Before the change: the device was matched by the mask like anyone else
   * and its line was dropped, so "the device's message reaches the primary"
   * fails (on one server and across two).
   */
  async function ownTraffic(deviceOn: ServerConfig): Promise<void> {
    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const p = await createBouncerClient(acc.account, acc.password, { nick: uniqueNick('sip') });
    sessions.push(p.client);
    const d = await createSaslBouncerClient(acc.account, acc.password,
      { host: deviceOn.host, port: deviceOn.port, nick: uniqueNick('sid') });
    sessions.push(d.client);
    expect(d.nick, "setup: the second connection joined the session (it carries the session's nick)").toBe(p.nick);
    await waitLive(p.client, 2);
    const stranger = await connect(HUB, 'six', []);
    const primary: Peer = { c: p.client, nick: p.nick };

    await silence(primary, '+*!*@*');
    try {
      const mark = p.client.allParsedLines.length;
      const strange = `stranger-${uniqueId()}`;
      await answer(stranger.c, [`PRIVMSG ${p.nick} :${strange}`]);
      const own = `own-${uniqueId()}`;
      d.client.send(`PRIVMSG ${p.nick} :${own}`);
      const arrived = await seen(p.client, mark, (m) => m.command === 'PRIVMSG' && last(m) === own, 20_000);
      expect(arrived, `the device's message to its own nick reaches the primary through SILENCE *!*@* (the primary received ${show(p.client.allParsedLines.slice(mark))})`)
        .toBeDefined();
      expect.soft(same(arrived?.source?.nick, p.nick), "it shows under the session's nick").toBe(true);
      expect.soft(raws(p.client.allParsedLines.slice(mark).filter((m) => m.raw.includes(strange))),
        "control: the mask is in force -- the stranger's earlier message never reached the primary").toEqual([]);
    } finally {
      const from = p.client.allParsedLines.length;
      p.client.send('SILENCE -*!*@*');
      await seen(p.client, from, (m) => m.command === 'SILENCE', 5000);
    }
  }

  it("a session's own traffic is not silenced: with the primary's SILENCE +*!*@*, a device on the same server reaches the primary", async () => {
    await ownTraffic(HUB);
  }, 120_000);

  it("a session's own traffic is not silenced: with the primary's SILENCE +*!*@*, a device on the other server reaches the primary", async () => {
    await needLeaf();
    await ownTraffic(LEAF);
  }, 120_000);

  /*
   * Sender and target on different servers.  Only the sender's own server
   * answers "as delivered", and only for a mask it knows; so before the
   * labeled line the sender's server is made to know the mask whatever the
   * bed's SILENCE_CHANMSGS says: an unlabeled primer goes out (if the leaf
   * did not know the mask yet, the hub drops the primer and sends the mask
   * back), then a marker each way puts everything the two servers said about
   * it behind us.
   *
   * Before the change: the leaf, knowing the mask, dropped the labeled
   * PRIVMSG with a bare ACK and no echo; "the sender gets its echo" fails.
   */
  it('across two servers: a labeled PRIVMSG to a silencing user on the other server is echoed with a msgid and the label; the target gets nothing', async () => {
    await needLeaf();
    const target = await connect(HUB, 'sit', []);
    const sender = await connect(LEAF, 'sis', ECHO);
    const witness = await connect(LEAF, 'siw', []);
    const mask = `${sender.nick}!*@*`;

    await silence(target, `+${mask}`);
    let mark = target.c.allParsedLines.length;
    const primer = `primer-${uniqueId()}`;
    await answer(sender.c, [`PRIVMSG ${target.nick} :${primer}`]);
    const early = await upTo(witness.c, target, mark);       // leaf -> hub: the hub has judged the primer
    expect.soft(fromOrAbout(early, sender.nick, primer),
      "the target's own server drops the primer, whatever the sender's server knew").toEqual([]);
    await upTo(target.c, witness, witness.c.allParsedLines.length);   // hub -> leaf: the mask, if sent back, is in

    const label = `s${uniqueId()}`;
    const text = `silenced-far-${uniqueId()}`;
    mark = target.c.allParsedLines.length;
    const got = await answer(sender.c, [`@label=${label} PRIVMSG ${target.nick} :${text}`]);
    const before = await upTo(witness.c, target, mark);
    const echoes = got.filter((m) => m.command === 'PRIVMSG' && last(m) === text);
    expect(echoes.length, `silenced, across servers: the sender gets its echo (received ${show(got)})`).toBe(1);
    expect.soft(echoes[0].tags.label, 'the echo carries the label').toBe(label);
    expect.soft(echoes[0].tags.msgid ?? '', 'the echo carries a msgid').not.toBe('');
    expect.soft(raws(got.filter((m) => m.command === 'ACK')), 'no bare ACK').toEqual([]);
    expect.soft(fromOrAbout(before, sender.nick, text), 'silenced, across servers: the target gets nothing').toEqual([]);

    // The control: the removal is sent to every server; once the leaf has
    // it (a marker hub -> leaf follows it), the same line is delivered.
    await silence(target, `-${mask}`);
    await upTo(target.c, witness, witness.c.allParsedLines.length);
    const text2 = `delivered-far-${uniqueId()}`;
    mark = target.c.allParsedLines.length;
    const got2 = await answer(sender.c, [`@label=d${uniqueId()} PRIVMSG ${target.nick} :${text2}`]);
    const arrived = await seen(target.c, mark, (m) => m.command === 'PRIVMSG' && last(m) === text2);
    expect(arrived, 'mask removed: the PRIVMSG reaches the target on the other server').toBeDefined();
    expect.soft(same(arrived?.source?.nick, sender.nick), 'mask removed: it comes from the sender').toBe(true);
    expect.soft(form(got), 'across servers: silenced and delivered are answered alike').toEqual(form(got2));
  }, 120_000);
});

/*
 * Not covered here, and why:
 *
 *  - A device that connects from another address than its primary (a mask
 *    on the device's own host must not match it; a mask on the primary's
 *    host must).  A device's nick, user and visible host are its primary's
 *    from the moment it attaches, so only its real address can differ, and
 *    no helper connects a client from a second source address.
 *  - The first message to a target on another server whose mask the sender's
 *    server has not learnt yet: the target's server drops it and the sender
 *    gets the delivered answer anyway, so it looks the same from both ends
 *    before and after the change (the cross-server case above pins the
 *    target's side of it with its primer).
 *  - The silenced message in the sender's own CHATHISTORY (kept for the
 *    sending connection alone), the fallback WARN count of a silenced batch
 *    to a target without draft/multiline, CPRIVMSG/CNOTICE, and the order of
 *    the refusals that come before SILENCE (+R, +D, +q, the target limit):
 *    other files' subjects.
 *  - What channel members see of a silenced INVITE (invite-notify, the 345
 *    announce): not settled yet.
 */
