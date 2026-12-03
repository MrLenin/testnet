# Multiline Messages

Implementation of `draft/multiline` IRCv3 extension in Nefarious IRCd.

## Overview

Multiline messages allow sending multiple lines as a single atomic unit using the BATCH mechanism. This enables proper multi-line pastes, code blocks, and formatted text without flood protection interference.

## Architecture

```
Client ─► BATCH +id multiline #channel
       ─► @batch=id PRIVMSG #channel :Line 1
       ─► @batch=id PRIVMSG #channel :Line 2
       ─► BATCH -id
                │
                ▼
        ┌───────────────┐
        │   Nefarious   │
        │ - Accumulate  │
        │ - Validate    │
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
| `FEAT_CAP_multiline` | TRUE | Enable `draft/multiline` capability |
| `FEAT_MULTILINE_MAX_BYTES` | 4096 | Max total bytes in batch |
| `FEAT_MULTILINE_MAX_LINES` | 24 | Max lines in batch |

### Flood Protection

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_MULTILINE_METER_WINDOW` | 360 | Seconds of multiline debt the meter allows (0 = meter off); see "The meter" |
| `FEAT_MULTILINE_COOLDOWN_DISCOUNT` | 50 | Obsolete: accepted and ignored (the cooldown is gone) |
| `FEAT_BATCH_RATE_LIMIT` | 10 | Max batch openings/minute per connection (0 = disabled) |
| `FEAT_CLIENT_BATCH_TIMEOUT` | 30 | Seconds an incomplete batch may stay open (then `FAIL BATCH TIMEOUT`), and the lines behind a refused or failed batch are dropped quietly. Below 1 acts as 1: there is no "never"; the floor only keeps a batch from staying open forever and is not a recommended value; under 5 s is not sensible (a refused batch's remaining lines keep their Excess Flood room only this long) |

### Echo Protection

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_MULTILINE_ECHO_PROTECT` | TRUE | Prevent echo amplification |
| `FEAT_MULTILINE_ECHO_MAX_FACTOR` | 2 | Max output/input ratio |

### Legacy Fallback

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_MULTILINE_LEGACY_THRESHOLD` | 3 | Lines to trigger fallback |
| `FEAT_MULTILINE_LEGACY_MAX_LINES` | 5 | Max preview lines |
| `FEAT_MULTILINE_FALLBACK_NOTIFY` | TRUE | Notify about truncation |

### S2S Storage

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_MULTILINE_STORAGE_ENABLED` | FALSE | Store batches for replay |
| `FEAT_MULTILINE_STORAGE_TTL` | 3600 | Storage duration (seconds) |
| `FEAT_MULTILINE_STORAGE_MAX` | 10000 | Max stored batches |

## Client Protocol

### Sending Multiline

```
BATCH +batchid multiline #channel
@batch=batchid PRIVMSG #channel :Line 1
@batch=batchid PRIVMSG #channel :Line 2
@batch=batchid PRIVMSG #channel :Line 3
BATCH -batchid
```

### Receiving Multiline

```
:nick!user@host BATCH +batchid multiline #channel
@batch=batchid :nick!user@host PRIVMSG #channel :Line 1
@batch=batchid :nick!user@host PRIVMSG #channel :Line 2
@batch=batchid :nick!user@host PRIVMSG #channel :Line 3
:nick!user@host BATCH -batchid
```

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

A batch is admitted or refused once, at its `BATCH -`, before anything of
it is delivered; there is no refusal for rate at `BATCH +`.

- **Price**: what its lines would cost alone as ordinary commands. Per
  line, the class's fake-lag minimum plus the line's size as received (tags
  included) divided by the class's fake-lag factor, in whole seconds
  (`2 + bytes/120` at the defaults). A class without fake lag pays nothing.
- **Debt**: a clock per account and per connection, draining one second
  per second; a batch is judged against the larger. The account is the
  logged-in account (the SASL account before registration), so a reconnect
  does not clear it.
- **Admission**: when there is no debt, or debt + price is within
  `MULTILINE_METER_WINDOW` (a batch dearer than the window still goes when
  there is no debt). Its price is then added to both clocks.
- **Refusal**: the whole batch, `FAIL BATCH MULTILINE_COOLDOWN <seconds>`
  under the batch's label, `<seconds>` being the wait after which that same
  batch would be admitted. Nothing is delivered and nothing is charged.
- A batch the target refuses (no such channel, `+m`, a ban, ...) is not
  charged. Per server; nothing is sent between servers.

**Example** (default class, window 360): a 10-line batch of 100-byte lines
costs 20 s; with 350 s of debt it is refused with a wait of 10.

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

## Echo Protection

Prevents clients from causing echo amplification:

1. Track input bytes during batch
2. Track output bytes on echo-message
3. If `output > input * ECHO_MAX_FACTOR`, truncate

This prevents a small batch from exploding into a huge echo.

## S2S Storage

When `STORAGE_ENABLED=TRUE`:
- Batches stored in memory for TTL duration
- Late-linking servers can request batch replay
- Used for chathistory multiline reconstruction

## Capability Advertisement

```
draft/multiline=max-bytes=4096,max-lines=24
```

## Example Configuration

```
features {
    "CAP_multiline" = "TRUE";
    "MULTILINE_MAX_BYTES" = "4096";
    "MULTILINE_MAX_LINES" = "24";
    "MULTILINE_METER_WINDOW" = "360";
    "MULTILINE_ECHO_PROTECT" = "TRUE";
    "MULTILINE_LEGACY_THRESHOLD" = "3";
    "MULTILINE_LEGACY_MAX_LINES" = "5";
    "MULTILINE_FALLBACK_NOTIFY" = "TRUE";
};
```

---

*Part of the Nefarious IRCd IRCv3.2+ upgrade project.*
