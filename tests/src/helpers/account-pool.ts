/**
 * Account Pool Manager
 *
 * Pre-creates and manages a pool of test accounts for fast checkout.
 * Eliminates the 15-20s per-account registration overhead by reusing
 * pre-registered accounts across test runs.
 *
 * Pool accounts persist in X3/Keycloak across test runs. On initialization,
 * the pool checks which accounts exist and only creates missing ones.
 *
 * Usage:
 *   // Get an account (pool or fresh fallback)
 *   const { account, password, fromPool } = await getTestAccount();
 *
 *   // Return to pool when done
 *   releaseTestAccount(account);
 *
 *   // Force fresh account (for duplicate registration tests)
 *   const fresh = await getTestAccount({ requireFresh: true });
 */

import { createX3Client, type X3Client } from './x3-client.js';
import { createRawSocketClient, RawSocketClient } from './ircv3-client.js';

export interface PoolAccount {
  account: string;
  password: string;
  email: string;
  inUse: boolean;
  verified: boolean;  // True if AUTH succeeded with expected password
}

class AccountPool {
  private static instance: AccountPool | null = null;
  private accounts: Map<string, PoolAccount> = new Map();
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  // Pool configuration
  private readonly POOL_SIZE = 10;
  private readonly POOL_PREFIX = 'pool';
  private readonly POOL_PASSWORD_BASE = 'poolpass';
  private readonly POOL_EMAIL_DOMAIN = 'pool.test';

  private constructor() {}

  static getInstance(): AccountPool {
    if (!AccountPool.instance) {
      AccountPool.instance = new AccountPool();
    }
    return AccountPool.instance;
  }

  /**
   * Initialize the account pool.
   * Checks which accounts exist and creates missing ones.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this._doInitialize();
    await this.initPromise;
    this.initialized = true;
  }

  private async _doInitialize(): Promise<void> {
    console.log(`[AccountPool] Initializing pool of ${this.POOL_SIZE} accounts...`);
    const startTime = Date.now();

    // Generate all account specs
    for (let i = 0; i < this.POOL_SIZE; i++) {
      const num = i.toString().padStart(2, '0');
      const account = `${this.POOL_PREFIX}${num}`;
      this.accounts.set(account, {
        account,
        password: `${this.POOL_PASSWORD_BASE}${num}`,
        email: `${account}@${this.POOL_EMAIL_DOMAIN}`,
        inUse: false,
        verified: false,
      });
    }

    // Check which accounts already exist and verify passwords
    const { working, broken, missing } = await this.checkExistingAccounts();
    if (working.size === this.POOL_SIZE) {
      console.log(`[AccountPool] All ${working.size} accounts ready`);
    } else {
      console.log(`[AccountPool] Status: ${working.size} ready, ${missing.size} to create, ${broken.size} unusable`);
    }

    // Mark working accounts as verified
    for (const account of working) {
      const spec = this.accounts.get(account);
      if (spec) spec.verified = true;
    }

    // Create missing accounts
    const missingSpecs = Array.from(this.accounts.values())
      .filter(a => missing.has(a.account));

    if (missingSpecs.length > 0) {
      console.log(`[AccountPool] Creating ${missingSpecs.length} missing accounts...`);
      await this.createAccounts(missingSpecs);
    }

    // Handle broken accounts (exist but wrong password) - skip them for now
    // They'll be excluded from checkout since verified=false
    if (broken.size > 0) {
      console.log(`[AccountPool] Warning: ${broken.size} accounts unusable (wrong password or other issue)`);
      console.log(`[AccountPool] To recreate them: npm run cleanup -- --include-pool`);
    }

    const elapsed = Date.now() - startTime;
    const stats = this.getStats();
    console.log(`[AccountPool] Initialized in ${elapsed}ms - ${stats.available} accounts available for tests`);
  }

  /**
   * Check which pool accounts already exist in X3 and verify passwords.
   * Returns three sets:
   * - working: AUTH succeeds with expected password
   * - broken: Account exists but password doesn't match
   * - missing: Account doesn't exist
   *
   * NOTE: We must reconnect for each account because X3 rejects AUTH
   * when already authenticated (returns "already authed" without checking
   * credentials). A single connection can only verify one account.
   */
  private async checkExistingAccounts(): Promise<{
    working: Set<string>;
    broken: Set<string>;
    missing: Set<string>;
  }> {
    const working = new Set<string>();
    const broken = new Set<string>();
    const missing = new Set<string>();

    for (const [account, spec] of this.accounts) {
      let client: X3Client | null = null;
      try {
        // Fresh connection for each account - X3 won't re-auth an already-authed user
        client = await createX3Client(`chk${account.slice(-2)}`);

        // Use longer timeout - Keycloak async auth can take 2-3s even for non-existent users
        let result = await client.auth(account, spec.password, 5000);

        // Retry with even longer timeout if first attempt fails (no response)
        if (!result.error && result.lines.length === 0) {
          result = await client.auth(account, spec.password, 8000);
        }

        if (result.success) {
          // AUTH succeeded - account exists with correct password
          working.add(account);
        } else if (result.lines.length === 0) {
          // No response after retry - likely account doesn't exist and X3 response was lost
          // due to client disconnecting during Keycloak async. Treat as missing.
          console.log(`[AccountPool] ${account}: No AUTH response (will recreate)`);
          missing.add(account);
        } else {
          // Got a response - check if account doesn't exist
          const responseText = result.lines.join(' ').toLowerCase();
          // Check for messages indicating account doesn't exist
          // X3 sends "Could not find your account" when KC_FORBIDDEN and handle not in local DB
          // Also check for Keycloak errors about non-existent users
          const accountMissing = responseText.includes('not registered') ||
                                 responseText.includes('no such account') ||
                                 responseText.includes("don't recognize") ||
                                 responseText.includes('does not exist') ||
                                 responseText.includes('could not find') ||
                                 responseText.includes('user not found') ||
                                 // Keycloak auth failure for non-existent user looks like credentials error
                                 (responseText.includes('keycloak') && responseText.includes('invalid credentials'));
          if (accountMissing) {
            missing.add(account);
          } else {
            // Account exists but has some issue (wrong password, not activated, etc.)
            console.warn(`[AccountPool] ${account}: ${result.lines[0]?.substring(0, 80)}`);
            broken.add(account);
          }
        }
      } catch (error) {
        console.warn(`[AccountPool] Error checking ${account}:`, error);
        broken.add(account);
      } finally {
        if (client) {
          client.send('QUIT');
          client.close();
        }
      }

      // Small delay between connections to avoid overwhelming the server
      await new Promise(r => setTimeout(r, 100));
    }

    return { working, broken, missing };
  }

  /**
   * Create missing pool accounts.
   * Uses fire-and-forget registration with cookie appearance as success signal.
   * This avoids depending on serviceCmd timeouts when X3 is under load.
   */
  private async createAccounts(accounts: PoolAccount[]): Promise<void> {
    for (const spec of accounts) {
      let client: X3Client | null = null;
      try {
        client = await createX3Client(`reg${spec.account.slice(-2)}`);

        // Fire-and-forget registration - don't wait for NOTICE response
        await client.registerAccountFireAndForget(spec.account, spec.password, spec.email);

        // Wait for cookie to appear (proves registration succeeded)
        // Use longer timeout (30s) to handle Keycloak backlog
        const cookie = await client.getCookie(spec.account, undefined, 30000);

        if (!cookie) {
          console.warn(`[AccountPool] No cookie received for ${spec.account} - registration may have failed`);
          continue;
        }

        // Activate with the cookie
        const activateResult = await client.activateAccount(spec.account, cookie, spec.password);

        if (activateResult.success) {
          console.log(`[AccountPool] Created ${spec.account}`);
          // Mark as verified in the pool
          const poolSpec = this.accounts.get(spec.account);
          if (poolSpec) poolSpec.verified = true;
        } else {
          console.warn(`[AccountPool] Failed to activate ${spec.account}: ${activateResult.error}`);
        }
      } catch (error) {
        console.warn(`[AccountPool] Error creating ${spec.account}:`, error);
      } finally {
        if (client) {
          client.send('QUIT');
          client.close();
        }
      }
    }
  }

  /**
   * Checkout an available account from the pool.
   * Only returns verified accounts (AUTH succeeded with expected password).
   * Returns null if no accounts available (caller should create fresh).
   */
  checkout(): PoolAccount | null {
    for (const spec of this.accounts.values()) {
      if (!spec.inUse && spec.verified) {
        spec.inUse = true;
        return { ...spec }; // Return copy to prevent modification
      }
    }
    return null;
  }

  /**
   * Return an account to the pool.
   */
  checkin(account: string): void {
    const spec = this.accounts.get(account);
    if (spec) {
      spec.inUse = false;
    }
  }

  /**
   * Get pool statistics.
   */
  getStats(): { total: number; verified: number; available: number; inUse: number; broken: number } {
    let verified = 0;
    let available = 0;
    let inUse = 0;
    for (const spec of this.accounts.values()) {
      if (spec.verified) {
        verified++;
        if (spec.inUse) inUse++;
        else available++;
      }
    }
    return {
      total: this.accounts.size,
      verified,
      available,
      inUse,
      broken: this.accounts.size - verified
    };
  }

  /**
   * Check if pool is initialized.
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Reset pool state (for testing).
   */
  reset(): void {
    this.accounts.clear();
    this.initialized = false;
    this.initPromise = null;
  }
}

// Singleton instance
export const accountPool = AccountPool.getInstance();

// Convenience exports
export async function initializeAccountPool(): Promise<void> {
  return accountPool.initialize();
}

export function checkoutPoolAccount(): PoolAccount | null {
  return accountPool.checkout();
}

export function checkinPoolAccount(account: string): void {
  accountPool.checkin(account);
}

export function getPoolStats() {
  return accountPool.getStats();
}

export function isPoolInitialized(): boolean {
  return accountPool.isInitialized();
}

/* ----------------------------------------------------------------
 * Pool-level metadata cleanup
 *
 * Some bouncer tests assume a pool account starts with no
 * `bouncer/hold` preference set.  But every test that calls
 * `bouncerEnableHold` writes that key, and the metadata persists in
 * LMDB across pool checkin/checkout.  Without explicit cleanup, the
 * NEXT test that checks out the same account sees the residual
 * preference — which silently invalidates assertions about "default"
 * source.
 *
 * Fix: wipe `bouncer/hold` (and `bouncer/away`, etc. as needed) for a
 * pool account at checkout time, before getTestAccount returns it.
 * The wipe goes through a long-lived oper client that we keep around
 * for the lifetime of the test process — set up lazily on first
 * checkout that needs cleanup.
 *
 * The wipe uses `METADATA *<account> SET <key>` (no value = delete),
 * an oper-targeted account form that writes directly to LMDB and
 * works for offline accounts too (m_metadata.c around line 652).
 * --------------------------------------------------------------- */

const POOL_CLEANUP_KEYS = ['draft/persistence/hold'] as const;

let poolCleanupClient: RawSocketClient | null = null;
let poolCleanupPromise: Promise<RawSocketClient> | null = null;

async function getPoolCleanupClient(): Promise<RawSocketClient> {
  if (poolCleanupClient) return poolCleanupClient;
  if (poolCleanupPromise) return poolCleanupPromise;

  // Avoid the static import + circular-dep cost by lazy-resolving
  // IRC_OPER from the same helpers barrel.  IRC_OPER constants come
  // from x3-client.ts and don't depend on this file.
  const { IRC_OPER } = await import('./x3-client.js');

  poolCleanupPromise = (async () => {
    const c = await createRawSocketClient();
    try {
      await c.capLs();
      // METADATA is a CAP-gated command (draft/metadata-2).  Without
      // requesting the cap, the server rejects METADATA as "Unknown
      // command" (421).  capReq before capEnd negotiates it for the
      // session.
      await c.capReq(['batch', 'draft/metadata-2']);
      c.capEnd();
      const nick = `poolcln${Math.random().toString(36).slice(2, 7)}`;
      c.register(nick);
      await c.waitForNumeric('001', 5000);
      // Settle so the welcome NOTICE bursts don't race the OPER ack.
      await new Promise(r => setTimeout(r, 500));
      c.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
      await c.waitForNumeric('381', 5000); // RPL_YOUREOPER
      poolCleanupClient = c;
      return c;
    } catch (err) {
      // If oper-up failed we can't do cleanup; null the client so a
      // future call can retry, but propagate the error to the
      // caller of getPoolCleanupClient so they can decide whether
      // to fail or skip.
      try { c.close(); } catch { /* ignore */ }
      poolCleanupClient = null;
      poolCleanupPromise = null;
      throw err;
    }
  })();

  return poolCleanupPromise;
}

/**
 * Wipe bouncer/* metadata for a pool account.  Idempotent.
 *
 * Best-effort: if the oper-cleanup client can't be brought up
 * (e.g., test environment doesn't have oper creds), this resolves
 * with a warning but doesn't fail — tests then run with whatever
 * residual state the account has, same as before this helper
 * existed.
 */
export async function wipePoolAccountMetadata(account: string): Promise<void> {
  let client: RawSocketClient;
  try {
    client = await getPoolCleanupClient();
  } catch (err) {
    // First-time setup failed — log once and bail.
    console.warn(`[AccountPool] cleanup oper client unavailable; skipping wipe for ${account}: ${err}`);
    return;
  }
  // Send the deletes.  No-value-after-key form → delete.
  for (const key of POOL_CLEANUP_KEYS) {
    client.send(`METADATA *${account} SET ${key}`);
  }
  await killHeldSessions(client, account);
  // Brief settle so the operations land before getTestAccount returns
  // and the next test connects with this account.
  await new Promise(r => setTimeout(r, 100));
}

/**
 * Destroy the account's held bouncer session(s), if any.
 *
 * A pool account keeps its bouncer session across QUIT, and every
 * test that borrows the account adds its unique channels to that
 * session.  Nothing parted them, so after enough runs a checkout
 * revived onto a 50-channel session, every JOIN answered 405 "too
 * many channels", and the suite failed on missing echoes (2026-09-06,
 * pool01: 50 channels from the redaction/replay suites).  The oper
 * KILL of the held ghost is the whole-session teardown by design
 * (bouncer invariant 6), which is exactly the reset a checkout wants;
 * the oper-scoped session kill was never built as a command.
 *
 * The account is checked out exclusively, so anything WHO finds on it
 * here is a leftover ghost from an earlier test, never a live client
 * of the caller.
 */
async function killHeldSessions(client: RawSocketClient, account: string): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const start = client.allLines.length;
    client.send(`WHO ${account} a%na`);
    try {
      await client.waitForNumeric('315', 5000);
    } catch {
      return; // WHO did not complete; leave the session alone
    }
    const nicks = client.allLines.slice(start)
      .map(l => l.split(' '))
      .filter(p => p[1] === '354' && p[4] === account)
      .map(p => p[3]);
    if (nicks.length === 0) return;
    for (const nick of nicks) {
      client.send(`KILL ${nick} :pool account checkout`);
    }
    await new Promise(r => setTimeout(r, 300));
  }
}

/** Test-only: tear down the cleanup client (e.g. in a global teardown). */
export function closePoolCleanupClient(): void {
  if (poolCleanupClient) {
    try { poolCleanupClient.close(); } catch { /* ignore */ }
    poolCleanupClient = null;
  }
  poolCleanupPromise = null;
}
