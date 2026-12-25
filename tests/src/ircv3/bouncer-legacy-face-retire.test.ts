import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  getTestAccount,
  releaseTestAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  disconnectAbruptly,
  isSecondaryServerAvailable,
  createOperClient,
  parsedServerLines,
  waitParsedServerLines,
  LEAF_NAME,
  SLOT_NAME,
  SLOT,
  ircOper,
  acrossASplit,
  restoreLinks,
  slotUp,
  slotClient,
  whoisServer,
  x3Numnick,
  nickIntros,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The full numeric (YYXXX) a P10 N introduction gives its user: the last word before the realname. */
const introNumeric = (line: string): string => {
  const words = line.split(' :')[0].trim().split(/\s+/);
  return words[words.length - 1];
};

/**
 * A face a legacy server learned by N leaves it when a fork server
 * retires it (audit 1.1).
 *
 * Prod shape: F1 (the hub) relays F2's (the leaf's) users to L (the stock
 * legacy slot, X3 behind it). L knows a bouncer session only by the faces
 * it was introduced to by N. When F2 retires a held ghost silently -- a
 * BX X, which F1 relays to IRCv3-aware links only, since L would drop it
 * -- F1 must tell L itself with a Q, or L and X3 keep a phantom that
 * answers WHOIS and holds the nick.
 *
 * The case: during a leaf split the account holds a ghost on the leaf
 * (hold on, socket dropped) and connects live on the hub. At the relink
 * the leaf bursts its ghost, the hub relays that N to the slot, and the
 * two sessions meet: the live one wins, so the leaf retires its held
 * session and exits the ghost with BX X. The slot and X3 must drop it,
 * and the slot must hear it in its own vocabulary: exactly one Q from the
 * ghost's numeric, no BX X, no KILL.
 *
 * Needs the prod graph (hub + leaf + slot). When the slot or the leaf is
 * down the case is reported SKIPPED at run time (ctx.skip(), not
 * describe.skipIf, which is decided at module load).
 */
describe('bouncer: a retired face leaves the legacy view', () => {
  const clients: RawSocketClient[] = [];
  const bouncers: RawSocketClient[] = [];
  const pool: string[] = [];

  afterEach(async () => {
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

  it('a held ghost the leaf retires leaves the slot and X3 too', async (ctx) => {
    if (!(await slotUp()) || !(await isSecondaryServerAvailable())) {
      console.warn('SKIPPED: needs the prod graph -- the slot (6671) or the leaf is not reachable');
      ctx.skip();
    }

    const acc = await getTestAccount();
    if (acc.fromPool) pool.push(acc.account);
    const { account, password } = acc;

    const hubOper = await ircOper();
    clients.push(hubOper);

    let ghostNick = '';
    let sinceIso = '';
    await acrossASplit(hubOper, LEAF_NAME, async () => {
      const g = await createSaslBouncerClient(account, password, { ...leafAddress(), nick: uniqueNick('lg') });
      expect(await bouncerEnableHold(g.client)).toBe(true);
      ghostNick = g.nick;
      disconnectAbruptly(g.client);                                   // held on the leaf
      await sleep(2000);
      const p = await createSaslBouncerClient(account, password, { nick: uniqueNick('hp') }); // live on the hub
      bouncers.push(p.client);
      expect(await bouncerEnableHold(p.client)).toBe(true);
      sinceIso = new Date().toISOString();
    });                    // relink: the leaf's BS C rule retires its held session
    await sleep(5000);

    // The scenario ran: the hub relayed the ghost's N to the slot (the slot
    // learned this face), and the leaf retired it with a BX X.
    const slotIntros = nickIntros(
      await waitParsedServerLines(SLOT.container, sinceIso, ls => nickIntros(ls, ghostNick).length > 0),
      ghostNick,
    );
    expect(slotIntros.length, 'the slot learned the leaf ghost by N').toBeGreaterThan(0);
    const ghostNum = introNumeric(slotIntros[0]);
    expect(
      parsedServerLines('nefarious', sinceIso).some(l => l.includes(` BX X ${ghostNum}`)),
      'the leaf retired the ghost with BX X',
    ).toBe(true);

    const obs = await slotClient(uniqueNick('obs'));
    clients.push(obs);
    expect(await whoisServer(obs, ghostNick), 'slot dropped it').toBeNull();

    const o3 = await createOperClient();
    clients.push(o3);
    expect(await x3Numnick(o3, ghostNick), 'X3 dropped it').toBeNull();

    // The legacy vocabulary: the slot heard the retraction as one plain Q
    // from the ghost's numeric -- no BX X (fork-only), and no KILL.
    const slotLines = parsedServerLines(SLOT.container, sinceIso);
    const num = reEscape(ghostNum);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?${num} Q `).test(l)),
      'exactly one Q from the ghost reached the slot').toHaveLength(1);
    expect(slotLines.filter(l => / BX X /.test(l)), 'no BX X reached the slot').toEqual([]);
    expect(slotLines.filter(l => new RegExp(`^(?:@\\S+ )?\\S+ D ${num}(?: |$)`).test(l)),
      'no KILL of the ghost reached the slot').toEqual([]);
  }, 180_000);
});
