# Multiline Messages

Implementation of `draft/multiline` IRCv3 extension in Nefarious IRCd.

## Overview

Multiline messages allow sending multiple lines as a single atomic unit using the BATCH mechanism. This enables proper multi-line pastes, code blocks, and formatted text. A batch's lines are not fake-lagged one by one: the batch is priced and judged once, at its close, by the multiline meter (see "The meter").

## Architecture

```
Client ─► BATCH +id draft/multiline #channel
       ─► @batch=id PRIVMSG #channel :Line 1
       ─► @batch=id PRIVMSG #channel :Line 2
       ─► BATCH -id
                │
                ▼
        ┌───────────────┐
        │   Nefarious   │
        │ - Accumulate  │
        │ - Validate    │
        │ - Meter       │
        │ - Fan out     │
        └───────┬───────┘
                │
    ┌───────────┼───────────┐
    ▼           ▼           ▼
Draft ML    Legacy      S2S ML
Clients     Clients     Servers
(batch)     (fallback)  (token)
```

## Feature Flags

### Core Configuration

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CAP_draft_multiline` | TRUE | Enable `draft/multiline` capability (usable together with `batch`) |
| `FEAT_MULTILINE_MAX_BYTES` | 16384 | The draft's `max-bytes`: the text of a batch's lines, plus one byte per line feed that joins two lines |
| `FEAT_MULTILINE_MAX_LINES` | 100 | The draft's `max-lines`: lines in one batch |

### Flood Protection

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_MULTILINE_METER_WINDOW` | 360 | Seconds of multiline debt the meter allows (0 = meter off); see "The meter" |
| `FEAT_MULTILINE_COOLDOWN_DISCOUNT` | 50 | Obsolete: accepted and ignored (the cooldown is gone) |
| `FEAT_BATCH_RATE_LIMIT` | 10 | Client batch openings (multiline and metadata alike) per minute per connection (0 = no limit); see "Openings" |
| `FEAT_CLIENT_BATCH_TIMEOUT` | 30 | Seconds a batch may stay open (then `FAIL BATCH TIMEOUT`), and seconds the lines behind a batch that stopped before its `BATCH -` (failed at a member or at a line that is not part of it, timed out, replaced, refused at its opening) are dropped quietly (its tail). Below 1 acts as 1: there is no 0 and no "never". One second is a floor, not a recommended value; realistically the setting should not be less than 5 s (the remaining lines of a batch refused at its opening keep their Excess Flood room only this long) |

### Legacy Fallback

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_MULTILINE_LEGACY_THRESHOLD` | 3 | Lines to trigger fallback |
| `FEAT_MULTILINE_LEGACY_MAX_LINES` | 5 | Max preview lines |
| `FEAT_MULTILINE_FALLBACK_NOTIFY` | TRUE | Notify about truncation |

## Client Protocol

### Sending Multiline

```
BATCH +batchid draft/multiline #channel
@batch=batchid PRIVMSG #channel :Line 1
@batch=batchid PRIVMSG #channel :Line 2
@batch=batchid PRIVMSG #channel :Line 3
BATCH -batchid
```

A member may carry only the `batch` and `draft/multiline-concat` tags.

### Receiving Multiline

```
:nick!user@host BATCH +batchid draft/multiline #channel
@batch=batchid :nick!user@host PRIVMSG #channel :Line 1
@batch=batchid :nick!user@host PRIVMSG #channel :Line 2
@batch=batchid :nick!user@host PRIVMSG #channel :Line 3
:nick!user@host BATCH -batchid
```

### Where a batch fails

A batch fails where its error is found, with one reply under the label of its `BATCH +` line, and nothing of it is delivered:

- **At the opening:** `FAIL BATCH RATE_LIMIT_EXCEEDED <ref>`, `FAIL BATCH INVALID_REFTAG <ref>`, or `461` for a missing parameter.
- **At the member that breaks a rule:** `MULTILINE_INVALID_TARGET <batch-target> <target>`, `MULTILINE_MAX_LINES <limit>`, `MULTILINE_MAX_BYTES <limit>`, or `MULTILINE_INVALID` (no context parameter) for a member with a tag other than `batch` and `draft/multiline-concat` (a `label` included), a member longer than a member can be (609 bytes with its line ending; see "Excess Flood"), `PRIVMSG` mixed with `NOTICE`, or `draft/multiline-concat` on a blank line.
- **At a line that is not part of it:** `MULTILINE_INVALID` (no context parameter; the description names the reference). The [client-batch](https://ircv3.net/specs/extensions/client-batch) draft: "Once a client has opened a batch, it MUST NOT send any messages that are not part of the batch, until it is closed", and a client may not send a `BATCH` command with a `batch` tag. A batch's own lines are a `PRIVMSG` or `NOTICE` tagged with its reference and its `BATCH -` without a `batch` tag; any other line taken while it is open fails it -- an untagged line of any command (`PING` and `PONG` included), a command tagged with its reference that cannot be a member (`@batch=<ref> WHOIS x`), a dead line, a `BATCH` with a `batch` tag. The line is then handled as with no batch open: an ordinary command runs, is charged its usual fake lag and answers its own label; a dead line stays dead. An opening over the batch and a `CAP` that drops the capability keep their own answer (below); any other `BATCH` or `CAP` line that leaves the batch open fails it after it is handled.
- **A server `PING` while a batch is open:** the periodic `PING` of an idle connection, and the `PING` sent every 4 s to a bouncer device whose input is held while its session has no primary (its lines wait unparsed and are parsed in order at the release), can reach a client mid-batch. Answer it after the batch's `BATCH -`. A `PONG` sent inside the open batch fails it like any other line that is not part of it, and it is an ordinary line: with more than the receive queue's normal size still behind it (twice the normal size while a device's input is held and up to 15 s after), the client is dropped with `Excess Flood` (see "Excess Flood" below).
- **At the timeout:** `FAIL BATCH TIMEOUT <ref>`.
- **When another client batch is opened over it:** `MULTILINE_INVALID`. So too when the client drops `draft/multiline` or `batch` (unlabeled when `labeled-response` goes with it), and when one of its lines is too long to read (`417`, then `MULTILINE_INVALID`).
- **At `BATCH -`**, only what can be known at the close alone: the meter's refusal (`MULTILINE_COOLDOWN <seconds>`), a batch of blank lines only (`MULTILINE_INVALID`), and the limits checked again on the whole text (`MULTILINE_MAX_BYTES` once invalid UTF-8 is replaced, `MULTILINE_MAX_LINES` once lines too long to relay are split). A batch the target refuses is answered there with what a single message would get: a numeric, or `FAIL PRIVMSG INVALID_UTF8`; a `NOTICE` batch as silently as a `NOTICE`.

A batch's failure can so arrive at any point after its `BATCH +`, and it is told once.

### Dead lines

For a client using `draft/multiline` (and, after a batch stopped, while its tail lasts), a `PRIVMSG` or `NOTICE` tagged with a reference that is not the open batch's, and a `BATCH -` that names no open batch, are **dead lines**: dropped quietly, never delivered, charged by size (see "What feeds the debt"). A label on a dead line is answered with `ACK`. `FAIL BATCH NO_ACTIVE_BATCH` and `BATCH_ID_MISMATCH` are not sent. A batch that stops before its `BATCH -` (fails at a member or at a line that is not part of it, times out, is replaced or dropped with the capability) or whose opening is refused has a tail; one refused or ended at its `BATCH -` has none (none of its lines can still arrive). The tail ends at a dead `BATCH -`, at the next `BATCH +`, after `CLIENT_BATCH_TIMEOUT` seconds, or after `MULTILINE_MAX_LINES` dead lines.

### Labels

The batch's answer (its echo, or the reply that refuses it) goes under the label of its `BATCH +`. A label on the closing `BATCH -` is answered with its own `ACK`. A label on a member fails the batch, as any tag other than `batch` and `draft/multiline-concat` does; the member's own label is answered with `ACK`.

## P10 Protocol

### ML Token (MULTILINE)

**Format**:
```
[NUMERIC] ML [+|-|c]<batchid> <target> :<text>
```

**Prefixes**:
- `+` - Start batch (first line)
- (none) - Continue batch
- `-` - End batch (last line)
- `c` - Continuation (partial line split for length)

**Examples**:
```
ABAAB ML +abc123 #channel :First line
ABAAB ML abc123 #channel :Middle line
ABAAB ML -abc123 #channel :Last line
```

## The meter

A batch is admitted or refused once, at its `BATCH -`, before anything of it is delivered; the meter never refuses an opening (`BATCH_RATE_LIMIT` does, with `RATE_LIMIT_EXCEEDED`: see "Openings"). The metadata batch (`evilnet.github.io/metadata-batch`, see `docs/features/metadata.md`) has a meter of its own that works the same way, with its own clocks and window.

- **Price**: what its lines would cost alone as ordinary commands. Per line, the class's fake-lag minimum plus the line's size as received (tags included) divided by the class's fake-lag factor, in whole seconds (`2 + bytes/120` at the defaults). A class without fake lag pays nothing. The opening `BATCH +` is an ordinary command, charged on the ordinary fake-lag clock; the closing `BATCH -` is not charged.
- **Debt**: a clock per account and per connection, draining one second per second; a batch is judged against the larger. The account is the one the client is logged in to, so a reconnect does not clear it. Per server; nothing is sent between servers.
- **Admission**: when there is no debt, or debt + price is within `MULTILINE_METER_WINDOW` (a batch dearer than the window still goes when there is no debt). Its price is then added to both clocks.
- **Refusal**: the whole batch, `FAIL BATCH MULTILINE_COOLDOWN <seconds>` under the batch's label. Nothing is delivered. `<seconds>` is the wait after which that same batch would be admitted, the refusal's own charge (below) included.
- **The longest wait** a refusal can name is the price of the dearest batch that can be admitted: `max-lines` members of the largest size a member may have (607 bytes; a longer one fails its batch), 100 × (2 + 607/120) = 100 × 7 = **700 s** at the defaults. No refusal names more unless the server's clock stepped back. The upper bound the code holds a clock to is one maximum batch's price on the wire, `max-lines × lag minimum + room / lag factor + max-lines`, or the window if that is larger: 100 × 2 + 61 263 / 120 + 100 = 810 s at the defaults (the room is the Excess Flood room below).

### What feeds the debt

This is the one place that says it; the metadata batch's documents refer here.

- **A delivered batch** adds its full price to the account's clock and to the connection's clock.
- **Input that is thrown away** adds its size to the connection's meter clock only, never the account's: the members of a batch that failed, timed out, was replaced or dropped with the capability, or was refused (by the meter or by its target), and every dead line. Each such line costs its size divided by the fake-lag factor, at least 1 second (1 to 5 s for a line of up to 607 bytes at the defaults). That clock is moved no further than one window ahead. A batch the meter refuses is charged this way first, then the wait is computed, so the seconds it names include that charge.
- **Past one window of thrown-away input** it becomes ordinary fake lag. A second clock per connection counts thrown-away input alone; once it is one window ahead, what is thrown away beyond that is charged on the ordinary fake-lag clock at its ordinary price (a dead line whole; a batch the share of its members' price that did not fit), and the client is lagged and, in the end, dropped for Excess Flood like any flooder. Delivered batches never count toward that point. With the meter off (window 0), all of it goes on the ordinary clock.
- **Only the meter sends a cooldown** (`MULTILINE_COOLDOWN <wait>`, and the metadata batch's `METADATA_BATCH_COOLDOWN <wait>`), at `BATCH -`, when there is debt and debt plus the batch's price is over the window.

### Openings

`BATCH_RATE_LIMIT` is a separate thing: the client batches, multiline and metadata alike, one connection may open a minute. An opening past it is refused at its `BATCH +` with `FAIL BATCH RATE_LIMIT_EXCEEDED <ref>`, which names no wait, and the lines tagged with its reference are dead lines. An opening is counted once its type is known and its reference is valid, whatever becomes of it afterwards (refused for its target, refused by the meter at its close), so the limit bounds how many batches a minute can be read and thrown away. An invalid reference, an unknown type, an empty reference (`461`), and an opening past the limit are not counted; an opening with no target is counted, then answered `461`.

### Excess Flood: room for one batch in flight

The receive queue's normal size (the class's `recvq`, or `CLIENT_FLOOD`, plus one message of the largest size: 9 727 bytes at the defaults) is checked when input is read, before it is parsed. While a multiline batch is in flight (open, its `BATCH +` waiting in the queue, or its tail live: a batch stopped before its `BATCH -` and its lines may still be arriving) for a registered client using `draft/multiline`, the queue may also hold one batch as large as `MULTILINE_MAX_LINES` allows on the wire: `max-lines × 609 + 363` bytes, 61 263 at the defaults (609 = the 512-byte body with `@batch=<64-byte reference>;draft/multiline-concat ` and CR LF; 363 = the longest untagged opening line with a 200-byte target, and the closing line). A batch refused or ended at its `BATCH -` starts no tail. The room is for **one** batch: a client that sends several full batches at once, or while it is lagged, can still be dropped with `Excess Flood`. For a client that may send both kinds, whichever kind is in flight the room is the larger of the two kinds' rooms (a batch of the other kind may follow it), never their sum: a client that keeps what it has sent within one batch of the largest size it may send stays within it. With no batch in flight the normal size applies, whatever capabilities are negotiated. The room holds the batch, not ordinary lines queued behind it: each line is judged again as it is taken from the queue, and a line taken while a batch is in flight (open, or its tail live; a `BATCH +` still waiting does not count) that is ordinary -- not one of the open batch's own lines, not a dead line, not a `BATCH` command -- is handled and, if the queue still holds more than its normal size behind it, the client is dropped with `Excess Flood`. Ordinary lines within the normal size ahead of a batch's `BATCH +`, and lines after a batch that was delivered or that failed and whose `BATCH -` was read (which ends its tail), are held to the normal size only, as before. A batch that failed before its `BATCH -` stays in flight (its tail) until that `BATCH -` is read, `max-lines` of its dead lines have been read, another `BATCH +` is read, or `CLIENT_BATCH_TIMEOUT` seconds have passed. So a client that reads a `FAIL BATCH` for a batch whose `BATCH -` it has not sent yet stops sending the batch's lines and sends that `BATCH -` before any other line (it is dropped quietly): an ordinary line read before it, one sent ahead of a new batch for example, with more than the normal size queued behind it drops the client. A batch left open keeps the room at most twice `CLIENT_BATCH_TIMEOUT` plus the period of the check that notices the timeout (the timeout starts a tail).

### Examples

At the defaults (class fake lag 2 and 120, window 360, `max-bytes` 16 384, `max-lines` 100):

- **A paste of 40 lines of 400 bytes.** Each line is sent as `@batch=p1 PRIVMSG #chan :<400 bytes>`, 10 + 15 + 400 = 425 bytes, and costs 2 + 425/120 = 2 + 3 = 5 s; the batch costs 40 × 5 = **200 s**. Its text is 40 × 400 + 39 line feeds = 16 039 bytes, within `max-bytes`. On an empty meter it is admitted, and both clocks stand 200 s ahead.
- **The same paste sent again at once** is refused: 200 + 200 = 400 is over 360. Its 40 members are charged by size, 40 × max(1, 425/120) = 40 × 3 = 120 s, which takes the connection's clock from 200 to 320; the `FAIL` names 320 + 200 − 360 = **160** seconds. Sent then, it fits: the connection's debt is 160, the account's 40, and 160 + 200 = 360.
- **Had the client sent the second paste 40 seconds after the first**, it would have been admitted with no refusal: both clocks stand 160 s ahead, and 160 + 200 = 360.

## Legacy Fallback

For clients without `draft/multiline`:

1. **Below threshold**: Send all lines normally
2. **Above threshold**: Send preview + notice

**Preview** (threshold=3, max_lines=5):
```
:nick!user@host PRIVMSG #channel :Line 1
:nick!user@host PRIVMSG #channel :Line 2
:nick!user@host PRIVMSG #channel :Line 3
:nick!user@host PRIVMSG #channel :[...]
:nick!user@host PRIVMSG #channel :Line 10 (last)
```

**Notice** (if FALLBACK_NOTIFY=TRUE):
```
:server NOTICE nick :Message truncated (10 lines, only 5 shown). Upgrade your client for full multiline support.
```

## Echo

With `echo-message`, the batch's echo to its sender is sent only when it fits the sender's remaining send queue.

## Storage

Delivered batches are stored with channel history (`ircd/ml_content.c`); see `FEATURE_FLAGS_CONFIG.md`, "Multiline Storage".

## Capability Advertisement

```
draft/multiline=max-bytes=16384,max-lines=100
```

## Example Configuration

```
features {
    "CAP_draft_multiline" = "TRUE";
    "MULTILINE_MAX_BYTES" = "16384";
    "MULTILINE_MAX_LINES" = "100";
    "MULTILINE_METER_WINDOW" = "360";
    "BATCH_RATE_LIMIT" = "10";
    "CLIENT_BATCH_TIMEOUT" = "30";
    "MULTILINE_LEGACY_THRESHOLD" = "3";
    "MULTILINE_LEGACY_MAX_LINES" = "5";
    "MULTILINE_FALLBACK_NOTIFY" = "TRUE";
};
```

---

*Part of the Nefarious IRCd IRCv3.2+ upgrade project.*
