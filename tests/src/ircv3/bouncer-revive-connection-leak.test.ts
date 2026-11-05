import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  createRawSocketClient,
  IRC_OPER,
} from '../helpers/index.js';
import { runCheck } from '../helpers/check-parser.js';

/**
 * A revive frees the reviving login's Connection (#138 F6-g).
 *
 * bounce_revive() moves a new login's socket onto the held ghost and frees
 * the login as a husk.  It used to clear the login's socket data before
 * socket_del_keepfd(), so the socket's ET_DESTROY found no Connection and
 * never cleared FREEFLAG_SOCKET; free_client() then kept the Connection for
 * an ET_DESTROY that could no longer free it: one Connection leaked per
 * revive.  STATS x counts the Connections in use: at the same state (the
 * session held, nothing of the account connected), it is the same before
 * and after any number of revives.
 *
 * Needs a quiet hub: another connection opened or closed during the run
 * moves the count.
 */
const REVIVES = 5;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** STATS x's "Connections: inuse N" on `op`'s server. */
async function connectionsInUse(op: RawSocketClient): Promise<number> {
  op.clearRawBuffer();
  op.send('STATS x');
  const line = await op.waitForLine(/Connections: inuse \d+/, 8000);
  await op.waitForNumeric('219', 8000);
  return parseInt(/Connections: inuse (\d+)/.exec(line)![1], 10);
}

async function heldState(op: RawSocketClient, nick: string, ms = 15_000): Promise<string> {
  const deadline = Date.now() + ms;
  let state = '';
  while (Date.now() < deadline) {
    try {
      const st = await runCheck(op, nick, 8000);
      state = (/Session state:: (.*)$/.exec(st.rawLines.find(l => /Session state::/.test(l)) ?? '')?.[1] ?? '').trim();
    } catch { state = ''; }
    if (state === 'HOLDING') return state;
    await sleep(300);
  }
  return state;
}

describe('A revive frees the reviving connection (STATS x)', () => {
  let op: RawSocketClient;
  let account = '';
  let password = '';
  let fromPool = false;

  beforeAll(async () => {
    op = await createRawSocketClient();
    await op.capLs();
    op.capEnd();
    op.register(uniqueNick('rcl'));
    await op.waitForNumeric('001', 10_000);
    await sleep(500);
    op.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await op.waitForNumeric('381', 5000);
    ({ account, password, fromPool } = await getTestAccount());
  }, 60_000);

  afterAll(async () => {
    try { op.send('QUIT'); op.close(); } catch { /* */ }
    if (fromPool) releaseTestAccount(account);
  });

  afterEach(async () => {
    // Leave the account with no session: revive it and turn hold off.
    try {
      const c = await createSaslBouncerClient(account, password);
      await bouncerDisableHold(c.client);
      c.client.send('QUIT');
      c.client.close();
    } catch { /* best effort */ }
  });

  it(`${REVIVES} revives leave the Connections in use where they were`, async () => {
    const first = await createSaslBouncerClient(account, password, { nick: uniqueNick('rcl') });
    expect(await bouncerEnableHold(first.client), 'hold on').toBe(true);
    const nick = first.nick;
    first.client.send('QUIT :held');
    expect(await heldState(op, nick), 'held').toBe('HOLDING');
    await sleep(500);
    const before = await connectionsInUse(op);

    for (let i = 0; i < REVIVES; i++) {
      const c = await createSaslBouncerClient(account, password, { nick: uniqueNick('rcl') });
      expect(c.nick, `revive ${i + 1} revived the ghost`).toBe(nick);
      c.client.send('QUIT :held');
      expect(await heldState(op, nick), `held again after revive ${i + 1}`).toBe('HOLDING');
    }
    await sleep(500);
    const after = await connectionsInUse(op);
    console.log(`Connections in use: ${before} before, ${after} after ${REVIVES} revives`);

    expect(after - before, `Connections in use: ${before} before, ${after} after ${REVIVES} revives`).toBe(0);
  }, 180_000);
});
