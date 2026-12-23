# P10 Protocol Reference

## Document Purpose

This document provides a comprehensive reference for the P10 server-to-server protocol as implemented in Nefarious IRCd, including all extensions added during the IRCv3.2+ upgrade project (December 2024).

**Target Audience**: IRC server developers, services developers, and anyone working with P10 protocol implementation.

---

## Table of Contents

1. [Protocol Overview](#protocol-overview)
2. [IP Address Encoding](#ip-address-encoding)
3. [Message Format](#message-format)
4. [Numeric System](#numeric-system)
5. [Token Reference](#token-reference)
6. [New IRCv3 Extensions](#new-ircv3-extensions)
7. [SASL Protocol](#sasl-protocol)
8. [Message Tags](#message-tags)
9. [Backward Compatibility](#backward-compatibility)
10. [Quick Reference](#quick-reference)
11. [Implementation Files Reference](#implementation-files-reference)
12. [Document History](#document-history)

---

## Protocol Overview

P10 is the server-to-server protocol used by Undernet-derived IRC servers including Nefarious IRCd. It uses numeric identifiers for servers and users, and short tokens for commands to minimize bandwidth.

### Key Characteristics

- **Numeric-based**: Servers and users identified by short alphanumeric codes
- **Token-based**: Commands use 1-2 character tokens (e.g., `P` for PRIVMSG)
- **Stateful**: Maintains network state including users, channels, modes
- **Burst model**: New server connections receive full network state

### Server Numerics

- 2-character base64 string (64 possible values per character)
- Examples: `AB`, `Az`, `00`
- Range: 0-4095 servers possible

### User Numerics

- 3-character base64 string appended to server numeric
- Full format: `ABAAB` (server `AB`, user `AAB`)
- Each server can have up to 262,144 users

### Base64 Alphabet

```
ABCDEFGHIJKLMNOPQRSTUVWXYZ
abcdefghijklmnopqrstuvwxyz
0123456789[]
```

Index values: A=0, B=1, ..., Z=25, a=26, ..., z=51, 0=52, ..., 9=61, [=62, ]=63

---

## IP Address Encoding

P10 encodes IP addresses in a compact base64 format for the N (NICK) command's B64IP field.

### Base64 IP Alphabet

Same as the standard P10 base64 alphabet:
```
ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789[]
```

### IPv4 Encoding

IPv4 addresses are encoded as **6 base64 characters** (36 bits, using only 32).

**Encoding Algorithm**:
```
1. Convert IPv4 to 32-bit integer (network byte order)
2. Encode as 6 base64 characters (most significant first)
3. Only the lower 32 bits are used; upper 4 bits are zero
```

**Example**: `192.0.2.1`
```
Integer: 3221225985 (0xC0000201)
Base64:  AAAAAA → ... → encoded value
```

**Storage**: IPv4 addresses are internally stored as IPv4-mapped IPv6 addresses (`::ffff:x.x.x.x`).

### IPv6 Encoding

IPv6 addresses use a variable-length encoding with optional compression.

**Word Encoding**:
- Each 16-bit word is encoded as **3 base64 characters** (18 bits capacity)
- First character uses only lower 4 bits (upper 2 bits ignored)
- Full words: `[4-bit][6-bit][6-bit]` = 16 bits within 18-bit capacity

**Compression Marker**: The underscore `_` character represents one or more consecutive zero 16-bit words, similar to `::` in IPv6 text notation.

**Encoding Rules**:
1. Find the longest run of consecutive zero words
2. Replace that run with a single `_` character
3. Encode remaining non-zero words as 3 base64 characters each
4. `_` can appear at start, middle, or end of the encoded string

**Decoding Algorithm**:
```python
# Pseudo-code for decoding
def decode_b64_ip(encoded):
    if len(encoded) == 6:
        # IPv4: decode 6 chars to 32-bit int
        # Return as IPv4-mapped: ::ffff:x.x.x.x

    # IPv6: split on '_' if present
    if '_' in encoded:
        left, right = split on '_'
        left_words = decode each 3-char group
        right_words = decode each 3-char group
        zero_count = 8 - len(left_words) - len(right_words)
        words = left_words + [0] * zero_count + right_words
    else:
        words = decode all 3-char groups (must be 8 words)

    return IPv6 from words
```

### Examples

| IP Address | Base64 Encoded | Notes |
|------------|----------------|-------|
| `0.0.0.0` | `AAAAAA` | IPv4 all zeros (6 chars) |
| `::` | `_` | IPv6 all zeros (compression only) |
| `::` | `AAA_AAA` | IPv6 all zeros (explicit zero words) |
| `1000::1000` | `BAA_BAA` | IPv6 with compression |
| `1000:1000:1000:1000:1000:1000:1000:1000` | `BAABAABAABAABAABAABAABAA` | Full IPv6 (24 chars, 8 words) |
| `::1` | `_AAB` | IPv6 loopback (7 zero words compressed) |

**Verified Decoding** (from Jobe's Python tests):
```
p10_b64toip('_')        → :: (all zeros)
p10_b64toip('AAA_AAA')  → :: (all zeros - explicit form)
p10_b64toip('BAA_BAA')  → 1000::1000
p10_b64toip('BAABAABAABAABAABAABAABAA') → 1000:1000:1000:1000:1000:1000:1000:1000
```

### Word Value Mapping

Each 3-character group decodes to a 16-bit word:

```
Characters: [C1][C2][C3]
Bits:       [4-bit][6-bit][6-bit] = 16 bits (2 upper bits of C1 ignored)

Value = ((val(C1) & 0x0F) << 12) | (val(C2) << 6) | val(C3)
```

Where `val(c)` returns 0-63 based on the base64 alphabet position.

Note: 3 chars × 6 bits = 18 bits available, but only 16 bits are used for the word value. The upper 2 bits of the first character are ignored during decoding.

### Implementation Notes

- **6-character encoding always indicates IPv4** (stored as IPv4-mapped IPv6)
- **Presence of `_` indicates IPv6 compression** was used
- **Exactly 8 words must result** after decoding (IPv6 = 128 bits = 8 × 16-bit words)
- **Leading zeros in words are not special** - each word is always 3 characters unless compressed to `_`
- **Only one `_` can appear** (like `::` in IPv6 - only one compression allowed)

### Reference Implementation

See Jobe's Python reference: https://jobe.users.mdbnet.net/p10b64ipv6decode.txt

---

## Message Format

### Standard Format

```
[ORIGIN] [TOKEN] [PARAMETERS] :[TRAILING]
```

- **ORIGIN**: Server or user numeric
- **TOKEN**: 1-2 character command identifier
- **PARAMETERS**: Space-separated arguments
- **TRAILING**: Final parameter (may contain spaces), prefixed with `:`

### With Message Tags (IRCv3 Extension)

```
@tag1=value;tag2;+clienttag [ORIGIN] [TOKEN] [PARAMETERS] :[TRAILING]
```

Tags are optional and appear at the start of the line, prefixed with `@`.

#### Compact tag region between fork servers

Toward an IRCv3-aware link (SERVER flag `v`) with `P10_MESSAGE_TAGS` on, fork servers send one compact region instead (`format_s2s_tags_with_client`, send.c; parsed in `parse_server`, parse.c). Legacy links never get it.

```
@A<time_7><msgid_14>[,S<sessid>[,H<mark>]][,M<flag><batchref>][,F<msgid>][,P[<status>]][,C<client-tags>] <line>
```

| Segment | Meaning |
|---|---|
| `A` | version; the event's time (7 base64) and msgid (14) |
| `,S` / `,H` | bouncer session id of the line's client / its hold mark (beside `,S` only) |
| `,M` | multiline framing on `ML` lines: flag (`+` `c` `-` `.`) + batch reference |
| `,F` | multiline fallback mark on a `P`/`O` line (since 253218e0): one of the single-line fallback lines (preview lines and the `[N more lines]` NOTICE) that an ORIGINATING server sent for multiline message `<msgid>`, which it stored whole. A server the line only passes through does not store it and does not forward it to the target's aliases (the origin serves each device itself); it re-arms `,F` toward its next fork hop. The target's own server stores it as usual. Server-to-server only; a client cannot set it. |
| `,P` | status-message PRIVMSG mark on a `WC`/`WH`/`WV` line (#226): the line is a `PRIVMSG @#chan` / `%#chan` / `+#chan`, not a `NOTICE`. No data (a `,P` with data is a later version's and is skipped). The line itself is unchanged -- its text still starts with the `@ ` / `% ` / `+ ` lead the wall commands add -- so a legacy server, which never gets the tag region, and a fork server that does not know `,P`, deliver it as today's `NOTICE @#chan :@ <text>`. A server that reads `,P` delivers `:<nick!user@host> PRIVMSG @#chan :<text>` to its own members with that status or higher, stripping exactly the two-byte lead of the line's token (`WC` `@ `, `WH` `% `, `WV` `+ `); a `,P` line whose text does not start with that lead, or has nothing after it, is delivered in the NOTICE form. It relays the line on unchanged and re-arms `,P` toward its next fork hops. Never stored in history. Server-to-server only; a client cannot set it. |
| `,P<status>` | status message between fork servers that announced `S` in their SERVER flags (`FLAG_STATUSMSG_AWARE`; nefarious2 #232, landed 2026-11-19), one byte `@`/`%`/`+`: the line is a `P` or `O` to `#chan` (no status in the target) and means a `PRIVMSG`/`NOTICE` to `<status>#chan`. Sent only to an `S` link; every other link still gets the wall line (`WC`/`WH`/`WV`, lead included, bare `,P` for a PRIVMSG), so a server that would deliver a `P #chan` to the whole channel never sees one. The receiver delivers it to members with that status or higher and relays it per link the same way. Never stored in history. |
| `,C` | client-only tags, **always last** (its value may contain commas and runs to the end of the region) |

A receiver skips a segment letter it does not know and does not relay it, so a new segment rolls out without breaking older fork servers, which simply do not act on it (an unpatched relay stores the fallback lines and drops the mark).

**`,P` across a mixed path.** A `PRIVMSG` to a status target travels as the
wall line a `NOTICE` to the same target sends, so every hop that cannot read
`,P` degrades to the NOTICE form rather than to nothing, and P10's tree means
no server receives it twice:

| path from the origin | what that server's members with the status see |
|---|---|
| origin (fork) | `PRIVMSG @#chan :<text>` (sender: echo-message echo in the same form) |
| fork -> fork (reads `,P`) | `PRIVMSG @#chan :<text>`, the origin's msgid and time, client-only tags (`,C`) |
| fork -> fork that announced `S` (#232) | `PRIVMSG @#chan :<text>` or `NOTICE @#chan :<text>` (the NOTICE without the wall lead), one msgid and time on every server, client-only tags; a NOTICE passes the channel's `+N`/`+c` checks and its sender gets an echo and labeled answer like the PRIVMSG |
| fork -> fork that does not know `,P` | `NOTICE @#chan :@ <text>` (it drops `,P` and `,C` from its own relay) |
| fork -> legacy | `NOTICE @#chan :@ <text>`; the legacy-bound line is byte-identical to a `NOTICE @#chan` relay: `<YYXXX> WC #chan :@ <text>` |
| fork -> legacy -> fork | `NOTICE @#chan :@ <text>` (the tag region is gone after the legacy hop) |
| X3 (behind legacy) | `WC` is ignored (`cmd_dummy`), as for the NOTICE |

The origin cuts the text once to fit both client forms; the NOTICE form
(`:<src> NOTICE @#chan :@ <text>`) is one byte longer and binds.

### Examples

```
# Server AB sends PING to server CD
AB G !1703334400.123456 CD

# User ABAAB sends PRIVMSG to #channel
ABAAB P #channel :Hello world

# User ABAAB sends PRIVMSG with tags
@time=2024-12-23T12:00:00.000Z;msgid=AB-1703334400-1 ABAAB P #channel :Hello
```

---

## Numeric System

### Server Registration

When servers connect, they exchange:

```
# Server introduces itself
PASS :password
SERVER servername 1 timestamp starttime numeric :description
```

### User Introduction

```
[SERVER] N nick hops timestamp ident host [+modes [mode_params...]] B64IP numeric :realname
```

Parameters are position-counted from the end:
- `-3`: Base64 IP address
- `-2`: User numeric (SSCCC format)
- `-1`: Realname/fullname

Mode parameters (when `+modes` present) appear between the modes and the final 3 parameters. **Parameter order is fixed** (regardless of mode string order):
1. `+r`: Account name (indicates user is logged in)
2. `+h`: Virtual user@host
3. `+f`: Fake host
4. `+C`: Cloaked host
5. `+c`: Cloaked IP

For example, both `+hr` and `+rh` have parameters in order: account, then vhost.

### Nick Change

```
[USER] N newnick timestamp
```

- Source is the user numeric changing their nick
- Timestamp is when the nick change occurred (Unix timestamp)
- If nick changes only in case (e.g., "Nick" → "NICK"), the existing TS is preserved

Example:
```
ABAAB N NewNick 1703334500
```

### User Introduction Examples
```
# User without modes
AB N TestUser 1 1703334400 user example.com AAAAAA ABAAB :Test User

# User with +i mode (no parameters)
AB N TestUser 1 1703334400 user example.com +i AAAAAA ABAAB :Test User

# User with +r mode (account parameter)
AB N TestUser 1 1703334400 user example.com +r TestAccount AAAAAA ABAAB :Test User

# User with +ir modes (account parameter for +r)
AB N TestUser 1 1703334400 user example.com +ir TestAccount AAAAAA ABAAB :Test User
```

### Channel Introduction

```
[SERVER] B #channel timestamp mode [limit] [key] users :%voices
```

Example:
```
AB B #test 1703334400 +nt ABAAB,ABAAC:o :%ABAAD
```

---

## Token Reference

### Complete S2S Token Reference

All tokens below have server-to-server handlers (ms_* functions in parse.c).

#### Connection & Server Management

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `PA` | PASS | S→S | Connection password |
| `S` | SERVER | Both | Server introduction |
| `SQ` | SQUIT | Both | Server disconnect |
| `Y` | ERROR | Both | Error message |
| `CO` | CONNECT | S→S | Request server connection |
| `RH` | REHASH | Both | Reload server config |
| `G` | PING | Both | Keepalive/lag check |
| `Z` | PONG | Both | Response to PING |
| `EB` | END_OF_BURST | S→S | Burst completion signal |
| `EA` | EOB_ACK | S→S | Burst acknowledgment |

#### User Management

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `N` | NICK | Both | User introduction/nick change |
| `Q` | QUIT | Both | User disconnect |
| `D` | KILL | Both | Forcibly disconnect user |
| `A` | AWAY | Both | Away status (with presence aggregation) |
| `U` | SILENCE | Both | Server-side ignore management |
| `SID` | SVSIDENT | Both | Services-issued ident change |
| `SI` | SVSINFO | Both | Services info broadcast |
| `SX` | SVSQUIT | Both | Services-issued quit |

#### Channel Management

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `B` | BURST | S→S | Channel state during burst |
| `C` | CREATE | Both | Channel creation |
| `J` | JOIN | Both | Channel join |
| `L` | PART | Both | Channel part |
| `K` | KICK | Both | Channel kick |
| `M` | MODE | Both | Mode change |
| `T` | TOPIC | Both | Topic change |
| `I` | INVITE | Both | Channel invitation |
| `DE` | DESTRUCT | Both | Channel destruction |
| `OM` | OPMODE | Both | Oper mode change (no access check) |
| `CM` | CLEARMODE | Both | Clear all channel modes |

#### Messaging

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `P` | PRIVMSG | Both | Private message |
| `O` | NOTICE | Both | Notice message |
| `WA` | WALLOPS | Both | Broadcast to opers |
| `WU` | WALLUSERS | Both | Broadcast to all users |
| `WC` | WALLCHOPS | Both | Message to channel ops |
| `WV` | WALLVOICES | Both | Message to channel voices+ |
| `WH` | WALLHOPS | Both | Message to channel halfops+ |
| `DS` | DESYNCH | Both | Desync notification |

#### Query Commands

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `H` | WHO | Both | Channel/user list query |
| `W` | WHOIS | Both | User info query |
| `X` | WHOWAS | Both | Historical user query |
| `R` | STATS | Both | Server statistics |
| `F` | INFO | Both | Server info |
| `LI` | LINKS | Both | Server links |
| `LU` | LUSERS | Both | Connection counts |
| `TR` | TRACE | Both | Route tracing |
| `AD` | ADMIN | Both | Admin info |
| `TI` | TIME | Both | Server time |
| `V` | VERSION | Both | Server version |
| `E` | NAMES | Both | Channel names list |
| `LL` | ASLL | Both | Asymmetric link latency |

#### Services Control

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `AC` | ACCOUNT | Both | Account state change (see [ACCOUNT section](#account-ac)) |
| `MK` | MARK | Both | Server marks/tags (see [MARK section](#mark-mk)) |
| `FA` | FAKE | Both | Virtual host (fakehost) change |
| `SO` | SVSNOOP | Both | Services-issued oper noop |
| `SM` | SVSMODE | Both | Services-issued mode change |
| `SN` | SVSNICK | Both | Services-issued nick change |
| `SP` | SVSPART | Both | Services-issued channel part |
| `SJ` | SVSJOIN | Both | Services-issued channel join |
| `SW` | SWHOIS | Both | Services-issued WHOIS info line |
| `JU` | JUPE | Both | Server jupe (fake server entry) |
| `XQ` | XQUERY | Both | Extension query (services RPC) |
| `XR` | XREPLY | Both | Extension reply |
| `SNO` | SNO | Both | Server notice broadcast |
| `SMO` | SMO | Both | Server message (oper broadcast) |
| `PRIVS` | PRIVS | Both | Oper privilege management |

#### Security

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `GL` | GLINE | Both | Global ban (user@host) |
| `SU` | SHUN | Both | Shun (silence ban) |
| `ZL` | ZLINE | Both | IP-based ban |
| `TS` | TEMPSHUN | Both | Temporary shun |
| `RM` | REMOVE | Both | Forced part (soft kick) |

#### Timing & Network

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `SE` | SETTIME | Both | Clock synchronization |
| `RI` | RPING | Both | Remote ping initiation |
| `RO` | RPONG | Both | Remote ping response |
| `UP` | UPING | Both | UDP ping |

#### IRCv3 Extensions

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `SR` | SETNAME | Both | Realname change |
| `TM` | TAGMSG | Both | Tag-only message |
| `BT` | BATCH | Both | Batch coordination |
| `CH` | CHATHISTORY | Both | Message history with S2S federation |
| `RD` | REDACT | Both | Message redaction |
| `RG` | REGISTER | Both | Account registration |
| `VF` | VERIFY | Both | Account verification |
| `RR` | REGREPLY | X3→Nef | Registration reply |
| `MR` | MARKREAD | Both | Read marker sync |
| `RN` | RENAME | Both | Channel rename |
| `MD` | METADATA | Both | User/channel metadata |
| `MDQ` | METADATAQUERY | Both | Metadata query to services **(stub only — handler registered, no emitter or X3-side receiver)** |
| `WP` | WEBPUSH | Both | Web push notifications |
| `ML` | MULTILINE | Both | S2S multiline batch propagation |
| `CI` | CACHEINVAL | Nef↔Nef | Keycloak webhook event relay: auth-cache purge, and since plan 4 the deduped one-relay-per-event with the event id and kind, plus the link-time catch-up (legacy peers silently ignore) |

#### Bouncer

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `BS` | BOUNCER_SESSION | Both | Bouncer session sync (see [BOUNCER_SESSION section](#bouncer_session-bs)) |
| `BX` | BOUNCER_TRANSFER | Both | Cross-server session transfer |

#### SASL

| Token | Command | Direction | Description |
|-------|---------|-----------|-------------|
| `SASL` | SASL | Both | SASL authentication (note: 4-char token, MSG and TOK identical) |

### Token Collisions (Resolved)

Two token collisions previously existed and have been fixed:

- **SETNAME**: Was `SE` (colliding with SETTIME) → reassigned to **`SR`**
- **BOUNCER_TRANSFER**: Was `BT` (colliding with BATCH) → reassigned to **`BX`**

---

## New IRCv3 Extensions

### SETNAME (SR) - Phase 12

**Purpose**: Allow users to change their realname (GECOS) mid-session.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/setname

#### P10 Format

```
[USER_NUMERIC] SR :[NEW_REALNAME]
```

#### Examples

```
# User ABAAB changes realname
ABAAB SR :New Real Name

# Maximum length: REALLEN (50 characters)
```

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| USER_NUMERIC | String(5) | 5-character user numeric |
| NEW_REALNAME | String(1-50) | New realname, truncated if too long |

#### Processing

**Sender (Nefarious)**:
1. Client sends `SETNAME :new name`
2. Validate length (max 50 chars)
3. Update `cli_info(sptr)`
4. Send `SR :[name]` to all servers
5. Notify local channel members with `setname` capability

**Receiver (Nefarious)**:
1. Parse SE command from server
2. Validate sender is not a server
3. Update `cli_info(sptr)`
4. Propagate to other servers
5. Notify local channel members

**Services (X3)**:
- Can safely ignore SE commands
- Realname changes are informational only

---

### TAGMSG (TM) - Phase 17

**Purpose**: Send messages containing only tags (no text content). Used for typing indicators, reactions, and other metadata.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/message-tags

#### P10 Format

```
[USER_NUMERIC] TM @[TAGS] [TARGET]
```

#### Examples

```
# Typing indicator to channel
ABAAB TM @+typing=active #channel

# Typing indicator to user
ABAAB TM @+typing=paused BBAAC

# Multiple tags
ABAAB TM @+typing=active;+react=thumbsup #channel
```

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| USER_NUMERIC | String(5) | 5-character sender numeric |
| @TAGS | Tag string | Client-only tags (must be prefixed with `+`) |
| TARGET | String | Channel name or user numeric |

#### Tag Format

Tags follow IRCv3 message-tags specification:
- Semicolon-separated key=value pairs
- Client-only tags MUST be prefixed with `+`
- Values are optional (e.g., `+typing` without value is valid)
- Special characters escaped per IRCv3 spec

#### Common Tags

| Tag | Values | Purpose |
|-----|--------|---------|
| `+typing` | `active`, `paused`, `done` | Typing indicator |
| `+reply` | msgid reference | Reply to specific message |
| `+react` | emoji or text | Reaction to message |

#### Processing

**Sender (Nefarious)**:
1. Client sends `@+typing=active TAGMSG #channel`
2. Extract client-only tags from message
3. Validate target exists and is accessible
4. Relay to local recipients with `message-tags` capability
5. Send `TM #channel` (client tags in the `,C` tag segment; the `@<tags>` body form only with `P10_MESSAGE_TAGS` off) toward each IRCv3-aware server link with a member of the channel behind it, once per link, deaf members skipped (`sendcmdto_channel_serv_butone_v3`, W5 Task 13). A server with no member, and every legacy link, gets nothing. A DM goes toward the target's server only, when that next hop is IRCv3-aware.

**Receiver (Nefarious)**:
1. Parse TM command (client tags from `,C`, or the `@tags` parameter)
2. Validate target (channel or user numeric)
3. Relay to local recipients with `message-tags` capability
4. Store a channel reaction only past the storage gate (W5 Task 13): a member of ours in the channel, and the `CHATHISTORY_REQUIRE_AUTH` rule; typing-only TAGMSGs are never stored
5. Propagate member-routed, as the sender does (never back toward the source)

**Services (X3)**:
- Ignores TAGMSG commands
- No action needed for typing indicators

---

### BATCH (BT) - Phase 13d

**Purpose**: Coordinate batch markers across servers for grouped events like netjoin/netsplit.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/batch

#### P10 Format

**Start Batch**:
```
[SERVER_NUMERIC] BT +[BATCH_ID] [TYPE] [PARAMS...]
```

**End Batch**:
```
[SERVER_NUMERIC] BT -[BATCH_ID]
```

#### Examples

```
# Server AB starts netjoin batch
AB BT +AB1703334400 netjoin CD irc.remote.com

# Server AB ends netjoin batch
AB BT -AB1703334400

# Netsplit batch
AB BT +AB1703334401 netsplit CD irc.remote.com
AB BT -AB1703334401
```

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| SERVER_NUMERIC | String(2) | 2-character server numeric |
| +BATCH_ID | String | Unique identifier prefixed with `+` for start |
| -BATCH_ID | String | Batch identifier prefixed with `-` for end |
| TYPE | String | Batch type (`netjoin` or `netsplit`) |
| PARAMS | String... | Type-specific parameters |

#### Batch ID Format

```
[SERVER_NUMERIC][TIMESTAMP_OR_SEQUENCE]
```

Example: `AB1703334400` (server AB, timestamp-based)

#### Batch Types

| Type | Parameters | Description |
|------|------------|-------------|
| `netjoin` | server_numeric server_name | Server reconnecting to network |
| `netsplit` | server_numeric server_name | Server disconnecting from network |

#### Processing

**Netjoin (Automatic)**:
1. Server connects with junction flag
2. `send_netjoin_batch_start()` generates batch ID
3. Batch ID stored in `struct Server->batch_id`
4. All user introductions tagged with `@batch=id` for local clients
5. On END_OF_BURST: `send_netjoin_batch_end()`

**Netsplit (Automatic)**:
1. SQUIT received
2. `send_netsplit_batch_start()` generates batch ID
3. All QUIT messages tagged with `@batch=id` for local clients
4. After processing: `send_netsplit_batch_end()`

**Services (X3)**:
- Ignores BT commands
- Batch markers are for client display only

---

### CHATHISTORY (CH) - Phase 23

**Purpose**: Query message history for playback to clients, with S2S federation for distributed access.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/chathistory

> **Future work — tag-driven wire form**: The S2S CH subcmds documented below (L / B / A / R / W / T / X / Q / E and the Z compression flag) were designed before S2S message tags were available in P10. They cram msgid / timestamp / batch-id / compression-sentinel into the fixed-512b body, leaving less room for actual payload. Now that tag bytes don't count against the body cap, those fields are candidates to migrate into **compact single-letter tags** (same convention as the HLC msgid's `@A` form — no vendor prefixes). Since CHATHISTORY is a fork-exclusive IRCv3 extension (evilnet/nefarious2 upstream doesn't implement it at all, so every CH-speaking peer is a Nefarious fork build we control), the migration is just rewrite the wire format in place — no parallel scheme, no dual-emit, no fallback path. Guiding principle: minimal wire. Design captured in `.claude/para/projects/chathistory-s2s-tag-migration.md` and the `project_chathistory_s2s_tag_migration` memory entry. Not currently in flight; the compact body form below is what's on the wire today.

#### Architecture

Chathistory uses a **federated query** model:
- Each storage server stores the channel messages it receives in local RocksDB. P10 relays a channel message -- PRIVMSG/NOTICE, TAGMSG and multiline alike (W5 Task 13) -- only toward links with members behind them, so a server holds a channel's messages only for the windows in which it had a local member there (its *receive windows*, recorded per channel; W5 Task 9) -- not all of them. Channel events reach every server, but every channel row passes one storage gate (`channel_store_wanted`): made here, or a local member in the channel then; AND the channel's own storage rule (`channel_store_open`: not `+P`, and with `CHATHISTORY_REQUIRE_AUTH` on an authenticated member or `+H`). A window is open only while a local member is there AND `channel_store_open` holds (Task 13 R43), re-decided whenever an input changes (the authenticated-member count crossing 0, `±H`, `±P`, the feature), with the 30 s slack on both edges. The gate's member predicate (non-zombie `MyConnect`) is never narrower than the window's, and both read `channel_store_open`, so a server stores every row inside its open windows -- including a row that crossed one of those changes from another server, which the slack keeps outside them
- Clients query their connected server via the `CHATHISTORY` client command
- When the local answer may be incomplete, servers query peers for additional messages: for a channel, when the span the page claims is not inside one receive window or overlaps a storage peer's absence (a full page included); for a PM, when the page is short or overlaps an absence
- Results are merged and deduplicated by msgid before returning to client
- X3 participates in chathistory queries: responds to `CH Q` with `CH E <reqid> 0` (no local store), sends `CH Q` queries for HistServ functionality, and processes `CH R/Z/B/E` responses including zstd decompression and multi-chunk base64 reassembly

#### Client Command Format

```
CHATHISTORY <subcommand> <target> [params...]
```

#### Client Subcommands

| Subcommand | Parameters | Description |
|------------|------------|-------------|
| `LATEST` | target \* limit | Latest messages |
| `BEFORE` | target msgid/timestamp limit | Messages before reference |
| `AFTER` | target msgid/timestamp limit | Messages after reference |
| `AROUND` | target msgid/timestamp limit | Messages around reference |
| `BETWEEN` | target start end limit | Messages in range |
| `TARGETS` | timestamp timestamp limit | Recent conversation targets |

#### Reference Format

References can be:
- `*` - No reference (for LATEST)
- `timestamp=1735128000` - Unix timestamp
- `msgid=AB-1703334400-123` - Message ID

#### S2S P10 Protocol

The S2S format is optimized for efficiency (single-char subcmd, compact reference format).

**Query** - Request history from other servers:
```
[SERVER] PN <account> <channel> <start> <end>
         Closed strict-presence interval, replicated readmarker-style. <start>/<end> are
         PRESENCE TIME (2026-09-02): the event's HLC packed as (epoch_ms << 16) | logical,
         so events inside one millisecond still order. Formerly epoch seconds; receivers
         recognize older values by magnitude (< 1e11 seconds, < 1e15 milliseconds) and scale.
         A message's history row and its live @time carry the origin's stamp (the S2S tag
         time, else the HLC mint time of its msgid), never the receiving server's clock.

[SERVER] CH Q <target> <subcmd> <ref> <limit> <reqid> [<dest_numeric> [<ref2> [<requester> [<mask> [:<trailing>]]]]]
         <ref2>       second reference (BETWEEN/W); "*" when absent but <requester> follows
         <requester>  P<yxx> | F<yxx> — the requesting client's numeric (2026-09-02, presence-aware
                      paging): a storage server walks with that client's replicated ACCOUNT
                      presence so its limit+1 truncation probe counts visible rows; F = the
                      client asked for ":full" (responder applies has_ops_override itself).
                      Session-anchored or unresolvable requesters get the unfiltered walk and
                      the origin post-filters. Older responders ignore both trailing params.
         <mask>       the row types the requester can receive (hex, bit = 1 << type; 0 = all)
         <trailing>   SEARCH (S): the selectors; the children request (K): the msgid list
```

**Middle hop** (2026-11-09, W5 Task 14).  A destination-addressed `CH Q`
that is not for this server is forwarded toward `<dest_numeric>` with
every parameter it carried, `<trailing>` included.  Until W5 Task 14 a
middle hop re-emitted the parameters only up to `<mask>` and dropped
`<trailing>`, so a SEARCH relayed through a fork middle hop reached the
far store with no selector and matched every row.  An older middle hop
still drops it (SKEW-SAFE: nothing new on the line).  Not reachable on
prod today (the fork servers link directly).

**TARGETS** (`T`; W5 Task 11, 2026-11) -- the named requester's own
targets, with the client's TARGETS window:
```
[REQ]   CH Q * T <ts1>,<ts2> <limit> <reqid> <dest> * <P|F><yxx> 0 <A<account>|S<sessid>>
          <ts1>,<ts2>  the client's two bounds forwarded unchanged, in its order --
                       ISO 8601, or "sec[.mmm]" when that is what the client sent;
                       <ts1> is the first selector (the direction)
          0            the type mask's slot (a responder parses parv[10] as a hex
                       mask for every subcommand; 0 = all)
          A<account> | S<sessid>
                       the requester's identity (parv[11]): its account, else its
                       session id
[STORE] CH T <reqid> <target> <latest>      one per row; <target> is the channel's
                                            name (its current spelling) or the PM
                                            pair key (folded, as stored); <latest>
                                            its stamp ("sec.mmm")
[STORE] CH E <reqid> <n> [T|U]
```
- The responder names the requester by `<P|F><yxx>` and the identity
  token: the numeric's client when it carries that account (`A`) or that
  session id with no account (`S`); for `S`, else the one non-alias user
  carrying that session id (the numeric was reused, or `BX P` swapped it
  in place). It cannot name one: `E <reqid> 0 U`. A request without the
  token (an older origin) is resolved by the numeric alone, as before.
  A store whose PM pair index could not be rebuilt at its start (PM
  history on) sends the rows it has -- every channel, the pairs the index
  holds -- then `E <reqid> <n> [T]U`: its answer could lack pairs (W5 Push
  F; it used to answer a bare `E <reqid> 0 U`). Every W5 origin keeps
  `CH T` rows and reads `U` as an unanswered store: E (20931f3c) and later
  mark the page partial; F (7946d19a) and D (f72f4f16) withhold the end
  tag.
- It sends that requester's own targets it holds a stamp for above the
  window's lower bound (exclusive), compared as integer milliseconds: the
  channels the requester is a member of that its access rules allow, and
  (with `CHATHISTORY_PRIVATE`) the PM pairs one half of which is its
  identity. In-window rows first, nearest `<ts1>` (ascending when `<ts1>` is
  the older bound, else descending), then the **veto rows** -- at or past
  the upper bound, which can only disqualify a target another store holds
  in the window -- at most 500 lines, past that only to finish a group of
  equal in-window stamps, or (W5 Push F) to send one veto row when nothing
  in-window was cut, so the requester never takes the cut for an in-window
  one. `T` on the `E` when it cut. An unparsable span or
  a read error answers `E <reqid> 0 U`. It never walks every target it
  holds (it used to, capped at min(3 x limit, 500) in key order, veto rows
  counted, bounds swapped).
- The requester takes each target's maximum stamp over its own and every
  answer, keeps the window (both bounds exclusive), and pages from `<ts1>`
  (`docs/features/chathistory.md`, TARGETS). A responder lost (timeout,
  SQUIT) or answering `U` makes the page partial; one answering `T`
  withholds the end tag, and -- when it sent no veto row, so it cut among
  its in-window rows -- makes the page partial when the page reaches past
  the last in-window row that responder sent or claims the rest of the
  window (nothing eligible beyond it).
- The origin asks every storage peer whenever one could hold a newer
  stamp for one of the requester's targets: with PM history on, always.
- Skew: SKEW-SAFE lines (`CH T` and `CH E` unchanged; older responders
  read only up to `<requester>`/`<mask>` in the T branch and ignore the
  token). An older responder still answers with its capped key-order walk
  and does not flag its cut, so both fork servers take this in one window.

**Children request** (`K`, 2026-11-09, W5 Task 14) -- the context
children (reactions, REDACTs) of named msgids:
```
[REQ]   CH Q <target> K <+|*> <cap> <reqid>K <dest> * <P|F><yxx> <mask> :<msgid> [<msgid> ...]
          <+|*>  + = more K lines of this request follow to this store; * = the last
          <cap>  the most non-REDACT children the requester takes (500); every
                 REDACT child is sent regardless
[STORE] CH C <reqid>K <parent> <child> [:<child's client tags>]   } per child of each listed
[STORE] CH R|Z|B <reqid>K <child> ...                              } msgid, as page context
[STORE] CH E <reqid>K <n> [U]                                      after the * line only
          <n>    the children sent for the * line alone (the store keeps no state
                 across lines); informational: the requester ignores it
```
- A channel page federated by the requester lists its own rows whose
  context range `[row, now]` it did not receive (or that meets a storage
  peer's absence) -- checked newest first, the first such row taking
  every older one -- and sends them, in parallel with the page query, to
  every store whose `CH A S` carried `K` (below), whatever the page's
  retention filter (a child's time is not its parent's).  Channel pages
  only, a store's bouncer catch-up leg included (W5 Push F: it is a
  federated LATEST page); not TARGETS, SEARCH, X, D or the storeless
  auto-replay (it has no rows of its own to list).
- A store answers from its reply index, which is keyed by the parent's
  msgid and written when the child is stored: it answers for a parent it
  never held.  The children are found exactly as a local page attaches
  context (a TAGMSG or REDACT, in time order), each after a `CH C` naming
  the msgid it was asked about.  Non-REDACT children are filtered by
  `<mask>` and the typing-only veto, at most `min(<cap>, 500)` per line;
  every REDACT child is sent whatever `<mask>` and `<cap>` say (the
  requester's redaction filter needs it even for a client that will never
  see a REDACT line).  No presence filter: the
  requester filters every row it is sent, as for page context.
- Stateless per line: each line is answered as it arrives and one `E`
  follows the `*` line (P10 is FIFO per link and the path is fixed).
  `U` only there (no store).  A `K` with no destination is ignored, never
  propagated.  One whose list an older middle hop dropped is answered with
  nothing, then `E`.
- The replies are their own leg: the requester tells `<reqid>K` from
  `<reqid>` (a minted reqid ends in a digit) and never lets a children
  reply touch the page's count, truncation or partial state: a lost, cut
  or unanswered children leg costs the page context, never a row, and
  that is not partial.  The children are spliced after their parents
  like page context -- once, uncounted -- and reach the client through
  the same redaction, strict-presence and capability filters.
- A middle hop relays the replies by the reqid's first two characters, as
  every reply.
- Lines are packed to fit 510 bytes: about 28 compact msgids per line on
  a 30-character channel, 16 at worst (a 200-character channel and a long
  reqid).

Skew class: CAPABILITY-GATED -- `K` goes only to a store whose `CH A S`
carried the `K` letter.  An older store neither advertises nor is asked;
an older requester never asks.  An older middle hop drops the letter on
relay (the store behind it looks K-less) and drops the list (answered
empty).

**Response** - Send messages back to requester:
```
[SERVER] CH R <reqid> <msgid> <timestamp> <type> <sender> <account> :<content>
```

**Compressed Response** - Zstd-compressed content for bandwidth savings:
```
[SERVER] CH Z <reqid> <msgid> <timestamp> <type> <sender> <account> :<base64_zstd>
```

**Base64 Response** - For large/multiline content requiring chunking:
```
First/full:  [SERVER] CH B <reqid> <msgid> <ts> <type> <sender> <account> [+] :<b64>
Continue:    [SERVER] CH B <reqid> <msgid> [+] :<b64>
Final:       [SERVER] CH B <reqid> <msgid> :<b64>
```

**Client-only tags on a row** (W5 Task 2, 2026-11-08). The `CH R` line
and the first (or only) `CH B` line of a row that has client-only tags
(`+reply=`, reactions, the PM session markers) carry them in the compact
tag region, with the row's own time and msgid in the `@A` part:
```
@A<row time_7><row msgid_14>,C<client tags> [SERVER] CH R <reqid> <msgid> <ts> <type> <sender> <account> :<content>
@A<row time_7><row msgid_14>,C<client tags> [SERVER] CH B <reqid> <msgid> <ts> <type> <sender> <account> [+] :<b64>
```
- `,C` is always the last segment of the compact region and runs to its
  end (`format_s2s_tags_with_client` in send.c, `parse_server` in
  parse.c), so a tag value may hold a comma.  The tags go verbatim, the
  server-internal
  `+evilnet.github.io/ssid=` / `rsid=` / `sid=` included: the requester
  names a PM conversation from them, and strips them before any client
  sees the row.
- Only toward a fork peer that takes S2S tags (IRCv3-aware link,
  `P10_MESSAGE_TAGS` on; the same rule as every `,C`), and only for a row
  with a compact 14-character msgid.  Otherwise, and for a row without
  tags, the line is as above with no tag region.
- Continuation `CH B` lines carry no tags: the requester keeps the first
  line's for the row.  `CH Z` needs none: its payload is the stored
  record, which holds the tags, and the requester keeps those.
- A middle hop relaying a reply toward the request's origin (a reqid that
  is not its own) sends it on with the same tag region.
- The requester's merge keeps one row per message; when it drops a
  duplicate and the row it keeps has no client-only tags, the kept row
  takes the dropped one's.
- `CH C` (context declaration, with the child's tags as its trailing
  parameter) is unchanged; its tags fill in only a row that brought none.

Skew class: SKEW-SAFE -- a receiver without this change parses the tag
region into the link's per-line stash, which its CH handlers do not read,
so its rows stay tagless as before.  CH replies go only to storage peers,
which are fork servers; a legacy server is never asked.

**End** - Signal end of response:
```
[SERVER] CH E <reqid> <count> [T|U]

The optional trailing `T` on `CH E` (2026-08-28) marks the responding
server's result as TRUNCATED at the requested limit (it probed limit+1
internally); requesters propagate this to the end client as the absence
of `@draft/chathistory-end` on the delivery batch.  Older parsers
(including X3's) ignore the extra parameter.

The optional trailing `U` on `CH E` (2026-11-07) marks that the
responding server never actually answered the query -- no local store,
an unknown subcommand, or a read error -- as distinct from a genuine
zero-row answer, which is a bare `E <reqid> 0` with no flag.  `T` and
`U` never appear together: a responder that did not answer has nothing
to call truncated.  The requester treats `U` like a lost responder
(timeout/SQUIT) -- `req->cut`, the same field a timeout or SQUIT sets
-- but what that means to the end client differs by request type:

- **Paged types (L/B/A/R/W) and TARGETS:** the aggregate's `partial`
  flag is set and `@draft/chathistory-end` is withheld (fix round 1,
  2026-11-07: `TARGETS`' own completeness check had read only
  `fed_truncated`, a safe proxy for `cut` before `U` existed since every
  prior path that set `cut` also set `fed_truncated`; it now checks
  `cut` directly too).
- **SEARCH has no completeness marker at all** (`complete_search_fed`):
  the spec defines none for a federated search, so a responder's `U`
  only narrows what the merged result contains -- the client still
  judges completeness the way it would against a single server (a full
  page back means narrow the window and ask again).
- **The redaction catch-up** (`CH Q * D`) keeps its watermark instead of
  advancing past the gap, same as a timeout.  A D responder whose
  redaction-index scan cannot start (no `redact_index` CF, a failed
  iterator) answers `E <reqid> 0 U` (Push B fold-in, 2026-11-08); it used
  to answer a bare `E <reqid> 0`, which the requester read as a complete
  round, moving its watermark past every redaction that store holds.

Skew class: RECEIVER-FIRST -- every linkable responder and requester
build already parses only the `T` character in this slot and ignores
any other letter, so an older requester reads a lone `U` exactly as it
reads a bare `E ... 0` today; X3 is U-lined and never sent a `CH Q` to
begin with.

A children request (`CH Q K`, W5 Task 14) gets ONE `E <reqid>K <n> [U]`
per store, after its last (`*`) line.  `<n>` is the number of children
that store sent for the `*` line alone -- a store answers each line as it
comes and keeps no count across them -- and the requester ignores it.
Its flags are logged by the requester, never applied: they concern
context, which is never partial.

**Rule for new CH subcommands vs. new CH E flags.** A new letter in the
*flags* slot of an existing response (`T`, now `U`) ships RECEIVER-FIRST,
because every build already scans that slot character-by-character and
ignores letters it does not recognize -- there is nothing to negotiate.
A new *subcommand* letter is different: an old responder that gets a
`CH Q` subcmd it does not recognize falls into the "unsupported
subcommand" branch and answers `E <reqid> 0 U` (as of 2026-11-07), which
an even-older requester build (pre-`U`) reads as a plain empty result,
indistinguishable from "no rows" -- silently wrong rather than loudly
degraded, and a wasted round trip to every peer that cannot serve it.
New CH subcommands are therefore CAPABILITY-GATED: advertise support
first (alongside the existing storage/retention advertisement, `CH A`)
and only query peers that advertised it.
```

#### S2S Subcmd Codes

| Code | Client Command | Description |
|------|----------------|-------------|
| `L` | LATEST | Latest messages |
| `B` | BEFORE | Messages before reference |
| `A` | AFTER | Messages after reference |
| `R` | AROUND | Messages around reference |
| `W` | BETWEEN | Messages between two references (federated 2026-08-30: second ref rides after dest numeric) |
| `T` | TARGETS | The named requester's own targets above the window's lower bound, in-window rows first, veto rows last (W5 Task 11; see **TARGETS** above) |
| `X` | EXACT | Exact message lookup by msgid (for federated REDACT) |
| `S` | SEARCH | Federated search; the selectors are the trailing parameter |
| `D` | (none) | Redaction catch-up scan, `CH Q * D <since_ms> <limit> <reqid> <dest>` |
| `K` | (none) | Children request: the context children of the listed msgids, on the `<reqid>K` leg; only to a store whose `CH A S` carried `K` (W5 Task 14) |

#### S2S Reference Format

| Format | Description | Example |
|--------|-------------|---------|
| `*` | No reference | `*` |
| `<timestamp>` | Unix timestamp (starts with digit) | `1735689600.123` |
| `<msgid>` | Message ID (starts with server numeric) | `AB-1703334400-123` |
| `M<msgid>` | Explicit msgid reference (CH Q X only) | `MAB-1703334400-123` |

**Disambiguation**: Timestamps always start with a digit (0-9), while msgids start with a server numeric (A-Z, a-z). No prefix needed. The `M` prefix form is used exclusively by the X (EXACT) subcmd to unambiguously identify a message ID reference.

#### S2S Fields

| Field | Type | Description |
|-------|------|-------------|
| SERVER | String(2) | Server numeric |
| target | String | Channel name |
| subcmd | Char(1) | Single-char code (L/B/A/R/W/T) |
| ref | String | Reference (`*`, timestamp, or msgid) |
| limit | Number | Maximum messages requested |
| reqid | String | Request ID for correlating responses |
| msgid | String | Unique message ID |
| timestamp | Number | Unix timestamp (seconds.milliseconds) |
| type | Number | Message type (0=PRIVMSG, 1=NOTICE, 2=JOIN, etc.) |
| sender | String | nick!user@host |
| account | String | Account name or `*` if none |
| content | String | Message content |

#### S2S Message Types

| Value | Type | Description |
|-------|------|-------------|
| 0 | PRIVMSG | Channel/private message |
| 1 | NOTICE | Notice |
| 2 | JOIN | User joined channel |
| 3 | PART | User left channel |
| 4 | QUIT | User disconnected |
| 5 | KICK | User was kicked |
| 6 | MODE | Channel mode change |
| 7 | TOPIC | Topic change |
| 8 | TAGMSG | Tag-only message |

#### S2S Examples

```
# Server AB requests latest 50 messages for #channel (L=LATEST, *=no ref)
AB CH Q #channel L * 50 AB1735300000

# Server AB requests messages before a timestamp (B=BEFORE)
AB CH Q #channel B 1735299000.500 50 AB1735300001

# Server AB requests messages after a msgid (A=AFTER)
AB CH Q #channel A CD-1735299000-1 50 AB1735300002

# Server CD responds with messages
CD CH R AB1735300000 CD-1735299000-1 1735299000.123 0 nick!user@host account :Hello world
CD CH R AB1735300000 CD-1735299001-2 1735299001.456 0 other!u@h * :Hi there
CD CH E AB1735300000 2

# Server EF has no additional messages
EF CH E AB1735300000 0
```

#### Federation Flow

1. Client sends `CHATHISTORY LATEST #channel * 50`
2. Server queries local RocksDB, gets N messages
3. If N < limit or gaps detected, broadcast `CH Q` (with efficient format) to all servers
4. Each server queries its RocksDB and responds with `CH R` messages
5. Requester collects responses until timeout or all `CH E` received
6. Merge all messages, deduplicate by msgid, sort by timestamp
7. Send final result batch to client

#### Federated REDACT Lookup (CH Q X)

When a REDACT names a message the local store does not hold (a local miss, or no store at all), the server uses the X (EXACT) subcmd to ask the storage servers for that message by msgid. The requester authorizes the REDACT against the returned row (`redact_authorize`, the same rule as for a local row) before showing and propagating it.

**Wire format:**
```
[SERVER] CH Q <target> X M<msgid> 1 <reqid>
```

**Response (found):** the row first, then its context children (reactions, REDACTs of it), each preceded by its `CH C` declaration:
```
[STORAGE] CH R <reqid> <msgid> <ts> <type> <sender> <account> :<content>
[STORAGE] CH C <reqid> <msgid> <child_msgid>
[STORAGE] CH R <reqid> <child_msgid> <ts> 11 <sender> <account> :<msgid> :<reason>
[STORAGE] CH E <reqid> 1
```
The row may come as `CH Z` or `CH B` instead of `CH R`, as in any reply. `CH E` counts the row alone. A REDACT child (type 11) tells the requester that the message is already redacted, so the request is an idempotent repeat (the requester echoes it and does nothing else).

**Response (not found):**
```
[STORAGE] CH E <reqid> 0
```

**Response (read error):**
```
[STORAGE] CH E <reqid> 0 U
```

**Key behaviors:**
- The reference must be `M<msgid>`, and the responder strips the `M`. The prefix keeps a msgid whose server numeric starts with a digit from parsing as a timestamp. Anything else answers `E <reqid> 0`. (Until W5, the responder did not strip the `M`, so it looked up `M<msgid>` and answered `E 0` to every lookup: federated REDACT never found a row.)
- Limit is always 1 (a single message plus its context children)
- Like every CH Q without a destination numeric, a responder also forwards the query to its other direct links that advertise storage; each one answers the origin directly. The requester waits for every storage server it counts, or for `CHATHISTORY_TIMEOUT`.
- Queries are sent to all non-U-lined direct links advertising chathistory storage (skips services)
- A responder with no store answers `CH E <reqid> 0 U`
- An older requester reads only the first row (the message, which is sent first) and ignores the `CH C` children

**Flow:**
1. Client sends `REDACT #channel AB-1703334400-123 :reason`
2. Server checks its local store: the message is not there (or there is no store)
3. Server sends `CH Q #channel X MAB-1703334400-123 1 <reqid>` to the storage servers
4. Storage server finds message, responds with `CH R` (plus `CH C` + context rows) + `CH E <reqid> 1`
5. Originating server authorizes the REDACT against the returned row. A federated row never passes the unauthenticated sender-mask rule, because its sender came over the wire. FAIL contexts are `<target> <msgid>` (plus `<window>` for `REDACT_WINDOW_EXPIRED`).
6. If the request is authorized and is not a repeat, the server mints the REDACT's msgid and time, shows the REDACT to its local members under that pair, and propagates `RD` with the pair in the S2S tags. Each storage server stores the REDACT row when `RD` arrives: beside the message, or as a tombstone where it does not hold the message. The requester never receives its own `RD`, so it stores its own row (a tombstone, since this was a local miss) under the same pair, never in a `+P` channel (W5 Task 5, R23).
7. If no storage server returned the row, the answer is `FAIL REDACT UNKNOWN_MSGID <target> <msgid>`. This is the answer even when a storage server did not reply (timeout, SQUIT, `E 0 U`), because the redaction spec has no "unavailable" code; the server logs that the lookup was cut.

#### S2S Advertisement (CH A) - Storage Presence

Servers advertise their storage capabilities and channel coverage to enable intelligent query routing.

**Storage Advertisement** (sent at BURST):
```
[SERVER] CH A S <retention_days> [<features>]
```
`<features>` (2026-11-09, W5 Task 14): letters, any order, unknown ones
ignored, so later features add letters.  `K` = this store answers the
children request (`CH Q K`); a server sends it unless its
`CHATHISTORY_FED_CHILDREN` is off (it answers `K` regardless).  The
receiver keeps the letters as the store sent them -- `[A-Za-z]` only, at
most 8, known to it or not -- replacing them on every `CH A S` (never
OR'd), and relays and re-floods them verbatim with the ad: a hop never
strips a letter it does not know, and its own `CHATHISTORY_FED_CHILDREN`
decides only its own ad (Task 14 fix round 1).  `STATS chathistoryads`
shows them as ` features=<letters>` after `(updated ...)`.  An older
receiver reads only `<retention_days>`; an older middle hop (before W5
Task 14) relays and re-floods `A S <days>` without them.

**Retention Update** (sent on REHASH if retention changed):
```
[SERVER] CH A R <retention_days>
```

**Channel List** (sent after CH A S, chunked if >512 bytes):
```
[SERVER] CH A F :<channel1> <channel2> <channel3> ...
```

**Channel Add/Remove** (incremental updates, supports batching):
```
[SERVER] CH A + :<channel> [channel2] ...    # First message stored for channel(s)
[SERVER] CH A - :<channel> [channel2] ...    # Channel(s) last message evicted
```

| Subcmd | Description |
|--------|-------------|
| `S` | Storage capability with retention days |
| `R` | Retention update (days changed) |
| `F` | Full channel list sync |
| `+` | Add channel(s) to advertisement set |
| `-` | Remove channel(s) from advertisement set |

**Examples**:
```
# Server AX stores 7 days of history
AX CH A S 7

# Server AX advertises channels with history
AX CH A F :#general #support #dev

# New channel gets first message stored
AX CH A + :#newchannel

# Single channel's history fully evicted
AX CH A - :#oldchannel

# Batch eviction - multiple channels emptied at once
AX CH A - :#oldchan1 #oldchan2 #oldchan3
```

**Routing Logic**: Servers only query peers that have sent `CH A S`. The retention value helps filter queries for old messages.

**Absence and catch-up timing (2026-11-07, W5 Task 12).** A store's
*absence* opens when its ad is cleared at the SQUIT; while it is open, a
page whose span overlaps it fans out and is marked
`evilnet.github.io/chathistory-partial`.  It ends at the **later** of the
store's **END_OF_BURST** and its `CH A S` (not at the `CH A S` alone), and
the REDACT catch-up (`CH Q * D`) starts there too.  A store sends
`CH A S` from `ms_end_of_burst` as soon as *our* EB reaches it, with
`sendcmdto_one`, which no burst gate holds.  When a server has gated its
burst toward its uplink (another of its links still bursting while it
holds a bouncer session), its burst tail and its EB are held, and its
serv_butone lines meanwhile (`RD`, `K`, `T`, `M` ...) are dropped, the
lines of every store behind it included.  So a `CH A S` that arrives while
the burst carrying the store's state is still open -- the store's own, or
that of any server on the path to it (the junction that gated its burst
need not be our direct link) -- only marks the ad pending (`eob_pending`).
The receiver still records the ad and federates to the store, but keeps
the absence open; it closes it, and kicks the catch-up, at the EB that
ends the last open burst on that path (`chathistory_server_eob`, called
for every EB, relayed ones included; one EB can settle several stores
behind it).  A `CH A S` that arrives after that (an ungated relink: the
store's EB comes first) closes the absence at once, as before.  The wire
format does not change (SKEW-SAFE).

**Catch-up retry (W5 Push F).**  A catch-up that did not get everything --
a round that keeps its watermark (a timeout, `CH E ... U`, a row not read),
a first round or a continuation that found no free request slot, a last
(8th) round that left more -- is asked again while the store stays linked
(its ad up and its burst ended): the same `CH Q * D` from the watermark,
after 30 s doubling to 10 min (30 s after a last round that moved on),
reset by a complete round, dropped when the store leaves or advertises
again.  It used to wait for the store's next relink.  Local; no wire
change (SKEW-SAFE).

**Bouncer catch-up (W5 Push F).**  On a server with a store, a bouncer
catch-up channel leg whose span the store did not receive, or that crosses
an absence, is federated as an on-demand `LATEST` page from the leg's floor
is: `CH Q <channel> L <iso floor> <limit> <reqid> <dest> * P<yxx> <mask>`
plus the children request for its local rows.  The existing lines
(SKEW-SAFE).

#### S2S Write Forwarding (CH W / CH WB)

Non-storing servers forward messages to storage servers for persistence.

**CH W** - Plain text (content ≤ 400 bytes, no newlines):
```
[SERVER] CH W <target> <msgid> <timestamp> <sender> <account|*> <type> :<text>
```

**CH WB** - Base64 encoded (for large/multiline content):
```
First/full:  [SERVER] CH WB <target> <msgid> <ts> <sender> <account> <type> [+] :<b64>
Continue:    [SERVER] CH WB <target> <msgid> [+] :<b64>
Final:       [SERVER] CH WB <target> <msgid> :<b64>
```

| Field | Description |
|-------|-------------|
| target | Channel name or nick (for DMs) |
| msgid | Original message ID (must be preserved) |
| timestamp | Unix timestamp with milliseconds |
| sender | nick!user@host of message sender |
| account | Account name or `*` if not logged in |
| type | One letter: `P` PRIVMSG, `N` NOTICE, `J` JOIN, `L` PART, `Q` QUIT, `I` KICK, `M` MODE, `O` TOPIC, `T` TAGMSG, `K` NICK, `R` REDACT; a letter the store does not know drops the line |
| `+` | Continuation marker (more chunks follow) |
| b64 | Base64-encoded message content |

**Examples**:
```
# Plain text write forward
B4 CH W #channel yH5kM9x2 1736856000.123 alice!alice@host alice P :Hello!

# Base64 chunked write forward (multiline message)
B4 CH WB #channel abc123 1736856000.123 alice!a@host alice P + :SGVsbG8gV29y...
B4 CH WB #channel abc123 + :bGQgdGhpcyBp...
B4 CH WB #channel abc123 :cyBtdWx0aWxpbmU=
```

**What a storeless server forwards** (shipped 2026-12-06 as d75e3b65..758a6770, nefarious2 PR #318
plus two fix-ups): channel PRIVMSG, NOTICE and TAGMSG only, to the first directly
linked server that advertises a store and is not services. Only a line the server made (a local
client's) or one for a channel a member of its own is in; a line it only relays toward other
servers is not forwarded. A `+P` channel and a local `&` channel forward nothing. A `+Y` sender's
PRIVMSG/NOTICE goes as type `G` (a gap row) with empty content, always as a plain `CH W`; the
store keeps a `G` row with no text and no tags whatever the line carried, and a store without
this change drops the line. The store takes `CH W`/`CH WB` for `#` channels only. `CH WB` reads its type letter
from the same table as `CH W`: a `G` is kept as a gap row with no text, and a letter the store
does not know stores nothing (before, both were stored as a PRIVMSG with the text). Before this
change a server STARTED with `CHATHISTORY_STORE` off forwarded nothing at all (issue #315).

**Deduplication**: STORE servers deduplicate by msgid. CH W uses the original msgid, never generates a new one.

**Ordering** (W5 Task 5, 2026-11): a non-storing server sends a message's CH W/WB to the store
**ahead of** relaying the message itself, so on that link the order is `[CH W M][M]`, and a
store downstream of it holds M before relaying M toward a redactor. This is a best effort, not
an invariant. A message the non-storing server *relays* reaches its store (often its uplink)
after passing it, and a REDACT through that store can arrive before the CH W. The store keeps
such a REDACT as a tombstone, which hides M when the CH W stores it (see
`docs/features/redaction.md`). The CH W line carries no S2S tags (its payload names the msgid
and time) and leaves the relay's armed tags alone. Like any `sendcmdto_one` line, it is sent to
a burst-gated store too. The lines are unchanged: SKEW-SAFE.

**REDACT** (type `R`, the redacted msgid first in the content): one REDACT row per message,
the rule every REDACT from elsewhere follows. It is stored beside the message when the store
holds it, and as a tombstone when it does not (never in a `+P` channel). A repeat under a new
REDACT msgid, of a held or a tombstoned message, stores nothing.

**Storage Decision**: STORE server stores if channel is registered (+r mode) OR has local users.

#### Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_CHATHISTORY_MAX` | 100 | Maximum messages per request |
| `FEAT_CHATHISTORY_DB` | "history" | RocksDB directory (chathistory + ml_content + presence CFs) |
| `FEAT_CHATHISTORY_RETENTION` | 7 | Days to keep messages (0 = forever) |
| `FEAT_CHATHISTORY_PRIVATE` | FALSE | Enable private message history |
| `FEAT_CHATHISTORY_FEDERATION` | TRUE | Enable S2S chathistory queries |
| `FEAT_CHATHISTORY_TIMEOUT` | 5 | Seconds to wait for S2S responses |
| `FEAT_CHATHISTORY_STORE` | TRUE | Store messages locally to RocksDB |
| `FEAT_CHATHISTORY_WRITE_FORWARD` | TRUE | Forward writes to storage servers |
| `FEAT_CHATHISTORY_STORE_REGISTERED` | TRUE | Store for registered channels (+r) |
| `FEAT_CHATHISTORY_HIGH_WATERMARK` | 90 | Storage usage % to trigger eviction |
| `FEAT_CHATHISTORY_LOW_WATERMARK` | 70 | Storage usage % target after eviction |

---

### REDACT (RD) - Phase 27

**Purpose**: Request deletion of a previously sent message.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/message-redaction

#### P10 Format

```
[USER_NUMERIC] RD [TARGET] [MSGID] :[REASON]
```

#### Example

```
ABAAB RD #channel AB-1703334400-123 :Removing inappropriate content
```

#### Federation

When the target message is not in the local server's RocksDB store (a local miss, or no store), the server uses the CHATHISTORY `X` (EXACT) subcmd to locate the message on remote storage servers before propagating the REDACT. See [Federated REDACT Lookup (CH Q X)](#federated-redact-lookup-ch-q-x) in the CHATHISTORY section for the full wire protocol. Every server that receives `RD` shows it to its members under the msgid and time in the S2S tags. Each storage server stores one REDACT row per message under the same pair: beside the message when it holds it, or as a tombstone when it does not (no tombstone in a `+P` channel). A tombstone hides the message if the message is stored there later (user decision 2026-11-08). After a federated lookup the requester stores its own row the same way (W5 Task 5, R23), because it never receives its own `RD`.

---

### REGISTER (RG) - Phase 24

**Purpose**: Account registration during IRC connection.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/account-registration

#### P10 Format

```
[SERVER] RG [TARGET_SERVER] [CLIENT_ID] [ACCOUNT] [EMAIL] :[PASSWORD]
```

Where `CLIENT_ID` uses `server!fd.cookie` format (same as SASL) to identify pre-registration clients that don't yet have a user numeric.

#### Example

```
AB RG Az AB!3.42 newuser email@example.com :mypassword
```

---

### VERIFY (VF) - Phase 24

**Purpose**: Account verification code submission.

#### P10 Format

```
[SERVER] VF [TARGET_SERVER] [CLIENT_ID] [ACCOUNT] [CODE]
```

Where `CLIENT_ID` uses the same `server!fd.cookie` format as REGISTER.

#### Example

```
AB VF Az AB!3.42 newuser 123456
```

---

### REGREPLY (RR) - Phase 24

**Purpose**: Registration result from services.

#### P10 Format

```
[X3] RR [CLIENT_ID] [STATUS] [ACCOUNT] :[MESSAGE]
```

Where `CLIENT_ID` is the `server!fd.cookie` identifier from the original RG/VF request.

#### Status Codes

| Code | Meaning |
|------|---------|
| `S` | Registration successful |
| `V` | Verification needed (email code required) |
| `F` | Registration failed |

#### X3 Verify Result Codes

| Internal Code | Status | Message |
|--------------|--------|---------|
| `NSVERIFY_SUCCESS` | `S` | Success message |
| `NSVERIFY_NO_ACCOUNT` | `F` | Account not found |
| `NSVERIFY_NO_COOKIE` | `F` | No verification pending |
| `NSVERIFY_BAD_CODE` | `F` | INVALID_CODE |
| `NSVERIFY_SUSPENDED` | `F` | Account suspended |
| `NSVERIFY_INTERNAL_ERROR` | `F` | TEMPORARILY_UNAVAILABLE |

#### Example

```
# Successful registration
Az RR AB!3.42 S newuser :Account registered successfully

# Verification needed
Az RR AB!3.42 V newuser :Check your email for a verification code

# Failed registration
Az RR AB!3.42 F newuser :Account already exists
```

---

### MARKREAD (MR) - Phase 25

**Purpose**: Synchronize read marker position across clients via X3 services.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/read-marker

Read markers are routed through X3 as the authoritative storage, enabling natural multi-device synchronization.

#### P10 Format

**Set Marker** (Nefarious → X3):
```
[SERVER] MR S [USER_NUMERIC] [TARGET] [TIMESTAMP]
```

**Get Marker** (Nefarious → X3):
```
[SERVER] MR G [USER_NUMERIC] [TARGET]
```

**Get Response** (X3 → Nefarious):
```
[X3] MR R [TARGET_SERVER] [USER_NUMERIC] [TARGET] [TIMESTAMP]
```

**Broadcast Update** (X3 → All Servers):
```
[X3] MR [ACCOUNT] [TARGET] [TIMESTAMP]
```

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| USER_NUMERIC | String(5) | 5-character user numeric |
| TARGET | String | Channel name or nick |
| TIMESTAMP | Number | Unix timestamp (or `*` if unknown) |
| TARGET_SERVER | String(2) | Server numeric to route reply to |
| ACCOUNT | String | Account name for broadcast |

#### Examples

```
# Client sets read marker - Nefarious forwards to X3
AB MR S ABAAB #channel 1735689600

# X3 stores and broadcasts to all servers
Az MR accountname #channel 1735689600

# Client queries read marker - Nefarious forwards to X3
AB MR G ABAAB #channel

# X3 replies with stored timestamp
Az MR R AB ABAAB #channel 1735689600
```

#### Multi-Hop Routing

MARKREAD messages route through intermediate servers toward X3:

```
Client → ServerA → ServerB → X3
           |          |
           +--(MR S)--+----> X3 stores, broadcasts
                             |
X3 → ServerB → ServerA → Client (MR broadcast)
```

Each intermediate server:
1. Receives `MR S` or `MR G` - forwards toward X3 (services server)
2. Receives broadcast `MR <account>` - notifies local clients, propagates to other servers

#### Processing

**Nefarious (m_markread - client handler)**:
1. Client sends `MARKREAD #channel timestamp=...`
2. Find services server
3. Send `MR S <numeric> #channel <timestamp>` to X3
4. Also store locally in the RocksDB readmarkers CF (if available)
5. Notify local clients with same account

**Nefarious (ms_markread - server handler)**:
1. Parse MR subcommand (S, G, R, or broadcast)
2. For S/G: forward toward X3 if not from services
3. For R: route reply to user's server, deliver to client
4. For broadcast: cache locally, notify local clients, propagate

**X3 (cmd_markread)**:
1. For S: Validate newer timestamp, store in LMDB and Keycloak, broadcast
2. For G: Look up in LMDB, send R reply with timestamp (or `*`)

**Implementation Note**: As of current X3, no `cmd_markread` handler is registered in proto-p10.c for the MR token. The read marker protocol described above is handled entirely by Nefarious's `ms_markread` handler. X3 stores read markers via its LMDB layer, but the storage is accessed through service bot commands (PRIVMSG to X3 service nicks), not via native MR P10 tokens. The flow described above represents the intended design documented when MR was added.

---

### RENAME (RN) - Phase 28

**Purpose**: Channel rename operation.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/channel-rename

#### P10 Format

```
[USER_NUMERIC] RN [OLD_CHANNEL] [NEW_CHANNEL] :[REASON]
```

#### Example

```
ABAAB RN #oldname #newname :Rebranding
```

---

### METADATA (MD) - Phase 29

**Purpose**: User and channel metadata synchronization with visibility support.

**IRCv3 Spec**: https://ircv3.net/specs/extensions/metadata

#### P10 Format

**Set Metadata with Visibility**:
```
[SOURCE] MD [TARGET] [KEY] [VISIBILITY] :[VALUE]
```

**Set Metadata with Compression Passthrough (Z flag)**:
```
[SOURCE] MD [TARGET] [KEY] [VISIBILITY] Z :[BASE64_COMPRESSED_VALUE]
```

**Clear Metadata**:
```
[SOURCE] MD [TARGET] [KEY]
```

#### Visibility Tokens

| Token | Meaning |
|-------|---------|
| `*` | Public - visible to everyone |
| `P` | Private - visible only to owner and opers |
| `!` | Error - no such target (X3 error response) |

#### Compression Flag (Z)

The optional `Z` flag indicates:
- Value is zstd-compressed
- Value is base64-encoded (for safe P10 transmission)
- Receiver should decode + store directly without recompression

This enables compressed data passthrough between X3 (LMDB cache) and Nefarious (RocksDB metadata CF), eliminating unnecessary decompress/recompress cycles. Nefarious's RocksDB CFs are configured `compress=0` (see [db_rocksdb.c:make_cf_options](nefarious/ircd/db_rocksdb.c#L216)), so the Z-flagged blobs survive round-trip byte-for-byte.

#### Examples

```
# Set user avatar (public)
ABAAB MD ABAAB avatar * :https://example.com/avatar.png

# Set private user data
ABAAB MD ABAAB secret P :private-value

# Set channel description (public)
AB MD #channel description * :Welcome to our channel

# Set compressed metadata (Z flag)
Az MD ABAAB avatar * Z :KLUv/QBYpQEAaHR0cHM6Ly9...

# Clear metadata (visibility not needed)
ABAAB MD ABAAB avatar
```

#### Processing

**Sender (Nefarious)**:
1. Client sends `METADATA * SET key [visibility] :value`
2. Parse visibility (`*` or `private`) - defaults to public
3. Store in in-memory metadata + RocksDB metadata CF for logged-in users
4. Send `MD target key visibility :value` to servers

**Receiver (X3)**:
1. Parse visibility token (`*` or `P`)
2. Store in Keycloak with visibility prefix for private values
3. Only send back to user's connections on login

**Implementation Note**: X3 only **sends** MD tokens (via `irc_metadata()` in proto-p10.c). There is no incoming MD handler registered in X3 — metadata received from Nefarious is not processed by X3.

#### X3 Service Metadata Keys

X3 pushes these metadata keys via MD tokens when a user authenticates or changes settings:

**User Metadata (pushed on auth)**:

| Key | Visibility | Description |
|-----|-----------|-------------|
| `x3.title` | Public | User's epithet/title |
| `x3.registered` | Public | Account registration timestamp |
| `x3.karma` | Public | User karma score |
| `$last_present` | Public | Last presence timestamp (targets account handle, not nick) |
| `x3.email` | Private | Email address |
| `x3.lasthost` | Private | Last quit hostname |
| `x3.screen_width` | Private | Display width preference |
| `x3.table_width` | Private | Table width preference |
| `x3.style` | Private | Display style preference |
| `x3.announcements` | Private | Announcement preference |
| `x3.maxlogins` | Private | Max concurrent logins |

**Channel Metadata (pushed on registration/change)**:

| Key | Visibility | Description |
|-----|-----------|-------------|
| `x3.greeting` | Public | Channel greeting |
| `x3.user_greeting` | Public | User-specific greeting |
| `x3.topic_mask` | Public | Topic mask template |
| `x3.modes` | Public | Default channel modes |
| `x3.registered` | Public | Channel registration timestamp |
| `x3.founder` | Public | Channel founder account |
| `x3.infoline.<#channel>` | Public | User's infoline for a specific channel |

#### Account rows between fork servers: the pull (`MD ?`, `MD +`, `MD .`)

Fork servers keep an account's metadata rows in step by asking each other for them. These lines are fork-only and hop-local: a server sends them only to an IRCv3-aware direct link, accepts them only from a direct link (a line whose source is not the link itself is dropped), and never relays them. The rows of an answer are ordinary stamped account rows:

```
[SERVER] MD =<account> <stamp> <key> <flags> [:<piece>]
```

`<stamp>` is `<ms>.<logical>.<node>`; `<flags>` is `*` (public) or `P` (private) for a live row, with `+` appended on a piece of a value that continues on the next line, and `D` for a deletion marker (no piece).

| Line | Meaning |
|---|---|
| `MD ? <seq> <A\|R> <acct>=<fp>[,<acct>=<fp>…]` | ask, at most 8 accounts; `<fp>` = `<rows>.<16 hex>` |
| `MD ? <seq> R <acct>=+<key>` | next page: rows after `<key>`; exactly one account |
| `MD + <seq> <acct> <key>` | more rows remain after `<key>` |
| `MD . <seq>` | end of the answer |

**Request.** `<seq>` is a decimal sequence number; `0` means untracked. The scope is exactly `A` (rows and read markers) or `R` (rows only). An account name is 1-15 bytes, holds no `=`, `,`, space, CR or LF, and does not start with `:`; the same rule holds for the account of an `MD +` line, and an asker leaves out of its requests (with a warning) a name that breaks it. Every item carries `=`: an item without one (a bare account name) makes the request malformed. A continuation item (`=+<key>`) needs scope `R` and must be the only item; its key runs to the end of the parameter, commas included, and must be a valid wire key. A malformed request gets no answer at all, not even `MD .`; the receiver logs a warning naming the link, at most once per link every 30 seconds with a count of the refusals not logged (`ms_metadata: malformed pull request from <server> ... - dropped (<n> more not logged)`).

**Fingerprint.** For each row: FNV-1a 64 over the key, a 0 byte, the stamp text, a 0 byte, one letter (`*` public, `P` private, `D` deletion marker), a 0 byte, then the value bytes (none for a marker). The row hashes are summed modulo 2^64. The text is `<rows>.<sum as 16 lowercase hex digits>`. It covers the account's live rows and deletion markers of replicable keys (wire-valid keys other than the server's own `last_present`), each key as the store folds it. A server whose walk of the account visits more than 4096 rows, or meets a store error, has no fingerprint for it and asks with the empty account's, `0.0000000000000000`. An account whose stored rows (live rows plus deletion markers) exceed 4096 therefore has no fingerprint on any server: it is never found in step, and every pull of it re-sends all its rows, a page at a time.

**Answer.** Item by item:

- a fingerprint equal to the answerer's own fingerprint of the account: no rows;
- any other fingerprint, and a continuation: one page of up to 128 rows in store key order, live rows and deletion markers paged alike, then `MD + <seq> <acct> <last key sent>` when more rows remain;
- with scope `A`, a fingerprint item (in step or not) is followed by up to 256 of the account's newest read markers as `MR <acct> <target> <ts>`; a continuation never is.

One `MD . <seq>` closes the whole request. A store error is never reported as the end of the rows: a fingerprint the answerer cannot compute is answered with the first page; a walk that fails after sending rows names the last one in `MD +`, so the asker continues from there; a walk that fails before its first row sends nothing for the account. Both are logged. An answerer without a metadata store sends no rows, only `MD .`.

**Asking.** Every fingerprint item carries the asker's own fingerprint of the account, computed when the request is built.

- *Sequence 0* is used by the attach pull and the pull-back. The attach pull runs when an account attaches to a client: scope `A` for a client on this server, `R` for one elsewhere (skipped while that client's link is still bursting), at most once a minute per account, to every IRCv3-aware direct link not bursting. The pull-back is sent by an answering server, scope `R`, for an account whose CLEAR floor is in force, at most once a minute per account per link. An `MD + 0` is followed at once with the continuation. Sequence-0 chains are held in a per-link table of 128 slots only while pages remain: answers on a link arrive in request order, each closed by `MD . 0`, so the asker numbers its requests and counts the closes. A running chain that leaves its slot before its answer has ended (the slot taken by another account's ask while all 128 are running, or the chain expired after 60 s) is logged, at most once per link every 30 seconds with a count: `metadata sync with <server>: chain slot of account <acct> reused for another account's ask before its answer ended (<what>) - asked again at its next attach (<n> more not logged)`, or `chain of account <acct> expired before its answer ended (<what>) ...`. `<what>` is `pages outstanding` when the chain had followed an `MD +` and that continuation's answer had not ended, otherwise `its first answer still outstanding`. The account is asked again on its next attach. The table fills when more than 128 sequence-0 asks are open on one link at once: a netjoin relayed through a link that is not bursting sends one attach pull per logged-in user it introduces, so when a legacy server with more than about 130 logged-in users relinks to one fork server, the second fork server's table toward the first overflows, and each ask past 128 drops a running chain. An `MD + 0` that no chain takes is dropped and logged, at most once per link per 30 s.
- *The end-of-burst sweep* runs when a direct peer's `EB` arrives. The server asks that peer about every account that has a user attached anywhere it can see, local or remote, so each side also asks about the users the other side's burst introduced. Accounts with a local user are asked first (scope `A`), then the accounts with only remote users (scope `R`). Requests go in batches of up to 8 accounts of one scope, under the sweep's own nonzero sequence numbers, one request in flight; a continuation an answer named is sent after that answer's `MD .`, before the next batch. The sweep ends with one log line: `metadata sync with <server>: <n> accounts in <n> requests, <n> pages (<n> in step, <n> rows)`. "In step" counts the accounts answered with no row and no `MD +`; an answerer whose walk failed before its first row looks the same.
- A continuation key must sort after the last key asked after for that account, in the store's key order, and the answer to a continuation must have brought at least one row. Otherwise the asker ends that account's chain with a warning naming the link.

**Burst.** A server with its metadata store open does not put in the link burst a logged-in user's keys that count against the key cap (`METADATA_MAX_KEYS`); `draft/webpush/` keys count against it, so they too arrive by the sweep. The burst still carries the IRCv3 registry keys (avatar, bot, color, display-name, homepage, pronouns, status), the mode-synced keys and the `draft/persistence/` rows as stamped `MD =` rows, every key of a client with no account (`MD !<sessid>`, or by nick), and channel rows. A server without a store bursts the keys it holds in memory, mode-synced keys excepted, at stamp `0.0.0`.

**After a link.** Between the end of the burst and the end of the sweep, an account's keys that count against the cap are not up to date on the receiving server, for the account's local users as for its remote ones: a `GET` there answers from the rows it already holds for that account (the value from before a split, a key deleted elsewhere still present, or "not set" for a key it never held). Accounts with only remote users are asked after the accounts that have a local user. Measured on the test bed with both servers under valgrind: 300 keys arrived within about 10 seconds. The time grows with the number of accounts and keys.

**Store required.** A fork server without a metadata store does not apply the account rows it receives (in the burst, live or pulled) and does not relay them.

**Deploy.** This is a wire change between fork servers: both ends of a link run it or neither does; until both do, neither catches up with the other. A link with only one side upgraded stays up and live rows still cross it, but neither side catches up on what it missed, and the capped keys the upgraded side leaves out of its burst never reach the other. The upgraded side refuses the other's requests (bare account names) and logs them as malformed, as above; the other side refuses the new form without a log line, so the upgraded side's sweep of that link never logs its closing line and its sequence-0 chains on that link expire (logged as above).

Use the same `METADATA_TOMBSTONE_TTL` on every fork server, and the same `STALE_AFTER` on every fork server (the two need not be equal to each other). A fingerprint counts deletion markers, and a marker past its lifetime is still counted and still paged until the periodic purge (`METADATA_PURGE_FREQUENCY`, hourly by default) removes it. A server that has already purged a marker takes it back from a peer that still holds it: a marker over no row is taken, stored and relayed. The purges of different servers run at different moments, so two servers with equal settings can disagree about an account between their purges; a pull in that window re-sends the account's rows both ways and re-creates the marker on the side that had purged it. Servers with different lifetimes disagree in this way for as long as the lifetimes differ. The cost is extra catch-up traffic for an account that attaches inside such a window; no value comes out wrong.

**Example** (a sweep request about two accounts; `alice` is in step, `bob` is not and has more than one page):

```
AB MD ? 17 A alice=12.3f0c9a1b2d4e5f60,bob=0.0000000000000000
AC MR alice #chan 1735128000.123
AC MD =bob 1735128000123.0.2 avatar * :https://example.com/b.png
...                                  (128 rows of bob in store key order)
AC MD + 17 bob cu/k126
AC MR bob #chan 1735128000.456
AC MD . 17
AB MD ? 18 R bob=+cu/k126
AC MD =bob 1735128000123.0.2 cu/k127 * :v127
...
AC MD . 18
```

---

### METADATAQUERY (MDQ) - Phase 29 (NEVER WIRED)

> **Stub Only**: MDQ was designed but never wired end-to-end. Nefarious's RocksDB-backed metadata cache handles offline metadata lookups locally, eliminating the need for S2S queries to X3. The receive-side stub `ms_metadataquery` is registered in `parse.c` (so an MDQ from a peer wouldn't crash), but no code path emits MDQ outbound, and X3 has no incoming MDQ handler. This section is retained for historical reference + as documentation of the reserved token slot.

**Original Purpose**: Query metadata for offline users or cached data from X3 services.

**Original Use Case**: When a client requests metadata for a user not currently online, Nefarious queries X3 (the authoritative source) for persisted metadata.

#### P10 Format

**Query** (Nefarious → X3):
```
[SOURCE] MDQ [TARGET] [KEY|*]
```

**Response** (X3 → Nefarious):
Uses standard MD tokens to return requested metadata.

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| SOURCE | String(2-5) | Server or user numeric |
| TARGET | String | Account name or channel name |
| KEY | String | Specific key to query, or `*` for all keys |

#### Examples

```
# Query all metadata for an account
AB MDQ accountname *

# Query specific key for an account
AB MDQ accountname avatar

# Query channel metadata
AB MDQ #channel *

# Query specific channel key
AB MDQ #channel url
```

#### Multi-Hop Routing

In networks with multiple Nefarious servers between client and X3:

```
Client → ServerA → ServerB → X3
           ↓
    (forward MDQ)
           ↓
         ServerB → X3
           ↓
    (MD response)
           ↓
         ServerB → ServerA → Client
```

Each intermediate server:
1. Checks if X3 is available (via heartbeat detection)
2. If X3 available: forwards MDQ toward X3
3. If X3 unavailable: answers from local RocksDB cache (graceful degradation)

#### Processing

**Sender (Nefarious)**:
1. Client sends `METADATA * GET account key`
2. User not online - check local RocksDB metadata CF
3. Cache miss - send `MDQ account key` toward X3
4. Track pending request with timeout (30 seconds)

**Intermediate (Nefarious)**:
1. Receive MDQ from another server
2. If from services: process as response, deliver to waiting clients
3. If X3 available: forward toward X3 (services server)
4. If X3 unavailable: answer from local RocksDB cache

**Receiver (X3)**:
1. Parse MDQ command
2. Look up metadata in Keycloak/LMDB
3. Respond with MD tokens for each key-value pair
4. MD responses include visibility (`*` public, `P` private)

**Response Handling (Nefarious)**:
1. Receive MD tokens from X3 (IsService check)
2. Cache in local RocksDB metadata CF for future queries
3. Find pending MDQ requests for this target/key
4. Forward METADATA response to waiting clients
5. Clean up request tracking

#### Timeout Handling

- Requests timeout after 30 seconds (`METADATA_REQUEST_TIMEOUT`)
- Maximum 100 pending requests (`METADATA_MAX_PENDING`)
- Expired requests cleaned up in main loop (ping check interval)
- Client notified via `FAIL METADATA TEMPORARILY_UNAVAILABLE`

---

### WEBPUSH (WP) - Phase 30

**Purpose**: Web push (`draft/webpush`) subscription and VAPID key replication between
Nefarious servers.  Subscriptions are stored per **account** on every server; the server
holding a session pushes for it, so every server needs every subscription *and* every key a
subscription may be bound to.  (An earlier design routed pushes through X3 with `WP P`/`WP E`;
that never shipped — the ircd posts to the push service itself.)

**IRCv3 Spec**: https://github.com/ircv3/ircv3-specifications/pull/471

#### The key ring (2026-09-03)

The spec says servers SHOULD rotate VAPID keys and keep old keys for existing
subscriptions.  Every server holds a **ring** of keys: `(id = base64url public key, private
scalar, generation, created, origin server, manual flag)`.  Rings merge by **union** (`WP K`
is idempotent by id and only a key not already held propagates, which terminates the flood).
The **current** key — the one in the `VAPID` ISUPPORT token, used for new registrations — is
never on the wire; every server computes it from its ring with one rule: *highest generation,
then oldest `created`, then id bytes*.  A freshly linked server's boot key (generation 0)
therefore never displaces the network's key; a deliberate rotation mints generation `max+1`
and wins everywhere once it replicates; two sides of a split that both rotated converge on
the older key.  Keys not current are *retired*: they keep signing for the subscriptions bound
to them and are pruned locally once nothing references them past a one-day grace (or past
`FEAT_WEBPUSH_EXPIRE`).

Each subscription is **bound** to the key its client saw: every ISUPPORT emission records the
`VAPID` token's key id on the connection, and `WEBPUSH REGISTER` binds to that (not to the key
current at REGISTER time, which differs across a rotation).  Delivery signs with the bound key.

#### P10 Format

**Key ring entry** (link burst, one per key, before the subscriptions; and on every mint —
scheduled rotation or `WEBPUSH_VAPID_PRIVKEY` import — to all IRCv3-aware peers).  Carries
the **private** scalar: P10 links already carry credentials and are TLS where configured; a
hub fans it out like any burst.
```
[SERVER] WP K [KEY_ID] [GENERATION] [CREATED] [ORIGIN_SERVER] [MANUAL] :[PRIVKEY_BASE64URL]
```
A key whose private scalar does not derive its id is dropped without propagation.

**Register Subscription** (the server the client registered on → all):
```
[SERVER] WP R [ACCOUNT] [ENDPOINT] [P256DH] [AUTH] [ARMED] [KEY_ID|-]
```

**Unregister Subscription** (→ all: a client's `WEBPUSH UNREGISTER` of an endpoint, an id or `*`;
delivery, when the push service says the subscription is gone; PERSISTENCE DETACH for every
endpoint of the account.  NOT the expiry sweep, since fork 19eadfde (2026-12-16): each server
ages its own copy and tells nobody):
```
[SERVER] WP U [ACCOUNT] [ENDPOINT] [REMOVED]
```
`REMOVED` is the unix second of the removal.  Every server the line reaches keeps a removal
marker (account, subscription id, that second) and from then on takes no `WP R`/`WP B` of the
subscription whose `ARMED` is not later than it, does not relay it, and answers its sender with
this same line (sent to that one link), which drops the stale copy there: a server that was
split away during an unregister can no longer bring the subscription back at the relink.  A
server one release older sends and relays the line without `REMOVED`; it is read as a removal
with no time.

**Burst** (on link, one per stored subscription; **relayed onward** since 2026-09-03 so servers
behind the peer learn a split-off leaf's registrations — idempotent at every hop, newer
`ARMED` wins):
```
[SERVER] WP B [ACCOUNT] [ENDPOINT] [P256DH] [AUTH] [ARMED] [KEY_ID|-]
```

**Advertised key** (legacy, advisory): still sent when the current key changes, for peers
that predate the ring.  Ring servers never adopt it — a key you cannot sign with must never be
advertised, or clients register subscriptions nobody can push to.
```
[SERVER] WP V :[VAPID_PUBKEY_BASE64URL]
```

`ARMED` is the unix second of the client's last `WEBPUSH REGISTER`; the receiver keeps the
newer of its own stamp and the peer's, and a record already expired by the RECEIVER's own clock
and `FEAT_WEBPUSH_EXPIRE` (default 0 = no expiry) is not stored, so a burst never brings back
what the sweep there removed.  A burst row that says no arming time is a copy of unknown age:
stored as 0, never stamped, and it replaces no copy held.  `KEY_ID` is the bound key (`-` when
unbound: a pre-ring record, or a connection that never saw a token).  Peers that predate a
field read the shorter prefix and ignore the rest.
Stored form on every server: `endpoint|p256dh|auth|armed|keyid`; pre-ring records are
stamped with the migrated single key at the first boot of the ring code.

#### Subcommand Codes

| Code | Direction | Description |
|------|-----------|-------------|
| `K` | burst + server→servers | One ring key, private half included; propagated only when new |
| `V` | server→servers | Advertised public key (legacy, advisory; fanned out, never adopted) |
| `R` | server→servers | Register push subscription (`ARMED`, `KEY_ID`) |
| `U` | server→servers, or back to one link | Unregister push subscription, with the second of the removal (client by endpoint, id or `*`; push service gone; DETACH; the answer to a `WP R`/`WP B` a removal marker refuses) |
| `B` | link burst, relayed | One stored subscription per line (`ARMED`, `KEY_ID`) |

#### Operations

- `STATS webpush` (oper): store state, current key, every ring key with generation / created /
  origin / manual / references / loaded, rotation period, config-key state, last error.
- `SET WEBPUSH_VAPID_PRIVKEY <b64url scalar>` on **one** server rotates the whole network to
  that key (imported at generation `max+1`, flagged manual); `RESET` demotes it to automatic.
- `FEAT_WEBPUSH_KEY_ROTATE` (default 90 days) — the current key's origin server (or anyone once
  the origin is gone) mints the next generation; manual keys are never auto-rotated.
- A persisted key that fails to load is quarantined under `bad/<name>.<time>` in the store's
  config CF and the next source takes over; setup errors also go to the `SNO_OLDSNO` snomask.

#### Security

- Endpoints must be HTTPS
- Internal/private IPs blocked (localhost, 10.x, 192.168.x, etc.)
- Subscriptions stored per account in the ircd's RocksDB webpush store (every server holds
  every subscription; `FEAT_WEBPUSH_MAX_REGISTRATIONS` caps endpoints per account)
- RFC 8291 encryption (ECDH + AES-128-GCM)
- RFC 8292 VAPID signing (ECDSA P-256), with the key the subscription was registered under
- `WP K` carries private keys: link trust = key trust (hub fan-out included)

---

### AWAY (A) - Presence Aggregation Extension

**Purpose**: User away status management with multi-connection presence aggregation support.

**IRCv3 Specs**:
- https://ircv3.net/specs/extensions/away-notify
- https://ircv3.net/specs/extensions/pre-away

#### Standard P10 Format

```
[USER_NUMERIC] A :[AWAY_MESSAGE]    # Set away with message
[USER_NUMERIC] A                    # Clear away (back/present)
```

#### Extended Format (Away-Star)

```
[USER_NUMERIC] A *                  # Hidden connection (away-star)
```

**Away-Star** is a special away state indicating a "hidden" connection that should not count toward presence aggregation. Mobile clients use this when backgrounded.

#### Examples

```
# User sets normal away
ABAAB A :Be right back

# User clears away (back to present)
ABAAB A

# User sets away-star (hidden/mobile backgrounded)
ABAAB A *
```

#### Presence States

| State | Away Message | Description |
|-------|--------------|-------------|
| Present | (none) | User is actively present |
| Away | Non-`*` message | User is away with message |
| Away-Star | `*` only | Hidden connection (doesn't count as present) |

#### Presence Aggregation (Multi-Connection)

For a connection that belongs to a bouncer session, the IRCd aggregates presence across every connection of that session (not optional since 2026-09-18; the `FEAT_PRESENCE_AGGREGATION` flag that gated it is gone -- a session member on the plain path broadcast a per-connection away from its own numeric, so its siblings saw their own nick go away while WHOIS said present):

| Priority | State | Effective Presence |
|----------|-------|-------------------|
| 1 (highest) | Any connection PRESENT | Account is PRESENT |
| 2 | Any connection AWAY (not away-star) | Account is AWAY |
| 3 (lowest) | All connections AWAY-STAR | Account is hidden |

**Broadcast Suppression**: AWAY broadcasts only occur when the *effective* presence changes, not on every individual connection's state change.

#### Feature Flags

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_AWAY_STAR_MSG` | "Away" | Fallback message for away-star storage |

#### Processing

**Sender (Nefarious)**:
1. Client sends `AWAY [:message]` or `AWAY *`
2. Update local away state
3. If aggregation enabled for logged-in user:
   - Update connection registry
   - Compute effective presence
   - Only broadcast if effective state changed
4. Send `A [:message]` or `A *` to servers

**Receiver (Nefarious/X3)**:
1. Parse `A` token
2. Check for `*` (away-star) vs normal message
3. Update user's away state
4. If aggregation enabled, update presence registry
5. Propagate to other servers

**Pre-Away (Unregistered Clients)**:
Clients with `draft/pre-away` capability can set away state before registration completes:
- `AWAY *` during registration → connection starts as away-star
- Applied when registration completes (`register_user`)

---

### ACCOUNT (AC)

**Purpose**: Account authentication, registration, rename, and deletion between Nefarious and X3 services. Also used for channel rename authorization.

#### Overview

The AC token operates in two modes:
- **Legacy mode**: `[SERVER] AC [USER_NUMERIC] [ACCOUNT] [TIMESTAMP]` (no subcmd)
- **Extended mode** (EXTENDED_ACCOUNTS): Subcmd character in 3rd parameter

Extended mode is used by all current deployments.

**The timestamp field.** `[TIMESTAMP]` (and the `:ts` in the burst's `+r account:ts[:id]`)
is X3's registration date for the account: X3 stamps a user with it when it authenticates
them itself (AuthServ AUTH, the SASL relay), and X3's `handle_account` refuses a later
announcement whose stamp differs from the date it holds — its delete detector, kept while
legacy servers authenticate through X3 (user, 2026-09-24). The fork sends `0` there on
every local Keycloak (SASL) login — Keycloak's creation time is the directory's date, not
X3's — so those logins are never checked against it; the Keycloak id travels in its own
field after it (`AC R|M <account> 0 <id>`, `+r account:0:id`), and is the identity X3
binds the handle to.

#### P10 Formats (Extended Mode)

**Auth Check — Basic (C)** (Nefarious → X3):
```
[SERVER] AC [TARGET_SERVER] C [COOKIE] [ACCOUNT] :[PASSWORD]
```

**Auth Check — With Host (H)** (Nefarious → X3):
```
[SERVER] AC [TARGET_SERVER] H [COOKIE] [HOST] [ACCOUNT] :[PASSWORD]
```

**Auth Check — SASL-style (S)** (Nefarious → X3):
```
[SERVER] AC [TARGET_SERVER] S [COOKIE] [HOST] [AUTHZID] [ACCOUNT] :[PASSWORD]
```

**Auth Allow (A)** (X3 → Nefarious):
```
[X3] AC [TARGET_SERVER] A [COOKIE] [REGISTERED_TIMESTAMP]
```

**Auth Deny (D)** (X3 → Nefarious):
```
[X3] AC [TARGET_SERVER] D [COOKIE] [:[REASON]]
```

**Account Registration (R)** (Both):
```
[SERVER] AC [USER_NUMERIC] R [ACCOUNT] [TIMESTAMP]
```

**Rename Authorization Query (R + RENAME)** (Nefarious → X3):
```
[SERVER] AC [USER_NUMERIC] R [COOKIE] [CHANNEL] RENAME [NEW_CHANNEL]
```

**Account Rename (M)** (Both):
```
[SERVER] AC [USER_NUMERIC] M [NEW_ACCOUNT] [TIMESTAMP]
```

**Account Unregister (U)** (Both):
```
[SERVER] AC [USER_NUMERIC] U
```

#### Subcmd Summary

| Subcmd | Direction | Description |
|--------|-----------|-------------|
| `C` | Nef→X3 | Login-On-Connect auth check (basic) |
| `H` | Nef→X3 | LOC auth check with hostname |
| `S` | Nef→X3 | LOC auth check with SASL authzid |
| `A` | X3→Nef | Auth success (with account creation timestamp) |
| `D` | X3→Nef | Auth failure (with optional reason) |
| `R` | Both | Account set/registration broadcast |
| `R` + `RENAME` | Nef→X3 | Channel rename permission query |
| `M` | Both | Account handle change |
| `U` | Both | Account deletion/logout |

#### Cookie Format

Auth cookies (C/H/S subcmds) use the format from Nefarious's `make_auth_id()`: a combined server fd and sequence number. X3 echoes the cookie back in A/D responses for correlation.

#### RENAME Authorization Flow

When a user requests a channel rename:
1. Nefarious sends `AC [USER] R [COOKIE] [#old] RENAME [#new]` to X3
2. X3's ChanServ checks: channel registered, user authenticated, user has co-owner+ access (level 400+)
3. X3 responds with `AC [COOKIE] A` (allow) or `AC [COOKIE] D :[reason]` (deny)
4. On allow, Nefarious proceeds with the rename operation

#### Legacy Format (EXTENDED_ACCOUNTS disabled)

```
[SERVER] AC [USER_NUMERIC] [ACCOUNT] [TIMESTAMP]
```

No subcmd — account name is in the 3rd parameter directly. Used by older P10 implementations.

#### Examples

```
# LOC auth check with host info
AB AC Az H 42 user@host.com testuser :mypassword

# X3 allows auth
Az AC AB A 42 1735689600

# X3 denies auth
Az AC AB D 42 :Bad password

# Account registration broadcast
AB AC ABAAB R testuser 1735689600

# Channel rename authorization
AB AC ABAAB R 99 #oldname RENAME #newname

# X3 allows rename
Az AC 99 A

# Account rename (handle change)
Az AC ABAAB M newhandle 1735689600

# Account unregister
Az AC ABAAB U
```

---

### MARK (MK)

**Purpose**: Server-to-server propagation of user marks — metadata tags set by the server about connected clients (SSL fingerprints, CTCP version, GeoIP data, DNSBL matches, etc.).

#### P10 Format

```
[SERVER] MK [NICK] [SUBTYPE] [PARAMS...] :[VALUE]
```

Origin must be a server (protocol violation if sent by a non-server source). Propagated to all servers via `sendcmdto_serv_butone`.

#### Subtypes

| Subtype | Wire Format | Description |
|---------|-------------|-------------|
| `SSLCLIFP` | `[SVR] MK [nick] SSLCLIFP :[sha256_fingerprint]` | SSL client certificate fingerprint |
| `SSLCLIEXP` | `[SVR] MK [nick] SSLCLIEXP :[unix_timestamp]` | SSL certificate expiry time |
| `CVERSION` | `[SVR] MK [nick] CVERSION :[version_string]` | CTCP VERSION reply |
| `GEOIP` | `[SVR] MK [nick] GEOIP [CC] [country_name] [:[city]]` | GeoIP location (5 or 6 params) |
| `WEBIRC` | `[SVR] MK [nick] WEBIRC :[gateway_info]` | WebIRC gateway identifier |
| `DNSBL_DATA` | `[SVR] MK [nick] DNSBL_DATA :[mark_data]` | DNSBL match data (alias of MARK) |
| `MARK` | `[SVR] MK [nick] MARK :[tag_text]` | Generic mark/tag (adds to marks list) |
| `KILL` | `[SVR] MK [nick] KILL :[exemption]` | Kill block exemption |
| `DNSBL` | `[SVR] MK [nick] DNSBL [modes]` | DNSBL mode flags |

#### X3 Processing

X3 handles these subtypes in `cmd_mark()`:

| Subtype | X3 Action |
|---------|-----------|
| `SSLCLIFP` | Stores fingerprint in `user->sslfp`, triggers `nickserv_do_autoauth()` for SASL EXTERNAL certificate-based auto-login |
| `SSLCLIEXP` | Stores certificate expiry in LMDB via `x3_lmdb_certexp_set()` (requires `WITH_MDBX`) |
| `CVERSION` | Stores in `user->version_reply`; WebTV clients (`WebTV;*`) get `no_notice` flag |
| `DNSBL_DATA` / `MARK` | Appends to `user->marks` list (server type >= 9) or sets `user->mark` (older) |
| `GEOIP` | Accepted but no processing |
| `WEBIRC` | Accepted but no processing |
| `DNSBL` | Accepted but no processing |

#### X3 Sending Marks

X3 sends marks via `irc_mark()` in two formats depending on server type:

**Server type >= 9** (current):
```
[X3] MK [nick] MARK :[mark_name]
```

**Server type < 9** (legacy, with fakehost):
```
[X3] MK [nick] DNSBL +m [mark].[hostname]
[X3] MK [nick] DNSBL_DATA [mark_name]
```

#### Examples

```
# Server sends SSL fingerprint after TLS handshake
AB MK testuser SSLCLIFP :a1b2c3d4e5f6...

# Server sends certificate expiry
AB MK testuser SSLCLIEXP :1735689600

# Server sends CTCP VERSION result
AB MK testuser CVERSION :HexChat 2.16.1 [x86_64/Linux]

# Server sends GeoIP data
AB MK testuser GEOIP US United States :San Francisco

# X3 sends a mark
Az MK testuser MARK :authenticated
```

---

### MULTILINE (ML) - Phase 31

**Purpose**: Propagate multiline message batches between servers (S2S relay).

**IRCv3 Spec**: https://ircv3.net/specs/extensions/multiline

#### P10 Format

**Start Batch + First Line**:
```
[USER_NUMERIC] ML +batchid target :first_line
```

**Normal Continuation**:
```
[USER_NUMERIC] ML batchid target :line
```

**Concat Continuation** (line should be concatenated to previous without newline):
```
[USER_NUMERIC] ML cbatchid target :line
```

**End Batch**:
```
[USER_NUMERIC] ML -batchid target :
```

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| USER_NUMERIC | String(5) | 5-character sender numeric |
| batchid | String | Unique batch identifier |
| target | String | Channel name or user nick |
| :line | String | Message text (may be empty for end) |

#### Batch ID Format

```
[USER_YXXID][TIMESTAMP]
```

Example: `AzAAB1735308000` (user AzAAB, Unix timestamp)

#### Modifier Prefixes

| Prefix | Meaning |
|--------|---------|
| `+` | Start new batch (includes first message) |
| `-` | End batch (text may be empty) |
| `c` | Concat continuation (no newline separator) |
| (none) | Normal continuation (newline separator) |

#### Examples

```
# User ABAAB sends multiline to #channel
ABAAB ML +ABAAB1735308000 #channel :First line of message
ABAAB ML ABAAB1735308000 #channel :Second line
ABAAB ML cABAB1735308000 #channel :continued without newline
ABAAB ML -ABAAB1735308000 #channel :

# User ABAAB sends multiline to user BBAAC
ABAAB ML +ABAAB1735308001 BBAAC :Hello
ABAAB ML ABAAB1735308001 BBAAC :This is a multiline message
ABAAB ML -ABAAB1735308001 BBAAC :
```

#### Processing

**Sender (Nefarious - originating server)**:
1. Client completes multiline BATCH with `-batchid`
2. `process_multiline_batch()` validates target and permissions
   - A DM goes as `ML` only when the whole way to the target's server carries it (`ml_route_carries_multiline()`: every hop IRCv3-aware and announced `ML`). Otherwise the originating server sends the bounded fallback itself as ordinary `P`/`O` lines marked `,F<batch msgid>` (since 253218e0). A line too long for its relayed form is split into concat parts when the batch is accepted.
3. Delivers to local clients (as BATCH for multiline-capable, individual PRIVMSG otherwise)
4. For a channel, to each server link with a member behind it, once (`ml_channel_links()`): a multiline link gets the whole batch back to back -- `ML +batchid target :first_line`, the continuation lines (`ML batchid` / `ML cbatchid`), then `ML -batchid target :` -- and a legacy link gets the fallback PRIVMSGs. A DM goes toward the target's server.

**Receiver (Nefarious - remote server)**:
1. `ms_multiline()` receives ML command
2. On `+`: Creates `S2SMultilineBatch` struct, stores first line; for a channel batch it fixes the batch's relay route there: the multiline links with a member of the channel behind them, never the source (W5 Task 13)
3. Propagates the line: a channel batch's lines go to exactly the links in its route, compared by pointer with the live downlinks (a link gained mid-batch gets nothing of it; one that lost its members still gets the end); a line of a batch this server has no record of goes to the links with a member now; a channel unknown here goes nowhere; a DM batch goes to every multiline link but the source
4. On normal/concat: Adds line to batch with concat flag
5. On `-`: Delivers batch to local clients via `deliver_s2s_multiline_batch()`, sends the fallback PRIVMSGs to legacy links with members, and stores a channel batch only past the storage gate (a member of ours in the channel, and `CHATHISTORY_REQUIRE_AUTH`)
6. Frees batch structure

**Batch Storage**:
- Pending batches stored in `s2s_ml_batches[]` array
- Maximum `MAXCONNECTIONS` concurrent batches
- Batches include: sender, target, message list, concat flags

#### Related Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_MULTILINE_MAX_BYTES` | 16384 | Maximum total bytes in multiline message (the draft's `max-bytes`: the text plus one byte per joining line feed) |
| `FEAT_MULTILINE_MAX_LINES` | 100 | Maximum lines in multiline message |
| `FEAT_CLIENT_BATCH_TIMEOUT` | 30 | Seconds before a client's own batch times out (below 1 acts as 1; no "never"). Client-side only: the meter that judges a client's batch (`MULTILINE_METER_WINDOW`) is per server, and nothing of it is sent between servers |

---

### CACHEINVAL (CI) - SASL Cache Coherence

**Purpose**: Cross-server invalidation of SASL auth caches (negative + positive) when a user's credentials change at the IdP. Sent by the server that received the webhook event so peers drop their stale entries; legacy peers without a `CI` handler silently ignore the token.

#### P10 Format

```
[SERVER] CI <username>                                   (purge by name)
[SERVER] CI <username|*> <kc_id>                         (purge by name and Keycloak id; plan 2)
[SERVER] CI <names|*> <kc_id|*> <event_id> <kind>        (one relay per event; plan 4)
[SERVER] CI <names|*> <kc_id|*> <event_id> <kind> B      (a catch-up line at end of burst; plan 4)
```

| Field | Type | Description |
|---|---|---|
| names | String | The account names the sender resolved for the subject, comma-joined (the payload's, the names its id purge dropped, the account of every client carrying the id), or `*` |
| kc_id | String | The subject's compact Keycloak id (22 chars, `account_id_valid`), or `*` |
| event_id | String | The Keycloak event id (1-39 chars of `[A-Za-z0-9._:-]`), the network-wide dedupe key |
| kind | Char | `D` delete, `X` disable, `R` admin reset, `C` credential removed, `E` enable, `P` purge only |
| B | Marker | Present on a catch-up line only; it travels one link and is stripped when forwarded |

#### Processing

Receiver (`ms_cacheinval` in `ircd/sasl_webhook.c`):
1. One or two parameters: the older forms. Purges by name (unless `*`) and by id (when valid), forwards unchanged, no dedupe.
2. Five or six parameters: `webhook_relay_parse` refuses an event id or kind that may not travel the wire, an empty name slot, or a marker other than `B`; a refused line purges what it names and is not forwarded (a warning once a minute).
3. Otherwise the event id is recorded in the applied-events log (`webhook_eventlog.c`); an id already there is dropped and counted, not forwarded.
4. A new id: every name in the slot is purged; the id purge runs and its dropped names are added; the account of every client carrying the id is added (resolution is global, replicas included); for `D` and `X` the local deauth walk runs over those names (the classifier skips clients this server does not own); then the plain five-parameter form is forwarded to every IRCv3-aware server (`sendcmdto_serv_butone_v3`).
5. A catch-up line (`B`) is applied like a relay and counted separately.

The receive handler is registered for SERVER messages only.

#### When it's emitted

- **Webhook arrival**: every ircd receives every Keycloak event directly (the SPI's URL list names them all). The receiver resolves the subject's names, purges its own caches, sends ONE five-parameter `CI` to every IRCv3-aware server, and deauths only the sessions it owns. Without a usable event id (a synthetic event without one) the older forms go instead.
- **End of burst**: `sasl_webhook_link_catchup` (called from `ms_end_of_burst` beside the strict-presence sync) sends a newly linked IRCv3-aware peer the applied-events log of the last `WEBHOOK_EVENTLOG_WINDOW` as catch-up lines, oldest first, at most `WEBHOOK_EVENTLOG_SIZE`; a disable superseded by a later enable of the same subject goes as `P`.
- See `sasl_webhook.c:nef_webhook_handle_event` for the dispatch table; CACHEINVAL coverage matches the SASL auth-cache shape (currently username-keyed; account-rename events do not need CI since the auth path is keyed on the credential).

#### Legacy interop

Legacy P10 servers don't know `CI`. They'll either treat the unknown token as a no-op (matching `m_ignore` registration) or drop the line entirely. Either is correct — they don't have the libkc cache to invalidate. The `sasl` capability advertisement that pre-dates CACHEINVAL stays consistent because CI invalidation is silently lossy on those peers; in a mixed network, expect occasional "stale auth from legacy leaf" symptoms only when an event would have invalidated and the user is connected through a legacy node.

---

### GITSYNC (GS) - Native Git Configuration Distribution

**Purpose**: Centralized distribution of network configuration (K-lines, G-lines, quarantines) via git, with optional TLS certificate synchronization.

**Status**: Standard in `ircv3.2-upgrade`. The original development branch `feature/native-dnsbl-gitsync` has been merged.

#### P10 Format

```
[SERVER] GS <target> <subcommand> [params...]
```

#### Subcommands

| Subcommand | Parameters | Description |
|------------|------------|-------------|
| `force` | - | Trigger immediate sync |
| `status` | - | Report sync status |
| `pubkey` | [pem] | Display SSH public key (optionally from PEM cert) |
| `hostkey` | [reset] | Show/reset SSH host fingerprint |

#### Server-to-Server Routing

The GS command can target specific servers or broadcast:

```
# Trigger sync on local server
AB GS AB force

# Trigger sync on remote server CD
AB GS CD force

# Trigger sync on all servers
AB GS * force
```

#### Examples

```
# Request immediate sync
AB GS AB force

# Get sync status
AB GS AB status

# Display SSH public key
AB GS AB pubkey

# Extract public key from SSL certificate
AB GS AB pubkey pem

# Show SSH host fingerprint (TOFU)
AB GS AB hostkey

# Clear stored host fingerprint
AB GS AB hostkey reset
```

#### Configuration

| Feature | Default | Description |
|---------|---------|-------------|
| `FEAT_GITSYNC_ENABLE` | FALSE | Enable GitSync |
| `FEAT_GITSYNC_INTERVAL` | 300 | Sync interval in seconds |
| `FEAT_GITSYNC_REPOSITORY` | "" | Git repository URL (SSH) |
| `FEAT_GITSYNC_BRANCH` | "origin/master" | Git branch to track |
| `FEAT_GITSYNC_SSH_KEY` | "" | Path to SSH private key |
| `FEAT_GITSYNC_LOCAL_PATH` | "" | Local path for git clone |
| `FEAT_GITSYNC_CONF_FILE` | "gitsync.conf" | Output config file |
| `FEAT_GITSYNC_CERT_TAG` | "" | Git tag containing TLS certificate |
| `FEAT_GITSYNC_CERT_FILE` | (SSL_CERTFILE) | Path to write certificate |
| `FEAT_GITSYNC_HOST_FINGERPRINT` | "" | SSH host fingerprint (TOFU) |

#### Certificate Distribution via Git Tags

Certificates can be stored as git tags and automatically synchronized:

1. Create cert tag: `git tag -f servername-cert $(cat cert.pem | git hash-object -w --stdin)`
2. Push tag: `git push origin servername-cert`
3. Configure: `GITSYNC_CERT_TAG = "servername-cert"`
4. On sync: Certificate extracted and written to `GITSYNC_CERT_FILE` (defaults to `SSL_CERTFILE`)
5. If changed: Server triggers SSL reload via `ssl_reinit()`

#### Security Features

- SSH key auto-generation with atomic file creation (TOCTOU protection)
- TOFU (Trust On First Use) for SSH host verification
- Path validation to prevent directory traversal
- Secure fork/exec pattern (no shell injection)

---

### BOUNCER_SESSION (BS)

**Purpose**: Synchronize bouncer session state across servers. When the built-in bouncer (`draft/bouncer` CAP) is enabled, sessions are tracked globally so that a user can resume a session from any server in the network.

#### P10 Format

```
[SERVER] BS [SUBCMD] [ACCOUNT] [SESSION_ID] [PARAMS...] [:[CHANNELS]]
```

#### Subcmds

| Subcmd | Direction | Description |
|--------|-----------|-------------|
| `C` | Broadcast/Burst | Create session (new or burst existing) |
| `A` | Broadcast | Client attached to session |
| `D` | Broadcast | Client detached from session |
| `X` | Broadcast | Session destroyed |
| `U` | Broadcast | Update session metadata |
| `O` | Broadcast/Burst | The oper grant a session's record keeps (set or clear) |

#### Wire Formats

**Create — Active Session (C)**:
```
[SERVER] BS C [ACCOUNT] [SESSID] [TOKEN] active [CREATED_TS] [ATTACH_COUNT] [TOTAL_ACTIVE] :[CHANNELS]
```

**Create — Holding Session (C)** (disconnected, waiting for resume):
```
[SERVER] BS C [ACCOUNT] [SESSID] [TOKEN] holding [CREATED_TS] [DISCONNECT_TS] [ATTACH_COUNT] [TOTAL_ACTIVE] :[CHANNELS]
```

**Attach (A)** — client connected to existing session:
```
[SERVER] BS A [ACCOUNT] [SESSID] [CLIENT_NUMERIC]
```

**Detach (D)** — client disconnected from session (session enters hold):
```
[SERVER] BS D [ACCOUNT] [SESSID] [GHOST_NUMERIC] [DISCONNECT_TS] :[CHANNELS]
```

**Destroy (X)** — session removed:
```
[SERVER] BS X [ACCOUNT] [SESSID]
```

**Update (U)** — session metadata changed:
```
[SERVER] BS U [ACCOUNT] [SESSID] [FIELD]=[VALUE]
```

Currently only `name=<value>` is implemented for session rename.

**Oper grant (O)** — the grant a restart of the session's holder gives back:
```
[SERVER] BS O [ACCOUNT] [SESSID] [GRANTED_TS] [OPER_NAME] [kcid=<KEYCLOAK_ID>]    set
[SERVER] BS O [ACCOUNT] [SESSID]                                                clear
```
A grant is the record only: it opers nobody.  Since fork 19eadfde (2026-12-16) the set form names the
Keycloak user the grant was MADE for in a last word `kcid=<id>` (absent when it was made for a user
nobody named: a services login, or a server one release older; a relay passes the word it got, and a
malformed word drops the line).  A receiver records a grant only on a record under that session id
whose Keycloak user is not another one; otherwise it forwards the line and logs "not applied" (two
users' sessions can share an id after a delete and recreate during a split).  A grant that names
nobody is not recorded on a record that took a Keycloak id at or after the grant's time.  The clear
names nobody and applies to every record under the id; it de-opers the session's user on its own
server, which is why a session that takes an id drops its stored grant locally and sends no clear.

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| ACCOUNT | String | Account name owning the session |
| SESSID | String | Unique session identifier |
| TOKEN | String | Session authentication token |
| CREATED_TS | Number | Unix timestamp of session creation |
| DISCONNECT_TS | Number | Unix timestamp of last disconnect (holding only) |
| ATTACH_COUNT | Number | Number of clients attached to this session |
| TOTAL_ACTIVE | Number | Total active sessions for this account |
| CHANNELS | String | Space-separated channel list |
| CLIENT_NUMERIC | String(5) | 5-character user numeric |
| GHOST_NUMERIC | String(5) | Numeric of the ghost (shadow) client |

#### Session States

| State | Description |
|-------|-------------|
| `active` | At least one client is connected to the session |
| `holding` | No clients connected; session is held for potential resume |

Holding sessions have a configurable TTL (`FEAT_BOUNCER_SESSION_HOLD`). When the TTL expires, the session is destroyed via `BS X`.

#### Burst Behavior

During server link burst (`bounce_burst()`), all local sessions are sent as `BS C` messages with full state:
- Active sessions include current channel list and attach count
- Holding sessions additionally include the disconnect timestamp

This ensures the remote server has complete session state after linking.

#### Examples

```
# New active session created for user "alice"
AB BS C alice sess1 tok123abc active 1735689600 1 1 :#general #dev

# User resumes session from another server
CD BS A alice sess1 CDAAB

# User disconnects — session enters hold
AB BS D alice sess1 ABAAB 1735693200 :#general #dev

# Session TTL expires — session destroyed
AB BS X alice sess1

# Session renamed
AB BS U alice sess1 name=Work Session
```

---

### BOUNCER_TRANSFER (BX)

**Purpose**: Per-alias and per-event signalling tied to a bouncer session — alias introduction, destruction, primary promotion (cross-server seamless session move), and per-alias state sync (nick changes, identity updates, snomask, visibility, message echo).

BX is the granular per-client counterpart to the session-level `BS`. Where `BS` carries session lifecycle (create / attach / detach / destroy / update), BX carries everything that varies *per alias-connection* within a session — and the cross-server seamless-move handshake.

**Authoritative reference for the design model and invariants is** `nefarious/.claude/skills/bouncer-architecture/SKILL.md`. Read it first when touching any `bounce_alias_*` handler or the BX dispatch path; the invariants there (e.g. "hs_state = BOUNCE_ACTIVE must be set in both `bounce_promote_alias()` AND the BX P receive handler", or "the reconcile yield must broadcast Q, not suppress via FLAG_KILLED") are load-bearing.

Dispatched by the BX top-level handler at [bouncer_session.c:6831](../testnet/nefarious/ircd/bouncer_session.c#L6831). Unknown subcommands are forwarded peer-to-peer rather than dropped, so a future BX subcommand introduced on one node propagates through older intermediates to a target that does understand it.

#### P10 Format

```
[SERVER] BX [SUBCMD] [PARAMS...]
```

#### Subcmds

| Subcmd | Direction | Handler | Description |
|---|---|---|---|
| `C` | Broadcast | `bounce_alias_create` | Introduce an alias — used INSTEAD of N for aliases so legacy peers silently drop rather than create a real client |
| `X` | Broadcast | `bounce_alias_destroy` | Silently destroy an alias (no Q propagation). Sent on alias exit |
| `P` | Broadcast | `bounce_alias_promote` | Promote an alias to primary (cross-server seamless session move) |
| `N` | Broadcast | `bounce_alias_nicksync` | Sync a nick change on the alias |
| `U` | Broadcast | `bounce_alias_update` | Update per-alias mutable identity state (away, caps, last-active, etc.) |
| `E` | Targeted | `bounce_alias_echo` | Deliver a single-line PM echo to a session member on another server |
| `M` | Targeted | `bounce_alias_multiline_echo` | Deliver a `BATCH +multiline` PM echo (chunked) to a session member on another server |
| `K` | Broadcast | `bounce_alias_snomask` | Sync the snomask to an oper-status alias |
| `V` | Broadcast | `bounce_alias_visibility` | Sync per-alias channel-membership visibility (M4b alias channel-roster sync) |
| `W` | Targeted (toward the primary's server) | BX W handler (`nick_request_action`) | A device's nick REQUEST to its session primary's server (single writer); `… R` returns it to a device promoted meanwhile. See below |

#### Nick changes by a bouncer device: SERVER flag `N` and `BX W` (single writer, November 2026)


#### SERVER flag `N` — nick writer

| Letter | Meaning | Sent | Relayed |
|---|---|---|---|
| `N` | The server is the one writer of its session users' nicks: it handles `BX W` (a bouncer device's nick request) and answers it. | Always, in the server's own SERVER line (`+[h]6[o]vF[H]N`); no feature switch, so both ends of a route reach the same answer. | Repeated by fork servers that know it when they relay another server's SERVER line (link time, burst, remote introduction). Legacy servers never repeat unknown letters; older fork servers repeat only the letters they know. |

A route is a *nick-writer route* when every server from the primary's server (included) up to the sender's own link is IRCv3-aware (`v`) and announced `N` (`nick_writer_route()`). One hop without it makes the route fail for every server behind it.

#### `BX W` — a bouncer device's nick request

```
<DS> BX W <device YYXXX> <nick> <ts>          request
<S>  BX W <device YYXXX> <nick> <ts> R        return (device promoted meanwhile)
```

- **Sent by** the device's server DS when a local bouncer device sends `NICK` and its session primary P is on another server reached by a nick-writer route. DS renames nothing and relays nothing. Before sending, DS refuses locally only: a nick held on DS by a registered client or a server (433), the device's own NICKDELAY on its own connection (438 + bounce NICK), a burst-gated link toward P (438). `<ts>` is DS's time; it identifies the request (with the nick) for a return.
- **Routed** toward `cli_from(P)` with `sendcmdto_one`; middle servers forward it unchanged toward P. Only crosses links whose far end announced `N`: never reaches a legacy server or X3.
- **Accepted only** from the device's own server (`cli_user(device)->server == source`) over the device's direction (`cli_from(device) == link`), never naming a client of the receiver. Anything else is a protocol violation: dropped, never forwarded, logged at WARNING, and announced with a DESYNCH wallops at most once a minute per sending link (with a count of the suppressed ones). Before any of that every `BX W` is validated where it arrives: the nick must pass the nick rules, `<ts>` must be all digits, and a sixth parameter must be exactly `R`; a malformed or truncated line is dropped quietly (INFO). Races (device gone; primary back the way the request came; a return that no longer matches) are dropped and logged at INFO, never as a violation.
- **The primary's server** (P is its client, a held ghost included) judges with every rule a local `NICK` by P would meet: invalid nick or one longer than its `NICKLEN` feature → 432; juped, held there by a registered user or by a login still registering, or the CTCP-versioning nick → 433 (never a KILL); channel ban → 437; P's NICKDELAY → 438; a plain unregistered local holder gives way as for any rename. Accepted: `<P> N <nick> <ts>` to **every** link (the request's included), TS stamped by P's server, one msgid and time minted there, plus `BX N` to IRCv3 links. Refused: the numeric to the device's numeric only (no correction: nothing was renamed).
- **Return:** a server that finds the device promoted (no longer an alias) on the side the request came from sends it back once, marked `R`, sourced from itself. Servers on the way forward it toward the device; the device's own server applies it as the device's own `NICK` only if all of these hold: the client is now the primary of a session of its own; it asked for exactly that nick (byte-for-byte) at that `<ts>` within the last 60 s; the return arrives over the link the request went out on; and the request has not been answered or superseded. The remembered request (one per device, on the device's own connection) is forgotten when its outcome arrives (the accepted `N`, or a refusal numeric), when the client renames itself, and when a return is applied, so a return is taken at most once and never undoes a newer rename. A returned request is not charged NICKDELAY a second time.

#### Fallback (route without `N`)

DS renames at once and relays `<device> N <nick> <ts>` toward P (the alias numeric only over an IRCv3-aware link) and `<P> N <nick> <ts>` elsewhere. P's server, if it has `N`, judges the alias-numeric request the same way and answers toward the request's link with `<P> N <resulting nick> <lastnick ts>` (fresh msgid): a correction after a refusal, a no-op or tie-breaker after an acceptance; the refusal numeric goes to the device over an IRCv3-aware link.

#### Production hops (F2 —fork— F1 —legacy— L, X3 behind L)

| Case | F2↔F1 | F1→L (→X3) |
|---|---|---|
| D on F2, P on F1, accepted | F2→F1 `BX W`; F1→F2 `P N` + `BX N` | one `P N` |
| D on F2, P on F1, refused | F2→F1 `BX W`; F1→F2 numeric to D | nothing |
| D on F1, P on F2, accepted | F1→F2 `BX W`; F2→F1 `P N` + `BX N` | F1 relays the one `P N` |
| D on F1, P on F2, refused | F1→F2 `BX W`; F2→F1 numeric to D | nothing |
| P's server old (no `N`) | fallback: alias `N` to P's server, rename at once | as before |
| D's server old | old DS renames at once; new P's server answers (correction / tie-breaker) | the rename, and a correction if refused |



#### Wire Formats

**Create (C)** — introduce a new alias for an existing session:
```
[SERVER] BX C [PRIMARY_NUMERIC] [ALIAS_NUMERIC] [ACCOUNT] [SESSID] :[CHANNELS]
```
Emitted by the alias's home server when the client completes registration and is recognised as an additional connection to an existing session. Receivers create a `Client` flagged `IsBouncerAlias`, with `cli_user->alias_primary` set to PRIMARY_NUMERIC's client. The alias does *not* go through the normal N path — legacy peers without a BX handler drop the message and never know the alias exists, which is the intended behavior.

**Destroy (X)** — silently remove an alias:
```
[SERVER] BX X [ALIAS_NUMERIC]
```
Emitted from `exit_client()` for an `IsBouncerAlias` client. No Q follows on the wire for BX-aware peers (the alias was never on the network as a primary; legacy peers have nothing to clean up).

**Promote (P)** — cross-server seamless primary swap:
```
[SERVER] BX P [OLD_NUMERIC] [NEW_NUMERIC] [SESSID] [NICK]
```
Emitted when an alias is promoted to primary on its server (e.g. the previous primary exits and a local alias is the best successor). The receive handler is dual-mode:
- If the local NEW_NUMERIC is already an alias (CHFL_ALIAS in its channels), it clears CHFL_ALIAS and applies mode flags from OLD_NUMERIC's memberships.
- If the local NEW_NUMERIC has no channel memberships (legacy or sequential-swap case), it transfers memberships from OLD_NUMERIC to NEW_NUMERIC and renames NEW_NUMERIC to NICK.

In both modes the receiver must also set the session's `hs_state = BOUNCE_ACTIVE` to mirror the sending side; missing this destroys the session on disconnect (bouncer-architecture invariant #1).

**Rebind told (B)** — a held ghost reused in place for another server's client (fork `8bf19b71`):
```
[SERVER] BX B [OLD_NUMERIC] [SESSID] [L|H] :[NICK] [HOPS] [TS] [USER] [HOST] [+MODES [ARGS]] [IP] [NEW_NUMERIC] :[REALNAME]
```
Emitted by the server that held a session's ghost when another server's `N` introduces a client of the same session and the ghost is renumbered in place (a rebind). That `N` is relayed to nobody, so this line is how the other fork servers learn the new numeric; legacy links are told by `BX P`. `L`: the client is live on its server; `H`: it is held there.

- **The `N` is one trailing parameter**, from its nick on, and the receiver splits it again as the parser splits a line. `parse_server()` splits a server line into at most `MAXPARA` (15) parameters and the last takes the rest; an `N` has up to 14, so with the four in front its tail would merge. The text from the subcommand letter on is at most 504 bytes: a longer one gives up bytes of the realname only (cut between characters), and an `N` that does not fit with an empty realname is not told (the rebind still happens; WARNING).
- **Sent** to every fork link but the one the `N` came over, and but a link whose burst is still held back, while the ghost still carries OLD_NUMERIC and before any other line names NEW_NUMERIC.
- **Receiver:** tells its own legacy links `BX P`, renumbers its copy of OLD_NUMERIC in place and applies the `N` with the function the rebinding server ran (so every server ends with the same client, the shown host included), sets the session record (`L` live, `H` held by the new server), passes the line on under its original source, and announces its own devices of the session again.
- **Refusals:** a line that is not what the rebinding server says stops there with a WARNING and is not passed on (source not a server; OLD_NUMERIC not the source's own; NEW_NUMERIC's server unknown, the receiver, not behind the link the line came over, or the source itself; an IP that does not decode). A line refused only for what the receiver's own copy lacks (no such client, a device, NEW_NUMERIC in use) is passed on. A line that is not whole is dropped.
- **Skew:** a fork server without the handler changes nothing and forwards the bare letter, which the next server drops; it and the servers behind it keep OLD_NUMERIC, as before this line existed. No flag, no deployment order.
- **NEW_NUMERIC's server not known to the receiver** (it left there while the line was on its way; fork `48c1c31e`): the line still stops, and the receiver ends its copy of OLD_NUMERIC (a user, never a device) as a user of a split server leaves: a `Q` (`*.net *.split`) in the source's name to every link but the one the line came over, under one msgid and time on all of them, never a KILL. Its own record of that session goes first, with no `BS X` and no `BX P` (the session lives on at the source), and a device of its own on that record leaves before the copy (`BX X`). The source gave OLD_NUMERIC up and nothing it sends would end the copy; left alone it stayed until that numeric was reused, and the returning client's `N` made a pair with it that no line settled. A stock legacy server's `BX P` reader has the same gap and keeps OLD_NUMERIC (not fixed).

Full detail: `nefarious/.claude/skills/p10-protocol/SKILL.md`, "Bouncer rebind told: `BX B`".

**SERVER flag `K` — relay rules** (fork `e3b85a34`, December 2026; `FLAG_RELAY_RULES`). No line changes with it; it is one more letter in the SERVER flags word (`+[h]6[o]vF[H]NS[K]`).

- **Meaning:** the server follows the relay rules for two same-nick clients of one bouncer session met across a server that hosts neither: it follows the N a yielding server relays with no hold mark at one nick timestamp, where a server without the rules answers with a KILL.
- **Announced** in a server's own SERVER line only while `P10_MESSAGE_TAGS` is on, as `H` is: a relayed N is followed by the session id on it (`,S`), and a server with the tags off sends none (it still reads a region it is sent). One writer for a server's own letters, `server_own_flags()`.
- **Relayed** with another server's SERVER line by a server that knows the letter. An older fork server never repeats it, so every server behind such a hop is seen with `F` and without `K`. A legacy server repeats no fork letter, so a fork server behind one is seen as a legacy server and is not counted; X3 only tests that the flags word starts with `+`.
- **Read in one place:** a server between two copies declines an N only while every server it knows of that announces `F` announces `K` too (the server tree as it is at that N; a server whose SERVER line has not been read yet is not in it). Otherwise the classic collision rules decide, as before the letter existed (at one nick timestamp both clients end).
- **Runtime change** of `P10_MESSAGE_TAGS`: the link must be made again for the letter to follow, as for `H`.
- **Sunset:** when no fork build before it is left, the check goes first and the letter one release later.

Full detail: `nefarious/.claude/skills/p10-protocol/SKILL.md` (SERVER flag `K`) and `nefarious/.claude/skills/bouncer-architecture/SKILL.md` ("A server between two copies declines the N its client keeps against").

**Nick Sync (N)** — alias nick change:
```
[SERVER] BX N [PRIMARY_NUMERIC] [NEW_NICK] [TS]
```
Emitted when the primary changes nick; aliases on other servers must adopt the new nick. Carries the primary's numeric (not the alias's) because the nick is a session-wide property.

**Identity Update (U)** — per-alias mutable state:
```
[SERVER] BX U [ALIAS_NUMERIC] [FIELD]=[VALUE]
```
Mutable fields piggybacked through this token include AWAY, capability advertisements, `last_active`, and similar per-alias bookkeeping. Format mirrors `BS U` for consistency (`field=value`).

**Echo (E)** — PM echo delivery to a remote session member:
```
[@A<TIME><MSGID>[,C<CLIENT_TAGS>] ][SERVER] BX E [TARGET_NUMERIC] [PRIMARY_NUMERIC] [P|O] [PM_TARGET] [MSGID|*] :[TEXT]
```
When a session has connections on different servers and one of them sends a PM, the session's other connections see it too, so the conversation is complete on every device. BX E is the wire encoding of that cross-server copy (`bounce_echo_pm_to_session`). It is only emitted toward, and only delivered to, a member that negotiated `echo-message` (2026-09-15): the copy is sourced from the user's own nick, and a client without echo-message files it under its source, i.e. a query window with the user's own nick (BX M has the same gate). TARGET_NUMERIC is the member that receives the copy, PRIMARY_NUMERIC the session's primary (the copy's source), `P`/`O` the PRIVMSG/NOTICE token, PM_TARGET the original recipient's nick, MSGID the message's msgid (`*` on the per-line multiline fallback lines after the first).

Since #229 (2026-11) the line carries the sender's client-only tags (`+draft/reply`, `+evilnet.github.io/edit`, ...) and the message's time in the S2S compact tag region, `@A<time><msgid>[,C<client_tags>]` (`sendcmdto_one_region`), whole up to 4094 bytes and outside the 510-byte body; only toward an IRCv3-aware link with `P10_MESSAGE_TAGS` on and only with a 14-character msgid (the bare line otherwise). Since #163 the region goes with or without client tags (`@A<time><msgid>` alone when there are none), so the receiver reads the copy's time from the region -- where a peer clock running too far ahead has already been replaced by its own on arrival -- and not from the msgid, which still carries the origin's clock. The receiver (`bounce_alias_echo`) uses the region only when it is the current line's own and names the same msgid as the MSGID parameter (`bounce_bx_event_pick`; a line deferred until its BX C arrives keeps its own copy for the replay). Otherwise it takes the time the msgid carries and no client tags. It delivers through `sendcmdto_one_delivery` with that event armed: the recipient's msgid and `@time` to the millisecond, the client tags only to a device with `message-tags` (decided on the device's own server), never the device's label or a batch it has open. A middle fork hop re-sends the line with the region under the same guard.

**Multiline Echo (M)** — chunked PM echo for `BATCH +draft/multiline`:
```
[@A<TIME><MSGID>[,C<CLIENT_TAGS>] ][SERVER] BX M +[BID] [ALIAS_NUM] [PRIMARY_NUM] [P|O] [TARGET_NICK] [MSGID|*] [@CTAGS] :[LINE]   (start + first line)
[SERVER] BX M [BID] [ALIAS_NUM] :[LINE]                                                                                         (interior line)
[SERVER] BX M c[BID] [ALIAS_NUM] :[LINE]                                                                                        (concat continuation)
[SERVER] BX M -[BID] [ALIAS_NUM] :[PASTE_URL]                                                                                   (end, optional paste URL)
```
Same delivery semantics as BX E for multiline batches; BID keeps concurrent batches on one link apart; `c` marks a line concatenated with the one before (`draft/multiline-concat`). Since #229 the start line carries the client tags and the batch's time in the tag region, as BX E does. The body `@CTAGS` parameter is what older receivers read: a new sender adds it only when it is whole -- at most 511 bytes (an older receiver's buffer) and the untagged line, the first line's text included, still fits 510 bytes -- and otherwise leaves it out (an older receiver then delivers the batch untagged). A new receiver keeps the region's tags (else the body parameter's) on the heap and opens the device's batch with `@time`, `@msgid`, `@account` and the client tags, each on the device's caps, not nested in a batch it has open; a device without `draft/multiline` gets the fallback lines with the batch's time. A middle fork hop forwards the start line with or without `@CTAGS` (an older middle hop drops the start line that has it).

Skew: new→new tags and exact time; an older sender or an older middle hop → exact time from the msgid, no tags (an older sender's `@CTAGS` still counts); an older receiver → as before. A legacy hop between fork servers drops BX as before (fork servers stay contiguous); legacy servers and X3 never get the tag region.

**Snomask Sync (K)** — sync snomask to oper aliases:
```
[SERVER] BX K [ALIAS_NUMERIC] [SNOMASK_DECIMAL]
```
Emitted by the primary's home server (which holds authoritative oper state) so an alias on another server gets added to the opsarray and receives the right server notices (oper notices, glines, connection notices, etc.). Decimal-encoded for readability and bit-flag round-trip safety.

**Visibility (V)** — alias channel-roster membership sync (M4b):
```
[SERVER] BX V [ALIAS_NUMERIC] [SIGN][CHANNEL]
```
SIGN is `+` to add an alias's CHFL_ALIAS membership to a channel, `-` to remove. Used so an alias's channel set converges with the primary's even when the alias never JOINed directly on its server.

#### Fields

| Field | Type | Description |
|---|---|---|
| PRIMARY_NUMERIC / ALIAS_NUMERIC / TARGET_NUMERIC / FROM_NUMERIC / OLD_NUMERIC / NEW_NUMERIC | String(5) | 5-character P10 user numerics |
| ACCOUNT | String | Account name owning the session |
| SESSID | String | Bouncer session identifier (matches `BS` SESSID) |
| NICK | String(NICKLEN) | IRC nickname |
| NEW_NICK | String(NICKLEN) | New nick on a BX N nick-sync |
| TS | Number | Unix timestamp (used by N for nick-change ordering) |
| FIELD=VALUE | String | Identity-update key/value (BX U). `host`/`realhost`/`realname`/`fakehost`/`cloakhost`/`cloakip`/`username`/`account` (identity mirroring), `caps=<hex>` (BX_CAP_* bitmask: 0x01 draft/multiline, 0x02 batch, 0x04 echo-message (2026-09-15; lets the sending server skip a session echo to a member that cannot place it)), `profile=<name>` (active persistence profile), `la=<unix ts>` (activity, 2026-09-03: emitted by a connection's own server on its first message after a quiet period of min(5 min, half the account's webpush idle window) (2026-09-11, `bounce_activity_quiet`; was a flat 5 min), and at once on a device's first message after its attach (2026-12-16: the attach states the device's clock and does not count as its activity told); the numeric may name an ALIAS or the PRIMARY — receivers update `ba_last_active` or `hs_last_active` and forward; it is handled before the alias guard so a primary's numeric is never deferred). Consumers: promotion (most recently active alias wins), session-wide WHOIS idle, oper CHECK per-connection idle, webpush attention. `aw=<0\|1\|2>` (2026-09-11: the connection's OWN away state, 0 present / 1 away / 2 `AWAY *` per draft/pre-away; emitted by its server on every change in the session path and in the link burst for locally hosted aliases that are not present; receivers keep `ba_away`/`hs_primary_away` + `_known` and forward). Consumers: webpush attention for remote members (instead of the session's mirrored effective away, which a present sibling hides), away aggregation (a remote `*` is invisible, like a local one). `cc=<n>` (the numeric names the session's PRIMARY): the session's connection count, an input of the earned hold. Sent behind every BS A of a primary of the sender's, after the BS A (or BS D) in an announcement (link burst, the re-announce after a BS X), and by the server a device attaches or joins on, before that device's BX C. Receivers keep the LARGER figure and forward; a count that names a user no copy has as its primary goes to the copy without a primary that carries that user's session id (a server announcing a session whose primary is another server's sends no BS A). A fork server older than the 2026-12 hold fix overwrites instead, sends the count before the BS A, and counts no device. `ta=<closed total>[ <open since>]` (the numeric names the session's PRIMARY): the first word is the session's total attached time in seconds, closed stretches only; receivers keep the larger figure, from any server. The second word (since fork c00f5cc0, 2026-12-16) is the clock time at which the primary's socket attached -- the start of the stretch still open, `0` for a held session. Only the primary's own server writes it, and a receiver takes it only when the line's origin is the server of the client it names; it replaces what was kept, is used only to show the hold (`BOUNCER INFO`/`LIST`, `/CHECK`), and is never added to the closed total. A build from before reads the first number and stops, and sends one word (no stretch known). `cc=` and `ta=` are sent together, after the line that makes the receivers' copies name that primary: at a hold (behind its BS D), a promotion, a split-merge demote, in an announcement, behind every BS A of the sender's own primary, behind a forwarded BX P that makes the sender's own connection the primary, when a device of another server is filed under the sender's primary (BX C received), and after the sender's copy took another server's primary by a yield or a ghost rebind. `kcid=<id>` (the numeric names the session's PRIMARY): the Keycloak user the session belongs to, sent after BS C, after BS A and in the burst, and, since fork 19eadfde (2026-12-16), alone when a session adopts the id of a login Keycloak itself confirmed (no `BS O` clear goes with it). A copy without an id takes it and drops its own stored oper grant that does not name that id; a copy bound to another id keeps its own and logs it |
| TOK | String | IRC verb (`PRIVMSG`, `NOTICE`) on echo paths |
| MSGID | String | IRCv3 message id for echo dedup |
| PM_TARGET / TARGET_NICK | String | Original PM destination nick on the echo path |
| BID | String | Multiline batch id (uniqueness keyed on (link, BID)) |
| SNOMASK_DECIMAL | Number | Decimal-encoded snomask bit flags |
| SIGN+CHANNEL | String | `+#chan` or `-#chan` for BX V visibility deltas |
| CHANNELS | String | Space-separated channel list (BX C only) |

#### Retired (Phase 5)

`BX R`, `BX J`, `BX F` are explicitly accepted at the dispatcher and **silently dropped** at [bouncer_session.c:6850-6853](../testnet/nefarious/ircd/bouncer_session.c#L6850). They were the burst-handshake coordination tokens from the earlier cluster-B convergence protocol (redesign D.3 superseded that with deterministic convergence via `bounce_convergence_pending()` / `bounce_release_idle_gates()`). The capability flag `FLAG_BXF_AWARE` is still announced on link for backward compatibility but the handler is a no-op. Do not reuse these letters for new subcommands.

#### Burst & Convergence

During link burst, alias state is reconstructed by re-emitting `BX C` for each alias the local server owns (mirroring how `BS C` re-emits sessions). The burst-tail gating that the retired R/J/F tokens used to provide is now event-driven via `bounce_release_idle_gates()` at convergence-completion sites, with a 1-second fallback timer.

A subtle race: an alias's `BX C` and a subsequent `BX U`/`BX K`/`BX V` for the same alias may arrive on a receiver before the receiver has finished processing the BX C (during burst). The receiver maintains a pending-BX queue keyed on `(alias_numeric, subcmd)`; if the alias isn't in `clientTable` yet, the subcommand is deferred and replayed after the BX C lands. This is the `bx_drain_in_progress` machinery in the handlers (`is_replay` checks).

A second race is between a `BX C` and a handover. A device's server announces its devices under the primary it knows, so a line it sent before it read the `BX P` that renumbered the session's primary names the old numeric. Since fork `95b341d3` a receiver that has already applied the handover, and has no client under that numeric, reads such a line as naming the primary the session has now -- for exactly that account, session id and numeric (`bxc_renumbered_primary()`; each record remembers the one numeric its primary had before the last handover, in memory only) -- files the device under it and passes the line on naming it. A receiver on an older build files nothing and passes the line on as it came. Every other line that names the old numeric (a channel `MODE` for it, a `BX U`) is still dropped.

#### Legacy Interop

Peers without BX awareness silently drop alias `C`/`X` because they don't recognise the token — *this is intentional*, and is why aliases are introduced via **BX C, not N**. If we used N for aliases:
- Legacy peers would see an N and create a real `Client` for the alias.
- On a later alias exit, BX X has no Q counterpart on the legacy side, so the legacy peer's now-orphaned client would be left behind permanently.

Audit rule (bouncer-architecture invariant #10): any S2S egress sourced from an alias client toward a legacy peer must rewrite the source to the alias's primary via `cli_user(sptr)->alias_primary`. The pre-existing omission in `relay_directed_message` / `relay_directed_notice` (`ircd_relay.c`) caused `X3 ping`-style pseudo-command pings to silently fail for users currently in alias status; the fix is the four-site rewrite-block mirror of `relay_private_message`'s pattern.

#### Examples

**Alias attach and clean exit:**

```
# Alice's existing session is sess1, primary lives on AB as ABAAB.
# She opens a second connection to CD; that connection registers as
# an alias.
CD BX C ABAAB CDAAB alice sess1 :#general #dev

# The second connection /QUIT's.  CD emits the silent destroy:
CD BX X CDAAB
# No Q is propagated.  AB removes the alias from its session, no
# orphan left behind.
```

**Cross-server primary promote (seamless session move):**

```
# Alice's primary on AB exits.  Her alias on CD is the best successor;
# CD promotes it locally and broadcasts:
CD BX P ABAAB CDAAB sess1 alice

# AB and any other peers:
#   1. Look up CDAAB locally, find the alias-state Client.
#   2. Clear CHFL_ALIAS and apply OLD's membership modes (dual-mode A).
#   3. Set the session's hs_state = BOUNCE_ACTIVE.
#   4. Rebind hs_client to CDAAB so subsequent BS / BX targets resolve.
```

**Per-alias snomask + visibility sync:**

```
# Primary on AB receives oper; aliases on CD and EF must also see
# server notices.
AB BX K CDAAB 8388607
AB BX K EFAAB 8388607

# Primary joins #ops; aliases get alias-membership in the channel:
AB BX V CDAAB +#ops
AB BX V EFAAB +#ops
```

**Echo-message across a session:**

```
# Alice's primary ABAAA on AB sends
#   @+draft/reply=ABAAAaHak0Xj40 PRIVMSG bob :hi
# Her device CDAAB on CD must see it too.  AB emits (CD is IRCv3-aware):
@AaHak0XjABAAAaHak0Xj41,C+draft/reply=ABAAAaHak0Xj40 AB BX E CDAAB ABAAA P bob ABAAAaHak0Xj41 :hi

# CD finds CDAAB locally, checks echo-message, and delivers it with
# bob's msgid and time, and the client tag under message-tags:
@+draft/reply=ABAAAaHak0Xj40;time=2026-11-14T15:00:47.203Z;msgid=ABAAAaHak0Xj41;account=alice :alice!a@host PRIVMSG bob :hi
```

---

## SASL Protocol

### Overview

SASL authentication uses the `SASL` token (unusually, both MSG and TOK are the 4-character string `SASL`) with subcmd codes to coordinate between IRC server and services.

### P10 Format

```
[ORIGIN] SASL [TARGET] [TOKEN] [SUBCMD] :[DATA]
```

### Subcmd Codes

| Code | Direction | Description |
|------|-----------|-------------|
| `S` | Nef→X3 | Start SASL session (mechanism selection) |
| `H` | Nef→X3 | Host information (`user@host:ip`) |
| `C` | Both | Continue (authentication data exchange) |
| `D` | X3→Nef | Done with result code (`S`=success, `F`=fail, `A`=abort) |
| `L` | X3→Nef | Login information (`account timestamp`) |
| `M` | X3→Nef | Mechanism list broadcast |
| `I` | X3→Nef | Impersonation (for special cases) |

### Session Flow

```
Client                Nefarious              X3
   |                      |                   |
   +--CAP REQ :sasl------>|                   |
   |<--CAP ACK :sasl------|                   |
   +--AUTHENTICATE PLAIN->|                   |
   |                      |--SASL tgt S PLAIN-|
   |                      |--SASL tgt H info--|
   |                      |<--SASL tgt C +----|
   |<--AUTHENTICATE +-----|                   |
   +--AUTHENTICATE data-->|                   |
   |                      |--SASL tgt C data--|
   |                      |<--SASL tgt L acct-|
   |                      |<--SASL tgt D S----|
   |<--903 SASL success---|                   |
```

### Mechanism Broadcast (M Subcmd)

**Purpose**: Services announce the SASL mechanisms they offer, so the `sasl=` CAP value can list them.

**Direction**: services -> network (broadcast, relayed unchanged by every server)

```
[SERVICES_NUMERIC] SASL * * M :[MECHANISM_LIST]
```

**Example**:
```
Az SASL * * M :PLAIN,EXTERNAL,OAUTHBEARER
```

**Nefarious handling** (fork servers): `ms_sasl` stores the list (`sasl_mechanisms_announced()`, `ircd/sasl_mechs.c`), logs `SASL mechanisms set to: <list>`, and relays the line. The precedence for the advertised value (`cap_sasl_mechanisms()`): the server's own Keycloak mechanisms, then this list, then `SASL_DEFAULT_MECHANISMS`. The reply must be `M` exactly. The list must be comma-separated mechanism names (RFC 4422's characters, at most 24 each, no empty entry) and short enough to be stored whole (126 bytes); any other list is relayed but not stored, and a warning is logged once until a valid list arrives. An empty list withdraws a stored list that services announced, and leaves IAuth's list in place. Every other `SASL *` form is relayed only. Servers do not re-send the list at end of burst; services re-send it when servers link. (A handler for this line was removed in `c290296` while nothing sent it, and restored with X3's sender.)

**What clients are told**: the ircd remembers what it last told cap-notify clients about `sasl` (offered or not, and the value; set at the end of start-up, before clients are accepted), and after every event that can change `CAP LS` -- a services list stored, replaced or cleared, a health change of the server's own Keycloak tier (`sasl_mark_unhealthy()` / `sasl_mark_healthy()`, `ircd/sasl_auth.c`), any server leaving (`sasl_mechanisms_server_gone()`), any server's end of burst (`sasl_mechanisms_server_linked()`), the end of a rehash (after a removed IAuth program is gone; skipped while a new IAuth program's policy has not arrived, so the next event tells) -- it tells the difference from what `CAP LS` now says (`sasl_tell_now()`, `ircd/sasl_mechs.c`): `CAP NEW :sasl=<value>` with the value `cap_sasl_mechanisms()` now gives, when `sasl` became offered or its value changed, `CAP DEL :sasl` only when `sasl` is no longer offered, and nothing otherwise. The stored list is never sent as is, so a server whose own Keycloak tier is healthy sends nothing, whatever services announce, and whichever servers link or leave. The tier going down sends `CAP NEW :sasl=<value>` while services' list or `SASL_DEFAULT_MECHANISMS` (with a server matching `SASL_SERVER` linked), or IAuth's list, still offers `sasl` (nothing when that is what clients hold), and `CAP DEL :sasl` only without such a fallback; under `SASL_SERVER = "*"` this server itself counts, so splits and links change nothing. Because any server's end of burst is told, a services server returning behind a hub in a net join (it sends no end of burst of its own, and the hub's does not match `SASL_SERVER`) is announced once, with `CAP NEW`. IAuth's list, on a server that never receives this line, keeps its old notifications, and while IAuth handles SASL the services server linking or leaving keeps its old notifications too (so a services server returning behind a hub is not announced there); what those send is remembered as told.

**When the list is cleared**: when a server matching `SASL_SERVER` leaves (`free_client()`, `sasl_mechanisms_server_gone()`). With the default `SASL_SERVER = "*"`, every server matches, so any split clears the list until services announce it again (they re-send it when servers link), and the value falls back to `SASL_DEFAULT_MECHANISMS`, or `sasl` is no longer offered. Fork servers should therefore name the services server in `SASL_SERVER`. When IAuth handles SASL, IAuth's list replaces the cleared one.

### Data Chunking (C Subcmd)

SASL authentication data in the `C` subcmd is split at **400-byte boundaries**:
- Data longer than 400 bytes is sent as multiple `C` messages, each with up to 400 bytes
- If the final chunk is exactly 400 bytes, a trailing continuation with `+` as the data is sent to signal "send me more"
- The receiver accumulates chunks until a chunk shorter than 400 bytes (or `+`) arrives

```
# Large SASL response split across multiple messages
Az SASL AB AB!3.42 C :base64data...400bytes...
Az SASL AB AB!3.42 C :base64data...remainder...

# If last chunk is exactly 400 bytes, send + continuation
Az SASL AB AB!3.42 C :base64data...exactly400bytes...
Az SASL AB AB!3.42 C :+
```

### Re-Authentication

Re-authentication (e.g., OAuth token refresh) uses the standard AUTHENTICATE flow:

1. Client sends `AUTHENTICATE OAUTHBEARER`
2. Nefarious clears `SASLComplete` flag
3. SASL session state reset
4. Standard SASL flow proceeds with `S` subcmd
5. On success: account updated, ACCOUNT notification sent

**Note**: A separate REAUTHENTICATE command and `R` subcmd were originally planned but determined unnecessary. The existing flow handles re-authentication correctly.

---

## Message Tags

### Overview

P10 messages can optionally include IRCv3 message tags as a prefix. This enables features like server-time, msgid, and client-only tags.

### Format

```
@tag1=value;tag2;+clienttag=value [REST_OF_P10_MESSAGE]
```

### Tag Syntax

- Tags prefixed with `@` at start of line
- Multiple tags separated by `;`
- Tag values after `=` (optional)
- Client-only tags prefixed with `+`
- Tag section ends at first space

### Examples

```
# Message with time and msgid tags
@time=2024-12-23T12:00:00.000Z;msgid=AB-1703334400-1 ABAAB P #channel :Hello

# TAGMSG with client-only tags
ABAAB TM @+typing=active #channel
```

### Server Tags

| Tag | Description | Propagate S2S? |
|-----|-------------|----------------|
| `time` | ISO 8601 timestamp | Yes |
| `msgid` | Unique message identifier | Yes |
| `batch` | Batch reference ID | Yes |
| `account` | Sender's account name | No (use AC) |
| `label` | Command correlation | No (client-local) |
| `bot` | Bot mode indicator | No (via user modes) |

### Client-Only Tags

| Tag | Description | Propagate S2S? |
|-----|-------------|----------------|
| `+typing` | Typing indicator | Yes (via TAGMSG) |
| `+reply` | Reply reference | Yes (via TAGMSG) |
| `+react` | Reaction | Yes (via TAGMSG) |

### Tag Processing

**Nefarious Parser** (`parse_server()` in parse.c):
```c
/* Skip IRCv3 message tags if present */
if (buffer[0] == '@') {
    char *tag_end = strchr(buffer, ' ');
    if (tag_end)
        buffer = tag_end + 1;
}
```

**X3 Parser** (`parse_line()` in proto-p10.c):
```c
/* Skip IRCv3 message tags if present */
if (line[0] == '@') {
    char *tag_end = strchr(line, ' ');
    if (tag_end)
        line = tag_end + 1;
}
```

### Msgid Generation

Message IDs are generated with the format:
```
[SERVER_NUMERIC]-[STARTUP_TIMESTAMP]-[COUNTER]
```

Example: `AB-1703334400-12345`

This ensures uniqueness across the network while maintaining a consistent format.

---

## Backward Compatibility

### Design Principles

All P10 extensions are designed for backward compatibility:

1. **Unknown tokens ignored**: Old servers skip unrecognized tokens
2. **Tag prefix skipped**: Old parsers ignore `@...` prefix
3. **Optional features**: All IRCv3 features are opt-in via CAP

### Compatibility Matrix

| Message Type | Old Nefarious | New Nefarious | Old X3 | New X3 |
|--------------|---------------|---------------|--------|--------|
| SR (SETNAME) | Ignored | Processed | Ignored | Ignored |
| TM (TAGMSG) | Ignored | Processed | Ignored | No-op ack |
| BT (BATCH) | Ignored | Processed | Ignored | Ignored |
| CH (CHATHISTORY) | Ignored | Processed | Ignored | Processed (responds empty, sends queries) |
| RD (REDACT) | Ignored | Processed | Ignored | Ignored |
| RN (RENAME) | Ignored | Processed | Ignored | Processed |
| MD (METADATA) | Ignored | Processed | Ignored | Sends only (no incoming handler) |
| MR (MARKREAD) | Ignored | Processed | Ignored | No handler registered |
| WP (WEBPUSH) | Ignored | Processed | N/A | Processed |
| SASL M (mechanisms) | Ignored | Processed | N/A | Sent |
| ML (MULTILINE) | Ignored | Processed | Ignored | Ignored |
| AC (ACCOUNT) | Processed | Processed | Processed | Processed |
| MK (MARK) | Processed | Processed | Processed | Processed |
| BS (BOUNCER_SESSION) | Ignored | Processed | Ignored | Ignored |
| BX (BOUNCER_TRANSFER) | Ignored | Processed | Ignored | Ignored |
| @tags prefix | Possible error | Parsed & skipped | Error | Skipped |

### Mixed Network Behavior

In a network with mixed old/new servers:
- New tokens are silently dropped at old server boundaries
- Tags are stripped when passing through old servers
- Core protocol functionality unaffected

**Note**: Feature flags are documented in [FEATURE_FLAGS_CONFIG.md](FEATURE_FLAGS_CONFIG.md).

---

## Quick Reference

### New Tokens Summary

| Token | Format | Purpose |
|-------|--------|---------|
| `SR` | `[NUMERIC] SR :[realname]` | Change realname |
| `TM` | `[NUMERIC] TM @[tags] [target]` | Tag-only message |
| `BT` | `[NUMERIC] BT +/-[id] [type] [params]` | Batch coordination (IRCv3 batch) |
| `CH` | `[SERVER] CH [Q\|R\|E] [params...]` | S2S chathistory federation |
| `RD` | `[NUMERIC] RD [target] [msgid] :[reason]` | Message redaction |
| `RG` | `[SERVER] RG [user] [account] [email] :[pass]` | Account registration |
| `VF` | `[SERVER] VF [user] [account] [code]` | Verification |
| `RR` | `[X3] RR [client_id] [S\|V\|F] [account] :[msg]` | Registration reply |
| `MR` | `[SOURCE] MR [subcmd] [params...]` | Read marker (S, G, R, broadcast) |
| `RN` | `[NUMERIC] RN [old] [new] :[reason]` | Channel rename |
| `MD` | `[SOURCE] MD [target] [key] [vis] :[value]` | Metadata (vis: `*`, `P`, or `!`) |
| `MDQ` | `[SOURCE] MDQ [target] [key\|*]` | Metadata query to X3 **(stub only — see MDQ section)** |
| `WP` | `[SOURCE] WP [subcmd] [params...]` | Web push |
| `ML` | `[NUMERIC] ML [+\|-\|c]batchid target :[text]` | S2S multiline batch |
| `GS` | `[SOURCE] GS [subcmd] [params...]` | GitSync remote control |
| `AC` | `[SERVER] AC [target] [subcmd] [params...]` | Account auth/register/rename |
| `MK` | `[SERVER] MK [nick] [subtype] [params] :[value]` | Server marks (SSL, GeoIP, etc.) |
| `BS` | `[SERVER] BS [subcmd] [account] [sessid] [params]` | Bouncer session sync |
| `BX` | `[SERVER] BX [old] [new] [sessid]` | Bouncer transfer |

### New SASL Subcmds

| Subcmd | Format | Purpose |
|--------|--------|---------|
| `M` | `[X3] SASL * * M :[mechanisms]` | Mechanism broadcast: fork servers store it for the `sasl=` cap value and every server relays it (see "Mechanism Broadcast (M Subcmd)"; the handler was removed 2026-09-21 and restored with X3's sender) |

### WEBPUSH Subcmds

| Subcmd | Format | Purpose |
|--------|--------|---------|
| `V` | `[SERVER] WP V :[vapid_key]` | VAPID broadcast |
| `R` | `[SERVER] WP R [account] [endpoint] [p256dh] [auth] [armed]` | Register (armed = unix s of the last REGISTER; newer wins on receipt) |
| `U` | `[SERVER] WP U [account] [endpoint] [removed]` | Unregister (client, push service gone, DETACH; `removed` = unix s of the removal, kept as a marker that refuses an older `R`/`B`) |
| `B` | `[SERVER] WP B [account] [endpoint] [p256dh] [auth] [armed]` | Link burst, not propagated |

### GITSYNC Subcmds

| Subcmd | Format | Purpose |
|--------|--------|---------|
| `F` | `[OPER] GS F` | Force immediate sync |
| `S` | `[OPER] GS S` | Status check (current hash, last sync, interval) |
| `P` | `[OPER] GS P` | Display public key for access configuration |
| `H` | `[OPER] GS H` | Display known host fingerprint |
| `A` | `[OPER] GS A :[fingerprint]` | Accept host key (TOFU) |
| `R` | Result callback | Internal: reports sync result to requesting oper |

### Tag Propagation

| Tag | Propagate? | Notes |
|-----|------------|-------|
| `@time` | Yes | Preserve original timestamp |
| `@msgid` | Yes | Message deduplication |
| `@batch` | Yes | Coordinated batches |
| `@account` | No | Use AC command |
| `@label` | No | Client-local |
| `+typing` | Yes | Via TAGMSG only |
| `+reply` | Yes | Via TAGMSG only |

---

## Implementation Files Reference

### Nefarious IRCd

| File | Purpose |
|------|---------|
| `ircd/m_setname.c` | SETNAME command handler |
| `ircd/m_tagmsg.c` | TAGMSG command handler |
| `ircd/m_batch.c` | BATCH command handler |
| `ircd/m_sasl.c` | SASL protocol, M subcmd |
| `ircd/m_cap.c` | CAP negotiation, mechanism list |
| `ircd/m_chathistory.c` | CHATHISTORY command handler |
| `ircd/m_redact.c` | REDACT command handler |
| `ircd/m_register.c` | REGISTER/VERIFY command handlers |
| `ircd/m_markread.c` | MARKREAD command handler |
| `ircd/m_rename.c` | Channel RENAME command handler |
| `ircd/m_metadata.c` | METADATA command handler |
| `ircd/m_webpush.c` | WEBPUSH command handler |
| `ircd/m_account.c` | ACCOUNT (AC) S2S handler |
| `ircd/m_mark.c` | MARK (MK) S2S handler |
| `ircd/m_bouncer.c` | BOUNCER client command + BS/BT S2S handlers |
| `ircd/bouncer_session.c` | Bouncer session state machine, burst, transfer |
| `ircd/m_away.c` | AWAY with presence aggregation |
| `ircd/m_multiline.c` | MULTILINE (ML) S2S relay |
| `ircd/parse.c` | Tag parsing, command registration |
| `ircd/send.c` | Tag-aware send functions |
| `ircd/gitsync.c` | GitSync implementation (libgit2) |
| `ircd/m_gitsync.c` | GITSYNC command handler |
| `ircd/dnsbl.c` | Native DNSBL implementation |
| `include/msg.h` | Token definitions |
| `include/mark.h` | MARK subtype definitions |
| `include/bouncer_session.h` | Bouncer session declarations |
| `include/gitsync.h` | GitSync declarations |
| `include/dnsbl.h` | DNSBL declarations |
| `include/capab.h` | Capability flags |
| `include/client.h` | Client tag storage |
| `include/ircd.h` | VAPID key storage |

### X3 Services

| File | Purpose |
|------|---------|
| `src/proto-p10.c` | P10 parser, all token handlers |
| `src/nickserv.c` | SASL, registration, metadata, MARK handling |
| `src/chanserv.c` | Channel metadata, rename authorization |
| `src/keycloak.c` | Metadata/subscription storage |
| `src/x3_lmdb.c` | libmdbx persistence (accounts, channels, metadata) |

---

## Document History

| Version | Date | Changes |
|---------|------|---------|
| 1.0 | December 2024 | Initial release with IRCv3.2+ extensions |
| 1.1 | December 2024 | Added chathistory, redact, registration, read-marker, rename, metadata, webpush |
| 1.2 | December 2024 | Added metadata visibility support (P10 `*`/`P` tokens), updated compatibility matrix, removed duplicate feature flags section |
| 1.3 | December 2024 | Added METADATAQUERY (MDQ) token documentation with multi-hop routing |
| 1.4 | December 2024 | Updated MARKREAD (MR) to route through X3 with S/G/R subcommands and broadcast |
| 1.5 | December 2024 | Added compression passthrough Z flag to MD token for zstd-compressed metadata |
| 1.6 | December 2024 | Added MULTILINE (ML) token for S2S multiline batch propagation |
| 1.7 | December 2024 | Corrected CHATHISTORY documentation - local LMDB only, no X3 involvement |
| 1.8 | December 2024 | Added S2S chathistory federation protocol (CH Q/R/E subcommands) |
| 1.9 | December 2024 | Corrected N (NICK) user introduction format - account is a mode parameter for +r, not a fixed position |
| 1.10 | December 2024 | Added N token nick change format; S2S commands use Unix timestamps (ISO 8601 only in message tags per IRCv3) |
| 1.11 | December 2024 | Optimized CHATHISTORY S2S format: single-char subcmds (L/B/A/R/W/T), compact refs |
| 1.12 | December 2024 | Removed T/M prefixes from CHATHISTORY refs - timestamps start with digit, msgids start with server numeric |
| 1.13 | December 2024 | Added IP Address Encoding section documenting P10 base64 IPv4/IPv6 encoding with compression marker |
| 1.14 | January 2025 | Added GITSYNC (GS) token for remote git-based config distribution; added CH A/W/WB subcommands for chathistory federation Phase 4 |
| 1.15 | January 2025 | Added CH Z (compressed passthrough) and CH B (base64 chunked) response formats for federation |
| 1.16 | January 2025 | CH A +/- now support multiple space-separated channels for batch add/remove |
| 2.0 | February 2026 | Comprehensive update: Fixed token errors (WHO=H not X, SASL not SA), documented SE/BT token collisions, replaced 22-entry token table with complete ~80-token categorized reference, added ACCOUNT (AC) subcmd protocol, MARK (MK) subtypes, BOUNCER_SESSION (BS), BOUNCER_TRANSFER (BX) sections, corrected REGREPLY result codes (S/V/F) and wire format, updated CHATHISTORY X3 participation, added MD visibility `!` token and X3 metadata keys, noted MR implementation gap in X3, added SASL chunking details, marked MDQ as never implemented, updated compatibility matrix and implementation files |
| 2.1 | February 2026 | Added CH X (EXACT) subcmd for federated REDACT message lookup, documented W/T subcmds as local-only (not federated), added M-prefix reference format, added federated REDACT flow to RD section |
| 2.2 | February 2026 | Resolved token collisions: SETNAME SE→SR (was colliding with SETTIME), BOUNCER_TRANSFER BT→BX (was colliding with BATCH) |
| 2.3 | June 2026 | Audit pass against current `ircv3.2-upgrade`: rewrote BOUNCER_TRANSFER (BX) section to reflect the 9 live subcommands (C/X/P/N/U/E/M/K/V) + the Phase-5-retired R/J/F silent-drop; added CACHEINVAL (CI) section; corrected MDQ from "deprecated" to "never wired" (handler stub registered, no emitter, no X3 receiver); swept Nefarious-side LMDB references to RocksDB (chathistory + metadata storage migrated); fleshed out compression-passthrough note with the `db_cf_opts.compress=0` rationale; removed stale `feature/native-dnsbl-gitsync` branch annotation. X3-side LMDB refs preserved (X3 still uses libmdbx). |
| 2.4 | November 2026 | Added `CH E` `U` (unanswered) flag beside `T` (W5 Task 6): a responder with no store, an unknown subcommand, or a read error now says so instead of a wire-identical "no rows"; scoped what that means per request type (paged/TARGETS withhold the end tag, SEARCH has no completeness marker, catch-up keeps its watermark); documented the CAPABILITY-GATED rule for future new CH subcommands vs. RECEIVER-FIRST flag additions. |
| 2.5 | November 2026 | Federated REDACT (W5 Task 4): `CH Q X` now runs on a local miss too, not only on a server without a store; the X responder strips the `M` of its reference (it never did, so every X lookup answered `E 0`); an X reply carries the row's context children after it (`CH C` + rows), and a REDACT among them marks an idempotent repeat; a read error answers `E 0 U`; corrected "does not cascade" (a dest-less CH Q is forwarded to the responder's other storage links) and "deletes from local store" (the requester stores no row). |
| 2.6 | November 2026 | CH W ordering and REDACT rule (W5 Task 5): a non-storing server sends CH W/WB ahead of the message's relay (a best effort); a write-forwarded REDACT is stored once, beside its message or as a tombstone (user decision 2026-11-08). RD and the federated REDACT lookup: every store keeps one REDACT row per message, beside it or as a tombstone, and the requester of a federated REDACT stores its own row (R23); corrected the two "the requester stores no row" lines. |
| 2.7 | November 2026 | Federated rows keep their client-only tags (W5 Task 2): the `CH R` line and the first `CH B` line of a tagged row carry `@A<row time><row msgid>,C<tags>`; continuation `B` and `Z` unchanged (Z's record holds the tags); a middle hop forwards the tag region; the requester's merge hands a dropped duplicate's tags to an untagged kept row. SKEW-SAFE. |
| 2.8 | November 2026 | The children request (W5 Task 14): `CH Q <target> K` asks a store for the context children (reactions, REDACTs) of the listed msgids on the `<reqid>K` reply leg, one `E` per store after the `*` line; `CH A S <days> [<features>]`, `K` = it answers; a CAPABILITY-GATED subcommand. A middle hop now forwards a `CH Q`'s trailing parameter (SEARCH selectors were dropped through a fork middle hop; SKEW-SAFE). |
| 2.9 | November 2026 | TARGETS (W5 Task 11): `CH Q * T` carries the requester's identity after the type mask (`A<account>` / `S<sessid>`); the responder answers for that requester only (its channels and PM pairs above the window's lower bound, in-window rows first, veto rows last, at most 500 with `T` on `E` when it cut), `E 0 U` when it cannot name it; BETWEEN semantics on the requester (exclusive bounds, integer ms, direction by argument order); a responder's `T` or lost answer withholds the end tag / makes the page partial. SKEW-SAFE lines, one window for F1 and F2. |
| 2.10 | November 2026 | W5 Push F: a TARGETS responder whose PM pair index failed sends its rows then `E <reqid> <n> [T]U` (was a bare `E 0 U`), and one veto row past 500 when nothing in-window was cut; the REDACT catch-up (`CH Q * D`) is asked again, backed off, while its store stays linked; a store's bouncer catch-up leg federates as a LATEST page (with the children request). No new line; SKEW-SAFE. |
| 2.11 | November 2026 | `,P` compact tag segment (#226): a `WC`/`WH`/`WV` line marked `,P` is a `PRIVMSG` to `@#chan`/`%#chan`/`+#chan`; fork servers that read it deliver the PRIVMSG form, every other server the unchanged NOTICE form. SKEW-SAFE (unknown segments are skipped; the line toward legacy links is unchanged). |
| 2.12 | November 2026 | Single writer for a session user's nick: SERVER flag `N` (always announced; relayed only by servers that know it) and `BX W` — a bouncer device's nick REQUEST to its primary's server (`<DS> BX W <device> <nick> <ts>`, and `… R` for the return to a device promoted meanwhile). The device's server renames nothing; the primary's server judges the request, relays an accepted `N` to every link, and answers a refusal with the numeric to the device only. Used only on routes where every hop announced `N`; otherwise the old alias-numeric `N` is used. |
| 2.13 | November 2026 | BX E / BX M: the sender's client tags and the message's time ride the compact tag region (#229); corrected the E/M grammar (the PRIMARY's numeric, the P/O token, `M +<bid>`); the BX M body `@CTAGS` parameter is sent only when the whole line fits. |
| 2.14 | November 2026 | BX E / BX M: the tag region is sent with or without client tags, so a copy's time passes the receiver's peer-clock check (#163); a peer time further ahead than HLC_MAX_FORWARD_MS is replaced by the receiver's clock once per line; P10_MESSAGE_TAGS defaults to on (#153). |

---

*This document is part of the Nefarious IRCd IRCv3.2+ upgrade project.*

## PN (PRESENCE) — strict-presence interval replication

S2S-only token (no client command). Replicates chathistory strict-presence
closed intervals network-wide (metadata-layer replication; readmarker MR
pattern).

```
<source> PN <account> <channel> <start> <end>
```

### CH Q updates (2026-08-30)
- `CH Q <target> W <ref1> <limit> <reqid> <dest> [<ref2>]` — BETWEEN
  federation: W carries an optional trailing second reference (T`<ts>` or
  M`<msgid>`) after the destination numeric. Responders without W support
  answer `E <reqid> 0` (safe mixed-version degradation); the multi-hop
  forward preserves the extra parameter.
- PM (identity pair-key) targets are now valid in CH Q: the origin server
  participant-checks its requester before querying; responders trust
  linked servers (P10 model). Previously responders returned `E 0` for
  any non-channel target.

### CH updates (2026-09-01)
- **`CH C <reqid> <parent_msgid> <child_msgid>`** — context-child
  declaration. A responder attaches context children (reactions,
  redacts — #526) to its query result before emitting; each child row
  is preceded by a `CH C` naming its parent. The requester splices the
  child after its parent (after any locally-attached context run),
  uncounted, deduplicated by msgid against the local attach. Older
  requesters ignore the unknown subcommand and see the child as an
  ordinary row; older responders simply never send it.
- **TARGETS veto rows**: `CH Q * T` responders now query with
  `include_newer` — targets whose local latest lies ABOVE the requested
  window are returned as rows too. #565 latest-message matching is a
  network-wide property: a newer remote latest disqualifies the target,
  so the requester takes the per-target max across servers and
  re-filters the merged list to the window before answering the client
  (`filter_targets_window`). Old responders omit veto rows, degrading
  to the previous (admit-too-much) behavior.  (Superseded by W5 Task 11,
  2026-11: the responder sends the named requester's own targets, veto
  rows last; see **TARGETS** under the CH section.)

- `<start>`/`<end>`: epoch seconds of a CLOSED presence interval for
  `<account>` in `<channel>`.
- Emitted by the server that closes an account-anchored interval
  (PART/QUIT/deauth transfer), feature-gated on
  `CHATHISTORY_STRICT_PRESENCE`; flooded butone like MR.
- At end-of-burst, each server additionally syncs its stored closed
  intervals to the newly linked peer (`presence_burst_sync`) — this heals
  windows closed during a split, whose live broadcasts were lost.
- Receivers union-merge (sorted insert, overlap/30s-adjacency coalescing,
  FIFO cap) — idempotent and order-independent, so repeated floods and
  relink re-syncs are harmless. Applied regardless of the receiver's local
  feature setting (data stays warm); no-op without the metadata LMDB.
- Session-anchored (unauthed) presence never replicates — connection-local.
