/**
 * WEBIRC on the bed. Every prod server has WebIRC blocks; the bed's hub has one
 * (host *@<the address the hub sees for a test client>, password
 * "webirc-bed-only", description "bed WEBIRC"). A gateway client sends WEBIRC
 * before NICK/USER and the hub then shows the address it was handed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createRawSocketClient, RawSocketClient, uniqueId, IRC_OPER,
} from './helpers/index.js';

const PASS = 'webirc-bed-only';
const clients: RawSocketClient[] = [];

afterEach(() => {
  for (const c of clients.splice(0)) c.close();
});

async function operClient(): Promise<RawSocketClient> {
  const c = await createRawSocketClient();
  clients.push(c);
  c.register(`wiop${uniqueId().slice(0, 6)}`);
  await c.waitForNumeric('001');
  c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  await c.waitForNumeric('381', 20000);
  return c;
}

/** Connect on the plain port, send WEBIRC first, then register. */
async function gatewayClient(line: string, nick: string): Promise<RawSocketClient> {
  const c = await createRawSocketClient();
  clients.push(c);
  c.send(line);
  c.register(nick);
  return c;
}

async function whois(oper: RawSocketClient, nick: string): Promise<string[]> {
  oper.clearRawBuffer();
  oper.send(`WHOIS ${nick}`);
  return oper.collectLines(/^:\S+ (311|312|313|317|319|325|330|338|378|671) /, /^:\S+ (318|401) /, 10000);
}

describe('WEBIRC', () => {
  for (const [label, host, ip] of [
    ['IPv4', 'webirc-v4.example', '198.51.100.7'],
    ['IPv6', 'webirc-v6.example', '2001:db8::7'],
  ] as const) {
    it(`an ${label} gateway client shows the address it was given`, async () => {
      const oper = await operClient();
      const nick = `wi${label === 'IPv4' ? '4' : '6'}${uniqueId().slice(0, 6)}`;
      const gw = await gatewayClient(`WEBIRC ${PASS} gateway ${host} ${ip}`, nick);
      await gw.waitForNumeric('001');
      const lines = await whois(oper, nick);
      expect(lines.find(l => / 338 /.test(l) && l.includes(ip)), lines.join('\n')).toBeTruthy();
      expect(lines.find(l => l.includes('bed WEBIRC')), lines.join('\n')).toBeTruthy();
    });
  }

  it('a wrong password is refused: the gateway address is not applied', async () => {
    // The bed's IAuth asks for WEBIRC lines (policy w), so the hub does not
    // close a refused WEBIRC with "WEBIRC Password invalid for your host": it
    // hands the line to IAuth as untrusted and keeps the client on the
    // gateway's own address (m_webirc.c webirc_unmatched()). Either outcome
    // refuses the address, and that is what is asserted.
    const oper = await operClient();
    const nick = `wibad${uniqueId().slice(0, 5)}`;
    const gw = await gatewayClient('WEBIRC wrong gateway webirc-v4.example 198.51.100.7', nick);
    const first = await Promise.race([
      gw.waitForLine(/^ERROR .*WEBIRC Password invalid for your host/, 15000).then(() => 'error'),
      gw.waitForNumeric('001', 15000).then(() => 'welcome'),
    ]);
    if (first === 'error') return;
    const lines = await whois(oper, nick);
    const all = lines.join('\n');
    expect(all).not.toContain('198.51.100.7');
    expect(all).not.toContain('bed WEBIRC');
    expect(all).toContain(' 172.29.0.1 ');
  });
});
