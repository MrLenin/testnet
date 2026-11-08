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

The requester must be a member of the channel.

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
- Otherwise the server shows the REDACT to its own members and relays it to the network. It
  stores no REDACT row itself, because it does not hold the message the row would annotate.
  Each storage server that holds the message stores the row when the relayed REDACT reaches it
  (see "Applying a redaction from elsewhere" below).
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
  that one exists). Such a row is rare: since W5 Task 5 a store keeps a REDACT row only beside
  its message, so on a local miss it is one stored before that change, one stored by this
  server's own REDACT on a store read error, or one that outlived its message in the trim.
  With an older storage server and no such row, the repeat is not recognised: it is shown and
  relayed again, and every store skips the row it already holds.
- A repeat arriving over the network (two servers or two users redacting the same message) is
  shown to local members and relayed, but stores no second context row.

## Applying a redaction from elsewhere

A REDACT reaches a store from elsewhere in three ways: a peer's live `RD`, a row of the
redaction catch-up (below), and a write-forward from a server with no store (`CH W` type `R`).
Each is judged the same way (`rdx_row_decide`, `ircd/redact_index.c`, gated by CMocka):

| The store... | Stored | Shown to local members |
|---|---|---|
| holds the message, no REDACT row yet | the REDACT row, under the event's own msgid and time | yes |
| holds the message, already redacted | nothing (no second row) | live `RD`: yes; catch-up: no |
| does not hold the message (an orphan) | nothing | live `RD`: yes; catch-up: no |
| could not read its store | nothing (logged) | live `RD`: yes; catch-up: no, and the round keeps its watermark |

- **Orphans are not stored** (user ruling 2026-10-24). A message reaches only the servers with
  a member in the channel, so most REDACTs on the network name a message most stores never
  held. A REDACT row there would annotate nothing, and a page would show a REDACT line for a
  message it never showed. The store that holds the message has its own row. A page on a
  server that holds neither shows the redaction through federation (the holder returns both
  rows).
- **Live delivery is unchanged.** A peer's live `RD` is shown to the channel's local members
  whatever the store decided, because a member may hold the message from a federated page this
  store never saw. A write-forward shows nothing: its server shows and relays the REDACT itself.
- **Why skipping an orphan loses nothing:** every path that stores a channel message stores it
  before any REDACT of that message can reach the store.
  - A relayed message is stored while the server processes its own relay line, before relaying
    it on. A REDACT caused by it travels the same tree links after it, and each link is FIFO.
  - A server with no store sends its write-forward (`CH W`/`CH WB`) to the store **ahead of**
    the message's relay. The store therefore holds the message before it relays the message
    toward any user who could redact it. (Before W5 Task 5 the write-forward went after the
    relay, and a REDACT could overtake it.)
  - Federated chathistory replies are never stored. A bursting or burst-gated link drops lines;
    it never reorders them, and a dropped REDACT is applied by the next catch-up.
  - A future path that stores message rows later (a backfill, an import, a replay) must
    re-apply the redactions after it, or it brings back what was redacted.

## Redaction catch-up

Every store keeps a time-ordered index of the REDACT rows it holds (`redact_index`). When a
storage peer's burst ends (its END_OF_BURST, after a relink or at first sight), this server asks
that peer for every redaction since its watermark, less a 60 s slack (`CH Q * D`), up to 200
rows per round. Each row is judged as above: only a row whose message this store holds and has
not redacted is stored and shown to the local members. A redaction applied live is not shown
again, and an orphan reaches no client. A row for a channel that does not exist here (empty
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
`REDACT catch-up from <server> (round N): applied N, skipped N applied, N orphan[, N for a
channel not here]; <watermark kept | more -> round N | ... watermark at the newest row T |
watermark T>`.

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
