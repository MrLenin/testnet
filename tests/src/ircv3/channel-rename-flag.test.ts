import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  RawSocketClient,
  createClientOnServer,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  isSecondaryServerAvailable,
  ircOper,
  waitLink,
  SLOT_NAME,
  uniqueChannel,
  uniqueNick,
  uniqueId,
  type ServerConfig,
} from '../helpers/index.js';
import { setFeature } from '../helpers/trim-stats.js';
import { assertBedLinks } from '../helpers/bed-control.js';

/**
 * The RENAME switch (nefarious feat/rename-flag).
 *
 * RENAME (default TRUE) is the one flag for channel rename: it advertises
 * draft/channel-rename, and only while it is on may a local client issue
 * RENAME.  RENAME_CONSENT (relocation) is its sub-flag: it does nothing
 * while RENAME is off, and with RENAME on it also advertises
 * evilnet.github.io/channel-relocate.  Only the issuing server refuses: a
 * rename from a peer is applied on a server with RENAME off.  The old name
 * CAP_draft_channel_rename is a deprecated alias of RENAME.
 *
 * Every SET here is made by an IRC operator (OPER, no AuthServ login) on
 * the hub; case 3 also sets RENAME_CONSENT on the leaf.  afterAll puts
 * back the bed's config values, RENAME TRUE and RENAME_CONSENT TRUE, on
 * both.
 *
 * THE STOCK SLOT.  upstream.fractalrealities.net is a legacy server.  A
 * legacy server that does not advertise 'r' refuses every RENAME while it
 * is linked ("A linked server does not support channel rename",
 * m_rename.c rename_legacy_blocker()), which would make cases 2 and 3 pass
 * or fail for the wrong reason.  The slot build on the bed in 2026-12
 * carries the master relay backport and advertises 'r', so it does not
 * block; another slot build may.  So, as in channel-relocate.test.ts, it
 * is unlinked for the run whatever it runs, here with a local JUPE of its
 * name on the hub (the slot autoconnects every 30 s, so a plain SQUIT
 * does not last; metadata-catchup.test.ts holds the leaf the same way).
 * Cases 2 and 3 check the hub's LINKS for it before they assert.  X3 sits
 * behind the slot, so it is away for the run; no case needs it (the
 * channels are unregistered).  afterAll lifts the jupe, relinks the slot,
 * and waits until X3 is linked and AuthServ answers.  The jupe expires on
 * its own after 15 minutes if afterAll never runs.
 */

const RENAME_CAP = 'draft/channel-rename';
const RELOCATE_CAP = 'evilnet.github.io/channel-relocate';
const DISABLED = 'Channel rename is disabled on this server';
const JUPE_SECONDS = 900;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Evaluated at module load (describe/it skipIf is): see the bed notes.
const leafUp = await isSecondaryServerAvailable();

/** `GET <name>` from `op`: the value its 284 reports, or '' when none came. */
async function getFeature(op: RawSocketClient, name: string): Promise<string> {
  op.clearRawBuffer();
  op.send(`GET ${name}`);
  const line = await op
    .waitForLine(new RegExp(` 284 \\S+ :.* of ${reEscape(name)}: `, 'i'), 10_000)
    .catch(() => '');
  return /: (\S+)\s*$/.exec(line)?.[1] ?? '';
}

/** setFeature(), then GET until the feature reads `value` (10 s). */
async function setAndCheck(op: RawSocketClient, name: string, value: 'TRUE' | 'FALSE'): Promise<void> {
  await setFeature(op, name, value);
  for (let i = 0; i < 10; i++) {
    if ((await getFeature(op, name)).toUpperCase() === value) return;
    await sleep(1000);
  }
  throw new Error(`${name} did not read ${value} after SET`);
}

/** A client on `server` that negotiated `caps` (CAP LS 302) and registered. */
async function registered(server: ServerConfig, prefix: string, caps: string[]): Promise<RawSocketClient> {
  const c = await createClientOnServer(server);
  await c.capLs();
  if (caps.length > 0) {
    const { ack } = await c.capReq(caps);
    expect(ack.sort(), `CAP REQ ${caps.join(' ')} on ${server.host}:${server.port}`).toEqual([...caps].sort());
  }
  c.capEnd();
  c.register(uniqueNick(prefix));
  await c.waitForNumeric('001', 20_000);
  await sleep(1000); // the welcome burst (MODE +x, notices)
  c.clearRawBuffer();
  return c;
}

/** The capabilities a fresh client's CAP LS 302 on the hub lists. */
async function hubCapLs(): Promise<Map<string, string | null>> {
  const c = await createClientOnServer(PRIMARY_SERVER);
  try {
    return new Map(await c.capLs());
  } finally {
    try { c.send('QUIT'); c.close(); } catch { /* gone */ }
  }
}

/** The nicks NAMES lists for `channel`, as `c` is answered now. */
async function namesOf(c: RawSocketClient, channel: string): Promise<string[]> {
  c.clearRawBuffer();
  const from = c.allParsedLines.length;
  c.send(`NAMES ${channel}`);
  await c.waitForParsedLine(
    (m) => m.command === '366' && m.params[1]?.toLowerCase() === channel.toLowerCase(),
    10_000,
  );
  return c.allParsedLines
    .slice(from)
    .filter((m) => m.command === '353' && m.params[2]?.toLowerCase() === channel.toLowerCase())
    .flatMap((m) => (m.trailing ?? '').split(' '))
    .filter(Boolean)
    .map((n) => n.replace(/^[~&@%+]+/, '').split('!')[0].toLowerCase());
}

function nickOf(c: RawSocketClient): string {
  const welcome = c.allParsedLines.find((m) => m.command === '001');
  if (!welcome?.params[0]) throw new Error('client saw no 001');
  return welcome.params[0];
}

describe('RENAME: one switch, default on; relocation is its sub-flag', () => {
  const clients: RawSocketClient[] = [];
  const track = <T extends RawSocketClient>(c: T): T => {
    clients.push(c);
    return c;
  };
  let opHub!: RawSocketClient;
  let opLeaf: RawSocketClient | null = null;
  let slotWasLinked = false;

  /** The slot must be gone before a case asserts on a RENAME. */
  async function expectSlotGone(): Promise<void> {
    expect(
      await waitLink(opHub, SLOT_NAME, false, 20_000),
      `${SLOT_NAME} is linked to the hub: every RENAME would be refused by rename_legacy_blocker()`,
    ).toBe(true);
  }

  beforeAll(async () => {
    opHub = track(await ircOper());
    // An image from before the switch answers 493 (no such feature).
    expect(await getFeature(opHub, 'RENAME'), 'GET RENAME on the hub: is the image built from feat/rename-flag?')
      .toMatch(/^(TRUE|FALSE)$/i);
    if (leafUp) opLeaf = track(await ircOper(SECONDARY_SERVER.host, SECONDARY_SERVER.port));

    // A slot that is down (no upstream profile) is left down; one that is up
    // (or reconnecting) is relinked in afterAll.
    slotWasLinked = await waitLink(opHub, SLOT_NAME, true, 15_000);
    opHub.send(`JUPE +${SLOT_NAME} ${JUPE_SECONDS} :channel-rename-flag test (slot held off)`);
    if (!(await waitLink(opHub, SLOT_NAME, false, 20_000))) {
      throw new Error(`${SLOT_NAME} did not leave the hub's LINKS within 20 s of the local JUPE`);
    }
  }, 60_000);

  afterAll(async () => {
    for (const c of clients) {
      if (c === opHub || c === opLeaf) continue;
      try { c.send('QUIT'); c.close(); } catch { /* gone */ }
    }
    // The bed's config values.
    for (const [op, where] of [[opHub, 'hub'], [opLeaf, 'leaf']] as const) {
      if (!op) continue;
      try {
        await setAndCheck(op, 'RENAME', 'TRUE');
        await setAndCheck(op, 'RENAME_CONSENT', 'TRUE');
      } catch (e) {
        console.warn(`[rename-flag] afterAll: could not restore the ${where}'s features: ${(e as Error).message}`);
      }
    }
    // The slot back, and X3 behind it.
    try {
      opHub.send(`JUPE -${SLOT_NAME} 1 :channel-rename-flag test over`);
      await sleep(500);
      if (slotWasLinked) {
        if (!(await waitLink(opHub, SLOT_NAME, true, 35_000))) {
          opHub.send(`CONNECT ${SLOT_NAME}`);
          if (!(await waitLink(opHub, SLOT_NAME, true, 60_000))) {
            console.warn(`[rename-flag] afterAll: ${SLOT_NAME} did not relink`);
          }
        }
      }
    } catch (e) {
      console.warn(`[rename-flag] afterAll: relinking the slot failed: ${(e as Error).message}`);
    }
    for (const op of [opHub, opLeaf]) {
      if (op) { try { op.send('QUIT'); op.close(); } catch { /* gone */ } }
    }
    if (slotWasLinked) {
      await assertBedLinks(150_000);   // the slot, X3, the leaf; X3 answers
      await authServAnswers(60_000);
    }
  }, 300_000);

  /** Wait until AuthServ answers a message from a plain client on the hub. */
  async function authServAnswers(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const c = await createClientOnServer(PRIMARY_SERVER);
    try {
      c.register(uniqueNick('rfas'));
      await c.waitForNumeric('001', 20_000);
      while (Date.now() < deadline) {
        c.clearRawBuffer();
        c.send(`PRIVMSG AuthServ :rf${uniqueId()}`);
        try {
          await c.waitForLine(/^:AuthServ!\S* NOTICE /i, 3000);
          return;
        } catch { /* not yet */ }
      }
      throw new Error(`AuthServ did not answer within ${timeoutMs} ms after the slot relinked`);
    } finally {
      try { c.send('QUIT'); c.close(); } catch { /* gone */ }
    }
  }

  it('SET RENAME FALSE withdraws both caps', async () => {
    await setAndCheck(opHub, 'RENAME', 'TRUE');
    await setAndCheck(opHub, 'RENAME_CONSENT', 'TRUE');
    const holder = track(await registered(PRIMARY_SERVER, 'rfh', [RENAME_CAP]));

    const from = holder.allParsedLines.length;
    await setFeature(opHub, 'RENAME', 'FALSE');

    const deleted = new Set<string>();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(deleted.has(RENAME_CAP) && deleted.has(RELOCATE_CAP))) {
      for (const m of holder.allParsedLines.slice(from)) {
        if (m.command === 'CAP' && m.params[1]?.toUpperCase() === 'DEL') {
          for (const cap of (m.trailing ?? m.params[2] ?? '').split(' ')) if (cap) deleted.add(cap);
        }
      }
      await sleep(100);
    }
    expect([...deleted].sort(), 'CAP DEL names after SET RENAME FALSE').toEqual(
      expect.arrayContaining([RENAME_CAP, RELOCATE_CAP]),
    );

    const caps = await hubCapLs();
    expect(caps.has(RENAME_CAP), `a new client's CAP LS lists ${RENAME_CAP}`).toBe(false);
    expect(caps.has(RELOCATE_CAP), `a new client's CAP LS lists ${RELOCATE_CAP}`).toBe(false);
  }, 60_000);

  it("a chanop's RENAME is refused while RENAME is off", async () => {
    await setAndCheck(opHub, 'RENAME', 'FALSE');
    const chan = uniqueChannel('rfoff');
    const op = track(await registered(PRIMARY_SERVER, 'rfo', ['standard-replies']));
    op.send(`JOIN ${chan}`);
    await op.waitForParsedLine((m) => m.command === 'JOIN' && m.params[0]?.toLowerCase() === chan.toLowerCase(), 10_000);
    await expectSlotGone();

    op.clearRawBuffer();
    op.send(`RENAME ${chan} ${chan}-new :rename while off`);
    const reply = await op.waitForParsedLine(
      (m) => m.command === 'FAIL' || m.command === 'RENAME' || m.command === 'PART',
      10_000,
    );
    expect(reply.raw).toMatch(
      new RegExp(` FAIL RENAME CANNOT_RENAME ${reEscape(chan)} :${reEscape(DISABLED)}$`, 'i'),
    );
    expect(await namesOf(op, chan), `${chan} still holds its chanop`).toContain(nickOf(op).toLowerCase());
  }, 60_000);

  it.skipIf(!leafUp)('a rename from a server with RENAME on still applies here', async () => {
    if (!opLeaf) throw new Error('no oper on the leaf');
    await setAndCheck(opHub, 'RENAME', 'FALSE');
    // Classic rename on the issuing server, so every member is moved (in
    // relocation mode only the issuer would be).
    await setAndCheck(opLeaf, 'RENAME', 'TRUE');
    await setAndCheck(opLeaf, 'RENAME_CONSENT', 'FALSE');

    const e = uniqueChannel('rfe');
    const f = `${e}-f`;
    const issuer = track(await registered(SECONDARY_SERVER, 'rfi', [RENAME_CAP, 'standard-replies']));
    issuer.send(`JOIN ${e}`);
    await issuer.waitForParsedLine((m) => m.command === 'JOIN' && m.params[0]?.toLowerCase() === e.toLowerCase(), 10_000);
    await sleep(1000); // the channel reaches the hub before the member joins

    // RENAME off on the hub: draft/channel-rename is not offered there, so
    // the member gets the PART/JOIN form.
    const member = track(await registered(PRIMARY_SERVER, 'rfm', []));
    const memberNick = nickOf(member);
    member.send(`JOIN ${e}`);
    await member.waitForParsedLine((m) => m.command === 'JOIN' && m.params[0]?.toLowerCase() === e.toLowerCase(), 10_000);
    await issuer.waitForParsedLine(
      (m) => m.command === 'JOIN' && m.source?.nick?.toLowerCase() === memberNick.toLowerCase(),
      10_000,
    );
    await expectSlotGone();

    member.clearRawBuffer();
    issuer.clearRawBuffer();
    issuer.send(`RENAME ${e} ${f} :renamed on the leaf`);
    const answer = await issuer.waitForParsedLine(
      (m) => (m.command === 'RENAME' && m.params[0]?.toLowerCase() === e.toLowerCase()) || m.command === 'FAIL',
      15_000,
    );
    expect(answer.command, `the leaf's RENAME: ${answer.raw}`).toBe('RENAME');

    const part = await member.waitForParsedLine(
      (m) => m.command === 'PART' && m.params[0]?.toLowerCase() === e.toLowerCase()
        && m.source?.nick?.toLowerCase() === memberNick.toLowerCase(),
      10_000,
    );
    expect(part.raw).toBeTruthy();
    const join = await member.waitForParsedLine(
      (m) => m.command === 'JOIN' && m.params[0]?.toLowerCase() === f.toLowerCase()
        && m.source?.nick?.toLowerCase() === memberNick.toLowerCase(),
      10_000,
    );
    expect(join.raw).toBeTruthy();
    expect(await namesOf(member, f), `${f}'s NAMES on the hub`).toContain(memberNick.toLowerCase());
  }, 90_000);

  it('relocation is offered only with both flags', async () => {
    await setAndCheck(opHub, 'RENAME', 'TRUE');
    await setAndCheck(opHub, 'RENAME_CONSENT', 'FALSE');
    let caps = await hubCapLs();
    expect(caps.has(RENAME_CAP), 'RENAME TRUE, RENAME_CONSENT FALSE: rename cap').toBe(true);
    expect(caps.has(RELOCATE_CAP), 'RENAME TRUE, RENAME_CONSENT FALSE: relocate cap').toBe(false);

    await setAndCheck(opHub, 'RENAME', 'FALSE');
    await setAndCheck(opHub, 'RENAME_CONSENT', 'TRUE');
    caps = await hubCapLs();
    expect(caps.has(RENAME_CAP), 'RENAME FALSE, RENAME_CONSENT TRUE: rename cap').toBe(false);
    expect(caps.has(RELOCATE_CAP), 'RENAME FALSE, RENAME_CONSENT TRUE: relocate cap').toBe(false);

    // and both, with both on (the bed's values)
    await setAndCheck(opHub, 'RENAME', 'TRUE');
    caps = await hubCapLs();
    expect(caps.has(RENAME_CAP), 'both TRUE: rename cap').toBe(true);
    expect(caps.has(RELOCATE_CAP), 'both TRUE: relocate cap').toBe(true);
  }, 60_000);

  it('the old name still works and says so', async () => {
    await setAndCheck(opHub, 'RENAME', 'TRUE');
    opHub.clearRawBuffer();
    await setFeature(opHub, 'CAP_draft_channel_rename', 'FALSE');
    const said = await opHub.waitForLine(/Feature deprecated, use RENAME/, 10_000);
    expect(said).toMatch(/ 493 \S+ CAP_draft_channel_rename :Feature deprecated, use RENAME/);
    expect(await getFeature(opHub, 'RENAME')).toBe('FALSE');
  }, 30_000);
});
