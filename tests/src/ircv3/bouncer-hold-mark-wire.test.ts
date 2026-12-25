import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  disconnectAbruptly,
  isSecondaryServerAvailable,
  isFromService,
  NICKSERV_NICK,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  SLOT_NAME,
  SLOT,
  HUB_NAME,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  slotClient,
  nickIntros,
} from '../helpers/index.js';
import { whoisAccount } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * Held ghosts and session membership carry a capability-gated mark on the
 * N (W3 Task 6a).
 *
 * A same-nick meeting of two clients of one account is decided by one
 * verdict both servers compute; it needs the incoming client's state: a
 * held ghost, a live session primary, or a live login in no session. The
 * client's HOME server stamps that state on every account-bearing N it
 * sends toward an IRCv3-aware link, as a compact-tag segment after the
 * session id: `,Hh` (held), `,Hp` (live primary), `,Hn` (live, in no
 * session). Servers that stamp and relay it announce SERVER flag `H`; a
 * server relaying someone else's N copies the mark it received or sends
 * none, never one of its own. Legacy links get no tags at all.
 *
 * Prod shape: the leaf (F2) links to the hub (F1); the stock slot (L, X3
 * behind it) hangs off the hub. After a leaf split and relink the leaf
 * parses the hub's SERVER line and the hub's burst:
 *  - the hub announces flag H for itself;
 *  - the hub's live session primary arrives with `,Hp`, its held ghost
 *    with `,Hh`, its login in no session with `,Hn`, each beside a `,S`;
 *  - a logged-in slot user's N, relayed by the hub (not its home; the
 *    slot sends no tags), carries no mark;
 *  - the slot parses no tagged line at all.
 *
 * Needs the prod graph (hub + leaf + slot): SKIPPED at run time
 * (ctx.skip()) when the slot or the leaf is down.
 */

/** The `+flags` of the SERVER line `name` introduced itself with to
 * `container` since `sinceIso` (the first line of a link: parsed before
 * the link is a server, so it is not among parsedServerLines()). */
function ownServerFlags(container: 'nefarious2', sinceIso: string, name: string): string[] {
  const r = spawnSync('docker', ['logs', '--since', sinceIso, container], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const re = new RegExp(`Parsing: SERVER ${name.replace(/\./g, '\\.')} \\d+ \\d+ \\d+ \\S+ \\S+ \\+(\\S*) :`);
  const flags: string[] = [];
  for (const chunk of [r.stdout ?? '', r.stderr ?? '']) {
    for (const line of chunk.split('\n')) {
      const m = re.exec(line);
      if (m) flags.push(m[1]);
    }
  }
  return flags;
}

/** What `container` logged, since `sinceIso`, about the hold mark of the
 * N introducing `nick`: "<mark>, trusted" / "<mark>, untrusted" per N (the
 * receiver's debug line; every bed ircd logs at -x 8). */
function markVerdicts(container: 'nefarious2', sinceIso: string, nick: string): string[] {
  const r = spawnSync('docker', ['logs', '--since', sinceIso, container], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const re = new RegExp(`: N ${nick} \\(\\S+\\) from \\S+: hold mark (\\S), (trusted|untrusted)`);
  const out: string[] = [];
  for (const chunk of [r.stdout ?? '', r.stderr ?? '']) {
    for (const line of chunk.split('\n')) {
      const m = re.exec(line);
      if (m) out.push(`${m[1]}, ${m[2]}`);
    }
  }
  return out;
}

/** The compact-tag segments of a parsed server line (`,S...` -> 'S...'), [] when untagged. */
function segments(line: string): string[] {
  if (!line.startsWith('@')) return [];
  return line.slice(1, line.indexOf(' ')).split(',').slice(1);
}

/** The ,H mark of a parsed line ('h' / 'p' / 'n' / other), or null when it carries none. */
function holdMark(line: string): string | null {
  const seg = segments(line).find(s => s.startsWith('H'));
  return seg === undefined ? null : seg.slice(1);
}

/** The ,S session id of a parsed line, or null. */
function sessidOf(line: string): string | null {
  const seg = segments(line).find(s => s.startsWith('S'));
  return seg === undefined ? null : seg.slice(1);
}

/** CHECK -b's "Session state" for `nick` (copied from bouncer-dead-link-hold). */
async function sessionState(op: RawSocketClient, nick: string): Promise<string> {
  const mark = op.allParsedLines.length;
  op.send(`CHECK ${nick} -b`);
  await sleep(1500);
  return op.allParsedLines.slice(mark)
    .map(m => m.params[m.params.length - 1] ?? '').find(t => /Session state::/.test(t)) ?? '';
}

describe('bouncer: the hold mark on the N', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];
  /** Accounts left with a held ghost: revived and released in cleanup. */
  const held: { account: string; password: string }[] = [];

  afterEach(async () => {
    // A held ghost outlives the test: log in again (the login revives it),
    // turn hold off and quit, so the pool account leaves with no session.
    for (const a of held) {
      try {
        const r = await createSaslBouncerClient(a.account, a.password, { nick: uniqueNick('hmr') });
        await bouncerDisableHold(r.client);
        r.client.send('QUIT');
        r.client.close();
      } catch { /* best effort */ }
    }
    held.length = 0;
    for (const c of bouncers) {
      try { await bouncerDisableHold(c); } catch { /* gone */ }
    }
    for (const c of [...bouncers, ...clients]) {
      try { c.send('QUIT'); } catch { /* gone */ }
      try { c.close(); } catch { /* closed */ }
    }
    bouncers.length = 0;
    clients.length = 0;
    for (const a of pool) releaseTestAccount(a);
    pool.length = 0;
    // The split must never leave the leaf (or the slot and X3) off the bed.
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  });

  it("the hub stamps its own users' hold state and relays none of its own for others", async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const account = async () => {
      const a = await getTestAccount();
      if (a.fromPool) pool.push(a.account);
      return a;
    };
    const accP = await account();
    const accG = await account();
    const accN = await account();
    const accS = await account();

    const hubOper = await ircOper();
    clients.push(hubOper);

    // A logged-in user on the slot: the hub relays its N, it is not its home.
    const nS = uniqueNick('hms');
    const slotUser = await slotClient(nS);
    clients.push(slotUser);
    slotUser.send(`PRIVMSG ${NICKSERV_NICK} :AUTH ${accS.account} ${accS.password}`);
    await slotUser.waitForParsedLine(m => m.command === 'NOTICE' && isFromService(m, NICKSERV_NICK), 20_000);
    expect(await whoisAccount(slotUser, nS), 'setup: the slot user is logged in').toBe(accS.account);

    // The hub's live session primary.
    const p = await createSaslBouncerClient(accP.account, accP.password, { nick: uniqueNick('hmp') });
    bouncers.push(p.client);
    expect(await bouncerEnableHold(p.client), 'setup: hold on for P').toBe(true);
    const sidP = (await bouncerInfo(p.client))?.sessionId ?? '';
    expect(sidP, "setup: P's session has an id").not.toBe('');

    // The hub's held ghost: a session primary whose socket just went away.
    const g = await createSaslBouncerClient(accG.account, accG.password, { nick: uniqueNick('hmg') });
    expect(await bouncerEnableHold(g.client), 'setup: hold on for G').toBe(true);
    const sidG = (await bouncerInfo(g.client))?.sessionId ?? '';
    expect(sidG, "setup: G's session has an id").not.toBe('');
    disconnectAbruptly(g.client);
    held.push(accG);
    let gState = '';
    for (let i = 0; i < 10 && !/HOLDING/.test(gState); i++) gState = await sessionState(hubOper, g.nick);
    expect(gState, 'setup: G is a held ghost on the hub').toMatch(/HOLDING/);

    // The hub's logged-in user in no session: the bed holds by default
    // (BOUNCER_DEFAULT_HOLD), so turn the account's hold off, end that
    // login's session by quitting, and log in again.
    const n0 = await createSaslBouncerClient(accN.account, accN.password, { nick: uniqueNick('hmn') });
    expect(await bouncerDisableHold(n0.client), 'setup: hold off for N').toBe(true);
    n0.client.send('QUIT');
    n0.client.close();
    await sleep(1500);
    const n = await createSaslBouncerClient(accN.account, accN.password, { nick: uniqueNick('hmn') });
    bouncers.push(n.client);
    expect((await bouncerInfo(n.client))?.state, 'setup: N is in no session').toBe('none');

    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      sinceIso = new Date().toISOString();
    });

    // The hub's SERVER line to the leaf announces flag H.
    const hubFlags = ownServerFlags('nefarious2', sinceIso, HUB_NAME);
    expect(hubFlags.length, "the leaf parsed the hub's SERVER line at the relink").toBeGreaterThan(0);
    expect(hubFlags.every(f => f.includes('H')), `the hub announces flag H (+${hubFlags.join(', +')})`).toBe(true);

    // The hub's burst, as the leaf parsed it.
    const wanted = [p.nick, g.nick, n.nick, nS];
    const lines = await waitParsedServerLines('nefarious2', sinceIso,
      ls => wanted.every(nick => nickIntros(ls, nick).length > 0), 20_000);
    const intro = (nick: string): string => {
      const found = nickIntros(lines, nick);
      expect(found.length, `the hub burst ${nick} to the leaf`).toBeGreaterThan(0);
      return found[found.length - 1];
    };

    const lineP = intro(p.nick);
    expect(holdMark(lineP), `the live session primary arrives with ,Hp: ${lineP}`).toBe('p');
    expect(sessidOf(lineP), "beside its session's id").toBe(sidP);

    const lineG = intro(g.nick);
    expect(holdMark(lineG), `the held ghost arrives with ,Hh: ${lineG}`).toBe('h');
    expect(sessidOf(lineG), "beside its session's id").toBe(sidG);

    const lineN = intro(n.nick);
    expect(holdMark(lineN), `the login in no session arrives with ,Hn: ${lineN}`).toBe('n');
    expect(sessidOf(lineN), 'beside its own id, no session of P or G').not.toBeNull();
    expect([sidP, sidG]).not.toContain(sessidOf(lineN));

    // The mark sits after ,S and before anything else.
    for (const l of [lineP, lineG, lineN]) {
      const segs = segments(l);
      expect(segs.findIndex(s => s.startsWith('H')), `,H follows ,S directly: ${l}`)
        .toBe(segs.findIndex(s => s.startsWith('S')) + 1);
    }

    // The leaf, receiving, trusts the hub's marks: both ends announce H.
    for (const [nick, mark] of [[p.nick, 'p'], [g.nick, 'h'], [n.nick, 'n']] as const) {
      expect(markVerdicts('nefarious2', sinceIso, nick), `the leaf trusts ${nick}'s mark`)
        .toContain(`${mark}, trusted`);
    }

    // The slot user's N, relayed by the hub: logged in, but no mark.
    const lineS = intro(nS);
    expect(lineS, "the slot user's N carries its account").toMatch(/ \+[A-Za-z]*r[A-Za-z]* /);
    expect(holdMark(lineS), `the hub relays the slot user's N without a mark: ${lineS}`).toBeNull();

    // No tagged line reached the slot (W1).
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    // Not vacuous: the slot did parse server lines in the window (the hub's
    // relays of the users above, at least).
    expect(slotLines.length, 'the slot parsed server lines in the window').toBeGreaterThan(0);
    expect(slotLines.filter(l => l.startsWith('@')), 'the slot parsed no tagged line').toEqual([]);
  }, 240_000);
});
