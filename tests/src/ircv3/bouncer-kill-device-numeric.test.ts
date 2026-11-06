import { describe, it, expect, afterEach } from 'vitest';
import {
  RawSocketClient,
  createRawSocketClient,
  PRIMARY_SERVER,
  getTestAccount,
  releaseTestAccount,
  resetPoolAccount,
  uniqueNick,
  createSaslBouncerClient,
  bouncerEnableHold,
  runCheck,
  ircOper,
  whoisServer,
  restoreLinks,
  parsedServerLines,
  SLOT,
  LEAF_NAME,
  SLOT_NAME,
  type CheckBouncerState,
} from '../helpers/index.js';
import { leafAddress } from '../helpers/webhook-post';
import { FakeServer, linkFakeServer } from '../helpers/fake-server.js';

/**
 * A server KILL of a session device's numeric ends the whole session, and
 * every server learns its primary is gone (race survey #8, section 3,
 * 2026-11-06).
 *
 * An oper's KILL by nick always names the primary (devices are not in the
 * nick hash); a server KILL can name a device's own numeric (an older fork
 * peer, the "Ghost 5 Numeric Collided" bounce, a buggy or fake link).  The
 * device's KILL ends the whole session (#6, #12): the primary's server
 * exits the primary as well.  It used to exit it under FLAG_KILLED, which
 * suppresses its QUIT toward every link -- right only when a KILL naming
 * the primary went out, and here the KILL named the device alone.  So the
 * primary vanished from its own server only: the other fork server (whose
 * BS X ends the record but never removes another server's client), the
 * stock slot and X3 behind it kept X indefinitely, and a later login of X
 * would collide with that phantom.  The primary now leaves with its QUIT
 * toward every link, after the session's end (its devices' BX X, the
 * BS X): one removal per server, never two.
 *
 * A fake legacy leaf (fuzz.fractalrealities.net, no IRCv3 flag) links into
 * the hub, learns P from the hub's burst, and sends `<Fz> D <device> :...`.
 * Each case then checks: every member closed; no server -- hub, leaf, slot
 * -- shows X; a plain observer in P's channel on each of the three servers
 * saw X quit; the fake link (a legacy view) got exactly one QUIT for P's
 * numeric and no KILL of it; the other fork server and the slot each
 * parsed exactly one QUIT of P and no KILL of it.
 *
 * A build without the fix fails every case on the WHOIS / observer
 * checks: X stays on the far fork server and on the slot.  Nothing
 * crashes.
 */

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

interface Where { host: string; port: number; container: 'nefarious' | 'nefarious2'; label: string; name: string }

const HUB: Where = {
  host: PRIMARY_SERVER.host, port: PRIMARY_SERVER.port, container: 'nefarious', label: 'hub',
  name: 'testnet.fractalrealities.net',
};
const LEAF: Where = { ...leafAddress(), container: 'nefarious2', label: 'leaf', name: LEAF_NAME };

const closed = (c: RawSocketClient): boolean =>
  (c as unknown as { socketClosed: boolean }).socketClosed;

async function allClosed(cs: RawSocketClient[], ms: number): Promise<RawSocketClient[]> {
  const end = Date.now() + ms;
  while (Date.now() < end && cs.some(c => !closed(c))) await sleep(200);
  return cs.filter(c => !closed(c));
}

async function checkOrNull(op: RawSocketClient, nick: string): Promise<CheckBouncerState | null> {
  op.clearRawBuffer();
  try {
    return await runCheck(op, nick, 15_000);
  } catch (err) {
    if (/ERR_SEARCHNOMATCH|no-match|292/.test((err as Error).message)) return null;
    throw err;
  } finally {
    op.clearRawBuffer();
  }
}

/** A plain client on `host`:`port` in `channel`. */
async function observer(host: string, port: number, channel: string): Promise<RawSocketClient> {
  const c = await createRawSocketClient(host, port);
  await c.capLs();
  c.capEnd();
  c.register(uniqueNick('kdo'));
  await c.waitForNumeric('001', 25_000);
  await sleep(300);
  c.send(`JOIN ${channel}`);
  await c.waitForNumeric('366', 10_000);
  return c;
}

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('Bouncer: a server KILL of a device\'s numeric (race survey #8, section 3)', () => {
  const clients: RawSocketClient[] = [];
  const accounts: { account: string; password: string; fromPool: boolean }[] = [];
  const nicks: string[] = [];
  let fake: FakeServer | null = null;

  const track = <T extends RawSocketClient>(c: T): T => { clients.push(c); return c; };

  afterEach(async () => {
    if (fake) { try { await fake.squit(); } catch { /* */ } fake = null; }
    for (const c of clients) { try { c.send('QUIT'); c.close(); } catch { /* */ } }
    clients.length = 0;
    await sleep(1000);
    // A phantom X (the defect) is removed on each server that still shows
    // it: a KILL from there, which the servers that no longer know X drop.
    for (const w of [HUB, LEAF, { host: SLOT.host, port: SLOT.port }]) {
      if (!nicks.length) break;
      try {
        const op = await ircOper(w.host, w.port);
        for (const n of nicks) {
          if (await whoisServer(op, n)) { op.send(`KILL ${n} :bouncer-kill-device-numeric cleanup`); await sleep(300); }
        }
        op.send('QUIT'); op.close();
      } catch { /* */ }
    }
    nicks.length = 0;
    for (const a of accounts) {
      await resetPoolAccount(a.account, a.password);
      if (a.fromPool) releaseTestAccount(a.account);
    }
    accounts.length = 0;
    await restoreLinks([LEAF_NAME, SLOT_NAME]);
  }, 180_000);

  for (const v of [
    { pAt: HUB, target: LEAF },
    { pAt: HUB, target: HUB },
    { pAt: LEAF, target: HUB },
    { pAt: LEAF, target: LEAF },
  ]) {
    const far = v.pAt === HUB ? LEAF : HUB;
    it(`a KILL of the ${v.target.label}'s device of a primary on the ${v.pAt.label}: the session ends and X leaves every server`, async () => {
      const acc = await getTestAccount();
      accounts.push(acc);
      const X = uniqueNick('kdn');
      nicks.push(X);
      const channel = `#${X}`;

      // P (hold on) in a channel; a device on the hub and one on the leaf.
      const rp = await createSaslBouncerClient(acc.account, acc.password, { nick: X, host: v.pAt.host, port: v.pAt.port });
      const p = track(rp.client);
      expect(rp.nick, 'P registered under X (no leftover ghost)').toBe(X);
      expect(await bouncerEnableHold(p), 'hold on').toBe(true);
      p.send(`JOIN ${channel}`);
      await p.waitForNumeric('366', 10_000);
      const devices: RawSocketClient[] = [];
      for (const w of [HUB, LEAF]) {
        const r = await createSaslBouncerClient(acc.account, acc.password, { nick: uniqueNick('kdna'), host: w.host, port: w.port });
        devices.push(track(r.client));
        expect(r.nick, `the ${w.label} device attached under X`).toBe(X);
      }

      // Observers in P's channel on the hub, the leaf and the slot.
      const obs = {
        hub: track(await observer(HUB.host, HUB.port, channel)),
        leaf: track(await observer(LEAF.host, LEAF.port, channel)),
        slot: track(await observer(SLOT.host, SLOT.port, channel)),
      };

      // The numerics, from P's server once the session has converged there.
      const pop = track(await ircOper(v.pAt.host, v.pAt.port));
      let st: CheckBouncerState | null = null;
      for (let i = 0; i < 20 && (st?.aliases.length ?? 0) < 2; i++) {
        await sleep(500);
        st = await checkOrNull(pop, X);
      }
      expect(st?.primary?.nick, 'CHECK shows the primary').toBe(X);
      expect(st?.aliases.length, 'CHECK shows both devices').toBe(2);
      const pNum = st!.primary!.numeric;
      const target = st!.aliases.find(a => (a.server === LEAF_NAME) === (v.target === LEAF))?.numeric ?? '';
      expect(target, `the ${v.target.label} device's numeric`).toMatch(/^[A-Za-z0-9[\]]{5}$/);

      // A fake legacy leaf of the hub (it learns P from the burst) KILLs the device's numeric.
      fake = await linkFakeServer();
      const since = new Date(Date.now() - 1000).toISOString();
      const fakeMark = fake.mark();
      const obsMark = { hub: obs.hub.allLines.length, leaf: obs.leaf.allLines.length, slot: obs.slot.allLines.length };
      fake.send(`${fake.numeric} D ${target} :${fake.name} (bouncer-kill-device-numeric)`);
      await fake.roundTrip();

      // The whole session ends.
      expect(await allClosed([p, ...devices], 10_000), 'P and both devices closed').toEqual([]);

      // X is gone from every server: no phantom primary anywhere.
      const hop = track(await ircOper(HUB.host, HUB.port));
      const lop = track(await ircOper(LEAF.host, LEAF.port));
      const sop = track(await ircOper(SLOT.host, SLOT.port));
      const where = async () => ({
        hub: await whoisServer(hop, X),
        leaf: await whoisServer(lop, X),
        slot: await whoisServer(sop, X),
      });
      let seen = await where();
      for (let i = 0; i < 10 && (seen.hub || seen.leaf || seen.slot); i++) {
        await sleep(1000);
        seen = await where();
      }
      expect(seen, 'WHOIS X on the hub, the leaf and the slot').toEqual({ hub: null, leaf: null, slot: null });
      expect(await checkOrNull(hop, X), 'no session or nick X on the hub').toBeNull();
      expect(await checkOrNull(lop, X), 'no session or nick X on the leaf').toBeNull();

      // Every server's users saw X quit.
      const quitOf = new RegExp(`^(@\\S+ )?:${reEscape(X)}!\\S+ QUIT `, 'i');
      for (const k of ['hub', 'leaf', 'slot'] as const) {
        expect(obs[k].allLines.slice(obsMark[k]).some(l => quitOf.test(l)),
          `the ${k} observer in ${channel} saw X quit`).toBe(true);
      }

      // A legacy link is told once, by P's QUIT; no KILL names P.
      const pQuit = new RegExp(`^(@\\S+ )?${reEscape(pNum)} Q( |$)`);
      const pKill = new RegExp(`^(@\\S+ )?\\S+ D ${reEscape(pNum)} `);
      const fakeLines = fake.lines.slice(fakeMark);
      expect(fakeLines.filter(l => pQuit.test(l)).length, `the fake legacy link got one QUIT of P (${pNum})`).toBe(1);
      expect(fakeLines.filter(l => pKill.test(l)), 'the fake legacy link got no KILL of P').toEqual([]);

      // The other fork server parsed one QUIT of P and no KILL of it: its
      // BS X ended the record, the QUIT removed P, nothing removed it twice.
      await sleep(1000);
      const farLines = parsedServerLines(far.container, since);
      expect(farLines.filter(l => pQuit.test(l)).length, `the ${far.label} parsed one QUIT of P (${pNum})`).toBe(1);
      expect(farLines.filter(l => pKill.test(l)), `the ${far.label} parsed no KILL of P`).toEqual([]);
      const slotLines = parsedServerLines(SLOT.container, since);
      expect(slotLines.filter(l => pQuit.test(l)).length, `the slot parsed one QUIT of P (${pNum})`).toBe(1);
      expect(slotLines.filter(l => pKill.test(l)), 'the slot parsed no KILL of P').toEqual([]);
    }, 240_000);
  }
});
