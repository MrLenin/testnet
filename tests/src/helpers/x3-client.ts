/**
 * X3 Services Client Helper
 *
 * Provides utilities for testing X3 IRC services (AuthServ, ChanServ, OpServ).
 *
 * X3 Communication Pattern:
 *   Client → Service:  PRIVMSG <Service> :<command>
 *   Service → Client:  NOTICE <nick> :<response>
 *
 * IMPORTANT - Name Resolution:
 *   X3 interprets names as NICKS by default. To specify an ACCOUNT name,
 *   prefix with '*'. Example: ADDUSER #chan *accountname 200
 *   Methods in this class handle this automatically where appropriate.
 *
 * Access Level System:
 *   1-99:   Peon/Voice - Basic channel access
 *   100-199: HalfOp - Limited moderation
 *   200-299: Operator - Full channel moderation
 *   300-399: Manager - User management
 *   400-499: Co-Owner - Most settings
 *   500+:    Owner - Full control
 */

/**
 * Service nicknames.
 *
 * These are CONFIGURABLE in x3.conf and are NOT the conventional names: the
 * entrypoint defaults ChanServ to "X3" and OpServ to "O3" (see
 * x3/docker/dockerentrypoint.sh X3_CHANSERV_NICK / X3_OPSERV_NICK /
 * X3_NICKSERV_NICK). Read the same variables with the same defaults so the
 * helpers follow whatever the deployment is actually running -- messaging a
 * nick that does not exist produces no error, just a silent 401 and a helper
 * that can only ever hit its timeout.
 */
export const CHANSERV_NICK = process.env.X3_CHANSERV_NICK || 'X3';
export const OPSERV_NICK = process.env.X3_OPSERV_NICK || 'O3';
export const NICKSERV_NICK = process.env.X3_NICKSERV_NICK || 'AuthServ';


import { RawSocketClient, createRawSocketClient, PRIMARY_SERVER, IRCMessage, isFromService, type ServerConfig } from './ircv3-client.js';
import { uniqueId, retryAsync, waitForCondition } from './cap-bundles.js';
import { checkoutPoolAccount, checkinPoolAccount, isPoolInitialized, wipePoolAccountMetadata, type PoolAccount } from './account-pool.js';
import { authenticateSaslPlain } from './sasl.js';
import { exec } from 'child_process';
import { promisify } from 'util';

/**
 * Get the nick of the global CookieObserver if it exists.
 * Accesses via globalThis to avoid circular dependency.
 */
function getGlobalObserverNick(): string | null {
  return (globalThis as any).__cookieObserver?.nick || null;
}

const execAsync = promisify(exec);

/**
 * X3 Admin account credentials (created by x3-admin-init on first startup).
 * First oper to register gets olevel 1000.
 */
export const X3_ADMIN = {
  account: process.env.X3_ADMIN || 'testadmin',
  password: process.env.X3_ADMIN_PASS || 'testadmin123',
};

/**
 * IRC Oper credentials (from ircd.conf).
 */
export const IRC_OPER = {
  name: process.env.OPER_NAME || 'oper',
  password: process.env.OPER_PASS || 'shmoo',
};

/**
 * Access levels for ChanServ.
 */
export const ACCESS_LEVELS = {
  PEON: 1,
  VOICE: 100,
  HALFOP: 150,
  OP: 200,
  MANAGER: 300,
  COOWNER: 400,
  OWNER: 500,
} as const;

/**
 * Service response from X3.
 */
export interface ServiceResponse {
  /** Lines received from the service */
  lines: string[];
  /** Whether the command appeared successful */
  success: boolean;
  /** Error message if any */
  error?: string;
}

/**
 * X3-aware IRC client with service command helpers.
 */
export class X3Client extends RawSocketClient {
  private serviceTimeout = 10000;

  /**
   * Send a command to a service and collect NOTICE responses.
   *
   * Uses adaptive timing:
   * - Wait up to `timeout` for the FIRST response (handles busy servers)
   * - After first response, use short timeout (500ms) for subsequent lines
   * - This prevents stale responses from previous commands bleeding in
   *
   * @param service - Service name (AuthServ, ChanServ, X3, O3, OpServ)
   * @param command - Command to send
   * @param timeout - Max time to wait for first response (default 10s)
   * @returns Array of response lines
   */
  async serviceCmd(service: string, command: string, timeout = 10000): Promise<string[]> {
    // Clear buffer of any stale messages from previous commands
    this.clearRawBuffer();

    // Send command
    this.send(`PRIVMSG ${service} :${command}`);

    // No fixed delays - waitForParsedLine sets up listener immediately
    // Any response arriving after send() will be caught by the listener

    const lines: string[] = [];
    const startTime = Date.now();

    // Reliable service matching using proper IRC parsing
    // Checks parsed source.nick instead of fragile string matching
    const isFromTargetService = (msg: IRCMessage): boolean => {
      return msg.command === 'NOTICE' && isFromService(msg, service);
    };

    // Wait for FIRST response with full timeout (server may be busy)
    // IMPORTANT: Only match service NOTICEs - don't consume server notices which waste poll attempts
    while (Date.now() - startTime < timeout) {
      try {
        const msg = await this.waitForParsedLine(
          isFromTargetService,  // Only consume NOTICEs from the target service
          Math.min(2000, timeout - (Date.now() - startTime))
        );

        lines.push(msg.raw);
        break; // Got first response, switch to fast collection
      } catch {
        // Timeout - no response yet, keep waiting until overall timeout
        console.log(`[serviceCmd] Poll timeout waiting for ${service} (${Date.now() - startTime}ms elapsed)`);
      }
    }

    // If no first response, dump diagnostic info
    if (lines.length === 0) {
      console.log(`[serviceCmd] No response from ${service} after ${timeout}ms for: ${command.substring(0, 30)}...`);
      // Dump buffer state for debugging
      const allLines = this.allLines;
      const unconsumed = this.getUnconsumedLines();
      console.log(`[serviceCmd] Buffer: ${allLines.length} total lines, ${unconsumed.length} unconsumed`);
      // Additional accumulation diagnostics
      console.log(`[serviceCmd] Consumed indices: ${(this as any).consumedIndices?.size || 'N/A'}, Listeners: ${(this as any).lineListeners?.length || 'N/A'}, Socket closed: ${(this as any).socketClosed}`);
      if (unconsumed.length > 0) {
        console.log(`[serviceCmd] Recent unconsumed:`);
        unconsumed.slice(-5).forEach((line, i) => {
          console.log(`  [${i}] ${line.substring(0, 100)}`);
        });
      }
      // Check if there ARE service responses that somehow didn't match
      const serviceLines = allLines.filter(l =>
        l.toLowerCase().includes(service.toLowerCase()) && l.includes('NOTICE')
      );
      if (serviceLines.length > 0) {
        console.log(`[serviceCmd] Found ${serviceLines.length} ${service} NOTICE lines in buffer (were they consumed?):`);
        serviceLines.slice(-3).forEach(l => console.log(`  ${l.substring(0, 100)}`));
      }
      // Show last few lines that arrived (any type) to see what's coming through
      if (allLines.length > 0) {
        console.log(`[serviceCmd] Last 3 lines received (any type):`);
        allLines.slice(-3).forEach((l, i) => console.log(`  [${allLines.length - 3 + i}] ${l.substring(0, 120)}`));
      }
      return lines;
    }

    // Collect remaining responses with short inter-message timeout
    // 500ms between messages - if no response in this window, service is done
    const interMessageTimeout = 500;
    while (Date.now() - startTime < timeout) {
      try {
        const msg = await this.waitForParsedLine(
          isFromTargetService,  // Only consume NOTICEs from the target service
          interMessageTimeout
        );

        lines.push(msg.raw);
      } catch {
        // Timeout with no response = service is done responding
        break;
      }
    }

    return lines;
  }

  /**
   * Wait for NOTICE from a specific service.
   */
  async waitForServiceNotice(service: string, pattern: RegExp, timeout = 10000): Promise<string> {
    const servicePattern = new RegExp(`${service}.*NOTICE.*${pattern.source}`, 'i');
    return this.waitForLine(servicePattern, timeout);
  }

  // ============================================================================
  // AuthServ Commands
  // ============================================================================

  /**
   * Register an account via AuthServ.
   * Requires being unauthenticated.
   * Note: If email is provided and email_enabled=1, this triggers email verification.
   * Use registerAndActivate() for automatic activation via cookie scraping.
   */
  async registerAccount(account: string, password: string, email: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(NICKSERV_NICK, `REGISTER ${account} ${password} ${email}`);
    const success = lines.some(l =>
      l.includes('has been registered') ||
      l.includes('successfully') ||
      l.includes('created') ||
      // When email verification is enabled, X3 responds with this:
      l.includes('check your email') ||
      l.includes('To activate your account')
    );
    const error = lines.find(l =>
      l.includes('already registered') ||  // Account already exists
      l.includes('unused cookie outstanding') ||  // Email already has pending registration
      l.includes('error') ||
      l.includes('denied') ||
      l.includes('invalid')
    );
    return { lines, success, error };
  }

  /**
   * Fire-and-forget registration - sends REGISTER without waiting for response.
   * Used for bulk account creation where cookie appearance is the success signal.
   * Returns immediately after sending the command.
   */
  async registerAccountFireAndForget(account: string, password: string, email: string): Promise<void> {
    this.send(`PRIVMSG AuthServ :REGISTER ${account} ${password} ${email}`);
    // Small delay to let the message be sent
    await new Promise(r => setTimeout(r, 100));
  }

  /**
   * Activate an account using a cookie.
   * For ACTIVATION cookies, password is required (verifies original registration password).
   * Uses 20s timeout because Keycloak async operations can take 10-15s.
   */
  async activateAccount(account: string, cookie: string, password: string): Promise<ServiceResponse> {
    // Keycloak async flow: token validation -> user lookup -> account update
    // This can take 10-15s, so use 20s timeout instead of default 10s
    const lines = await this.serviceCmd(NICKSERV_NICK, `COOKIE ${account} ${cookie} ${password}`, 20000);
    const success = lines.some(l =>
      l.includes('activated') ||
      l.includes('Account activated') ||
      l.includes('now authenticated') ||
      l.includes('I recognize you')
    );
    const error = lines.find(l =>
      l.includes('invalid') ||
      l.includes('incorrect') ||
      l.includes('expired') ||
      l.includes('logged in')  // Cannot use cookie when already authenticated
    );
    return { lines, success, error };
  }

  /**
   * Register and activate an account.
   * Uses CookieObserver (IRC-based) or Docker logs to capture the activation cookie.
   * @param account - Account name to register
   * @param password - Password for the account
   * @param email - Email address for the account
   * @param observerNick - Nick of the CookieObserver bot (auto-detected if not specified)
   */
  async registerAndActivate(account: string, password: string, email: string, observerNick?: string): Promise<ServiceResponse> {
    // First register
    const regResult = await this.registerAccount(account, password, email);
    if (!regResult.success) {
      console.log(`[registerAndActivate] REGISTER failed for ${account}: ${regResult.error}`);
      console.log(`[registerAndActivate] REGISTER lines: ${JSON.stringify(regResult.lines)}`);
      return regResult;
    }
    console.log(`[registerAndActivate] REGISTER succeeded for ${account}`);

    // Get the activation cookie (tries observer first, then Docker logs)
    const cookie = await this.getCookie(account, observerNick, 5000);

    if (!cookie) {
      console.log(`[registerAndActivate] No cookie found for ${account}`);
      return { lines: regResult.lines, success: false, error: 'Could not find activation cookie' };
    }

    // Activate with the cookie (requires password for ACTIVATION cookies)
    const activateResult = await this.activateAccount(account, cookie, password);
    console.log(`[registerAndActivate] COOKIE result for ${account}: success=${activateResult.success}, error=${activateResult.error}`);
    console.log(`[registerAndActivate] COOKIE lines: ${JSON.stringify(activateResult.lines)}`);

    return {
      lines: [...regResult.lines, ...activateResult.lines],
      success: activateResult.success,
      error: activateResult.error,
    };
  }

  /**
   * Get activation cookie from CookieObserver's cache.
   * Polls the in-process cache directly - no IRC messages needed.
   * @param account - Account name to get cookie for
   * @param timeout - Max time to wait for cookie to appear
   */
  async getCookieFromObserver(account: string, _observerNick?: string, timeout = 5000): Promise<string | null> {
    const startTime = Date.now();
    const pollInterval = 200;

    // Get observer from globalThis (set by cookie-observer.ts)
    const getObserver = () => (globalThis as any).__cookieObserver;

    // Log initial state for debugging
    const initialObserver = getObserver();
    console.log(`[getCookieFromObserver] Starting for ${account}, observer=${initialObserver ? initialObserver.nick : 'null'}, timeout=${timeout}ms`);

    while (Date.now() - startTime < timeout) {
      const observer = getObserver();
      if (observer) {
        const cookie = observer.getCachedCookie(account);
        if (cookie) {
          console.log(`[getCookieFromObserver] Got cookie for ${account} from cache (${Date.now() - startTime}ms)`);
          return cookie;
        }
      }
      await new Promise(r => setTimeout(r, pollInterval));
    }

    // Log final state for debugging
    const finalObserver = getObserver();
    console.log(`[getCookieFromObserver] No cookie found for ${account} after ${timeout}ms, observer=${finalObserver ? finalObserver.nick : 'null'}`);
    return null;
  }

  /**
   * Get activation cookie from Docker logs (fallback method).
   * Polls docker logs for the cookie creation message.
   */
  async getCookieFromLogs(account: string, timeout = 3000): Promise<string | null> {
    const startTime = Date.now();
    const dockerHost = process.env.DOCKER_HOST;
    const dockerCmd = dockerHost
      ? `DOCKER_HOST=${dockerHost} docker logs --tail 100 x3 2>&1`
      : `docker logs --tail 100 x3 2>&1`;

    while (Date.now() - startTime < timeout) {
      try {
        const { stdout } = await execAsync(dockerCmd);
        const pattern = new RegExp(`Created cookie type=0 for ${account}:\\s*(\\S+)`);
        const match = stdout.match(pattern);
        if (match) {
          console.log(`[getCookieFromLogs] Found cookie for ${account}`);
          return match[1].trim();
        }
      } catch {
        // Docker command failed, retry
      }
      await new Promise(r => setTimeout(r, 300));
    }

    console.log(`[getCookieFromLogs] No cookie found for ${account} after ${timeout}ms`);
    return null;
  }

  /**
   * Get activation cookie using best available method.
   * Tries CookieObserver first (IRC-based), falls back to Docker logs.
   * @param account - Account name to get cookie for
   * @param observerNick - Nick of the CookieObserver bot (auto-detected if not specified)
   * @param timeout - Max time to wait
   */
  async getCookie(account: string, observerNick?: string, timeout = 5000): Promise<string | null> {
    // Use actual observer nick if available, otherwise try default
    const actualNick = observerNick || getGlobalObserverNick() || 'CookieBot';

    // Try observer first (preferred - no Docker dependency)
    const observerCookie = await this.getCookieFromObserver(account, actualNick, timeout / 2);
    if (observerCookie) return observerCookie;

    // Fallback to Docker logs
    console.warn('[getCookie] Falling back to Docker log scraping');
    return this.getCookieFromLogs(account, timeout / 2);
  }

  /**
   * Authenticate via AuthServ.
   */
  async auth(account: string, password: string, timeout?: number): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(NICKSERV_NICK, `AUTH ${account} ${password}`, timeout);
    const success = lines.some(l =>
      l.includes('recognized') ||
      l.includes('authenticated') ||
      l.includes('logged in') ||
      l.includes('I recognize you') ||
      l.includes('already authed')  // Already authenticated from previous auth/activation
    );
    const error = lines.find(l =>
      l.includes('Incorrect password') ||  // X3's actual message
      l.includes('incorrect') ||
      l.includes('invalid') ||
      l.includes('denied') ||
      l.includes('not registered') ||
      l.includes('keycloak error') ||
      l.includes('problem')
    );
    return { lines, success, error };
  }

  /**
   * Authenticate with retry logic for race conditions with Keycloak sync.
   * Use when auth may race with account creation or backend sync.
   */
  async authWithRetry(account: string, password: string, maxRetries = 3): Promise<ServiceResponse> {
    let lastResult: ServiceResponse = { lines: [], success: false, error: 'No attempts made' };

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      if (attempt > 0) {
        await new Promise(r => setTimeout(r, 500 * attempt)); // Exponential backoff
      }
      lastResult = await this.auth(account, password);
      if (lastResult.success) return lastResult;

      // Don't retry on permanent failures
      if (lastResult.error?.includes('Incorrect password') ||
          lastResult.error?.includes('not registered')) {
        return lastResult;
      }
    }
    return lastResult;
  }

  /**
   * Check if we're currently authenticated.
   * @param timeout - Optional timeout for the ACCOUNTINFO command (default 10s)
   */
  async checkAuth(timeout?: number): Promise<{ authenticated: boolean; account?: string }> {
    const lines = await this.serviceCmd(NICKSERV_NICK, 'ACCOUNTINFO', timeout);

    // Check for explicit "not authenticated" or similar messages
    const notAuthLine = lines.find(l =>
      l.includes('not authenticated') ||
      l.includes('not logged in') ||
      l.includes('must first authenticate')
    );
    if (notAuthLine) {
      return { authenticated: false };
    }

    // Look for explicit account indication
    for (const line of lines) {
      // Match X3's "Account Information for <account>" header
      const infoMatch = line.match(/Account Information for\s+(\S+)/i);
      if (infoMatch) {
        return { authenticated: true, account: infoMatch[1] };
      }

      // Match "Account: username" or similar
      const accountMatch = line.match(/Account:\s*(\S+)/i);
      if (accountMatch && accountMatch[1].toLowerCase() !== 'information') {
        return { authenticated: true, account: accountMatch[1] };
      }

      // Match "logged in as username"
      const loggedInMatch = line.match(/logged in as\s+(\S+)/i);
      if (loggedInMatch) {
        return { authenticated: true, account: loggedInMatch[1] };
      }
    }

    // Default to not authenticated if no clear indication
    return { authenticated: false };
  }

  /**
   * Set a user setting via AuthServ SET command.
   */
  async setUserOption(setting: string, value: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(NICKSERV_NICK, `SET ${setting} ${value}`);
    const success = lines.some(l =>
      l.includes('set to') ||
      l.includes('changed') ||
      l.includes('now')
    );
    return { lines, success };
  }

  /**
   * Add a hostmask for authentication.
   */
  async addMask(mask: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(NICKSERV_NICK, `ADDMASK ${mask}`);
    const success = lines.some(l =>
      l.includes('added') ||
      l.includes('hostmask')
    );
    return { lines, success };
  }

  // ============================================================================
  // ChanServ (X3) Commands
  // ============================================================================

  /**
   * Register a channel via ChanServ.
   * Must be op in the channel and authenticated.
   *
   * X3 channel registration success is indicated by ChanServ joining the channel,
   * not by a NOTICE response.
   */
  async registerChannel(channel: string): Promise<ServiceResponse> {
    this.clearRawBuffer();
    this.send(`PRIVMSG ${CHANSERV_NICK} :REGISTER ${channel}`);

    // Small delay to let the command reach the server
    await new Promise(r => setTimeout(r, 100));

    const lines: string[] = [];
    let success = false;
    let error: string | undefined;
    const startTime = Date.now();
    const timeout = 15000; // Increased timeout for slow Keycloak sync

    // Watch for ChanServ joining (success) or ChanServ NOTICE with error
    // IMPORTANT: Only match ChanServ notices, not AuthServ or other services
    while (Date.now() - startTime < timeout) {
      try {
        const line = await this.waitForLine(
          new RegExp(`${CHANSERV_NICK}.*(JOIN|NOTICE)`, 'i'),
          Math.min(3000, timeout - (Date.now() - startTime))
        );

        // Success: ChanServ joins the channel
        if (line.includes(CHANSERV_NICK) && line.includes('JOIN')) {
          success = true;
          lines.push(line);
          break;
        }

        // ChanServ NOTICE response (may be success or error)
        if (line.includes(CHANSERV_NICK) && line.includes('NOTICE')) {
          lines.push(line);

          // Check for success messages
          if (line.toLowerCase().includes('registered') ||
              line.toLowerCase().includes('now own') ||
              line.toLowerCase().includes('successfully')) {
            success = true;
            break;
          }

          // Check for specific error messages
          const lowerLine = line.toLowerCase();
          if (lowerLine.includes('already registered') ||
              lowerLine.includes('registered to someone') ||
              lowerLine.includes('must be opped') ||
              lowerLine.includes('must be authenticated') ||
              lowerLine.includes('not authenticated') ||
              lowerLine.includes('you must first authenticate') ||
              lowerLine.includes('access denied') ||
              lowerLine.includes('not op in')) {
            error = line;
            break;
          }
        }
      } catch {
        // Timeout on individual line
        if (lines.length > 0 || success) break;
      }
    }

    // If we got responses but no success, use last line as error hint
    if (!success && !error && lines.length > 0) {
      error = lines[lines.length - 1];
    } else if (!success && !error) {
      error = `No response from ${CHANSERV_NICK} (timeout)`;
    }

    return { lines, success, error };
  }

  /**
   * Unregister a channel.
   */
  async unregisterChannel(channel: string, confirm = ''): Promise<ServiceResponse> {
    const cmd = confirm ? `UNREGISTER ${channel} ${confirm}` : `UNREGISTER ${channel}`;
    const lines = await this.serviceCmd(CHANSERV_NICK, cmd);
    const success = lines.some(l =>
      l.includes('unregistered') ||
      l.includes('no longer registered')
    );
    // Check if confirmation is needed
    const needsConfirm = lines.some(l =>
      l.includes('confirm') ||
      l.includes('UNREGISTER')
    );
    return { lines, success, error: needsConfirm ? 'confirmation_needed' : undefined };
  }

  /**
   * Add a user to channel access list.
   * Uses *account syntax to add by account name (not nick).
   */
  async addUser(channel: string, account: string, level: number): Promise<ServiceResponse> {
    // Use *account syntax to specify account name instead of nick
    const lines = await this.serviceCmd(CHANSERV_NICK, `ADDUSER ${channel} *${account} ${level}`, 15000);

    // Check for error patterns first
    const errorLine = lines.find(l => {
      const lower = l.toLowerCase();
      return lower.includes('already on') ||
             lower.includes('access denied') ||
             lower.includes('insufficient access') ||
             lower.includes('not registered') ||
             lower.includes('no such') ||
             lower.includes('outranks you') ||
             lower.includes('you may not');
    });

    // Success patterns
    const success = !errorLine && lines.some(l => {
      const lower = l.toLowerCase();
      return lower.includes('added') ||
             lower.includes('now has access') ||
             lower.includes('to the user list') ||
             lower.includes('has been added');
    });

    return { lines, success, error: errorLine };
  }

  /**
   * Change a user's access level.
   * Uses *account syntax to specify by account name.
   */
  async clvl(channel: string, account: string, level: number): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(CHANSERV_NICK, `CLVL ${channel} *${account} ${level}`);

    // Check for explicit error patterns first
    const hasError = lines.some(l => {
      const lower = l.toLowerCase();
      return lower.includes('denied') ||
             lower.includes('insufficient') ||
             lower.includes('no such') ||
             lower.includes('not found') ||
             lower.includes('cannot') ||
             lower.includes('invalid') ||
             lower.includes('error');
    });

    // Success: look for positive confirmation patterns
    // X3 typically says "access level for X changed to Y" or similar
    const success = !hasError && lines.some(l => {
      const lower = l.toLowerCase();
      return (lower.includes('access') && lower.includes('changed')) ||
             (lower.includes('level') && lower.includes('changed')) ||
             lower.includes('now has') ||
             lower.includes('set to');
    });

    const error = hasError ? lines.find(l => l.toLowerCase().includes('denied') || l.toLowerCase().includes('error')) : undefined;
    return { lines, success, error };
  }

  /**
   * Remove a user from channel access list.
   * Uses *account syntax to specify by account name.
   */
  async delUser(channel: string, account: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(CHANSERV_NICK, `DELUSER ${channel} *${account}`);
    const success = lines.some(l =>
      l.toLowerCase().includes('removed') ||
      l.toLowerCase().includes('deleted') ||
      l.toLowerCase().includes('no longer')
    );
    return { lines, success };
  }

  /**
   * Get a specific user's access in a channel.
   * Uses USERS command for listing, ACCESS for specific lookup.
   *
   * USERS format (table):
   * :Access Account    Last Seen Status Expiry
   * :Owner  testuser   Here      Normal Never
   * :Op     testop     Never     Normal Never
   */
  async getAccess(channel: string, account?: string): Promise<Array<{ account: string; level: number }>> {
    // Use ACCESS for specific user, or USERS to list all
    const cmd = account ? `ACCESS ${channel} *${account}` : `USERS ${channel}`;
    const lines = await this.serviceCmd(CHANSERV_NICK, cmd);

    // Map role names to numeric levels
    const roleToLevel: Record<string, number> = {
      'owner': 500,
      'coowner': 400,
      'manager': 300,
      'op': 200,
      'halfop': 150,
      'peon': 100,
      'voice': 100,
    };

    const accessList: Array<{ account: string; level: number }> = [];

    for (const line of lines) {
      // Skip header lines
      if (line.includes('Access Account') || line.includes('---') || line.includes('End (')) {
        continue;
      }

      // Parse USERS table format from IRC NOTICE: ":ChanServ NOTICE nick :Role  account  LastSeen..."
      // Match role names at the start of the message content (after trailing :)
      // The colon is the IRC trailing parameter marker
      const tableMatch = line.match(/:(Owner|Coowner|Manager|Op|HalfOp|Peon|Voice)\s+(\S+)\s+(Here|Never|\d+)/i);
      if (tableMatch) {
        const role = tableMatch[1].toLowerCase();
        const acc = tableMatch[2];
        const level = roleToLevel[role];
        if (level !== undefined) {
          accessList.push({ account: acc, level });
        }
        continue;
      }

      // Also try ACCESS command format: "nick (account) has Role access (level) in #channel"
      const accessMatch = line.match(/\((\S+)\)\s+has\s+\S+\s+access\s+\((\d+)\)/i);
      if (accessMatch) {
        accessList.push({
          account: accessMatch[1],
          level: parseInt(accessMatch[2], 10),
        });
      }
    }

    return accessList;
  }

  /**
   * Set a channel mode/setting.
   * Note: SET MODES may not return a NOTICE - X3 just applies the mode.
   * For MODES, we check the buffer for MODE changes after serviceCmd returns.
   */
  async set(channel: string, setting: string, value?: string): Promise<ServiceResponse> {
    const cmd = value ? `SET ${channel} ${setting} ${value}` : `SET ${channel} ${setting}`;
    const settingLower = setting.toLowerCase();
    const isModesSetting = settingLower === 'modes';

    const lines = await this.serviceCmd(CHANSERV_NICK, cmd);

    // X3 responds to successful SET by echoing the setting name and value
    // e.g., "Modes       +tn" - so we also check if the setting name appears
    let success = lines.some(l => {
      const lower = l.toLowerCase();
      return lower.includes('set') ||
             lower.includes('changed') ||
             lower.includes('enabled') ||
             lower.includes('disabled') ||
             lower.includes(settingLower);  // X3 echoes setting name on success
    });

    // For MODES, X3 may apply the mode without sending a NOTICE.
    // Check the raw buffer for a MODE change from ChanServ as fallback.
    if (!success && isModesSetting) {
      const channelLower = channel.toLowerCase();
      const modeInBuffer = this.allLines.some(line => {
        const lower = line.toLowerCase();
        return lower.includes('mode') &&
               lower.includes(channelLower) &&
               lower.includes('chanserv');
      });
      if (modeInBuffer) {
        success = true;
      }
    }

    return { lines, success };
  }

  /**
   * Ban a user from channel.
   */
  async ban(channel: string, target: string, reason?: string): Promise<ServiceResponse> {
    // X3 uses ADDLAMER command to add bans
    const cmd = reason ? `ADDLAMER ${channel} ${target} ${reason}` : `ADDLAMER ${channel} ${target}`;
    const lines = await this.serviceCmd(CHANSERV_NICK, cmd);
    const success = lines.some(l =>
      l.includes('LAMER') ||
      l.includes('banned') ||
      l.includes('added')
    );
    return { lines, success };
  }

  /**
   * Remove a ban from channel.
   */
  async unban(channel: string, target: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(CHANSERV_NICK, `UNBAN ${channel} ${target}`);
    const success = lines.some(l =>
      l.includes('removed') ||
      l.includes('unbanned')
    );
    return { lines, success };
  }

  // ============================================================================
  // OpServ (O3) Commands
  // ============================================================================

  /**
   * Add a G-line (network-wide ban).
   * Requires oper access.
   */
  async gline(mask: string, duration: string, reason: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(OPSERV_NICK, `GLINE ${mask} ${duration} ${reason}`);
    // Check for errors first
    const error = lines.find(l =>
      l.toLowerCase().includes('denied') ||
      l.toLowerCase().includes('invalid') ||
      l.toLowerCase().includes('must be') ||
      l.toLowerCase().includes('privileged')
    );
    // Success if: no error AND (empty response OR contains 'added' or 'gline')
    const success = !error && (
      lines.length === 0 ||  // Silent success
      lines.some(l =>
        l.toLowerCase().includes('added') ||
        l.toLowerCase().includes('gline')
      )
    );
    return { lines, success, error };
  }

  /**
   * Remove a G-line.
   */
  async ungline(mask: string): Promise<ServiceResponse> {
    const lines = await this.serviceCmd(OPSERV_NICK, `UNGLINE ${mask}`);
    const success = lines.some(l =>
      l.includes('removed') ||
      l.includes('deleted')
    );
    return { lines, success };
  }

  /**
   * Force-join a user to a channel (oper command).
   * Uses SVSJOIN which forces the target user to join.
   */
  async forceJoin(target: string, channel: string): Promise<ServiceResponse> {
    // O3 SVSJOIN command: SVSJOIN <target> <channel>
    const lines = await this.serviceCmd(OPSERV_NICK, `SVSJOIN ${target} ${channel}`);
    // Check for errors first - catch all possible error responses
    const error = lines.find(l =>
      l.toLowerCase().includes('denied') ||
      l.toLowerCase().includes('not found') ||
      l.toLowerCase().includes('privileged') ||
      l.toLowerCase().includes('unknown') ||      // MSG_NICK_UNKNOWN
      l.toLowerCase().includes('already') ||      // OSMSG_USER_ALREADY_THERE
      l.toLowerCase().includes('invalid')         // OSMSG_BAD_SVSCMDTARGET
    );
    // Success if no error AND response contains expected text
    // O3 responds with "Sent the SVSJOIN."
    const success = !error && lines.some(l =>
      l.toLowerCase().includes('svsjoin') ||
      l.toLowerCase().includes('sent')
    );
    return { lines, success, error };
  }

  /**
   * Get OpServ access level.
   * Returns the oper level (0-1000) for the authenticated user.
   */
  async myAccess(): Promise<number> {
    const lines = await this.serviceCmd(OPSERV_NICK, 'ACCESS');
    for (const line of lines) {
      // Match "has X access" format from O3
      const match = line.match(/has\s+(\d+)\s+access/i);
      if (match) {
        return parseInt(match[1], 10);
      }
    }
    return 0;
  }
}

/**
 * Create an X3-aware client, on the primary unless `server` names another
 * (x3-keycloak.ts's slotX3Client() passes the legacy slot).
 */
export async function createX3Client(nick?: string, server: ServerConfig = PRIMARY_SERVER): Promise<X3Client> {
  const client = new X3Client();
  await client.connect(server.host, server.port);

  await client.capLs();
  client.capEnd();
  client.register(nick || `x3test${uniqueId().slice(0, 5)}`);
  await client.waitForLine(/001/);

  // Wait for connection to fully settle - server sends welcome messages after 001
  // (NOTICE about PM history, MODE +x for hidden host, etc.)
  await new Promise(r => setTimeout(r, 1000));

  // Clear buffer to avoid welcome messages interfering with subsequent commands
  client.clearRawBuffer();

  return client;
}

/**
 * Create an authenticated X3 client using SASL.
 * Requires Keycloak to be configured.
 */
export async function createAuthenticatedX3Client(
  username: string,
  password: string,
  nick?: string
): Promise<X3Client> {
  const client = new X3Client();
  await client.connect(PRIMARY_SERVER.host, PRIMARY_SERVER.port);

  await client.capLs();
  const caps = await client.capReq(['sasl']);

  if (caps.ack.includes('sasl')) {
    const result = await authenticateSaslPlain(client, username, password);
    if (!result.success) {
      throw new Error(`SASL authentication failed: ${result.error}`);
    }
  }

  client.capEnd();
  client.register(nick || username);
  await client.waitForLine(/001/);

  return client;
}

/**
 * Create a test account for X3 testing.
 * Returns the account name and password.
 */
export async function createTestAccount(): Promise<{ account: string; password: string; email: string }> {
  const id = uniqueId().slice(0, 6);
  return {
    account: `test${id}`,
    password: `pass${id}`,
    email: `test${id}@example.com`,
  };
}

/**
 * Get a test account - prefers pool, falls back to fresh creation.
 *
 * Pool accounts are pre-registered and persist across test runs, eliminating
 * the 15-20s registration overhead. Tests should call releaseTestAccount()
 * when done to return the account to the pool.
 *
 * @param options.requireFresh - Force fresh account creation (for duplicate registration tests)
 */
export async function getTestAccount(options?: { requireFresh?: boolean }): Promise<{
  account: string;
  password: string;
  email: string;
  fromPool: boolean;
}> {
  // If fresh required or pool not initialized, create new account
  if (options?.requireFresh || !isPoolInitialized()) {
    const account = await createTestAccount();
    return { ...account, fromPool: false };
  }

  // Try pool first
  const poolAccount = checkoutPoolAccount();
  if (poolAccount) {
    // Wipe residual bouncer/* metadata so the next test starts with a
    // clean account — see wipePoolAccountMetadata's docstring for the
    // motivation.  Best-effort: failures here log a warning but don't
    // block the checkout.
    await wipePoolAccountMetadata(poolAccount.account);
    return {
      account: poolAccount.account,
      password: poolAccount.password,
      email: poolAccount.email,
      fromPool: true,
    };
  }

  // Pool exhausted, fall back to fresh
  console.warn('[getTestAccount] Pool exhausted, creating fresh account');
  const account = await createTestAccount();
  return { ...account, fromPool: false };
}

/**
 * Return a pool account after test completion.
 * Safe to call with non-pool accounts (will be ignored).
 */
export function releaseTestAccount(account: string): void {
  checkinPoolAccount(account);
}

/**
 * Get and authenticate a test account on the given client.
 * - For pool accounts: AUTH only (already registered)
 * - For fresh accounts: full registerAndActivate flow
 *
 * This is the recommended way to get authenticated test accounts.
 * Call releaseTestAccount(account) when done.
 *
 * @param client - X3Client to authenticate on
 * @param options.requireFresh - Force fresh account creation
 * @returns Account info and whether it came from pool
 */
export async function setupTestAccount(
  client: X3Client,
  options?: { requireFresh?: boolean }
): Promise<{
  account: string;
  password: string;
  email: string;
  fromPool: boolean;
}> {
  const { account, password, email, fromPool } = await getTestAccount(options);

  if (fromPool) {
    // Pool account - just AUTH (already registered/activated)
    // Use longer timeout (30s) for pool accounts since Keycloak validation can be slow,
    // especially on first auth after startup or when Keycloak is warming up
    const authResult = await client.auth(account, password, 30000);
    if (!authResult.success) {
      // Pool account failed auth
      console.warn(`[setupTestAccount] Pool account ${account} failed auth: ${authResult.error}`);

      // Check if client is actually authenticated despite reported failure
      // This can happen if auth succeeded but response didn't match success patterns
      // Use extended timeout (20s) since Keycloak can be slow
      const authCheck = await client.checkAuth(20000);
      if (authCheck.authenticated) {
        console.log(`[setupTestAccount] Client already authenticated as ${authCheck.account} - using that`);
        // If authenticated as the pool account we wanted, use it
        if (authCheck.account?.toLowerCase() === account.toLowerCase()) {
          return { account, password, email, fromPool: true };
        }
        // Authenticated to something else - unexpected state
        releaseTestAccount(account);
        throw new Error(`Client already authenticated as ${authCheck.account}, expected ${account}`);
      }

      // Pool account should always work - if it doesn't, fail fast instead of
      // trying to create a fresh account (which would fail anyway if client is
      // secretly authenticated due to slow Keycloak response)
      releaseTestAccount(account);
      throw new Error(`Pool account ${account} auth failed: ${authResult.error || 'timeout'} - Keycloak may be slow`);
    }
  } else {
    // Fresh account - full registration flow
    const regResult = await client.registerAndActivate(account, password, email);
    if (!regResult.success) {
      throw new Error(`Failed to register account: ${regResult.error}`);
    }
  }

  return { account, password, email, fromPool };
}

/**
 * Create an oper client that's authenticated with AuthServ.
 * Uses IRC_OPER for oper access and X3_ADMIN for AuthServ.
 * This gives access to O3 (OpServ) commands.
 */
export async function createOperClient(nick?: string): Promise<X3Client> {
  const client = new X3Client();
  await client.connect(PRIMARY_SERVER.host, PRIMARY_SERVER.port);

  // X3_ADMIN_HUB_SASL=1: log the admin in with SASL PLAIN on the hub (the
  // fork server's own Keycloak login, stamped to X3 with the Keycloak id)
  // instead of AuthServ AUTH.  For a run where X3 asks a Keycloak realm the
  // admin has no user in (KEYCLOAK_REALM=testnet-native): X3 binds the stamp
  // to the admin's handle by its stored id, without asking its own realm.
  const hubSasl = process.env.X3_ADMIN_HUB_SASL === '1';
  const operNick = nick || `oper${uniqueId().slice(0, 5)}`;
  await client.capLs();
  if (hubSasl) {
    await client.capReq(['sasl']);
    const r = await authenticateSaslPlain(client, X3_ADMIN.account, X3_ADMIN.password, 15000);
    if (!r.success) console.warn(`createOperClient: hub SASL failed - ${r.error}`);
  }
  client.capEnd();
  client.register(operNick);
  await client.waitForLine(/001/);
  // (The hub would hold the admin's session when this client closes.)
  if (hubSasl) client.send(`MODE ${operNick} -b`);

  // Wait for connection to fully settle - server sends welcome messages after 001
  // 1000ms needed because server sends NOTICE about PM history, MODE +x for hidden
  // host, etc. which can interfere with OPER/AUTH commands if we send too early.
  await new Promise(r => setTimeout(r, 1000));

  // Oper up
  client.send(`OPER ${IRC_OPER.name} ${IRC_OPER.password}`);
  try {
    await client.waitForLine(/381/, 5000); // RPL_YOUREOPER
  } catch {
    console.warn('Failed to oper up - may affect O3 commands');
  }

  // Auth with X3 admin account - use auth() method for consistent handling
  // X3+Keycloak can be slow (~8-10s), so allow up to 15s
  const authResult = hubSasl
    ? { success: true, lines: [] as string[], error: undefined as string | undefined }
    : await client.auth(X3_ADMIN.account, X3_ADMIN.password, 15000);
  if (!authResult.success) {
    console.warn(`createOperClient: Auth failed - ${authResult.error || 'no response'}`);
    if (authResult.lines.length > 0) {
      console.warn(`  Response: ${authResult.lines[0].substring(0, 100)}`);
    }
    console.warn('  O3 commands may fail');
  }

  // Verify oper level with retries - the sync can take variable time
  // X3_ADMIN (first oper to register) should have olevel 1000
  const expectedLevel = 1000;
  let verified = false;
  let lastLevel = 0;
  for (let attempt = 0; attempt < 15; attempt++) {
    await new Promise(r => setTimeout(r, 300));
    lastLevel = await client.myAccess();
    if (lastLevel === expectedLevel) {
      verified = true;
      break;
    }
    if (attempt > 0 && lastLevel > 0) {
      // Got some level but not expected - log for debugging
      console.warn(`createOperClient: myAccess returned ${lastLevel}, expected ${expectedLevel} (attempt ${attempt + 1})`);
    }
  }
  if (!verified && !hubSasl) {
    // Try one more time with fresh auth
    console.warn(`createOperClient: Retrying auth after failed verification (got ${lastLevel})`);
    client.clearRawBuffer();
    client.send(`PRIVMSG AuthServ :AUTH ${X3_ADMIN.account} ${X3_ADMIN.password}`);
    await new Promise(r => setTimeout(r, 1000));
    lastLevel = await client.myAccess();
    if (lastLevel !== expectedLevel) {
      console.warn(`createOperClient: Failed to verify oper level ${expectedLevel} after retry (got ${lastLevel})`);
    }
  }

  // Clear buffer before returning to avoid stale data affecting subsequent commands
  client.clearRawBuffer();
  return client;
}

/**
 * Wait for a user to appear in a channel's access list.
 * Use after ADDUSER to verify the operation completed before proceeding.
 */
export async function waitForUserAccess(
  client: X3Client,
  channel: string,
  account: string,
  expectedLevel?: number,
  timeoutMs = 5000
): Promise<boolean> {
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const accessList = await client.getAccess(channel);
    const entry = accessList.find(
      e => e.account.toLowerCase() === account.toLowerCase()
    );

    if (entry) {
      if (expectedLevel === undefined || entry.level === expectedLevel) {
        return true;
      }
    }

    await new Promise(r => setTimeout(r, 500));
  }

  return false;
}

/**
 * Wait for a user to have a specific channel mode (op, voice, etc) after joining.
 *
 * This handles the timing issue where ChanServ may not grant modes immediately
 * after a user joins. It checks NAMES with retries to allow ChanServ time to process.
 *
 * @param client - The client to use for NAMES queries (should be in the channel)
 * @param channel - Channel name
 * @param nick - Nick to check for mode
 * @param modePrefix - Expected prefix: '@' for op, '+' for voice, '%' for halfop
 * @param timeoutMs - How long to wait (default 5s)
 * @returns true if user has expected mode, false on timeout
 */
export async function waitForChannelMode(
  client: X3Client,
  channel: string,
  nick: string,
  modePrefix: '@' | '+' | '%',
  timeoutMs = 5000
): Promise<boolean> {
  const startTime = Date.now();
  const checkInterval = 300; // Check every 300ms
  const debug = process.env.DEBUG === '1';
  let lastNamesResponse = '';

  if (debug) {
    console.log(`[waitForChannelMode] Looking for ${modePrefix}${nick} in ${channel}, timeout=${timeoutMs}ms`);
  }

  while (Date.now() - startTime < timeoutMs) {
    // Send NAMES and check response
    // Don't clear buffer - we might want to see MODE messages too
    client.send(`NAMES ${channel}`);

    try {
      const namesResponse = await client.waitForLine(/353.*:/, 3000);
      lastNamesResponse = namesResponse;

      // Check if user has the expected prefix
      // Handle multiple prefixes (e.g., @+nick for op+voice)
      // Pattern: prefix(es) followed by nick and word boundary or space
      // Note: + needs to be escaped in regex since it's a quantifier
      const escapedPrefix = modePrefix === '+' ? '\\+' : modePrefix;
      const prefixPattern = new RegExp(`[@+%]*${escapedPrefix}[@+%]*${nick}(?:\\s|$)`, 'i');

      if (debug) {
        console.log(`[waitForChannelMode] NAMES response: ${namesResponse}`);
        console.log(`[waitForChannelMode] Pattern: ${prefixPattern}, matches: ${prefixPattern.test(namesResponse)}`);
      }

      if (prefixPattern.test(namesResponse)) {
        return true;
      }
    } catch {
      // NAMES timeout, will retry
      if (debug) {
        console.log(`[waitForChannelMode] NAMES timeout, retrying...`);
      }
    }

    // Wait before next check
    await new Promise(r => setTimeout(r, checkInterval));
  }

  // Timeout - log final state for debugging
  console.log(`[waitForChannelMode] TIMEOUT: Looking for ${modePrefix}${nick} in ${channel}`);
  console.log(`[waitForChannelMode] Last NAMES response: ${lastNamesResponse}`);

  return false;
}

/**
 * Wait for an account to be queryable (useful after registration + activation).
 * Polls auth until it succeeds or returns "Incorrect password" (account exists).
 */
export async function waitForAccountExists(
  client: X3Client,
  account: string,
  password: string,
  timeoutMs = 5000
): Promise<boolean> {
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const result = await client.auth(account, password);
    if (result.success) return true;

    // If wrong password, account exists (just wrong creds)
    if (result.error?.includes('Incorrect password')) return true;

    await new Promise(r => setTimeout(r, 500));
  }

  return false;
}
