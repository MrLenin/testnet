import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  uniqueChannel,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  connectClient,
  connectSlotClient,
  createIrcOper,
  ownNick,
} from '../helpers/index.js';

/**
 * A legacy-origin QUIT is minted once (audit 0.4d).
 *
 * The stock slot (L) never sends P10 message tags, so a slot user's QUIT
 * line leaves the hub's link stash for L empty. `ms_quit` used to arm that
 * empty stash as the event's id/time (`exit_arm_s2s_event`), so the only
 * thing it ever handed `exit_client` was "no id" -- the relay to the leaf
 * (which reads the same link's stash while the QUIT line is current) and
 * the hub's own local broadcast and rows (which read the arm) each fell
 * through to their own fallback mint instead, and ended up with two
 * different ids and times for one event.
 *
 * `ms_quit` now mints into the link's own stash first whenever it is
 * empty, before arming it, so the relay and the local path read the same
 * freshly minted id and time.
 *
 * A KILL of a slot user never goes through `ms_quit` at all -- it travels
 * as a KILL token, and the leaf processes its own `ms_kill` independently
 * -- so it must keep minting its own id locally rather than picking up
 * whatever that user's last line left in a link's stash.
 */
describe('a legacy-origin QUIT is minted once (audit 0.4d)', () => {
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const clients: RawSocketClient[] = [];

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
  });

  it("a slot user's QUIT carries one msgid on the hub and on the leaf", async () => {
    const chan = uniqueChannel('w2t4q');
    const h = await connectClient(PRIMARY_SERVER, 'w2t4h', ['message-tags', 'server-time']);
    clients.push(h);
    const o = await connectClient(SECONDARY_SERVER, 'w2t4o', ['message-tags', 'server-time']);
    clients.push(o);
    const l = await connectSlotClient('w2t4l');
    clients.push(l);
    const lNick = ownNick(l);

    for (const c of [h, o, l]) c.send(`JOIN ${chan}`);
    for (const c of [h, o, l]) await c.waitForJoin(chan);
    await sleep(1000);

    l.send('QUIT :legacy bye');
    const onH = await h.waitForParsedLine(
      m => m.command === 'QUIT' && m.source?.nick === lNick,
      5000,
    );
    const onO = await o.waitForParsedLine(
      m => m.command === 'QUIT' && m.source?.nick === lNick,
      5000,
    );
    expect(onH.tags.msgid, "the hub's QUIT carried no msgid").toBeTruthy();
    expect(onO.tags.msgid, "the leaf's QUIT carried no msgid").toBeTruthy();
    expect(onO.tags.msgid).toBe(onH.tags.msgid);
    expect(onH.tags.time, "the hub's QUIT carried no time").toBeTruthy();
    expect(onO.tags.time, "the leaf's QUIT carried no time").toBeTruthy();
    expect(onO.tags.time).toBe(onH.tags.time);

    // l already quit; drop it from cleanup so afterEach doesn't re-send QUIT.
    clients.splice(clients.indexOf(l), 1);
  }, 30000);

  it("a KILLed slot user's exit does not reuse the id of that user's last line", async () => {
    const chan = uniqueChannel('w2t4k');
    const o = await connectClient(SECONDARY_SERVER, 'w2t4o2', ['message-tags']);
    clients.push(o);
    const l2 = await connectSlotClient('w2t4l2');
    clients.push(l2);
    const l2Nick = ownNick(l2);
    const oper = await createIrcOper(PRIMARY_SERVER);
    clients.push(oper);

    for (const c of [o, l2]) c.send(`JOIN ${chan}`);
    for (const c of [o, l2]) await c.waitForJoin(chan);
    await sleep(1000);

    l2.send(`PRIVMSG ${chan} :last words`);
    const lastLine = await o.waitForParsedLine(
      m => m.command === 'PRIVMSG' && m.params[1] === 'last words',
      5000,
    );
    expect(lastLine.tags.msgid, "l2's message carried no msgid").toBeTruthy();
    await sleep(500);

    oper.send(`KILL ${l2Nick} :test kill`);
    const onO = await o.waitForParsedLine(
      m => m.command === 'QUIT' && m.source?.nick === l2Nick,
      5000,
    );
    expect(onO.tags.msgid, "the leaf's exit for the KILL carried no msgid").toBeTruthy();
    expect(onO.tags.msgid).not.toBe(lastLine.tags.msgid);

    // l2 was killed; drop it from cleanup so afterEach doesn't re-send QUIT.
    clients.splice(clients.indexOf(l2), 1);
  }, 30000);
});
