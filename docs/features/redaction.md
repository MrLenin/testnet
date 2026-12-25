# Message Redaction

Implementation of `draft/message-redaction` IRCv3 extension in Nefarious IRCd.

## Overview

Message redaction allows users to delete their own messages or channel operators to delete messages in channels they moderate. Clients that already received the message get a `REDACT` notification. In chathistory the redacted message is kept as a placeholder followed by a `REDACT` context row (the spec's second option for history; since `d04840b`, 2026-04-12), so replays show that a message existed and was redacted without showing its content.

## Client Commands

```
REDACT <target> <msgid> [:<reason>]
```

- `target`: Channel or nick the original message was sent to
- `msgid`: The `msgid` tag from the original message
- `reason`: Optional reason for redaction (displayed to users)

## P10 Protocol

**Token**: `RD` (REDACT)

**Format**:
```
[NUMERIC] RD <target> <msgid> :<reason>
```

**Example**:
```
ABAAB RD #channel AB123-456 :Removing spam
```

## Feature Flags

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CAP_draft_message_redaction` | FALSE | Enable `draft/message-redaction` capability (the testnet confs set it TRUE) |
| `REDACT_WINDOW` | 300 | Seconds a channel operator may redact another user's message (rule 5); 0 = no window. The owner and the unauthenticated sender-mask match have no window |
| `REDACT_OPER_WINDOW` | 0 | Seconds an IRC operator may redact any message; 0 = no window |
| `REDACT_CHANOP_OTHERS` | TRUE | Channel operators may redact other users' messages |

## Redaction Rules

One rule decides every REDACT, whether the message was found in this server's store or a
storage peer returned it (`redact_authorize`, `ircd/redact_index.c`, gated by CMocka). In order:

1. **Not a message**: a row that is not a PRIVMSG, NOTICE, TAGMSG or multiline message (a JOIN,
   a MODE, a REDACT) fails `UNKNOWN_MSGID <target> <msgid> :Not a message`.
2. **IRC operators** may redact any message within `REDACT_OPER_WINDOW` (0 = no window); after
   it, `REDACT_WINDOW_EXPIRED <target> <msgid> <window>`.
3. **The authenticated owner** (the row's account equals the requester's, case-insensitively)
   may always redact it, with no window.
4. **An unauthenticated sender** may redact a row it sent unauthenticated while its
   `nick!user@host` still equals the row's sender, with no window. This never applies to a row whose stored
   header was repaired on read (its empty account proves nothing), nor to a row a storage peer
   returned (its sender came over the wire).
5. **Everyone else**: outside `REDACT_WINDOW`, `REDACT_WINDOW_EXPIRED <target> <msgid>
   <window>`; a channel operator with `REDACT_CHANOP_OTHERS` may redact it; otherwise
   `REDACT_FORBIDDEN <target> <msgid>`.

The requester must be a member of the channel. A msgid of 64 characters or more, longer than
any stored msgid, fails `UNKNOWN_MSGID <target> <msgid> :Message not found` at once, before any
lookup. Before the Push B fold-ins, such a msgid with a valid time prefix made the store's key
builder fail. The lookup's read error then took the "trust the client" path, and the REDACT
was stored, shown and relayed with no authorization.

## Where the message is stored (federation)

A server stores only what reached it, and a channel message reaches only the servers with a
member in the channel. So a REDACT may name a message this server never stored. When this
server's store does not hold it (or it has no store), it asks the storage servers for the row
(`CH Q X`, see `P10_PROTOCOL_REFERENCE.md`) and answers when they reply:

- The row a storage server returns is authorized under the rule above. The FAIL replies are the
  same as for a local row, with the `<target> <msgid>` context.
- A storage server returns the row with its context children. A REDACT among them means the
  message is already redacted, and the request is an idempotent repeat: the requester gets its
  echo and nothing else happens. A REDACT row in this server's own store counts the same way.
- Otherwise the server shows the REDACT to its own members and relays it to the network. Each
  storage server stores the row when the relayed REDACT reaches it: beside the message, or as
  a tombstone where it does not hold the message (see "Applying a redaction from elsewhere"
  below). The requesting server never receives its own relay, so it stores its row itself,
  under the same msgid and time. That row is a tombstone, since this was a local miss, and is
  never stored in a `+P` channel.
- If no storage server returns the row, the answer is `UNKNOWN_MSGID`. This is also the answer
  when a storage server did not reply in time (or split, or could not read its store): the
  redaction spec has no "unavailable" code. The server logs that the lookup was cut, and a retry
  may succeed.
- The answer comes after the lookup, so it carries the REDACT command's `label`
  (labeled-response), and no early `ACK` is sent.
- In a `+P` (no storage) channel nothing is stored, so a REDACT there now waits for the storage
  servers' answers, at most `CHATHISTORY_TIMEOUT`, before `UNKNOWN_MSGID`. Rows stored before
  `+P` was set can still be redacted. (Before this change, a server answered `UNKNOWN_MSGID` at
  once on any local miss.)

Version skew: an older storage server never finds the row for this lookup (it looked up the
`M`-prefixed reference), so the answer there is `UNKNOWN_MSGID`, as before. An older requester
reads only the first row a newer storage server returns, which is the message.

## Chathistory Interaction

- The redacted message stays in the store as a placeholder; a `REDACT` context row referencing
  its msgid is stored next to it (reply index parent → child), and replays splice that row in
  after the message. Context rows do not count towards the requested limit.
- Clients receive a `REDACT` notification for messages already delivered. It carries the
  REDACT event's own `msgid` and `@time`, the same pair its stored row replays with (one event,
  one msgid, one time). Before W5 Task 4 the live `REDACT` carried no tags at all. Only the
  requester's own echo carries the REDACT command's `label`. Another member's line never joins
  a batch that member has open, such as a paused `LIST`'s.
- A repeat `REDACT` of an already-redacted msgid is an idempotent success: the requester gets
  the `REDACT` echo (with `echo-message`), nothing is stored again, and nothing is repeated to
  the channel or the network. The echo carries the first REDACT event's `msgid` and `@time`
  (the stored REDACT row's, or the one a storage server returned with the message). The spec
  defines `UNKNOWN_MSGID` as "does not exist or is too old" and is silent on repeats; the
  placeholder still exists, so a FAIL would be wrong.
- On a local miss, a repeat is recognised by the REDACT child the storage server returns with
  the message. An older storage server returns no children; then a REDACT row in the
  requester's own store still counts, and that echo carries no `msgid` (the store says only
  that one exists). On a local miss that row is a tombstone: the first REDACT reached this
  store while it did not hold the message. With an older storage server and no such row, the
  repeat is not recognised: it is shown and relayed again, and every store skips the row it
  already holds.
- A repeat arriving over the network (two servers or two users redacting the same message) is
  shown to local members and relayed, but stores no second context row.

## Applying a redaction from elsewhere

A REDACT reaches a store from elsewhere in three ways: a peer's live `RD`, a row of the
redaction catch-up (below), and a write-forward from a server with no store (`CH W` type `R`).
Each is judged the same way (`rdx_row_decide`, `ircd/redact_index.c`, gated by CMocka):

| The store... | Stored | Shown to local members |
|---|---|---|
| holds the message, no REDACT row yet | the REDACT row, under the event's own msgid and time | yes |
| does not hold the message, no REDACT row yet (an orphan) | the REDACT row, as a **tombstone** (not in a `+P` channel) | live `RD`: yes; catch-up: no |
| already has a REDACT row for the message (applied or tombstone) | nothing (no second row) | live `RD`: yes; catch-up: no |
| could not read its store | nothing (logged) | live `RD`: yes; catch-up: no, and the round keeps its watermark |

- **An orphan is kept as a tombstone** (user decision 2026-11-08, superseding the 2026-10-24
  rule that stored nothing for it). The REDACT row annotates the message's msgid through the
  reply index even though the message is not here. If the message is stored here later, the
  tombstone hides it. That can happen:
  - A server with no store relays a message it received from its uplink and write-forwards it
    back to that uplink. A REDACT through the uplink can reach it before that `CH W`.
  - A future backfill, import or replay would also store rows late.

  The catch-up shows a tombstone to no client, because no member here saw its message. A page
  that reads the store shows the tombstone's `REDACT` line, as it did before W5 Task 5. A
  tombstone is also in the catch-up index, so a peer that holds the message applies it from
  here. The log counts it as "tombstone", not "applied".
- **Live delivery is unchanged.** A peer's live `RD` is shown to the channel's local members
  whatever the store decided, because a member may hold the message from a federated page this
  store never saw. A write-forward shows nothing: its server shows and relays the REDACT itself.
- **The write-forward goes ahead of the relay, as a best effort.** A server with no store sends
  its write-forward (`CH W`/`CH WB`) to the store before relaying the message itself, so a store
  downstream of it holds the message before relaying it toward a redactor. This is not an
  invariant: a relayed message reaches its store after passing it, as above. The tombstone is
  what keeps the message redacted.

## Redaction catch-up

Every store keeps a time-ordered index of the REDACT rows it holds (`redact_index`). When a
storage peer's burst ends (its END_OF_BURST, after a relink or at first sight), this server asks
that peer for every redaction since its watermark, less a 60 s slack (`CH Q * D`), up to 200
rows per round. Each row is judged as above: a row whose message this store holds and has not
redacted is stored and shown to the local members; an orphan is stored as a tombstone and
reaches no client; a redaction applied or tombstoned already (live, or by an earlier round) is
neither stored nor shown again. A row for a channel that does not exist here (empty
network-wide since) is skipped and counted.

The watermark is the time before which this store holds every redaction its peers had
(`rdx_watermark_decide`, CMocka):

- A round that was cut (a timeout, a `CH E U`, or a row the store could not read) keeps it.
- A truncated round (more rows exist) continues from its newest row for up to 8 rounds. Each
  continuation first moves the watermark to that row. A round still truncated after the 8th
  leaves the watermark at its newest row, never past rows it did not fetch, and the next
  catch-up asks for the rest. Before W5 Task 5 it jumped to the round's start, past them.
- A complete round sets it to when the round was asked.

Each round logs one line at `LS_SYSTEM`/`NOTICE`:
`REDACT catch-up from <server> (round N): applied N, skipped N applied, N tombstone[, N +P
skipped][, N for a channel not here]; <watermark kept | more -> round N | ... watermark at the
newest row T | watermark T>`. An orphan in a `+P` channel stores no tombstone and is counted as
"+P skipped". A REDACT of a message the store does hold is stored even in `+P`, because it
redacts a row kept from before `+P` was set.

**Asked again while the store stays linked (W5 Push F).** SEARCH (which reads the local store),
a page's context-redaction lookup and the bouncer catch-up all trust this store to hold every
REDACT, so a catch-up that did not get everything does not wait for the store's next relink
(which could be weeks) -- as it used to:

- a round that keeps the watermark (cut, a row not read, truncated with no row), a first round
  that found no free federation request slot, and a continuation round that could not start
  are asked again after 30 s, then 60, 120 ... up to 10 minutes;
- a catch-up that stopped after the 8th round with more left is asked again after 30 s;
- a complete round resets the interval; a fresh (re)advertisement kicks a catch-up at once and
  drops a pending retry; the store leaving drops it too (its next advertisement kicks).

Only while the store is linked, advertises storage and has finished its burst. No request slot
is reserved for the catch-up: the retry covers a miss. The `LS_SYSTEM`/`NOTICE` lines:
`REDACT catch-up from <server> (round N): no free request slot` (it used to be silent),
`REDACT catch-up from <server>: <reason>; asking again in N s while it stays linked`, and
`REDACT catch-up from <server>: asking again (after N s)`. A store whose catch-up can never
complete (a row it can never read: store corruption) is asked every 10 minutes.

## Client Capability

Clients must negotiate `draft/message-redaction` to receive redaction notifications:

```
CAP REQ :draft/message-redaction
```

Clients without this capability won't see redaction events.

## Example Flow

1. User sends message:
   ```
   :nick!user@host PRIVMSG #channel :Hello @msgid=AB123-456
   ```

2. User redacts:
   ```
   REDACT #channel AB123-456 :Typo
   ```

3. Server broadcasts (the tags are the REDACT event's own msgid and time):
   ```
   @msgid=AB124-789;time=2026-11-08T02:30:09.901Z :nick!user@host REDACT #channel AB123-456 :Typo
   ```

---

*Part of the Nefarious IRCd IRCv3.2+ upgrade project.*
