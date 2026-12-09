# Native GitSync

Native git-based configuration distribution for Nefarious IRCd using libgit2.

**Branch**: `feature/native-dnsbl-gitsync`

## Overview

GitSync replaces the shell-based `gitsync.sh` script with a native C implementation using libgit2. This provides better performance, security (no shell spawning), and integration with the IRCd.

## Architecture

```
┌─────────────────┐
│  Git Repository │  (Gitolite/GitHub/GitLab)
│  - linesync.data│
│  - cert tags    │
└────────┬────────┘
         │ SSH (libgit2)
         ▼
┌─────────────────┐
│   Nefarious     │
│  - Periodic sync│
│  - TOFU host key│
│  - Cert loading │
└─────────────────┘
```

## Feature Flags

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_GITSYNC_ENABLE` | FALSE | Enable native GitSync |
| `FEAT_GITSYNC_INTERVAL` | 3600 | Sync interval (seconds) |
| `FEAT_GITSYNC_REPOSITORY` | "" | Git repo URL (SSH format) |
| `FEAT_GITSYNC_BRANCH` | "master" | Branch to track |
| `FEAT_GITSYNC_SSH_KEY` | "" | SSH private key path |
| `FEAT_GITSYNC_LOCAL_PATH` | "linesync" | Local clone directory |
| `FEAT_GITSYNC_CONF_FILE` | "linesync.data" | Config file in repo |
| `FEAT_GITSYNC_CERT_TAG` | "" | Git tag for SSL cert |
| `FEAT_GITSYNC_CERT_FILE` | "" | Cert output path (defaults to SSL_CERTFILE) |
| `FEAT_GITSYNC_HOST_FINGERPRINT` | "" | Known host key (TOFU) |

## GITSYNC Oper Command

```
GITSYNC FORCE   - Trigger immediate sync
GITSYNC STATUS  - Show sync status (hash, last sync, interval)
GITSYNC PUBKEY  - Display SSH public key for repo access config
GITSYNC HOSTKEY - Display known host fingerprint
GITSYNC ACCEPT <fingerprint> - Accept host key (TOFU)
```

## P10 Protocol

**Token**: `GS` (GITSYNC)

**Format**:
```
[OPER] GS <subcmd> [params...]
```

**Subcommands**:

| Subcmd | Purpose |
|--------|---------|
| `F` | Force sync |
| `S` | Status request |
| `P` | Get public key |
| `H` | Get host fingerprint |
| `A` | Accept host key |
| `R` | Result callback |

## Certificate Tags

GitSync can distribute SSL certificates via git tags:

1. Create a tag pointing to certificate content:
   ```bash
   git tag -f servername-cert $(cat fullchain.pem | git hash-object -w --stdin)
   git push origin servername-cert
   ```

2. Configure IRCd:
   ```
   features {
       "GITSYNC_CERT_TAG" = "servername-cert";
   };
   ```

3. On sync, certificate is extracted and written to CERT_FILE

## TOFU (Trust On First Use)

On first connection to a new git server:

1. GitSync reports unknown host key via oper notice
2. Oper verifies fingerprint out-of-band
3. Oper runs: `GITSYNC ACCEPT <fingerprint>`
4. Fingerprint stored in HOST_FINGERPRINT for future connections

## Config Shared Between Builds

While servers of different builds (legacy upstream, or a fork build one
ship back) read the same GitSync file, the file may hold only lines every
build parses; the four rules are in the fork's `doc/readme.confcompat`.
Before pushing a change, check it with one binary of each build
(`tools/conf-compat-check.sh` ships in the fork repo; exit 1 blocks the
push). It cannot see features: `-k` keeps its logs quiet, so it prints a
NOTE and a human checks each features line against rule 2.

The shared file's Connect, Operator and Client blocks name classes that
each server defines in its own config, ahead of the shared part, and a
build refuses a block naming a class it has not seen. Give the check
those definitions in a prelude file, at least the Class blocks the
shared file names:

```bash
tools/conf-compat-check.sh -p PRELUDE FILE /path/to/fork/ircd /path/to/legacy/ircd
```

A prelude that does not parse is reported as `FAIL: prelude:`, and the
shared file is not checked with that binary. A shared file whose blocks
name no class needs no `-p`. Neither file may hold a relative `include`:
the check reads them from a temporary directory, where it does not
resolve.

On the bed, with the tool and the shared file mounted (the images run it
as an ordinary user and it writes only under `mktemp -d`):

```bash
docker run --rm --entrypoint sh \
  -v <fork-worktree>/tools:/t:ro -v $PWD/linesync-data:/d:ro \
  testnet-nefarious /t/conf-compat-check.sh /d/linesync.data /home/nefarious/bin/ircd
```

The bed's `linesync-data/linesync.data` fails this check today, on both
builds: exit 7, a syntax error at its line 21, because its `Quarantine {}`
block uses `nick =` / `reason =` items where the parser takes
`"<name>" = "<reason>";` pairs. So the command above prints FAIL first.
The fix belongs in the data file's repository (deferred register:
"testnet's linesync-data/linesync.data fails to parse on both builds").
The file names no class, so it needs no `-p`.

Run the same with `testnet-nefarious-upstream` for the legacy half (or give
both binaries in one run on a host that has both). Fixtures and their
runner: `tools/test/conf-compat/run.sh FORK_IRCD LEGACY_IRCD` (`-` skips a
half).

## Build Requirements

```bash
./configure --with-gitsync
```

Requires: `libgit2-dev`, `libssh2-1-dev`

## Example Configuration

```
features {
    "GITSYNC_ENABLE" = "TRUE";
    "GITSYNC_REPOSITORY" = "git@git.example.org:irc/linesync-data.git";
    "GITSYNC_BRANCH" = "master";
    "GITSYNC_SSH_KEY" = "/path/to/ircd.pem";
    "GITSYNC_INTERVAL" = "3600";
    "GITSYNC_CERT_TAG" = "testnet-cert";
};
```

---

*Part of the Nefarious IRCd IRCv3.2+ upgrade project.*
