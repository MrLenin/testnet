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
| `FEAT_GITSYNC_INTERVAL` | 300 | Sync interval (seconds); the first sync runs about a second after start |
| `FEAT_GITSYNC_CONNECT_TIMEOUT` | 5 | Seconds allowed to connect to the remote (0 = the system's) |
| `FEAT_GITSYNC_TIMEOUT` | 10 | Seconds one read or write on the remote may wait |
| `FEAT_GITSYNC_DEADLINE` | 120 | Seconds a whole sync may run before its process is killed (used clamped to 30..3600); status `Timeout` |
| `FEAT_GITSYNC_CA_FILE` | "" | CA bundle for an HTTPS remote (empty = the system's) |
| `FEAT_GITSYNC_REPOSITORY` | "" | Git repo URL (SSH or HTTPS) |
| `FEAT_GITSYNC_BRANCH` | "master" | Branch to track; a branch the remote lacks is a failed sync |
| `FEAT_GITSYNC_SSH_KEY` | "" | SSH private key path |
| `FEAT_GITSYNC_LOCAL_PATH` | "gitsync" | Local checkout directory (refused if empty, `/`, or the working directory or an ancestor of it) |
| `FEAT_GITSYNC_CONF_FILE` | "gitsync.conf" | Config file in repo |
| `FEAT_GITSYNC_CERT_TAG` | "" | Git tag for SSL cert |
| `FEAT_GITSYNC_CERT_PATH` | "" | Cert file path within the repo (alternative to a blob tag) |
| `FEAT_GITSYNC_CERT_FILE` | "" | Cert output path (defaults to SSL_CERTFILE) |
| `FEAT_GITSYNC_HOST_FINGERPRINT` | "" | Known host key (TOFU) |

Defaults above are the fork's as of 349dad9b (2026-11-15). The names `linesync` / `linesync.data` used in examples on this page are explicit settings carried over from the shell script, not defaults.

### Behaviour worth knowing

- **First start:** with GitSync enabled, an `include` of the synced file that does not exist yet is not a config error. The first sync runs about a second after start, fetches it, and the config is re-read.
- **Changing repository or branch:** the checkout is re-pointed in place. An existing checkout is never deleted.
- **Files in the way:** untracked or ignored files that a sync would overwrite are stashed (`git stash list` in the checkout recovers them); if the sync is then refused, the stash is put back. The live checkout is not a place to stage commits.
- **Refused content:** a commit carrying a symlink or a submodule.
- **HTTPS remotes:** the server certificate is verified (`GITSYNC_CA_FILE` or the system bundle).
- **Trust model:** whoever can write to the config repository is trusted like the server admin; the synced file can define Operator and IAuth blocks.
- **A remote that never answers:** an SSH server that accepts the connection and never answers no longer holds the server: the sync runs in its own process and is killed at `GITSYNC_DEADLINE` (status `Timeout`).

### The sync process

Every sync runs in a second ircd process, `ircd --gitsync-sync`, started the way the REHASH configuration check starts `ircd -k` (same binary, new image, own process group). The server keeps serving, kills the process at `GITSYNC_DEADLINE`, and applies the result itself.

- **What it does:** only the git work (libgit2). It reads no configuration file and writes no log: the request comes on its stdin, line records go back on its stdout. It has default signals, its own process group and no core dumps, dies with the server on Linux (`PR_SET_PDEATHSIG`), has its own alarm at the deadline plus 10 s, and holds no descriptor of the server's. Run by hand it says what it is for and exits 64. Other exit codes: 65 another protocol, 66 malformed request, 127 exec failed.
- **What the server keeps:** reading, validating and writing the include file, the rehash, the certificate install, the TOFU bookkeeping, notices and statistics.
- **Statuses:** `Timeout` (killed at the deadline, with where it was, for example "timed out after 120 s connecting to host:22 (the connection or the SSH handshake)"; the phase named varies: "authenticating to host:22", "fetching from host:22", "updating the checkout", ...) and `Sync process error` (could not start, crashed or died by a signal, malformed result, or another protocol).
- **Which binary runs:** natively on Linux the sync process is the server's own running image (`/proc/self/exe`), so it is always the server's build, whatever happened to the file on disk. Only a server run under valgrind, or on a system without `/proc`, starts it from the ircd file on disk (the path it was started as, else `SPATH`), which after an upgrade without RESTART can be another build. If that build speaks another GitSync protocol nothing syncs, and the status says "the ircd binary on disk speaks GitSync protocol N; RESTART to sync". A build from before the sync process answers `--gitsync-sync` with its usage text and exit status 1, and the status says "the sync process exited with status 1". RESTART fixes either.
- **kqueue engine (BSDs, macOS):** SIGCHLD is ignored there, so the kernel reaps every sync process and the server never learns its exit status. A sync that ends with a result works as anywhere (an OK result applies and the next sync does not repair), and another protocol's answer is still told, but the diagnoses read from the exit status (could not be started 127, refused its request 66, died of a signal, exited with status N) all read as "the sync process ended without a result".
- **Force while a sync runs:** `/GITSYNC force` (local or routed) queues ONE forced sync for when the current one ends; every oper who forced meanwhile is told that sync's result. A periodic tick while a sync runs is skipped. An oper who forces is answered "Triggering GitSync..." at once and hears the result when it is applied; one who has left, or whom the applied configuration exited, is told nothing.
- **Status:** `GITSYNC status` and `STATS` show `Running: <n> s, <phase>` while a sync runs.
- **Repair:** at the first sync of every server process (a RESTART or a crash kills a running sync too), and after every sync that did not end with a complete OK result (one the server killed, one that crashed or that something else killed -- the OOM killer, its own alarm, an operator -- and one that failed), the sync first removes every `*.lock` file under `<checkout>/.git` (a regular file or a symbolic link, the link itself) and every `<checkout>.clone-*` directory the server's user owns, then fetches and resets as usual. It removes nothing else: it follows no symbolic link at any depth, and leaves alone a `<checkout>.clone-*` entry that is not a directory or that another user owns. The log says what it removed ("GitSync: the repair removed the lock file <path>", "GitSync: the repair removed the clone directory <path>"), never why: the cause is one of the above. A lock file it cannot remove or look at, or a directory under `.git` it cannot read, fails that sync before the fetch ("cannot repair <checkout>: a lock file under its .git may stay"; the log says which, and the operators are told), and the next sync repairs again; the fetch would fail on such a lock anyway. A clone directory it cannot remove, or a checkout parent it cannot open or list (one the server's user can only search, such as a root-owned 0711 directory), never fails the sync: it is a WARNING in the log only, naming the path and the error, and the sync goes on (a first clone picks a fresh name).
- **Changed settings:** the result is dropped unapplied ("the configuration changed during the sync; not applied") when `GITSYNC_REPOSITORY`, `GITSYNC_BRANCH`, the host fingerprint, `GITSYNC_CA_FILE` or `GITSYNC_CERT_TAG` changed while the sync ran. Turning `GITSYNC_ENABLE` off kills a running sync.
- **SSH key:** when `GITSYNC_SSH_KEY` names a missing key, the server generates it before the sync, for an SSH remote only. `/GITSYNC pubkey` is unchanged.
- **Cost:** the sync process is started with posix_spawn, as the REHASH check is: about 0.5 ms for the main loop whatever the server's size, measured on a native run (not under valgrind); the fork it replaced cost about 27 ms at 1 GB and 57 ms at 2 GB. It starts under strict overcommit. Neither holds under valgrind or with glibc before 2.24, where posix_spawn is a fork. It holds only descriptors 0-2 (the spawn closes the rest where it can, and the process closes them itself as its first act, also in a chroot without /proc on a kernel without close_range). On Linux the server is not dumpable while it prepares and runs the spawn (microseconds, never the child's life), so a child killed before its exec (by a seccomp policy, say) ends alone on every kernel; where the server's dumpability is 2 (a set-user-ID or file-capabilities ircd with `fs.suid_dumpable` 2) or cannot be read or set, it is left alone and the process does the closing itself. The server calls `prctl()` at each spawn, so a seccomp policy that kills at `prctl()` would kill it. On Linux it dies with the server (also when the binary has file capabilities); elsewhere it only exits at once if the server is already gone when it starts. `IRCD_CHILD_OF`, which the server sets for it, is internal. An ircd binary on disk from before this change, started by a newer server (under valgrind or without /proc), does none of that first act.
- **Code:** `ircd/gitsync_git.c` (git work), `gitsync_proto.c` (request and records, `GITSYNC_PROTO` 1), `gitsync_child.c`, `gitsync_spawn.c`, `child_spawn.c`, `gitsync_sched.c` (pure scheduler: IDLE, RUNNING, APPLYING); each has a CMocka suite.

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
