/**
 * The multi profile runs the fork tip.
 *
 * Needs `scripts/dc.sh -l --profile multi up -d`.  Skipped (visibly) while
 * hub2 is not reachable.  hub2 and leaf2-5 build from ./nefarious, the same
 * tree as hub1 and leaf1, so every server must report the same build and
 * hub1's LINKS must show the tree in TOPOLOGY.
 */
import { describe, it, expect } from 'vitest';
import { SERVERS, SERVER_NAMES, TOPOLOGY, isServerAvailable } from './helpers/multiserver.js';
import { createClientOnServer } from './helpers/ircv3-client.js';
import { createIrcOper, connectClient } from './helpers/s2s-wire.js';

// describe.skipIf is evaluated at module load: decide with top-level await.
const multiAvailable = await isServerAvailable('hub2');

if (!multiAvailable) {
  console.log('\nhub2 not available - multi-profile tests will be SKIPPED');
  console.log('   To run them: scripts/dc.sh -l --profile multi up -d\n');
}

const names = Object.keys(SERVERS);

/** The 351 reply's version token (first parameter after the nick). */
async function versionOf(key: string): Promise<string> {
  const client = await createClientOnServer(SERVERS[key]);
  try {
    await client.capLs();
    client.capEnd();
    client.register(`mp${key}${Math.random().toString(36).slice(2, 6)}`);
    await client.waitForNumeric('001', 15000);
    client.send('VERSION');
    const reply = await client.waitForNumeric('351', 15000);
    return reply.params[1];
  } finally {
    try { client.close(); } catch { /* ignore */ }
  }
}

describe.skipIf(!multiAvailable)('multi profile', () => {
  it('every server registers', async () => {
    for (const key of names) {
      const client = await connectClient(SERVERS[key], 'mpreg', []);
      try {
        expect(client.allLines.some((l) => / 001 /.test(l)), key).toBe(true);
      } finally {
        try { client.close(); } catch { /* ignore */ }
      }
    }
  }, 120_000);

  it('every server runs the same build', async () => {
    const hub1 = await versionOf('hub1');
    expect(hub1).toMatch(/\S/);
    for (const key of names) {
      expect(await versionOf(key), key).toBe(hub1);
    }
  }, 120_000);

  it('the tree matches TOPOLOGY', async () => {
    const oper = await createIrcOper(SERVERS.hub1);
    try {
      oper.send('LINKS');
      await oper.waitForNumeric('365', 15000);
      // 364: :<server> 364 <nick> <link server> <uplink server> :<hops> <info>
      const rows = new Map<string, string>();
      for (const line of oper.allLines) {
        const m = / 364 \S+ (\S+) (\S+) :/.exec(line);
        if (m) rows.set(m[1].toLowerCase(), m[2].toLowerCase());
      }
      for (const key of names) {
        const uplink = TOPOLOGY[key].uplink;
        if (uplink === null) continue;
        expect(rows.get(SERVER_NAMES[key]), key).toBe(
          SERVER_NAMES[uplink],
        );
      }
    } finally {
      try { oper.close(); } catch { /* ignore */ }
    }
  }, 60_000);
});
