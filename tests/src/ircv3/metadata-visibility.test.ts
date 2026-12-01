/**
 * Metadata visibility: every path that sends a key or a value of a target
 * to a client sends a private entry only to those who may view it
 * (owner's rule, 2026-11-30, with its amendment the same day):
 *
 *  - a PUBLIC entry: everyone who may see the target;
 *  - a PRIVATE entry of a USER: the owner's own connections -- the same
 *    client, or any client logged in to the owner's (non-empty) account,
 *    a bouncer device included -- and opers;
 *  - a PRIVATE entry of a CHANNEL: opers, and members who are chanop or
 *    halfop.  Writing one (a new private key, any change or delete of a
 *    private key, turning a public key private) is a chanop's (and what an
 *    oper may write today); a halfop is refused KEY_NO_PERMISSION, and a
 *    halfop's CLEAR leaves the private keys alone.
 *
 * Whoever may not view an entry learns neither its value nor that it
 * exists.  The paths: METADATA SYNC (user and channel targets, the member
 * walk, before registration), channel GET / LIST (memory and the store of
 * a +R channel, and the store of a channel that is no longer +R), HISTORY
 * GET, a delete made on another server, channel SET and CLEAR.  Two cases
 * pin what must not change: a private user key still reaches the same
 * account's other session, and WHOIS 760.
 *
 * Each case first shows the path answering someone entitled (or a public
 * key), so no case passes by silence.  Fresh nicks, channels and keys per
 * case; a +R set by OPMODE is taken off again (-R also wipes the channel's
 * stored rows); no KILL.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createClientOnServer, RawSocketClient, PRIMARY_SERVER, SECONDARY_SERVER,
  isSecondaryServerAvailable, uniqueId, uniqueNick, IRC_OPER, type ServerConfig,
  getTestAccount, releaseTestAccount, authenticateSaslPlain, bouncerDisableHold,
  createSaslBouncerClient, bouncerEnableHold,
} from '../helpers/index.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try { await f(); } catch { /* gone */ }
  }
});

const CAPS = ['batch', 'draft/metadata-2'];

interface Who { c: RawSocketClient; nick: string }

/** A registered, metadata-aware client (no account). */
async function md(prefix: string, server: ServerConfig = PRIMARY_SERVER): Promise<Who> {
  const c = await createClientOnServer(server);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  const r = await c.capReq(CAPS);
  expect(r.nak, 'CAP REQ').toEqual([]);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  await c.waitForNumeric('001', 15000);
  await c.waitForNumeric(['376', '422'], 15000).catch(() => undefined);
  return { c, nick };
}

/** A fresh, metadata-aware IRC oper on @a server (fresh each time: the bed
 * fake-lags an oper's lines). */
async function oper(server: ServerConfig = PRIMARY_SERVER): Promise<Who> {
  const w = await md('mvop', server);
  w.c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await w.c.waitForNumeric('381', 20000);
  return w;
}

/** The lines @a c receives in answer to @a line: everything up to the
 * PONG of a PING sent right behind it (a server answers in order). */
async function ex(c: RawSocketClient, line: string, timeout = 15000): Promise<string[]> {
  const from = c.allLines.length;
  const tok = `mv${uniqueId()}`;
  c.send(line);
  c.send(`PING :${tok}`);
  await c.waitForLine(new RegExp(`PONG .*${tok}`), timeout);
  await sleep(120);   // METADATA_RATE_LIMIT: well under 10 a second
  return c.allLines.slice(from);
}

/** Lines of @a lines carrying @a key of @a target: 761/766/760 replies
 * and METADATA notifications/SYNC lines. */
function about(lines: string[], target: string, key: string): string[] {
  const t = target.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&');
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return lines.filter(l =>
    new RegExp(` (761|766|760) \\S+ ${t} ${k}( |$)`, 'i').test(l)
    || new RegExp(` METADATA ${t} ${k}( |$)`, 'i').test(l));
}

/** The one 761 of @a key in @a lines, as "<vis> :<value>", or null. */
function kv(lines: string[], target: string, key: string): string | null {
  const l = about(lines, target, key).find(x => / 761 /.test(x));
  if (!l) return null;
  const m = l.match(/ 761 \S+ \S+ \S+ (\S+) :(.*)$/);
  return m ? `${m[1]} :${m[2]}` : null;
}

/** METADATA lines (SYNC / notifications) for @a key of @a target, as "<vis> :<value>". */
function notes(lines: string[], target: string, key: string): string[] {
  return about(lines, target, key)
    .filter(l => / METADATA /.test(l))
    .map(l => { const m = l.match(/ METADATA \S+ \S+ (\S+)(?: :(.*))?$/); return m ? `${m[1]} :${m[2] ?? ''}` : l; });
}

const has = (lines: string[], s: string): boolean => lines.some(l => l.includes(s));

async function setOk(c: RawSocketClient, target: string, rest: string): Promise<string[]> {
  const lines = await ex(c, `METADATA ${target} SET ${rest}`);
  expect(lines.some(l => / 76[16] /.test(l)), `SET ${target} ${rest}: ${lines.join(' | ')}`).toBe(true);
  return lines;
}

async function join(w: Who, chan: string): Promise<void> {
  w.c.send(`JOIN ${chan}`);
  await w.c.waitForJoin(chan, w.nick, 10000);
  await w.c.waitForNumeric('366', 10000).catch(() => undefined);
}

async function umode(w: Who, m: string): Promise<void> {
  await ex(w.c, `MODE ${w.nick} ${m}`);
}

/** A channel of @a op's making (op), with @a half halfopped and @a rest joined. */
async function channel(op: Who, half: Who | null, rest: Who[]): Promise<string> {
  const chan = `#mv-${uniqueId()}`;
  await join(op, chan);
  for (const w of [half, ...rest]) if (w) await join(w, chan);
  if (half) {
    op.c.send(`MODE ${chan} +h ${half.nick}`);
    await half.c.waitForLine(new RegExp(`MODE ${chan.replace('#', '\\#')} \\+h ${half.nick}`, 'i'), 10000);
  }
  return chan;
}

/* ------------------------------------------------------------------ */
/* 1. SYNC                                                             */
/* ------------------------------------------------------------------ */

describe('METADATA SYNC sends a private entry only to those who may view it', () => {
  it('user target: a stranger gets the public key only; the owner and an oper get both, marked', async () => {
    const tag = uniqueId().slice(0, 6);
    const pub = `mv.pub${tag}`, priv = `mv.prv${tag}`;
    const victim = await md('mvv');
    await setOk(victim.c, '*', `${pub} :open-${tag}`);
    await setOk(victim.c, '*', `${priv} private :SECRET-${tag}`);

    const stranger = await md('mvs');
    // GET says "not set" to a stranger (the control that GET is right).
    expect(about(await ex(stranger.c, `METADATA ${victim.nick} GET ${priv}`), victim.nick, priv).join(' '))
      .toMatch(/ 766 /);
    await ex(stranger.c, `METADATA * SUB ${pub} ${priv}`);
    const s = await ex(stranger.c, `METADATA ${victim.nick} SYNC`);
    expect(notes(s, victim.nick, pub), 'the public key reaches the stranger').toEqual([`* :open-${tag}`]);
    expect(notes(s, victim.nick, priv), 'the private key does not').toEqual([]);
    expect(has(s, `SECRET-${tag}`), s.join(' | ')).toBe(false);

    await ex(victim.c, `METADATA * SUB ${pub} ${priv}`);
    const o = await ex(victim.c, `METADATA ${victim.nick} SYNC`);
    expect(notes(o, victim.nick, pub)).toEqual([`* :open-${tag}`]);
    expect(notes(o, victim.nick, priv), 'the owner gets its own, marked private').toEqual([`private :SECRET-${tag}`]);

    const op = await oper();
    await ex(op.c, `METADATA * SUB ${pub} ${priv}`);
    const p = await ex(op.c, `METADATA ${victim.nick} SYNC`);
    expect(notes(p, victim.nick, pub)).toEqual([`* :open-${tag}`]);
    expect(notes(p, victim.nick, priv), 'an oper gets it, marked private').toEqual([`private :SECRET-${tag}`]);
  }, 90000);

  it('before registration (CAP REQ only): no private value of another user', async () => {
    const tag = uniqueId().slice(0, 6);
    const pub = `mv.pub${tag}`, priv = `mv.prv${tag}`;
    const victim = await md('mvv');
    await setOk(victim.c, '*', `${pub} :open-${tag}`);
    await setOk(victim.c, '*', `${priv} private :SECRET-${tag}`);

    const c = await createClientOnServer(PRIMARY_SERVER);
    cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
    await c.capLs();
    expect((await c.capReq(CAPS)).nak).toEqual([]);
    const from = c.allLines.length;
    c.send(`METADATA * SUB ${pub} ${priv}`);
    await sleep(500);
    c.send(`METADATA ${victim.nick} SYNC`);
    await sleep(2500);
    const got = c.allLines.slice(from);
    expect(notes(got, victim.nick, pub), `the public key (SYNC ran): ${got.join(' | ')}`).toEqual([`* :open-${tag}`]);
    expect(has(got, `SECRET-${tag}`), got.join(' | ')).toBe(false);
  }, 60000);

  it('channel target: the channel\'s private key to a chanop, a halfop and an oper only; members\' private keys to nobody else; no +i member named to a non-member', async () => {
    const tag = uniqueId().slice(0, 6);
    const cpub = `mv.cpub${tag}`, cprv = `mv.cprv${tag}`;
    const mpub = `mv.mpub${tag}`, mprv = `mv.mprv${tag}`, ipub = `mv.ipub${tag}`;
    const op = await md('mvo'), half = await md('mvh'), mem = await md('mvm');
    const inv = await md('mvi'), out = await md('mvn');
    for (const w of [op, half, mem, out]) await umode(w, '-i');
    await umode(inv, '+i');
    const chan = await channel(op, half, [mem, inv]);

    await setOk(op.c, chan, `${cpub} :chan-open-${tag}`);
    await setOk(op.c, chan, `${cprv} private :CHAN-SECRET-${tag}`);
    await setOk(mem.c, '*', `${mpub} :mem-open-${tag}`);
    await setOk(mem.c, '*', `${mprv} private :MEM-SECRET-${tag}`);
    await setOk(inv.c, '*', `${ipub} :inv-open-${tag}`);

    const all = `${cpub} ${cprv} ${mpub} ${mprv} ${ipub}`;
    const op2 = await oper();
    for (const w of [op, half, mem, out, op2]) await ex(w.c, `METADATA * SUB ${all}`);

    const sOp = await ex(op.c, `METADATA ${chan} SYNC`);
    expect(notes(sOp, chan, cpub)).toEqual([`* :chan-open-${tag}`]);
    expect(notes(sOp, chan, cprv), 'a chanop gets the channel\'s private key, marked').toEqual([`private :CHAN-SECRET-${tag}`]);
    expect(notes(sOp, mem.nick, mpub)).toEqual([`* :mem-open-${tag}`]);
    expect(has(sOp, `MEM-SECRET-${tag}`), 'a member\'s private key to a chanop').toBe(false);

    const sHalf = await ex(half.c, `METADATA ${chan} SYNC`);
    expect(notes(sHalf, chan, cprv), 'a halfop gets it, marked').toEqual([`private :CHAN-SECRET-${tag}`]);
    expect(has(sHalf, `MEM-SECRET-${tag}`)).toBe(false);

    const sOper = await ex(op2.c, `METADATA ${chan} SYNC`);
    expect(notes(sOper, chan, cprv), 'an oper gets it, marked').toEqual([`private :CHAN-SECRET-${tag}`]);
    expect(notes(sOper, mem.nick, mprv), 'an oper gets a member\'s private key, marked').toEqual([`private :MEM-SECRET-${tag}`]);

    const sMem = await ex(mem.c, `METADATA ${chan} SYNC`);
    expect(notes(sMem, chan, cpub), 'control: a plain member gets the public key').toEqual([`* :chan-open-${tag}`]);
    expect(has(sMem, `CHAN-SECRET-${tag}`), 'a plain member: no channel private key').toBe(false);
    expect(notes(sMem, mem.nick, mprv), 'its own private key, marked').toEqual([`private :MEM-SECRET-${tag}`]);
    expect(notes(sMem, inv.nick, ipub), 'a member\'s SYNC names the +i member').toEqual([`* :inv-open-${tag}`]);

    const sOut = await ex(out.c, `METADATA ${chan} SYNC`);
    expect(notes(sOut, chan, cpub), 'control: a non-member gets the public key').toEqual([`* :chan-open-${tag}`]);
    expect(notes(sOut, mem.nick, mpub), 'control: and a -i member\'s public key').toEqual([`* :mem-open-${tag}`]);
    expect(has(sOut, `CHAN-SECRET-${tag}`), 'a non-member: no channel private key').toBe(false);
    expect(has(sOut, `MEM-SECRET-${tag}`), 'a non-member: no member private key').toBe(false);
    expect(sOut.filter(l => l.includes(` METADATA ${inv.nick} `)), 'a non-member\'s SYNC does not name the +i member').toEqual([]);

    // A secret channel is not a target for a non-member at all.
    await ex(op.c, `MODE ${chan} +s`);
    const sSecret = await ex(out.c, `METADATA ${chan} SYNC`);
    expect(sSecret.join(' | ')).toMatch(/FAIL METADATA INVALID_TARGET/);
  }, 120000);
});

/* ------------------------------------------------------------------ */
/* 2. GET / LIST on a channel's private key                            */
/* ------------------------------------------------------------------ */

async function getList(w: Who, chan: string, key: string): Promise<{ get: string | null; get766: boolean; list: string | null }> {
  const g = await ex(w.c, `METADATA ${chan} GET ${key}`);
  const l = await ex(w.c, `METADATA ${chan} LIST`);
  return { get: kv(g, chan, key), get766: about(g, chan, key).some(x => / 766 /.test(x)), list: kv(l, chan, key) };
}

describe('GET and LIST of a channel\'s private key', () => {
  for (const registered of [false, true]) {
    it(`${registered ? '+R' : 'not +R'}: chanop, halfop and oper read it; a plain member and a non-member get 766 / nothing`, async () => {
      const tag = uniqueId().slice(0, 6);
      const prv = `mv.gprv${tag}`, pub = `mv.gpub${tag}`;
      const op = await md('mvo'), half = await md('mvh'), mem = await md('mvm'), out = await md('mvn');
      const chan = await channel(op, half, [mem]);
      const op2 = await oper();
      if (registered) {
        cleanup.push(async () => { await ex(op2.c, `OPMODE ${chan} -R`, 30000); });
        await ex(op2.c, `OPMODE ${chan} +R`, 30000);
        await sleep(500);
        const m = await ex(op.c, `MODE ${chan}`);
        expect(m.join(' | '), 'bed precondition: OPMODE +R took').toMatch(/ 324 \S+ \S+ \+\S*R/);
      }
      await setOk(op.c, chan, `${pub} :open-${tag}`);
      await setOk(op.c, chan, `${prv} private :SECRET-${tag}`);

      for (const [who, w] of [['chanop', op], ['halfop', half], ['oper', op2]] as const) {
        const r = await getList(w, chan, prv);
        expect(r.get, `${who} GET`).toBe(`private :SECRET-${tag}`);
        expect(r.list, `${who} LIST`).toBe(`private :SECRET-${tag}`);
      }
      for (const [who, w] of [['plain member', mem], ['non-member', out]] as const) {
        const r = await getList(w, chan, prv);
        expect(r.get, `${who} GET: no value`).toBeNull();
        expect(r.get766, `${who} GET: 766, as for a key that is not there`).toBe(true);
        expect(r.list, `${who} LIST: not listed`).toBeNull();
        expect((await getList(w, chan, pub)).get, `control: ${who} reads the public key`).toBe(`* :open-${tag}`);
      }
    }, 120000);
  }

  it('a channel that was +R, emptied and was made again: its old rows are not the new channel\'s', async () => {
    const tag = uniqueId().slice(0, 6);
    const prv = `mv.sprv${tag}`, pub = `mv.spub${tag}`;
    const op = await md('mvo');
    const op2 = await oper();
    const chan = `#mv-${uniqueId()}`;
    await join(op, chan);
    await ex(op2.c, `OPMODE ${chan} +R`, 30000);
    await sleep(500);
    expect((await ex(op.c, `MODE ${chan}`)).join(' | '), 'bed precondition: OPMODE +R took').toMatch(/ 324 \S+ \S+ \+\S*R/);
    await setOk(op.c, chan, `${pub} :old-open-${tag}`);
    await setOk(op.c, chan, `${prv} private :OLD-SECRET-${tag}`);
    expect((await getList(op, chan, prv)).get, 'control: the chanop reads it while +R').toBe(`private :OLD-SECRET-${tag}`);

    // Everyone leaves: the channel is gone (its rows stay in the store).
    await ex(op.c, `PART ${chan}`);
    await sleep(1000);

    const next = await md('mvz');
    cleanup.push(async () => {
      // Back to +R (loads the old rows) and -R (wipes them), then leave.
      await ex(op2.c, `OPMODE ${chan} +R`, 30000);
      await ex(op2.c, `OPMODE ${chan} -R`, 30000);
      next.c.send(`PART ${chan}`);
    });
    await join(next, chan);
    const m = await ex(next.c, `MODE ${chan}`);
    expect(m.join(' | '), 'the new channel is not +R').not.toMatch(/ 324 \S+ \S+ \+\S*R/);
    const r = await getList(next, chan, prv);
    expect(r.get, 'the new creator (a chanop) does not read the old private value').toBeNull();
    expect(r.get766).toBe(true);
    expect((await getList(next, chan, pub)).get, 'nor the old public one').toBeNull();
  }, 120000);
});

/* ------------------------------------------------------------------ */
/* 3. HISTORY GET                                                      */
/* ------------------------------------------------------------------ */

describe('HISTORY GET of a private history.quota', () => {
  const answer = (lines: string[]): string =>
    (lines.find(l => /HISTORY: /.test(l)) ?? lines.find(l => / 40[0-9] /.test(l)) ?? '(none)');

  it('chanop and halfop are answered; a plain member and a non-member get the default; a public one is answered to all', async () => {
    const op = await md('mvo'), half = await md('mvh'), mem = await md('mvm'), out = await md('mvn');
    const chan = await channel(op, half, [mem]);
    await setOk(op.c, chan, 'history.quota private :37');

    for (const [who, w] of [['chanop', op], ['halfop', half]] as const)
      expect(answer(await ex(w.c, `HISTORY GET ${chan} QUOTA`)), who).toMatch(/QUOTA = 37$/);
    for (const [who, w] of [['plain member', mem], ['non-member', out]] as const)
      expect(answer(await ex(w.c, `HISTORY GET ${chan} QUOTA`)), who).toMatch(/QUOTA = \(server default\)$/);

    // Public: answered to all, as today.
    await setOk(op.c, chan, 'history.quota :41');
    for (const [who, w] of [['plain member', mem], ['non-member', out]] as const)
      expect(answer(await ex(w.c, `HISTORY GET ${chan} QUOTA`)), `public, ${who}`).toMatch(/QUOTA = 41$/);
  }, 90000);

  it('a secret channel is not answered to a non-member (no such channel)', async () => {
    const op = await md('mvo'), out = await md('mvn');
    const chan = await channel(op, null, []);
    await setOk(op.c, chan, 'history.quota :43');
    await ex(op.c, `MODE ${chan} +s`);
    expect(answer(await ex(op.c, `HISTORY GET ${chan} QUOTA`)), 'control: the member').toMatch(/QUOTA = 43$/);
    expect(answer(await ex(out.c, `HISTORY GET ${chan} QUOTA`)), 'a non-member').toMatch(/ 403 /);
  }, 60000);
});

/* ------------------------------------------------------------------ */
/* 4. A delete made on another server                                  */
/* ------------------------------------------------------------------ */

describe('a private key deleted on another server is not announced', () => {
  it('V on the leaf, subscribed and in U\'s channel: nothing of U\'s private key; the public control set and unset', async () => {
    if (!(await isSecondaryServerAvailable())) {
      console.log('leaf not reachable; skipped');
      return;
    }
    const tag = uniqueId().slice(0, 6);
    const prv = `mv.dprv${tag}`, pub = `mv.dpub${tag}`;
    const u = await md('mvu', PRIMARY_SERVER);
    const v = await md('mvw', SECONDARY_SERVER);
    const chan = await channel(u, null, [v]);
    await ex(v.c, `METADATA * SUB ${prv} ${pub}`);
    await sleep(1500);

    const from = v.c.allLines.length;
    await setOk(u.c, '*', `${pub} :open-${tag}`);
    await v.c.waitForLine(new RegExp(` METADATA ${u.nick} ${pub.replace(/\./g, '\\.')} \\* :open-${tag}`, 'i'), 15000);
    await setOk(u.c, '*', `${pub}`);
    await v.c.waitForLine(new RegExp(` METADATA ${u.nick} ${pub.replace(/\./g, '\\.')} \\*$`, 'i'), 15000);

    await setOk(u.c, '*', `${prv} private :SECRET-${tag}`);
    await setOk(u.c, '*', `${prv}`);
    await sleep(4000);
    const got = v.c.allLines.slice(from);
    expect(notes(got, u.nick, pub), 'control: the public key, set and unset').toEqual([`* :open-${tag}`, '* :']);
    expect(notes(got, u.nick, prv), `nothing of the private key: ${got.join(' | ')}`).toEqual([]);
    void chan;
  }, 90000);
});

/* ------------------------------------------------------------------ */
/* 5. Writing a channel's private keys (halfop)                         */
/* ------------------------------------------------------------------ */

describe('a channel\'s private keys are written by its chanops', () => {
  const refused = (lines: string[]): boolean => lines.some(l => /FAIL METADATA KEY_NO_PERMISSION/.test(l));

  it('a halfop\'s new private key is refused and nothing is set', async () => {
    const tag = uniqueId().slice(0, 6);
    const k = `mv.hnew${tag}`;
    const op = await md('mvo'), half = await md('mvh');
    const chan = await channel(op, half, []);
    const r = await ex(half.c, `METADATA ${chan} SET ${k} private :h-${tag}`);
    expect(refused(r), r.join(' | ')).toBe(true);
    const g = await getList(op, chan, k);
    expect(g.get).toBeNull();
    expect(g.get766).toBe(true);
  }, 60000);

  it('a halfop cannot change, delete or make public a chanop\'s private key', async () => {
    const tag = uniqueId().slice(0, 6);
    const k = `mv.hprv${tag}`;
    const op = await md('mvo'), half = await md('mvh');
    const chan = await channel(op, half, []);
    await setOk(op.c, chan, `${k} private :orig-${tag}`);
    for (const attempt of [`${k} :new-${tag}`, `${k} private :new-${tag}`, `${k}`, `${k} * :pub-${tag}`]) {
      const r = await ex(half.c, `METADATA ${chan} SET ${attempt}`);
      expect(refused(r), `SET ${attempt}: ${r.join(' | ')}`).toBe(true);
    }
    expect((await getList(op, chan, k)).get).toBe(`private :orig-${tag}`);
  }, 60000);

  it('a halfop cannot make a public key private', async () => {
    const tag = uniqueId().slice(0, 6);
    const k = `mv.hpub${tag}`;
    const op = await md('mvo'), half = await md('mvh');
    const chan = await channel(op, half, []);
    await setOk(op.c, chan, `${k} :pub-${tag}`);
    const r = await ex(half.c, `METADATA ${chan} SET ${k} private :pub-${tag}`);
    expect(refused(r), r.join(' | ')).toBe(true);
    expect((await getList(op, chan, k)).get).toBe(`* :pub-${tag}`);
  }, 60000);

  it('a halfop still sets, changes and deletes a public key', async () => {
    const tag = uniqueId().slice(0, 6);
    const k = `mv.hown${tag}`;
    const op = await md('mvo'), half = await md('mvh');
    const chan = await channel(op, half, []);
    expect(kv(await ex(half.c, `METADATA ${chan} SET ${k} :a-${tag}`), chan, k)).toBe(`* :a-${tag}`);
    expect(kv(await ex(half.c, `METADATA ${chan} SET ${k} :b-${tag}`), chan, k)).toBe(`* :b-${tag}`);
    expect((await getList(op, chan, k)).get).toBe(`* :b-${tag}`);
    const d = await ex(half.c, `METADATA ${chan} SET ${k}`);
    expect(refused(d), d.join(' | ')).toBe(false);
    expect((await getList(op, chan, k)).get766).toBe(true);
  }, 60000);

  it('CLEAR: a halfop\'s removes and lists the public keys only; a chanop\'s then the private ones', async () => {
    const tag = uniqueId().slice(0, 6);
    const pub = `mv.cpub${tag}`, prv = `mv.cprv${tag}`;
    const op = await md('mvo'), half = await md('mvh');
    const chan = await channel(op, half, []);
    await setOk(op.c, chan, `${pub} :open-${tag}`);
    await setOk(op.c, chan, `${prv} private :SECRET-${tag}`);

    const h = await ex(half.c, `METADATA ${chan} CLEAR`);
    expect(about(h, chan, pub).filter(l => / 766 /.test(l)), 'the public key is listed').toHaveLength(1);
    expect(about(h, chan, prv), `the private key is not: ${h.join(' | ')}`).toEqual([]);
    expect((await getList(op, chan, pub)).get766, 'the public key is gone').toBe(true);
    expect((await getList(op, chan, prv)).get, 'the private key stays').toBe(`private :SECRET-${tag}`);

    const o = await ex(op.c, `METADATA ${chan} CLEAR`);
    expect(about(o, chan, prv).filter(l => / 766 /.test(l)), 'the chanop\'s CLEAR lists it').toHaveLength(1);
    expect((await getList(op, chan, prv)).get766, 'and it is gone').toBe(true);
  }, 60000);
});

/* ------------------------------------------------------------------ */
/* 7. A user's private entry is its account's                           */
/* ------------------------------------------------------------------ */

/** A metadata-aware client logged in by SASL PLAIN to @a acct, its hold off. */
async function saslMd(acct: { account: string; password: string }, prefix: string): Promise<Who> {
  const c = await createClientOnServer(PRIMARY_SERVER);
  cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
  await c.capLs();
  expect((await c.capReq([...CAPS, 'sasl'])).nak).toEqual([]);
  const res = await authenticateSaslPlain(c, acct.account, acct.password);
  expect(res.success, `SASL PLAIN: ${res.error ?? res.numeric}`).toBe(true);
  c.capEnd();
  const nick = uniqueNick(prefix);
  c.register(nick);
  const w = await c.waitForNumeric('001', 20000);
  await c.waitForNumeric(['376', '422'], 15000).catch(() => undefined);
  await sleep(300);
  await bouncerDisableHold(c);
  return { c, nick: w.params[0] || nick };
}

describe('a user\'s private entry is viewable by its account\'s connections', () => {
  it('another session of the same account reads it by SYNC, LIST and GET; a client of another account does not', async () => {
    const acct = await getTestAccount();
    const acct2 = await getTestAccount();
    const tag = uniqueId().slice(0, 6);
    const prv = `mv.sprv${tag}`, pub = `mv.spub${tag}`;
    const one = await saslMd(acct, 'mvs1');
    cleanup.push(async () => {
      await ex(one.c, `METADATA * SET ${prv}`).catch(() => undefined);
      await ex(one.c, `METADATA * SET ${pub}`).catch(() => undefined);
      releaseTestAccount(acct.account);
      releaseTestAccount(acct2.account);
    });
    await setOk(one.c, '*', `${prv} private :own-secret-${tag}`);
    await setOk(one.c, '*', `${pub} :own-open-${tag}`);

    const two = await saslMd(acct, 'mvs2');
    expect(two.nick, 'a second login of its own (not a device)').not.toBe(one.nick);
    const stranger = await saslMd(acct2, 'mvsx');
    for (const w of [two, stranger]) await ex(w.c, `METADATA * SUB ${prv} ${pub}`);

    const s2 = await ex(two.c, `METADATA ${one.nick} SYNC`);
    expect(notes(s2, one.nick, prv), `SYNC: ${s2.join(' | ')}`).toEqual([`private :own-secret-${tag}`]);
    expect(kv(await ex(two.c, `METADATA ${one.nick} LIST`), one.nick, prv), 'LIST').toBe(`private :own-secret-${tag}`);
    expect(kv(await ex(two.c, `METADATA ${one.nick} GET ${prv}`), one.nick, prv), 'GET').toBe(`private :own-secret-${tag}`);

    const sx = await ex(stranger.c, `METADATA ${one.nick} SYNC`);
    expect(notes(sx, one.nick, pub), 'control: the other account gets the public key').toEqual([`* :own-open-${tag}`]);
    expect(has(sx, `own-secret-${tag}`), 'SYNC: not the private one').toBe(false);
    const lx = await ex(stranger.c, `METADATA ${one.nick} LIST`);
    expect(kv(lx, one.nick, pub), 'control: LIST shows the public key').toBe(`* :own-open-${tag}`);
    expect(has(lx, `own-secret-${tag}`), 'LIST: not the private one').toBe(false);
    const gx = await ex(stranger.c, `METADATA ${one.nick} GET ${prv}`);
    expect(about(gx, one.nick, prv).join(' '), 'GET: 766').toMatch(/ 766 /);
    expect(has(gx, `own-secret-${tag}`)).toBe(false);
  }, 120000);

  it('a bouncer device reads its account\'s private key with SYNC of its own nick; a channel SYNC names the session once', async () => {
    const acct = await getTestAccount();
    const tag = uniqueId().slice(0, 6);
    const prv = `mv.dvprv${tag}`, pub = `mv.dvpub${tag}`;
    const primary = await createSaslBouncerClient(acct.account, acct.password,
      { nick: uniqueNick('mvdp'), extraCaps: CAPS });
    const p: Who = { c: primary.client, nick: primary.nick };
    cleanup.push(async () => {
      await ex(p.c, `METADATA * SET ${prv}`).catch(() => undefined);
      await ex(p.c, `METADATA * SET ${pub}`).catch(() => undefined);
      await bouncerDisableHold(p.c).catch(() => false);
      try { p.c.send('QUIT'); } catch { /* */ }
      p.c.close();
      releaseTestAccount(acct.account);
    });
    expect(await bouncerEnableHold(p.c), 'hold on (a second login attaches as a device)').toBe(true);
    const chan = `#mv-${uniqueId()}`;
    await join(p, chan);
    await setOk(p.c, '*', `${prv} private :dev-secret-${tag}`);
    await setOk(p.c, '*', `${pub} :dev-open-${tag}`);

    const device = await createSaslBouncerClient(acct.account, acct.password,
      { nick: uniqueNick('mvdd'), extraCaps: CAPS });
    const d: Who = { c: device.client, nick: device.nick };
    cleanup.push(async () => {
      await bouncerDisableHold(d.c).catch(() => false);
      try { d.c.send('QUIT'); } catch { /* */ }
      d.c.close();
    });
    expect(d.nick, 'the device carries the session\'s nick').toBe(p.nick);
    await sleep(800);

    await ex(d.c, `METADATA * SUB ${prv} ${pub}`);
    const s = await ex(d.c, `METADATA ${d.nick} SYNC`);
    expect(notes(s, d.nick, pub), `control: the public key: ${s.join(' | ')}`).toEqual([`* :dev-open-${tag}`]);
    expect(notes(s, d.nick, prv), 'the device reads the private key, marked').toEqual([`private :dev-secret-${tag}`]);

    // Another member's SYNC of the channel: the session's public key once
    // (the device's membership is not a second member).
    const m = await md('mvdm');
    await join(m, chan);
    // Subscribed to both names: the private key is withheld by visibility,
    // not by subscription (m is a plain member logged in to no account).
    await ex(m.c, `METADATA * SUB ${pub} ${prv}`);
    const cs = await ex(m.c, `METADATA ${chan} SYNC`);
    expect(notes(cs, p.nick, pub), `channel SYNC: ${cs.join(' | ')}`).toEqual([`* :dev-open-${tag}`]);
    expect(notes(cs, p.nick, prv), 'another member: not the session\'s private key').toEqual([]);
    expect(has(cs, `dev-secret-${tag}`)).toBe(false);
  }, 120000);
});

/* ------------------------------------------------------------------ */
/* 6. What must not change                                             */
/* ------------------------------------------------------------------ */

describe('unchanged', () => {
  it('a private user key reaches the same account\'s other session and nobody else', async () => {
    const acct = await getTestAccount();
    const tag = uniqueId().slice(0, 6);
    const prv = `mv.aprv${tag}`, pub = `mv.apub${tag}`;
    const sasl = async (prefix: string): Promise<Who> => {
      const c = await createClientOnServer(PRIMARY_SERVER);
      cleanup.push(() => { try { c.send('QUIT'); } catch { /* */ } c.close(); });
      await c.capLs();
      expect((await c.capReq([...CAPS, 'sasl'])).nak).toEqual([]);
      const res = await authenticateSaslPlain(c, acct.account, acct.password);
      expect(res.success, `SASL PLAIN: ${res.error ?? res.numeric}`).toBe(true);
      c.capEnd();
      const nick = uniqueNick(prefix);
      c.register(nick);
      await c.waitForNumeric('001', 20000);
      await c.waitForNumeric(['376', '422'], 15000).catch(() => undefined);
      await sleep(300);
      await bouncerDisableHold(c);
      return { c, nick };
    };
    const one = await sasl('mva');
    cleanup.push(async () => {
      await ex(one.c, `METADATA * SET ${prv}`).catch(() => undefined);
      await ex(one.c, `METADATA * SET ${pub}`).catch(() => undefined);
      releaseTestAccount(acct.account);
    });
    const two = await sasl('mvb');
    const third = await md('mvt');
    const chan = await channel(one, null, [two, third]);
    for (const w of [one, two, third]) await ex(w.c, `METADATA * SUB ${prv} ${pub}`);
    await sleep(300);

    const mark = third.c.allLines.length;
    await setOk(one.c, '*', `${prv} private :acct-secret-${tag}`);
    const heard = await two.c.waitForLine(new RegExp(` METADATA \\S+ ${prv.replace(/\./g, '\\.')} private :acct-secret-${tag}$`), 10000);
    expect(heard).toBeTruthy();
    await setOk(one.c, '*', `${pub} :acct-open-${tag}`);
    await third.c.waitForLine(new RegExp(` METADATA \\S+ ${pub.replace(/\./g, '\\.')} \\* :acct-open-${tag}$`), 10000);
    const got = third.c.allLines.slice(mark);
    expect(has(got, `acct-secret-${tag}`), 'the third user, subscribed and in the channel').toBe(false);
    void chan;
  }, 90000);

  it('WHOIS 760: a stranger sees the public key; the owner and an oper both, marked', async () => {
    const tag = uniqueId().slice(0, 6);
    const pub = `mv.wpub${tag}`, prv = `mv.wprv${tag}`;
    const t = await md('mvwt');
    await setOk(t.c, '*', `${pub} :w-open-${tag}`);
    await setOk(t.c, '*', `${prv} private :w-secret-${tag}`);
    const lines760 = (lines: string[]): string[] => lines.filter(l => / 760 /.test(l) && l.includes(tag));

    const s = await md('mvws');
    const sw = lines760(await ex(s.c, `WHOIS ${t.nick}`));
    expect(sw.some(l => l.includes(`${pub} * :w-open-${tag}`)), sw.join(' | ')).toBe(true);
    expect(has(sw, `w-secret-${tag}`)).toBe(false);

    const own = lines760(await ex(t.c, `WHOIS ${t.nick}`));
    expect(own.some(l => l.includes(`${prv} private :w-secret-${tag}`)), own.join(' | ')).toBe(true);

    const op = await oper();
    const ow = lines760(await ex(op.c, `WHOIS ${t.nick}`));
    expect(ow.some(l => l.includes(`${prv} private :w-secret-${tag}`)), ow.join(' | ')).toBe(true);
    expect(ow.some(l => l.includes(`${pub} * :w-open-${tag}`))).toBe(true);
  }, 60000);
});
