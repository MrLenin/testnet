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

### Key and subscription limits

The key limit depends on who holds the keys. A logged-in user, a connection whose SASL has succeeded but which is still registering, and an account written with no client online get `METADATA_MAX_KEYS`. Any other user gets `METADATA_MAX_KEYS_UNAUTH`; a channel gets `METADATA_MAX_KEYS_CHANNEL`. A value of -1 in either of those follows `METADATA_MAX_KEYS`, so raising `METADATA_MAX_KEYS` alone raises all three: set the other two with it. `METADATA_MAX_SUBS_UNAUTH` follows `METADATA_MAX_SUBS` the same way.

Some keys count against no cap. For a user they are the IRCv3 registry keys (avatar, bot, color, display-name, homepage, pronouns, status), the keys synced with user modes (`umode.*`, `chathistory.nostorage`, `chathistory.pm`) and `draft/persistence/` keys; for a channel they are avatar, display-name and `draft/persistence/` keys. The server writes the `draft/persistence/` keys; a client cannot set them. An unauthenticated cap of 0 therefore leaves a user the IRCv3 registry user keys and the keys synced with user modes. A row arriving from another server is applied whatever the cap says, up to four times the holder's cap (never under 80), which only stops a runaway peer.

`METADATA_MAX_SUBS` should be at least the account cap plus the keys a client follows for others. The `draft/metadata-2` capability value advertises the logged-in figures. The settings are per server; fork servers of one network should carry the same values. Nothing is trimmed when a cap is lowered or a user moves to a lower one by logging out: the keys and subscriptions already held stay, the caps gate only new SETs and SUBs, and a row from another server that would take its target past the receiving server's ceiling is refused there and logged.

Do not raise `METADATA_MAX_KEYS` to hundreds of keys until every fork server runs the server-to-server metadata catch-up that pages and fingerprints an account's rows: the catch-up of earlier builds carries only the newest 128 rows of an account.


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

### Visibility

- `*` - Public (visible to everyone)
- `P` - Private (visible only to owner and opers)

### Examples

```
METADATA * SET avatar * :https://example.com/photo.jpg
METADATA * SET email P :user@example.com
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
