/**
 * The bed realm's Keycloak event listener that sends the ircds their
 * webhooks (`webhook-events`), switched off for the few requests a test
 * must keep from the servers -- a user deleted and made again under the
 * same name, so a session of the old Keycloak id outlives it (the ircd
 * cannot be told to refuse a webhook at run time: its secret lives in the
 * SASL config block). An interim tool (W3 12c-2b review, concern 3): every
 * file that uses it calls ensureWebhookListener() in beforeAll and
 * afterAll, so a run that died inside the window heals the realm, and a
 * failed restore is reported loudly, never swallowed.
 *
 * Check by hand: GET /admin/realms/testnet/events/config lists
 * "webhook-events" in eventsListeners.
 */
import { getKeycloakAdminToken } from './keycloak-sync.js';

const KC = process.env.KEYCLOAK_URL || 'http://localhost:8080';
const REALM = 'testnet';
const LISTENER = 'webhook-events';

async function eventsConfig(token: string): Promise<Record<string, unknown> & { eventsListeners?: string[] }> {
  const res = await fetch(`${KC}/admin/realms/${REALM}/events/config`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET events/config: ${res.status} ${await res.text()}`);
  return res.json();
}

async function putEventsConfig(token: string, cfg: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${KC}/admin/realms/${REALM}/events/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  });
  if (!res.ok) throw new Error(`PUT events/config: ${res.status} ${await res.text()}`);
}

/**
 * Make sure the realm lists the webhook listener (idempotent: nothing is
 * written when it is there). Returns whether it is there afterwards; a
 * failure is printed loudly.
 */
export async function ensureWebhookListener(): Promise<boolean> {
  try {
    const token = await getKeycloakAdminToken();
    const cfg = await eventsConfig(token);
    const listeners = cfg.eventsListeners ?? [];
    if (listeners.includes(LISTENER)) return true;
    await putEventsConfig(token, { ...cfg, eventsListeners: [...listeners, LISTENER] });
    const after = await eventsConfig(token);
    if ((after.eventsListeners ?? []).includes(LISTENER)) {
      console.warn(`[keycloak-listener] "${LISTENER}" was MISSING from realm ${REALM}; restored`);
      return true;
    }
    throw new Error(`still missing after PUT: ${JSON.stringify(after.eventsListeners)}`);
  } catch (err) {
    console.error(`[keycloak-listener] !!! could not restore "${LISTENER}" on realm ${REALM}: `
      + `${(err as Error).message} -- the ircds get NO Keycloak webhooks until it is back `
      + `(check: GET /admin/realms/${REALM}/events/config)`);
    return false;
  }
}

/**
 * Run `during` with the webhook listener off -- keep it to the requests
 * that must not reach the servers (a DELETE and a POST) -- and put the
 * listener back afterwards, whatever happens.
 */
export async function withoutWebhookListener<T>(during: () => Promise<T>): Promise<T> {
  const token = await getKeycloakAdminToken();
  const cfg = await eventsConfig(token);
  await putEventsConfig(token, {
    ...cfg, eventsListeners: (cfg.eventsListeners ?? []).filter(l => l !== LISTENER),
  });
  try {
    return await during();
  } finally {
    if (!(await ensureWebhookListener()))
      throw new Error(`the Keycloak webhook listener "${LISTENER}" could not be restored`);
  }
}
