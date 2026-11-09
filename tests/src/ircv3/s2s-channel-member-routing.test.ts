/**
 * W5 Task 13: a channel TAGMSG goes only toward links with a member behind
 * them, like a single-line channel PRIVMSG.
 *
 * Before Task 13 a channel TAGMSG -- a reaction, a typing notice -- went to
 * every IRCv3-aware link, origin (m_tagmsg) and relay (ms_tagmsg) alike,
 * whatever its members: typing notices crossed every fork link and a
 * server with no member stored the reactions.  Now both legs walk the
 * channel's members (sendcmdto_channel_serv_butone_v3) and send once per
 * link that has a member behind it (deaf members skipped, as TAGMSG's own
 * local delivery skips them); a legacy link still gets nothing.
 *
 * A channel multiline batch's ORIGIN was already member-routed (M5 pins
 * it); its relay is the RUN_RESTART_TESTS file s2s-channel-relay-routing.
 *
 * Each negative case reads the receiving server's "Server Parsing:" log up
 * to a fence: a TOPIC set by the sender's side after the line under test,
 * which every server gets.  A link is FIFO, so a TM sent before the fence
 * is parsed before it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  uniqueChannel,
  uniqueId,
  releaseTestAccount,
  waitParsedServerLines,
  RawSocketClient,
} from '../helpers/index.js';
import { HUB, LEAF, CH_CAPS, authed, plain, sleep } from '../helpers/chathistory-bed.js';

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tmFor = (chan: string): RegExp => new RegExp(` TM (@\\S+ )?${esc(chan)}(\\s|$)`, 'i');
const topicFor = (chan: string, text: string): RegExp =>
  new RegExp(` T ${esc(chan)} .*:${esc(text)}`, 'i');

describe('a channel TAGMSG goes only toward links with a member behind them (W5 Task 13)', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  afterEach(() => {
    for (const c of clients) {
      try {
        c.send('QUIT');
        c.close();
      } catch {
        /* already gone */
      }
    }
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  /**
   * `sender` sends `line` in `chan`, then sets a TOPIC (the fence); returns
   * the lines `container` parsed from just before the line up to the fence.
   */
  async function sendFenced(
    container: 'nefarious' | 'nefarious2',
    sender: RawSocketClient,
    chan: string,
    line: string,
  ): Promise<string[]> {
    const t0 = new Date(Date.now() - 1000).toISOString();
    const fence = `fence-${uniqueId()}`;
    sender.send(line);
    await sleep(300);
    sender.send(`TOPIC ${chan} :${fence}`);
    const lines = await waitParsedServerLines(container, t0,
      (ls) => ls.some((l) => topicFor(chan, fence).test(l)), 20_000);
    const at = lines.findIndex((l) => topicFor(chan, fence).test(l));
    expect(at, `${container} parsed the fence TOPIC`).toBeGreaterThanOrEqual(0);
    return lines.slice(0, at);
  }

  /** H1 (hub, authed, op) and H2 (hub) in a fresh channel; nobody on the leaf. */
  async function hubOnly(prefix: string): Promise<{ chan: string; h1: RawSocketClient }> {
    const chan = uniqueChannel(prefix);
    const h1 = track(await authed(HUB, 'mrh', pool));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    const h2 = track(await plain(HUB, 'mrh'));
    h2.send(`JOIN ${chan}`);
    await h2.waitForJoin(chan);
    await sleep(1000);
    return { chan, h1 };
  }

  it('a channel TAGMSG from a hub user never reaches a leaf with no member', async () => {
    const { chan, h1 } = await hubOnly('mr1');
    const lines = await sendFenced('nefarious2', h1, chan, `@+draft/react=r-${uniqueId()} TAGMSG ${chan}`);
    expect(lines.filter((l) => tmFor(chan).test(l))).toEqual([]);
  }, 60_000);

  it('a typing notice is not sent to the leaf either', async () => {
    const { chan, h1 } = await hubOnly('mr2');
    const lines = await sendFenced('nefarious2', h1, chan, `@+typing=active TAGMSG ${chan}`);
    expect(lines.filter((l) => tmFor(chan).test(l))).toEqual([]);
  }, 60_000);

  it('a reaction from the leaf reaches the hub only when a member is behind it', async () => {
    const chan = uniqueChannel('mr3');
    const l1 = track(await authed(LEAF, 'mrl', pool));
    l1.send(`JOIN ${chan}`);
    await l1.waitForJoin(chan);
    const l2 = track(await plain(LEAF, 'mrl'));
    l2.send(`JOIN ${chan}`);
    await l2.waitForJoin(chan);
    await sleep(1000);
    const lines = await sendFenced('nefarious', l1, chan, `@+draft/react=r-${uniqueId()} TAGMSG ${chan}`);
    expect(lines.filter((l) => tmFor(chan).test(l))).toEqual([]);
  }, 60_000);

  it('a channel TAGMSG reaches the leaf once it has a member', async () => {
    const { chan, h1 } = await hubOnly('mr4');
    const lm = track(await plain(LEAF, 'mrm'));
    lm.send(`JOIN ${chan}`);
    await lm.waitForJoin(chan);
    await sleep(1000);
    const react = `r-${uniqueId()}`;
    const lines = await sendFenced('nefarious2', h1, chan, `@+draft/react=${react} TAGMSG ${chan}`);
    expect(lines.filter((l) => tmFor(chan).test(l)), 'the leaf parsed one TM').toHaveLength(1);
    await sleep(500);
    expect(lm.allLines.filter((l) => / TAGMSG /.test(l) && l.includes(react)),
      'the leaf member got it once').toHaveLength(1);
  }, 60_000);

  it('a multiline batch from a hub user never reaches a leaf with no member', async () => {
    const chan = uniqueChannel('mr5');
    const h1 = track(await authed(HUB, 'mrh', pool, undefined, [...CH_CAPS, 'draft/multiline']));
    h1.send(`JOIN ${chan}`);
    await h1.waitForJoin(chan);
    await sleep(1000);
    const id = uniqueId();
    const ref = `ml${id.slice(0, 6)}`;
    const t0 = new Date(Date.now() - 1000).toISOString();
    h1.send(`BATCH +${ref} draft/multiline ${chan}`);
    for (const s of ['a', 'b', 'c']) h1.send(`@batch=${ref} PRIVMSG ${chan} :${s}-${id}`);
    h1.send(`BATCH -${ref}`);
    await sleep(500);
    const fence = `fence-${id}`;
    h1.send(`TOPIC ${chan} :${fence}`);
    const lines = await waitParsedServerLines('nefarious2', t0,
      (ls) => ls.some((l) => topicFor(chan, fence).test(l)), 20_000);
    const at = lines.findIndex((l) => topicFor(chan, fence).test(l));
    expect(at, 'the leaf parsed the fence TOPIC').toBeGreaterThanOrEqual(0);
    expect(lines.slice(0, at).filter((l) => / ML /.test(l) && l.includes(id))).toEqual([]);
  }, 60_000);
});
