import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { createConnection } from 'node:net';
import { spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
} from '../helpers/index.js';

/**
 * BX C convert-in-place coverage for the everyday flows.
 *
 * `bounce_alias_create` in nefarious/ircd/bouncer_session.c converts an
 * already-introduced (N) client into an alias when a BX C names it.  It is
 * how a merge reaches the other server: two live primaries of one session
 * met after a split, and the newer one, demoted on its own server, is
 * announced there as an alias of the older (the face leaves legacy links
 * with a QUIT).  The everyday flows below never introduce a client by N
 * that a BX C later names, so none of them may reach it.
 *
 * The site writes a debug line each time it runs:
 *   "BX C: converting existing client <numeric> (<nick>) to alias of <nick>"
 * Every bed ircd runs with debug output on its container log, so each
 * scenario reads both fork servers' logs (docker logs --since the
 * scenario's start) and fails if the line appears.
 *
 * Requires the linked profile.  Skips when leaf is unreachable.
 */
describe('Bouncer BX C convert-in-place: never reached by the everyday flows', () => {
  const clients: RawSocketClient[] = [];
  const poolAccounts: string[] = [];

  let leafHost: string;
  let leafPort: number;
  let leafReachable = false;

  beforeAll(async () => {
    leafHost = process.env.IRC_HOST2
      ?? (process.env.IRC_HOST === 'localhost' ? 'localhost' : 'nefarious2');
    leafPort = parseInt(
      process.env.IRC_PORT2 ?? (leafHost === 'localhost' ? '6668' : '6667'),
      10,
    );
    leafReachable = await new Promise<boolean>(resolve => {
      const sock = createConnection({ host: leafHost, port: leafPort });
      const cleanup = (ok: boolean) => {
        sock.removeAllListeners();
        sock.destroy();
        resolve(ok);
      };
      sock.once('connect', () => cleanup(true));
      sock.once('error', () => cleanup(false));
      setTimeout(() => cleanup(false), 2000);
    });
  });

  afterEach(async () => {
    for (const client of clients) {
      try { await bouncerDisableHold(client); } catch { /* ignore */ }
      try { client.close(); } catch { /* ignore */ }
    }
    clients.length = 0;
    for (const account of poolAccounts) {
      releaseTestAccount(account);
    }
    poolAccounts.length = 0;
  });

  const CONVERT_PATTERN = /BX C: converting existing client/;
  const CONTAINERS = ['nefarious', 'nefarious2'] as const;

  /** The lines matching `re` that `container` logged since `sinceIso`. */
  function logLines(container: string, sinceIso: string, re: RegExp): string[] {
    const r = spawnSync('docker', ['logs', '--since', sinceIso, container],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter(l => re.test(l));
  }

  /** The convert-in-place debug lines `container` logged since `sinceIso`. */
  function convertLines(container: string, sinceIso: string): string[] {
    return logLines(container, sinceIso, CONVERT_PATTERN);
  }

  /** Fail if either fork server converted a client in place since `sinceIso`. */
  function assertNoConvert(scenario: string, sinceIso: string) {
    const hits: string[] = [];
    for (const c of CONTAINERS) {
      for (const l of convertLines(c, sinceIso)) hits.push(`${c}: ${l}`);
    }
    if (hits.length > 0) {
      throw new Error(
        `Convert-in-place ran during scenario "${scenario}": an everyday flow ` +
        `introduced by N a client a BX C then named.  Hits:\n${hits.join('\n')}`,
      );
    }
  }

  it('no convert-in-place across multi-server bouncer flow suite', async () => {
    if (!leafReachable) {
      console.warn(
        `Skipping: leaf at ${leafHost}:${leafPort} not reachable. ` +
        'Run scripts/dc.sh -l up -d.',
      );
      return;
    }

    // The debug log is read per scenario from its own start (one second
    // back: docker's --since is at second resolution).
    const since = (): string => new Date(Date.now() - 1000).toISOString();

    // ---- Scenario A: single-server local primary attach ----------------
    // Plain SASL'd bouncer client on testnet.  bounce_setup_local_alias
    // sees no existing primary → becomes primary itself.  No BX C
    // emitted; convert-branch unreachable.  Sanity probe.
    {
      const sinceIso = since();
      const acct = await getTestAccount();
      poolAccounts.push(acct.account);
      const nick = uniqueNick('cba');
      const c = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(c.client);
      await new Promise(r => setTimeout(r, 800));
      assertNoConvert('A: single-server local primary attach', sinceIso);
      try { await bouncerDisableHold(c.client); } catch { /* ignore */ }
      c.client.close();
      clients.splice(clients.indexOf(c.client), 1);
      await new Promise(r => setTimeout(r, 500));
    }

    // ---- Scenario B: hold + reconnect (revive) -------------------------
    // Primary holds, disconnects (state goes HOLDING).  Same account
    // reconnects on same server — bounce_revive picks up the held ghost.
    // No BX C emitted; convert-branch unreachable.
    {
      const sinceIso = since();
      const acct = await getTestAccount();
      poolAccounts.push(acct.account);
      const nick = uniqueNick('cbb');
      const c1 = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(c1.client);
      await bouncerEnableHold(c1.client);
      c1.client.close();
      clients.splice(clients.indexOf(c1.client), 1);
      await new Promise(r => setTimeout(r, 800));
      const c2 = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(c2.client);
      await new Promise(r => setTimeout(r, 800));
      assertNoConvert('B: hold + reconnect revive', sinceIso);
      try { await bouncerDisableHold(c2.client); } catch { /* ignore */ }
      c2.client.close();
      clients.splice(clients.indexOf(c2.client), 1);
      await new Promise(r => setTimeout(r, 500));
    }

    // ---- Scenario C: cross-server alias attach -------------------------
    // Primary on testnet, alias on leaf.  Leaf BX C → testnet receives,
    // testnet's bounce_alias_create runs.  If burst raced ahead of BS A
    // and N'd the alias before BX C arrived, convert-in-place fires.
    {
      const sinceIso = since();
      const acct = await getTestAccount();
      poolAccounts.push(acct.account);
      const nick = uniqueNick('cbc');
      const primary = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(primary.client);
      await bouncerEnableHold(primary.client);
      const alias = await createSaslBouncerClient(acct.account, acct.password, {
        nick, host: leafHost, port: leafPort,
      });
      clients.push(alias.client);
      await new Promise(r => setTimeout(r, 1500));
      // Not vacuous: the hub's debug log is read, and it shows the BX C
      // this scenario sent through bounce_alias_create.
      expect(logLines('nefarious', sinceIso, /BX C: processing alias=/).length,
        "the hub's debug log shows the leaf alias's BX C").toBeGreaterThan(0);
      assertNoConvert('C: cross-server alias attach', sinceIso);
      try { await bouncerDisableHold(primary.client); } catch { /* ignore */ }
      alias.client.close();
      primary.client.close();
      clients.splice(clients.indexOf(alias.client), 1);
      clients.splice(clients.indexOf(primary.client), 1);
      await new Promise(r => setTimeout(r, 500));
    }

    // ---- Scenario D: leaf-first attach ---------------------------------
    // Same account first lands on leaf (becomes primary on leaf), then
    // testnet — testnet's bounce_setup_local_alias detaches the would-be
    // primary, attaches as alias of leaf's primary, emits BX C back to
    // leaf.  Leaf's bounce_alias_create receives BX C for a numeric leaf
    // has never N'd → convert-branch unreachable.
    {
      const sinceIso = since();
      const acct = await getTestAccount();
      poolAccounts.push(acct.account);
      const nick = uniqueNick('cbd');
      const leafPrimary = await createSaslBouncerClient(acct.account, acct.password, {
        nick, host: leafHost, port: leafPort,
      });
      clients.push(leafPrimary.client);
      await bouncerEnableHold(leafPrimary.client);
      const testnetAlias = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(testnetAlias.client);
      await new Promise(r => setTimeout(r, 1500));
      // Not vacuous on the leaf either: its debug log is read, and it shows
      // the hub alias's BX C this scenario sent it.
      expect(logLines('nefarious2', sinceIso, /BX C: processing alias=/).length,
        "the leaf's debug log shows the hub alias's BX C").toBeGreaterThan(0);
      assertNoConvert('D: leaf-first attach', sinceIso);
      try { await bouncerDisableHold(leafPrimary.client); } catch { /* ignore */ }
      testnetAlias.client.close();
      leafPrimary.client.close();
      clients.splice(clients.indexOf(testnetAlias.client), 1);
      clients.splice(clients.indexOf(leafPrimary.client), 1);
      await new Promise(r => setTimeout(r, 500));
    }

    // ---- Scenario E: primary clean QUIT triggers cross-server promote --
    // Primary on testnet, alias on leaf.  Primary QUITs cleanly → 0-tick
    // timer fires → BX P emitted → leaf converts alias → primary.
    // Neither side runs BX C convert-branch (this is BX P, not BX C),
    // but the flow churns through bounce_promote_alias paths that have
    // historically had collisions with BX C re-emission.  Cover it.
    {
      const sinceIso = since();
      const acct = await getTestAccount();
      poolAccounts.push(acct.account);
      const nick = uniqueNick('cbe');
      const primary = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(primary.client);
      await bouncerEnableHold(primary.client);
      const alias = await createSaslBouncerClient(acct.account, acct.password, {
        nick, host: leafHost, port: leafPort,
      });
      clients.push(alias.client);
      await new Promise(r => setTimeout(r, 1500));
      primary.client.send('QUIT :primary leaving for the convert-in-place check');
      primary.client.close();
      clients.splice(clients.indexOf(primary.client), 1);
      await new Promise(r => setTimeout(r, 2500));
      assertNoConvert('E: primary clean QUIT → cross-server promote', sinceIso);
      try { await bouncerDisableHold(alias.client); } catch { /* ignore */ }
      alias.client.close();
      clients.splice(clients.indexOf(alias.client), 1);
      await new Promise(r => setTimeout(r, 500));
    }

    // ---- Scenario F: rapid alias churn ---------------------------------
    // Primary on testnet + repeated leaf alias connect/disconnect.  Each
    // attach/detach cycle drives BX C / BX X pairs; tries to surface any
    // BX-ordering race that could leave a stale N visible to the alias's
    // home server when its own BX C echoes back.
    {
      const sinceIso = since();
      const acct = await getTestAccount();
      poolAccounts.push(acct.account);
      const nick = uniqueNick('cbf');
      const primary = await createSaslBouncerClient(acct.account, acct.password, { nick });
      clients.push(primary.client);
      await bouncerEnableHold(primary.client);
      for (let i = 0; i < 3; i++) {
        const alias = await createSaslBouncerClient(acct.account, acct.password, {
          nick, host: leafHost, port: leafPort,
        });
        clients.push(alias.client);
        await new Promise(r => setTimeout(r, 600));
        alias.client.close();
        clients.splice(clients.indexOf(alias.client), 1);
        await new Promise(r => setTimeout(r, 600));
      }
      assertNoConvert('F: rapid alias churn (BX C/BX X cycles)', sinceIso);
      try { await bouncerDisableHold(primary.client); } catch { /* ignore */ }
      primary.client.close();
      clients.splice(clients.indexOf(primary.client), 1);
      await new Promise(r => setTimeout(r, 500));
    }
  }, 60_000);
});
