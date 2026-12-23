# IRCv3 Feature Flags and Configuration Reference

This document provides a comprehensive reference for all feature flags and configuration options added during the IRCv3.2+ upgrade project for Nefarious IRCd and X3 Services.

---

## Table of Contents

1. [Nefarious IRCd Features](#nefarious-ircd-features)
2. [Nefarious Capability Flags](#nefarious-capability-flags)
3. [X3 Services Configuration](#x3-services-configuration)
4. [Keycloak Integration](#keycloak-integration)
5. [Build Configuration](#build-configuration)

---

## Nefarious IRCd Features

Feature flags are configured in the `features {}` block of the IRCd config file.

### Core IRCv3 Features

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_MSGID` | TRUE | Generate unique message IDs for all messages |
| `FEAT_SERVERTIME` | TRUE | Add server-time tags to messages |
| `FEAT_CLIENTTAGDENY` | "" | `message-tags` client-only tag deny list, e.g. `"CLIENTTAGDENY" = "*,-draft/react,-draft/reply";`. Entries are written in spec form (no leading `+`, matching the 005); a leading `+` is also accepted on an entry and dropped before the 005 advertises it, whether the value came from this `Features {}` block or a runtime `SET` -- both go through the same sanitiser, at boot and on every REHASH. `*` denies all client-only tags; `-name` (or `-+name`) exempts one; `name/*` is a prefix wildcard -- a fork extension, not spec: a strict spec client reads `draft/*` in the 005 as a literal tag name, not a pattern; exemptions win over denials. Comparisons ignore any `=value` the tag carries. A list too long for one 005 line (about 400 bytes, depending on the server name) is still enforced but is not advertised; the server logs that it skipped it |

### Capability Features

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_CAP_setname` | TRUE | Enable `setname` capability |
| `FEAT_CAP_batch` | TRUE | Enable `batch` capability |
| `FEAT_CAP_labeled_response` | TRUE | Enable `labeled-response` capability |
| `FEAT_CAP_standard_replies` | TRUE | Enable `standard-replies` capability |
| `FEAT_CAP_message_tags` | TRUE | Enable `message-tags` capability |
| `FEAT_CAP_echo_message` | TRUE | Enable `echo-message` capability |
| `FEAT_CAP_account_tag` | TRUE | Enable `account-tag` capability |
| `FEAT_CAP_chghost` | TRUE | Enable `chghost` capability |
| `FEAT_CAP_invite_notify` | TRUE | Enable `invite-notify` capability |
| `FEAT_CAP_tls` | FALSE | Offer the deprecated IRCv3 `tls` capability and the STARTTLS command. Off by default since 2026-09-13 (STS replaces it): STARTTLS answers 421 unless this is explicitly TRUE, and is refused over WebSocket in any case |

### Draft Extension Features

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_CAP_no_implicit_names` | TRUE | Enable `draft/no-implicit-names` capability |
| `FEAT_CAP_extended_isupport` | TRUE | Enable `draft/extended-isupport` capability |
| `FEAT_CAP_pre_away` | TRUE | Enable `draft/pre-away` capability |
| `FEAT_CAP_multiline` | TRUE | Enable `draft/multiline` capability |
| `FEAT_CAP_chathistory` | TRUE | Enable `draft/chathistory` capability |
| `FEAT_CAP_event_playback` | TRUE | Enable `draft/event-playback` capability |
| `FEAT_CAP_message_redaction` | TRUE | Enable `draft/message-redaction` capability |
| `FEAT_CAP_draft_account_registration` | TRUE | Enable `draft/account-registration` capability |
| `FEAT_REGISTER_SERVER` | "*" | Target server for REGISTER command routing (use `*` for auto-detect services) |
| `FEAT_CAP_read_marker` | TRUE | Enable `draft/read-marker` capability |
| `FEAT_RENAME` | TRUE | Channel rename, one switch: advertises `draft/channel-rename`, and only while it is on may a local client issue `RENAME`. Off, `RENAME` is answered `FAIL RENAME CANNOT_RENAME <channel> :Channel rename is disabled on this server`, and a registered channel's request still waiting on services is denied the same way when the approval arrives. Only the issuing server refuses: a rename from a peer is applied whatever this says. Switching it sends CAP NEW/DEL of `draft/channel-rename`, then of `evilnet.github.io/channel-relocate` when whether that is offered changes. `CAP_draft_channel_rename` is a deprecated alias of it (a `SET` of the old name answers `Feature deprecated, use RENAME`) |
| `FEAT_RENAME_CONSENT` | FALSE | Relocation mode (spec `docs/specs/channel-relocate.md`), a sub-flag of `RENAME`: it does nothing while `RENAME` is off. With `RENAME` on it also advertises `evilnet.github.io/channel-relocate` and the ISUPPORT token `RELOCATE=<RELOCATE_GRACE>` (a REHASH that turns either flag off takes the token away). `CAP_evilnet_channel_relocate` is obsolete: accepted, and nothing reads it. Both old names are removed once neither the bed's configs nor Afternet's set them, and no earlier than the ship after the one that brought `RENAME` |
| `FEAT_CAP_metadata` | TRUE | Enable `draft/metadata-2` capability |
| `FEAT_CAP_evilnet_metadata_batch` | TRUE | Enable the `evilnet.github.io/metadata-batch` capability (value `max-lines=<n>,max-bytes=<n>`, then `,before-connect` while `FEAT_METADATA_BATCH_BEFORE_CONNECT` is TRUE): METADATA lines on the client itself (`*` or its own nick; an opening on a channel or anyone else is refused `METADATA_BATCH_INVALID`), all `SET` or all `SUB`/`UNSUB` (the first line fixes the kind; a line of the other kind fails the batch), sent in one client batch and judged at its close by the metadata batch meter (`FEAT_METADATA_BATCH_METER_WINDOW`); admitted, the lines are applied in the order sent and answered with one batch of the kind, `evilnet.github.io/metadata-batch-set <nick>` (one reply per SET, nothing else) or `evilnet.github.io/metadata-batch-sub <nick>`, top-level (no batch of the client's type is sent; a batch with no lines gets nothing) or, for a labeled batch, as its labeled response (a `labeled-response` wrapper, the label on a lone batch, or `ACK`); a label on `BATCH -` gets its own `ACK`; a mode-synced key's `MODE` is never in the `-set` batch (untagged, or inside the labeled response). A batch fails where its error is found, with one `FAIL BATCH` (at the opening, at the offending line, at a line sent while it is open that is not part of it -- any line but its own `METADATA` lines and its `BATCH -`, `PING` and `PONG` included; that line then runs as with no batch open --, `METADATA_BATCH_COOLDOWN` at `BATCH -`, `TIMEOUT`); the lines behind it are dead lines, dropped and charged by size. While a batch is in flight an ordinary line with more than the receive queue's normal size behind it is an `Excess Flood`: the batch's room holds the batch only. Offered only while a metadata capability is: withdrawn (CAP DEL) while FALSE, while `METADATA_BATCH_MAX_LINES` is 0, or while `CAP_draft_metadata_2` (FALSE by default) is FALSE; while it is otherwise offered (TRUE and `METADATA_BATCH_MAX_LINES` above 0), switching `CAP_draft_metadata_2` sends one CAP DEL / CAP NEW of it after the metadata capability's own, and nothing while it is withdrawn for one of those reasons. A batch on `*` or the own nick names the connection: a line naming `*`, the nick it was opened on or the client's current nick is applied to the client (a nick change cannot redirect it), a line naming any other nick or a channel fails it (`METADATA_BATCH_INVALID_TARGET`); a batch opened before registration is refused (`FAIL BATCH METADATA_BATCH_INVALID`, its lines ignored) unless it is a batch of `SUB`/`UNSUB` lines on `*` sent by a client logged in by SASL (after its `903`, before `CAP END`; see `FEAT_METADATA_BATCH_BEFORE_CONNECT`). Usable with `batch` and `draft/metadata-2`; once registered, an opening without `batch` is refused `FAIL BATCH UNKNOWN_TYPE` (and `METADATA` without `batch` is answered 421, so nothing is set); before registration such an opening is ignored and its tagged SETs run as ordinary pre-registration SETs. Spec: `docs/specs/metadata-batch.md`; settings, cost and send-queue sizing: `docs/features/metadata.md` |
| `FEAT_CAP_draft_webpush` | FALSE | Enable `draft/webpush` capability (the bed and prod set it TRUE; the cap value carries `vapid=<key>` only once a key is provisioned) |

### Authentication Tokens (Nefarious, `draft/authtoken`)

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_CAP_draft_authtoken` | TRUE | Enable `draft/authtoken`; listed in `CAP LS` only while an `Authtoken` block exists (the `TOKEN` command never needs the cap) |
| `FEAT_AUTHTOKEN_EXPIRE` | 600 | Seconds a `TOKEN GENERATE` token stays valid |
| `FEAT_AUTHTOKEN_MAX` | 4096 | Outstanding tokens per server (oldest evicted); one user holds at most 16 |

Services are `Authtoken "<key>" { url; description; pass; host; key; }` blocks (see
`docs/features/authtoken.md`); a block with a `key` (P-256 scalar) issues ES256
JWTs the service verifies itself (`STATS authtoken` prints the public key); a
`FILEHOST` service also publishes the `draft/FILEHOST` / `soju.im/FILEHOST`
ISUPPORT tokens.

### Web Push Configuration (Nefarious, `draft/webpush`)

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_WEBPUSH_DB` | "webpush" | Directory of the RocksDB webpush store (subscriptions + the VAPID key ring) |
| `FEAT_WEBPUSH_DB_AUTOGROW` | TRUE | Let the store grow on demand |
| `FEAT_WEBPUSH_VAPID_PRIVKEY` | "" | Manual VAPID key: P-256 private scalar (base64url). Set on ONE server, it joins the replicated key ring at generation max+1 and becomes the network's current key; empty = keys are generated and rotated automatically. Clearing (`RESET`) demotes the key to automatic; it stays in the ring |
| `FEAT_WEBPUSH_KEY_ROTATE` | 7776000 | Seconds before the current key's origin server mints the next generation (90 days; 0 = never). Manual keys are never auto-rotated. Old keys stay in the ring while subscriptions reference them |
| `FEAT_WEBPUSH_IDLE` | 900 | Push only when the account is unattended: no connection is connected, not away, and has spoken within this many seconds. Held, away and idle connections all count as unattended. Per-account override: `draft/webpush/idle` metadata (seconds). 0 = only held or away connections count |
| `FEAT_WEBPUSH_NOTIFY` | TRUE | Send pushes at all (PM/NOTICE to held sessions, highlights, read-marker relays) |
| `FEAT_WEBPUSH_COOLDOWN` | 60 | Seconds between pushes for one (account, sender or channel); read-marker relays use a fixed 3 s coalescing window instead |
| `FEAT_WEBPUSH_HIGHLIGHTS` | TRUE | Push channel messages that mention a held member |
| `FEAT_WEBPUSH_EXPIRE` | 0 | Seconds a subscription is kept after its last `WEBPUSH REGISTER`; 0 (the default since fork 19eadfde, 2026-12-16) = never: no sweep, and nothing is refused for its age. Above 0: at start-up and every hour each server removes its OWN copy of a subscription armed at least that long ago, by its own clock, and tells no other server; a subscription a peer sends (`WP R`/`WP B`) that is already that old here is not taken; a record with no arming time is never swept. Turn it on only once the clients in use send `WEBPUSH REGISTER` at every login (a client that registers once loses a working subscription that many seconds later, unannounced), and use one value on every server: a server with a shorter one stops pushing to a subscription the others still hold |
| `FEAT_WEBPUSH_MAX_REGISTRATIONS` | 10 | Endpoints one account may hold; the next `REGISTER` gets `FAIL WEBPUSH MAX_REGISTRATIONS`; re-registering a held endpoint never counts (0 = unlimited) |
| `FEAT_CAP_evilnet_webpush_manage` | TRUE | Sub-flag of `CAP_draft_webpush` (does nothing while that is FALSE or the server has no push transport). Offers the `evilnet.github.io/webpush-manage` capability and, to a connection that holds it, enables three subcommands the draft does not define: `WEBPUSH LIST` (one `:<server> WEBPUSH LIST <id> <armed> <endpoint>` per subscription of the account, then `:<server> WEBPUSH LIST *`), `WEBPUSH UNREGISTER <id>` and `WEBPUSH UNREGISTER *`. `<id>` is 16 hex digits, the same on every server; `<armed>` is the unix second of the last REGISTER (0 when the record carries none); an endpoint too long for the line shows as `*`. Without the capability, LIST is an unknown subcommand and UNREGISTER's parameter is an endpoint, as the draft defines. One setting for the capability and the subcommands; both go once the specification defines these operations |

A removed subscription stays removed, whatever `WEBPUSH_EXPIRE` is: a `WEBPUSH UNREGISTER` (of an endpoint, an id or `*`) and a push service's
answer that a subscription is gone leave a removal marker (account, subscription id, second of the removal) on every fork server the
removal reaches (`WP U … <removed>`). A server that missed it still holds the subscription and sends it when it links again; a server
holding the marker takes no subscription whose last REGISTER is not later than the removal, does not pass it on, and tells the sender,
which drops its copy. A REGISTER made after the removal is newer and is taken.

Per-account client-settable metadata: `draft/webpush/payload` = `full` (default) / `route` / `ping`;
`draft/webpush/mute` = `target:until;…` (`*` global, `0` or negative indefinite; names compare with
the casemapping; a PM mute may name the sender's nick or account).

### Account Registration Configuration (Nefarious, native REGISTER)

Governs the native `draft/account-registration` REGISTER/VERIFY commands (distinct from the X3 AuthServ REGISTER flow documented under X3 Services Configuration below). Canonical reference: `nefarious/doc/readme.features`.

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_REGISTER_VERIFY_EMAIL` | FALSE | Require e-mail verification before a REGISTER-created account is usable. When enabled, REGISTER creates the Keycloak account unverified and replies `REGISTER VERIFICATION_REQUIRED` instead of logging the client in; the CAP 302 value gains an `email-required` token. |
| `FEAT_REGISTER_THROTTLE_LIMIT` | 3 | Max counted REGISTER attempts per client IP (per /64 for IPv6) within `REGISTER_THROTTLE_PERIOD`. Attempts are counted regardless of outcome (a duplicate-name refusal still counts), so name enumeration is rate-limited too. `0` disables the per-IP limiter. |
| `FEAT_REGISTER_THROTTLE_PERIOD` | 3600 | Window, in seconds, shared by both the per-IP and global limiters. `0` disables both. |
| `FEAT_REGISTER_THROTTLE_GLOBAL` | 60 | Server-wide cap on counted REGISTER attempts per `REGISTER_THROTTLE_PERIOD`, independent of source IP -- the backstop against a botnet spread across many addresses. Per-server, not per-network. `0` disables the global limiter. |

A throttled client gets `FAIL REGISTER RATE_LIMITED`; IRC operators bypass the throttle entirely.

### Multiline Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_MULTILINE_MAX_BYTES` | 16384 | The draft's `max-bytes`: the text of a batch's lines plus one byte per joining line feed |
| `FEAT_MULTILINE_MAX_LINES` | 100 | The draft's `max-lines`: lines in one batch |

### Multiline Flood Protection

The multiline batch system includes comprehensive flood protection to prevent abuse while rewarding legitimate multiline usage.

**The meter**: a batch's lines are not fake-lagged one by one; its `BATCH +` is charged as any command. The batch is admitted or refused once, at its `BATCH -`, before anything of it is delivered; the meter never refuses an opening (`BATCH_RATE_LIMIT` does, with `RATE_LIMIT_EXCEEDED`). Its price is what its lines would cost alone (per line the class's fake-lag minimum + the line's size as received, tags included, / the fake-lag factor: `2 + bytes/120` s at the defaults). It is judged against the larger of the account's and the connection's multiline debt (draining one second per second): admitted when there is no debt or debt + price <= `MULTILINE_METER_WINDOW`, and then charged to both; else refused whole with `FAIL BATCH MULTILINE_COOLDOWN <seconds to wait>` under the batch's label, nothing delivered. What is read and thrown away -- the members of a batch that fails, times out, is replaced or refused (by the meter or by its target), and every dead line (a line tagged with a reference that is not the open batch's, a `BATCH -` naming no open batch; dropped quietly, `NO_ACTIVE_BATCH` and `BATCH_ID_MISMATCH` are not sent) -- is charged by size, max(1, bytes/120) s a line at the defaults, to the connection's meter clock only, at most one window ahead; a meter refusal is charged so before its wait is computed. Past one window of thrown-away input the rest goes on the ordinary fake-lag clock. The longest wait a refusal can name is the price of the dearest batch that can be admitted, 100 members of the largest size a member may have (607 bytes): 100 x (2 + 607/120) = 700 s at the defaults; no refusal names more unless the server's clock stepped back (the upper bound the code holds a clock to is one maximum batch's price on the wire, 100 x 2 + 61263/120 + 100 = 810 s). While a batch is in flight the receive queue may hold one batch more (`MULTILINE_MAX_LINES` x 609 + 363 bytes, 61263 at the defaults; for a client that also uses the metadata batch, the larger of the two kinds' rooms) before `Excess Flood`; one batch, not several, never the sum. The room holds the batch, not ordinary lines: a line taken while a batch is in flight (open, or its tail live) that is not the batch's own line, not a dead line and not a `BATCH` command, with more than the queue's normal size still behind it, is an `Excess Flood` too. A line sent while a batch is open that is not part of it (the client-batch draft: none may be sent until the batch is closed; nor a `BATCH` with a `batch` tag) fails the batch, `MULTILINE_INVALID` under its label, and then runs as with no batch open (an ordinary command is charged its usual fake lag). See `docs/features/multiline.md`, "Where a batch fails", "The meter" and "What feeds the debt".

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_MULTILINE_METER_WINDOW` | 360 | Seconds of multiline debt the meter allows; 0 turns the meter off |
| `FEAT_MULTILINE_COOLDOWN_DISCOUNT` | 50 | Obsolete: the cooldown is gone; accepted and ignored so configurations still load |
| `FEAT_BATCH_RATE_LIMIT` | 10 | Client batch openings (multiline and metadata alike) per minute per connection (0 = no limit); past it `FAIL BATCH RATE_LIMIT_EXCEEDED <ref>` at `BATCH +`, no wait named. An opening is counted once its type is known and its reference is valid, whatever becomes of it after; separate from the meter |
| `FEAT_CLIENT_BATCH_TIMEOUT` | 30 | Seconds a client batch may stay open (then `FAIL BATCH TIMEOUT <ref>`), and seconds the lines behind a batch that stopped before its `BATCH -` (failed, timed out, replaced, refused at its opening) are dropped quietly (its tail; a batch refused or ended at its `BATCH -` has none). Below 1 acts as 1: there is no 0 and no "never". One second is a floor, not a recommended value; realistically the setting should not be less than 5 s (the remaining lines of a batch refused at its opening keep their Excess Flood room only this long). A batch left open keeps its Excess Flood room up to twice this plus the check period |
| `FEAT_MULTILINE_LEGACY_THRESHOLD` | 3 | Line count to trigger legacy fallback preview |
| `FEAT_MULTILINE_LEGACY_MAX_LINES` | 5 | Max preview lines for legacy clients |
| `FEAT_MULTILINE_FALLBACK_NOTIFY` | TRUE | Send NOTICE explaining truncation to legacy recipients |

**Legacy Fallback**: For recipients without draft/multiline support, the server creates a truncated preview:
- `LEGACY_THRESHOLD`: Line count to trigger preview mode (default: 3 lines)
- `LEGACY_MAX_LINES`: Max preview lines sent to legacy clients (default: 5)
- `FALLBACK_NOTIFY`: If enabled, sends a NOTICE explaining the truncation

**Multiline Storage**: Multiline batches are persisted via the unified RocksDB `ml_content` column family (see `ircd/ml_content.c`), shared with the chathistory storage backend. The old `MULTILINE_STORAGE_ENABLED/TTL/MAX` features have been retired in favour of the chathistory storage's retention controls.

### WebSocket Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_DRAFT_WEBSOCKET` | TRUE | Enable WebSocket protocol support |
| `FEAT_WEBSOCKET_RECVQ` | 8192 | Receive queue size for WebSocket clients (higher than regular clients since WS frames can bundle multiple IRC lines) |
| `FEAT_WEBSOCKET_ORIGIN` | "" | Allowed WebSocket origins (space/comma separated, empty = allow all) |
| `FEAT_WEBSOCKET_PING_INTERVAL` | 30 | Seconds between server keepalive PINGs to WebSocket clients (0 disables, floor 10) |

**Origin Validation**: When `WEBSOCKET_ORIGIN` is non-empty, WebSocket connections must include an Origin header that matches one of the allowed patterns. Connections with missing or non-matching origins receive HTTP 403 Forbidden.

**Pattern Syntax**:
- Exact match: `https://example.com` - Origin must match exactly
- Wildcard prefix: `*.example.com` - Origin must end with `.example.com`
- Multiple patterns: `https://example.com *.trusted.org` (space or comma separated)

**Example Configuration**:
```
features {
    # Allow only specific origins for WebSocket connections
    "WEBSOCKET_ORIGIN" = "https://webchat.example.com *.example.org";
};
```

**Security Notes**:
- Empty string (default) allows all origins - suitable for testing but not production
- Wildcard patterns match suffix only (`*.example.com` matches `sub.example.com` but not `example.com`)
- Origin validation helps prevent CSRF attacks against WebSocket endpoints

**Pre-auth resource limits (2026-09-13, after the UnrealIRCd 6.2.7 advisory):**

- The upgrade request is capped at 8 KB per connection (`WS_HANDSHAKE_MAX`); frames at 16 KB (`WS_MAX_PAYLOAD`, Close 1009).
- Frames that put nothing on the recvQ (PING, PONG, empty data or continuation frames) are metered on their own debt clock, not fakelag: 2 s per frame (`WS_CONTROL_FLOOD_CHARGE`), Close 1008 and "Excess Flood" past 20 s (`WS_CONTROL_FLOOD_CEIL`), so ten in a burst and one every two seconds sustained. Kept off `cli_since` deliberately: pre-registration is fakelag-free (OAUTHBEARER pipelining) and a keepalive PONG must not cost a command slot. CLOSE and an empty FIN continuation are free. Reserved opcodes fail the connection on the first frame (RFC 6455 §5.2).
- An accepted socket that sends nothing (no ClientHello, no HTTP request) must not spin the event loop. Writable interest is dropped while the TLS handshake or the WebSocket sniff/handshake is pending and re-armed when it resolves. Check by hand: `nc localhost <tls-or-ws-port>` idle for 10 s while watching `docker stats nefarious`; CPU must stay near 0% (it was a full core before the fix).

### Certificate Expiry Tracking

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_CERT_EXPIRY_TRACKING` | TRUE | Enable client certificate expiration tracking |

When enabled, Nefarious extracts the expiration date from client TLS certificates and propagates it via P10 MARK (SSLCLIEXP) to X3. This allows services to:
- Warn users on authentication when their certificate is about to expire
- Display expiry dates in `LISTSSLFP` output
- Store expiry timestamps in LMDB alongside fingerprints

**X3 Behavior**:
- Certificates expiring within 30 days trigger a warning on authentication
- Expired certificates display "EXPIRED" warning on authentication
- `LISTSSLFP` command shows registration date and expiry date for each fingerprint

**P10 Protocol**: Certificate expiry is sent as Unix timestamp via:
```
AB MK <numeric> SSLCLIEXP :<timestamp>
```

### Chat History Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_CHATHISTORY_MAX` | 100 | Maximum messages returned per request. Above 500 (`MAX_FED_MESSAGES`, the peer rows one federated request keeps), a federated page whose peers send more than 500 rows is answered partial |
| `FEAT_CHATHISTORY_DB` | "history" | RocksDB directory path (chathistory + ml_content + presence CFs) |
| `FEAT_CHATHISTORY_RETENTION` | 7 | Days to keep messages (0 = disable purge) |
| `FEAT_CHATHISTORY_PRIVATE` | TRUE | Enable private message (DM) history; with it on, every `CHATHISTORY TARGETS` asks the storage peers (a conversation is stored only where one of its parties had a connection) |
| `FEAT_CHATHISTORY_PRIVATE_CONSENT` | 2 | PM consent mode (0=global, 1=single-party, 2=multi-party) |
| `FEAT_EPHEMERAL_HISTORY_BYTES` | 65536 | Bytes of private-message history ONE CONNECTION may keep in this server's memory (oldest out first; 0 = none). Kept in no store, sent to no server, gone when the connection ends (its exit, or a held session's socket closing). Two kinds: the conversation of two users who both have no account, each party's connection keeping its own copy; and a private message whose recipient silences the sender (PRIVMSG, NOTICE, a reaction TAGMSG, a multiline batch), which is answered as delivered and kept for the SENDING connection alone, so that connection's `CHATHISTORY` pages and `TARGETS` show it like a stored one and nobody else's do (not the recipient, not the sender's other devices, not a later connection) |
| `FEAT_CHATHISTORY_ADVERTISE_PM` | FALSE | Include `pm=` in capability value |
| `FEAT_CHATHISTORY_PM_NOTICE` | FALSE | Send policy notice on connect |
| `FEAT_CHATHISTORY_FEDERATION` | TRUE | Enable S2S chathistory queries to other servers. Off while a storage peer is linked, a page (or TARGETS, or a bouncer catch-up leg) that would have asked it is answered locally, `evilnet.github.io/chathistory-partial` with no end tag (W5 Push F) |
| `FEAT_CHATHISTORY_FED_CHILDREN` | TRUE | A federated channel page asks the stores that advertise `K` for the context children (reactions, REDACTs) of its own rows whose `[row, now]` this server did not receive (`CH Q K`, W5 Task 14), and this server's `CH A S` carries `K`. FALSE stops the requests and drops `K` from the ad at the next link; the server still answers requests. An operator off switch. Off reopens on that server the gap the request closes: since W5 Task 13 a store holds a reaction only if it had a member there, so a reaction said on another store while this one had none, to a row only this one holds, never reaches its pages. |
| `FEAT_CHATHISTORY_REQUIRE_AUTH` | FALSE | With it on, a channel with no authenticated member that is not `+H` stores nothing. Since W5 Task 13 it is part of the one storage gate every channel row passes -- messages, reactions (`TAGMSG`), multiline batches and every channel event (JOIN, PART, MODE, TOPIC, KICK, QUIT, NICK) -- and of the receive windows: a window is open only while the rule lets the channel store, so a span it refused is never answered locally as complete. A `SET` re-decides every channel's window in one batch (INFO `history: CHATHISTORY_REQUIRE_AUTH changed: ...`). It should match on every storage server; a mismatch is safe (the server with it on refuses rows a peer keeps, and its windows send those spans to the peers). Afternet runs it on. |
| `FEAT_CHATHISTORY_TIMEOUT` | 5 | Seconds to wait for S2S federation responses |
| `FEAT_CHATHISTORY_STORE` | TRUE | Actually store messages locally to RocksDB |
| `FEAT_CHATHISTORY_WRITE_FORWARD` | TRUE | Forward writes to storage servers (Phase 4 federation) |
| `FEAT_CHATHISTORY_STORE_REGISTERED` | TRUE | Store history for registered channels even on non-storage servers |
| `FEAT_CHATHISTORY_TRIM_SLICE_MS` | 15 | Main-loop ms one retention/eviction slice may take (clamped 1..1000); resets the `max slice` STATS figure when changed |
| `FEAT_CHATHISTORY_PRESENCE_SYNC_SLICE` | 2000 | Strict presence's link-time sync (every stored account window sent as PN lines to a fork peer at its END_OF_BURST): lines per slice, one slice a second, whole records (values below 1 count as 1). A slice also stops while the link's sendq is over half its limit; no line ceiling (the pre-W5 one-pass walk stopped at 20 000 lines and never synced the accounts sorting after the cut). A relink restarts the sync; `burst-synced N interval(s) to S in M slice(s)` in the SYSTEM log at the end |
| `FEAT_HISTORY_MAP_SIZE_MB` | 1024 | The store's logical size cap in MB (0 = no cap); a REAL cap enforced by the trim engine (see "Storage Watermarks" below) |
| `FEAT_CHATHISTORY_HIGH_WATERMARK` | 85 | % of the cap (`HISTORY_MAP_SIZE_MB`) that starts eviction |
| `FEAT_CHATHISTORY_LOW_WATERMARK` | 75 | % of the cap eviction drains to |
| `FEAT_CHATHISTORY_USER_QUOTA` | TRUE | Gate the per-owner share step of eviction (off = oldest-overall only, no owner fairness) |
| `FEAT_CHATHISTORY_USER_QUOTA_PCT` | 10 | An owner's share of the cap (1..99%); over it, that owner's own oldest rows evict first |
| `FEAT_CHATHISTORY_MAINTENANCE_INTERVAL` | 300 | Seconds between maintenance cycles (floor 60); also the pass-start tick when no slice backlog remains |
| `FEAT_CHATHISTORY_EVICT_BATCH_SIZE` | 1000 | **Unused** — a pre-2026-11 row-count eviction batch; the current trim engine is governed entirely by `CHATHISTORY_TRIM_SLICE_MS`'s time budget. Kept only for config compatibility |
| `FEAT_CHATHISTORY_DB_AUTOGROW` | TRUE | Legacy libmdbx-era flag; ignored under RocksDB (kept for config compatibility) |
| `FEAT_CHATHISTORY_DB_NOSYNC` | TRUE | Defer fsync on the chathistory CF; flushes happen via the periodic sync interval below |
| `FEAT_CHATHISTORY_DB_SYNC_INTERVAL` | 10 | Seconds between periodic WAL syncs when nosync is enabled |

**Storage vs CAP Decoupling**: `FEAT_CAP_draft_chathistory` controls whether the server advertises and handles the `draft/chathistory` capability for clients. `FEAT_CHATHISTORY_STORE` controls whether the server actually stores messages locally. Setting `STORE=FALSE` with `CAP=TRUE` creates a "relay server" that can handle chathistory queries by forwarding them to storage servers via federation, without storing messages itself. This is useful for leaf servers that want to offer chathistory to clients without the storage overhead.

**Retention Purge**: Messages older than `CHATHISTORY_RETENTION` days are aged out by walking a persistent time index (`by_time`, globally ordered by timestamp — not a scan of the messages store) in budgeted main-loop slices, through the same one-delete-per-row path eviction uses. Each slice takes at most `CHATHISTORY_TRIM_SLICE_MS` ms (default 15, clamped 1..1000) of main-loop time; while a backlog remains the slice timer re-arms every second (ircd timers have whole-second resolution — a large backlog drains over minutes, never in one blocking pass), and with nothing left to do the next pass starts at the regular `CHATHISTORY_MAINTENANCE_INTERVAL` tick. Lowering `CHATHISTORY_RETENTION` kicks a pass immediately instead of waiting for that tick. Set `CHATHISTORY_RETENTION` to 0 to disable age-out entirely. (Replaces the pre-2026-11 `history_purge_old`, a full scan of the messages column family every maintenance tick that stalled the main loop for roughly 12-21 seconds per pass once the store held a few hundred MB — see the chathistory-trim plan and the deferred-items register.)

**Retention advertisement** (fork extension): storage servers advertise `evilnet.github.io/CHATHISTORYRETENTION=<seconds>` (and, for a transition release, the old name `evilnet/CHATHISTORYRETENTION` with the same value) (days × 86400) in ISUPPORT next to the spec's `CHATHISTORY=<limit>` (vendor-prefixed, as IRCv3 does with `draft/ICON`), so clients can stop paging past the horizon. Hint only; requests past it are still answered. Re-announced through `draft/extended-isupport` when the value or `CHATHISTORY_STORE` changes. See `docs/features/chathistory.md`.

**Federation**: When enabled, if local RocksDB results are incomplete (fewer messages than requested or gaps detected), the server will query all other servers for additional messages. Results are merged and deduplicated by msgid before returning to the client. This allows clients to access history even if their connected server was down when messages were sent.

**Write Forwarding (Phase 4)**: When `CHATHISTORY_WRITE_FORWARD` is enabled and `CHATHISTORY_STORE` is disabled, non-storage servers forward incoming messages to storage servers via CH W/WB tokens. This creates a hub-and-spoke architecture where leaf servers relay to hub storage servers.

**NOSYNC Mode**: When `CHATHISTORY_DB_NOSYNC` is enabled (default), the chathistory CF skips per-commit `fsync` on the WAL. A background flush runs at `CHATHISTORY_DB_SYNC_INTERVAL` seconds. This significantly reduces I/O overhead on the write-hot chathistory path (every PRIVMSG triggers a put). On clean shutdown the WAL is flushed; on crash a few seconds of trailing messages may be lost — acceptable for chathistory.

(Under libmdbx this was wired through `MDBX_SAFE_NOSYNC` + a periodic sync timer; under RocksDB the equivalent is `Options::manual_wal_flush + bytes_per_sync` driven by our own timer. Same observable behaviour from a deployment standpoint.)

**Storage Watermarks**: `HISTORY_MAP_SIZE_MB` (default 1024 MB; 0 = no cap) is now a REAL logical cap as of this deploy — earlier builds parsed the feature but RocksDB silently ignored it, so there was no effective size-based eviction. The cap is measured in LOGICAL bytes, not raw disk: the trim engine accounts each row's messages key+value, its multiline blob (if any) and its two index rows (`by_time`/`by_owner`) plus a fixed 48-byte overhead — it does **not** count the `msgid_index`, `reply_index`, `redact_index` or paste rows, SST block/index overhead, or live tombstones, so actual disk usage can run an estimated **1.3-2x** the configured cap. Size `HISTORY_MAP_SIZE_MB` against free disk with that multiplier in mind.

- Eviction starts once the logical total is strictly above `CHATHISTORY_HIGH_WATERMARK`% of the cap (default 85%) and drains to at most `CHATHISTORY_LOW_WATERMARK`% (default 75%).
- While `CHATHISTORY_USER_QUOTA` is TRUE (default), any owner holding more than `CHATHISTORY_USER_QUOTA_PCT`% of the cap (default 10%) has **its own oldest rows** evicted first, so a flooder or heavy talker only displaces their own history — never anyone else's. The owner bucket `-` (no derivable owner) is never share-trimmed. The share applies only once the store is at the cap; below it nobody is trimmed for holding a large share.
- Once nobody is over their share, the **oldest rows overall** are evicted next, regardless of owner.
- Both steps run in the same budgeted, resumable main-loop slices as retention age-out above — never a blocking batch.
- `CHATHISTORY_EVICT_BATCH_SIZE` is **unused**: see the table above.
- Per-owner eviction gaps (a flooder's own oldest rows trimmed at the cap) are invisible to clients — no gap marker is sent, and the server's federation-advertised retention window does not change for them. Only an oldest-overall drain moves the server's real cutoff inside its advertised retention, which the server then advertises truthfully over `CH A S`/`CH A R` (see the retention advertisement paragraph above); evicting one over-share owner's oldest rows does not.

**PM Consent Modes** (CHATHISTORY_PRIVATE_CONSENT):
- **0 = Global**: All PMs stored unless either party explicitly opts out via `METADATA * SET chathistory.pm * :0`
- **1 = Single-party**: Store if sender OR recipient has opted in (explicit opt-out always overrides)
- **2 = Multi-party (default)**: Store only if BOTH sender AND recipient have opted in (most privacy-respecting)

**User Opt-In/Out**: Users control PM history storage via metadata:
```
METADATA * SET chathistory.pm * :1     # Opt-in
METADATA * SET chathistory.pm * :0     # Explicit opt-out (blocks storage in all modes)
METADATA * CLEAR chathistory.pm        # Clear preference (use server default)
```

**Capability value**: the cap is advertised as `draft/chathistory=<CHATHISTORY_MAX>` — a bare
integer, the per-request row limit (also `ISUPPORT CHATHISTORY=<n>`). The spec defines no value;
it is kept deliberately because goguma pages a target's backlog by comparing each page's length
against this value (a bare cap reads as 1000 there, so against our clamp every full page would
look short and goguma would fetch one page per target). Audited 2026-09-06 against goguma's
source; do not drop it without re-checking that client. PM policy is *not* carried in the cap
value (the older `limit=…,pm=…` form no longer exists); see the ISUPPORT tokens and the
`chathistory.pm` metadata above.

**Connection Notice** (CHATHISTORY_PM_NOTICE): When enabled, sends a NOTE (standard-replies) or NOTICE on connect informing users of the PM storage policy and how to opt-in/out.

### Metadata Storage Configuration (era-2, two-tier)

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_METADATA_MAX_KEYS` | 20 | Limit on the keys of a logged-in account (and of a connection whose SASL has succeeded before registration; an account written with no client online), enforced on SET at the server where the write is made. The other two key limits follow it while they are -1, so set all three together. Do not raise it to hundreds of keys until every fork server runs the server-to-server metadata catch-up that pages and fingerprints an account's rows (earlier catch-up carries only the newest 128 rows of an account). For a user, mode-synced keys (`umode.*`, `chathistory.nostorage`, `chathistory.pm`), IRCv3 registry keys (avatar bot color display-name homepage pronouns status) and `draft/persistence/` keys do not count; for a channel, avatar, display-name and `draft/persistence/` keys do not count (`draft/persistence/` keys are written by the server, not by clients). A peer's row is applied whatever this says (a ceiling of 4x the holder's cap, never under 80, only stops a runaway peer). `draft/metadata-2`'s `max-keys` advertises the logged-in figure plus the 14 exempt keys a client may set on itself (34 by default) |
| `FEAT_METADATA_MAX_KEYS_CHANNEL` | -1 | Limit on a channel's own keys. -1 follows `METADATA_MAX_KEYS`; 0 or more is the cap. Only avatar, display-name and `draft/persistence/` keys (written by the server) stand outside it |
| `FEAT_METADATA_MAX_KEYS_UNAUTH` | -1 | Limit on the keys of a user who is not logged in. -1 follows `METADATA_MAX_KEYS`; 0 or more is the cap. With 0 such a user can set only the IRCv3 registry user keys and the keys synced with user modes (its `draft/persistence/` keys also stand outside the cap, but the server writes them) |
| `FEAT_METADATA_MAX_VALUE_BYTES` | 300 | Per-value size limit (bounded by the 512-byte IRC line), enforced at the writing server; a peer's row is applied up to 1023 bytes, our value buffer (`METADATA_VALUE_LEN`; our buffer size, not a spec limit). Advertised as `max-value-bytes` |
| `FEAT_METADATA_MAX_SUBS` | 50 | Subscription limit (SUB) of a logged-in client. Keep it at least the account cap plus the keys a client follows for others. Advertised as `max-subs` (the CAP value follows `METADATA_MAX_KEYS`, `METADATA_MAX_VALUE_BYTES` and this setting at runtime) |
| `FEAT_METADATA_MAX_SUBS_UNAUTH` | -1 | Subscription limit of a connection that is not logged in. -1 follows `METADATA_MAX_SUBS`; 0 or more is the limit |
| `FEAT_METADATA_RATE_LIMIT` | 10 | Per-client METADATA command rate limit |
| `FEAT_METADATA_BATCH_MAX_LINES` | 100 | Lines one `evilnet.github.io/metadata-batch` batch may hold (the capability's `max-lines`); the line past it fails the batch (`FAIL BATCH METADATA_BATCH_MAX_LINES <n>`); a batch is held to the value in effect when it was opened. 0 withdraws the capability (CAP DEL; a registered client's opening is answered `FAIL BATCH UNKNOWN_TYPE`, one before registration `FAIL BATCH METADATA_BATCH_INVALID`). A change is announced by CAP NEW |
| `FEAT_METADATA_BATCH_METER_WINDOW` | 600 | Seconds of metadata debt the metadata batch meter allows; 0 turns the meter off. A batch is judged once, at its `BATCH -`, before any line runs: its price is what its lines cost alone (`2 + bytes/120` s a line at the defaults; before registration always 2 and 120), judged against the larger of the account's (the SASL account before registration; registration does not clear it) and the connection's metadata debt; admitted when there is no debt or debt + price <= this, then charged to both; else refused whole, `FAIL BATCH METADATA_BATCH_COOLDOWN <seconds>` under the `BATCH +` label. What is thrown away (a batch not applied, dead lines) is charged by size as for multiline (before registration nothing goes on the ordinary clock). The meter never refuses an opening. The longest wait a refusal can name is the price of the dearest batch that can be admitted, 100 lines of the largest size a line may have (584 bytes): 100 x (2 + 584/120) = 600 s at the defaults; no refusal names more unless the server's clock stepped back (the upper bound the code holds a clock to: 100 x 2 + 58810/120 + 100 = 790 s). The rules are multiline's (`docs/features/multiline.md`, "What feeds the debt"); see `docs/features/metadata.md` |
| `FEAT_METADATA_BATCH_MAX_BYTES` | 32768 | Bytes one metadata batch may hold (`max-bytes`): per line 8 for `METADATA` plus 1 + the length of each parameter (the trailing `:`, tags and CR LF not counted); the line past it fails the batch (`FAIL BATCH METADATA_BATCH_MAX_BYTES <n>`); a batch is held to the value in effect when it was opened. 0 fails every batch that holds a line. It does not price a batch (the meter does) and does not bound its size as sent: while a metadata batch is in flight the receive queue may hold one batch more, `METADATA_BATCH_MAX_LINES` x 586 + 210 bytes (58810 at the defaults; 586 = `@batch=` + a 64-byte reference + a space + a 512-byte body + CR LF; 210 = the longest untagged opening line, 137, and the closing line, 73), and a line longer than 586 bytes fails the batch (`METADATA_BATCH_INVALID`). Every class that metadata-aware clients use should have a sendq that holds a full batch's answer -- for SETs about this + 60 x `METADATA_BATCH_MAX_LINES` bytes (about 39000 at the defaults with a 28-character server name and 10-character nicks; a SUB batch's answer grows with the keys it names, one reply per key), and as much again in notifications for a client subscribed to the keys being written (100 public SETs put up to about 36000-38000 bytes into every subscribed client's send queue that shares a channel) -- and an account's whole sign-on, about keys x (70 + key + value bytes) plus the rest of the sign-on (about 179000 + 4000 for 500 keys of 8 + 280 bytes on the test bed; more with a long MOTD). The server writes each burst in one pass; client sockets have a 2048-byte send buffer and once a write would block the server does not try again in that pass, so what has not left waits in the send queue. Measured on one host with sendq 160000 only: see `docs/features/metadata.md` |
| `FEAT_METADATA_BATCH_BEFORE_CONNECT` | TRUE | Whether the `evilnet.github.io/metadata-batch` capability's value carries the token `before-connect` (last: `max-lines=100,max-bytes=32768,before-connect`): a client whose SASL exchange completed on this connection (`903`; a login by `REGISTER` does not count) and that has not sent `CAP END` may send one batch of `SUB`/`UNSUB` lines on `*` before registration. It is held to its `BATCH -`, answered at once with the `-sub` batch (named by the nick the server has accepted for the connection, `*` while it has accepted none: before `NICK`, and when the `NICK` is deferred to registration because a bouncer session's client holds the nick -- every revive and attach with the usual nick; a client accepts either), followed by no synchronization and no other metadata line before registration. A `SET` in it, the batch still open at `CAP END`, or any other line sent while it is open (`NICK`, `USER`, `AUTHENTICATE`, `PING`, `PONG`...: that line still runs, registration completes) fails it (`METADATA_BATCH_INVALID`, nothing applied); a batch left open on a connection that never registers is failed `TIMEOUT` if it has been open `CLIENT_BATCH_TIMEOUT` when the registration timeout closes the connection, else it goes with the connection unanswered (only the `ERROR`), nothing of it applied. Before `CAP END` the connection has no class: the answer is held to `DEFAULTMAXSENDQLENGTH`, not the class `sendq` (see `docs/features/metadata.md`, Send queue). It is judged by the meter at its close against the SASL account's debt, and registration does not clear that debt. The subscriptions and the opening count belong to the connection: a client subscribes on every connection, and a connection that revives a held session brings its own. A change is sent to cap-notify clients as `CAP NEW`; FALSE leaves the token out and refuses every opening before registration; the per-connection rules stay (a hold still frees the subscriptions, a revive still gives the reviving connection's subscriptions, opening count, dead batch reference and batch tail). See `docs/features/metadata.md` |
| `FEAT_LIST_AVATAR_TAG` | TRUE | (Shipped 2026-12-06 as e40000e8..38bf7163: nefarious2 PR #311 plus its fix-ups.) A LIST row (322) that names a channel carries the channel's public `draft/metadata-2` `avatar` key as the message tag `evilnet.github.io/avatar`. It goes to a local client that has `message-tags`, is metadata-aware (`draft/metadata-2` + `batch`), is subscribed to `avatar`, and would be given the value by `METADATA <channel> GET avatar` (a +s channel it is only invited to carries none). The value comes from the channel's memory, so there is no store read. A value that does not fit is left off whole, with a debug log line naming the channel. There is no capability for it; the subscription is the client's opt-in. FALSE: no row carries the tag. See `docs/features/list-avatar.md` |
| `FEAT_METADATA_BURST` | TRUE | Send metadata during netburst to IRCv3-aware tree/legacy peers (CRDT peers receive the doc via CR F instead) |
| `FEAT_METADATA_DB` | "metadata" | RocksDB directory path for the metadata CF |
| `FEAT_METADATA_CACHE_TTL` | 14400 | Age (seconds) at which legacy TTL-class rows expire — see tier notes below |
| `FEAT_METADATA_PURGE_FREQUENCY` | 3600 | Seconds between purge sweeps of expired TTL-class rows |
| `FEAT_METADATA_DB_AUTOGROW` | TRUE | Legacy libmdbx-era flag; ignored under RocksDB (kept for config compatibility) |
| `FEAT_METADATA_DB_NORDAHEAD` | TRUE | Legacy libmdbx-era flag; under RocksDB the random-access pattern is handled by per-CF block-cache tuning |

**Two-tier storage model** (era-2; design spec `.claude/para/projects/metadata-era2-completion.md`):
- **Permanent tier** — the real data. Account metadata (authenticated users) and **registered (+R) channel** metadata persist as `target\0key` rows in the metadata CF, visibility-encoded (`P:` private / `*:` public prefix; server-managed `draft/persistence/` keys stay bare = private-by-rule; legacy bare rows read as public). All writes flow through the single `metadata_account_set_ts` chokepoint. On the crdt-mesh branch every permanent row is also CRDT-doc-converged (LWW, minted at the origin only; the reconcile heals remote stores AND live memory, firing subscriber notifies). `+R` hydrates channel memory from the store; `-R` and `METADATA CLEAR` wipe store + doc (tombstones) + live memory network-wide.
- **Ephemeral** — unauthenticated users and unregistered channels are memory + S2S relay only: no store row ever; state dies with the session/channel. (Under CRDT tree-retirement, unregistered-channel metadata converges only within the source's tree horizon until the MR-6 delivery work — permanent-tier data is unaffected, the doc carries it.)
- **TTL tier (legacy, write-dead)** — rows carrying a timestamp decay after `CACHE_TTL` via the purge sweep. Era-2 removed the writers (remote channel cache; TTL oper offline-SET); the sweep remains to age out pre-era-2 rows.
- The era-1 "cache-aware" machinery this section used to describe (`FEAT_METADATA_CACHE_ENABLED`, `FEAT_METADATA_X3_TIMEOUT`, `FEAT_METADATA_QUEUE_SIZE`, the X3 heartbeat/write-queue) no longer exists.
- **Retired wire surface**: the `MDQ` query token and the `MD` `Z` compressed-passthrough flag are removed on crdt-mesh (no live sender ever existed; the production `ircv3.2-upgrade` fork retains them until the era-2 cherry-pick lands there).
- **Visibility on GET**: a private key the viewer cannot see answers 766 (`RPL_KEYNOTSET`) exactly like an absent key — key existence does not leak.

### Compression Configuration (Nefarious)

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_COMPRESS_THRESHOLD` | 256 | Minimum value size (bytes) to trigger zstd compression |
| `FEAT_COMPRESS_LEVEL` | 3 | zstd compression level (1-22, higher = better ratio, slower) |

**Compression**: When built with `--with-zstd`, Nefarious automatically compresses RocksDB-stored values (metadata, chathistory, multiline `ml_content`) that exceed the threshold.

**Compression Levels:**
- Level 1: Fastest, ~60% of max compression
- Level 3: Default, good balance (recommended)
- Level 9: Similar to zlib -9
- Level 19-22: Maximum compression, much slower

**Compression Passthrough (Z flag) — RETIRED (era-2)**: the P10 `MD` `Z` pre-compressed
passthrough was removed on crdt-mesh — no originator ever existed, and it bypassed the
single storage chokepoint. The production fork retains the code until the era-2
cherry-pick. Application-level zstd (above) owns metadata value compression.

**RocksDB CF compression is intentionally OFF** for the CFs that hold these blobs — chathistory (`messages`, `msgid_index`, `targets`, `quotas`, `reply_index`), metadata (`metadata`, `readmarkers`, `bouncer_sessions`), and `ml_content` / `ml_paste_secrets`. All callers pass `compress=0` to `db_cf_open`, so the RocksDB adapter (`ircd/db_rocksdb.c:make_cf_options`) skips `rocksdb_options_set_compression`. Application-level zstd (above) owns the bytes end-to-end (on the prod fork the retired Z-flag passthrough also feeds pre-compressed blobs in); RocksDB stores them byte-for-byte. The `db_cf_opts.compress` plumbing is kept for future CFs that hold *never*-app-compressed data and could benefit from RocksDB-level compression.

(Future work — getting both application-level passthrough *and* RocksDB-level compression: RocksDB supports `bottommost_compression` to compress only the deepest LSM level. Hot tiers stay uncompressed so passthrough and reads are fast; cold blobs at the bottom level get compressed during major compaction. The trade-off is that pre-compressed blobs would also be re-compressed when they reach the bottom level — wasting CPU briefly per compaction. Worth considering when storage size starts mattering more than write latency.)

### Presence Aggregation Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_AWAY_STAR_MSG` | "Away" | What a client that did NOT negotiate draft/pre-away is shown for a user whose every connection said `AWAY *`: substituted at emission (away-notify, WHOIS, PRIVMSG/INVITE auto-reply, WHOWAS). The stored reason and the server-to-server wire are the star itself, and a draft/pre-away client receives the star, so it can treat the change as the attention signal it is and print nothing (2026-09-16; before, the word was stored and relayed, so every app switch announced away/back to everyone) |
| `FEAT_AWAY_THROTTLE` | 0 | Minimum seconds between AWAY status changes (0 = disabled) |

**Presence Aggregation**: When enabled, the IRCd tracks all connections per account and computes an "effective" presence using "most-present-wins" logic:
1. If any connection is PRESENT → account is PRESENT
2. If all connections are AWAY (with message) → account is AWAY
3. If all connections are AWAY-STAR → account is hidden

**Away-Star**: Special away state (`AWAY *`) for hidden/background connections (e.g., mobile apps when backgrounded). These don't count toward presence.

**Away Throttle**: When `AWAY_THROTTLE` is set to a value > 0, users are rate-limited on how frequently they can change their away status. This prevents abuse and reduces network traffic from clients that rapidly toggle away state. The value represents the minimum seconds between AWAY command changes.

**Persistence**: `last_present` is served **virtually** from live bouncer/presence state; the reserved metadata key of the same name is a legacy TTL-tier row whose store writer (`account_conn.c`) is dead code — do not rely on the CF row. (Network-wide `last_present` is a separate deferred track.)

### Bouncer Sessions and +Z (Nefarious)

The settings the 2026-12-16 fork landing (tip 19eadfde) added or changed, and the hold settings, which the fork's own
`doc/readme.features` does not list yet. The session model itself is in the `bouncer-architecture` skill.

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_BOUNCER_REQUIRE_TLS` | TRUE | Bouncer sessions take TLS connections only. A connection counts as TLS when it has user mode +z (a TLS listener, STARTTLS, or a WEBIRC gateway passing `secure` from a WebIRC block with `enableoptions`); a TLS-terminating proxy that does not pass the flag makes its clients plaintext, for this and for +Z. A plaintext login is never refused for it: it registers as an ordinary client in no session. If the account has a session (held or live, on any server) it stays beside it under a nick of its own, outside the session's channels, without replay, and its JOIN/PART change no persistence profile. It is told once per connection by `NOTE BOUNCER TLS_REQUIRED`. Turning hold on from a plaintext connection (`MODE +b`, `BOUNCER SET HOLD on`, `PERSISTENCE SET ON`), `BOUNCER TOKEN` and `BOUNCER RESUME` answer `TLS_REQUIRED`; the other BOUNCER and PERSISTENCE subcommands still work there. Each server's own setting, not sent to the others: set it the same everywhere (a server with it FALSE, or one release older, still lets its plaintext logins into a session held anywhere) |
| `FEAT_BOUNCER_SESSION_HOLD` | 14400 | Base hold, in seconds, of a session whose last connection dropped. The hold a session gets is the EARNED one: base + base/4 per connection of the session + 1 h per full 24 h attached, capped at `BOUNCER_MAX_HOLD`. A connection is the login that made the session, every resume from a hold, and every device that attaches to it or joins it by turning hold on, counted on the server it lands on. `BOUNCER INFO` shows `connects=` and `hold_time=`; for a live session `hold_time=` is the hold it would get if its primary dropped now, the time attached so far included (the same on every fork server since fork c00f5cc0: the primary's server states when its socket attached, `BX U ta=`'s second word; a server one release older shows the attached time as of the last hold, promotion or link burst) |
| `FEAT_BOUNCER_MAX_HOLD` | 1209600 | Cap of the earned hold (14 days) |
| `FEAT_BOUNCER_HOLD_DECAY_PERCENT` | 50 | While a session is held and idle: after this share of the earned hold, what is left halves per quarter of it, never below the base |
| `FEAT_CHMODE_Z_STRICT` | TRUE | With it, +Z cannot be set while a plaintext user the channel can see is in it, and the +A/+U keys do not get a plaintext user past +Z. A session's plaintext DEVICE (in no NAMES or WHO) never holds +Z back: +Z is judged per connection, and the device leaves the channel when +Z is set, with or without this setting. A server one release older refuses that +Z from its own users and takes no device out |

### SASL positive login cache (IRCd)

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_SASL_POSCACHE_TTL` | 300 | With `SASL_LOCAL`, seconds this server remembers that Keycloak accepted a name and password: a PLAIN login with the same pair inside that time is answered from the cache and Keycloak is not asked (0 = no cache). PLAIN only, in memory, as a keyed hash, and only when Keycloak's answer carried the user's id. Meant to run WITH the Keycloak webhook (which drops an account's entries on every server when a credential changes or the account is deleted or disabled) or with a short TTL: with neither, a changed or removed password keeps logging in here until its entry expires. A login answered from the cache proves no Keycloak id: a bouncer session adopts none from it |

### P10 Protocol Features

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_P10_MESSAGE_TAGS` | TRUE (since 249afa77, 2026-11-14; FALSE before) | Send the compact S2S tag region to fork peers (those announcing flag `v`); legacy servers and X3 never get it |

**P10 Message Tags**: When enabled, Nefarious includes IRCv3 message tags (msgid, time, etc.) in P10 server-to-server messages. This allows services like X3 to receive and process message metadata. On by default since 249afa77 (2026-11-14); before, off by default. The region is sent only to a peer that announced the IRCv3 SERVER flag `v`, so a legacy server or X3 never receives it. A fork server with no config line next to an older fork build with no line carries tags one way only: upgrade fork servers together or pin the line (production pins it TRUE).

**SERVER flags tied to it (fork `e3b85a34`)**: a fork server announces the SERVER flag letters `H` (bouncer hold marks) and `K` (the relay rules for two same-nick clients of one bouncer session met across a server that hosts neither) only while `P10_MESSAGE_TAGS` is on; a runtime change takes effect when the link is made again. While any fork server a server knows of announces no `K` (this setting off there, or an older build), that server declines no N between two such clients and the classic collision rules decide (at one nick timestamp both clients end). Keep the setting on, and the same, on every fork server.

### SASL Re-authentication and Failure Limit (IRCd)

Shipped on the fork at 426b2808 (2026-11-15).

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_SASL_REAUTH` | "any" | What a registered, logged-in SASL 3.2 client's re-authentication may do: `any` (any mechanism, the account may change), `same` (any mechanism, the same account only), `refresh` (only the same-account OAUTHBEARER token refresh). A bad value keeps the previous one |
| `FEAT_SASL_MAX_FAILURES` | 5 | Failed SASL exchanges allowed on one connection (0 = no limit) |

**Which clients the setting governs**
- A connection that sent `CAP LS` with version 302 or higher is a SASL 3.2 client for the rest of its life (a later `CAP LS` never lowers it). An explicitly requested `cap-notify` does not make a client 3.2.
- Every other connection gets SASL 3.1's answers, as stock master gives them: after registration every `AUTHENTICATE` is `462`; before registration any further `AUTHENTICATE` after a successful login is `907`.

**Numerics** (the most specific one that exists; `904` only where nothing more specific does)
- `907`: a non-refresh attempt under `refresh`; a re-authentication that proves a different account where that is not allowed; an account change by a connection of a bouncer session (every setting); a client whose registration is not finished; a name that differs only by casemapping; `EXTENDED_ACCOUNTS` off.
- `904`: the same name under another Keycloak id (every setting, where the login carries an id).
- `FAIL AUTHENTICATE ALREADY_AUTHENTICATED` accompanies these for standard-replies clients.
- A failed, aborted or refused re-authentication leaves the existing login untouched, before and after registration (before registration an earlier login stands until another exchange succeeds).

**An account change under `any`**
- Announced as `AC <numeric> M <account> <timestamp> [<id>]` from the client's own server; stock master and X3 accept it. The timestamp slot is always present.
- History presence is not inherited on a switch (it is on a services rename; the two are told apart by the line's source).
- The connection's mode-synced user modes are re-derived for the new account; cached ban verdicts are cleared (also on a first login after registration and on services-forced account changes).
- On a network where every login gets a bouncer session (`BOUNCER_DEFAULT_HOLD`), only clients outside a session can switch.

**Deploy rule**: the default is `any`. A network whose policy is one account per connection sets `refresh` (the bed and production do). Keep `refresh` or `same` until every fork server runs a build with this change: an older fork server treats a switch as a rename and broadcasts the inherited presence window.

**Failure limit**
- Counted: an exchange whose credentials went to a backend and ended without a login (bad credentials, a refused token, an over-long response, a proven account refused by policy, or the client aborting or abandoning it after the credentials were sent). Not counted: an abort before anything was sent, a mechanism that is not offered (`908` + `904`), the server's own unavailability or a timeout while the request is still with the backend, and the `907`/`462` refusals given before an exchange starts. A successful login or refresh resets the count; a REGISTER login does not.
- At the limit before registration: the failure gets its numeric, then the connection is closed with "Too many SASL failures". After registration: no disconnect; further exchanges are refused with `904` until the client reconnects. Once reached, the limit is final for that connection.
- Under `refresh`, five failed token refreshes in a row lock that connection out of refreshing until it reconnects. Under `any`/`same` a logged-in client can alternate its own refresh with guesses at another account, so only fake lag bounds the guess rate.

### SASL mechanism list: `SASL_LOCAL_MERGE` (IRCd)

Shipped 2026-12-06 as 84e5cb09..3af3254e: nefarious2 PR #314 plus its fix-ups.

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_SASL_LOCAL_MERGE` | FALSE | With `SASL_LOCAL` on and Keycloak reachable, the sasl value (CAP LS `sasl=`, CAP NEW, 908) is `SASL_LOCAL_MECHANISMS` alone. With this on, it is `SASL_LOCAL_MECHANISMS` followed by each mechanism the relay offers that the local list does not name (case ignored), in the relay's order |

- **The relay list** is IAuth's own list while IAuth handles SASL, else the list services announced, else `SASL_DEFAULT_MECHANISMS`. It is merged only while the relay can take a mechanism.
- **Registered clients are never offered IAuth's part**, because IAuth serves only registering clients. A cap-notify CAP 302 client whose `CAP LS` gave the longer value is sent one `CAP NEW :sasl=<registered value>` at the end of its registration (a plain registration, a revive of a held session, an attach as another device). Where the two values are the same, nothing is sent.
- **Services' part drops out when their list does.** Under `SASL_SERVER "*"` that happens only when the server that announced the list leaves, including behind a splitting hub; with a named `SASL_SERVER`, when a matching server leaves. IAuth's part drops out when IAuth stops handling SASL.
- The value is always a clean list (no empty names, no repeats, whole names, at most 126 bytes).
- **Cap-notify clients get CAP NEW on a change**, including at a `/SET` of `SASL_LOCAL_MERGE`, `SASL_LOCAL`, `SASL_LOCAL_MECHANISMS`, `SASL_DEFAULT_MECHANISMS`, `SASL_SERVER` or `CAP_sasl`. The log names the setting.
- **Behaviour change for everyone, merge on or off:** under `SASL_SERVER "*"` an unrelated server leaving no longer clears services' mechanism list.
- **IAuth handles SASL only when its `#IAUTH POLICY` has `S` and the program reads that line.** iauthd-ts (and iauthd.pl) read only the file named by `-c` and follow no `include`; where `ircd.conf` is a stub of include lines, point `-c` at the file that holds the `#IAUTH` lines. The test bed's hub runs iauthd-ts on the stub, so its IAuth does not handle SASL (`tests/src/ircv3/sasl-local-merge.test.ts` covers both cases).

### GitSync Configuration

Native git-based configuration distribution using libgit2, replacing the shell-based `gitsync.sh` script. Now standard in `ircv3.2-upgrade`.

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_GITSYNC_ENABLE` | FALSE | Enable native GitSync functionality |
| `FEAT_GITSYNC_INTERVAL` | 300 | Sync interval in seconds. The first sync runs about a second after start, not one interval later |
| `FEAT_GITSYNC_CONNECT_TIMEOUT` | 5 | Seconds allowed to connect to the remote (0 = the system's) |
| `FEAT_GITSYNC_TIMEOUT` | 10 | Seconds one read or write on the remote may wait |
| `FEAT_GITSYNC_DEADLINE` | 120 | Seconds a whole sync (it runs in a second ircd process, `ircd --gitsync-sync`) may run before it is killed and reported as `Timeout`; used clamped to 30..3600 |
| `FEAT_GITSYNC_CA_FILE` | "" | CA bundle an HTTPS remote's certificate is verified against (empty = the system's) |
| `FEAT_GITSYNC_REPOSITORY` | "" | Git repository URL (SSH or HTTPS) |
| `FEAT_GITSYNC_BRANCH` | "master" | Git branch to track; a branch the remote does not have is a failed sync |
| `FEAT_GITSYNC_SSH_KEY` | "" | Path to SSH private key for authentication |
| `FEAT_GITSYNC_LOCAL_PATH` | "gitsync" | Local directory for the checkout. Refused if empty, `/`, or the server's working directory or an ancestor of it |
| `FEAT_GITSYNC_CONF_FILE` | "gitsync.conf" | Config file name in repository |
| `FEAT_GITSYNC_CERT_TAG` | "" | Git tag containing SSL certificate |
| `FEAT_GITSYNC_CERT_PATH` | "" | Path to cert file within the repo (alternative to a blob tag) |
| `FEAT_GITSYNC_CERT_FILE` | "" | Override for certificate output path (defaults to SSL_CERTFILE) |
| `FEAT_GITSYNC_HOST_FINGERPRINT` | "" | Known host key fingerprint (TOFU) |

**GitSync Architecture**:
- Uses libgit2 for the git operations, in a second ircd process (`ircd --gitsync-sync`; natively on Linux the server's own running image, under valgrind or without `/proc` the ircd file on disk) that the server kills at `FEAT_GITSYNC_DEADLINE`; the server itself never calls libgit2
- Supports SSH key authentication (from ircd.pem or separate key file)
- TOFU (Trust On First Use) for host key verification; an HTTPS remote's certificate is verified
- Cert tags allow distributing SSL certificates via git
- Remote control via GITSYNC oper command (force sync, status, pubkey, hostkey)
- First start: an `include` of the synced file that does not exist yet is not an error when GitSync is enabled; the first sync fetches it and the config is re-read
- The checkout is re-pointed in place when the repository or branch changes; an existing checkout is never deleted. Untracked or ignored files that are in the way are stashed (recoverable with `git stash list` in the checkout); a commit carrying a symlink or a submodule is refused
- Trust model: whoever can write to the config repository is trusted like the server admin (the synced file can define Operator and IAuth blocks)
- A remote that accepts the SSH connection and then never answers no longer blocks the server: the sync process is killed at the deadline and the status is `Timeout`, with where it was, for example "timed out after 120 s connecting to host:22 (the connection or the SSH handshake)" (the phase varies). After a sync that did not end with an OK result, and at every process's first sync, the checkout is repaired first; details, the kqueue engine and which binary runs: `docs/features/gitsync.md`

**P10 Token**: The `GS` token enables remote GitSync control between servers.

### Native DNSBL Configuration

Built-in DNS-based blocklist checking without external scripts.

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_NATIVE_DNSBL` | FALSE | Enable native DNSBL lookups |
| `FEAT_DNSBL_TIMEOUT` | 5 | Seconds a list may take to answer before it counts as not listing the client (0 = wait for the resolver) |
| `FEAT_DNSBL_CACHETIME` | 86400 | Seconds an answer is reused (a `DNSBL` block's own `cachetime` overrides it; 0 = never) |
| `FEAT_DNSBL_CACHEMAX` | 16384 | Addresses kept in the cache; the oldest goes |
| `FEAT_DNSBL_BLOCKMSG` | "Your IP is listed in a DNS blacklist" | Message sent to blocked users |

**DNSBL block** (one per list entry): `DNSBL { name = "<zone>"; host = "<index list>"; bitmask = N; action = mark|block_all|block_anon|whitelist; reason = "<mark>"; cachetime = <time>; class = "<class>"; };`

**DNSBL Architecture** (models the iauthd scripts' `#IAUTH DNSBL` lines; fork tip 349dad9b, 2026-11-15):
- The value judged is the last octet of each A record of the answer (every record, up to 16). `host` lists the exact values (0-255) that match; `bitmask = N` matches a value `v` when `v & N`; with both, either matches; with neither, every answer matches. A malformed index list is a configuration error
- Precedence, independent of block order and of the order answers arrive in: a whitelist hit beats every block; `block_all` beats `block_anon`; `block_anon` refuses the client unless it has logged in (SASL, LOC). The scripts differ: there the match handled last decides between block=all and block=anonymous
- Marks come only from entries whose action is `mark` (one word, at most 64 characters); every matching mark entry marks a client that stays. Marks show in WHOIS and are sent to every server and to services
- `class` puts a matched client that stays in that connection class (a class IAuth's `D` gave stands)
- Only definite answers are cached, under the address that was asked about; a failed or timed-out lookup is asked again on the next connection
- IPv6 clients are looked up too (the scripts skip them)
- The verdict is acted on only after IAuth is done with the client, and is undone if the client's address changes (WEBIRC)
- Next to iauthd: configure the same lists on both sides, whitelists included. A native whitelist hit overrides native blocks only; it does not stop a kill from IAuth. Set `#IAUTH DNSTIMEOUT` equal to `DNSBL_TIMEOUT`
- No P10 tokens (DNSBL is local to each server)

**Virtual METADATA Keys**:
- `presence` - Returns current effective presence ("present", "away:message", or "away-star")
- `last_present` - Returns Unix timestamp of when account was last present

### OAUTHBEARER token policy (Nefarious `Keycloak {}` block)

A token passes the signature and expiry checks, then the deployment policy
(`oauth_token_policy()`, `ircd/oauth_policy.c`), on local validation and on the
introspection fallback alike:

| Block item | Feature | Check |
|---|---|---|
| `issuer` | `KEYCLOAK_ISSUER` | `iss` equals it exactly (Keycloak's front-end issuer URL) |
| `allowed_clients` | `KEYCLOAK_ALLOWED_CLIENTS` | `azp` is in the list (case-insensitive) |
| — | — | `typ` absent or `Bearer`: Keycloak ID, refresh, offline and logout tokens are refused |
| `audience` | `KEYCLOAK_AUDIENCE` | one of the `aud` values equals it exactly (case-sensitive) |
| `insecure_token_validation` | `KEYCLOAK_INSECURE_TOKEN_VALIDATION` | `yes` skips all four (DEV/TEST ONLY) |

Each check fails closed: an unset issuer, client list or audience refuses every
OAUTHBEARER token unless insecure mode is on. Keycloak puts `aud=account` in every
access token, so the audience needs an **Audience** protocol mapper
(`oidc-audience-mapper`, "Included Custom Audience" = the configured value, "Add to
access token" and "Add to token introspection" on) on every allowed client, or a
client scope carrying one (optional, for a client whose tokens also go elsewhere).

What it stops: ID, refresh and logout tokens, and access tokens minted without
the audience (other clients and services). What it does **not** stop: a token
that carries the audience, handed by a client to some other server, replayed
here until it expires. Only the client closes that, by sending its token to
this network's own host alone (the seance#378 must-fix). Upgrade
order for a server with OAUTHBEARER users: add the mapper, set `audience`, then run
the build that checks it. PLAIN is unaffected.

Bed: `scripts/setup-keycloak.sh` adds mapper `testnet-irc-audience` (aud
`testnet-irc`) to `irc-client`; the bed's blocks stay `insecure_token_validation =
yes`, and `tests/src/ircv3/sasl-oauth-audience.test.ts` switches the hub to secure
mode for its own run.

### Webhook block (Nefarious, Keycloak event listener)

The ircd runs a small HTTP listener (libkc's `kc_webhook`) for the Keycloak webhook SPI.
Every delivery must be signed by the SPI with the shared secret; unsigned, stale,
replayed and other-realm deliveries are refused and counted.

```
Webhook {
  port = 9090;                    # 0 = disabled
  secret = "ircd-webhook-secret"; # shared with the SPI; required (no secret = every request refused)
  vhost = "10.0.0.5";             # bind address; empty = all interfaces.  Bind to the private interface on prod.
  path = "/keycloak-webhook";     # empty = /keycloak-webhook, /webhook or /
  maxconnections = 16;
  maxrequestsize = 64 kb;         # sizes take a unit: b, kb, mb
  queuemax = 1000;
  batchsize = 10;
  signaturewindow = 300;          # seconds either side of the signature's timestamp; 0 = 300
  legacysecret = no;              # yes accepts the plain X-Webhook-Secret header alone: only for the
                                  # minutes this ircd runs against an SPI that does not sign yet
  realm = "afternet";             # refuse payloads whose realmName differs; default = the Keycloak block's realm
};
```

| Item | Default | Meaning |
|------|---------|---------|
| `port` | 0 | Listener port (0 = disabled) |
| `secret` | "" | Shared secret; the signature is HMAC-SHA256 over `<t>.<body>` with it |
| `vhost` | "" | Bind address (all interfaces when empty) |
| `path` | "" | Accepted URL path |
| `maxconnections` / `maxrequestsize` / `queuemax` / `batchsize` | 16 / 64 kb / 1000 / 10 | Listener limits |
| `signaturewindow` | 300 | Seconds a signature's timestamp may differ from now |
| `legacysecret` | no | Accept the plain secret header without a signature (deploy window only) |
| `realm` | Keycloak block's realm | Refuse other realms' events |

**The signature.** The SPI sends `X-Webhook-Signature: t=<unix seconds>,v1=<hex>` where the
digest is HMAC-SHA256 over `<t>.<body>` with the shared secret, and `realmName` in every
payload.  The ircd refuses (401) a missing, malformed, stale or wrong signature; refuses
(403) a payload whose `realmName` is not its own; refuses (401) a copy of an accepted event
played back (same event id, a signature no newer than the last accepted one); and answers
200 to the SPI's own re-signed retry of an accepted event (same id, newer timestamp)
without acting on it again, counting it as a duplicate.  A secret-only change under
`REHASH` keeps the listener and its counters.

**What the events do.** `USER` delete, disable (`enabled:false` in the update), admin
password reset and credential removal act on the user resolved by the Keycloak id in
`resourcePath`; see `keycloak-webhook-audit-2026-09.md` and the SPI README for the
contract.  `WEBHOOK_KILL_ON_DELETE` / `WEBHOOK_KILL_ON_DISABLE` (features, default off)
escalate a deauth to disconnecting local sockets.

**Seeing it.** `STATS webhook` (opers only) lists the listener's connections, authenticated /
processed / invalid / dropped events, every refusal by cause with the last one's age, the
plain-secret transition count, the count of payloads that named no realm (a pre-signing
SPI), the duplicates (the SPI's re-signed retries, answered 200 and not acted on), and the
handler's counters; a listener whose last start failed (busy port, bad
`vhost`) is reported as NOT RUNNING and a rehash retries it.  Every refusal also reaches
opers who carry the "unauthorized connections" server notice mask (`SNO_UNAUTH`, 32; it is
not in the default oper mask, so add it with `/MODE <nick> +s +32` or in the oper's
`snomask`), at most once per cause per minute with the running count.  A failed listener
start is announced on the general oper notice mask.

**Every server receives (plan 4, 2026-09-24).** The SPI's URL list may name every ircd
(`KC_SPI_EVENTS_LISTENER_WEBHOOK_EVENTS_URL` is comma-separated; the bed lists the primary on
9090 and the leaf on 9091) — the most reliable shape, not a requirement: one reachable hub
suffices, since a receiver relays every event to everything linked to it and catches a
peer up on relink (Rubin, 2026-09-24: hit the hubs, or one target that passes it on).
Each ircd verifies and applies its own delivery: it purges
its own caches and deauths only the sessions it owns (a remote client is its home server's
job, which receives the same event).  It sends one relay per event to every IRCv3-aware
server, `CI <names|*> <kc_id|*> <event_id> <kind>`, whose name slot carries every account
name it resolved (the payload's, the names the id purge dropped from its cache, the
account of every client carrying the Keycloak id), so a peer that owns an id-less session
(authenticated through X3, restored from the bouncer database) can still match it by name.
Kinds: `D` delete, `X` disable, `R` admin reset, `C` credential removed, `E` enable, `P`
purge only.  Every server keeps an applied-events log keyed by the Keycloak event id
(`WEBHOOK_EVENTLOG_SIZE`, 1024 entries; sized at first use, a change takes effect at
restart): a direct delivery or a relay whose id is already there is dropped and counted, so
several direct receivers do not multiply the broadcasts and relays cannot loop.  At the end
of a peer's burst a server sends that peer the log entries of the last
`WEBHOOK_EVENTLOG_WINDOW` (86400 s) as catch-up lines (the same `CI` with a trailing `B`,
oldest first, bounded by the log size); the peer applies what it lacks, forwards it, drops
what it has, so a server that was split or down converges at relink.  A disable superseded
by a later enable of the same subject is caught up as a purge only.  `STATS webhook`
adds `Applied: N direct, N via relay, N via catch-up; already applied: N direct, N relay`
and `Relays: N sent, N forwarded; catch-up N sent, N received; log N entries, oldest N s`.

A session that carries a Keycloak id is matched by that id, so an event for another uuid (a
user re-created under the same name, anyone else) leaves it alone; a session that carries no
id (authenticated through X3, restored from the bouncer database) is matched by name and is
deauthed when a relay or a catch-up names its account, including for a user re-created under
that name.

Two rules follow.  `WEBHOOK_KILL_ON_DELETE` / `WEBHOOK_KILL_ON_DISABLE` must be set the same
on every server: each server now kills its own sockets, so a session's fate depends on
the switch where its primary lives.  Deploy the whole ircd chain together: a server
without this code still purges on a relay but deauths nobody, and a held ghost it owns can
be stranded by a new server's `AC U`.  Not covered: an event no server received within the
SPI's retries is lost, and a relink after a split longer than the window gets no catch-up
for the older events (the positive-cache TTL bounds the password exposure; a live session
of a deleted account on that server is the residue).

**Posture.** No TLS on the listener: run it on a private link (bind `vhost` to the private
interface, keep the port off the public side) and rely on the signature.

### Example Configuration

```
features {
    # Core IRCv3
    "MSGID" = "TRUE";
    "SERVERTIME" = "TRUE";

    # Capabilities
    "CAP_setname" = "TRUE";
    "CAP_batch" = "TRUE";
    "CAP_labeled_response" = "TRUE";
    "CAP_standard_replies" = "TRUE";

    # Draft extensions
    "CAP_multiline" = "TRUE";
    "CAP_chathistory" = "TRUE";
    "CAP_message_redaction" = "TRUE";
    "CAP_draft_account_registration" = "TRUE";
    "CAP_read_marker" = "TRUE";
    "CAP_channel_rename" = "TRUE";
    "CAP_metadata" = "TRUE";
    "CAP_draft_webpush" = "TRUE";   # the parser logs "Unknown feature" for any other spelling

    # Limits
    "MULTILINE_MAX_BYTES" = "4096";
    "MULTILINE_MAX_LINES" = "100";
    "CHATHISTORY_MAX" = "100";
    "CHATHISTORY_DB" = "history";
    "CHATHISTORY_RETENTION" = "7";
    "CHATHISTORY_PRIVATE" = "TRUE";    # PM history (the default)
    "CHATHISTORY_FEDERATION" = "TRUE"; # Enable S2S chathistory queries
    "CHATHISTORY_FED_CHILDREN" = "TRUE"; # Ask K-capable stores for the children of a page's rows
    "CHATHISTORY_TIMEOUT" = "5";       # Seconds to wait for S2S responses
    "CHATHISTORY_STORE" = "TRUE";      # Store messages locally (FALSE = relay-only)

    # Metadata caching
    "METADATA_DB" = "metadata";        # RocksDB directory (metadata CF lives here)
    "METADATA_BURST" = "TRUE";         # Send metadata during netburst

    # Compression (requires --with-zstd)
    "COMPRESS_THRESHOLD" = "256";      # Compress values > 256 bytes
    "COMPRESS_LEVEL" = "3";            # zstd level (1-22)

    # Presence (aggregated across a bouncer session's connections, always)
    "AWAY_STAR_MSG" = "Away";          # shown to non-pre-away clients for a fully AWAY * user; pre-away clients get the star
    "AWAY_THROTTLE" = "0";             # Seconds between AWAY changes (0 = disabled)

    # Account Registration
    "CAP_draft_account_registration" = "TRUE";
    "REGISTER_SERVER" = "*";           # Services server for REGISTER (* = auto-detect)
};
```

---

## Nefarious Capability Flags

Capabilities are defined in `include/capab.h` and automatically advertised based on feature flags.

### Standard Capabilities

| Capability | Enum | CAP Name |
|------------|------|----------|
| `CAP_NAMESX` | 1 | `multi-prefix` |
| `CAP_UHNAMES` | 2 | `userhost-in-names` |
| `CAP_EXTJOIN` | 3 | `extended-join` |
| `CAP_AWAYNOTIFY` | 4 | `away-notify` |
| `CAP_ACCNOTIFY` | 5 | `account-notify` |
| `CAP_SASL` | 6 | `sasl` |
| `CAP_CAPNOTIFY` | 7 | `cap-notify` |
| `CAP_SERVERTIME` | 8 | `server-time` |
| `CAP_ECHOMSG` | 9 | `echo-message` |
| `CAP_ACCOUNTTAG` | 10 | `account-tag` |
| `CAP_CHGHOST` | 11 | `chghost` |
| `CAP_INVITENOTIFY` | 12 | `invite-notify` |
| `CAP_LABELEDRESP` | 13 | `labeled-response` |
| `CAP_BATCH` | 14 | `batch` |
| `CAP_SETNAME` | 15 | `setname` |
| `CAP_STANDARDREPLIES` | 16 | `standard-replies` |

### Draft Capabilities

| Capability | Enum | CAP Name |
|------------|------|----------|
| `CAP_DRAFT_NOIMPLICITNAMES` | 17 | `draft/no-implicit-names` |
| `CAP_DRAFT_EXTISUPPORT` | 18 | `draft/extended-isupport` |
| `CAP_DRAFT_PREAWAY` | 19 | `draft/pre-away` |
| `CAP_DRAFT_MULTILINE` | 20 | `draft/multiline` |
| `CAP_DRAFT_CHATHISTORY` | 21 | `draft/chathistory` |
| `CAP_DRAFT_EVENTPLAYBACK` | 22 | `draft/event-playback` |
| `CAP_DRAFT_REDACT` | 23 | `draft/message-redaction` |
| `CAP_DRAFT_ACCOUNTREG` | 24 | `draft/account-registration` |
| `CAP_DRAFT_READMARKER` | 25 | `draft/read-marker` |
| `CAP_DRAFT_CHANRENAME` | 26 | `draft/channel-rename` |
| `CAP_DRAFT_METADATA2` | 27 | `draft/metadata-2` |
| `CAP_DRAFT_WEBPUSH` | 28 | `draft/webpush` |
| `CAP_DRAFT_AUTHTOKEN` | — | `draft/authtoken` (listed only while a service is configured) |

---

## X3 Services Configuration

X3 configuration is in `x3.conf` or environment variables for Docker.

> **Scope note (2026-11-21).** The Keycloak login backend below is X3's
> `feature/keycloak-backend` branch (from evilnet master; not yet a PR). The later
> subsections (SASL architecture, session tokens, SCRAM in LMDB, ChanServ Keycloak
> group sync, LMDB, `cert_autoregister`) describe an earlier X3 Keycloak branch;
> none of those keys exist in X3 master or in `feature/keycloak-backend`.

### Keycloak Login Backend (X3 `feature/keycloak-backend`)

Logins only. With `keycloak_enable 1`, AUTH, login-on-connect (LOC) and SASL PLAIN
through X3 are checked by a password grant against a Keycloak realm, in the
background (X3 never blocks on Keycloak; each call is answered within
`keycloak_timeout`). X3's stored password hashes are never consulted. Account
management happens on Keycloak's own pages: the commands that would change it
answer with an address. SASL EXTERNAL (certificate) logins never reach Keycloak.

All keys live in `"services"` / `"nickserv"`. Build: the vendored client in
`src/kc/` is built automatically when libcurl, jansson and libcrypto are found;
`--with-keycloak` makes a missing one an error, `--without-keycloak` leaves it out
(and then `keycloak_enable 1` makes X3 refuse to start). `keycloak_enable` and
`ldap_enable` may not both be on (X3 exits naming both). With `keycloak_enable 1`,
X3 refuses to start (or, on a REHASH, exits) when `keycloak_url`, `keycloak_realm`,
`keycloak_client_id`, `keycloak_client_secret` or `keycloak_account_url` is empty,
or `keycloak_max_pending` is 0. `x3.conf.example` on the branch describes every key.

| Setting | Environment | Default | Description |
|---------|-------------|---------|-------------|
| `keycloak_enable` | `X3_KEYCLOAK_ENABLE` | `0` | Master switch for the Keycloak backend. |
| `keycloak_url` | `X3_KEYCLOAK_URL` | (empty; required) | Keycloak base address, no trailing slash (bed: `http://keycloak:8080`). |
| `keycloak_realm` | `X3_KEYCLOAK_REALM` | (empty; required) | The realm the accounts live in (bed: `testnet`). |
| `keycloak_client_id` | `X3_KEYCLOAK_CLIENT_ID` | (empty; required) | X3's own confidential client (bed: `x3-services`), not the ircd's. |
| `keycloak_client_secret` | `X3_KEYCLOAK_CLIENT_SECRET` | (empty; required) | That client's secret; never written to any log. |
| `keycloak_account_url` | `X3_KEYCLOAK_ACCOUNT_URL` | (empty; required) | The account page the off commands name (passwords, email, lost password). Bed: `http://localhost:8080/realms/testnet/account`. |
| `keycloak_register_url` | `X3_KEYCLOAK_REGISTER_URL` | (empty) | The address REGISTER and OREGISTER answer with; empty = `keycloak_account_url`. |
| `keycloak_autocreate` | `X3_KEYCLOAK_AUTOCREATE` | `0` | Create the X3 account at the first successful Keycloak login of a name X3 does not know, or when a fork server announces a login for such a name (X3 looks the name up in Keycloak first). An announced login with no Keycloak id and a non-zero account timestamp (X3's own old stamp) never creates an account. Auto-created accounts store no password hash. |
| `keycloak_writeback` | `X3_KEYCLOAK_WRITEBACK` | `0` | Let X3 change Keycloak: delete the user (by its stored id) when an oper unregisters the account (OUNREGISTER, MERGE, SEARCH UNREGISTER) or it expires, and write the oper group / level attribute below. A delete is skipped while another X3 account holds the same Keycloak id. X3 never creates a Keycloak user or changes a password or email, whatever this says. |
| `keycloak_oper_group` | `X3_KEYCLOAK_OPER_GROUP` | (empty) | Group path (leading `/`, bed `/x3-opers`) holding accounts above `keycloak_oper_group_level`. Empty = no membership written. Needs writeback. |
| `keycloak_oper_group_level` | `X3_KEYCLOAK_OPER_GROUP_LEVEL` | `99` | An account must be above this OpServ level to be put in the group (99 is not in it, 100 is). |
| `keycloak_field_oslevel` | `X3_KEYCLOAK_FIELD_OSLEVEL` | (empty) | User attribute that receives the OpServ level (bed `x3_opserv_level`); level 0 removes it. Empty = not written. Needs writeback. |
| `keycloak_timeout` | `X3_KEYCLOAK_TIMEOUT` | `2500` | Every Keycloak call is answered within this many ms (as "unreachable" at the deadline; one limit for a call that makes several requests). Keep it below the ircd's 3 s login timeout. `0` = 10 s. |
| `keycloak_max_pending` | `X3_KEYCLOAK_MAX_PENDING` | `64` | Requests in flight before new ones are answered "busy". Look-ups for announced logins and deletes beyond the limit wait in two queues instead (look-ups first); together they use at most `max(1, N - max(1, N/4))` slots, so logins keep a quarter. `0` is refused. |
| `keycloak_fail_source_limit` | (none) | `10` | Not on X3 master yet: X3 branch `feature/kc-client-address`, on by default. Failed password logins (AUTH, login-on-connect, SASL PLAIN relayed from legacy servers) per address (IPv6: per /64) per `keycloak_fail_source_period`; past it X3 refuses that address's logins without asking Keycloak ("Too many failed logins from your address; try again later."). An attempt counts when it is let through; a correct password, or a login that never reached Keycloak (busy), takes it back; one for which Keycloak could not be reached keeps its count, whatever the cause (no answer in time, Keycloak down, a refused client secret). A login with no address, or from an address in `keycloak_fail_shared_sources`, is never limited. `0` = off. The counts are in memory (a restart forgets them). Locking per account is left to Keycloak. |
| `keycloak_fail_source_period` | (none) | `600` | The window, in seconds, for `keycloak_fail_source_limit`. |
| `keycloak_fail_shared_sources` | (none) | empty | Not on X3 master yet: X3 branch `feature/kc-client-address`. A list of CIDR ranges or single addresses (at most 64, no host names) that have many unrelated users behind them (IRCCloud, bouncer hosts, carrier NAT). X3's per-address limit on failed Keycloak logins does not apply to logins from these addresses; they go straight to Keycloak. Keep it identical to the `shared-addresses` setting of the Keycloak `irc-brute-force` module (see below); the two are kept in step by hand. A bad entry is logged naming it and the previous list stays in force; so is a value that is not a list (write it in parentheses, even for one entry: a plain string is an error). Every read of the conf logs `keycloak_fail_shared_sources: N entries in force.`. **The list must be in the live conf before the new X3 first starts:** the per-address limit is on by default, a shared address reaches it within minutes, and from then on every login from that address is refused, the admin's included (see Rollout order below). X3 also sends the user's address to Keycloak on AUTH, login-on-connect and SASL PLAIN relayed from legacy servers (header `X-IRC-Client-Address`, see below). |
| `sasl_announce` | `X3_SASL_ANNOUNCE` | `1` | Send X3's mechanism list (`SASL * * M :PLAIN,EXTERNAL`) to the network once linked and once per batch of servers linking (2 s coalescing). Independent of the account backend (LDAP, Keycloak or neither) and of the build. `0` = never sent; turning it off sends no empty list. |
| `keycloak_id_reset` | `X3_KC_ID_RESET` | `0` | (From master's account-identity work, not this branch.) A login under a bound name carrying a different Keycloak id: `0` refuse and report (an oper REBINDs), `1` reset the handle's data. |

**Behaviour in Keycloak mode**

- **Binding.** An account is bound to its Keycloak user by id (`kc_id` in x3.db, the
  22-character compact UUID). Every write goes by that stored id, never by name. An
  account with no stored id is X3-local: nothing X3 does to it touches Keycloak
  (opers are told "Account X is not bound to a Keycloak user; only X3 was changed.").
  `tools/bind-keycloak-ids.py` fills in ids offline before a switch (X3 stopped;
  report mode first, then `--out`).
- **Commands off, answering with an address:** REGISTER and OREGISTER
  (`keycloak_register_url`); PASS, SET/OSET PASSWORD and SET/OSET EMAIL with a value,
  SEARCH SET of those (`keycloak_account_url`); RESETPASS, AUTHCOOKIE, COOKIE
  (`keycloak_account_url`). Refused: a user's own UNREGISTER, CHECKPASS, RENAME.
  Passwords given to off commands are masked in X3's logs.
- **Bindings.** RESETPASS, AUTHCOOKIE, COOKIE and SET EMAIL exist in Keycloak mode
  whatever `email_enabled` says (outside Keycloak mode they check `email_enabled`
  when run). x3.db keeps a service's command bindings and X3 does not bind a module's
  new commands to a service that has some, so on such a network an oper binds them
  once: `/msg O3 BIND AuthServ RESETPASS *nickserv.resetpass` (and AUTHCOOKIE, COOKIE).
- **OpServ levels.** With writeback and a group or attribute set, ACCESS / OSET LEVEL
  for a bound account changes Keycloak first and X3's level only once Keycloak
  confirms (during an outage levels cannot change). A promotion writes the attribute
  then adds the group; a demotion removes the group first. Level changes are audited.
  One change per account (and per Keycloak user) at a time.
- **Logins.** Only a wrong password feeds the failed-login policer; disabled,
  not-set-up, busy and unreachable answers do not. A Keycloak id different from the
  stored one is refused (or resets, with `keycloak_id_reset 1`). The email from the
  token is stored at each password login.

**Realm requirements** (what `scripts/setup-keycloak.sh` creates; a realm with no LDAP
federation behind it, `REALM_NAME=testnet-native SKIP_LDAP_FEDERATION=1`, passed the
same bed tests 2026-11-21):

- A confidential client for X3 (`x3-services`): client authentication on, direct
  access grants on, service account on, the `email` client scope among its default
  scopes (so the id token carries the address).
- Its service account holds the `realm-management` role `manage-users` and nothing
  wider (it covers user search/read/update/delete, group-by-path and group
  membership; measured on Keycloak 26.4.7).
- On the bed, `x3-services` carries the client attribute `irc.relay` = `true`, so Keycloak believes the address X3 sends in `X-IRC-Client-Address` (see the module section below).
- On Keycloak 26.6 and newer, the client scope `kc-admin-api` attached to `x3-services` as a default
  client scope (the bed does this). Since 26.6 the admin REST API
  refuses (401) a token that lacks this scope, and the upgrade gives it to `admin-cli` only, so
  X3's service account cannot call the admin API without it (see the module section below).
- The oper group, if `keycloak_oper_group` is set (bed `/x3-opers`).
- The level attribute declared in the realm's user profile with view/edit for
  `admin` only (bed `x3_opserv_level`), so a user's own account API write is refused
  (`error-user-attribute-read-only`).
- Self-registration (`registrationAllowed`) and password reset
  (`resetPasswordAllowed`) on, and the account console reachable, because X3's replies
  send users there. The bed realm has `verifyEmail` off; a user with a pending
  VERIFY_EMAIL required action is told "That account is not fully set up".

### Keycloak brute-force module (`irc-brute-force`)

Keycloak's own brute-force protector counts failed logins per account. Every IRC login reaches
Keycloak from the IRC server's address, so anyone who knows an account name can lock its owner
out. The Keycloak provider `irc-brute-force` (repository `keycloak-webhook-spi`, directory
`brute-force/`) replaces the protector and counts per account **and address**: an address where
the owner logged in during the last 30 days is "familiar" and stays open whatever strangers do;
strangers are limited one address at a time, all together per account at a higher limit, and one
address across many accounts at a limit of its own. It never disables an account (every lock is
temporary), and it does not apply the realm's permanent lockout or second-factor failure limit.
Install, removal, the reverse-proxy checklist, realm settings and the upgrade check are in the
module's `brute-force/README.md`.

- **Keycloak version.** The module is built for and checked against Keycloak 26.8.2 (the bed
  runs 26.8.2) and does not build against 26.6 or older. Build it for the exact version you run
  and run `brute-force/check-keycloak.sh <version>` before every Keycloak upgrade.
- **The address.** For IRC logins the IRC server sends the end user's address in the header
  `X-IRC-Client-Address` (one IPv4 or IPv6 address) on the password grant. Keycloak believes the
  header only from a confidential client that authenticated in that request with its secret and
  carries the client attribute `irc.relay` = `true`; anywhere else it is ignored and the login
  counts under the connection's own address. A login with no address counts per account only.
  Senders: the fork ircd (SASL PLAIN through Keycloak) and X3 (`feature/kc-client-address`: AUTH,
  login-on-connect and SASL PLAIN relayed from legacy servers). The ircd also keeps its cache of
  refused logins per address, so a stranger's refused login is never answered to the owner from
  another address.
- **Marking a relay client.** The admin console does not show custom client attributes; use
  `kcadm.sh update clients/<client uuid> -r <realm> -s 'attributes."irc.relay"=true'`. A relay
  client needs only *Direct access grants*.
- **Admin API scope (Keycloak 26.6 and newer).** A client whose service account calls the admin
  REST API needs the client scope `kc-admin-api` assigned to it as a client scope. X3 calls it to
  look up logins a fork server announces (which auto-create needs) and for writeback; the fork
  ircd for /REGISTER and the certificate-fingerprint and SCRAM look-ups. Without it every
  `/admin/realms/...` call answers 401 while password grants keep working.
- **Wrong password answer.** From 26.6 the password grant answers 400 (`invalid_grant`), not
  401, for a wrong password and for a login the module refuses; the two still look the same.
- **Quick login check.** The realm's Quick login check and Minimum quick login wait apply to
  each address's own count for an account. The limit for all strangers together on an account
  takes no quick-login wait: it locks only at Max login failures times `pool-factor`. With
  Keycloak's defaults (1000 ms, 60 s) two strangers' failures within a second would otherwise
  keep every new address out of the account for a minute.

**Rollout order.** (1) Mark every relay client (each fork ircd's client, X3's `keycloak_client_id`)
`irc.relay` = `true` first; without the jar the attribute does nothing. (2) Put X3's
`keycloak_fail_shared_sources` in the live conf before the new X3 first starts (see the X3 table
above). (3) Then install the jar. A relay client that is not marked, with the jar live, is an
ordinary client: every login through it counts under the relay's own address. One stranger's
failures for an account through it then lock that account for everyone on that relay, and
`source-limit` failures within `source-window` from all its users together lock the relay's
address for every account it is not yet familiar to. The module logs a WARN once per client when
a confidential client sends `X-IRC-Client-Address` on a password grant without the mark (only
while the realm's detection is on, since Keycloak consults the module only then); a relay that
sends no header gives no signal. Right after install, and after a restart of
a single-node Keycloak, nobody is familiar anywhere until their next successful password login,
so at that moment that is every account.

Settings (`--spi-brute-force-protector--irc-brute-force--<name>=<value>`, or the environment
variable `KC_SPI_BRUTE_FORCE_PROTECTOR__IRC_BRUTE_FORCE__<NAME>`):

| Name | Default | Meaning |
|---|---|---|
| `shared-addresses` | empty | CIDRs of addresses many people share; a login from one counts per account only, with no familiar mark. Keep identical to X3's `keycloak_fail_shared_sources`. |
| `pool-factor` | `3` | The limit for all strangers together on one account is the realm's Max login failures times this (1 to 1000). |
| `familiar-ttl` | `2592000` (30 days) | Seconds an address stays familiar after the owner's last successful login from it; `0` = nothing is familiar. |
| `source-limit` | `30` | Failures from one address across all accounts, per `source-window`, before that address is refused for accounts it is not familiar to; `0` = off. |
| `source-window` | `600` | The window for `source-limit`, in seconds. |
| `ipv6-prefix` | `64` | An IPv6 address counts as its first this many bits. |

### SASL Configuration

| Setting | Description |
|---------|-------------|
| `sasl_enable` | Enable SASL authentication |
| `sasl_timeout` | SASL authentication timeout (seconds) |

### SASL Authentication Architecture

X3 implements a unique dual-credential SASL system that supports both account passwords and session tokens. This provides enhanced security and flexibility for IRC authentication.

#### Supported SASL Mechanisms

| Mechanism | Description |
|-----------|-------------|
| `PLAIN` | Username/password authentication (account password OR session token) |
| `EXTERNAL` | Certificate fingerprint authentication |
| `SCRAM-SHA-1` | Salted Challenge Response (session tokens and account passwords) |
| `SCRAM-SHA-256` | SCRAM with SHA-256 (recommended) |
| `SCRAM-SHA-512` | SCRAM with SHA-512 (strongest) |

#### Session Token Authentication (Unique to X3)

When a user authenticates via AuthServ (`AUTH` command), X3 generates a **session token** - a random credential that can be used for subsequent SASL authentication instead of the account password.

**Benefits:**
- Clients can store the session token instead of the plaintext password
- Session tokens can be revoked without changing the account password
- Reduced exposure of the primary password
- Enables SCRAM authentication even when account was registered with weak hash

**Flow:**
1. User authenticates: `PRIVMSG AuthServ :AUTH <account> <password>`
2. X3 validates password, generates session token, stores in LMDB
3. X3 responds with: `NOTICE <nick> :Your session cookie is: <token>`
4. Client stores token for future SASL authentication
5. On reconnect, client uses SASL PLAIN with `<account>\0<account>\0<token>`

**Session Token Storage (LMDB):**
```
Key: session:<account>
Value: <token_hash>:<created_timestamp>:<last_used_timestamp>
```

#### SCRAM Credential Storage

When LMDB and SSL are enabled, X3 generates SCRAM credentials for both session tokens and account passwords. This allows secure challenge-response authentication without transmitting passwords.

**Session Token SCRAM (created on AUTH):**
```
Key: scram:<hash_type>:<account>
Value: <salt>:<iterations>:<stored_key>:<server_key>
```

**Account Password SCRAM (created on registration/password change):**
```
Key: scram_acct:<hash_type>:<account>
Value: <salt>:<iterations>:<stored_key>:<server_key>
```

**SCRAM Parameters:**
- Salt: 32 random bytes (base64 encoded)
- Iterations: 4096 (PBKDF2)
- Hash types: SHA-1, SHA-256, SHA-512

#### Registration Flow with SCRAM

X3 supports two registration paths, both designed to enable SCRAM credentials:

**X3 Native Flow (AuthServ REGISTER/COOKIE):**

When email verification is enabled:
1. `PRIVMSG AuthServ :REGISTER <account> <password> <email>`
   - Password is hashed and stored in cookie data
2. User receives activation email with cookie code
3. `PRIVMSG AuthServ :COOKIE <account> <cookie> <password>`
   - Password required at activation for confirmation AND SCRAM creation
   - Confirms user didn't mistype password during registration
   - Provides plaintext for SCRAM credential generation
4. Account is activated with both legacy hash and SCRAM credentials

When email verification is disabled:
1. `PRIVMSG AuthServ :REGISTER <account> <password> <email>`
2. Account is created immediately with SCRAM credentials

**IRCv3 Native Flow (REGISTER/VERIFY commands):**

Per the IRCv3 `draft/account-registration` specification:
1. `REGISTER * <email> <password>` - Password provided at registration
2. `VERIFY <account> <code>` - No password in VERIFY command

For SCRAM support with email verification:
- Password is stored temporarily in `pending_scram_dict` (memory)
- On VERIFY, pending password is retrieved and SCRAM credentials created
- Pending passwords auto-expire after 24 hours
- Secure cleanup wipes password from memory

**Configuration:**
```
"nickserv" {
    "email_enabled" = "1";      // Require email for registration
    "email_verify" = "1";       // Require email verification
};
```

### Account Registration

| Setting | Description |
|---------|-------------|
| `email_enabled` | Require email for registration |
| `email_verify` | Require email verification |
| `email_verify_timeout` | Verification code expiry (seconds) |

### Example x3.conf Section

The bed's Keycloak-mode keys (`"services"` / `"nickserv"`; `ldap_enable` must be `0`):

```
"keycloak_enable" "1";
"keycloak_url" "http://keycloak:8080";
"keycloak_realm" "testnet";
"keycloak_client_id" "x3-services";
"keycloak_client_secret" "<the client secret>";
"keycloak_account_url" "http://localhost:8080/realms/testnet/account";
"keycloak_autocreate" "1";
"keycloak_writeback" "1";
"keycloak_oper_group" "/x3-opers";
"keycloak_field_oslevel" "x3_opserv_level";
// keycloak_register_url, keycloak_oper_group_level (99), keycloak_timeout (2500),
// keycloak_max_pending (64) and sasl_announce (1) at their defaults
```

### ChanServ Keycloak Group Sync

ChanServ can synchronize channel access from Keycloak groups, using LMDB as the primary storage with periodic sync from Keycloak.

| Setting | Default | Description |
|---------|---------|-------------|
| `keycloak_access_sync` | 0 | Enable Keycloak group sync for channel access |
| `keycloak_hierarchical_groups` | 0 | Use hierarchical group paths instead of flat names |
| `keycloak_use_group_attributes` | 0 | Enable user attribute mode (stores `x3.channel.<chan>` on users) |
| `keycloak_bidirectional_sync` | 0 | Enable bidirectional sync (X3 changes pushed to Keycloak) |
| `keycloak_group_prefix` | (auto) | Group name/path prefix (defaults based on mode) |
| `keycloak_access_level_attr` | x3_access_level | Attribute name for numeric access level |
| `keycloak_sync_frequency` | 3600 | Sync interval in seconds (0 = startup only) |

#### Group Naming Modes

**Legacy Suffix Mode** (default, `keycloak_use_group_attributes = 0`):

Groups are named with a suffix indicating the access level:

- **Flat mode** (default): Groups named `<prefix><channel>-<level>`
  - Example: `irc-channel-#help-owner`, `irc-channel-#help-op`
  - Default prefix: `irc-channel-`

- **Hierarchical mode**: Groups at path `/<prefix>/<channel>/<level>`
  - Example: `/irc-channels/#help/owner`, `/irc-channels/#help/op`
  - Default prefix: `irc-channels`

**Access Levels** (mapped from Keycloak group suffixes):

| Suffix | Access Level | Value |
|--------|--------------|-------|
| `owner` | UL_OWNER | 500 |
| `coowner` | UL_COOWNER | 400 |
| `manager` | UL_MANAGER | 300 |
| `op` | UL_OP | 200 |
| `halfop` | UL_HALFOP | 150 |
| `peon` | UL_PEON | 1 |

#### User Attribute Mode (Recommended)

When `keycloak_use_group_attributes = 1`, access levels are stored as **user attributes** on Keycloak users (not group attributes, despite the config name).

**User Attribute Format**: `x3.channel.<channel>` = `<access_level>`

```
x3.channel.#help = 200
x3.channel.#support = 500
x3.channel.#general = 100
```

This provides per-user, per-channel granularity and enables the async ADDUSER flow.

**Note**: Despite the config name `keycloak_use_group_attributes`, this mode stores access levels on **user objects**, not group objects. The name is historical.

**Example Comparison**:

```
Legacy Suffix Mode (keycloak_use_group_attributes = 0):
  Groups: irc-channel-#help-owner, irc-channel-#help-op, etc.
  Members get access based on group suffix

User Attribute Mode (keycloak_use_group_attributes = 1):
  User "alice" has attributes:
    x3.channel.#help = 200
    x3.channel.#support = 500
  User "bob" has attributes:
    x3.channel.#help = 100
```

**Example x3.conf Section**:

```
"chanserv" {
    // Enable Keycloak group sync
    "keycloak_access_sync" = "1";

    // Use hierarchical groups (optional, default is flat)
    "keycloak_hierarchical_groups" = "1";

    // Use user attribute mode (stores x3.channel.<chan> on users)
    "keycloak_use_group_attributes" = "1";

    // Custom prefix (optional, has smart defaults)
    "keycloak_group_prefix" = "irc-channels";

    // Custom attribute name (optional, default is x3_access_level)
    // "keycloak_access_level_attr" = "x3_access_level";

    // Sync every hour (0 = sync at startup only)
    "keycloak_sync_frequency" = "3600";
};
```

**Sync Behavior**:

1. **Startup Delay**: Initial sync runs 30 seconds after X3 starts
2. **Periodic Sync**: If `keycloak_sync_frequency > 0`, syncs repeat at that interval
3. **LMDB Primary**: All access lookups use LMDB for speed
4. **Fallback Integration**: ChanServ `_GetChannelUser()` checks LMDB if user not in SAXDB

#### Bidirectional Sync (X3 → Keycloak)

When `keycloak_bidirectional_sync = 1`, changes made through ChanServ commands are automatically pushed to Keycloak:

**Automatic Actions**:
- `ADDUSER` → Creates channel group in Keycloak, sets access level, adds user
- `CLVL` → Updates user's group membership with new access level
- `DELUSER` → Removes user from the channel group
- `UNREGISTER` → Deletes the channel group from Keycloak

**Group Structure**:
Bidirectional sync uses hierarchical paths:
```
/irc-channels/#channelname
    └── Attribute: x3_access_level = <numeric level>
    └── Members: users with access to this channel
```

**Example x3.conf with Bidirectional Sync**:

```
"chanserv" {
    "keycloak_access_sync" = "1";
    "keycloak_bidirectional_sync" = "1";
    "keycloak_use_group_attributes" = "1";
    "keycloak_hierarchical_groups" = "1";
    "keycloak_sync_frequency" = "3600";
};
```

**How It Works**:
1. User runs `/msg ChanServ ADDUSER #help JohnDoe 350`
2. X3 adds JohnDoe to internal channel access (SAXDB/LMDB)
3. X3 creates `/irc-channels/#help` group in Keycloak (if not exists)
4. X3 sets `x3_access_level = 350` attribute on the group
5. X3 adds JohnDoe to the Keycloak group
6. Periodic sync keeps Keycloak → X3 in sync (other direction)

**Note**: Bidirectional sync requires Keycloak client credentials with admin API access to create groups and manage memberships

### Keycloak Webhook

X3 no longer consumes Keycloak events; the `keycloak_webhook_*` options are gone from
`x3.conf`.  The consumer is the Nefarious ircd's `Webhook {}` block, documented under
[Nefarious IRCd Features](#webhook-block-nefarious-keycloak-event-listener).

### Certificate Auto-Registration

| Setting | Default | Description |
|---------|---------|-------------|
| `cert_autoregister` | 0 | Auto-register client certificates on SASL PLAIN auth |

**Auto-Registration**: When enabled, if a user authenticates via SASL PLAIN while connected with a TLS client certificate, that certificate's fingerprint is automatically registered to their account. This simplifies the workflow for users who want to use SASL EXTERNAL after initial password authentication.

---

## Keycloak Integration

When Keycloak is enabled, X3 stores and retrieves data from Keycloak user attributes.

> This section (and the X3 LMDB / configure rows below it, except `--with-keycloak`)
> describes the earlier X3 Keycloak branch. X3's `feature/keycloak-backend` stores
> nothing in Keycloak but the OpServ level attribute and the oper group; see
> [Keycloak Login Backend](#keycloak-login-backend-x3-featurekeycloak-backend).

### User Attributes

| Attribute Prefix | Purpose |
|------------------|---------|
| `metadata.*` | IRCv3 metadata-2 key-value pairs |
| `webpush.*` | Web push subscription data |
| `readmarker.*` | Read marker timestamps |

### Attribute Format

**Metadata**:
```
metadata.avatar = "https://example.com/avatar.png"
metadata.timezone = "America/New_York"
```

**Web Push Subscriptions**:
```
webpush.{hash} = "endpoint|p256dh_base64|auth_base64|armed_unix_seconds"   (armed absent on records written before 2026-09; such records never expire until re-armed)
```

**Read Markers**:
```
readmarker.#channel = "1703334400.123456"
readmarker.$nick = "1703334500.654321"
```

---

## Build Configuration

### Nefarious Configure Options

| Option | Description |
|--------|-------------|
| `--enable-websocket` | Enable WebSocket support |
| `--with-ssl` | Enable SSL/TLS support |
| `--with-geoip` | Enable GeoIP support |
| `--with-zstd` | Enable zstd compression (requires libzstd) |
| `--with-gitsync` | Enable native GitSync (requires libgit2, libssh2) |
| `--with-dnsbl` | Enable native DNSBL (requires c-ares) |

### X3 Configure Options

| Option | Description |
|--------|-------------|
| `--with-keycloak` | Build the vendored Keycloak client (`src/kc/`); automatic when libcurl, jansson and libcrypto are found, this flag makes a missing one an error; `--without-keycloak` leaves it out (`feature/keycloak-backend`) |
| `--with-mdbx` | Enable libmdbx persistence (requires libmdbx) |
| `--with-ssl` | Enable SSL/TLS support |
| `--with-ldap` | Enable LDAP support |
| `--with-zstd` | Enable zstd compression for metadata (requires libzstd) |

### X3 LMDB Configuration

When LMDB is enabled, X3 uses it as a cache layer for metadata:

| Setting | Default | Description |
|---------|---------|-------------|
| `services/x3/lmdb_path` | "x3data/lmdb" | Path to LMDB database directory |
| `services/x3/lmdb_nosync` | 0 | Enable nosync mode (faster, less durable) |
| `services/x3/lmdb_sync_interval` | 10 | Seconds between syncs when nosync enabled |
| `services/x3/lmdb_purge_interval` | 3600 | Seconds between TTL purge runs |
| `services/x3/lmdb_snapshot_path` | "x3data/backups" | Directory for automatic snapshots |
| `services/x3/lmdb_snapshot_interval` | 0 | Seconds between snapshots (0 = disabled) |
| `services/x3/lmdb_snapshot_retention` | 7 | Number of snapshots to keep |
| `services/x3/lmdb_autogrow` | "yes" | Enable auto-growing database geometry |
| `services/x3/lmdb_growth_step` | 16777216 | Growth increment in bytes (1MB-256MB) |
| `services/x3/lmdb_nordahead` | 1 | Disable OS readahead for random-access pattern (MDBX_NORDAHEAD) |
| `services/x3/lmdb_purge_batch_size` | 100 | Max keys per purge transaction batch (10-10000) |
| `services/x3/async_logging` | 0 | Enable ring buffer background logging |

**LMDB NoSync Mode**: When `lmdb_nosync=1`, LMDB skips fsync on every transaction, improving write performance significantly but risking data loss on crash. The `lmdb_sync_interval` controls how often explicit syncs occur.

**Automatic Snapshots**: When `lmdb_snapshot_interval > 0`, X3 creates periodic LMDB snapshots to the configured path with automatic rotation.

**Async Logging**: When enabled, log writes go to a ring buffer and a background thread flushes them to disk, reducing latency for high-volume logging.

LMDB provides:
- **Read-through caching**: Check LMDB first, query Keycloak on cache miss
- **Write-through caching**: Write to LMDB immediately, propagate to Keycloak
- **Offline resilience**: Continue operating with cached data when Keycloak is unavailable

### Metadata TTL (Time-To-Live)

X3 supports automatic expiration of metadata entries to prevent unbounded growth and stale data accumulation.

#### Account Metadata TTL (NickServ)

| Setting | Default | Description |
|---------|---------|-------------|
| `metadata_ttl_enabled` | 1 | Enable metadata expiry (1/0) |
| `metadata_default_ttl` | 2592000 | Default TTL in seconds (30 days) |
| `metadata_purge_frequency` | 3600 | Purge interval in seconds (1 hour) |
| `metadata_immutable_keys` | "avatar pronouns bot homepage" | Space-separated keys that never expire |

#### Channel Metadata TTL (ChanServ)

| Setting | Default | Description |
|---------|---------|-------------|
| `channel_metadata_ttl_enabled` | 1 | Enable channel metadata expiry (1/0) |
| `channel_metadata_default_ttl` | 2592000 | Default TTL in seconds (30 days) |
| `channel_immutable_keys` | "url website rules description" | Space-separated keys that never expire |

**TTL Behavior:**

- **Default TTL**: Non-immutable metadata entries expire after the configured TTL (default 30 days)
- **Immutable Keys**: Keys listed in `*_immutable_keys` never expire, ideal for user profile data (avatar, pronouns) or channel identity (url, rules)
- **Lazy Expiry**: Expired entries are deleted on read (cache miss triggers deletion)
- **Periodic Purge**: Background timer (hourly by default) sweeps and removes all expired entries
- **TTL Refresh**: Account metadata TTL is refreshed when the key is written (e.g., on metadata SET)

**Value Format (Internal):**

TTL is encoded as a prefix in the stored value:
```
[T:timestamp:][P:]value

Examples:
  T:1735689600:myvalue        → Public, expires 2025-01-01
  T:1735689600:P:myvalue      → Private, expires 2025-01-01
  myvalue                     → Public, never expires (legacy)
  P:myvalue                   → Private, never expires (legacy)
```

**Example x3.conf Section:**

```
"nickserv" {
    // Enable metadata TTL (default: enabled)
    "metadata_ttl_enabled" = "1";

    // 30 days default TTL
    "metadata_default_ttl" = "2592000";

    // Purge expired entries hourly
    "metadata_purge_frequency" = "3600";

    // These keys never expire
    "metadata_immutable_keys" = "avatar pronouns bot homepage";
};

"chanserv" {
    // Enable channel metadata TTL
    "channel_metadata_ttl_enabled" = "1";

    // 30 days default TTL
    "channel_metadata_default_ttl" = "2592000";

    // These channel keys never expire
    "channel_immutable_keys" = "url website rules description";
};
```

### X3 SSL/TLS S2S Connection

X3 supports TLS-encrypted connections to Nefarious IRCd for server-to-server (S2S) communication.

#### Uplink SSL Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `ssl` | 0 | Enable SSL for this uplink (1/0) |
| `ssl_cert` | (none) | Path to client certificate file (PEM) |
| `ssl_key` | (none) | Path to client private key file (PEM) |
| `ssl_ca` | (none) | Path to CA certificate file for server verification |
| `ssl_verify` | 0 | Verify server certificate (1/0, default off for self-signed) |
| `ssl_fingerprint` | (none) | Expected server certificate fingerprint (SHA256, hex) |

**TLS Configuration:**
- **Minimum Version**: TLS 1.2 (enforced via `SSL_CTX_set_min_proto_version()`)
- **Non-Blocking Handshake**: SSL handshake is non-blocking, compatible with X3's event loop
- **Fingerprint Verification**: Optional SHA256 fingerprint verification for self-signed certificates

**Example x3.conf Uplink Block:**

```
"uplinks" {
    "hub.example.org" {
        "address" "10.1.2.2";
        "port" "9998";
        "password" "linkpass";
        "their_password" "linkpass";
        "enabled" "1";
        "max_tries" "3";

        // SSL configuration
        "ssl" "1";
        "ssl_cert" "/data/x3.crt";           // Optional client cert
        "ssl_key" "/data/x3.key";            // Optional client key
        "ssl_verify" "0";                     // Don't verify (self-signed)
        "ssl_fingerprint" "";                 // Optional fingerprint check
    };
};
```

**Nefarious SSL Configuration:**

On the Nefarious side, enable SSL in the Connect block for X3:

```
Connect {
    name = "services.example.org";
    host = "10.1.2.3";
    password = "linkpass";
    port = 9998;
    class = "Server";
    ssl = yes;           // Enable SSL for this connection
};
```

**Build Requirement:**

SSL support requires OpenSSL and is enabled automatically when `--with-ssl` is used during configure.

### Metadata Compression (zstd)

X3 supports optional Zstandard (zstd) compression for metadata values stored in LMDB. This reduces storage requirements for large metadata values.

**Why zstd?**
- 10-20% better compression ratio than zlib
- 3-5x faster decompression than zlib
- Adjustable compression levels (1-22)
- Used by Linux kernel, PostgreSQL, MySQL, MongoDB

#### Compression Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `metadata_compress_threshold` | 256 | Minimum value size (bytes) to trigger compression |
| `metadata_compress_level` | 3 | Compression level (1-22, higher = better ratio, slower) |

**Compression Levels:**
- Level 1: Fastest, ~60% of max compression
- Level 3: Default, good balance (recommended)
- Level 9: Similar to zlib -9
- Level 19-22: Maximum compression, much slower

**Example x3.conf Configuration:**

```
"nickserv" {
    /* ... existing config ... */

    // Metadata compression (requires WITH_ZSTD)
    "metadata_compress_threshold" "256";  // Compress values > 256 bytes
    "metadata_compress_level" "3";        // zstd level 1-22
};
```

**How It Works:**
- Values below threshold are stored uncompressed
- Compressed values are prefixed with a magic byte (0x1F) for detection
- Decompression is automatic and transparent on read
- Falls back to uncompressed if compression doesn't save space
- Backward compatible: old uncompressed data is read correctly

**Compression Passthrough:**
When responding to MDQ queries from Nefarious, X3 uses `irc_metadata_raw()` to send compressed data with the P10 `Z` flag:
```
Az MD ABAAB avatar * Z :KLUv/QBYpQEAaHR0cHM6Ly9...
```
This allows Nefarious to store pre-compressed data directly in its RocksDB cache without recompression, eliminating CPU overhead on both sides.

**Build Requirement:**

Compression support requires libzstd and is enabled with `--with-zstd` during configure:
```bash
./configure --with-zstd
```

Package: `libzstd-dev` (Debian/Ubuntu) or `libzstd-devel` (RHEL/Fedora)

### Required Libraries for Web Push

| Library | Version | Purpose |
|---------|---------|---------|
| OpenSSL | 3.x+ | ECDH, AES-GCM, HKDF for RFC 8291 encryption |
| libcurl | Any | HTTP POST to push services |

### Compile-Time Checks

The `webpush.c` file checks for OpenSSL 3.x at compile time:

```c
#include <openssl/opensslv.h>
#if OPENSSL_VERSION_NUMBER >= 0x30000000L
#define HAVE_WEBPUSH_CRYPTO 1
#endif
```

If OpenSSL 3.x is not available, stub implementations are used that return errors.

---

## ISUPPORT Tokens

The following ISUPPORT tokens are advertised:

### Static Tokens

| Token | Example | Description |
|-------|---------|-------------|
| `CHATHISTORY` | `CHATHISTORY=500` | Max history messages |
| `MSGREFTYPES` | `MSGREFTYPES=timestamp,msgid` | Supported reference types |
| `ACCOUNTEXTBAN` | `ACCOUNTEXTBAN=a,R` | Account extban types |

### Dynamic Tokens

| Token | Source | Description |
|-------|--------|-------------|
| `VAPID` | X3 → Nefarious | VAPID public key for web push |
| `draft/FILEHOST`, `soju.im/FILEHOST` | `Authtoken "FILEHOST"` block | Upload URL for IRCv3 FILEHOST (PR #562); the soju spelling is goguma's key |

The VAPID token is set dynamically when X3 connects and broadcasts its VAPID key.

---

## P10 Protocol Extensions

### METADATAQUERY (MDQ) Token

The MDQ token enables on-demand metadata synchronization between Nefarious and X3.

**Format:**
```
[SOURCE] MDQ <target> <key|*>
```

**Examples:**
```
AB MDQ accountname *       → Query all metadata for account
AB MDQ accountname avatar  → Query specific key for account
AB MDQ #channel *          → Query all metadata for channel
AB MDQ #channel url        → Query specific key for channel
```

**Response:** Standard MD (METADATA) tokens containing the requested data.

**Use Cases:**
- Retrieving metadata for offline users from X3's storage
- On-demand sync when the IRCd's RocksDB cache doesn't have the data
- Channel metadata queries for registered channels

**Flow:**
1. Nefarious receives METADATA GET from client for offline user
2. Nefarious sends MDQ to X3 if data not in local cache
3. X3 looks up data in Keycloak/LMDB and responds with MD tokens
4. Nefarious caches response and forwards to client

### MARKREAD (MR) Token

The MR token enables read marker synchronization through X3 as the authoritative source.

**Formats:**
```
[SERVER] MR S <user_numeric> <target> <timestamp>  → Set marker (to X3)
[SERVER] MR G <user_numeric> <target>              → Get marker (to X3)
[X3] MR R <server> <user_numeric> <target> <ts>    → Reply (from X3)
[X3] MR <account> <target> <timestamp>             → Broadcast (from X3)
```

**Architecture:**
- X3 is the authoritative storage for read markers (LMDB + Keycloak)
- Nefarious maintains a local RocksDB cache for fast lookups
- All SET operations are routed to X3, which validates and broadcasts
- Multi-device sync is natural: X3 broadcasts to all servers with matching accounts

**Flow (Set):**
1. Client sends `MARKREAD #channel timestamp=...`
2. Nefarious forwards `MR S <numeric> #channel <ts>` toward X3
3. X3 validates timestamp is newer, stores in LMDB/Keycloak
4. X3 broadcasts `MR <account> #channel <ts>` to all servers
5. Each server caches locally and notifies matching local clients

**Flow (Get):**
1. Client sends `MARKREAD #channel` (no timestamp)
2. Nefarious checks local RocksDB cache first
3. If not found, forwards `MR G <numeric> #channel` to X3
4. X3 responds with `MR R <server> <numeric> #channel <ts>`
5. Response is routed back to client

**Multi-Hop Routing:**
In networks with multiple servers between client and X3, each intermediate server forwards MR S/G messages toward X3 (services server). Only X3 broadcasts, ensuring consistent ordering.

---

## Environment Variables (Docker)

### Nefarious

| Variable | Description |
|----------|-------------|
| `IRCD_SERVER_NAME` | Server name |
| `IRCD_SERVER_DESC` | Server description |
| `IRCD_UPLINK_PASSWORD` | Password for uplink connection |

### X3

| Variable | Description |
|----------|-------------|
| `X3_KEYCLOAK_ENABLE` | Enable Keycloak (1/0) |
| `X3_KEYCLOAK_URL` | Keycloak server URL |
| `X3_KEYCLOAK_REALM` | Realm name |
| `X3_KEYCLOAK_CLIENT_ID` | Client ID |
| `X3_KEYCLOAK_CLIENT_SECRET` | Client secret |
| `X3_KEYCLOAK_ACCOUNT_URL`, `X3_KEYCLOAK_REGISTER_URL`, `X3_KEYCLOAK_AUTOCREATE`, `X3_KEYCLOAK_WRITEBACK`, `X3_KEYCLOAK_OPER_GROUP`, `X3_KEYCLOAK_OPER_GROUP_LEVEL`, `X3_KEYCLOAK_FIELD_OSLEVEL`, `X3_KEYCLOAK_TIMEOUT`, `X3_KEYCLOAK_MAX_PENDING`, `X3_SASL_ANNOUNCE` | The other keys of the [Keycloak login backend](#keycloak-login-backend-x3-featurekeycloak-backend) table. Only for a conf the entrypoint generates (first line `// GENERATED BY dockerentrypoint.sh`); the bed's live `/x3/data/x3.conf` is hand-edited and unmarked, so these are ignored there until it is regenerated (`X3_CONF_REGENERATE=1`). |

---

## Version History

| Version | Date | Changes |
|---------|------|---------|
| 1.0 | December 2024 | Initial documentation |
| 1.1 | December 2024 | Added MDQ and MARKREAD P10 protocol documentation |
| 1.2 | December 2024 | Added ChanServ Keycloak Group Sync documentation |
| 1.3 | December 2024 | Added Metadata TTL (Time-To-Live) documentation |
| 1.4 | December 2024 | Added X3 SSL/TLS S2S connection documentation |
| 1.5 | December 2024 | Added Metadata Compression (zstd) documentation |
| 1.6 | December 2024 | Added FEAT_COMPRESS_THRESHOLD, FEAT_COMPRESS_LEVEL, FEAT_METADATA_DB for Nefarious |
| 1.7 | December 2024 | Added FEAT_REGISTER_SERVER, FEAT_AWAY_THROTTLE |
| 1.8 | December 2024 | Added FEAT_CHATHISTORY_FEDERATION, FEAT_CHATHISTORY_TIMEOUT for S2S federation |
| 1.9 | December 2024 | Added Keycloak group attribute-based access levels (keycloak_use_group_attributes) |
| 2.0 | December 2024 | Added Keycloak bidirectional sync (keycloak_bidirectional_sync) - X3 auto-creates groups |
| 2.1 | January 2025 | Added SASL Authentication Architecture documentation (session tokens, SCRAM, registration flows) |
| 2.2 | January 2025 | Added Certificate Expiry Tracking (FEAT_CERT_EXPIRY_TRACKING, P10 SSLCLIEXP) |
| 2.3 | January 2025 | Added WebSocket Origin Validation (FEAT_WEBSOCKET_ORIGIN) |
| 2.4 | January 2025 | Added FEAT_CHATHISTORY_STORE for storage/CAP decoupling (chathistory federation Phase 0) |
| 2.5 | January 2025 | Added chathistory Phase 4 flags (WRITE_FORWARD, STORE_REGISTERED, watermarks, maintenance) |
| 2.6 | January 2025 | Added multiline extensions (echo protection, legacy fallback, storage) |
| 2.7 | January 2025 | Added metadata cache TTL, P10_MESSAGE_TAGS, CAP_tls |
| 2.8 | January 2025 | Added GitSync and Native DNSBL configuration |
| 2.9 | January 2025 | Added X3 LMDB extensions (nosync, snapshots, purge, async logging) |
| 3.0 | January 2025 | Added Keycloak webhook and cert_autoregister options |

---

*This document is part of the Nefarious IRCd IRCv3.2+ upgrade project.*
