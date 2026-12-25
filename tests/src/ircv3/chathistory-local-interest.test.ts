/**
 * W5 Task 13: one storage gate for every channel row a store receives.
 *
 * Before Task 13 only a single-line channel PRIVMSG/NOTICE asked whether
 * this server had any interest in the channel, and it counted a remote
 * alias membership (a device on another server, mirrored here as a
 * CHFL_ALIAS member) as interest.  Every other channel row was stored on
 * arrival: a reaction (TAGMSG), a relayed multiline batch, and the
 * channel events -- JOIN, PART, MODE, TOPIC, KICK, NICK, QUIT -- so a hub
 * held rows for channels it only relays or merely knows.
 *
 * Now every channel row passes ONE rule (channel_store_wanted): the row
 * is ours (made here: a local client's command, this server's own act) or
 * a non-zombie local member (MyConnect: a user, a local bouncer device, a
 * local held ghost) is in the channel at that moment; AND the
 * CHATHISTORY_REQUIRE_AUTH rule holds (user decision 2026-11-08, Q1):
 * with it on, a channel with no authenticated member that is not +H
 * stores no row of any kind.
 *
 * Each case reads a server's OWN store: an oper there turns
 * CHATHISTORY_FEDERATION off while a fresh client pages the channel
 * (start_fed_query then never fans out), and turns it back on after.
 * Every channel keeps an authenticated member (prod shape), except the
 * REQUIRE_AUTH cases, whose point is a channel without one.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  uniqueChannel,
  uniqueId,
  uniqueNick,
  releaseTestAccount,
  getTestAccount,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  connectSlotClient,
  parsedServerLines,
  waitParsedServerLines,
  ownNick,
  RawSocketClient,
  type ServerConfig,
} from '../helpers/index.js';
import {
  HUB,
  LEAF,
  CH_CAPS,
  authed,
  plain,
  operOn,
  say,
  sleep,
} from '../helpers/chathistory-bed.js';
import { setFeature } from '../helpers/trim-stats.js';

/** Regex-escape a channel name (uniqueChannel: `#prefix-hex`). */
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The value a boolean feature has on `op`'s server (GET), 'TRUE' or 'FALSE'. */
async function featureNow(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const r = await op.waitForNumeric('284', 5000);
  return /: TRUE/.test(r.raw) ? 'TRUE' : 'FALSE';
}

function quit(c: RawSocketClient): void {
  try {
    c.send('QUIT');
    c.close();
  } catch {
    /* already gone */
  }
}

/**
 * `server`'s own store for `chan`: an oper there sets CHATHISTORY_FEDERATION
 * FALSE (restored in finally), and a fresh client with CH_CAPS joins and asks
 * `CHATHISTORY LATEST chan * 100`.  Returns the batch's lines, minus the
 * page client's own (its JOIN).
 */
async function localPage(server: ServerConfig, chan: string): Promise<string[]> {
  const op = await operOn(server);
  const prior = await featureNow(op, 'CHATHISTORY_FEDERATION');
  try {
    await setFeature(op, 'CHATHISTORY_FEDERATION', 'FALSE');
    const c = await plain(server, 'lip', CH_CAPS);
    try {
      const me = ownNick(c);
      c.send(`JOIN ${chan}`);
      await c.waitForJoin(chan);
      await sleep(500);
      const start = c.allLines.length;
      c.send(`CHATHISTORY LATEST ${chan} * 100`);
      await c.waitForLine(/ BATCH -\S+\s*$|FAIL CHATHISTORY/, 15000);
      await sleep(200);
      return c.allLines
        .slice(start)
        .filter((l) => /^@[^ ]*batch=/.test(l) && !/ BATCH [+-]/.test(l))
        .filter((l) => !new RegExp(`^@\\S+ :${esc(me)}!`, 'i').test(l));
    } finally {
      quit(c);
    }
  } finally {
    op.send(`SET CHATHISTORY_FEDERATION ${prior === 'FALSE' ? 'FALSE' : 'TRUE'}`);
    await sleep(300);
    quit(op);
  }
}

describe('chathistory: one local-interest gate for every channel row a store receives (W5 Task 13)', () => {
  const clients: RawSocketClient[] = [];
  const pool: string[] = [];
  const holds: RawSocketClient[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };

  afterEach(async () => {
    for (const h of holds) {
      try {
        await bouncerDisableHold(h);
      } catch {
        /* best effort */
      }
    }
    holds.length = 0;
    for (const c of clients) quit(c);
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
  });

  it('a reaction relayed through the hub toward a stock-slot member is not stored on the hub', async () => {
    const chan = uniqueChannel('li1');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const lu = track(await authed(LEAF, 'liu', pool));
    lu.send(`JOIN ${chan}`);
    await lu.waitForJoin(chan);
    const su = track(await connectSlotClient('lis'));
    su.send(`JOIN ${chan}`);
    await su.waitForJoin(chan);
    await sleep(1000);

    const t0 = new Date(Date.now() - 1000).toISOString();
    const p = await say(lu, chan, t('P'));
    lu.send(`@+draft/react=${t('r1')};+draft/reply=${p} TAGMSG ${chan}`);
    lu.send(`PRIVMSG ${chan} :${t('f')}`);
    await su.waitForLine(new RegExp(t('f')), 10000);

    // Routing still reaches the hub (Su is behind it): only storage changes.
    const tm = new RegExp(` TM (@\\S+ )?${esc(chan)}(\\s|$)`, 'i');
    expect(parsedServerLines('nefarious', t0).some((l) => tm.test(l)),
      'the hub parsed the reaction').toBe(true);

    const page = await localPage(HUB, chan);
    expect(page.filter((l) => / TAGMSG /.test(l) && l.includes(t('r1')))).toEqual([]);
    // A pin: single-line PRIVMSG already had a local-interest gate.
    expect(page.filter((l) => / PRIVMSG /.test(l) && l.includes(t('P')))).toEqual([]);
  }, 60_000);

  it('a multiline batch relayed through the hub toward a stock-slot member is not stored on the hub', async () => {
    const chan = uniqueChannel('li2');
    const id = uniqueId();
    const t = (s: string) => `${s}-${id}`;
    const lu = track(await authed(LEAF, 'liu', pool, undefined, [...CH_CAPS, 'draft/multiline']));
    lu.send(`JOIN ${chan}`);
    await lu.waitForJoin(chan);
    const su = track(await connectSlotClient('lis'));
    su.send(`JOIN ${chan}`);
    await su.waitForJoin(chan);
    await sleep(1000);

    const ref = `ml${id.slice(0, 6)}`;
    lu.send(`BATCH +${ref} draft/multiline ${chan}`);
    for (const s of ['ml1', 'ml2', 'ml3']) lu.send(`@batch=${ref} PRIVMSG ${chan} :${t(s)}`);
    lu.send(`BATCH -${ref}`);
    await sleep(300);
    lu.send(`PRIVMSG ${chan} :${t('f')}`);
    await su.waitForLine(new RegExp(t('ml1')), 10000);
    await su.waitForLine(new RegExp(t('f')), 10000);

    const page = await localPage(HUB, chan);
    expect(page.filter((l) => ['ml1', 'ml2', 'ml3'].some((s) => l.includes(t(s))))).toEqual([]);
  }, 60_000);

  /** L3/L4: Lu (leaf, authed op), Lv, Lk, Lw (leaf, plain); `hubMember`
   * joins on the hub right after Lu created the channel.  Lu sets TOPIC,
   * voices Lv, kicks Lk; Lv changes nick, then PARTs; Lw QUITs.  Returns
   * the hub's own page plus the names needed to read it. */
  async function leafEvents(withHubMember: boolean): Promise<{
    page: string[];
    chan: string;
    id: string;
    lv: string;
    lvNew: string;
    lk: string;
    lw: string;
  }> {
    const chan = uniqueChannel(withHubMember ? 'li4' : 'li3');
    const id = uniqueId();
    const lu = track(await authed(LEAF, 'liu', pool));
    lu.send(`JOIN ${chan}`);
    await lu.waitForJoin(chan);
    if (withHubMember) {
      const h = track(await plain(HUB, 'lih'));
      h.send(`JOIN ${chan}`);
      await h.waitForJoin(chan);
    }
    const lvc = track(await plain(LEAF, 'liv'));
    const lkc = track(await plain(LEAF, 'lik'));
    const lwc = track(await plain(LEAF, 'liw'));
    for (const c of [lvc, lkc, lwc]) {
      c.send(`JOIN ${chan}`);
      await c.waitForJoin(chan);
    }
    const lv = ownNick(lvc);
    const lk = ownNick(lkc);
    const lw = ownNick(lwc);
    const lvNew = uniqueNick('lin');
    await sleep(1000);

    const t0 = new Date(Date.now() - 1000).toISOString();
    lu.send(`TOPIC ${chan} :topic-${id}`);
    lu.send(`MODE ${chan} +v ${lv}`);
    lu.send(`KICK ${chan} ${lk} :kick-${id}`);
    await lu.waitForLine(new RegExp(` KICK ${esc(chan)} ${lk} `, 'i'), 10000);
    lvc.send(`NICK ${lvNew}`);
    await lvc.waitForLine(new RegExp(` NICK :?${lvNew}`, 'i'), 10000);
    lvc.send(`PART ${chan} :part-${id}`);
    await lvc.waitForLine(new RegExp(` PART ${esc(chan)}`, 'i'), 10000);
    lwc.send(`QUIT :bye now ${id}`);
    // The fence: Lw's Q on the hub, the last of the leaf's lines.
    const lines = await waitParsedServerLines('nefarious', t0,
      (ls) => ls.some((l) => / Q :.*bye now/.test(l) && l.includes(id)), 20000);
    expect(lines.some((l) => / Q :.*bye now/.test(l) && l.includes(id)),
      "the hub parsed Lw's QUIT").toBe(true);

    const page = await localPage(HUB, chan);
    return { page, chan, id, lv, lvNew, lk, lw };
  }

  it('channel events the hub has no member to see are not stored there', async () => {
    const { page } = await leafEvents(false);
    // No JOIN, TOPIC, MODE, KICK, NICK, PART or QUIT row from a leaf user.
    expect(page).toEqual([]);
  }, 90_000);

  it('with a hub member present, the same events are stored on the hub', async () => {
    const { page, chan, id, lv, lvNew, lk, lw } = await leafEvents(true);
    const has = (re: RegExp): boolean => page.some((l) => re.test(l));
    const c = esc(chan);
    expect(has(new RegExp(`:${lv}!\\S+ JOIN ${c}`, 'i')), 'JOIN').toBe(true);
    expect(has(new RegExp(` TOPIC ${c} :topic-${id}`, 'i')), 'TOPIC').toBe(true);
    expect(has(new RegExp(` MODE ${c} \\+v ${lv}`, 'i')), 'MODE').toBe(true);
    expect(has(new RegExp(` KICK ${c} ${lk} :kick-${id}`, 'i')), 'KICK').toBe(true);
    expect(has(new RegExp(`:${lv}!\\S+ NICK :?${lvNew}`, 'i')), 'NICK').toBe(true);
    expect(has(new RegExp(`:${lvNew}!\\S+ PART ${c}`, 'i')), 'PART').toBe(true);
    expect(has(new RegExp(`:${lw}!\\S+ QUIT :.*bye now ${id}`, 'i')), 'QUIT').toBe(true);
  }, 90_000);

  it("a leaf op's KICK of the hub's only member is stored on the hub", async () => {
    const chan = uniqueChannel('li5');
    const id = uniqueId();
    const lu = track(await authed(LEAF, 'liu', pool));
    lu.send(`JOIN ${chan}`);
    await lu.waitForJoin(chan);
    const h = track(await plain(HUB, 'lih'));
    h.send(`JOIN ${chan}`);
    await h.waitForJoin(chan);
    const hn = ownNick(h);
    await sleep(1000);
    lu.send(`KICK ${chan} ${hn} :victim-${id}`);
    await h.waitForLine(new RegExp(` KICK ${esc(chan)} ${hn} `, 'i'), 10000);
    await sleep(500);

    const page = await localPage(HUB, chan);
    expect(page.some((l) => new RegExp(` KICK ${esc(chan)} ${hn} :victim-${id}`, 'i').test(l)),
      `the KICK of the hub's only member is on the hub's own page:\n${page.join('\n')}`).toBe(true);
  }, 60_000);

  it('a remote alias membership is not local interest: a PRIVMSG the hub relays to the slot is not stored there', async () => {
    const chan = uniqueChannel('li6');
    const id = uniqueId();
    const acct = await getTestAccount();
    if (acct.fromPool) pool.push(acct.account);
    const leafAt = { host: LEAF.host, port: LEAF.port };
    // P and its device A, both on the leaf: the hub knows A only as a
    // remote alias member (CHFL_ALIAS) of P's channels.
    const p = await createSaslBouncerClient(acct.account, acct.password, { ...leafAt, extraCaps: CH_CAPS });
    track(p.client);
    expect(await bouncerEnableHold(p.client)).toBe(true);
    holds.push(p.client);
    p.client.send(`JOIN ${chan}`);
    await p.client.waitForJoin(chan);
    const a = await createSaslBouncerClient(acct.account, acct.password, { ...leafAt, extraCaps: CH_CAPS });
    track(a.client);
    await sleep(1500);
    const su = track(await connectSlotClient('lis'));
    su.send(`JOIN ${chan}`);
    await su.waitForJoin(chan);
    const lx = track(await plain(LEAF, 'lix'));
    lx.send(`JOIN ${chan}`);
    await lx.waitForJoin(chan);
    await sleep(1000);

    await say(lx, chan, `m-${id}`);
    await su.waitForLine(new RegExp(`m-${id}`), 10000);

    const page = await localPage(HUB, chan);
    expect(page.filter((l) => l.includes(`m-${id}`))).toEqual([]);
  }, 90_000);

  it("a reaction reaches a hub session's device on the leaf, and the leaf stores it", async () => {
    const chan = uniqueChannel('li7');
    const id = uniqueId();
    const acct = await getTestAccount();
    if (acct.fromPool) pool.push(acct.account);
    const p = await createSaslBouncerClient(acct.account, acct.password, { extraCaps: CH_CAPS });
    track(p.client);
    expect(await bouncerEnableHold(p.client)).toBe(true);
    holds.push(p.client);
    p.client.send(`JOIN ${chan}`);
    await p.client.waitForJoin(chan);
    const a = await createSaslBouncerClient(acct.account, acct.password,
      { host: LEAF.host, port: LEAF.port, extraCaps: CH_CAPS });
    track(a.client);
    await sleep(1500);
    const o = track(await plain(HUB, 'lio'));
    o.send(`JOIN ${chan}`);
    await o.waitForJoin(chan);
    await sleep(1000);

    o.send(`@+draft/react=r7-${id} TAGMSG ${chan}`);
    await a.client.waitForLine(new RegExp(`TAGMSG ${esc(chan)}`, 'i'), 10000);
    expect(a.client.allLines.some((l) => / TAGMSG /.test(l) && l.includes(`r7-${id}`)),
      'the device on the leaf got the reaction').toBe(true);
    await sleep(500);

    const page = await localPage(LEAF, chan);
    expect(page.some((l) => / TAGMSG /.test(l) && l.includes(`r7-${id}`)),
      `the leaf stored the reaction:\n${page.join('\n')}`).toBe(true);
  }, 90_000);

  describe('CHATHISTORY_REQUIRE_AUTH holds for every channel row (user decision Q1)', () => {
    /** Turn REQUIRE_AUTH on, on both fork servers, for `during` alone. */
    async function withRequireAuth(during: () => Promise<void>): Promise<void> {
      const ops = [track(await operOn(HUB)), track(await operOn(LEAF))];
      const prior = await Promise.all(ops.map((op) => featureNow(op, 'CHATHISTORY_REQUIRE_AUTH')));
      try {
        for (const op of ops) {
          await setFeature(op, 'CHATHISTORY_REQUIRE_AUTH', 'TRUE');
          expect(await featureNow(op, 'CHATHISTORY_REQUIRE_AUTH'), 'REQUIRE_AUTH on').toBe('TRUE');
        }
        await during();
      } finally {
        for (let i = 0; i < ops.length; i++) {
          ops[i].send(`SET CHATHISTORY_REQUIRE_AUTH ${prior[i]}`);
        }
        await sleep(500);
        for (const [i, op] of ops.entries()) {
          expect(await featureNow(op, 'CHATHISTORY_REQUIRE_AUTH'), `server ${i} restored`).toBe(prior[i]);
        }
      }
    }

    /** H (hub, plain, multiline) creates `chan`; L (leaf, authed if
     * `leafAuthed`) and K (leaf, plain) join; with `plusH` H sets +H first.
     * Under REQUIRE_AUTH, H reacts, sets the topic, sends a 3-line multiline
     * batch and kicks K; L sees all four.  Returns each server's own page. */
    async function channelRows(opts: { leafAuthed: boolean; plusH: boolean }): Promise<{
      hub: string[];
      leaf: string[];
      id: string;
    }> {
      const chan = uniqueChannel('lia');
      const id = uniqueId();
      const h = track(await plain(HUB, 'lih', [...CH_CAPS, 'draft/multiline']));
      h.send(`JOIN ${chan}`);
      await h.waitForJoin(chan);
      if (opts.plusH) {
        h.send(`MODE ${chan} +H`);
        await h.waitForLine(new RegExp(` MODE ${esc(chan)} \\+H`, 'i'), 8000);
      }
      const l = track(opts.leafAuthed ? await authed(LEAF, 'lil', pool) : await plain(LEAF, 'lil'));
      l.send(`JOIN ${chan}`);
      await l.waitForJoin(chan);
      const k = track(await plain(LEAF, 'lik'));
      k.send(`JOIN ${chan}`);
      await k.waitForJoin(chan);
      const kn = ownNick(k);
      await sleep(1000);

      await withRequireAuth(async () => {
        h.send(`@+draft/react=ra-${id} TAGMSG ${chan}`);
        h.send(`TOPIC ${chan} :ta-${id}`);
        const ref = `ml${id.slice(0, 6)}`;
        h.send(`BATCH +${ref} draft/multiline ${chan}`);
        for (const s of ['mla', 'mlb', 'mlc']) h.send(`@batch=${ref} PRIVMSG ${chan} :${s}-${id}`);
        h.send(`BATCH -${ref}`);
        h.send(`KICK ${chan} ${kn} :ka-${id}`);
        await l.waitForLine(new RegExp(`ra-${id}`), 10000);
        await l.waitForLine(new RegExp(` TOPIC ${esc(chan)} :ta-${id}`, 'i'), 10000);
        await l.waitForLine(new RegExp(`mlc-${id}`), 10000);
        await l.waitForLine(new RegExp(` KICK ${esc(chan)} ${kn} :ka-${id}`, 'i'), 10000);
        await sleep(500);
      });
      return { hub: await localPage(HUB, chan), leaf: await localPage(LEAF, chan), id };
    }

    /** How many rows of each kind `page` holds: the reaction, the TOPIC,
     * the multiline batch's lines (a page client without draft/multiline
     * gets each line as its own PRIVMSG) and the KICK. */
    const kinds = (page: string[], id: string) => ({
      react: page.filter((l) => / TAGMSG /.test(l) && l.includes(`ra-${id}`)).length,
      topic: page.filter((l) => / TOPIC /.test(l) && l.includes(`ta-${id}`)).length,
      multiline: page.filter((l) => / PRIVMSG /.test(l) && /ml[abc]-/.test(l) && l.includes(id)).length,
      kick: page.filter((l) => / KICK /.test(l) && l.includes(`ka-${id}`)).length,
    });
    const none = { react: 0, topic: 0, multiline: 0, kick: 0 };
    const all = { react: 1, topic: 1, multiline: 3, kick: 1 };

    it('a TAGMSG, a TOPIC, a multiline batch and a KICK in an unauthenticated, non-+H channel are stored nowhere', async () => {
      const { hub, leaf, id } = await channelRows({ leafAuthed: false, plusH: false });
      expect({ hub: kinds(hub, id), leaf: kinds(leaf, id) },
        `the hub (origin) and the leaf stored none of them:\n${hub.join('\n')}\n--\n${leaf.join('\n')}`)
        .toEqual({ hub: none, leaf: none });
    }, 90_000);

    it('+H: the same rows are stored on both servers', async () => {
      const { hub, leaf, id } = await channelRows({ leafAuthed: false, plusH: true });
      expect({ hub: kinds(hub, id), leaf: kinds(leaf, id) }).toEqual({ hub: all, leaf: all });
    }, 90_000);

    it('an authenticated member present: the same rows are stored on both servers', async () => {
      const { hub, leaf, id } = await channelRows({ leafAuthed: true, plusH: false });
      expect({ hub: kinds(hub, id), leaf: kinds(leaf, id) }).toEqual({ hub: all, leaf: all });
    }, 90_000);
  });
});
