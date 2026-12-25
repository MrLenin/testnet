import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  IRC_OPER,
  X3_ADMIN,
  uniqueNick,
  getTestAccount,
  releaseTestAccount,
} from '../helpers/index.js';
import {
  createBouncerClient,
  createSaslBouncerClient,
  bouncerDisableHold,
} from '../helpers/bouncer.js';
import { operOn } from '../helpers/chathistory-bed.js';
import { acrossLeafSplit } from '../helpers/bed-control.js';

/**
 * An oper's privileges after its session changes primary.
 *
 * Production, 2026-11-23: a session opered by X3's auto-oper, primary on one
 * server, a device on the next.  The device had +o, its CHECK was answered
 * "517 CHECK :Command disabled." (mo_check's reply to a caller without
 * PRIV_CHECK) and the device's server showed no operator line in WHOIS
 * (SeeOper needs the target's PRIV_DISPLAY).  The flag had followed the
 * session, the privilege list had not.
 *
 * The cause: another server's copy of a device carries the mode flags and
 * never the privileges.  When that device becomes the session's primary,
 * nothing gives its copies the old primary's privileges, and nobody sends
 * PRIVS for the new numeric (X3 opers only a user it sees as no oper).  A
 * device that attaches on such a server copies the empty list.
 *
 * CHECK tests privileges only, so it shows the state without side effects.
 * Never use KILL here.
 */

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** CHECK <nick> from @a c: 'allowed' (any CHECK reply line), or 'refused'
 * (481 from a non-oper, 517 from an oper without PRIV_CHECK). */
async function checkAllowed(c: RawSocketClient, nick: string): Promise<'refused' | 'allowed'> {
  c.clearRawBuffer();
  c.send(`CHECK ${nick}`);
  const reply = await c.waitForParsedLine(
    m => m.command === '481' || m.command === '517'
      || /^(28[6-9]|290|291)$/.test(m.command), 6000);
  return (reply.command === '481' || reply.command === '517') ? 'refused' : 'allowed';
}

/** Does @a server's own copy of @a nick show the operator line (313) to a
 * plain user?  A single-argument WHOIS is answered from the asked server's
 * copy; 313 needs that copy to hold PRIV_DISPLAY. */
async function whoisShowsOper(server: { host: string; port: number }, nick: string): Promise<boolean> {
  const c = await createRawSocketClient(server.host, server.port);
  try {
    await c.capLs();
    c.capEnd();
    c.register(uniqueNick('opw'));
    await c.waitForNumeric('001');
    await sleep(300);
    c.clearRawBuffer();
    c.send(`WHOIS ${nick}`);
    let oper = false;
    for (;;) {
      const m = await c.waitForParsedLine(
        x => x.command === '313' || x.command === '318' || x.command === '401', 6000);
      if (m.command === '313') { oper = true; continue; }
      break;
    }
    return oper;
  } finally {
    try { c.send('QUIT'); } catch { /* */ }
    c.close();
  }
}

describe('Bouncer session oper privileges after a change of primary', () => {
  const clients: RawSocketClient[] = [];
  const poolAccounts: string[] = [];
  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  /*
   * The bed's multi profile links hub2, a third fork server, to the hub,
   * and it stays linked while this file runs.  At the relink of a split
   * case hub2 hears the leaf primary's N while it holds the hub's under
   * the same nick, and follows the hub's merge of the two (the same-link
   * successor rule).  It used to collide them by the classic rules and
   * KILL both, which ended the session everywhere, so this file stopped
   * hub2's container.
   */

  afterEach(async () => {
    for (const c of clients) {
      try { c.close(); } catch { /* */ }
    }
    clients.length = 0;
    for (const a of poolAccounts) releaseTestAccount(a);
    poolAccounts.length = 0;
  });

  /**
   * Two connections of one session on the hub; @a grant makes the session an
   * oper; the first connection quits, so the second becomes the primary.
   * Then a device attaches on the leaf.  Returns that device and the nick.
   */
  async function promotedThenLeafDevice(account: string, password: string, tag: string,
                                        grant: (first: RawSocketClient, nick: string) => Promise<void>) {
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick(tag) });
    track(first);
    await grant(first, nick);
    const { client: second, nick: snick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick(tag + 'a') });
    track(second);
    expect(snick, 'setup: the second connection joined the session').toBe(nick);
    await sleep(1000);
    expect(await checkAllowed(second, nick),
      'setup: the second connection is an oper with the first').toBe('allowed');

    first.send('QUIT :the primary leaves');
    await sleep(2500);
    expect(await checkAllowed(second, nick),
      'setup: the promoted connection keeps its privileges on its own server').toBe('allowed');

    const { client: leaf, nick: lnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick(tag + 'l'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(leaf);
    expect(lnick, 'setup: the leaf connection joined the session').toBe(nick);
    await sleep(1500);
    return { second, leaf, nick };
  }

  async function done(second: RawSocketClient, leaf: RawSocketClient) {
    leaf.send('QUIT');
    await sleep(300);
    await bouncerDisableHold(second);
    second.send('QUIT');
    await sleep(300);
  }

  it('a session opered by X3 keeps its privileges on another server after its primary changes', async () => {
    /* The X3 admin account: AuthServ's auto_oper opers it when the hub's
     * login reaches X3.  Wait for the +o before anything else. */
    const { second, leaf, nick } = await promotedThenLeafDevice(
      X3_ADMIN.account, X3_ADMIN.password, 'oppx',
      async (first, nick) => {
        const deadline = Date.now() + 15000;
        for (;;) {
          first.clearRawBuffer();
          first.send(`MODE ${nick}`);
          const m = await first.waitForNumeric('221', 5000);
          if ((m.params[1] ?? '').includes('o')) break;
          if (Date.now() > deadline) throw new Error('setup: X3 did not auto-oper the admin account');
          await sleep(500);
        }
      });
    try {
      expect(await whoisShowsOper(SECONDARY_SERVER, nick),
        'the leaf\'s copy of the new primary holds its privileges (operator line in WHOIS)').toBe(true);
      expect(await checkAllowed(leaf, nick),
        'a device attached on the leaf after the change of primary has the privileges').toBe('allowed');
    } finally {
      await done(second, leaf);
    }
  }, 90_000);

  /** Wait until @a c's own MODE reply carries +o (X3's auto-oper has landed). */
  async function untilOper(c: RawSocketClient, nick: string) {
    const deadline = Date.now() + 15000;
    for (;;) {
      c.clearRawBuffer();
      c.send(`MODE ${nick}`);
      const m = await c.waitForNumeric('221', 5000);
      if ((m.params[1] ?? '').includes('o')) return;
      if (Date.now() > deadline) throw new Error('setup: X3 did not auto-oper the admin account');
      await sleep(500);
    }
  }

  async function operUp(c: RawSocketClient) {
    c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
    await c.waitForNumeric('381', 5000);
    await sleep(1500);
  }

  /**
   * Primary on the hub, a device on the leaf, the session an oper; the
   * leaf splits away and links again.  Each side keeps a primary of the
   * session through the split (the leaf promotes its device), and the
   * relink makes them one session again inside the N handler -- before the
   * burst's PRIVS line for the surviving primary has arrived.
   */
  async function acrossASplit(account: string, password: string, tag: string,
                              grant: (first: RawSocketClient, nick: string) => Promise<void>) {
    const { client: hub, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick(tag) });
    track(hub);
    await grant(hub, nick);
    const { client: leaf, nick: lnick } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick(tag + 'l'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(leaf);
    expect(lnick, 'setup: the leaf connection joined the session').toBe(nick);
    await sleep(1500);
    expect(await checkAllowed(leaf, nick),
      'setup: the leaf device is an oper with the hub primary').toBe('allowed');

    const opHub = track(await operOn(PRIMARY_SERVER));
    await acrossLeafSplit(opHub, async () => { /* nothing happens during the split */ });
    await sleep(3000);
    try {
      expect.soft(await checkAllowed(hub, nick),
        'the hub connection has its privileges after the relink').toBe('allowed');
      expect.soft(await checkAllowed(leaf, nick),
        'the leaf connection has its privileges after the relink').toBe('allowed');
      expect.soft(await whoisShowsOper(PRIMARY_SERVER, nick),
        'the hub shows the operator line after the relink').toBe(true);
      expect.soft(await whoisShowsOper(SECONDARY_SERVER, nick),
        'the leaf shows the operator line after the relink').toBe(true);
    } finally {
      try { leaf.send('QUIT'); } catch { /* */ }
      await sleep(500);
      try { await bouncerDisableHold(hub); } catch { /* */ }
      try { hub.send('QUIT'); } catch { /* */ }
      try { opHub.send('QUIT'); } catch { /* */ }
      await sleep(300);
    }
  }

  it('a session opered by X3 has its privileges on both sides after a split and relink', async () => {
    await acrossASplit(X3_ADMIN.account, X3_ADMIN.password, 'opsx', untilOper);
  }, 240_000);

  it('a session opered by /OPER has its privileges on both sides after a split and relink', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    await acrossASplit(account, password, 'opso', async (first) => operUp(first));
  }, 240_000);

  it('IRCOPS lists an oper session once, whatever its devices', async () => {
    /* A session is one user, its primary.  IRCOPS walked every client and
     * listed (and counted) each device beside its primary: to an oper
     * always, and to a user for every copy that holds PRIV_DISPLAY -- which,
     * once every copy of a device holds the privileges, is all of them. */
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { client: first, nick } = await createBouncerClient(account, password,
      { nick: uniqueNick('oppi') });
    track(first);
    await operUp(first);
    const { client: onHub } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('oppia') });
    track(onHub);
    const { client: onLeaf } = await createSaslBouncerClient(account, password,
      { nick: uniqueNick('oppil'), host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port });
    track(onLeaf);
    await sleep(1500);

    /* An oper asks: the bed hides IRCOPS from users (HIS_IRCOPS), and an
     * oper is shown every oper client it holds, whatever its privileges. */
    const asker = track(await operOn(PRIMARY_SERVER));
    try {
      await sleep(300);
      asker.clearRawBuffer();
      asker.send('IRCOPS');
      const rows: string[] = [];
      for (;;) {
        const m = await asker.waitForParsedLine(x => x.command === '387' || x.command === '388', 8000);
        if (m.command === '388') break;
        rows.push(m.params[m.params.length - 1] ?? '');
      }
      const mine = rows.filter(r => r.split(/\s+/).includes(nick));
      expect(mine, 'the session is one row in IRCOPS').toHaveLength(1);
    } finally {
      try { asker.send('QUIT'); } catch { /* */ }
      try { onLeaf.send('QUIT'); } catch { /* */ }
      try { onHub.send('QUIT'); } catch { /* */ }
      await sleep(500);
      try { await bouncerDisableHold(first); } catch { /* */ }
      try { first.send('QUIT'); } catch { /* */ }
      await sleep(300);
    }
  }, 90_000);

  it('a session opered by /OPER keeps its privileges on another server after its primary changes', async () => {
    const { account, password, fromPool } = await getTestAccount();
    if (fromPool) poolAccounts.push(account);
    const { second, leaf, nick } = await promotedThenLeafDevice(account, password, 'oppo',
      async (first) => {
        first.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
        await first.waitForNumeric('381', 5000);
        await sleep(1500);
      });
    try {
      expect(await whoisShowsOper(SECONDARY_SERVER, nick),
        'the leaf\'s copy of the new primary holds its privileges (operator line in WHOIS)').toBe(true);
      expect(await checkAllowed(leaf, nick),
        'a device attached on the leaf after the change of primary has the privileges').toBe('allowed');
    } finally {
      await done(second, leaf);
    }
  }, 90_000);
});
