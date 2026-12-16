/**
 * W5 Task 10: webpush during a split -- D-W decided: keep today's behaviour.
 *
 * A characterization pin, not a new requirement. At a split the far-side
 * aliases are untracked (`bounce_alias_untrack`, s_misc.c:442): an alias
 * whose numeric no longer resolves on the deciding server reads as held
 * (`wp_conn_state`, m_webpush.c). So a session whose primary is held and
 * whose only other member is a now-unreachable far-side alias is read as
 * fully unattended, and a message to it pushes -- even though that alias
 * was live and had just spoken, and would have suppressed the same push
 * had the link stayed up. The primary's own server decides alone; a push
 * from it is that message's only delivery to the far side. See the user's
 * ruling D-W (keep today's behaviour) and the brief
 * (.superpowers/sdd/2026-10-24-s2s-w5-history-federation/task-10-brief.md).
 *
 * pushKeys() and statsCounters() are copied from webpush-attention.test.ts
 * (:36, :58) rather than shared, matching that file's own self-contained
 * style.
 */
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { kcAdmin } from '../helpers/x3-keycloak.js';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import {
  RawSocketClient,
  createRawSocketClient,
  uniqueNick,
  uniqueId,
  getTestAccount,
  createBouncerClient,
  createSaslBouncerClient,
  bouncerDisableHold,
  isSecondaryServerAvailable,
} from '../helpers/index.js';
import { HUB, LEAF, acrossLeafSplit, ircOper, sleep } from '../helpers/chathistory-bed.js';

/** Keycloak ids of the accounts freshSaslAccount() made; deleted when the file ends. */
const madeUsers: string[] = [];

afterAll(async () => {
  for (const id of madeUsers.splice(0)) {
    try { await kcAdmin.deleteUser(id); } catch (err) {
      console.warn(`could not delete Keycloak user ${id}: ${(err as Error).message}`);
    }
  }
}, 60_000);

/** A fresh account that SASL accepts: AuthServ REGISTER (e-mail
 * verification is off on this bed), then SASL polled until the account
 * has reached Keycloak through LDAP. Copied from
 * chathistory-trim-fairness.test.ts's freshSaslAccount(): a pool account
 * can carry stale webpush endpoints from earlier runs (see
 * webpush-attention.test.ts's comment on statsCounters()), and the push
 * counter deltas this test checks need exactly one endpoint registered. */
async function freshSaslAccount(): Promise<{ account: string; password: string }> {
  const acc = await getTestAccount({ requireFresh: true });
  // Made in Keycloak through its admin API: X3 keeps its accounts there, and
  // AuthServ REGISTER only answers with the address of the web page.
  madeUsers.push(await kcAdmin.createUser({ username: acc.account, password: acc.password, email: acc.email }));
  for (let i = 0; i < 18; i++) {
    try {
      const probe = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('wpfp') });
      try { await bouncerDisableHold(probe.client); } catch { /* */ }
      probe.client.send('QUIT');
      probe.client.close();
      return { account: acc.account, password: acc.password };
    } catch {
      await sleep(10_000);
    }
  }
  throw new Error(`${acc.account} never became usable for SASL`);
}

/** A real P-256 point: encryption (ECDH with the subscriber's key) fails
 * on a random 64-byte blob, and a failed encrypt is "not submitted", not
 * "sent". Copied from webpush-attention.test.ts:36. */
function pushKeys(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const p256dh = Buffer.concat([
    Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
  const auth = randomBytes(16).toString('base64url');
  return `p256dh=${p256dh};auth=${auth}`;
}

/** Copied from webpush-attention.test.ts:58. */
async function statsCounters(o: RawSocketClient): Promise<{ sent: number; attended: number; notSubmitted: number; idleWindow: number }> {
  o.clearRawBuffer();
  o.send('STATS webpush');
  let sent = -1, attended = -1, notSubmitted = -1, idleWindow = -1;
  for (;;) {
    const m = await o.waitForParsedLine(x => x.command === '249' || x.command === '219', 20000);
    if (m.command === '219') break;
    const t = m.params[m.params.length - 1];
    let r = /Pushes since boot: (\d+) sent.* (\d+) not submitted/.exec(t);
    if (r) { sent = parseInt(r[1], 10); notSubmitted = parseInt(r[2], 10); }
    r = /Suppressed since boot: (\d+) attended.*idle window (\d+) s/.exec(t);
    if (r) { attended = parseInt(r[1], 10); idleWindow = parseInt(r[2], 10); }
  }
  expect(sent, 'STATS webpush has no push counters (old build?)').toBeGreaterThanOrEqual(0);
  return { sent, attended, notSubmitted, idleWindow };
}

describe('draft/webpush during a split (D-W: keep today\'s behaviour)', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  let endpointOwner: { c: RawSocketClient; endpoint: string } | null = null;

  afterEach(async () => {
    if (endpointOwner) {
      try { endpointOwner.c.send(`WEBPUSH UNREGISTER ${endpointOwner.endpoint}`); } catch { /* gone */ }
      endpointOwner = null;
      await sleep(300);
    }
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
  });

  it('a PM during a split pushes from the primary side though the far-side alias was active', async (ctx) => {
    if (!(await isSecondaryServerAvailable())) ctx.skip();
    const opHub = await ircOper();
    clients.push(opHub);

    const acc = await freshSaslAccount();

    // Primary on the hub, with a subscription.
    const p = await createBouncerClient(acc.account, acc.password, {
      nick: uniqueNick('wps'), extraCaps: ['draft/webpush'],
    });
    bouncers.push(p.client);
    const aNick = p.nick;

    const endpoint = `https://webhook.site/${uniqueId()}-split`;
    p.client.clearRawBuffer();
    p.client.send(`WEBPUSH REGISTER ${endpoint} ${pushKeys()}`);
    const ack = await p.client.waitForParsedLine(
      m => (m.command === 'WEBPUSH' && m.params[0] === 'REGISTER') || m.command === 'FAIL', 5000);
    expect(ack.command, ack.raw).toBe('WEBPUSH');

    // Alias on the leaf, attached to the same session.
    const a = await createSaslBouncerClient(acc.account, acc.password, {
      host: LEAF.host, port: LEAF.port,
    });
    bouncers.push(a.client);
    endpointOwner = { c: a.client, endpoint };
    await sleep(1000);

    // The alias speaks: recently active and present, so it would attend
    // (and suppress a push) were the link still up.
    a.client.send(`PRIVMSG ${aNick} :leaf alias keeps attending`);
    await sleep(500);

    await acrossLeafSplit(opHub, async () => {
      // The far-side alias is now untracked from the session's roster
      // (bounce_alias_untrack, at the split) -- the hub sees no live
      // device anywhere to hand the session to. Only now is it safe to
      // drop the primary to held: with a live remote alias still on the
      // roster, the same QUIT would instead have scheduled a
      // cross-server promote to it (bounce_disconnect_action /
      // bounce_schedule_cross_server_promote), handing the account's
      // identity to the alias within the next tick -- not what this
      // test is pinning.
      p.client.send('QUIT :phone away');
      await sleep(1500);

      const sender = await createRawSocketClient(HUB.host, HUB.port);
      clients.push(sender);
      await sender.capLs();
      sender.capEnd();
      sender.register(uniqueNick('wpsnd'));
      await sender.waitForNumeric('001');
      await sleep(300);

      const c0 = await statsCounters(opHub);
      sender.send(`PRIVMSG ${aNick} :w5 split push`); await sleep(2000);
      const c1 = await statsCounters(opHub);
      expect(c1.sent + c1.notSubmitted).toBe(c0.sent + c0.notSubmitted + 1);
      expect(c1.attended).toBe(c0.attended);
    });
  }, 240000);
});
