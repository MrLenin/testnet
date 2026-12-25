# IRCv3 Metadata

Implementation of `draft/metadata-2` IRCv3 extension in Nefarious IRCd with X3 Services integration.

## Overview

Metadata provides key-value storage for users and channels, enabling features like avatars, pronouns, status messages, and custom client data. Nefarious maintains an LMDB cache with X3 as the authoritative store.

## Architecture

```
┌─────────┐                    ┌──────────┐                    ┌────┐
│ Client  │─METADATA SET──────►│ Nefarious│─MD──────────────►│ X3 │
│         │                    │  (cache) │                    │    │
│         │◄─METADATA VALUE────│          │◄─MD──────────────│    │
└─────────┘                    └──────────┘                    └────┘
                                    │
                               ┌────▼────┐
                               │  LMDB   │
                               │ (cache) │
                               └─────────┘
```

## Feature Flags

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CAP_metadata` | TRUE | Enable `draft/metadata-2` capability |
| `FEAT_METADATA_CACHE_ENABLED` | TRUE | Enable LMDB caching |
| `FEAT_METADATA_X3_TIMEOUT` | 60 | Seconds before cache-only mode |
| `FEAT_METADATA_QUEUE_SIZE` | 1000 | Max pending writes |
| `FEAT_METADATA_BURST` | TRUE | Send metadata during netburst |
| `FEAT_METADATA_DB` | "metadata" | LMDB database path |
| `FEAT_METADATA_CACHE_TTL` | 14400 | Cache expiry (seconds) |
| `FEAT_METADATA_PURGE_FREQUENCY` | 3600 | Purge interval (seconds) |
| `FEAT_METADATA_MAX_KEYS` | 20 | Keys a logged-in account may have |
| `FEAT_METADATA_MAX_KEYS_CHANNEL` | -1 | Keys a channel may have; -1 follows `METADATA_MAX_KEYS` |
| `FEAT_METADATA_MAX_KEYS_UNAUTH` | -1 | Keys a user who is not logged in may have; -1 follows `METADATA_MAX_KEYS` |
| `FEAT_METADATA_MAX_SUBS` | 50 | Subscriptions of a logged-in client |
| `FEAT_METADATA_MAX_SUBS_UNAUTH` | -1 | Subscriptions of a connection not logged in; -1 follows `METADATA_MAX_SUBS` |
| `FEAT_CAP_evilnet_metadata_batch` | TRUE | Enable the `evilnet.github.io/metadata-batch` capability, offered only while `draft/metadata-2` is (see Metadata batches) |
| `FEAT_METADATA_BATCH_MAX_LINES` | 100 | Lines one metadata batch may hold (`max-lines`); 0 withdraws the capability |
| `FEAT_METADATA_BATCH_MAX_BYTES` | 32768 | Bytes one metadata batch may hold (`max-bytes`); 0 fails every batch that holds a line |
| `FEAT_METADATA_BATCH_METER_WINDOW` | 600 | Seconds of metadata debt the metadata batch meter allows (0 = meter off); see Metadata batches, Cost |
| `FEAT_METADATA_BATCH_BEFORE_CONNECT` | TRUE | The capability's `before-connect` token: a batch of `SUB`/`UNSUB` lines may be sent before registration (see Metadata batches) |

### Key and subscription limits

The key limit depends on who holds the keys. A logged-in user, a connection whose SASL has succeeded but which is still registering, and an account written with no client online get `METADATA_MAX_KEYS`. Any other user gets `METADATA_MAX_KEYS_UNAUTH`; a channel gets `METADATA_MAX_KEYS_CHANNEL`. A value of -1 in either of those follows `METADATA_MAX_KEYS`, so raising `METADATA_MAX_KEYS` alone raises all three: set the other two with it. `METADATA_MAX_SUBS_UNAUTH` follows `METADATA_MAX_SUBS` the same way.

Some keys count against no cap. For a user they are the IRCv3 registry keys (avatar, bot, color, display-name, homepage, pronouns, status), the keys synced with user modes (`umode.*`, `chathistory.nostorage`, `chathistory.pm`) and `draft/persistence/` keys; for a channel they are avatar, display-name and `draft/persistence/` keys. The server writes the `draft/persistence/` keys; a client cannot set them. An unauthenticated cap of 0 therefore leaves a user the IRCv3 registry user keys and the keys synced with user modes. A row arriving from another server is applied whatever the cap says, up to four times the holder's cap (never under 80), which only stops a runaway peer.

`METADATA_MAX_SUBS` should be at least the account cap plus the keys a client follows for others. The `draft/metadata-2` capability value advertises the logged-in figures. The settings are per server; fork servers of one network should carry the same values. Nothing is trimmed when a cap is lowered or a user moves to a lower one by logging out: the keys and subscriptions already held stay, the caps gate only new SETs and SUBs, and a row from another server that would take its target past the receiving server's ceiling is refused there and logged.

Do not raise `METADATA_MAX_KEYS` to hundreds of keys until every fork server runs the server-to-server metadata catch-up that pages and fingerprints an account's rows: the catch-up of earlier builds carries only the newest 128 rows of an account.


### Metadata batches (`evilnet.github.io/metadata-batch`)

A client that keeps hundreds of keys (a web client's settings: about 500 per account) writes and subscribes to them in batches: `BATCH +<ref> evilnet.github.io/metadata-batch <target>`, where the target is the client itself (`*` or its own nick), `METADATA` lines on the client tagged `@batch=<ref>`, then `BATCH -<ref>`. A batch holds **one kind** of command, fixed by its first line: `SET` lines, or `SUB` and `UNSUB` lines. An opening on a channel or on anyone else is refused (`FAIL BATCH METADATA_BATCH_INVALID`). The server holds the lines and does nothing until the `BATCH -`. There the batch is judged by the metadata batch meter (see **Cost**); admitted, its lines are applied in the order sent, each exactly as if sent alone at that point (none refused by `METADATA_RATE_LIMIT`, with the same notifications to subscribed clients, the setter itself among them). It sends no batch of the client's type: it answers with one batch of the kind, `evilnet.github.io/metadata-batch-set <nick>` holding exactly one `761`, `766` or `FAIL METADATA` per `SET`, in order, and nothing else, or `evilnet.github.io/metadata-batch-sub <nick>` holding the `770`, `771` and `FAIL METADATA` replies its `SUB` and `UNSUB` lines get alone. `<nick>` is the client's nick at that moment (`*` before it has one); the replies inside name the client as they would for the same line sent alone. Unlabeled, the batch is top-level, and a batch with no lines is answered by nothing. With a label on `BATCH +` the answer is that line's labeled response, made by the server's labeled-response machinery: a `labeled-response` batch carrying the label around the answer when it is more than one message, the label on the lone batch's own `BATCH +` when it is one, an `ACK` for a batch with no lines. A label on `BATCH -` is answered with its own `ACK` and appears nowhere in the answer. A `MODE` a `SET` causes (a key kept in step with a user mode) is never in the `-set` batch: unlabeled it is sent untagged, as for the `SET` alone without a label; labeled it is inside the `labeled-response` batch (with the `-set` batch, two messages: so a labeled batch of `SET`s of a mode-synced key gets the wrapper). Either way it comes before that `SET`'s `761`. The notifications go outside the answer. Opening a batch needs `batch` too: a registered client without it is refused `FAIL BATCH UNKNOWN_TYPE <ref> evilnet.github.io/metadata-batch`, and since `METADATA` itself needs `batch` once registered, each of its `METADATA` lines is answered `421`: nothing is set. (Before registration, see below.) The client-facing specification is [`docs/specs/metadata-batch.md`](../specs/metadata-batch.md).

A batch on `*` or on the client's own nick names the connection, not the nick. A line naming `*`, the nick the batch was opened on, or the client's current nick is applied to the client, whatever nick the client has at the close: a line naming the nick the batch was opened on never reaches whoever took that nick meanwhile, an oper's line included. A line naming any other nick (in a batch opened on `*`, a former nick too) or a channel fails the batch with `FAIL BATCH METADATA_BATCH_INVALID_TARGET`. A batch keeps the `METADATA_BATCH_MAX_LINES` and `METADATA_BATCH_MAX_BYTES` in effect when it was opened; a change applies from the next batch.

**Before registration (the `before-connect` token).** A metadata batch is taken before registration in one case only: a batch of `SUB` and `UNSUB` lines on `*`, sent by a client that has logged in by SASL on this connection and has not sent `CAP END`. The server advertises that with the token `before-connect`, last in the capability's value (`max-lines=100,max-bytes=32768,before-connect`; `METADATA_BATCH_BEFORE_CONNECT` below). The window is the stretch between the client's `903` and its `CAP END`:

- **The login.** A completed SASL exchange on this connection (the `903`). An account logged in by `REGISTER` before registration does not open the window (the connection is logged in, but not by SASL). A client that has not logged in, or has not had its `903` yet (a batch pipelined behind `AUTHENTICATE`), is outside it.
- **The batch.** Target `*` only (the client's own nick is refused: before registration a client names itself `*`), lines `SUB` and `UNSUB` only. There is no `SET` in a batch before registration (not built; see Open points). A `SET` fails the batch (`METADATA_BATCH_INVALID`) and nothing of it, the `SUB`s before it included, is applied.
- **The end.** The batch is judged by the meter at its `BATCH -`, applied below `METADATA_RATE_LIMIT` as after registration, and answered at once, before `CAP END`: one top-level `-sub` batch (a label on the opening gives the usual labeled response; an empty labeled batch gets an `ACK`). Its parameter is the nick the server has accepted for the connection, `*` while it has accepted none, and the `770`/`771` lines inside name the same. A `NICK` is not always accepted when it arrives: one whose nick a bouncer session's client holds (a held client, a session's live client) is deferred until registration and leaves the name empty (`m_nick.c`, `auth_defer_nick()` in `s_auth.c`; resolved at registration: the revive or attach for the same account, a `433` otherwise), and so is a mid-login connection's nick that another connection then takes. So a client that reconnects with its usual nick — every revive and every attach — is answered `*` although it sent `NICK`; a client whose nick nobody holds sees its nick. A client must accept either `*` or its nick. No synchronization follows, and nothing else about metadata is sent to the connection before it registers: no notification of a change to a subscribed key, no values. The client is sent its own metadata when it registers, and that includes what changed since it subscribed.
- **`CAP END`.** A batch still open when `CAP END` arrives is failed (`FAIL BATCH METADATA_BATCH_INVALID`) and nothing of it is applied; registration then goes on as it would have. An opening sent after `CAP END` while registration is still pending is refused. Lines tagged with a failed batch's reference, before or after registration, are dead lines (below).
- **A batch left open.** A batch open on a connection that never registers is failed `TIMEOUT` if, when the server closes the connection for not registering (`CONNECTTIMEOUT`, 60 s by default, counted from the connect), it has been open `CLIENT_BATCH_TIMEOUT` (30 s) or longer: the periodic client check (`check_pings()`) tests the batch's timeout before the registration timeout, so the `FAIL BATCH TIMEOUT` comes before the closing `ERROR` (and, open that long earlier, at an earlier check). A batch opened less than `CLIENT_BATCH_TIMEOUT` before the close gets no `FAIL`: it goes with the connection, nothing of it applied, and the client sees only the `ERROR`. A client must not rely on either.
- **What an opening inside the window is answered.** As after registration: an empty reference `461`, an invalid reference `FAIL BATCH INVALID_REFTAG` (neither counted), over `BATCH_RATE_LIMIT` `RATE_LIMIT_EXCEEDED`. An opening that gets past the reference checks counts against `BATCH_RATE_LIMIT` like any opening, also one on a target other than `*` (the client's own nick, a channel), which is then refused `METADATA_BATCH_INVALID` (`mr_batch()`). Outside the window every opening before registration is refused `METADATA_BATCH_INVALID` as before this feature (below), not counted: before the `903`, not logged in, logged in by `REGISTER`, after `CAP END`, the setting off; and, inside the window or not, an opening with no target.
- **Cost.** The opening is charged as any command; the batch's lines and its `BATCH -` are not charged one by one; the batch is judged and priced by the meter at its close as after registration, against the SASL account's debt and the connection's, its lines priced at the default fake lag (2 and 120: no class is in force before registration). Completing registration does not clear that debt. A batch's bound while it is open is what bounds one after registration: `METADATA_BATCH_MAX_LINES` and `METADATA_BATCH_MAX_BYTES`, one open client batch per connection, `BATCH_RATE_LIMIT`; the subscriptions are held to `METADATA_MAX_SUBS` as for any `SUB`. The `903` requirement is what keeps an anonymous socket from making the server hold a batch. (No fake lag is charged on lines before registration on this server, a batch's or any other's: that is deliberate and a separate subject.)
- **Subscriptions belong to the device's connection, and nothing carries over a disconnect.** The subscriptions and the batch-opening count are the connection's; the meter's debt is the account's (and the connection's own clock). A client must subscribe on every connection: a reconnect, a new device, a revive of a held session. A connection that **revives a held session** brings its own with it: the subscriptions it made before registration (its batch), its batch-opening count and its dead batch reference; the session's previous socket's subscriptions are gone, dropped when that socket went into hold together with any metadata batch it had left open, so a held client has none. A device that **attaches to a live session** keeps its own subscriptions.

Outside the window an opening before registration is not taken. A client that has the capability in use (from its `CAP ACK` of the capability, `draft/metadata-2` and `batch`) and opens one before registration completes, outside the window, is answered `FAIL BATCH METADATA_BATCH_INVALID`: the batch's tagged `METADATA` lines are dead lines, not run as ordinary pre-registration commands, and its `BATCH -` is answered with nothing. A client that has not negotiated `batch` does not have the capability in use: its pre-registration opening is ignored with no reply, its `batch=` tags are not read, and each tagged `SET`, `SUB` or `UNSUB` runs as the ordinary pre-registration command it is (a `SET` is applied). So before registration no opening is answered `UNKNOWN_TYPE`: it is refused `METADATA_BATCH_INVALID` while the client has the capability, `draft/metadata-2` and `batch` acknowledged (even when the capability has been withdrawn since), and ignored otherwise; the `UNKNOWN_TYPE` refusals are a registered client's. An untagged `METADATA SET`, `SUB` or `UNSUB` before registration is handled as before (with a batch open inside the window it fails that batch first: Errors, below), and every other `BATCH` before registration (a multiline one included) is ignored as before, except that with a metadata batch open inside the window it then fails that batch (`METADATA_BATCH_INVALID`).

| Setting | Default | |
|---|---|---|
| `CAP_evilnet_metadata_batch` | TRUE | Announces the capability, value `max-lines=<n>,max-bytes=<n>` (then `,before-connect` while `METADATA_BATCH_BEFORE_CONNECT` is TRUE), but only while a metadata capability is offered: while `CAP_draft_metadata_2` (FALSE by default) is FALSE the capability is withdrawn. While the capability is otherwise offered (this TRUE and `METADATA_BATCH_MAX_LINES` above 0), switching `CAP_draft_metadata_2` off sends cap-notify clients one CAP DEL of it (after the metadata capability's own), on again one CAP NEW; while it is withdrawn for one of those reasons, nothing of it. Usable with `batch` and `draft/metadata-2`; once registered, an opening without `batch` is refused `UNKNOWN_TYPE` (before registration, see Metadata batches: a SASL-authenticated client may send a batch of `SUB`/`UNSUB` lines before `CAP END`) |
| `METADATA_BATCH_MAX_LINES` | 100 | Lines one batch may hold (`max-lines`); a batch is held to the value in effect when it was opened. 0 withdraws the capability (CAP DEL; a registered client's opening is answered `FAIL BATCH UNKNOWN_TYPE`, one before registration `METADATA_BATCH_INVALID`) |
| `METADATA_BATCH_MAX_BYTES` | 32768 | Bytes one batch may hold (`max-bytes`): per line 8 for `METADATA` plus 1 + the length of each parameter (the trailing `:`, tags, a source, additional spaces and CR LF not counted: `METADATA * SET example.org/theme :dark` counts 37); a batch is held to the value in effect when it was opened. 0 fails every batch that holds a line |
| `METADATA_BATCH_METER_WINDOW` | 600 | Seconds of metadata debt the meter allows; 0 turns the meter off (see **Cost**) |
| `METADATA_BATCH_BEFORE_CONNECT` | TRUE | Whether the capability's value carries the token `before-connect` (last: `max-lines=100,max-bytes=32768,before-connect`), which tells a client that a batch of `SUB` and `UNSUB` lines may be sent before registration, between its `903` and its `CAP END` (above). A change is sent to cap-notify clients as `CAP NEW`. FALSE leaves the token out and every opening before registration is refused `METADATA_BATCH_INVALID`, as before. The per-connection rules do not depend on it: with it FALSE a hold still frees the subscriptions, and a revive still gives the held client the reviving connection's subscriptions, batch-opening count, dead batch reference and batch tail |

**Cost.** The batch's lines and its `BATCH -` are not fake-lagged one by one; its `BATCH +` is charged as any command. The batch is judged once, at its `BATCH -`, before any of its lines runs, by the **metadata batch meter**, which works exactly as the multiline meter does, with its own clocks and window: the price, the debt per account and per connection, admission, the refusal and everything that feeds the debt are described once, in `docs/features/multiline.md`, "The meter" and "What feeds the debt". For the metadata batch:

- A line's price is the class's fake-lag minimum + its size as received / the fake-lag factor (`2 + bytes/120` at the defaults; before registration always 2 and 120). A batch with no lines costs nothing.
- Admitted when there is no debt or debt + price ≤ `METADATA_BATCH_METER_WINDOW` (600); its price is then added to the account's clock and the connection's. Otherwise it is refused whole, `FAIL BATCH METADATA_BATCH_COOLDOWN <seconds>` under the label of its `BATCH +`, none of its lines run; the batch counts once against `METADATA_RATE_LIMIT` when it is applied.
- What is read for a batch that is not applied (failed at a line of it or at a line that is not part of it, timed out, replaced, dropped with the capability, refused by the meter), and every dead line, is charged by size to the connection's metadata meter clock: per line max(1, bytes/120) at the defaults. A refused batch's charge is made before its wait is computed. Past one window of thrown-away input the rest goes on the ordinary fake-lag clock (for a registered client; before registration nothing goes on it, as no line is fake-lagged there).
- The meter never refuses an opening; `BATCH_RATE_LIMIT` does (below).
- The longest wait a refusal can name is the price of the dearest batch that can be admitted: `max-lines` lines of the largest size a line of a batch may have (584 bytes; a longer one fails its batch), 100 × (2 + 584/120) = 100 × 6 = **600 s** at the defaults. No refusal names more unless the server's clock stepped back. The upper bound the code holds a clock to is one maximum batch's price on the wire, `max-lines × lag minimum + the Excess Flood room / lag factor + max-lines`, or the window if that is larger: 100 × 2 + 58 810 / 120 + 100 = 790 s at the defaults.
- `BATCH_RATE_LIMIT` (10) bounds the client batches, metadata and multiline alike, a connection may open a minute: an opening past it is refused `RATE_LIMIT_EXCEEDED <ref>` at its `BATCH +`. An opening is counted once its type is known and its reference is valid, whatever becomes of it (refused for its target, by the meter at its close).

**Example**, at the defaults, for an account whose key limit allows the keys: a batch of 100 lines `@batch=s1 METADATA * SET example.org/k00 :<280 bytes>`, each 322 bytes as received (311 toward `max-bytes`: 31 100 in all, under 32 768), costs 100 × (2 + 322/120) = 100 × 4 = **400 s**. On an empty meter it is admitted. The same batch sent at once after it is refused: 400 + 400 = 800 is over 600. Its 100 lines are charged by size, 100 × max(1, 322/120) = 100 × 2 = 200 s, which takes the connection's clock from 400 to the window, 600; the `FAIL` names 600 + 400 − 600 = **400** seconds. Sent 200 seconds after the first instead, it is admitted: 200 + 400 = 600. Fifty `SUB` lines of 13 keys of 8 bytes each (`@batch=c1 METADATA * SUB k1 … k13`, 141 bytes as received) cost 50 × (2 + 141/120) = 50 × 3 = 150 s, whatever `METADATA_MAX_SUBS` then lets through.

**Excess Flood.** While a metadata batch is in flight (open, its `BATCH +` waiting in the receive queue, or its tail live: a batch stopped before its `BATCH -` or refused at its opening, its lines still arriving; one refused or ended at its `BATCH -` starts no tail), for a registered client using the capability and, before registration, inside the window of the `before-connect` token, the receive queue may hold one batch as large as `METADATA_BATCH_MAX_LINES` allows on the wire, on top of its normal size: `max-lines × 586 + 210` bytes, 58 810 at the defaults. 586 = the largest line a batch may hold as sent: `@batch=` (7) + a 64-byte reference + a space + the 512-byte body + CR LF; 210 = the longest untagged opening line, `BATCH +<64> evilnet.github.io/metadata-batch <30-character nick>` with CR LF (137), and the closing line `BATCH -<64>` with CR LF (73). A line longer than 586 bytes fails the batch (`METADATA_BATCH_INVALID`). With the default `recvq` the queue may then hold 9 727 + 58 810 = 68 537 bytes. The room is for one batch: several full batches sent at once can still end the connection with `Excess Flood`; send one and wait for its answer, or keep what is in flight within one maximum batch. For a client that may also send multiline batches, whichever kind is in flight the room is the larger of the two kinds' rooms (61 263 for multiline at the defaults: a batch of the other kind may follow), never their sum; a client that keeps what it has sent within one batch of the largest size it may send stays within it. The room holds the batch, not ordinary lines queued behind it: a line taken while a batch is in flight (open, or its tail live; a `BATCH +` still waiting does not count) that is ordinary -- not one of the open batch's own lines, not a dead line, not a `BATCH` command -- is handled and, if the queue still holds more than its normal size behind it, the client is dropped with `Excess Flood`. Lines within the normal size ahead of a batch's `BATCH +`, and lines after a batch that was applied or that failed and whose `BATCH -` was read (which ends its tail), are held to the normal size only. A batch that failed before its `BATCH -` stays in flight (its tail) until that `BATCH -` is read, `max-lines` of its dead lines have been read, another `BATCH +` is read, or `CLIENT_BATCH_TIMEOUT` seconds have passed. So a client that reads a `FAIL BATCH` for a batch whose `BATCH -` it has not sent yet stops sending the batch's lines and sends that `BATCH -` before any other line (it is dropped quietly): an ordinary line read before it, one sent ahead of a new batch for example, with more than the normal size queued behind it drops the client.

**Errors.** A batch fails where its error is found, with exactly one `FAIL BATCH` under the label of its `BATCH +`; it can arrive at any point after `BATCH +`. Nothing of it is applied, no `-set` or `-sub` batch is sent, and nothing is sent for its `BATCH -`.

- At the opening: `METADATA_BATCH_INVALID` (no target; a target that is not the client itself; before registration outside the window of the `before-connect` token, or inside it with a target other than `*`), `RATE_LIMIT_EXCEEDED <ref>`, `INVALID_REFTAG <ref>`, `UNKNOWN_TYPE <ref> <type>` (a registered client only: capability withdrawn, or `batch` not negotiated); an empty reference is answered `461`.
- At the line that breaks a rule: `METADATA_BATCH_INVALID_TARGET <batch-target> <target>` (a line naming anyone but the client), `METADATA_BATCH_MAX_LINES <limit>`, `METADATA_BATCH_MAX_BYTES <limit>`, `METADATA_BATCH_INVALID` (a line of the other kind; a line carrying any tag but `batch`, a `label` or `draft/multiline-concat` included; a line longer than 586 bytes as sent; a subcommand other than `SET`, `SUB` or `UNSUB`; a `SET` in a batch opened before registration; any other command tagged with the batch's reference, which is not run; a line too long to read, answered `417`).
- At a line that is not part of it: `METADATA_BATCH_INVALID`. The [client-batch](https://ircv3.net/specs/extensions/client-batch) draft: "Once a client has opened a batch, it MUST NOT send any messages that are not part of the batch, until it is closed", and a client may not send a `BATCH` command with a `batch` tag (`docs/specs/metadata-batch.md`, Sent by clients). A batch's own lines are a `METADATA` line tagged with its reference and its `BATCH -` without a `batch` tag; any other line taken while it is open fails it -- an untagged line of any command (`PING` and `PONG` included; before registration, inside the window, `NICK`, `USER` and `AUTHENTICATE` as well), a dead line, a `BATCH` with a `batch` tag (a line tagged with the batch's own reference is the case above: not run). The line is then handled as with no batch open: an ordinary command runs and answers its own label (registration still completes), a dead line stays dead. An opening over the batch, a dropped capability and `CAP END` keep their own answer (below); any other `BATCH` or `CAP` line that leaves the batch open fails it after it is handled.
- A server `PING` can reach a client that has a batch open: the periodic `PING` of an idle connection, and the `PING` sent every 4 s to a bouncer device whose input is held while its session has no primary (its lines wait unparsed and are parsed in order at the release). Answer it after the batch's `BATCH -`. A `PONG` sent inside the open batch fails it like any other line that is not part of it, and it is an ordinary line: with more than the receive queue's normal size still behind it (twice the normal size while a device's input is held and up to 15 s after), the client is dropped with `Excess Flood` (see **Excess Flood**).
- At `BATCH -`: `METADATA_BATCH_COOLDOWN <seconds>`, the meter's refusal.
- Later: `TIMEOUT <ref>` (open past `CLIENT_BATCH_TIMEOUT`, 30 s, which has no 0 and no "never": below 1 it acts as 1; noticed at the next periodic client check, up to `PINGFREQUENCY` later; before registration only if the registration timeout has not closed the connection first, see "A batch left open" above); `METADATA_BATCH_INVALID` when another client batch is opened over it (metadata or multiline), when the client drops the capability, the metadata capability or `batch` (unlabeled when `labeled-response` goes with it), and when `CAP END` arrives with a batch before registration open.

A label on a line of the batch fails it (a tag other than `batch`); that line's own label is answered with `ACK`. The lines the client still sends behind a batch that failed or ended are **dead lines**: a `METADATA` line tagged with any reference but the open metadata batch's, and a `BATCH -` naming no open batch, are dropped quietly (a label on one is answered `ACK`) and charged by size (see **Cost**). A `PRIVMSG` or `NOTICE` tagged with the reference of the last metadata batch that failed, ended or was refused at its opening is dropped too, until a batch is opened; other commands tagged with it run as ordinary commands. `FAIL BATCH NO_ACTIVE_BATCH` and `BATCH_ID_MISMATCH` are not sent. A reference may not start with `:` (refused `INVALID_REFTAG`, so no batch is open under one); a reference that is empty, starts with `:`, is longer than 64 characters or holds a byte that is not printable ASCII (0x21-0x7e: a space, a control byte, any non-ASCII byte) is not echoed in these replies, `*` stands in its place, and the same for a type `UNKNOWN_TYPE` cannot echo whole (empty, starting with `:`, over 64 characters, a byte outside 0x21-0x7e). One client batch per connection: an opening of either kind that opens a batch, or is refused for its target, fails the open metadata batch; an opening refused before that (no target, an invalid reference, an unknown type, or over `BATCH_RATE_LIMIT`) is answered as it is (its own `FAIL BATCH`, or `461`) and then, being a line that is not part of the open batch, fails that batch too: one `FAIL BATCH` for each batch.

#### Open points: metadata batches before registration

- **Values for the channels a revive or attach puts a device back into.** A device subscribed before registration is told later changes only; a fresh client gets values when it joins. Whether a device put back into its channels by a revive or an attach should be sent the metadata values of those channels (the way a join sends them) is an open question with the owner; nothing of it is built.
- Not built, and not in this feature: `SET` in a batch before registration; a batch from a connection that is not logged in.

#### Send queue for an account at the key cap

The server writes each of these answers in one pass, and what has not left the server when the pass ends waits in the client's send queue; a client whose send queue passes its class's `sendq` (before registration: `DEFAULTMAXSENDQLENGTH`, see the last item below) is dropped (`Max sendQ exceeded`). The size that is safe for every client is the whole burst, and that concerns every class that metadata-aware clients use, not only the class of clients that keep many keys:

- **sign-on**: the own-metadata batch before the end of the MOTD (and the same again for `METADATA * LIST`). A line is about 30 bytes + server name + nick + key + value — about 70 + key + value with a 28-character server name and a 10-character nick — so 500 keys of 8 + 280 bytes ≈ 179 000 bytes. Add the rest of the sign-on: about 4 000 bytes on the test bed, more with a long MOTD or more ISUPPORT lines.
- **a batch's answer**: a `SET` is answered by a `761` of about 26 bytes + server name + 2 × nick + key + value, about 60 bytes more than the `SET` counted toward `max-bytes` (28-character server name, 10-character nicks; about 100 with 30-character nicks). A full `SET` batch's answer ≈ `METADATA_BATCH_MAX_BYTES` + 60 × `METADATA_BATCH_MAX_LINES`: about 39 000 bytes at the defaults, 43 000 with 30-character nicks — for a client not subscribed to the keys it writes; a client subscribed to them is also sent a `METADATA` notification per changed key, about as many bytes again. A `SUB`/`UNSUB` line names up to 13 keys and is answered one `770`/`771` per key (about 60 bytes + the key each), and each invalid key gets its own `FAIL METADATA KEY_INVALID`, so a `SUB` batch's answer grows with the keys it names, not its bytes: 100 lines of 13 eight-byte keys count 13 100 bytes and are answered with 1 300 lines, about 87 000 bytes.
- **other clients' notifications**: a batch of 100 public `SET`s (a user's own public keys, or a channel's keys) puts up to about 36 000 to 38 000 bytes of `METADATA` notifications into the send queue of every client subscribed to those keys that shares a channel with the user (or is in the channel), in one pass. The default `sendq` is 40 000 (`DEFAULTMAXSENDQLENGTH`).
- **a batch's answer before registration** (the `before-connect` token): before `CAP END` the connection has no class yet (it is attached in `check_auth_finished()`), so `get_sendq()` (`class.c`) gives it **`DEFAULTMAXSENDQLENGTH`** (40 000 by default), not its class's `sendq`. The answer is one `770` per key: **keys × (about 60 + key length) bytes** (57 + key measured with a 28-character server name and a 10-character nick): 500 keys of 30 characters ≈ 45 000 bytes, 520 of 40 ≈ 50 600, and the largest one batch can draw at the default limits — 100 lines of 13 keys of about 20 characters, 1 300 keys — ≈ 100 000. `send_buffer()` (`send.c`) drops the connection (`Max sendQ exceeded`) when what is *queued* passes the limit, checked before each line is added; the queue is written to the socket during the same pass (`send_queued()` each time another 1 KB has been queued, `deliver_it()` until a write would block — after that nothing more is written in the pass), so what counts is how much of the answer leaves while it is being written, which depends on the socket's 2 048-byte send buffer (`CLIENT_TCP_WINDOW`, doubled by Linux) and on how fast the other side takes it. Measured on the test bed (hub `1646262c` under valgrind, client on the same host, `tests/src/ircv3/metadata-batch-before-connect.test.ts`): 520 keys of 40 characters, an answer of **50 571 bytes**, arrived whole, then `001`; 1 300 keys of 20 characters, **100 231 bytes**, arrived whole through docker-proxy, directly to the container, and directly with the client not reading for 2 s (its receive buffer took the answer) — no size a single batch can reach was dropped there. **Not measured**: a client across a real network, or with a small receive window, where the answer has to wait in the server's queue; there an answer over `DEFAULTMAXSENDQLENGTH` can drop the sign-on. The size that is safe for every client is the whole answer: `DEFAULTMAXSENDQLENGTH` ≥ keys × (60 + key length) for the largest batch a client sends before registration (or the client sends batches of fewer keys). `DEFAULTMAXSENDQLENGTH` is the limit of every other connection that has not registered too.

**Measured on one host** — the test bed, client and server on the same machine; class `Users`, `sendq` 160 000; an account with 500 keys of 280 bytes (`tests/src/ircv3/metadata-large-answers.test.ts`, bed commit `0aa0db53`):

| What | Bytes on the wire |
|---|---|
| Sign-on, 001..376 | 181 606 (own-metadata batch 177 701, 500 `METADATA` lines) |
| `METADATA * LIST` | 180 196 (500 × `761`) |
| A full batch's answer (100 `SET`s of 280 bytes) | 36 133 (100 × `761` in the top-level `-set` batch) |

| Client at sign-on | Receive buffer (asked → effective) | Received | 376? | Outcome |
|---|---|---|---|---|
| Node, reads at once | default (autotuned) | all 181 606 | yes | stays connected; also gets LIST and a full batch's answer whole |
| Python, reads at once | 8192 → 16384 | 180 887 (all) | yes | stays connected |
| Python, reads at once | 32768 → 65536 | 180 887 (all) | yes | stays connected |
| Python, reads at once | 65536 → 131072 | 180 887 (all) | yes | stays connected |
| Python, pauses 500 ms once 001 arrived | 4096 → 8192 | 5 751 | no | dropped, `Max sendQ exceeded` |
| Python, pauses 500 ms once 001 arrived | 65536 → 131072 | 7 507 | no | dropped, `Max sendQ exceeded` |
| Python, reads nothing for 20 s | 4096 → 8192 | 3 562 – 5 371 | no | dropped, `Max sendQ exceeded` (leaves the network at the server's next sweep of dead clients, 7–45 s after it stopped reading) |

- A client reading at once stayed connected at every receive buffer size tried. With `sendq` 160 000 that needs about 21 000 bytes of the burst to leave the server while it is being written; these readers took at least that much. Why is not measured.
- A client that stopped reading for 500 ms once 001 had arrived was dropped with `Max sendQ exceeded` after 5 751 bytes (8192 effective) and after 7 507 bytes (131072 effective): a large receive buffer did not take the burst.
- A client that read nothing for 20 s was dropped the same way after 3 562 to 5 371 bytes.

**Not measured:** a class with a smaller `sendq` (none on the bed has less than 160 000; `DEFAULTMAXSENDQLENGTH` is 40 000), where far more of the burst would have to leave during the write, and a client across a real network. Nothing here shows that such a client keeps up. The server's client sockets have a 2048-byte send buffer (`CLIENT_TCP_WINDOW`, which Linux doubles), and once a write would block the server does not try again in that pass, so whatever has not left by then waits in the send queue. Size every class that metadata-aware clients use to hold a whole sign-on (185 000 or more for 500 keys of 280 bytes), a full batch's answer, and as much again in notifications for a client subscribed to the keys being written (its own, or another user's public keys).

## Client Commands

### METADATA Subcommands

```
METADATA <target> GET <key>
METADATA <target> LIST
METADATA <target> SET <key> <visibility> :<value>
METADATA <target> CLEAR <key>
METADATA <target> SUB <key> [key...]
METADATA <target> UNSUB <key> [key...]
```

The target `*` is the requester itself, and only the exact `*`: a target such as `*bob` is no target for `GET`, `LIST`, `SYNC` and `CLEAR`, which answer `FAIL METADATA INVALID_TARGET` and read or clear nothing. `METADATA *<account> SET <key> …` is the IRC operators' form for writing an account's key directly, online or not (anyone else is answered `FAIL METADATA KEY_NO_PERMISSION`).

### Visibility

A `SET` names the visibility before the value: `*` (public, also when none is named) or `private`. Every reply and notification that carries a value says which (`761`, `760`, `METADATA` lines).

Who is sent an entry — its value, or any sign that it exists:

- **Public**: everyone who may see the target (any user; a channel that is not `+s`/`+p`, or one the client is in).
- **Private, of a user**: the owner's own connections — every connection logged in to the same account (a bouncer device included; an empty account name matches nobody) — and IRC operators. A change is notified only to the connections logged in to that account that are subscribed to the key (for an owner logged in to no account, to that client alone); IRC operators are not notified. The one exception: when a public key is made private, the subscribers it was told to as public that may not view it now are sent its unset (below).
- **Private, of a channel**: IRC operators and the channel's chanops and halfops (oplevels are not taken into account). A change — a set, a change, a delete, a `CLEAR`, the `-R` that wipes a registered channel's keys — is notified, as `METADATA <channel> <key> private [:<value>]`, to the members subscribed to the key who may view it: its chanops and halfops, and an IRC operator who is in the channel. An IRC operator who is not in the channel is not notified (as IRC operators are not notified of users' private keys). Nothing is sent when a member gains op or halfop: a client that has just been opped or halfopped asks with `METADATA <channel> SYNC`. The one exception: when a public key is made private, the subscribed members that may not view it are sent its unset (below).

Anyone else learns nothing of a private entry: `GET` answers `766` as for a key that is not set, and `LIST`, `SYNC`, `WHOIS` and `HISTORY GET` (which answers the server default) leave it out. Nor does it learn that an account it cannot see online holds private keys: `GET` on a name that is not an online nick reads the stored keys of the account of that name, and that name is a target only for a requester that may view one of them — any key for a connection logged in to that account and for IRC operators, a public key for anyone else. An account with no stored key, or (for anyone else) with only private ones, is answered `FAIL METADATA INVALID_TARGET <name> :No such target`, the same line as for a name nobody has used; an account with a public key answers the `metadata` batch, `761` for the public key and `766` for a private or absent one. `SYNC` of a channel covers the members `NAMES` would show the client: a client that is not in the channel is not told of its `+i` members. A delete made on another server is notified as the entry it removed was visible, and not at all when there was no entry. When a public key is made private, a subscribed client that was told it as public and may not view it now is sent its unset, `METADATA <target> <key> *`, as for a delete of a public key (once per target it was told the key of: the channel, or each nick of the user's account it shares a channel with), and nothing at a later delete. Whoever may view the new entry is never sent the unset: the account's connections and a channel's viewers get the private value only, and an IRC operator is not sent the unset of a user's key either — nor its private value, as operators are not notified of users' private keys: it keeps the public value it was told and reads the current one with `GET`. A key kept in step with a user mode (`umode.*`, `chathistory.*`) that a `MODE` makes private is not reliably unset this way. A private key made public is told to everyone entitled, once.

Who may write a channel's keys:

- **Public** keys: its chanops and halfops (and an IRC operator in the channel).
- **Private** keys — setting a new one, changing or deleting one, or making a public key private: its chanops (and an IRC operator in the channel) only. A halfop is refused `FAIL METADATA KEY_NO_PERMISSION` and nothing changes.
- **`CLEAR`**: a chanop's removes every key; a halfop's removes the public keys and its `766` list names only those, and the private keys stay. Because a halfop's `CLEAR` leaves keys behind, it does not mark the channel as cleared: a public key written on another server just before it, and not yet seen here, survives it (a chanop's `CLEAR` removes that one too when it arrives).

A channel's stored keys are read only while it is registered (`+R`): a channel that emptied and was created again does not show what the earlier one held.

**Registering a channel clears its metadata.** A registered channel's keys are stored on each server under the channel's name; every server wipes them on `-R` and loads them on `+R`. A registration can end without its `-R` reaching the servers — the channel did not exist on the ircd at that moment (a `MODE` for a channel the ircd does not have is dropped: a suspended channel that every user has left, unregistered then), or services were not linked — and the rows then stay stored, so the next registration of the name would load the earlier registration's keys, private ones included. So X3, where a registration starts on a name (`REGISTER`, and the target of `MOVE`), sets `+R`, then `-R`, then `+R` again: three ordinary mode changes, which a server without channel metadata (the stock server X3 links to) relays like any other, and on whose `-R` every fork server linked at that moment runs its wipe. A server that was split away or down then is covered when it returns: the wipe leaves deletion records, kept `METADATA_TOMBSTONE_TTL` (30 days by default) and carried in the channel's burst, which beat that server's older rows; a server away longer than that is not covered. A channel member sees X3 set `+R`, `-R`, `+R`; a member subscribed to a key that is wiped is sent its unset. The cost: keys set on the channel before it was registered are gone after the registration (the first `+R` stores them, the `-R` wipes them) — the channel's history settings among them: `history.limit` and `history.quota` are channel metadata keys and are cleared with the rest. When the lines cannot reach any server — a suspended registration `MOVE`d onto a name nobody is in, which X3 does not join — X3 owes the re-mark and sends `+R`, `-R`, `+R` the first time the channel exists (its first member's join, X3's own join at unsuspend, the end of X3's link burst), and no plain `+R` before that: the channel stays unmarked until then. The debt is kept with the channel's flags in X3's database; an older X3 keeps it unchanged and never pays it, and if a build that knows it runs again later, it pays it at its link and clears the channel's metadata then. Where the same registration continues — X3 loading its database, a channel created again by its first member, a `+R` someone removed put back (the removal's own `-R` has wiped the keys already), an unsuspend, `SET OFFCHANNEL`, a rename — X3 sends `+R` only and the stored keys stay. (X3 `chanserv_mark_new_registration()`, `CHANNEL_REMARK_OWED`; test `tests/src/ircv3/metadata-registration-fresh.test.ts`.)

**A channel taken back by services loses the keys set since it was created again.** When users re-create a registered channel while X3 is away (or before X3 sees it), the channel is new and not `+R`; keys set in it are held in memory only. X3 then re-dates it to the registration's saved timestamp with one server `MODE` that sets `+R` (`+Ro <ChanServ> <ts>` or `+R <ts>`; see the `x3-services` skill, "Channel timestamps"). On a fork server that `MODE` (an older trailing timestamp on a server link that sets `+R` the channel did not have: `mode_parse()` in `channel.c`) runs `channel_metadata_redated()`: the re-created channel's in-memory keys, their deletion records and the `CLEAR` floor are dropped (`metadata_channel_memory_drop()`; the store is not touched), the registration's stored keys are loaded as for any `+R`, and subscribed members are told what changed, each key by the visibility rule above: a key that is gone is unset, a key whose value or visibility changed is sent as its new value (a key that became private is unset for those who may not view it), and a key the registration holds that the channel did not is sent as set. A channel's private key goes only to those who may view it (chanops, halfops and operators in the channel), never to a plain member. The notifications are judged **before** the same `MODE`'s own op changes: a member opped by that `MODE` is not told a private key. Nothing is sent between servers: each fork server drops and loads for itself when the `MODE` reaches it. A re-date that does not set `+R`, or `+R` at the channel's own timestamp, drops nothing. This is the one case where a registration that continues loses keys, and only keys set in the channel after it was created again and before it was taken back; the registration's own stored keys are never lost by it. Built, not yet shipped (ircd branch `fix/redate-drops-interim-metadata`, on `42a7eb14`).

### Examples

```
METADATA * SET avatar * :https://example.com/photo.jpg
METADATA * SET email private :user@example.com
METADATA #channel SET url * :https://example.com
METADATA * GET avatar
METADATA johndoe LIST
```

## P10 Protocol

### MD Token (Metadata)

**Format**:
```
[SOURCE] MD <target> <key> <visibility> :<value>
[SOURCE] MD <target> <key> <visibility> Z :<compressed_base64>
```

**Visibility flags**:
- `*` - Public
- `P` - Private
- `Z` - Compressed (zstd, passthrough from X3)

**Examples**:
```
AB MD ABAAB avatar * :https://example.com/photo.jpg
Az MD ABAAB avatar * Z :KLUv/QBYpQEAaHR0cHM6Ly9...
AB MD #channel url * :https://channel.example.com
```

### MDQ Token (Metadata Query)

**Format**:
```
[SOURCE] MDQ <target> <key|*>
```

**Purpose**: Request metadata from X3 when not in local cache.

**Examples**:
```
AB MDQ johndoe *        # All metadata for account
AB MDQ johndoe avatar   # Specific key
AB MDQ #channel *       # All channel metadata
```

**Response**: X3 sends MD tokens with requested data.

## Cache Architecture

### Write-Through

1. Client sets metadata
2. Nefarious writes to local LMDB
3. Nefarious forwards MD to X3
4. X3 stores in LMDB + Keycloak

### Read-Through

1. Client requests metadata
2. Nefarious checks local LMDB
3. Cache hit: return immediately
4. Cache miss: send MDQ to X3
5. X3 responds with MD
6. Nefarious caches and returns to client

### Offline Queue

When X3 is unavailable:
1. Writes queued in memory (up to QUEUE_SIZE)
2. X3 unavailability detected via heartbeat timeout
3. Queue replayed when X3 reconnects
4. Reads served from LMDB cache

## TTL and Expiry

### Nefarious Cache TTL

Cached entries expire after `METADATA_CACHE_TTL` seconds. Periodic purge removes expired entries.

### X3 Metadata TTL

X3 has its own TTL system (see x3-lmdb.md):
- `metadata_ttl_enabled`
- `metadata_default_ttl`
- `metadata_immutable_keys`

## Compression

When X3 has compressed metadata (zstd), it's passed through unchanged:

```
X3 LMDB (compressed) ──MD...Z──► Nefarious LMDB (compressed) ──decompress──► Client
```

Benefits:
- No recompression overhead
- Reduced network bandwidth
- Efficient storage

## Netburst

When `METADATA_BURST=TRUE`, metadata is sent during server linking:

1. Server A links to Server B
2. Server A sends all cached user/channel metadata
3. Server B populates its local cache
4. Clients on Server B have immediate access

## Virtual Keys

Special keys computed dynamically:

| Key | Description |
|-----|-------------|
| `presence` | Effective presence (present/away/away-star) |
| `last_present` | Unix timestamp of last presence |

## Standard Keys

Common metadata keys (by convention):

| Key | Description |
|-----|-------------|
| `avatar` | User avatar URL |
| `pronouns` | User pronouns |
| `bot` | Bot indicator ("true") |
| `homepage` | User website |
| `url` | Channel website |
| `rules` | Channel rules |
| `description` | Channel description |

## X3 Storage

X3 stores metadata in:

1. **LMDB**: Primary fast storage
2. **Keycloak** (optional): Attribute backup
   - `metadata.<key>` user attributes

## Example Configuration

```
features {
    "CAP_metadata" = "TRUE";
    "METADATA_CACHE_ENABLED" = "TRUE";
    "METADATA_DB" = "metadata";
    "METADATA_BURST" = "TRUE";
    "METADATA_CACHE_TTL" = "14400";
    "METADATA_PURGE_FREQUENCY" = "3600";
};
```

---

*Part of the Nefarious IRCd IRCv3.2+ upgrade project.*
