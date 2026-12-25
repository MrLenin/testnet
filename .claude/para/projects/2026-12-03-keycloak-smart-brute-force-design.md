# Keycloak brute-force detection that knows where a login came from — design

Date: 2026-12-03. Status: **pushed 2026-12-05, not installed in prod** (approved by the user 2026-12-03 23:55; the go to push 2026-12-05 14:51). Module: draft PR evilnet/keycloak-webhook-spi#3, branch `feature/brute-force` (tip `9da192b`, for Keycloak 26.8.2). Fork ircd: on `ircv3.2-upgrade` at `759c4b53`. X3: draft PR evilnet/x3#91, branch `feature/kc-client-address` on MrLenin (tip `423fadc`; contains #83 at `2293852`, rdrake's two commits first; to be rebased when #83 merges). Testnet `main` records all three. Prod: nothing installed; §4.8 and §7 still apply. Plan `2026-12-03-keycloak-smart-brute-force-plan.md`; changes made during the build are marked "2026-12-04" below.

Markers: **[decided]** = the user said so. **[my call]** = chosen by the author,
not ruled on; check these. **[builder]** = left to whoever implements it.
**[assumed]** = about production, taken as true so the design can go ahead;
Rubin confirms (§7).

## 1. Intent

rdrake's review of evilnet/x3#83 (comment of 2026-12-03 01:05Z) found that in
Keycloak mode every IRC password login reaches Keycloak from the relay's own
address: X3 for AuthServ `AUTH`, login-on-connect and SASL PLAIN from legacy
servers, and each fork ircd for its local SASL tier. Keycloak's brute-force
detection counts failures **per user only**, so:

- with it on, anyone who knows an account name can lock its owner out, from
  the web login or through any IRC relay;
- with it off, nothing limits guessing across connections, and the web login is
  a real guessing endpoint.

The user's direction (2026-12-03): keep Keycloak's detection **on** [decided]
and make it smarter rather than limiting in X3 alone. The model is what the
large hosted IAMs moved to (Entra "smart lockout": familiar and unfamiliar
locations counted apart; Auth0: lock a user+address pair): strangers' failures
must not lock the owner out of the places the owner logs in from.

That needs the end user's address for IRC logins. The relays know it; Keycloak
does not. The relays pass it in a header that Keycloak believes **only from an
authenticated confidential client marked as a relay** (option (a)) [decided].

## 2. Goals, non-goals, anti-goals

**Goals**

1. Failures from strangers do not lock the owner out at an address the owner
   has logged in from recently ("familiar"), on the web or on IRC.
2. One stranger address guessing at one account is stopped after the realm's
   usual number of failures, without affecting anyone else.
3. Guessing spread over many addresses is still capped per account.
4. Guessing one password across many accounts from one address (spraying) is
   capped, including through a relay, where a reverse proxy cannot see the
   address.
5. Parallel legitimate logins to one account from different addresses are not
   refused (see §4.6).
6. Installing the jar turns the behaviour on; removing it restores Keycloak's
   default. A Keycloak upgrade that breaks it costs a rebuild of one small jar,
   not of the webhook/SCRAM jar [decided: separate module].
7. Admins keep using the realm's normal Brute Force Detection settings and the
   console's per-user lock status and unlock button.
8. Before an upgrade, one command against the new Keycloak version says whether
   the module still fits, and if not, which assumption broke (§6.1) [decided:
   a verification script; its shape is my call].

**Non-goals**

- Trusting `X-Forwarded-For` from relays (option (b)) [decided against].
- Rewriting Keycloak's own `LOGIN_ERROR` events: they keep showing the relay's
  address for IRC logins. This provider's own lockout events carry the end
  user's address (§4.7).
- Rate limiting logins for names that do not exist in Keycloak (Keycloak's
  detection never sees them; unchanged).
- SASL EXTERNAL, OAUTHBEARER, or anything that is not a password check.
- `iauthd-ts`'s Keycloak provider (`nefarious/tools/iauthd-ts/src/auth/
  providers/keycloak.ts`, also in upstream) is a fourth password relay. Prod's
  IAuth is DNSBL only and never handles SASL (user, 2026-11-21), so it is not
  on the prod path. Anyone who runs it with Brute Force Detection on gets the
  anti-goal below (its logins count under the iauthd host's address); making
  it a relay (confidential client + the header) is a follow-up for the
  deferred register.
- Persisting familiar addresses across a restart of a single-node Keycloak
  (they live in Keycloak's clustered in-memory store; see §4.4).
- SASL SCRAM-SHA-256 on the fork ircd [final review, 2026-12-05]: the ircd
  checks the proof itself, against keys it reads with the admin API, so its
  failures never reach Keycloak and nothing in Keycloak counts them, with or
  without the module. Off in prod; turning it on needs a limit of its own
  (deferred register).
- The fork ircd's cache of good logins [final review, 2026-12-05;
  pre-existing]: `sasl_handle_plain()` answers from it (`SASL_POSCACHE_TTL`,
  300 s after a login on that server) before asking Keycloak, so for up to
  that lifetime a guess equal to the right password is accepted on that
  server even while Keycloak has its source locked; only `SASL_MAX_FAILURES`
  and the connection throttles limit those tries. "A lock refuses the right
  password too" is not claimed for the fork's SASL (deferred register).

**Anti-goals (a failure even if it works)**

- A web client gets any say over which address it is counted under.
- A relay that sends no address makes every IRC login share one counter keyed
  by the relay's address (that would let one stranger lock every IRC user, or
  one spraying limit shut IRC logins off network-wide).
- The provider disables an account (`enabled=false`) because of strangers'
  failures.
- Memory that grows without bound per user and address pair.

## 3. Facts this rests on (Keycloak 26.4.7, read from the source 2026-12-03)

[2026-12-05: prod runs Keycloak 26.8.1 or 26.8.2 and the module is now built
for 26.8.2. Four facts below changed between 26.4.7 and 26.8.2, each read from
the 26.8.2 source and measured on a real 26.8.2: the two login-outcome methods
take the credential types (§4.4); the per-user record expires (§4.4); the
realm has a second-factor failure limit (§4.5); the password grant answers a
wrong password and a refused login with HTTP 400, where 26.4.7 answered 401.
The rest of this section was re-checked on 26.8.2 by `check-keycloak.sh`.]

- `BruteForceProtector` (5 methods) and `BruteForceProtectorFactory` live in
  `keycloak-server-spi-private`; `BruteForceProtectorSpi.isInternal()` is true.
  Not a stable API: expect to check it on each Keycloak upgrade.
- The default factory (`default-brute-force-detector`) returns one shared
  instance; `create(KeycloakSession)` is called per session, so a custom factory
  can hand out a per-session provider that holds the session.
- `failedLogin(realm, user, ClientConnection, UriInfo)` and `successfulLogin`
  are called on the request thread (`AuthenticationProcessor.logFailure()`,
  `AuthenticationManager.logSuccess()`); the default then records on the
  `bruteforce` executor in its own transaction.
  `isTemporarilyDisabled(session, realm, user)` and `isPermanentlyLockedOut`
  get the session; `session.getContext()` carries the connection, the request
  headers and the client.
- In the password grant the client is authenticated first
  (`TokenEndpoint.checkClient()` → `AuthorizeClientUtil.authorizeClient()`,
  which calls `session.getContext().setClient(client)`). A **public** client
  passes that step without a secret, so "authenticated" means "not public"
  **and at the token endpoint**. [corrected during the build, 2026-12-04]
  Other paths also put a client in the context without authenticating it:
  the browser login sets it from the request's `client_id`, and nothing in
  the context says whether the client authenticated. The token endpoint runs
  `checkClient()` for every grant except UMA and pre-authorized code, before
  it hands the request to the grant, and refuses a bearer-only client; so a
  password grant at the token endpoint means the client authenticated (or the
  request has already failed). The upgrade check reads this order from each
  version's bytecode (§6.1).
- Failures are stored per user id (`UserLoginFailureProvider`, public SPI;
  key = realm id + a string). Entries have **no expiry**
  (`SessionTimeouts.getLoginFailuresLifespanMs` returns the immortal flag), and
  a successful login only zeroes the counts (`clearFailures()`), it does not
  remove the entry. An entry goes only when the user is deleted, an admin
  unlocks the user or clears all, or a permanent lockout is cleaned up. With
  Keycloak's own key (one per user) that is bounded by the number of accounts:
  at most one small entry per account that has failed since the cache was last
  emptied (embedded Infinispan keeps it in memory, so a single-node restart
  empties it). An attacker can only add entries for accounts that exist. Keys
  per user **and address** there would be bounded by nothing and never go
  away, so this design keeps only the per-user pool record there.
  `SingleUseObjectProvider` (public SPI) stores string maps with a lifespan,
  clustered, with `putIfAbsent`/`replace`.
- The default **blocking** protector (`allowConcurrentRequests` false, the
  default) refuses a login as "temporarily disabled" while another login for
  the same user is in progress on that node (keyed by user id only; the password
  grant creates an auth session, so it applies). The fork ircd's cache of good
  logins usually hides this for reconnecting devices (user, 04:51), but X3 has
  no such cache and a first login or an expired cache entry is not covered:
  not something to rely on.
- Admin console unlock (`AttackDetectionResource`) calls
  `session.loginFailures().removeUserLoginFailure(...)` directly, not through
  the provider.
- The fork's `kc` sends the password grant from one place,
  `kc_user_verify_password(username, password, cb, data)` in
  `nefarious/ircd/kc/kc_keycloak.c`; callers: fork `sasl_auth.c:1886`, X3
  `src/x3kc.c:587` (X3 copies `kc` verbatim from the fork).
- Both ircds send the client address to X3 as `ident@host:ip`, with an IPv6
  host in brackets (fork `m_authenticate.c:479/576`, upstream `s_auth.c:504`,
  `m_authenticate.c:138`). AuthServ `AUTH` has the user's IP from P10.
- The bed realm has detection off (`scripts/setup-keycloak.sh:101,133`).

## 4. Design

### 4.1 Where it lives [decided: separate module; layout my call]

A new directory `brute-force/` in the `keycloak-webhook-spi` repo with its own
standalone `pom.xml` (no parent pom), building its own jar, e.g.
`keycloak-irc-brute-force-<ver>.jar`. The existing build is not touched (an
open draft PR, keycloak-webhook-spi#2, sits on it). Rubin installs the jar
next to the existing one; removing it reverts to Keycloak's default.

`keycloak.version` in the new pom defaults to the bed's 26.4.7 (the version
the §3 facts were read from) and is overridable on the command line; the jar
for prod is built with prod's version after `check-keycloak.sh` passes against
it [assumed: prod runs a 26.x that passes, §7].

[2026-12-05: prod runs Keycloak 26.8.1 or 26.8.2 (measured, §7 item 2), where
the module as first built does not compile. The module is ported to the 26.8
interface and `keycloak.version` defaults to 26.8.2 from then on; it no longer
builds against 26.4.7. What differs in 26.8.2, read from its source:
`failedLogin` and `successfulLogin` take a fifth argument, the set of
credential types the attempt used; the per-user record has a second-factor
counter; the realm has a second-factor failure limit, default 0 (off), whose
only effect in Keycloak's own protector is a permanent lockout. §4.4 and §4.5
say what the module does with each.]

Structure: a factory, a thin per-session provider that adapts Keycloak's
calls, and a **pure decision class** (no Keycloak types: inputs are counts,
times and settings; outputs are "allow / refuse / record") with JUnit tests.
The provider does not extend `DefaultBruteForceProtector`; it implements the
interface and reads the realm's settings through `RealmModel` getters, so it
depends on the five interface methods and nothing else private [my call].

### 4.2 Turning it on [my call; verify on the bed]

The factory's `order()` is above the default's, so with the jar installed it
is the realm-wide default provider without extra configuration; it can also be
named with Keycloak's usual SPI provider option. It acts only in realms with
Brute Force Detection on, as the default does. The builder confirms on the bed
which provider Keycloak picks and whether it warns about an internal SPI.

### 4.3 The source of a login

For every check and every record the provider works out a **source**:

1. If the request's client is a **relay** — not public, not bearer-only, and
   has the client attribute `irc.relay` = `true` [my call: names] — that
   authenticated in this request, and the request has header
   `X-IRC-Client-Address` [my call: name] holding a valid IPv4 or IPv6
   literal, the source is that address. [builder, changed during the build,
   2026-12-04] "Authenticated in this request" means the request is the
   password grant (`grant_type=password`) at the realm's token endpoint. Any
   other request with a relay client in its context, such as the browser
   login through a relay client that has the standard flow on, is a non-relay
   request (step 3): the browser flow sets the context's client from an
   unauthenticated `client_id`, so a relay client there proves nothing (§3).
2. If the request is a relay's (step 1) and the header is missing or invalid,
   the source is **unknown**. The relay's own address is never a source.
3. Otherwise (web login, any non-relay client, a relay client outside the
   password grant) the source is the connection's remote address as Keycloak
   resolved it (its own proxy-header settings apply). A header sent in such a
   request is ignored and logged once per client at debug level [builder;
   built 2026-12-04: by client id only, never the header's value; at most
   1000 clients remembered, then it stops adding].

Normalisation: an IPv4-mapped IPv6 address counts as the IPv4 address; any
other IPv6 address counts by its /64 [my call; the prefix is a provider
setting, default 64].

**Shared addresses** [decided 2026-12-03: a list of shared addresses, treated
as an unknown source]. At a shared address (IRCCloud, ZNC and other bouncer
hosts, carrier NAT, universities, Tor exits) a stranger sits at the owner's
familiar address, so a pair cannot tell them apart and a source record would
collect everyone's typos. The provider takes a list of CIDRs [my call: a
provider setting `shared-addresses`, comma-separated, empty by default; read
at startup]. A source from step 1 or step 3 that falls inside a listed CIDR
(after normalisation) becomes **unknown**: pool only, no pair, familiar or
source record — today's per-user behaviour, at the higher pool limit. Matching
is done on the address before the /64 collapse, so a listed IPv6 prefix longer
than /64 still matches [builder: the matcher; reject an invalid entry at
startup with an error naming it].

### 4.4 What is counted [my call: the counting model; §5 has the alternatives]

Three kinds of record, all using the realm's own Brute Force Detection settings
(Max Login Failures = `failureFactor`, Wait Increment, Max Wait, Quick Login
Check, Minimum Quick Login Wait, Failure Reset Time = `maxDeltaTimeSeconds`,
linear/multiple strategy) unless stated:

- **Familiar mark** (user, source): set on each successful login from a known
  source, lifespan `familiar-ttl` (provider setting, default 30 days),
  refreshed on each success. In `SingleUseObjectProvider`.
- **Pair record** (user, source): failures from that source for that user. A
  pair over the limit refuses that source for that user only. In
  `SingleUseObjectProvider`, lifespan = the realm's Failure Reset Time or the
  lock's end, whichever is later.
- **Pool record** (user): failures from **unfamiliar or unknown** sources for
  that user, all together. Its limit is Max Login Failures × `pool-factor`
  (provider setting, default 3). Over the limit, it refuses every unfamiliar
  or unknown source for that user; familiar sources are unaffected. Stored in
  Keycloak's own per-user record (`UserLoginFailureProvider`), so the console's
  lock status and unlock button show and clear it.
  **[decided]** by the user 2026-12-05 14:19 ("exempt the pool"): the pool
  takes no quick-login wait. Quick Login Check and Minimum Quick Login Wait
  apply to each pair record only; the pool locks only at Max Login Failures ×
  `pool-factor`. As first built the pool used every realm setting, and with
  Keycloak's defaults (1000 ms, 60 s) two strangers' failures within a second
  locked the pool for 60 s, so two requests a minute kept every unfamiliar or
  unknown source out (the owner at a new address, at a shared address, through
  a relay that sends no address). What the exemption gives up: a guesser
  spread over many addresses is not slowed after two fast tries; each address
  keeps the rule and its own limit, and the pool still stops that guesser at
  its limit.
- **Source record** (source, no user): failures from one address across all
  users (spraying). Limit `source-limit` per `source-window` (provider
  settings; default 30 per 10 minutes) [my call: on by default; the default
  numbers here, `pool-factor` 3 and `familiar-ttl` 30 days: decided 2026-12-03
  23:50]. Over the
  limit, it refuses that source for every user to whom it is unfamiliar. In
  `SingleUseObjectProvider`. Never kept for an unknown source.

[builder, 2026-12-05, Keycloak 26.8] Keycloak 26.8.2 no longer keeps the
per-user record until an admin removes it: it drops the record once the
realm's Failure Reset Time has passed since the record's `lastFailure`, and at
once when `lastFailure` is 0 (`SessionTimeouts.getLoginFailuresLifespanMs`; in
26.4.7 the record never expired). Two things follow.

- Every counted failure, from any source, sets the per-user record's
  `lastFailure` to now, so the record lives for the Failure Reset Time after
  the user's last failure of any kind and therefore outlives every pair count
  (a pair count is itself reset after the same time). A missing record still
  means "an admin cleared this user" while any pair count is current. The
  console's "last failure" is then the last failure of any kind.
- The pool keeps its own last-failure time in the module's index record, not
  in the per-user record, so a failure from a familiar source still does not
  move the pool's reset time (the pool has no quick-login check since
  2026-12-05, see the pool record above). A new generation clears it.

A lock that would outlast the Failure Reset Time (a realm with Max Wait above
Failure Reset Time) ends when Keycloak drops the record. Keycloak's own lock
has the same limit in 26.8.

[builder, 2026-12-05, Keycloak 26.8] Which login outcomes count at all is
Keycloak 26.8.2's own rule, on the credential types Keycloak passes with each
outcome. A failure is counted unless Keycloak names its credential types and
none of them is `password`, `otp` or `recovery-authn-codes`. A success is
acted on (pair record cleared, familiar mark set) only when Keycloak names
its credential types and at least one of them is one of those three. Every
other outcome is ignored, as Keycloak's own protector ignores it.

On a failure from source S for user U:

| S is | pair (U,S) | pool (U) | source (S) |
|---|---|---|---|
| familiar to U | counts | — | — |
| unfamiliar | counts | counts | counts |
| unknown | — | counts | — |

On a success: the pair record is cleared and the familiar mark set/refreshed;
the pool and source records are left alone (a stranger's failures are not
forgiven by the owner logging in) [my call]. Keycloak's default clears the
per-user count on any success; this differs on purpose.

A login is refused ("temporarily disabled") when any record that applies to it
is locked. Which record locked is in the provider's log line and event
(§4.7), not in the reply to the client (Keycloak already answers a locked
account like a wrong password on the password grant).

**What admins see and clear** [my call, from the builder check]. The console's
lock status only asks the provider when a per-user record exists, and its
unlock only removes that record (§3). So:

- Every failure for U, whatever the source, makes sure U's per-user record
  exists (the pool count in it still moves only as the table says). U also
  has a per-user index (`SingleUseObjectProvider`). [builder, changed during
  the build, 2026-12-04: the index holds a **generation** and the **latest
  pair-lock end**, not a list of pair locks.] Each pair record is written
  under the index's current generation and counts only while it matches; the
  latest lock end rises with each pair lock and never falls; the index lives
  for the Failure Reset Time, until its latest lock ends, and at least as long
  as the pair just written.
- Outside a login (no authentication session in the context),
  `isTemporarilyDisabled` answers "locked" if the pool is locked or the
  index's latest pair-lock end is still ahead. It does not use the admin's
  own address as a source. [builder, changed during the build, 2026-12-04]
  Only **admin REST calls** (a request path under `admin/`: the console's
  lock status, unlock, the "enable user" path) see pair locks this way; any
  other caller without an authentication session (in 26.4.7 only token
  exchange's external-token path) sees the pool lock alone, so a stranger's
  pair lock never refuses the user there.
- When the per-user record is missing, an admin removed it: the index and
  every pair lock under its generation read as stale, and the next failure
  writes a new generation (the pair records themselves stay, ignored, until
  they expire). [builder, 2026-12-04: only `failedLogin` writes a new
  generation; the read path never writes, so it cannot race a failure being
  recorded.] So the console's unlock releases pair locks too.
- Source locks are not per user and have no admin release; they end by
  themselves after `source-window`.

### 4.5 Permanent lockout [my call]

The provider never disables a user. If the realm has Permanent Lockout on, the
provider applies its temporary-lockout rules and logs a warning once per realm
that permanent lockout is not applied. `isPermanentlyLockedOut` still reports a
user that is already disabled with Keycloak's permanent-lockout reason (from
before the jar was installed), and `cleanUpPermanentLockout` keeps the default
behaviour for those users.

[builder, 2026-12-05, Keycloak 26.8; **decided** by the user 2026-12-05 09:35: "leave it unapplied"] The
same holds for the realm's second-factor failure limit (Max Secondary Auth
Failures, new in 26.6, default 0): in Keycloak's own protector its only effect
is to disable the user permanently, so the provider does not apply it, keeps
no second-factor counter, and logs a warning once per realm when the limit is
set. A failed one-time code counts as any other failure (pair, pool, source by
the rules of §4.4). What this gives up: on a realm that sets the limit, a
person who already has the password and guesses one-time codes is held by the
temporary lock of §4.4 and is never permanently locked out.

### 4.6 Logins at the same moment

The default blocks a second login for the same **user** while one is checked
(§3), to stop parallel guesses racing past a count that is recorded
asynchronously. The provider keeps the protection but keys it by **(user,
source)**, or by user for an unknown source: parallel guesses from one place are
still serialised, and logins from different places are not refused. Per node,
as today. The builder also makes sure a failure is recorded before a waiting
attempt for the same key is let through (rdrake's "count it when it is let
through" idea in X3 is the reference: an attempt can be charged at
check time and given back on success) [builder].

**As built** [builder, changed during the build, 2026-12-04]. Keying only by
(user, source) let parallel attempts from different unfamiliar places, or from
one place for different users, all pass the pool or source check before any
failure was stored. An attempt now takes **slots** on this node (try only,
never waiting; any one busy = the attempt is refused like a wrong password,
nothing counted, and it gives back what it took), before it reads any record:

| Source | Slots | Cost |
|---|---|---|
| familiar to U | (U, source) | none across places; two from one place go one at a time |
| known, unfamiliar | U's pool slot, and the source's slot (realm + source, across users; none when `source-limit` is 0) | first-time logins for one account go one at a time, and so do first-time logins from one address across accounts (a busy one succeeds on retry) |
| unknown | U's pool slot | unknown-source logins for one account go one at a time |

[final review, 2026-12-05] "A busy one succeeds on retry" holds on IRC only
after the fork ircd's negative-cache time (`SASL_NEGCACHE_TTL`, 60 s): a busy
refusal answers like a wrong password, so the ircd caches it under (name,
password, address). On the server that also saw the success the entry is
cleared; on another server (two devices behind one address, on two servers,
reconnecting together) the same right password is refused from that cache for
up to 60 s. Same as stock Keycloak's blocking protector, so no regression.

A slot is released when the request's transaction ends, and at once when the
attempt is refused (a refused attempt records no failure: Keycloak answers it
without a password check). The failure is recorded synchronously, in its own
transaction that has committed before `failedLogin` returns, so whoever takes
the slot next reads the new count: "count it when it is let through" with
nothing to give back. The slot map is bounded like Keycloak's (1000, oldest
dropped).

**Per-node update locks.** `failedLogin` takes the user's lock, then the
source's lock (only for a known source with `source-limit` above 0), and holds
both until its transaction has committed; `successfulLogin` takes the user's
lock. 256 striped locks per family. Cost: on one node, failures for one
account, and failures from one address, are recorded one at a time (two
unrelated keys may share a stripe and wait for each other briefly). Across
nodes nothing is serialised: two nodes updating one record at the same moment
can lose one update, as with Keycloak's own counts.

### 4.7 Events and logs

When a record locks, the provider sends Keycloak's
`USER_DISABLED_BY_TEMPORARY_LOCKOUT` event with the **source** address (not
the relay's) and a detail naming the record kind (`pair`, `pool`, `source`)
[my call]. Each refusal is logged at info level with user id, source, record
kind and relay client id. The relayed address goes into Keycloak's server log
and events only; nothing new is stored on the user.

### 4.8 IRC side

- Fork `kc`: the password grant takes the end user's address (an extra argument
  to `kc_user_verify_password`, or a sibling function) and sends
  `X-IRC-Client-Address: <ip>` when it has one [builder: the signature]. `kc`
  stays free of ircd headers (`make check-kc-boundary`).
- Fork ircd `sasl_auth.c`: passes the client's IP. Its cache of refused logins
  (checked before the cache of good logins, 60 s, keyed by name and password
  today) gets the client address in its key [my call, from the builder
  check]: a lock answers like a wrong password, so without that a stranger's
  lock, or a refused parallel attempt, would also refuse the owner's correct
  password at a familiar address on that server for up to 60 s.
- X3: copies the new `kc`; `AUTH` passes the user's IP; login-on-connect and
  SASL pass the address parsed from `ident@host:ip` (brackets handled); none
  when the ircd sent none (`SASL_SENDHOST` off).
- X3 failure limit [decided 2026-12-03]: of rdrake's `kc-fail-limit` patch
  only the per-address limit stays (`keycloak_fail_source_limit` / `_period`,
  per /64; count on admit, taken back on success or busy, kept on timeout).
  The per-account limit and the known-address table are dropped (§7). X3
  takes the same list of shared addresses as the provider (§4.3) [decided
  2026-12-03 23:49; my call: conf key `keycloak_fail_shared_sources`, a list
  of CIDRs, empty by default, an invalid entry refused at load]: a login from
  a listed address skips X3's per-address limit and goes to Keycloak, which
  counts it pool-only. The two lists are kept the same by hand [builder: say
  so in both config texts].
- Keycloak: the prod clients used by X3 and by the fork ircds get
  `irc.relay=true`. They are already confidential (they authenticate with a
  secret).
- Order [decided 2026-12-03 23:49: the module goes in first]: the provider is
  live in prod Keycloak before X3's Keycloak logins are used in prod, because
  X3 without its per-account limit in front of stock detection is rdrake's
  finding again. Beyond that the relays can follow in any order: an old
  Keycloak ignores the header; the new provider with an old relay treats its
  logins as unknown-source (pool only: about today's per-user behaviour, with
  a higher limit).
  [final review, 2026-12-05] That holds only for a relay client already
  marked `irc.relay` = `true`. The mark comes first (§4.9 step 0b, before the
  jar; it does nothing without the jar). With the jar live, a relay client
  that is not marked is an ordinary client: every login through it counts
  under the relay's own address, a known source. A stranger's failures for
  account U through it lock the pair (U, relay address), the owner's only IRC
  path through that relay (rdrake's finding again); and `source-limit`
  failures in `source-window` from all its users together lock the relay's
  address for every account it is not yet familiar to. Right after install
  (and after a single-node Keycloak restart) it is familiar to nobody, so IRC
  password logins through that relay stop network-wide for the rest of the
  window, repeatably. The anti-goal "a relay that sends no address makes
  every IRC login share one counter" is prevented only for marked clients.

### 4.9 Prod path (each hop)

0. Prod Keycloak pinned to an exact version (image tag or install), if it is
   not already, so no restart can bring in an unchecked version; every
   upgrade after that runs `check-keycloak.sh` first [user 2026-12-03: "I
   can't see him arguing against it"; Rubin to confirm].
0a. Web path in front of prod Keycloak [decided 2026-12-03 23:46: the design
   assumes REPLACE; Rubin to confirm prod matches]: Keycloak trusts the
   proxy's forwarding headers (`proxy-headers`), the internet-facing proxy
   REPLACES `X-Forwarded-For` with the address it sees (nginx
   `proxy_set_header X-Forwarded-For $remote_addr;`, not
   `$proxy_add_x_forwarded_for`), and Keycloak's `hostname` is fixed. With
   append, a web client picks its own source: made-up addresses dodge the
   source limit and reach the whole pool for free, and the owner's familiar
   address can be posed as (§2 anti-goal). Append is harmless before the
   module; it must be replace before the jar goes in. Quick check: a web
   user's Sessions tab in the console shows a real public address. Set
   `proxy-trusted-addresses` to the proxy if that version has it [builder:
   confirm on the bed which X-Forwarded-For entry Keycloak takes].
   [builder, confirmed 2026-12-04 on Keycloak 26.4.7: it takes the **first**
   (leftmost) entry. Measured in a throwaway container started with
   `--proxy-headers=xforwarded` and the module: four wrong-password grants
   from the non-relay client `plain`, each sent with
   `X-Forwarded-For: 203.0.113.91, 203.0.113.92` and
   `X-Forwarded-Proto: https`; the fourth was refused with
   `source=203.0.113.91 record=pair` in the module's log. So with append the
   client's own text is what counts, as this step assumes.]
0b. Prod clients for X3 and the fork ircds: attribute `irc.relay=true`
   [final review, 2026-12-05: moved here from step 3, before the jar; the
   attribute does nothing without the jar, and an unmarked relay with the jar
   live is counted under its own address (§4.8 Order)].
1. Rubin builds/installs the new jar in prod Keycloak (restart).
2. Prod realm: Brute Force Detection settings reviewed (the provider uses them
   per pair; Max Login Failures is now a per-place number).
3. (Moved to step 0b, 2026-12-05.)
4. Fork ircd release with the new `kc` (ships on `ircv3.2-upgrade`).
5. X3 release with the new `kc` (rides with or after #83). Its Keycloak
   logins are not turned on in prod before step 1 is live [decided].
6. Ship checklist [final review, 2026-12-05]: the testnet commits (bed, tests,
   docs) need the module, ircd and X3 commits and their submodule pointers in
   the same push set, in that order: push the module (`keycloak-webhook-spi`),
   the rebased ircd branch (to `ircv3.2-upgrade`) and X3's branch when it is
   allowed out, then the testnet push that bumps the `keycloak-webhook-spi`,
   `nefarious` and `x3` pointers. Pushed alone, testnet `main` fails at
   `keycloak-spi-build` (the recorded `keycloak-webhook-spi` has no
   `brute-force/`; the service now stops there with a line saying so, and
   Keycloak starts without either provider jar on a fresh volume), and the new
   test file and the smoke case fail against the recorded ircd and X3.

## 5. Approaches considered

- **Pair only** (Auth0-like): lock only (user, address). Simple, but guessing
  spread over many addresses is unbounded, and unknown-source relay logins
  have nowhere to go.
- **Familiar/unfamiliar only** (Entra-like): two counters per user. Owner safe
  at familiar places, but one stranger shuts every new place (a roaming owner,
  a new device) after Max Login Failures.
- **Hybrid (chosen)** [my call]: pair records stop a single stranger early and
  only for themselves; the pooled unfamiliar record, at a higher limit, caps
  distributed guessing; familiar places stay open throughout; the source record
  covers spraying through relays.
- Rejected earlier: X3-only limits (rdrake's patch) cover one relay and not the
  web or the fork ircds; option (b) (`X-Forwarded-For`) depends on prod's proxy
  chain [decided: (a)].

## 6. Testing

- JUnit for the pure decision class: every row of the §4.4 table, the familiar
  exemption, pool limit, source limit, unknown source, shared-address CIDR
  matching (IPv4, IPv6 shorter and longer than /64, mapped IPv4), success handling,
  linear/multiple strategy, quick-login check, Failure Reset Time, permanent
  lockout off-mapping, generation/unlock rule. Written first.
- Bed (testnet Vitest, realm with detection **on** in `setup-keycloak.sh` or a
  test-only realm toggle [builder]):
  - a stranger address locked for an account does not stop the owner logging
    in from a familiar address, by SASL on a fork server, by AUTH through X3,
    and on the web token endpoint;
  - the header from a non-relay client is ignored (counted under the
    connection's address);
  - a relay with no header: unknown source, pool only, relay address never
    locked;
  - two parallel logins to one account from different sources both succeed;
  - a source inside a `shared-addresses` CIDR (by header and by connection
    address) is counted as unknown: pool only, no pair lock, no source record;
  - console unlock releases a pair lock;
  - removing the jar restores the default behaviour [final review,
    2026-12-05: verified by hand per the module README's removal steps, not
    by a bed test or the check script].

### 6.1 Upgrade check [decided: a script; shape my call]

Ships in the module (`brute-force/`), because Rubin is the one who upgrades
prod Keycloak; not in testnet. One entry point, e.g.
`brute-force/check-keycloak.sh <version>`, needing only Docker (it runs Maven
and Keycloak in containers). It exits non-zero and names the broken assumption.
Two layers:

1. **Interface check (no server).** Builds and unit-tests the module with
   `-Dkeycloak.version=<version>`, so a changed or removed signature fails to
   compile. Then compares the signatures of the internal types the module
   leans on against a baseline committed in the module (`javap` output, one
   file per class): `BruteForceProtector`, `BruteForceProtectorFactory`,
   `BruteForceProtectorSpi` (its name), and the public pieces it calls
   (`UserLoginFailureProvider`, `UserLoginFailureModel`,
   `SingleUseObjectProvider`, the `RealmModel` brute-force getters). This
   catches what compiling cannot: a **new** method on `BruteForceProtector`
   with a default body would compile and run Keycloak's behaviour instead of
   ours without a sound. Any difference fails the check; after a human has
   read it, `--accept` rewrites the baseline.
   [builder, as built 2026-12-04] The baseline is one file per type in
   `brute-force/check/baseline/` (`javap -protected`, the "Compiled from" line
   dropped and member lines sorted, so a re-run is byte-identical), plus the
   version it was taken from. Besides the types above it covers what the
   provider uses of `KeycloakModelUtils.runJobInTransaction*`, `EventBuilder`,
   `EventType`, `Details`, `KeycloakTransactionManager.enlistAfterCompletion`,
   `AbstractKeycloakTransaction`, `KeycloakContext`, `KeycloakUriInfo.getPath`,
   `HttpRequest.getDecodedFormParameters`, `ClientConnection.getRemoteAddr`,
   `Time.currentTimeMillis` and `RealmRepresentation.BruteForceStrategy`; the
   list, with a reason per entry, is in the script. It also reads two facts
   from the version's bytecode (`javap -c`): `TokenEndpoint.processGrantRequest`
   calls `checkClient()` (which calls `AuthorizeClientUtil.authorizeClient`)
   before the grant's `process()`, and
   `AttackDetectionResource.clearBruteForceForUser` calls
   `UserLoginFailureProvider.removeUserLoginFailure` and nothing on the
   protector. A broken fact cannot be accepted.
2. **Behaviour check (a real server).** Starts that version's official image
   with the jar, imports a small realm (detection on, a relay client with
   `irc.relay=true`, a non-relay confidential client, one user) and drives the
   token endpoint and admin REST with `curl`:
   - the server-info endpoint lists this provider as the active
     `bruteForceProtector`;
   - a stranger address (relay header) gets locked; the user's familiar
     address (a prior success) still logs in;
   - the same header from the non-relay client is ignored;
   - a relay login with no header never locks the relay's address;
   - the console's unlock (`DELETE /attack-detection/brute-force/users/{id}`)
     releases a pair lock, and the lock status shows it before;
   - two parallel logins to one user from two addresses both succeed.

   These are the behaviours that depend on how Keycloak calls the provider
   (client set before the password check, unlock going straight to the
   failure store, an auth session present in the password grant), which no
   signature shows.

   [builder, as built 2026-12-04] The fixture realm has a relay client, a
   relay client with the standard flow on (`relay-browser`), a non-relay
   confidential client, a public client marked as a relay (`web`), five
   users and twelve more for the spray check; the provider runs with
   `shared-addresses=192.0.2.0/24` and `source-limit=8` (pair limit 3, pool
   9). Each check resets the per-user records and uses addresses of its own.
   The checks, in order:
   - `provider-active`: listed in server-info with the highest order, chosen
     as the default, its settings line in the log;
   - `stranger-locked-owner-open`: a stranger address locked after 3, the
     owner's familiar address still logs in;
   - `pool-caps-spread`: 9 strangers lock the pool for a 10th, the familiar
     address stays open, the owner's success forgives nothing;
   - `nonrelay-header-ignored`: the header from a non-relay client counts
     under the connection's address; it is logged once, by client id, never
     with its value;
   - `relay-no-header`: unknown source, pool only, the relay's address never
     locked;
   - `shared-is-unknown`: a shared address gets no pair lock;
   - `source-limit`: one address refused for every account after 8 failures
     across 4 accounts;
   - `parallel-two-addresses`: 40 parallel logins from two familiar addresses
     all succeed;
   - `browser-flow-header-ignored`: the browser login through a relay client
     with the header counts under the connection's address;
   - `public-relay-not-relay`: a public client marked as a relay is not one;
   - `pool-holds-under-burst`: 40 parallel strangers count at most the pool
     limit;
   - `spray-counts-under-burst`: parallel waves from one address across 12
     accounts count exactly the source limit, and lock it;
   - `pair-holds-under-burst`: parallel waves from one address for one
     account count at most the pair limit, and the console shows the lock;
   - `familiar-sources-in-parallel`: parallel failures from two familiar
     addresses lock both pairs and count nothing on the pool;
   - `console-shows-pair-lock`: the console's lock status shows a pair lock;
   - `console-unlock-releases-pair`: the console's unlock releases it;
   - `event-carries-source`: the lock event carries the end user's address
     and `irc_bf_record` = `pair`;
   - `detection-off`: with detection off nothing is counted or stored;
   - `permanent-lockout-not-applied`: with Permanent Lockout on, the
     temporary lock applies, the user stays enabled, and the provider warns
     once.

The bed's Vitest tests (§6) cover the IRC side; this script covers Keycloak
alone, so it runs without the testnet.

## 7. Decisions and assumptions

**Decided by the user (2026-12-03)**

- Keep Keycloak's detection on and make it smarter; option (a) (header from
  marked relay clients); a separate SPI module; an upgrade check script.
- Shared addresses: a CIDR list counted as an unknown source (§4.3); the same
  list in X3 (§4.8).
- The web proxy replaces `X-Forwarded-For` (§4.9 step 0a).
- rdrake's X3 patch (`kc-fail-limit`, df88cee + a4b3a4c): keep ONLY the
  per-address limit (`keycloak_fail_source_limit` / `_period`, per /64, with
  its count-on-admit / take-back-on-success-or-busy / keep-on-timeout rule).
  Drop the per-account limit (`keycloak_fail_account_limit` / `_period`) and
  the known-address table (`keycloak_known_source_ttl`), which exists only to
  exempt owners from that limit: the module's pool and familiar marks do both
  jobs in Keycloak, for every login path, and the X3 per-account count is what
  would still let strangers on legacy servers lock an owner out of X3 logins
  (against goal 1). The conf text advising Keycloak settings "so that IRC's
  rate cannot reach a lock" goes too. How this reaches rdrake (reply on #83,
  who trims the branch) waits for the user's go.
- The module is live in prod Keycloak before X3's Keycloak logins are used in
  prod (§4.8, §4.9).
- Defaults: `pool-factor` 3, `familiar-ttl` 30 days, `source-limit` 30 per
  `source-window` 10 minutes. All are provider settings.

**Assumed about production; Rubin confirms** [decided 2026-12-03 23:50: write
these as assumptions, the user asks Rubin]. Each line says what changes if it
is false.

1. Rubin will run a provider on Keycloak's internal, version-sensitive SPI,
   with prod Keycloak pinned to an exact version and `check-keycloak.sh` run
   before each upgrade (§4.9 step 0). The user's view: "probably fine", "I
   can't see him arguing against it". If false: this design is replaced (a
   custom direct-grant step for the IRC logins on public SPIs; the web login
   keeps the per-account lockout).
2. Prod runs a Keycloak 26.x that `check-keycloak.sh` passes against. If
   false: the script names what differs, and the module is fixed for that
   version before anything is installed.
   [2026-12-05, measured, no longer an assumption: prod's account page names
   `assets/main-YR-28UU6.js`, the script of Keycloak 26.8.1 and 26.8.2 (the
   user ran the check on prod). The check failed against 26.8.2, so the
   module is ported to 26.8 (§4.1). Which of the two patch releases, and that
   prod is pinned to it, is still Rubin's to confirm.]
3. One node or a cluster: the design works on both (the records sit in
   Keycloak's clustered stores; the same-moment guard of §4.6 is per node, as
   the default's is). On one node a restart forgets familiar marks and locks
   (§2 non-goal). Nothing changes either way; Rubin's answer is for the record.
4. Prod has Brute Force Detection on with temporary lockout, not Permanent
   Lockout. If it is off: step 2 of §4.9 turns it on, or the module does
   nothing. If Permanent Lockout is on: the module stops applying it (§4.5),
   which Rubin has to accept before the jar goes in.
5. The web path matches §4.9 step 0a: headers trusted, `X-Forwarded-For`
   replaced, `hostname` fixed. The user expects it does. If Keycloak sees only
   the proxy, or the proxy appends, that is fixed before the jar goes in.
