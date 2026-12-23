---
name: test-writing
description: Guide for writing tests in the Afternet testnet — TypeScript integration tests (Vitest) and C unit tests (CMocka), the test helpers, and conventions (oper vs regular X3 clients, account-name prefixing, timeouts/retries). Use when adding or modifying tests.
---

# Test Writing Skill

Comprehensive guide for writing tests in the Afternet testnet project. Covers TypeScript integration tests (Vitest) and C unit tests (CMocka).

## Test Architecture Overview

```
tests/                              # TypeScript integration tests
├── src/
│   ├── helpers/                    # Test utilities and clients
│   ├── services/                   # X3 service tests
│   ├── ircv3/                      # IRCv3 capability tests
│   ├── core-commands.test.ts       # Basic IRC command tests
│   └── setup/                      # Test setup and global config
└── vitest.config.ts

nefarious/ircd/test/                # C unit tests (CMocka)
├── *_cmocka.c                      # CMocka test files
├── Makefile                        # Build CMocka tests
└── run-tests.sh                    # Run all tests
```

---

## Part 1: TypeScript Integration Tests (Vitest)

### Running Tests

```bash
cd tests

# Run specific test file
IRC_HOST=localhost npm test -- src/services/authserv.test.ts

# Run with verbose output
IRC_HOST=localhost npm test -- --reporter=verbose src/services/

# Run specific test by name
IRC_HOST=localhost npm test -- "should register a channel"

# IMPORTANT: Do NOT run the full test suite - it takes 5+ minutes
```

### Helper Imports

All helpers are exported from `../helpers/index.js`:

```typescript
import {
  // === IRC Clients ===
  TestIRCClient, createTestClient,           // Basic IRC client
  IRCv3TestClient, createIRCv3Client,        // IRCv3 CAP-aware client
  RawSocketClient, createRawSocketClient,    // Low-level socket client

  // === X3 Service Client ===
  X3Client, createX3Client,                  // Regular non-privileged client
  createOperClient,                          // Privileged O3 access (olevel 1000)
  createAuthenticatedX3Client,               // SASL-authenticated client
  createTestAccount,                         // Creates unique account credentials
  ACCESS_LEVELS,                             // OWNER=500, COOWNER=400, etc.
  X3_ADMIN, IRC_OPER,                        // Admin credentials

  // === Unique ID Generation ===
  uniqueId,                                  // Random 8-char hex string
  uniqueChannel,                             // #test-<uniqueId>
  uniqueNick,                                // nick-<uniqueId>

  // === CAP Bundles ===
  CAP_BUNDLES, getCaps, getMergedCaps,       // Capability request helpers

  // === Message Parsing ===
  parseIRCMessage, ParsedMessage,            // Structured message parsing
  assertPrivmsg, assertNumeric,              // Message assertions
  assertJoin, assertMode, assertKick,
  getMessageText, getServerTime, getMsgId,   // Value extractors

  // === P10 Protocol ===
  parseP10Message, parseBurst, parseNick,    // P10 message parsing
  getP10Logs, getBurstLogs,                  // Docker log parsing
  validateBurstOrder, BurstPhase,            // Burst validation
  compareTimestamps, nickCollisionWinner,    // TS rules
  encodeIP, decodeIP,                        // IP encoding

  // === Multi-Server ===
  SERVERS, TOPOLOGY,                         // Server definitions
  createMultiServerClients,                  // Connect to multiple servers
  waitForCrossServerSync,                    // Wait for propagation
  getAvailableServers, isServerAvailable,    // Server availability checks

  // === Keycloak ===
  isKeycloakAvailable, checkKeycloakAvailable,
} from '../helpers/index.js';
```

### Test Patterns

#### Basic Service Test

```typescript
import { describe, it, expect, afterEach } from 'vitest';
import { X3Client, createX3Client, createTestAccount, uniqueChannel } from '../helpers/index.js';

describe('MyFeature', () => {
  const clients: X3Client[] = [];

  const trackClient = (client: X3Client): X3Client => {
    clients.push(client);
    return client;
  };

  afterEach(() => {
    for (const client of clients) {
      try { client.send('QUIT'); client.close(); } catch {}
    }
    clients.length = 0;
  });

  it('should do something', async () => {
    const client = trackClient(await createX3Client());
    const { account, password, email } = await createTestAccount();

    await client.registerAndActivate(account, password, email);
    await client.auth(account, password);

    const result = await client.serviceCmd('ChanServ', 'HELP');
    expect(result.length).toBeGreaterThan(0);
  });
});
```

#### Privileged Operations Test

```typescript
import { createOperClient } from '../helpers/index.js';

it('should perform oper command', async () => {
  const client = trackClient(await createOperClient());

  // createOperClient() returns a client authenticated as X3_ADMIN (olevel 1000)
  const level = await client.myAccess();
  expect(level).toBe(1000);

  // Now test oper commands (GLINE, KILL, etc.)
  const glineResult = await client.gline('*!*@test.example', '1h', 'Test ban');
  expect(glineResult.success).toBe(true);
});
```

#### IRCv3 CAP Test

```typescript
import { createIRCv3Client, CAP_BUNDLES, getCaps } from '../helpers/index.js';

it('should negotiate capabilities', async () => {
  const client = trackClient(await createIRCv3Client({
    caps: getCaps('messaging'),  // Gets ['message-tags', 'server-time', 'echo-message']
  }));

  expect(client.caps.has('message-tags')).toBe(true);
});
```

#### Multi-Server Test

```typescript
import { createMultiServerClients, waitForCrossServerSync, SERVERS } from '../helpers/index.js';

it('should sync across servers', async () => {
  const { primary, secondary } = await createMultiServerClients('user1', 'user2');
  trackClient(primary);
  trackClient(secondary);

  primary.send('JOIN #test');

  // Wait for join to propagate to secondary
  const syncResult = await waitForCrossServerSync(secondary, /JOIN.*#test/, 5000);
  expect(syncResult).toBeTruthy();
});
```

### X3Client Methods Reference

```typescript
// === Service Communication ===
await client.serviceCmd('AuthServ', 'HELP');              // Send command, get response lines
await client.waitForServiceNotice('ChanServ', /pattern/); // Wait for specific notice

// === AuthServ ===
await client.registerAccount(account, password, email);   // Register (needs activation)
await client.registerAndActivate(account, pass, email);   // Register + auto-activate
await client.auth(account, password);                     // Authenticate
await client.activateAccount(account, cookie);            // Activate with cookie
await client.uset(option, value);                         // Set user option
await client.addMask(hostmask);                           // Add auth hostmask
await client.checkAuth();                                 // Returns { authenticated, account }

// === ChanServ ===
await client.registerChannel('#channel');                 // Register channel (must be opped)
await client.addUser('#channel', account, level);         // Add user to access list
await client.clvl('#channel', account, newLevel);         // Change user level
await client.delUser('#channel', account);                // Remove user access
await client.getAccess('#channel');                       // Returns [{account, level}, ...]
await client.set('#channel', option, value);              // Set channel option
await client.ban('#channel', mask, reason);               // Add LAMER (persistent ban)
await client.unban('#channel', mask);                     // Remove ban/LAMER

// === OpServ (O3) - requires createOperClient() ===
await client.myAccess();                                  // Get oper level (0-1000)
await client.gline(mask, duration, reason);               // Add network ban
await client.ungline(mask);                               // Remove network ban
await client.forceJoin(nick, channel);                    // Force user to join
```

### Message Parser Usage

```typescript
import { parseIRCMessage, assertPrivmsg, assertNumeric } from '../helpers/index.js';

it('should parse messages correctly', async () => {
  const line = ':nick!user@host PRIVMSG #channel :hello world';
  const msg = parseIRCMessage(line);

  // Check command
  expect(msg.command).toBe('PRIVMSG');
  expect(msg.params[0]).toBe('#channel');
  expect(msg.params[1]).toBe('hello world');

  // Or use assertion helpers
  assertPrivmsg(line, '#channel', 'hello world');
});

it('should check numeric responses', async () => {
  const response = await client.waitForLine(/353|366/, 5000);
  assertNumeric(response, 353);  // RPL_NAMREPLY
});
```

### CAP Bundles

```typescript
const CAP_BUNDLES = {
  messaging: ['message-tags', 'server-time', 'echo-message'],
  batching: ['batch', 'labeled-response', 'message-tags'],
  chathistory: ['draft/chathistory', 'batch', 'server-time', 'message-tags'],
  sasl: ['sasl'],
  metadata: ['draft/metadata', 'message-tags'],
};

// Usage
import { getCaps, getMergedCaps } from '../helpers/index.js';

getCaps('messaging');                        // ['message-tags', 'server-time', 'echo-message']
getMergedCaps('messaging', 'sasl');          // [...messaging, 'sasl']
getMergedCaps('chathistory', ['custom-cap']); // [...chathistory, 'custom-cap']
```

### X3 Command Gotchas

**1. Name Resolution**: X3 interprets names as nicks by default. Use `*` prefix for account names:
```typescript
await client.addUser('#chan', 'username', 200);      // Targets NICK
await client.addUser('#chan', '*accountname', 200);  // Targets ACCOUNT
```
The X3Client methods handle this automatically.

**2. BAN vs ADDLAMER**:
- `BAN`: Temporary channel ban (ephemeral)
- `ADDLAMER`: Persistent ban that re-bans returning users

**3. SET Options**: Not all options exist. Check X3 docs or use `SET #chan` to list.

**4. Timing**: Add delays after JOIN before channel operations:
```typescript
client.send(`JOIN ${channel}`);
await client.waitForLine(/JOIN/i, 5000);
await new Promise(r => setTimeout(r, 500));  // Let modes settle
await client.registerChannel(channel);
```

**5. Security override**: staff commands (`OSET`, `OUNREGISTER`, ...) refuse with "You must have
security override (helping mode) on" until the oper sends `O3 GOD ON`. Assert setup commands
**positively** (e.g. the `FLAGS:` reply contains the letter): a check for known refusal wordings
misses the one you did not know, and every case then runs against the wrong setup.

**6. Restarting X3 loses what it has not saved**: `docker restart/stop x3` ends in SIGKILL before
saxdb is written, so accounts created by the test vanish. Call `flushX3Saxdb(handle)` from
`helpers/bed-control.ts` first (SIGQUIT, then waits until the handle is on disk).

### Access Levels

```typescript
const ACCESS_LEVELS = {
  OWNER: 500,
  COOWNER: 400,
  MANAGER: 300,
  OP: 200,
  HALFOP: 100,
  VOICE: 50,
  PEON: 1,
};
```

---

## Part 2: C Unit Tests (CMocka)

### Location and Structure

CMocka tests are in `nefarious/ircd/test/`:

```
nefarious/ircd/test/
├── ircd_string_cmocka.c      # String utility tests
├── ircd_in_addr_cmocka.c     # IP address tests
├── ircd_crypt_cmocka.c       # Encryption tests
├── numnicks_cmocka.c         # Numeric handling tests
├── history_cmocka.c          # Chat history tests
├── crule_cmocka.c            # Connection rule tests
├── dbuf_cmocka.c             # Data buffer tests
├── ircd_compress_cmocka.c    # Compression tests
├── ircd_cloaking_cmocka.c    # Host cloaking tests
├── ircd_chattr_cmocka.c      # Character attribute tests
├── ircd_match_cmocka.c       # Pattern matching tests
├── test_stub.c               # Stub functions for linking
└── Makefile
```

### Building CMocka Tests

```bash
# Build all CMocka tests (requires libcmocka-dev)
cd nefarious/ircd/test
make cmocka

# Build specific test
make ircd_string_cmocka
```

### Running CMocka Tests

```bash
# Run specific test
./ircd_string_cmocka

# Run inside Docker container
docker exec nefarious /ircd/ircd/test/ircd_string_cmocka
```

### CMocka Test Pattern

```c
#include <stdarg.h>
#include <stddef.h>
#include <setjmp.h>
#include <cmocka.h>

#include "ircd_string.h"  // Header for functions being tested

/* ========== Test Group: ircd_strncpy ========== */

static void test_ircd_strncpy_normal(void **state)
{
    (void)state;  // Unused parameter
    char dest[32];

    ircd_strncpy(dest, "hello", sizeof(dest));
    assert_string_equal(dest, "hello");
}

static void test_ircd_strncpy_truncation(void **state)
{
    (void)state;
    char dest[8];

    ircd_strncpy(dest, "hello world", sizeof(dest) - 1);
    assert_int_equal(strlen(dest), 7);
}

/* ========== Test Group: ircd_strcmp ========== */

static void test_ircd_strcmp_equal(void **state)
{
    (void)state;

    assert_int_equal(0, ircd_strcmp("hello", "hello"));
    assert_int_equal(0, ircd_strcmp("hello", "HELLO"));  // IRC is case-insensitive
}

static void test_ircd_strcmp_not_equal(void **state)
{
    (void)state;

    assert_int_not_equal(0, ircd_strcmp("hello", "world"));
}

/* ========== Main ========== */

int main(void)
{
    const struct CMUnitTest tests[] = {
        /* ircd_strncpy tests */
        cmocka_unit_test(test_ircd_strncpy_normal),
        cmocka_unit_test(test_ircd_strncpy_truncation),

        /* ircd_strcmp tests */
        cmocka_unit_test(test_ircd_strcmp_equal),
        cmocka_unit_test(test_ircd_strcmp_not_equal),
    };

    return cmocka_run_group_tests(tests, NULL, NULL);
}
```

### CMocka Assertions

```c
// Basic assertions
assert_true(condition);
assert_false(condition);
assert_null(ptr);
assert_non_null(ptr);

// Numeric comparisons
assert_int_equal(expected, actual);
assert_int_not_equal(a, b);

// String comparisons
assert_string_equal(expected, actual);
assert_string_not_equal(a, b);

// Memory comparisons
assert_memory_equal(expected, actual, size);
assert_memory_not_equal(a, b, size);

// Pointer equality
assert_ptr_equal(expected, actual);
assert_ptr_not_equal(a, b);

// Range checks
assert_in_range(value, min, max);
assert_not_in_range(value, min, max);
```

### CMocka Setup/Teardown

```c
static int group_setup(void **state)
{
    /* Called once before all tests in the group */
    struct test_data *data = malloc(sizeof(struct test_data));
    *state = data;
    return 0;  // Return 0 for success
}

static int group_teardown(void **state)
{
    /* Called once after all tests in the group */
    free(*state);
    return 0;
}

static int test_setup(void **state)
{
    /* Called before each test */
    struct test_data *data = *state;
    data->counter = 0;
    return 0;
}

static int test_teardown(void **state)
{
    /* Called after each test */
    return 0;
}

int main(void)
{
    const struct CMUnitTest tests[] = {
        cmocka_unit_test_setup_teardown(test_something, test_setup, test_teardown),
    };

    return cmocka_run_group_tests_name("my_tests", tests, group_setup, group_teardown);
}
```

### Makefile Target for New CMocka Test

Add to `nefarious/ircd/test/Makefile`:

```makefile
# Add to CMOCKA_TESTPROGS
CMOCKA_TESTPROGS = \
    ... \
    my_new_cmocka

# Add build rule
my_new_cmocka: my_new_cmocka.c test_stub.o
    $(CC) $(CFLAGS) $(CPPFLAGS) -o $@ $< test_stub.o ../libinput.a $(CMOCKA_LIBS) $(LDFLAGS)
```

---

## Debugging Tips

### TypeScript Tests
1. Use `console.log('Response:', result.lines)` to see X3 responses
2. Check X3 logs: `docker logs x3 2>&1 | tail -50`
3. Use `scripts/irc-test.sh` for quick manual testing
4. If flaky, add delays or increase timeouts

### CMocka Tests
1. Run with `--verbose` or check test output
2. Use `print_message()` for debug output (CMocka macro)
3. Check that test_stub.c has required stub functions
4. Verify linking includes required `.a` libraries

### Common Issues
- **Empty serviceCmd response**: Check `serviceCmd()` filtering - only x3.services responses are captured
- **Account activation fails**: Email verification enabled - use `registerAndActivate()`
- **CMocka build fails**: Install `libcmocka-dev` and ensure headers are in path

---

### Chathistory / strict-presence scenario traps (learned 2026-09-02)

- **Presence coalesces a part/rejoin gap of ≤30s into one interval.** A "user was absent"
  scenario needs the absence held for >30s (`chathistory-presence-paging.test.ts` waits 32s once
  in `beforeAll` and shares the scenario across its `it` blocks) or the "hidden" rows are visible.
- **JOIN/PART/etc. event rows are stored and count toward a chathistory limit** even though they
  are only emitted with `draft/event-playback`. Pick limits with the event rows included, and
  never take "the first row" of a page as a PRIVMSG.
- **Pool accounts get bouncer sessions**: their PART is not echoed like a plain part (waiting
  for the echo times out) — settle on time after `PART` instead (the strict-presence tests use
  300ms; presence-paging uses 2.5s), and call `bouncerDisableHold(client)` in cleanup so the
  held session does not contaminate the next test.
- **Federated completeness needs an ACCOUNT requester**: on the linked bed the leaf stores every
  channel it sees, so any page shorter than the limit federates; only an account anchor
  (presence replicates by observation) gets the responder-side presence walk that makes the
  remote truncation flag — and therefore `draft/chathistory-end` — trustworthy. A session-anchored
  (unauthenticated) requester gets conservative completeness over federation by design, so never
  assert the end tag for one when a storage peer holds the channel.
- **Presence is HLC-exact since 2026-09-02** (it used to be whole seconds with inclusive edges,
  which made a witness's JOIN or a pre-join message in the requester's join second count as
  visible and forced >1s spacing in scenarios). Presence time is the event's HLC stamp
  (`ms << 16 | logical`), taken from the msgid; rows share the same stamp, so two events in one
  millisecond still order. Spacing is no longer needed for correctness;
  `chathistory-presence-subsecond.test.ts` pins the back-to-back case.
- **Strict presence is flipped globally** by these files (`SET CHATHISTORY_STRICT_PRESENCE` via
  oper); never run two of them concurrently against the same bed — the second file's `afterAll`
  turns the gate off under the first.
- The custom reporter hides hook failures (a failing `beforeAll` shows as "collected N tests"
  and nothing else); rerun with `--reporter=verbose` to see the error.
- The harness's global cleanup bot stalls ~2 minutes after the tests finish (the ChanServ-nick
  helper gap); budget `timeout 400` for a single-file run.
- **Multi-file runs share one account pool per process.** Pass several files to ONE `npm test`
  invocation with `--no-file-parallelism` (Vitest ≥1.1; the bed has 1.6.1). Two concurrent
  `npm test` processes each believe they own `pool00..`, and Vitest's default parallel workers do
  the same, so pool tests collide and the "expected X to be Y" nick mismatches look like server
  bugs. Don't start a second run while one is in its cleanup stall either.
- **Settle after 001 before `clearRawBuffer()`.** The welcome burst (005 ISUPPORT, LUSERS, MOTD)
  keeps arriving after the 001 numeric; a test that clears the buffer and sends its command
  immediately reads a `005` back as the "reply". Every helper in this tree waits ~300 ms after
  001 for that reason; four January webpush tests did not and failed on 2026-09-03 with
  "Should get WEBPUSH, FAIL, or error numeric, got: 005".
- **Let a valgrind restart settle before starting a run.** "Server Ready" lands ~8 s after the
  container starts, but RocksDB compaction keeps the ircd at 100 % CPU for a minute or two
  afterwards; a run started then times out the whole pool health check (`[AccountPool] Error
  checking poolNN: Timeout waiting for CAP LS`) and every later test fails on "Could not find
  activation cookie". Wait until `docker stats` shows the ircd idle, then run.
- **Stale PM opt-out on pool accounts.** `chathistory.pm` is account metadata: a
  `METADATA * SET chathistory.pm * :0` on a pool account persists across tests and runs. Until
  2026-09-02 the opt-out tests never restored it (not even on success), so every later PM test that
  drew the account stored *gap markers* ("[message not stored]") instead of messages: the ephemeral
  own-PM test then fails with `FAIL CHATHISTORY INVALID_TARGET` (no sid-tagged row to authorize it)
  and authed PM tests come back missing rows. The opt-out group in `chathistory.test.ts` now records
  every opt-out in an `optedOut` list, restores it with `optIn()` before the test's QUIT, and an
  `afterEach` restores whatever an assertion failure skipped (the socket is still open then). Any
  new test that opts an account out must do the same — the outer `afterEach` only closes sockets, so
  a restore placed after the QUIT never goes out. Manual recovery if it happens anyway: auth as each
  `poolNN` / `poolpassNN` and send `METADATA * SET chathistory.pm * :1`. Fingerprint in a query: a
  `+draft/chathistory-gap` row where a message was expected.
- **PM pair-key contamination across runs.** PM history is keyed by the `account1:account2` pair
  and persists in RocksDB. Pool accounts are reused, so any PM test that asserts an *empty* page
  (`messages.length` toBe(0)) or a batch containing *only* today's id accumulates stale DMs from
  earlier runs and fails with counts like "expected 8 to be 0" or a batch stamped days ago (seen
  2026-09-02: four PM-opt-out + one fed-DM, all pre-existing, on code that never touched PM
  storage). Fingerprint: the paired "expect ≥1" PM tests pass while the "expect exactly 0 /
  contains fresh id" ones fail. Not a server regression — the PM store has no per-run reset. Write
  PM assertions against the unique id you just sent (present / absent), never against the page
  size: the `chathistory.pm` opt-out tests were rewritten that way on 2026-09-02. When triaging a
  PM-history failure, check the returned timestamps for staleness before suspecting the diff.

### Bed-run traps on the multi profile (learned 2026-12-16)

Seven cases failed on a build that was fine; every one was the test or the bed. Fingerprints:

- **A file that stops a server waits for the bed to be whole again.** `docker start nefarious3`
  returns at once; hub2 and the four servers behind it take about two minutes to link back. The
  next file meanwhile meets a hub that knows history stores are away (chathistory pages marked
  `evilnet.github.io/chathistory-partial`, no end tag), LUSERS counters that still move, and a
  relink burst that delays answers past a helper's bound. Every file that stops hub2 now ends its
  `afterAll` with `await bedWhole()` (`helpers/bed-control.ts`: the hub's LINKS lists as many
  servers as server containers run) and a 300 s hook timeout. A new file that stops, pauses or
  squits a server does the same.
- **hub2 links back by itself 30 s after a SQUIT** (`connectfreq`, `autoconnect = yes`). A case
  that reads a counters baseline with hub2 dropped and compares more than 30 s later sees five
  more servers on the map: drop it again before the comparison (`bouncer-hold-on-join`'s
  `countersMatch`).
- **Three fork servers kill a session at a relink.** A fork server that sees two remote copies of
  one session under one nick with equal nick times settles them by the classic collision and KILLs
  both (three-fork audit 0.1, open). Tests written for the two-fork-server prod graph stop hub2
  for the file; a test of that fix must keep it linked.
- **AuthServ REGISTER makes no account.** X3 keeps its accounts in Keycloak and answers REGISTER
  with the web address. A fresh account is `kcAdmin.createUser()` (`helpers/x3-keycloak.ts`),
  deleted in `afterAll`.
- **`collectLines(…, timeoutMs)` gives up after one second with no line**, whatever the bound. An
  answer that waits for other servers (a federated SEARCH, a page with storage peers) can come
  later: loop until the closing line or a deadline, as `labeled-response.test.ts`'s `exchange()`
  does.
- **A user mode set on a pool account is an account row** (`+i` is `umode.invisible`) and comes
  back at every later login. A held ghost that is `+i` drops from a non-member's NAMES in whatever
  file takes the account next. Take the mode off again in `finally`.
- **An overlong line no longer drops the client.** Over 512 bytes it is cut and answered 417; only
  a line that does not end within 65536 bytes is an "Excess Flood" exit. A test that needs a
  connection fault sends the long one.
- **A PART with no message carries the channel as the trailing parameter** (`PART :#chan`): match
  `PART :?#chan`.
- **The readable reporter prints only the first line of an assertion message.** For a failure
  that dumps the lines it got, rerun the one case with `--reporter=verbose`, or read the hub's
  debug log (`docker logs nefarious --since … --until …`), which has every line parsed and sent.

## Part 3: irctest Conformance Harness

[`irctest`](https://github.com/progval/irctest) is a Python protocol conformance suite for IRCds — spins up our server in temp dirs and verifies responses match Modern / RFC / IRCv3 specs. Complements the Vitest integration tests on the protocol-correctness axis.

The Nefarious-flavoured fork is at **[evilnet/irctest](https://github.com/evilnet/irctest)** and lives as a submodule **inside `nefarious/`**, not testnet — irctest is conformance for the IRCd, so it belongs in the IRCd's repo.

### Layout

| Path | What it is |
|---|---|
| `nefarious/.irctest/` | Submodule pointing at `evilnet/irctest`; the actual test suite + our patches |
| `nefarious/tools/irctest/nefarious.py` | Our IRCv3-aware `BaseServerController` subclass (NOT `Ircu2Controller` — the IRCu2 stub does no IRCv3 customization) |
| `nefarious/.github/irctest.yml` | The CI workflow that runs the harness — source of truth |
| `testnet/scripts/run-irctest.sh` | Driver for host execution; auto-inits the submodule, copies the controller into the harness's module path, runs pytest |
| `testnet/scripts/run-irctest-docker.sh` | Same but inside a one-shot container based on `testnet-nefarious` |
| `testnet/.irctest-venv/` | Python venv (host-local, not in git; recreated as needed by `run-irctest.sh`) |

### Running it

```bash
# Host execution (needs python3 + venv on the host):
./scripts/run-irctest.sh                          # default: all (filtered) tests
./scripts/run-irctest.sh -k name_of_test          # filter
./scripts/run-irctest.sh -x                       # stop on first failure

# Docker (no host Python deps required):
./scripts/run-irctest-docker.sh
```

Both scripts initialise `nefarious/.irctest` via `git submodule update --init` on first run.

### Adding a capability declaration or config knob

Edit `nefarious/tools/irctest/nefarious.py`:

- **`TEMPLATE_CONFIG`** at the top — the conf template fed to the spun-up server. If a new feature needs a Features-block entry to be on by default for conformance, add it here.
- **`SUPPORTED_FEATURES`** / **`SUPPORTED_CAPABILITIES`** / **`SUPPORTED_OPTIONAL_BEHAVIOURS`** sets — what irctest considers in-scope. Advertising a CAP without listing it here means matching tests get skipped.

### Adding a Nefarious-specific *test case*

Goes in `nefarious/.irctest/irctest/server_tests/` (inside the submodule), then commit + push to `evilnet/irctest` and bump the submodule pointer in nefarious:

```bash
cd nefarious/.irctest
# author the test, commit, push
cd ..
git add .irctest
git commit -m "irctest: bump for <test name>"
```

### Rolling the fork forward

```bash
cd nefarious/.irctest
git fetch origin
git merge origin/master      # or merge from progval/irctest upstream if syncing with it
cd ..
git add .irctest
git commit -m "irctest: bump submodule"
```

Then bump the nefarious pointer in testnet via `git add nefarious && git commit` in the testnet superproject.

### When tests fail

1. Run a single test with `-v` (already on by default) — the raw IRC dialog goes to stderr / pytest output.
2. The harness writes `pytest.xml` in `nefarious/.irctest/`; CI uploads that as an artifact.
3. Compare against a known-good run via the `nefarious-upstream` submodule (`dc up nefarious-upstream` — unmodified upstream master); if both fail, it's spec ambiguity or upstream behaviour, not us.

## Trap: an alias's own state is only visible through oper CHECK

Bouncer aliases share the primary's nick, WHOIS by nick answers for the primary, and an alias's JOIN is applied to the primary (`m_join.c` rewrites `sptr` to `cli_alias_primary`), so neither WHOIS nor a `+r` channel gate can observe an alias's own account. Oper `CHECK #channel` lists every member with its own account as the last field, aliases marked `~` (RPL_CHANUSER 287: `": <oplvl> <status><nick> (<user>@<host>)   (<info>) <account>"`). See `src/ircv3/bouncer-deauth-local-alias.test.ts`. CHECK's account column was empty on the fork until `check: show a member's account again` (2026-09-23).

Shared helpers in `src/helpers/webhook-post.ts`: `checkMemberAccount(op, channel, marker, nick)` reads one CHECK row (`'@'` op, `'+'` voice, `'~'` alias -- an alias row shows `~` whatever its channel status, so a voiced primary and its alias are told apart by `+` against `~`; never use an empty marker, it matches the alias row too); `nickPresent` / `whoisAccount` for ghosts and remote replicas; `postWebhook(event, 'nefarious' | 'nefarious2', opts?)` posts a synthetic Keycloak event (`accountDisabledEvent` / `accountDeletedEvent`, both carrying `realmName: 'testnet'`) to either ircd's listener at its container IP, with the secret and port from `data/ircd*.conf`, the plain secret header AND the signature the SPI sends (`signWebhook(secret, t, body)`: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>." + body)>`); it returns the HTTP status. `opts` bends one thing for transport tests: `{ t }` another timestamp, `{ secret }` another signing secret, `{ unsigned: true }` no signature. The account is not touched in Keycloak, so a pool account can be "disabled" and still log in afterwards. The transport suite (`src/services/keycloak-webhook-transport.test.ts`) is the pattern for a bent delivery: assert the status (401 signature, 403 realm) AND that the logged-in account is untouched (WHOIS 330 still there after a wait), and put the one case that acts (the replay's original) last; `STATS webhook` from `createOperClient()` gives the refusal counters (`Refused: N bad or missing signature, ...`); the shared `withoutRealmCount(op)` reads its `Without realmName: N` line (a synthetic post without `realmName` raises it by one, a real Keycloak event leaves it alone: the e2e disable case asserts that). A non-oper's `STATS webhook` is 481 (before the plan 3 review fix it aborted the server: never drive a STATS entry from a non-oper against an old image). `webhookCounts(op)` reads every counter in one request and throws on a missing line (a `NaN` would satisfy `toBe`). The fan-out suite (`keycloak-webhook-fanout.test.ts`, plan 4) is the pattern for two-server cases: an oper on each server (`createLeafOperClient` connects to `IRC_HOST2`/`IRC_PORT2`), `postWebhook(event, 'nefarious2')` for the leaf's listener, `accountEventById` for a real-shaped id-only event, and `acrossASplit(primary, during)` for a netsplit (`SQUIT leaf.fractalrealities.net`, wait for LINKS to drop, act, `CONNECT`, wait for LINKS to return; the link always comes back in `finally`). Toggling `WEBHOOK_KILL_ON_DELETE` needs `SET`/`RESET` from the oper (the bed oper block has `set = yes`; confirm with `STATS f`, which lists non-default features).

Real Keycloak events end to end: `src/services/keycloak-webhook-e2e.test.ts` creates a throwaway realm user through the admin API (`getKeycloakAdminToken`, a `test*` name so cleanup sweeps it), logs in twice so the second login primes the ircd's positive cache (a cache hit never asks Keycloak), then disables / resets the password / deletes through the admin API and asserts on the ircd: WHOIS loses the 330, the old password is refused. Put any re-enable in a `finally`, or one failed case disables the user for the next. `whoisAccount` waits for the end of ITS reply (318/401) and then looks for the 330 among the lines received after the request; matching the first of 330/318 can take a late 318 from an earlier reply as "no account".

## Trap: the account pool lives in one process

`getTestAccount()` draws from an in-memory pool (`src/helpers/account-pool.ts`); two `npm test` processes at once both draw the same first pool account, and every bouncer assertion about that account then sees the other run's connections (observed 2026-09-23 as `aliases.length` 0 in two cross-server suites launched the same minute; each passed alone). One vitest process at a time, always.

## Injecting link latency or a frozen server (races between servers)

The fork containers have no `NET_ADMIN` and no `tc`, and that is deliberate: the IRC images stay unchanged. Make cross-server timing deterministic in one of two ways (user OK'd extra permissions for testing, 2026-10-27).

- **Delay one direction of a server link:** run `scripts/netem-link.sh on <ms> [src] [dst]`, and later `off [src]` or `show [src]`. A throwaway `nicolaka/netshoot` sidecar joins `src`'s network namespace with `--cap-add NET_ADMIN` and adds `prio` + `netem` on `eth0`. A `u32` filter matches only packets to `dst`'s IP, so test clients and other links are NOT delayed.
  - The default is the leaf → hub direction (`nefarious2` → `nefarious`).
  - For a symmetric RTT, also run `on <ms> nefarious nefarious2`.
  - ALWAYS call `off` in `afterAll`/`finally`. A leftover qdisc slows every later suite.
- **Freeze a whole server:** `docker pause <container>` / `docker unpause <container>`. W3 Task 12a used this for the crossed-promote race. Always unpause in `finally`.
- A netem delay does NOT stop the hub's own timers. If the race needs the far side to do nothing at all, pause the container instead.
- **Cap the throughput too (W3 Task 12c-3):** `scripts/netem-link.sh on <ms> <src> <dst> <rate>` (tc netem syntax, e.g. `4kbit`) spreads one direction's bytes out, so a relinking server's net.burst stays open on the receiver for seconds (its "Net junction" notice comes at its SERVER line, "Completed net.burst" at its EB). `bouncer-deferred-registration`'s `slowRelink()` uses it to land a login's CAP END mid-burst (the auth-time defer). Below ~4kbit TCP stalls (2kbit never finished the leaf's TLS handshake). A burst that fits one packet (the stock slot's) has no window at all: inflate it with ban lists (`inflateBurst()`: random masks, as the hub-leaf link may compress; a channel's ban list holds AVBANLEN*MAXBANS = 1800 bytes; wait for each MODE echo, an oper is fake-lagged ~2 s per MODE). Arm the cap right after the SQUIT: the leaf autoconnects (CONNECTFREQUENCY 60) and may relink before your CONNECT.
- **Two fork servers within one round trip:** `helpers/netem.ts` has `loginRace()` (two logins of one account held in CAP, released together with 1.5 s each way: two sessions kept apart, "stays apart from ours" in both servers' user logs), `hubLeafDelay()` and `netemOffAll()`. Under ONE nick the two N lines then collide (D.2): the older nick timestamp keeps, the younger swaps, and a tie goes to the lower numeric -- the leaf's (`AC` < `Bj`). A client's nick timestamp is its connect time in seconds, so pass `leafAfterMs` = 1100 (`loginRace(acct, pw, X, X, 1500, 1100)`) to make the hub keep and the leaf swap every time (`bouncer-same-nick-login-race`). The setup can assert both decisions from the user logs: `account <acct>: keep, refuse` on the keeper, `demote, swap` on the swapper.
- **A session made at login has no +b of its own:** the account's hold preference (or the default) makes the session, but the client's umode stays without `b`, so its `MODE <nick> -b` is no change and ends nothing. Turn it on first (`bouncerEnableHold()`), then `-b`.
- **The bed's iauth asks for the extra wait (IAUTH_EXTRAWAIT):** the CAP END's iauth hurry resets `cli_firsttime`, so a registration-timeout case that relies on the clock running from the connect passes on the bed whatever the code does.
- **Which device a cross-server promote picks (W3 Task 12c-4):** the most recently active one, by the replicated `ba_last_active`; ties go to the oldest connection. A remote device's activity is its roster time on the holder until its server sends `BX U <numeric> la=`, and with `IDLE_FROM_MSG` (the default) only PRIVMSG/NOTICE count as activity -- `BOUNCER INFO` does not. To make a given device win, have it send `PRIVMSG <unknown nick> :x` (a 401, nobody hears it) a second or more after the others attached. The bed also sets `NOMULTITARGETS`: one PRIVMSG target per line (a comma list answers 404), and an oper is fake-lagged about 1.3 s per line -- wait for a member's copy of the last line before reading what a device heard.
- **A carried member end crossing a promote (W3 Task 12c-4, `bouncer-member-end-crossed-promote`):** delay hub→leaf 1.5 s for the attach / `+b`-join triggers (the hub's BX P comes back late) and leaf→hub 1.5 s for the "primary QUITs 200 ms after the end" triggers; the hub's user log says "returned to it" and the leaf's "it ends here".

## Proving a memory error fixed, and other bed knobs (W3 Task 11)

- **The hub's valgrind log as an assertion.** The bed's hub runs under valgrind (`NEFARIOUS_VALGRIND=1`); its log is the `--log-file=` argument of the container's PID 1 (`docker exec nefarious cat /proc/1/cmdline`), a new file per start under `/home/nefarious/ircd/cores/`. A use-after-free under valgrind seldom crashes, so read the log instead: note its size (`stat -c %s`) before the step, then `tail -c +<size+1>` it and grep `Invalid (read|write|free)|Jump to the invalid|Process terminating` (with `-A6` for the stack) and assert nothing new. `bouncer-resume-cross-server.test.ts` has the three helpers (`hubValgrindLog`, `valgrindLogSize`, `valgrindErrorsSince`) and requires the hub to be under valgrind.
- **An unanswered CHECK is never "0 rows".** (Historical trap, closed 2026-11 by the chathistory-trim plan: before then, a CHECK during the hub's ~20 s full-scan retention-purge stall could time out, and a helper that counted rows after a timeout read the stall as a filing gap. That stall is gone — age-out and eviction now run in budgeted main-loop slices, `ircd/history_trim.c`, never a blocking full scan — but the delimiting advice below is still the right way to read a CHECK reply, stall or not.) Delimit one complete reply: from `286 <you> :Information for channel <chan>` to the next `291`, asked again (up to 3 x 15 s) and failing with "CHECK ... unanswered" (`aliasRowCounts()` in `bouncer-alias-many-channels`, `checkChannelRows()` in `bouncer-alias-local-channel`). Telling the reply by its channel name keeps a late reply to an earlier CHECK out of the count.
- **Chathistory trim STATS helpers** (`tests/src/helpers/trim-stats.ts`): `trimStats(op, server?)` sends `STATS chathistory <server>` and parses the `H :` lines into a `TrimStats` (backfill/accounting progress, age-out backlog, `deleted` counters per path, logical size vs cap, `topOwners`, coverage); `ownerBytes`/`ownerLine` read the one-owner form (`STATS chathistory <server> <owner|me>`); `waitTrim(op, predicate, timeoutMs, what)` polls every 3 s and treats an unanswered STATS as "not yet" rather than a failure; `expectWithin(ms, ok, what)` is the general async-condition poller the bed trim tests use (retries every 1 s, throws with the last value on timeout); `countedDeletes(s)` sums the paths that actually subtract from an owner's total (everything but the backfill's, which only indexes pre-existing rows). After a redeploy the boot accounting scan re-reads the whole `by_owner` CF at the slice budget's rate (minutes to tens of minutes under valgrind) — wait on `acctLoaded`/`backfillDone`, never a fixed sleep.
- **Local (&) channels need `LOCAL_CHANNELS`:** the bed confs set it FALSE (a `JOIN &x` gets no answer); flip it per run with oper `SET LOCAL_CHANNELS TRUE` (read the old value with `GET`, restore it in `afterAll`).
- **The hub's downlink order:** MAP lists the hub's downlinks newest link first, and the hub sends to them in that order. "The leaf is the hub's first downlink" means the leaf linked LAST: CONNECT the slot, then the leaf (the scratchpad `relink.py` does), or SQUIT and CONNECT the leaf alone. A restarted hub2 heads MAP until the next file stops it.
