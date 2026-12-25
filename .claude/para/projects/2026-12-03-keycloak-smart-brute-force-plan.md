# Keycloak address-aware brute-force detection — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Keycloak provider that counts failed password logins by where they came from, so strangers cannot lock an owner out of the places the owner logs in from; the IRC relays (fork ircd, X3) tell Keycloak the end user's address.

**Architecture:** A new standalone module `brute-force/` in the keycloak-webhook-spi repo replaces Keycloak's brute-force protector: pure decision classes (JUnit) behind a thin provider, plus `check-keycloak.sh`, which proves the module against any Keycloak version. The fork's `kc` sends `X-IRC-Client-Address` on the password grant; the fork ircd and X3 pass the address in. X3 keeps only the per-address part of rdrake's `kc-fail-limit` patch.

**Tech Stack:** Java 17 bytecode / Maven / JUnit 5 against Keycloak 26.4.7; bash + Docker + curl (check script); C + CMocka (fork ircd); C + `x3kc-test` (X3); Vitest (bed).

**Spec:** `.claude/para/projects/2026-12-03-keycloak-smart-brute-force-design.md` (approved 2026-12-03). Section numbers below (§) are the spec's. Read it before any task.

## Global Constraints

- Nothing is pushed, no PR is opened and nothing is said to rdrake on evilnet/x3#83 without the user's go. Local commits per task are expected. PRs, when allowed, are drafts.
- Names, exact: provider id `irc-brute-force`; SPI `bruteForceProtector`; client attribute `irc.relay` = `true`; header `X-IRC-Client-Address`; provider settings `shared-addresses`, `pool-factor` (default 3), `familiar-ttl` (default 2592000 s), `source-limit` (default 30), `source-window` (default 600 s), `ipv6-prefix` (default 64); X3 conf key `keycloak_fail_shared_sources`.
- Keycloak 26.4.7 is the version the module is written and baselined against (`keycloak.version` property, overridable).
- From Task 14 on (2026-12-05): prod runs Keycloak 26.8.1 or 26.8.2 (measured), so the module is written and baselined against **26.8.2**; every later `check-keycloak.sh` run in this plan uses `26.8.2` where the text says `26.4.7`. Keycloak 26.4.7 sources are under `<scratchpad>/kcsrc/src`, 26.8.2 sources under `<scratchpad>/kcsrc-26.8.2/src`.
- The module implements `BruteForceProtector`; it never extends `DefaultBruteForceProtector`, never sets `enabled=false` on a user, never uses a relay's own address as a source (§2 anti-goals).
- The existing keycloak-webhook-spi build (`pom.xml`, `src/`, `Dockerfile`) is not touched.
- `nefarious/ircd/kc/*.c` and `nefarious/include/kc/*.h` include no ircd header (`make check-kc-boundary`). X3's `src/kc/` is a byte-for-byte copy: change the ircd, copy, update `src/kc/SOURCE`; `tools/check-kc.sh` guards it.
- Branches and worktrees, one per repo, under the session scratchpad:
  - keycloak-webhook-spi: `feature/brute-force` off `evilnet/main`.
  - nefarious: `feat/kc-client-address` off `upstream/ircv3.2-upgrade` (never check `ircv3.2-upgrade` out).
  - x3: `feature/kc-client-address` off `feature/keycloak-backend` (99f1f90).
- Bed: `nefarious/` on a detached HEAD at the commit under test; rebuild with `scripts/dc.sh -l build nefarious nefarious2`; never raw `docker compose build`; never `down -v`.
- Tests: never the full Vitest suite; run from `tests/` as `IRC_HOST=localhost npm test -- <file>`; never two `npm test` at once.
- A deviation from the spec found while building is recorded in the spec and reported, not silently taken.

## Review Focus

1. **A header that is not exactly one address** (empty, `1.2.3.4, 5.6.7.8`, `[::1]`, `fe80::1%eth0`, CR/LF, 300 bytes) from a relay → unknown source, never a partial parse; and on the C side an address that is not plain address characters is not sent at all. Tests: Task 1 (`SourceResolverTest`), Task 6 (`test_client_addr_rejects_non_address`).
2. **Realm settings at zero** (`failureFactor` 0, `maxFailureWaitSeconds` 0 as on the bed today, `waitIncrementSeconds` 0) → no division by zero, no exception; a realm that cannot lock simply never locks. Test: Task 2 (`LockoutMathTest.zeroSettings`).
3. **A stored record that is missing a field or holds text where a number belongs** (older jar version, another writer) → treated as no record; a login is never failed with a server error because of it. Test: Task 3 (`RecordsTest.malformedIsAbsent`).
4. **A provider setting that is wrong** (`pool-factor` 0, `source-window` text, a bad CIDR) → Keycloak start fails with an error naming the setting and the value; never a silent default. Tests: Task 1 (`CidrListTest.invalidEntryNamed`), Task 4 (`SettingsTest`).
5. **Detection off in the realm** → the provider answers "not disabled" and stores nothing, for relay and web logins alike. Test: Task 4 (behaviour check `detection-off`).

---

## Part A — the Keycloak module (repo: keycloak-webhook-spi, dir `brute-force/`)

Package `net.afternet.keycloak.bruteforce`. File map:

| File | Responsibility |
|---|---|
| `brute-force/pom.xml` | standalone build, jar `keycloak-irc-brute-force-<ver>.jar` |
| `…/CidrList.java` | parse and match the shared-address list (pure) |
| `…/SourceResolver.java`, `Source.java` | relay/header/connection → source (pure) |
| `…/LockoutMath.java`, `Counter.java`, `LockSettings.java` | Keycloak's counting rule on plain values (pure) |
| `…/Records.java` | text↔record encoding for stored maps, key names (pure) |
| `…/Decision.java` | which records a failure counts on; whether a login is refused (pure) |
| `…/Settings.java` | provider settings, validated |
| `…/RecordStore.java` | reads/writes records through Keycloak's stores |
| `…/InFlight.java` | same-moment guard keyed by (user, source) |
| `…/IrcBruteForceProtector.java`, `…Factory.java` | the provider |
| `brute-force/check-keycloak.sh`, `check/realm.json`, `check/baseline/*.txt` | upgrade check (§6.1) |
| `brute-force/README.md` | install, settings, upgrade procedure |

### Task 1: Module scaffold and the source of a login

**Files:**
- Create: `brute-force/pom.xml`, `CidrList.java`, `Source.java`, `SourceResolver.java`
- Test: `brute-force/src/test/java/net/afternet/keycloak/bruteforce/CidrListTest.java`, `SourceResolverTest.java`

**Interfaces:**
- Produces:
  - `record Source(boolean known, String key)`; `Source.UNKNOWN` (`known=false`, `key="?"`). `key` is the normalised text: dotted IPv4, or the IPv6 prefix as lower-case hex of the first `ipv6Prefix` bits followed by `/<prefix>`.
  - `CidrList.parse(String csv)` → `CidrList`; throws `IllegalArgumentException` whose message contains the offending entry. Empty or null → matches nothing. `boolean contains(java.net.InetAddress a)`.
  - `SourceResolver.resolve(boolean relayClient, String headerValue, String connectionAddr, CidrList shared, int ipv6Prefix)` → `Source`.

- [ ] **Step 1: pom.** No parent. `groupId` `net.afternet.keycloak`, `artifactId` `keycloak-irc-brute-force`, version `1.0.0-SNAPSHOT`; properties `keycloak.version` = `26.4.7`, `maven.compiler.release` = `17`; `provided` dependencies `keycloak-server-spi`, `keycloak-server-spi-private`, `keycloak-services`, `org.jboss.logging:jboss-logging`; test dependency `junit-jupiter` 5.10.1; surefire 3.2.2. No shading (no bundled libraries).

- [ ] **Step 2: Write the failing tests**

```java
// CidrListTest
@Test void matches() {
    CidrList l = CidrList.parse("192.0.2.0/24, 2001:db8:1::/48,2001:db8:2:3:4::/80 ,198.51.100.7");
    assertTrue(l.contains(addr("192.0.2.200")));
    assertFalse(l.contains(addr("192.0.3.1")));
    assertTrue(l.contains(addr("198.51.100.7")));          // bare address = /32
    assertTrue(l.contains(addr("2001:db8:1:ffff::1")));    // shorter than /64
    assertTrue(l.contains(addr("2001:db8:2:3:4::9")));     // longer than /64
    assertFalse(l.contains(addr("2001:db8:2:3:5::9")));
    assertTrue(l.contains(addr("::ffff:192.0.2.9")));      // mapped IPv4 matches the v4 entry
}
@Test void emptyMatchesNothing() { assertFalse(CidrList.parse("").contains(addr("192.0.2.1"))); }
@Test void invalidEntryNamed() {
    var e = assertThrows(IllegalArgumentException.class, () -> CidrList.parse("192.0.2.0/24,10.0.0.0/33"));
    assertTrue(e.getMessage().contains("10.0.0.0/33"));
    assertThrows(IllegalArgumentException.class, () -> CidrList.parse("example.org/24")); // never a DNS lookup
}

// SourceResolverTest  (NONE = CidrList.parse(""))
@Test void relayWithHeader()   { assertEquals(new Source(true, "203.0.113.7"), resolve(true, "203.0.113.7", "10.1.2.9", NONE, 64)); }
@Test void relayWithoutHeader(){ assertEquals(Source.UNKNOWN, resolve(true, null, "10.1.2.9", NONE, 64)); }
@Test void relayNeverItsOwnAddress() {
    for (String h : new String[]{"", " ", "1.2.3.4, 5.6.7.8", "[::1]", "fe80::1%eth0", "1.2.3.4\r\nX: y", "999.1.1.1", "host.example", "x".repeat(300)})
        assertEquals(Source.UNKNOWN, resolve(true, h, "10.1.2.9", NONE, 64), h);
}
@Test void nonRelayIgnoresHeader() { assertEquals(new Source(true, "198.51.100.4"), resolve(false, "203.0.113.7", "198.51.100.4", NONE, 64)); }
@Test void mappedV4IsV4()      { assertEquals(new Source(true, "203.0.113.7"), resolve(true, "::ffff:203.0.113.7", "x", NONE, 64)); }
@Test void v6CountsByPrefix()  {
    assertEquals(resolve(true, "2001:db8:a:b:1::1", "x", NONE, 64), resolve(true, "2001:db8:a:b:ffff::2", "x", NONE, 64));
    assertNotEquals(resolve(true, "2001:db8:a:b::1", "x", NONE, 64), resolve(true, "2001:db8:a:c::1", "x", NONE, 64));
}
@Test void sharedBecomesUnknown() {
    CidrList shared = CidrList.parse("192.0.2.0/24,2001:db8:2:3:4::/80");
    assertEquals(Source.UNKNOWN, resolve(true, "192.0.2.5", "x", shared, 64));          // by header
    assertEquals(Source.UNKNOWN, resolve(false, null, "192.0.2.5", shared, 64));        // by connection
    assertEquals(Source.UNKNOWN, resolve(true, "2001:db8:2:3:4::9", "x", shared, 64));  // matched before the /64 collapse
}
@Test void unparsableConnectionIsUnknown() { assertEquals(Source.UNKNOWN, resolve(false, null, "not-an-address", NONE, 64)); }
```

- [ ] **Step 3: Run** `docker run --rm -v "$PWD/brute-force":/w -w /w maven:3.9-eclipse-temurin-21 mvn -q test` — expected: compile failure (classes missing).

- [ ] **Step 4: Implement.** Parse address literals by hand or with a literal-only parser; `InetAddress.getByName` on arbitrary text is forbidden (it resolves names). A header value is accepted only if, untrimmed, it is one IPv4 or IPv6 literal of at most 45 characters.

- [ ] **Step 5: Run the same command** — expected: all tests pass.

- [ ] **Step 6: Commit** `brute-force: module scaffold; the source of a login (relay header, shared addresses, /64)`.

### Task 2: The counting rule

**Files:**
- Create: `LockSettings.java`, `Counter.java`, `LockoutMath.java`
- Test: `LockoutMathTest.java`

**Interfaces:**
- Produces:
  - `record LockSettings(int failureFactor, int waitIncrementSeconds, int maxFailureWaitSeconds, long quickLoginCheckMillis, int minimumQuickLoginWaitSeconds, int maxDeltaTimeSeconds, boolean multiple)`; `LockSettings times(int factor)` returns a copy with `failureFactor × factor` (the pool).
  - `record Counter(int failures, long lastFailureMillis, long notBeforeSeconds)`; `Counter.NONE` = `(0, 0, 0)`; `boolean lockedAt(long nowMillis)` = `nowMillis / 1000 < notBeforeSeconds`.
  - `LockoutMath.fail(Counter c, LockSettings s, long nowMillis)` → `Counter`.
  - `record Window(int failures, long startMillis)`; `LockoutMath.failWindow(Window w, long windowSeconds, long nowMillis)` → `Window`; `LockoutMath.windowLocked(Window w, int limit, long windowSeconds, long nowMillis)` → `boolean`.

`fail` is Keycloak 26.4.7's `DefaultBruteForceProtector.failure()` with permanent lockout taken as off, on plain values:

```
delta = last > 0 ? now - last : 0
n = (delta > maxDelta * 1000) ? 0 : failures
n = n + 1
wait = multiple ? waitIncrement * (n / failureFactor)        // failureFactor 0 → wait = 0
                : waitIncrement * (1 + n - failureFactor)
quick = wait <= 0 && last > 0 && delta < quickLoginCheckMillis
if quick: wait = minimumQuickLoginWait
if wait > 0: wait = min(maxFailureWait, wait); notBefore = now / 1000 + wait   (else notBefore unchanged)
```

The source window is a fixed window: it starts at the first failure, ends `windowSeconds` later, and is locked while `failures >= limit` inside it; `limit` 0 = never locked.

- [ ] **Step 1: Write the failing tests** (settings `S` = factor 3, increment 60, max wait 900, quick check 1000 ms, quick wait 60, max delta 43200, linear):

```java
@Test void locksAtTheFactor() {
    Counter c = Counter.NONE; long t = 1_000_000_000L;
    c = fail(c, S, t); c = fail(c, S, t += 5000);
    assertFalse(c.lockedAt(t));
    c = fail(c, S, t += 5000);                       // third
    assertTrue(c.lockedAt(t));
    assertEquals(t / 1000 + 60, c.notBeforeSeconds());
    assertFalse(c.lockedAt(t + 60_000));
}
@Test void linearGrowsAndIsCapped() {
    Counter c = Counter.NONE; long t = 1_000_000_000L;
    for (int i = 0; i < 4; i++) c = fail(c, S, t += 5000);
    assertEquals(t / 1000 + 120, c.notBeforeSeconds());
    for (int i = 0; i < 40; i++) c = fail(c, S, t += 5000);
    assertEquals(t / 1000 + 900, c.notBeforeSeconds());
}
@Test void multipleLocksOnEachMultiple() {
    LockSettings m = new LockSettings(3, 60, 900, 1000, 60, 43200, true);
    Counter c = Counter.NONE; long t = 1_000_000_000L;
    for (int i = 0; i < 3; i++) c = fail(c, m, t += 5000);
    assertEquals(t / 1000 + 60, c.notBeforeSeconds());
    long third = c.notBeforeSeconds();
    c = fail(c, m, t += 5000);                       // 4/3 = 1 → still 60 from now
    assertEquals(t / 1000 + 60, c.notBeforeSeconds());
    assertTrue(c.notBeforeSeconds() > third);
}
@Test void quickLogin() {
    Counter c = fail(Counter.NONE, S, 1_000_000_000L);
    c = fail(c, S, 1_000_000_500L);                  // 500 ms later, below the factor
    assertEquals(1_000_000_500L / 1000 + 60, c.notBeforeSeconds());
}
@Test void resetAfterMaxDelta() {
    Counter c = Counter.NONE; long t = 1_000_000_000L;
    c = fail(c, S, t); c = fail(c, S, t += 5000);
    c = fail(c, S, t += 43_201_000L);
    assertEquals(1, c.failures());
}
@Test void poolFactor() { assertEquals(9, S.times(3).failureFactor()); }
@Test void zeroSettings() {
    for (LockSettings z : List.of(new LockSettings(0, 60, 900, 1000, 60, 43200, true),
                                  new LockSettings(0, 60, 900, 1000, 60, 43200, false),
                                  new LockSettings(3, 0, 0, 0, 0, 0, false))) {
        Counter c = Counter.NONE; long t = 1_000_000_000L;
        for (int i = 0; i < 10; i++) c = fail(c, z, t += 5000);   // no exception
    }
    Counter c = Counter.NONE; long t = 1_000_000_000L;            // the bed's realm today: max wait 0 → never locks
    LockSettings bed = new LockSettings(30, 60, 0, 1000, 0, 43200, false);
    for (int i = 0; i < 100; i++) c = fail(c, bed, t += 5000);
    assertFalse(c.lockedAt(t));
}
@Test void window() {
    Window w = new Window(0, 0); long t = 1_000_000_000L;
    for (int i = 0; i < 29; i++) w = failWindow(w, 600, t + i);
    assertFalse(windowLocked(w, 30, 600, t + 30));
    w = failWindow(w, 600, t + 30);
    assertTrue(windowLocked(w, 30, 600, t + 31));
    assertFalse(windowLocked(w, 30, 600, t + 600_001));           // window over
    assertEquals(1, failWindow(w, 600, t + 600_001).failures());  // a new window starts
    assertFalse(windowLocked(w, 0, 600, t + 31));                 // limit 0 = off
}
```

- [ ] **Step 2: Run** the Task 1 command — expected: compile failure.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** — expected: pass.
- [ ] **Step 5: Commit** `brute-force: the counting rule (Keycloak's, on plain values) and the source window`.

### Task 3: Records and the decision

**Files:**
- Create: `Records.java`, `Decision.java`
- Test: `RecordsTest.java`, `DecisionTest.java`

**Interfaces:**
- Consumes: `Source`, `Counter`, `Window`, `LockSettings`, `LockoutMath` (Tasks 1–2).
- Produces:
  - Keys (all `String`): `Records.pairKey(realmId, userId, source)` = `ircbf:p:<realmId>:<userId>:<source.key>`; `familiarKey(...)` = `ircbf:f:…`; `sourceKey(realmId, source)` = `ircbf:s:<realmId>:<source.key>`; `indexKey(realmId, userId)` = `ircbf:i:<realmId>:<userId>`.
  - `Records.encode(Counter, String generation)` → `Map<String,String>` (`n`, `last`, `nb`, `gen`); `Records.counter(Map)` → `Counter` or `null`; `Records.generation(Map)` → `String` or `null`; the same pair for `Window` (`n`, `start`); `record Index(String generation, long pairLockedUntilSeconds)` with `encode`/`index(Map)`. A null map, a missing field or a non-number → `null`.
  - `enum Kind { PAIR, POOL, SOURCE }`.
  - `Decision.countsOn(Source s, boolean familiar)` → `EnumSet<Kind>` (the §4.4 table).
  - `Decision.refusedBy(Source s, boolean familiar, Counter pair, boolean pairCurrent, Counter pool, Window source, int sourceLimit, long sourceWindowSeconds, long nowMillis)` → `Kind` or `null` (a `null` record = none). `pairCurrent` = the pair record's generation equals the index's.
  - `Decision.lockedForAdmin(Counter pool, Index index, boolean userRecordExists, long nowMillis)` → `boolean`.

The index holds a **generation** and the latest pair-lock end instead of the list of pair locks the spec's §4.4 describes: same behaviour, fixed size. It is written on every failure for the user (a fresh random generation when there is none), so a pair record always has a generation to carry. A pair lock counts only while its generation is the index's. When the per-user record is gone but an index exists, an admin unlocked: the store writes a new generation, so every earlier pair lock is ignored. (Recorded in the spec as a builder refinement in Task 5.)

- [ ] **Step 1: Write the failing tests**

```java
// DecisionTest
@Test void table() {
    Source k = new Source(true, "203.0.113.7");
    assertEquals(EnumSet.of(Kind.PAIR), countsOn(k, true));
    assertEquals(EnumSet.of(Kind.PAIR, Kind.POOL, Kind.SOURCE), countsOn(k, false));
    assertEquals(EnumSet.of(Kind.POOL), countsOn(Source.UNKNOWN, false));
    assertEquals(EnumSet.of(Kind.POOL), countsOn(Source.UNKNOWN, true));   // unknown is never familiar
}
// LOCKED = a Counter locked at NOW; OPEN = Counter.NONE; FULL = a Window at the limit inside its window
@Test void familiarIgnoresPoolAndSource() { assertNull(refusedBy(K, true, OPEN, true, LOCKED, FULL, 30, 600, NOW)); }
@Test void familiarStillLockedByItsOwnPair() { assertEquals(Kind.PAIR, refusedBy(K, true, LOCKED, true, OPEN, null, 30, 600, NOW)); }
@Test void strangerRefusedByPool()   { assertEquals(Kind.POOL, refusedBy(K, false, OPEN, true, LOCKED, null, 30, 600, NOW)); }
@Test void strangerRefusedBySource() { assertEquals(Kind.SOURCE, refusedBy(K, false, OPEN, true, OPEN, FULL, 30, 600, NOW)); }
@Test void unknownRefusedOnlyByPool() {
    assertEquals(Kind.POOL, refusedBy(Source.UNKNOWN, false, null, false, LOCKED, null, 30, 600, NOW));
    assertNull(refusedBy(Source.UNKNOWN, false, LOCKED, true, OPEN, FULL, 30, 600, NOW));
}
@Test void staleGenerationPairLockIgnored() { assertNull(refusedBy(K, false, LOCKED, false, OPEN, null, 30, 600, NOW)); }
@Test void expiredLockIsOpen() { assertNull(refusedBy(K, false, LOCKED, true, OPEN, null, 30, 600, NOW + 3_600_000)); }
@Test void adminSeesPoolOrPairLock() {
    assertTrue(lockedForAdmin(LOCKED, null, true, NOW));
    assertTrue(lockedForAdmin(OPEN, new Index("g1", NOW / 1000 + 60), true, NOW));
    assertFalse(lockedForAdmin(OPEN, new Index("g1", NOW / 1000 - 1), true, NOW));
    assertFalse(lockedForAdmin(OPEN, new Index("g1", NOW / 1000 + 60), false, NOW));   // unlocked by an admin
}

// RecordsTest
@Test void roundTrip() {
    Counter c = new Counter(4, 1_000_000_000L, 1_000_120L);
    assertEquals(c, Records.counter(Records.encode(c, "g1")));
    assertEquals("g1", Records.generation(Records.encode(c, "g1")));
}
@Test void malformedIsAbsent() {
    assertNull(Records.counter(null));
    assertNull(Records.counter(Map.of("n", "4")));
    assertNull(Records.counter(Map.of("n", "four", "last", "1", "nb", "2", "gen", "g")));
    assertNull(Records.index(Map.of("gen", "g")));
}
@Test void keysAreDistinctPerRealmUserSource() {
    Source a = new Source(true, "203.0.113.7");
    assertNotEquals(Records.pairKey("r1", "u1", a), Records.pairKey("r2", "u1", a));
    assertNotEquals(Records.pairKey("r1", "u1", a), Records.familiarKey("r1", "u1", a));
    assertTrue(Records.sourceKey("r1", a).startsWith("ircbf:s:"));
}
```

- [ ] **Step 2: Run** — expected: compile failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expected: pass.
- [ ] **Step 5: Commit** `brute-force: stored records and the decision (which records count, who is refused)`.

### Task 4: The provider, and the behaviour check that proves it

**Files:**
- Create: `Settings.java`, `RecordStore.java`, `InFlight.java`, `IrcBruteForceProtector.java`, `IrcBruteForceProtectorFactory.java`, `src/main/resources/META-INF/services/org.keycloak.services.managers.BruteForceProtectorFactory`
- Create: `brute-force/check-keycloak.sh`, `brute-force/check/realm.json`
- Test: `SettingsTest.java`; `check-keycloak.sh --behaviour 26.4.7`

**Interfaces:**
- Consumes: everything from Tasks 1–3.
- Produces:
  - `Settings.from(java.util.function.Function<String,String> get)` → `record Settings(CidrList shared, int poolFactor, long familiarTtlSeconds, int sourceLimit, long sourceWindowSeconds, int ipv6Prefix)`; reads `sharedAddresses`, `poolFactor`, `familiarTtl`, `sourceLimit`, `sourceWindow`, `ipv6Prefix` (Keycloak maps `shared-addresses` to `sharedAddresses`); throws `IllegalArgumentException("irc-brute-force: <setting>=<value>: <why>")`. Limits: `poolFactor` ≥ 1; `familiarTtl` ≥ 0; `sourceLimit` ≥ 0 (0 = off); `sourceWindow` ≥ 1; `ipv6Prefix` 1..128.
  - Factory: `getId()` = `irc-brute-force`; `order()` = 100; `init(Config.Scope)` builds `Settings` (an exception stops Keycloak's start); `create(session)` returns a new provider holding the session, the settings and the factory-wide `InFlight`.
  - `check-keycloak.sh [--interface|--behaviour] [--accept] <keycloak-version>`; default runs both layers; exit 0 = fits; each failed check prints `FAIL <check-name>: <what was expected, what happened>`; exit 1 at the end if any failed.

Provider behaviour (spec §4.3–§4.7), in the terms of Tasks 1–3:

- **Nothing happens** when `!realm.isBruteForceProtected()`: every method returns false / does nothing and stores nothing.
- **Relay client:** `session.getContext().getClient()` is non-null, not public, not bearer-only, and `"true".equals(client.getAttribute("irc.relay"))`. Header from `session.getContext().getRequestHeaders()`. Connection address from the `ClientConnection` argument, else `session.getContext().getConnection()`.
- **`isTemporarilyDisabled`:** with no authentication session in the context → `Decision.lockedForAdmin` (and, when an index exists without a per-user record, write a new generation). With one → resolve the source, read the records, `Decision.refusedBy`; if not refused, take the `InFlight` slot for `(userId, source.key)` (`userId` alone for an unknown source) and answer "disabled" if another thread holds it. The slot is released when the request's transaction completes (`enlistAfterCompletion`), commit or rollback; the same thread asking again gets it again. The map is bounded at 1000 entries, oldest dropped, as Keycloak's is.
- **`failedLogin`:** in its own transaction, synchronously (`KeycloakModelUtils.runJobInTransaction(session.getKeycloakSessionFactory(), …)`), so the count is stored before a waiting attempt is admitted: make sure the per-user record exists (`session.loginFailures().addUserLoginFailure`) and set its `lastIPFailure` to the source key; apply `LockoutMath.fail` to each record `Decision.countsOn` names (pair: realm settings, stored with the index's generation; pool: `settings.times(poolFactor)`, stored in the per-user record's `numFailures` / `lastFailure` / `failedLoginNotBefore`; source: `failWindow`); write the index on every failure, raising its `pairLockedUntilSeconds` when a pair locks. Lifespans: pair = max(`maxDeltaTimeSeconds`, seconds until its lock ends); index = the same for the latest lock, never shorter than the pair just written; source = `sourceWindow`.
- **`successfulLogin`:** known source → remove the pair record, put the familiar mark with lifespan `familiarTtl` (0 = no mark). Pool and source records are not touched.
- **`isPermanentlyLockedOut`:** true only for a user already disabled with attribute `disabledReason` = `permanentLockout`. **`cleanUpPermanentLockout`:** Keycloak's default body for such users (remove the attribute, and the per-user record when not temporarily disabled). With `realm.isPermanentLockout()` the provider logs one warning per realm that permanent lockout is not applied.
- **When a record locks:** an event `USER_DISABLED_BY_TEMPORARY_LOCKOUT` with `ipAddress` = the source key, the user id, detail `irc_bf_record` = `pair` / `pool` / `source`; each refusal is logged at info with user id, source key, kind and the relay's client id.
- A malformed stored record is treated as absent (Task 3); a store exception while **reading** in `isTemporarilyDisabled` is logged and answered "not disabled".

`check/realm.json` (realm `ircbf-check`): `bruteForceProtected` true, `failureFactor` 3, `waitIncrementSeconds` 60, `maxFailureWaitSeconds` 900, `maxDeltaTimeSeconds` 43200, `quickLoginCheckMilliSeconds` 1, `minimumQuickLoginWaitSeconds` 60, `permanentLockout` false; confidential client `relay` (secret `relay-secret`, direct grants on, attribute `irc.relay=true`); confidential client `plain` (secret `plain-secret`, direct grants on, no attribute); public client `web` (direct grants on); users `owner`, `other`, `third`, `fourth`, password `right-password`; events on (`eventsEnabled` true) for Task 5.

Behaviour layer: builds the jar in a Maven container with `-Dkeycloak.version=<v>`, starts `quay.io/keycloak/keycloak:<v>` (`start-dev --import-realm`, the jar in `/opt/keycloak/providers`, provider settings `shared-addresses=192.0.2.0/24`, `source-limit=8`), waits for readiness, runs these checks with `curl` against the token endpoint (`grant_type=password`) and the admin REST API, each with fresh state (the realm's `DELETE /admin/realms/ircbf-check/attack-detection/brute-force/users` plus a distinct fake address range per check), then removes the container:

| Check name | What it does | Passes when |
|---|---|---|
| `provider-active` | `GET /admin/serverinfo` | `providers.bruteForceProtector.providers` has `irc-brute-force` and it is the default |
| `stranger-locked-owner-open` | `relay` + header `198.51.100.1`: one right login as `owner`. Header `203.0.113.7`: 3 wrong, then the right password. Header `198.51.100.1`: the right password | 203.0.113.7 right password refused; 198.51.100.1 succeeds |
| `pool-caps-spread` | `relay`, 9 wrong for `owner` from 9 distinct addresses, then right password from a 10th; then from the familiar `198.51.100.1` | 10th refused; familiar succeeds; the 10th is still refused after that (the owner's success forgives nothing) |
| `nonrelay-header-ignored` | `plain` + header `203.0.113.9`: 3 wrong for `other`; then `plain` + header `203.0.113.10`: right password | refused (both counted under the connection's address) |
| `relay-no-header` | `relay`, no header: 3 wrong for `other`, then right password with no header; then `plain`: right password for `owner` | first succeeds (pool limit is 9, no pair); `plain` login succeeds (the caller's address was never locked) |
| `shared-is-unknown` | `relay` + header `192.0.2.5`: 3 wrong for `other`, then right password, same header | succeeds (no pair lock) |
| `source-limit` | `relay` + header `203.0.113.50`: 2 wrong for each of `owner`, `other`, `third`, `fourth` (8 failures, no pair reaches 3); then the right password for `other`, same header | refused |
| `parallel-two-addresses` | two right-password logins for `owner` at once, headers `198.51.100.1` and `198.51.100.2`, repeated 20 times | all 40 succeed |
| `detection-off` | set the realm's `bruteForceProtected` false; `relay` + header `203.0.113.60`: 5 wrong, then right | succeeds; `GET …/attack-detection/brute-force/users/{id}` shows `numFailures` 0 |

`detection-off` runs last and turns detection back on when done.

- [ ] **Step 1: Write `SettingsTest`**

```java
@Test void defaults() {
    Settings s = Settings.from(k -> null);
    assertEquals(3, s.poolFactor()); assertEquals(2_592_000L, s.familiarTtlSeconds());
    assertEquals(30, s.sourceLimit()); assertEquals(600L, s.sourceWindowSeconds()); assertEquals(64, s.ipv6Prefix());
}
@Test void badValuesNamed() {
    for (var bad : Map.of("poolFactor", "0", "sourceWindow", "soon", "ipv6Prefix", "129", "familiarTtl", "-1", "sharedAddresses", "10.0.0.0/33").entrySet()) {
        var e = assertThrows(IllegalArgumentException.class, () -> Settings.from(k -> k.equals(bad.getKey()) ? bad.getValue() : null));
        assertTrue(e.getMessage().contains(bad.getKey()) && e.getMessage().contains(bad.getValue()), e.getMessage());
    }
}
```

- [ ] **Step 2: Write `check/realm.json` and `check-keycloak.sh` with the behaviour layer** (the `--interface` layer prints `interface layer: not built yet` and exits 1 until Task 5).
- [ ] **Step 3: Run** `brute-force/check-keycloak.sh --behaviour 26.4.7` — expected: `FAIL provider-active` (no provider yet), exit 1.
- [ ] **Step 4: Implement** `Settings`, `RecordStore`, `InFlight`, the provider, the factory and the services file.
- [ ] **Step 5: Run** the unit tests, then `check-keycloak.sh --behaviour 26.4.7` — expected: every check passes; exit 0. Also confirm in the Keycloak log of that run whether it warns about an internal SPI, and note the exact line for the README.
- [ ] **Step 6: Commit** `brute-force: the provider (pair, pool, source and familiar records by where a login came from) and its behaviour check`.

### Task 5: What admins see, the interface check, the README

**Files:**
- Modify: `check-keycloak.sh` (two behaviour checks, the interface layer, `--accept`)
- Create: `brute-force/check/baseline/<class>.txt`, `brute-force/README.md`
- Modify: the spec, §4.4 (the index holds a generation and the latest lock end, not a list)

**Interfaces:**
- Consumes: Task 4's provider and script.

Four more behaviour checks:

| Check name | What it does | Passes when |
|---|---|---|
| `console-shows-pair-lock` | `relay` + header `203.0.113.20`: 3 wrong for `owner`; `GET /admin/realms/ircbf-check/attack-detection/brute-force/users/{owner id}` | `disabled` is true |
| `console-unlock-releases-pair` | then `DELETE` the same URL; `relay` + header `203.0.113.20`: right password | succeeds; the `GET` now shows `disabled` false |
| `event-carries-source` | `relay` + header `203.0.113.30`: 3 wrong for `owner`; `GET /admin/realms/ircbf-check/events?type=USER_DISABLED_BY_TEMPORARY_LOCKOUT` | an event with `ipAddress` `203.0.113.30` and `details.irc_bf_record` `pair` |
| `permanent-lockout-not-applied` | set the realm's `permanentLockout` true; `relay` + header `203.0.113.40`: 5 wrong for `third`; `GET /admin/realms/ircbf-check/users/{third id}`; then set it back | `enabled` is true; the Keycloak log has the provider's one warning |

Interface layer (no server): `mvn -q -Dkeycloak.version=<v> test` in a Maven container (a changed signature fails here); then `javap -cp <the version's jars from the local Maven repository>` for each class below, written to a temp dir and compared with `check/baseline/<simple name>.txt`. A difference prints `FAIL interface <class>` followed by the diff. `--accept` rewrites the baseline files instead of comparing and exits 0; the README says to read the diff first and re-run the behaviour layer after.

Classes: `org.keycloak.services.managers.BruteForceProtector`, `BruteForceProtectorFactory`, `BruteForceProtectorSpi`; `org.keycloak.models.UserLoginFailureProvider`, `UserLoginFailureModel`, `SingleUseObjectProvider`; `org.keycloak.models.utils.KeycloakModelUtils` (only the lines naming `runJobInTransaction`); `org.keycloak.models.RealmModel` (only the lines naming `BruteForce`, `PermanentLockout`, `FailureFactor`, `WaitIncrement`, `QuickLogin`, `MaxFailureWait`, `MaxDeltaTime`, `MaxTemporaryLockouts`).

README, for Rubin: what the module does in five lines; install (build, copy the jar, restart) and removal; the settings table with defaults; the client attribute and header; the proxy requirement (§4.9 step 0a: headers trusted, `X-Forwarded-For` replaced, `hostname` fixed); permanent lockout is not applied; the upgrade procedure (pin the version, run `check-keycloak.sh <new version>`, what a failure means, when `--accept` is right); the internal-SPI warning line Keycloak prints.

- [ ] **Step 1: Add the four behaviour checks; run** `check-keycloak.sh --behaviour 26.4.7` — expected: the new checks pass if Task 4 is right; a failure here is a Task 4 defect to fix in this task.
- [ ] **Step 2: Write the interface layer and `--accept`; run** `check-keycloak.sh --interface --accept 26.4.7`, then `check-keycloak.sh 26.4.7` — expected: exit 0.
- [ ] **Step 3: Prove the layer catches drift:** `check-keycloak.sh --interface 26.0.0` — expected: either exit 0 (interfaces equal) or `FAIL interface …` naming a class; record which in the README's upgrade section as the worked example. Then delete one line from a baseline file, run `--interface 26.4.7` — expected `FAIL interface`; restore the file.
- [ ] **Step 4: Write the README; update the spec's §4.4.**
- [ ] **Step 5: Commit** `brute-force: the console's lock status and unlock cover pair locks; check-keycloak.sh interface layer; README`.

---

### Task 14: Port the module to Keycloak 26.8 (prod's version) — runs after Task 5, before Task 11

Added 2026-12-05. Prod's Keycloak is 26.8.1 or 26.8.2; the module as built by Tasks 1–5 does not compile there. Spec: §4.1, §4.4 and §4.5 (the paragraphs dated 2026-12-05), §7 item 2.

**Files** (all under `brute-force/` in the keycloak-webhook-spi worktree):
- Modify: `pom.xml` (`keycloak.version` default `26.8.2`)
- Create: `src/main/java/net/afternet/keycloak/bruteforce/Categories.java`, `src/test/java/net/afternet/keycloak/bruteforce/CategoriesTest.java`
- Modify: `IrcBruteForceProtector.java`; `LockoutMath.java` and its test only if Step 2 finds a difference
- Modify: `check-keycloak.sh`, `check/realm.json`, `check/baseline/*`, `README.md`

**Interfaces:**
- Consumes: everything Tasks 1–5 built. Keycloak 26.8.2's `BruteForceProtector`:
  `void failedLogin(RealmModel, UserModel, ClientConnection, UriInfo, Set<String> authenticationCategories)` and
  `void successfulLogin(RealmModel, UserModel, ClientConnection, UriInfo, Set<String> authenticationCategories)`.
- Produces: `final class Categories` (no Keycloak types) with
  `static boolean countsFailure(Set<String> categories)` and `static boolean countsSuccess(Set<String> categories)`.

**Rules (decided; do not vary):**
1. Counted credential types, exact strings: `password`, `otp`, `recovery-authn-codes`.
2. `countsFailure(c)`: true when `c` is null, or when `c` contains at least one of the three. False when `c` is non-null and contains none (the empty set included).
3. `countsSuccess(c)`: true only when `c` is non-null and contains at least one of the three.
4. `failedLogin` returns before any lock, record or log when `countsFailure` is false. `successfulLogin` returns before any lock or record when `countsSuccess` is false. Both checks come after the existing `isBruteForceProtected` check.
5. The second-factor limit is not applied: the module never calls `incrementSecondaryAuthFailures`, `getNumSecondaryAuthFailures` or `clearPrimaryAndSecondaryAuthFailures`, and never disables a user. A failure whose set contains `otp` counts exactly as any other failure. When `realm.getMaxSecondaryAuthFailures() > 0`, the provider logs once per realm per node, independently of the permanent-lockout warning: `irc-brute-force: realm %s has a second-factor failure limit; this provider never disables a user and applies its temporary lockout rules only`.
6. Everything else the module does is unchanged: no change to the counting model, the record keys, the header rule, the same-moment slots or the update locks.

- [ ] **Step 1: Write `CategoriesTest` (failing).** Cases, as code: `countsFailure(null)` true; `countsFailure(Set.of())` false; `countsFailure(Set.of("password"))` true; `countsFailure(Set.of("otp"))` true; `countsFailure(Set.of("recovery-authn-codes"))` true; `countsFailure(Set.of("webauthn"))` false; `countsFailure(Set.of("webauthn","otp"))` true; `countsSuccess(null)` false; `countsSuccess(Set.of())` false; `countsSuccess(Set.of("password"))` true; `countsSuccess(Set.of("webauthn"))` false; `countsSuccess(Set.of("password","otp"))` true. One more test asserts the three strings equal Keycloak's `PasswordCredentialModel.TYPE`, `OTPCredentialModel.TYPE` and `RecoveryAuthnCodesCredentialModel.TYPE` and that the set equals `DefaultBruteForceProtector.ALLOWED_AUTHENTICATION_CATEGORIES`. Run the unit tests with `-Dkeycloak.version=26.8.2` — expected: compile failure (no `Categories`; the provider does not implement the interface).
- [ ] **Step 2: Compare Keycloak's own protector, 26.4.7 against 26.8.2,** method by method: `DefaultBruteForceProtector` (`failure`, `success`, `isTemporarilyDisabled`, `isPermanentlyLockedOut`, `cleanUpPermanentLockout`, `processLogin`) and `DefaultBlockingBruteForceProtector`. For each, write in the report whether the result differs for any input once permanent lockout and the second-factor counter are set aside. Where it differs, change the module's mirror (`LockoutMath.fail`, the provider's `cleanUpPermanentLockout`, the same-moment guard) and its tests to 26.8.2's behaviour. Also report: why `ClientConnection.getRemoteAddr` became a default method and whether `SourceResolver` is affected; who calls `UserLoginFailureProvider.updateWithLatestRealmSettings` and whether the module's records need anything from it; whether `TokenEndpoint` still authenticates the client before the grant and whether `AttackDetectionResource`'s unlock still removes the per-user record directly (the two interface facts).
- [ ] **Step 3: Implement** `Categories`, the two new signatures, rules 4 and 5; update comments that name 26.4.7. Run the unit tests — expected: all pass (the 81 existing plus the new ones).
- [ ] **Step 4: The check script.**
  - Narrow the `KeycloakModelUtils` baseline filter to the method `runJobInTransaction` itself, so `runJobInTransactionWithResult` is not captured.
  - Add behaviour check `otp-failure-never-disables`: `check/realm.json` gains a user `otpuser` with a password and a TOTP credential (6 digits, 30 s, HmacSHA1, a fixed secret); the check sets the realm's `maxSecondaryAuthFailures` to 2, sends `relay` + header `203.0.113.50` with the right password and `totp=000000` three times, reads `GET /admin/realms/ircbf-check/users/{otpuser id}`, then sets the limit back to 0. Passes when: each of the three is refused; `enabled` is true; the Keycloak log has the provider's second-factor warning exactly once. If the default direct-grant flow in 26.8.2 does not ask `otpuser` for a code, stop and report that instead of forcing it.
  - Add behaviour check `password-grant-success-is-counted`: `relay` + header `203.0.113.60`: 2 wrong then the right password for `owner`, then 2 wrong again and the right password. Passes when all right-password logins succeed (a success that was ignored would leave the pair record at 4 failures and the last login refused, the check realm's Max Login Failures being 3). If this fails because Keycloak passes no credential type for a password-grant success, stop and report: rule 3 would then need the user's ruling.
- [ ] **Step 5: Rebaseline and run.** `check-keycloak.sh --interface 26.8.2` first and read every difference against Step 2; then `check-keycloak.sh --interface --accept 26.8.2`; then `check-keycloak.sh 26.8.2` three times — expected: exit 0 each time. `check-keycloak.sh --interface 26.8.1` — expected: exit 0 (if not, report what differs). `check-keycloak.sh --interface 26.4.7` — expected: `FAIL interface build` (the worked example for the README).
- [ ] **Step 6: README.** The module is built for and checked against Keycloak 26.8.2 (26.8.1 by the interface layer); it does not build against 26.5 or older; the worked example of a failing check is 26.4.7; the second-factor limit is not applied (rule 5, with what that gives up, from the spec's §4.5); and correct the default numbers at the lines that say Max Login Failures is 3 "with the defaults": Keycloak's default Max Login Failures is 30, so the default pool limit is 90.
- [ ] **Step 7: Commit** `brute-force: Keycloak 26.8 (prod's line) -- login outcomes carry credential types; the second-factor limit is not applied`.

---

## Part B — the fork ircd (repo: nefarious)

### Task 6: `kc` sends the end user's address

**Files:**
- Modify: `ircd/kc/kc_keycloak.c:1544` (`kc_user_verify_password`), `include/kc/kc_keycloak.h:304`
- Test: `ircd/test/kc_keycloak_cmocka.c` (the fake at line 35–90 and new tests)

**Interfaces:**
- Produces: `int kc_user_verify_password_from(const char *username, const char *password, const char *client_addr, kc_grant_cb cb, void *data);` — `client_addr` NULL or `""` = no header. `kc_user_verify_password(u, p, cb, d)` stays and is `kc_user_verify_password_from(u, p, NULL, cb, d)`.
- The header is sent only when `client_addr` is an IPv4 or IPv6 literal (`inet_pton` accepts it as `AF_INET` or `AF_INET6`); anything else sends no header (and is not an error).

- [ ] **Step 1: Write the failing tests.** Add `char client_addr[64];` to `struct fake_req`, filled by the fake `kc_http_request` from the header line beginning `X-IRC-Client-Address: ` (`""` when absent).

```c
static void test_client_addr_header_sent(void **state)
{
    struct kc_config cfg = { "http://kc", "r", "cid", "sec", 0 };
    (void)state;
    assert_int_equal(kc_keycloak_init(&cfg), 0);
    assert_int_equal(kc_user_verify_password_from("u", "p", "2001:db8::7", grant_cb, NULL), 0);
    assert_string_equal(fake_reqs[0].client_addr, "2001:db8::7");
    assert_int_equal(kc_user_verify_password_from("u", "p", NULL, grant_cb, NULL), 0);
    assert_string_equal(fake_reqs[1].client_addr, "");
    assert_int_equal(kc_user_verify_password("u", "p", grant_cb, NULL), 0);
    assert_string_equal(fake_reqs[2].client_addr, "");
}

static void test_client_addr_rejects_non_address(void **state)
{
    static const char *bad[] = { "", "1.2.3.4\r\nX-Evil: 1", "1.2.3.4, 5.6.7.8", "host.example",
                                 "[::1]", "fe80::1%eth0",
                                 "1111:2222:3333:4444:5555:6666:7777:8888:9999:aaaa" };
    struct kc_config cfg = { "http://kc", "r", "cid", "sec", 0 };
    size_t i;
    (void)state;
    assert_int_equal(kc_keycloak_init(&cfg), 0);
    for (i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        assert_int_equal(kc_user_verify_password_from("u", "p", bad[i], grant_cb, NULL), 0);
        assert_string_equal(fake_reqs[i].client_addr, "");
    }
}
```

- [ ] **Step 2: Run** the kc CMocka suite the way the `nefarious-codebase` skill gives for one suite — expected: compile failure (`kc_user_verify_password_from` undeclared).
- [ ] **Step 3: Implement.** Document the function in `kc_keycloak.h` (what the header is for, that Keycloak believes it only from a client marked `irc.relay`).
- [ ] **Step 4: Run** the suite and `make check-kc-boundary` — expected: pass.
- [ ] **Step 5: Commit** `kc: the password grant can carry the end user's address (X-IRC-Client-Address)`.

### Task 7: The ircd passes the address, and its refused-login cache is per address

**Files:**
- Modify: `ircd/sasl_auth.c` — `authcache_hash` (227), `negcache_*` (251–340), the PLAIN path (1830–1886), the callback (1690, 1733); `include/sasl_auth.h:68`
- Test: `ircd/test/sasl_handler_cmocka.c` (the stub at 1124 and new tests)
- Modify: `nefarious/.claude/skills/sasl-keycloak/SKILL.md` and the testnet copy `.claude/skills/sasl-keycloak/SKILL.md`; `FEATURE_FLAGS_CONFIG.md` (testnet) if it describes the auth caches

**Interfaces:**
- Consumes: `kc_user_verify_password_from` (Task 6).
- Produces: the session gains `uint64_t neg_hash` (name + password + client address text); `cred_hash` (name + password) stays the key of the cache of good logins. The cache of refused logins is checked, filled and cleared with `neg_hash` only.

The address is the client's IP as text (`ircd_ntoa(&cli_ip(sptr))`), passed to `kc_user_verify_password_from` and mixed into `neg_hash`.

- [ ] **Step 1: Write the failing tests** in `sasl_handler_cmocka.c`. The stub gains `kc_user_verify_password_from`, which records the address in `next_addr`; the test fixture can set a client's IP.

```c
/** The grant carries the client's address. */
static void plain_passes_client_address(void **state)
/* client at 203.0.113.7 sends PLAIN: assert_string_equal(next_addr, "203.0.113.7") */

/** A password refused for one address is asked again for another. */
static void refused_login_cached_per_address(void **state)
/* client A (203.0.113.7): PLAIN u/pw, Keycloak answers invalid_grant -> 904.
 * client A again, same u/pw: 904 with NO new Keycloak request (cache hit).
 * client B (198.51.100.4), same u/pw: a Keycloak request IS made;
 * answer success -> 903, logged in. */
```

- [ ] **Step 2: Run** that suite — expected: `plain_passes_client_address` fails (empty address), `refused_login_cached_per_address` fails at "a Keycloak request IS made".
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the suite and the whole `make check` unit run — expected: pass.
- [ ] **Step 5: Update both copies of the `sasl-keycloak` skill** (the address header, the per-address refused cache and why: a lock answers like a wrong password).
- [ ] **Step 6: Commit** `sasl: the Keycloak login carries the client's address; refused logins are cached per address`.

---

## Part C — X3 (repo: x3)

### Task 8: Only the per-address limit of rdrake's patch

**Files:**
- Branch: `feature/kc-client-address` off 99f1f90; `git cherry-pick df88cee a4b3a4c` (rdrake's authorship kept), then one commit of ours on top
- Modify: `src/x3kc_pure.c`, `src/x3kc_pure.h`, `src/nickserv.c`, `src/nickserv.h`, `x3.conf.example`
- Test: `src/x3kc-test.c`

**Interfaces:**
- Produces (replacing the patch's): `struct x3kc_throttle_limits { int src_limit, src_period; };` `enum x3kc_throttle_verdict { X3KC_THROTTLE_OK, X3KC_THROTTLE_SOURCE };` `x3kc_throttle_check(has_src, src, now, lim)`, `x3kc_throttle_admit(has_src, src, now, lim, int *src_charged)`, `x3kc_throttle_refund(src, at, src_charged, now, lim)`; `x3kc_throttle_seed`, `x3kc_throttle_source`, `x3kc_throttle_loc_source`, `x3kc_throttle_hash`, `x3kc_throttle_counts` unchanged. `x3kc_throttle_failed(has_src, src, now, lim)` stays for the tests. Gone: `x3kc_throttle_account`, `x3kc_throttle_succeeded`, `X3KC_THROTTLE_ACCOUNT`, the known-source table, conf keys `keycloak_fail_account_limit`, `keycloak_fail_account_period`, `keycloak_known_source_ttl`.
- A login with no address is never limited here (it has no source to count).

- [ ] **Step 1: Rewrite the asserts in `x3kc-test.c` first:** delete the account-limit and known-source asserts; keep every source-limit, charge/refund and timeout-keeps-its-charge assert, adapted to the new signatures; add:

```c
/* No account limit: many sources, one failure each, are all let through. */
for (i = 0; i < 50; i++) {
    snprintf(text, sizeof(text), "203.0.113.%d", i + 1);
    CHECK(x3kc_throttle_source(text, &src));
    CHECK(x3kc_throttle_admit(1, src, now, &lim, &charged) == X3KC_THROTTLE_OK);
}
/* No address: never limited. */
for (i = 0; i < 50; i++)
    CHECK(x3kc_throttle_admit(0, 0, now, &lim, &charged) == X3KC_THROTTLE_OK);
```

(`CHECK` = whatever assert macro the file already uses.)

- [ ] **Step 2: Run** `make check` in `src/` — expected: compile failure.
- [ ] **Step 3: Implement** the trim in the pure file, `nickserv.c` (the ticket loses `acct`, `acct_charged`; `kc_throttle_settle` no longer marks an address known), `nickserv.h`, and `x3.conf.example`: keep the per-address text; delete the per-account and known-source options and the closing advice about Keycloak's settings ("set Keycloak's … so that IRC's rate cannot reach a lock"); say that Keycloak's own detection, with the `irc-brute-force` module, does the per-account part.
- [ ] **Step 4: Run** `make check` — expected: pass.
- [ ] **Step 5: Commit** `nickserv: only the per-address limit on failed Keycloak logins; Keycloak counts per account`.

### Task 9: Shared addresses skip X3's limit

**Files:**
- Modify: `src/x3kc_pure.c`, `src/x3kc_pure.h`, `src/nickserv.c`, `src/nickserv.h`, `x3.conf.example`
- Test: `src/x3kc-test.c`

**Interfaces:**
- Produces: `int x3kc_cidrs_parse(const char *const *entries, unsigned int count, const char **bad);` (replaces the loaded list; 0 and `*bad` = the offending entry on failure, the old list kept) and `int x3kc_cidrs_contain(const char *address_text);` (the address before any /64 collapse; v4-mapped IPv6 matches an IPv4 entry). Conf key `keycloak_fail_shared_sources`, a string list, default empty.
- `kc_throttle_admit` in `nickserv.c`: an address inside the list is admitted without being counted.
- A bad entry at load or rehash: an error in the log naming it, the previous list stays in force.

- [ ] **Step 1: Write the failing asserts** — the same cases as Task 1's `CidrListTest.matches` / `invalidEntryNamed`, in C, plus: with `203.0.113.0/24` listed and `src_limit` 2, 10 admits from `203.0.113.9` are all `X3KC_THROTTLE_OK` and a later admit from unlisted `198.51.100.1` still counts normally.
- [ ] **Step 2: Run** `make check` — expected: compile failure.
- [ ] **Step 3: Implement**; document the key in `x3.conf.example` (what a shared address is, that the list must be the same as the Keycloak module's `shared-addresses`, kept in step by hand).
- [ ] **Step 4: Run** `make check` — expected: pass.
- [ ] **Step 5: Commit** `nickserv: keycloak_fail_shared_sources -- shared addresses skip the per-address limit`.

### Task 10: X3 tells Keycloak the address

**Files:**
- Modify: `src/kc/*` (copied from the nefarious worktree at Task 6's commit), `src/kc/SOURCE`
- Modify: `src/x3kc.c:561` and `src/x3kc.h:100` (`x3kc_login`), `src/x3kc_pure.c/.h`, `src/nickserv.c:3715` and `:4197`
- Test: `src/x3kc-test.c`; `tools/check-kc.sh <nefarious worktree>`

**Interfaces:**
- Consumes: `kc_user_verify_password_from` (Task 6).
- Produces: `void x3kc_login(const char *account, const char *password, const char *client_addr, x3kc_login_cb cb, void *data);` (`client_addr` NULL = none); `int x3kc_loc_address(const char *userhost, char *out, size_t outlen);` — the address text from `ident@host:ip` or `ident@[host]:ip`; 1 and `out` filled when there is one, 0 and `out[0] = '\0'` otherwise.
- `AUTH` passes the user's IP as text when `irc_in_addr_is_valid(user->ip)`; login-on-connect and SASL pass `x3kc_loc_address()`'s result, NULL when 0.

- [ ] **Step 1: Write the failing asserts**

```c
CHECK(x3kc_loc_address("ident@host.example:203.0.113.7", buf, sizeof buf) == 1 && !strcmp(buf, "203.0.113.7"));
CHECK(x3kc_loc_address("ident@[2001:db8::1]:2001:db8::1", buf, sizeof buf) == 1 && !strcmp(buf, "2001:db8::1"));
CHECK(x3kc_loc_address("ident@host.example", buf, sizeof buf) == 0 && buf[0] == '\0');
CHECK(x3kc_loc_address("ident@host.example:not-an-address", buf, sizeof buf) == 0);
CHECK(x3kc_loc_address(NULL, buf, sizeof buf) == 0);
CHECK(x3kc_loc_address("ident@host:203.0.113.7", buf, 4) == 0);   /* too small: none, not a cut address */
```

- [ ] **Step 2: Run** `make check` — expected: compile failure.
- [ ] **Step 3: Copy `kc`** from the nefarious worktree (the file list in `src/kc/SOURCE`), update `SOURCE` to Task 6's commit and subject (a local commit until the fork ships; `SOURCE` is corrected at ship time if the hash changes on rebase). Implement the rest; `x3kc_throttle_loc_source` and `x3kc_loc_address` share one parser.
- [ ] **Step 4: Run** `make check` and `tools/check-kc.sh <nefarious worktree>` — expected: pass, no drift.
- [ ] **Step 5: Commit** `nickserv: Keycloak logins carry the user's address (X-IRC-Client-Address)`.

---

## Part D — the bed (repo: testnet)

### Task 11: The bed runs the module

**Files:**
- Modify: `docker-compose.yml:893-904` (`keycloak-spi-build`), the `keycloak` service's environment
- Modify: `scripts/setup-keycloak.sh:388-405` (`x3-services` client attributes)
- Modify: `tests/src/helpers/x3-keycloak.ts` (`kcAdmin`)

**Interfaces:**
- Produces, in `kcAdmin`:
  - `setBruteForce(on: boolean): Promise<void>` — realm `bruteForceProtected`, and when on: `failureFactor` 3, `waitIncrementSeconds` 60, `maxFailureWaitSeconds` 900, `maxDeltaTimeSeconds` 43200, `quickLoginCheckMilliSeconds` 1, `minimumQuickLoginWaitSeconds` 60, `permanentLockout` false.
  - `clearBruteForce(): Promise<void>` — `DELETE …/attack-detection/brute-force/users`.
  - `bruteForceStatus(id: string): Promise<{ numFailures: number; disabled: boolean }>`.
  - `unlockUser(id: string): Promise<void>`.
  - `relayGrant(username: string, password: string, clientAddr?: string): Promise<{ ok: boolean; error?: string }>` — password grant as `x3-services` with its secret, header `X-IRC-Client-Address` when `clientAddr` is given.
- The realm stays with detection **off** outside the tests that turn it on (other tests fail logins on purpose).

- [ ] **Step 1:** `keycloak-spi-build` also builds `brute-force/` (`cd /build/brute-force && mvn -q package -DskipTests`) and copies `keycloak-irc-brute-force-*.jar` to `/providers/`, removing an older one first. Point the bed's `keycloak-webhook-spi` checkout at the worktree branch (detached at its tip).
- [ ] **Step 2:** `x3-services` gets attribute `"irc.relay": "true"` in `setup-keycloak.sh` (both the create and the update path).
- [ ] **Step 3:** Recreate: `scripts/dc.sh up -d --force-recreate keycloak-spi-build`, then the Keycloak services (memory: a stale SPI build is a known trap). Verify: `GET /admin/serverinfo` lists `irc-brute-force` as the default `bruteForceProtector`; the client shows the attribute.
- [ ] **Step 4:** Add the `kcAdmin` methods; extend `tests/src/services/x3-keycloak-helpers.smoke.test.ts` with one case: `setBruteForce(true)`, three `relayGrant(user, 'wrong', '203.0.113.7')`, `bruteForceStatus(id).disabled === true`, `unlockUser(id)`, `disabled === false`, `setBruteForce(false)` in `afterAll`. Run it: `cd tests && IRC_HOST=localhost npm test -- src/services/x3-keycloak-helpers.smoke.test.ts` — expected: pass.
- [ ] **Step 5: Commit** `bed: Keycloak runs the irc-brute-force module; x3-services is a relay client; kcAdmin brute-force helpers`.

### Task 12: The IRC paths, end to end

**Files:**
- Bed: `nefarious/` detached at a throwaway merge of the fork tip and `feat/kc-client-address`; X3 image built from `feature/kc-client-address`; rebuild `nefarious`, `nefarious2`, `x3`
- Modify: `data/x3.conf` (`keycloak_fail_shared_sources`)
- Create: `tests/src/services/keycloak-brute-force.test.ts`

**Interfaces:**
- Consumes: Task 11's `kcAdmin` methods; the existing account pool, `createX3Client`, SASL helpers.

`beforeAll`: `setBruteForce(true)`; `afterAll`: `clearBruteForce()`, `setBruteForce(false)`. Each case uses its own pool account and its own fake stranger addresses (`203.0.113.x`), and calls `clearBruteForce()` first.

Cases (spec §6):

1. **SASL, fork server:** the owner logs in by SASL PLAIN on `nefarious` (familiar now). Nine `relayGrant(owner, 'wrong', 203.0.113.<1..9>)` lock the pool. A tenth stranger address with the right password is refused. The owner then logs in by SASL PLAIN on **`nefarious2`** and succeeds. (Only true if the ircd sent the address: without it the login is an unknown source and the locked pool refuses it. `nefarious2` because `nefarious` would answer from its cache of good logins without asking Keycloak; both see the test host at the same address.)
2. **AUTH through X3:** the same shape, the owner's first and last logins by `AUTH` through AuthServ.
3. **One stranger, one pair:** three `relayGrant(owner, 'wrong', '203.0.113.20')`; the right password from `203.0.113.20` is refused; from `203.0.113.21` it succeeds.
4. **Non-relay header ignored:** password grants as the public `irc-client` with the header set to two different addresses, three wrong then one right: the right one is refused.
5. **Relay with no header:** three `relayGrant(owner, 'wrong')` then `relayGrant(owner, right)` succeeds; a web grant as `irc-client` for another account succeeds (the relay's address was never locked).
6. **Two at once:** `Promise.all` of the owner's right-password `relayGrant` from two addresses, twenty rounds: all succeed.
7. **Console unlock:** case 3's lock, then `unlockUser`, then the right password from `203.0.113.20` succeeds.
8. **X3 does not limit a listed address:** the bed's X3 conf lists the bed's docker subnets in `keycloak_fail_shared_sources` (see below). Eleven wrong `AUTH`s for one account from the test host, `clearBruteForce()`, then the right password by `AUTH` succeeds.

Every test client reaches X3 from the same address, so rdrake's limit (10 failures per 10 minutes per address) would refuse every Keycloak login in the suite after ten failures anywhere. The bed's X3 conf therefore lists the bed's docker subnets (the `service-debugging` skill has them) as shared. The limit itself is proven by `x3kc-test` (Task 8), not on the bed.

Not automated here: "removing the jar restores the default" (it needs a Keycloak restart mid-suite); verify it once by hand in this task and write the result in the task report. Keycloak's shared-address list is covered by the module's own check (Task 4) and stays empty on the bed.

- [ ] **Step 1: Write the test file** with the eight cases.
- [ ] **Step 2: Run** it against the bed **before** rebuilding the ircd and X3 (still the old binaries): `cd tests && IRC_HOST=localhost npm test -- src/services/keycloak-brute-force.test.ts` — expected: cases 1 and 2 fail at the owner's last login (no address sent); 3–8 pass.
- [ ] **Step 3: Rebuild** (`scripts/dc.sh -l build nefarious nefarious2 x3`, then up) and run again — expected: all eight pass. Add `keycloak_fail_shared_sources` with the bed's docker subnets to `data/x3.conf`; X3's conf on the bed lives in a volume that a rebuild does not refresh, so follow memory `project_x3_type9_and_stale_conf.md` to get the new conf in, and confirm in X3's log that the key was read.
- [ ] **Step 4: Run the neighbours** that share the code touched: `src/services/x3-keycloak-autocreate.test.ts` and the SASL PLAIN tests the `test-writing` skill lists for the local Keycloak tier — expected: pass.
- [ ] **Step 5: Remove the jar by hand, restart Keycloak, confirm** `serverinfo` shows `default-brute-force-detector` and case 3's lock now locks the whole account; put the jar back; note the result.
- [ ] **Step 6: Commit** `tests: keycloak-brute-force -- strangers do not lock an owner out of a familiar address (SASL, AUTH, grants), pair/pool/unlock, X3's per-address limit`.

### Task 13: Close-out

**Files:**
- Modify: `.claude/para/areas/deferred-items.md` (verify the iauthd-ts entry is there), `FEATURE_FLAGS_CONFIG.md` (the X3 key, the header, the Keycloak module's settings), `.claude/skills/sasl-keycloak/SKILL.md` if Task 7 left anything, the spec's status line
- Memory: `project_x3_keycloak_backend.md`

- [ ] **Step 1:** Update the docs above; the spec's status becomes "built, not shipped" with the branch names and tips.
- [ ] **Step 2:** Run `brute-force/check-keycloak.sh 26.4.7` once more from the final tip — expected: exit 0.
- [ ] **Step 3:** Report to the user: what is built, on which local branches, the test results, the spec deviations (the index's generation), and the list of things that wait for a go — the pushes, the draft PRs (keycloak-webhook-spi, the fork, X3), the reply to rdrake on #83, and Rubin's five confirmations (§7).
- [ ] **Step 4: Commit** the testnet docs: `docs: Keycloak address-aware brute-force detection (module, header, X3 key)`.

---

## Order and dependencies

Tasks 1 → 2 → 3 → 4 → 5 → 14 (the module stands alone after 14; Task 14 was added 2026-12-05 for prod's Keycloak 26.8). Task 6 → 7 (fork). Task 8 → 9 → 10, where 10 needs 6's commit. Task 11 needs 14 (and, because the module no longer builds against 26.4.7, the bed's Keycloak at 26.8.2: a bed change that waits for the user's word); Task 12 needs 7, 10 and 11; Task 13 last. Parts A, B and Tasks 8–9 are independent of each other.
