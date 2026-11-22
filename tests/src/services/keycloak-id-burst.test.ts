/**
 * During a burst, a different Keycloak id under a bound name is decided as
 * it is outside one: the name was recreated in Keycloak, and by default
 * (keycloak_id_reset 0) X3 refuses the bind and reports it, keeping the
 * stored id and the data; nobody is disconnected.  The same run shows the id
 * surviving a hop (the client sits on nefarious2, X3 links behind the hub)
 * and X3's relink re-sending it.
 *
 * Keycloak mode (x3 feature/keycloak-backend, the bed since 2026-11-21):
 * the first login of the name on a fork server stamps X3 with the account
 * and its id; X3 has no handle yet, looks the stamp up in Keycloak and
 * creates the handle bound to that id -- a moment after the hub's login,
 * so the binding is polled for (it was read at once before).
 *
 * The recreated user gets a different password, so its login misses the
 * ircd's positive SASL cache and reaches Keycloak; no webhook delivery is
 * involved.  keycloak_id_reset 1 (the account reset) is not covered: the
 * bed runs with it off; the file skips under KC_ID_RESET=1.
 *
 * DISRUPTIVE: stops and starts the x3 container.  GATED behind KC_ID_BIND=1
 * and X3_KEYCLOAK_MODE=1.  Cleanup: the X3 handle (REBIND *, OUNREGISTER
 * FORCE) and the Keycloak user.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { run, flushX3Saxdb } from '../helpers/bed-control';
import { createRawSocketClient, createClientOnServer, SECONDARY_SERVER, PRIMARY_SERVER, RawSocketClient } from '../helpers/ircv3-client.js';
import { waitForCondition } from '../helpers/index.js';
import { authenticateSaslPlain } from '../helpers/sasl';
import { createOperClient, NICKSERV_NICK, OPSERV_NICK } from '../helpers/x3-client';
import { createIrcOper } from '../helpers/s2s-wire';
import { nickPresent } from '../helpers/webhook-post';
import {
  KC_MODE, kcAdmin, compactKcId, ensureRebindBound, removeX3Handle, waitForX3Log, x3LogsSince,
} from '../helpers/x3-keycloak';

const RESET = process.env.KC_ID_RESET === '1';
const GATED = process.env.KC_ID_BIND !== '1' || !KC_MODE || RESET;

// 'test*' is swept by src/scripts/cleanup-tests.ts.
const tag = Math.random().toString(36).slice(2, 7);
const NAME = `testbst${tag}`;
const PASSWORD = 'Burst!2026';
const PASSWORD_AFTER = 'Burst!2026-again';

/** Log in by SASL PLAIN and finish registration on the given client. */
async function loginOn(c: RawSocketClient, nick: string, password: string): Promise<void> {
  await c.capLs();
  await c.capReq(['sasl']);
  const r = await authenticateSaslPlain(c, NAME, password);
  expect(r.success, `SASL PLAIN as ${NAME}: ${r.error}`).toBe(true);
  c.capEnd();
  c.register(nick);
  await c.waitForNumeric('001', 15000);
}

/** X3's view of who a client is: the account name, or '' when X3 has no binding. */
async function boundAccount(c: RawSocketClient): Promise<string> {
  c.clearRawBuffer();
  c.send(`PRIVMSG ${NICKSERV_NICK} :ACCOUNTINFO`);
  const line = await c.waitForLine(/Account Information for|must be authenticated/, 8000).catch(() => '');
  return /Account Information for \x02?([^\x02\s]+)/.exec(line)?.[1] ?? '';
}

/** Close a client and KILL its held bouncer ghost, so nothing of the old owner stays on the network. */
async function closeAndReap(c: RawSocketClient, nick: string): Promise<void> {
  try { c.send('QUIT'); } catch { /* */ }
  c.close();
  const op = await createIrcOper(PRIMARY_SERVER);
  try {
    await waitForCondition(async () => {
      op.send(`KILL ${nick} :test cleanup`);
      return !(await nickPresent(op, nick));
    }, { timeoutMs: 15_000, pollIntervalMs: 500, description: `${nick} gone after KILL` });
  } finally {
    op.send('QUIT');
    op.close();
  }
}

/** Start x3 and wait until it has finished bursting with its uplink. */
async function startX3AndWaitForLink(): Promise<void> {
  const since = new Date().toISOString();
  run('docker', ['start', 'x3']);
  await waitForX3Log(/End of burst|W: DH EB|W: DH Z/, since, 90_000);
}

describe('a different Keycloak id during a burst (Keycloak mode)', () => {
  let idBefore = '';
  let idAfter = '';

  beforeAll(async () => {
    if (GATED) return;
    idBefore = await kcAdmin.createUser({ username: NAME, password: PASSWORD, email: `${NAME}@example.com` });
  }, 60_000);

  afterAll(async () => {
    if (GATED) return;
    try { run('docker', ['start', 'x3']); } catch { /* already running */ }
    try {
      const op = await createOperClient();
      try {
        const god = (await op.serviceCmd(OPSERV_NICK, 'GOD ON')).join('\n');
        expect(god, 'GOD ON').toMatch(/Security override has been enabled|already have security override enabled/);
        await ensureRebindBound(op);
        await removeX3Handle(op, NAME);
      } finally {
        op.close();
      }
    } finally {
      const u = await kcAdmin.findUser(NAME);
      if (u) await kcAdmin.deleteUser(u.id);
    }
  }, 180_000);

  it.skipIf(GATED)('is refused without a disconnect, and the id crosses the hop and the relink', async () => {
    // Bind the handle to the current user's id, and get it on disk.
    const owner = await createRawSocketClient();
    await loginOn(owner, `bst${tag}a`, PASSWORD);
    try {
      await waitForCondition(async () => (await boundAccount(owner)) === NAME, {
        timeoutMs: 15_000, pollIntervalMs: 500,
        description: 'X3 auto-created the handle after its Keycloak look-up and bound the owner',
      });
    } finally {
      await closeAndReap(owner, `bst${tag}a`);
    }
    await flushX3Saxdb(NAME);

    // A new user with the same name, while X3 is away.
    await kcAdmin.deleteUser(idBefore);
    idAfter = await kcAdmin.createUser({ username: NAME, password: PASSWORD_AFTER, email: `${NAME}@example.com` });
    expect(idAfter, 'a recreated user has a new id').not.toBe(idBefore);
    run('docker', ['stop', 'x3']);

    const c = await createClientOnServer(SECONDARY_SERVER);   // nefarious2: one hop from X3's uplink
    try {
      await loginOn(c, `bst${tag}b`, PASSWORD_AFTER);

      // X3 comes back and receives the client in the burst with the new id.
      const since = new Date().toISOString();
      await startX3AndWaitForLink();
      await waitForX3Log(new RegExp(`account ${NAME} with a different Keycloak id during a burst `
        + `\\(${compactKcId(idAfter)}, stored ${compactKcId(idBefore)}\\): bind refused`), since, 30_000);
      expect(x3LogsSince(since), 'and did not reset the account')
        .not.toMatch(new RegExp(`account ${NAME} with a different Keycloak id .*: account data reset`));

      c.clearRawBuffer();
      c.send('PING :still-here');
      await c.waitForLine(/PONG/, 8000);                       // not disconnected
      expect(await boundAccount(c), 'X3 refused the bind').toBe('');
    } finally {
      await closeAndReap(c, `bst${tag}b`);
    }
  }, 300_000);
});
