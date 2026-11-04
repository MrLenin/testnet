# Chathistory trimming without main-loop stalls — design

Date: 2026-11-02. Status: APPROVED (user, 2026-11-03 "let's start on the chathistory trim"); builder-checked; user answers folded in (2026-11-02 ~20:20).
Repo: Nefarious IRCd fork (`nefarious/`, branch `ircv3.2-upgrade`). Recon map: session scratchpad `purge-map.md` (2026-11-02); its findings are summarised here.

## Intent and why

The chathistory store must never freeze the server. Today the retention purge (`history_purge_old`, `ircd/history.c` ~3034) reads every row of the messages column family on the main loop every `CHATHISTORY_MAINTENANCE_INTERVAL` (300 s). On the test bed (222 MB store, valgrind) that freezes the IRCd for 17–21 s every five minutes, which already fails tests and would, on prod, grow with the stored history.

The second trimming path — capacity eviction — no longer exists in practice. The size cap was inherited from LMDB (which needed the database allocated in full), kept as a cap under MDBX, and lost in the move to RocksDB: `history_db_utilization` always returns 0 and `HISTORY_MAP_SIZE_MB` is ignored, so prod has no size cap. The only thing that removes rows inside retention is `history_emergency_evict`, which runs inline when a write fails with ENOSPC and deletes the first 500 keys in key order (the alphabetically-first target), not the oldest.

The user wants both paths to work and both to be safe: "better to hit a cap than to run out of disk space", and neither path may freeze the server.

## Goals

1. **No stall from trimming.** Neither retention age-out nor capacity eviction ever blocks the main loop for more than a small time budget per slice, at any store size, on prod and on the bed. A large backlog (the first pass after a long gap, a cap hit, a retention change) drains over minutes in slices, never in one pass.
2. **Retention age-out works as today**: rows older than `CHATHISTORY_RETENTION` days are removed, with their index rows.
3. **A real size cap on RocksDB.** When the store reaches the cap, history inside retention is evicted under the fairness rules below, before the disk can fill.
4. **Fair eviction (user's intent):**
   - A single account may hold at most a fixed share of the cap (`CHATHISTORY_USER_QUOTA_PCT`, default 10%). An account over its share has **its own oldest messages** evicted first, so heavy talkers and flooders only displace their own history.
   - The share is counted **per account across the whole store** (all channels and PMs), not per channel.
   - The share is applied **only once the store reaches the cap** (user): it decides who is evicted first; below the cap nobody is trimmed for holding a large share. Per-owner totals therefore only rank holders and may be approximate or rebuilt by a sliced scan.
   - Unauthenticated senders: a fresh session id per connection would give each reconnect or clone a fresh share, so **unauthenticated rows are owned by the sender's IP** (IPv6 by a prefix), never by nick (controller's call from the user's lean toward per-IP; see open items).
   - When the store is at the cap and **nobody is over their share**, the **oldest messages overall** go first.
5. **Federation stays truthful where it is cheap to.** "Oldest overall" eviction moves the server's real cutoff inside its advertised retention, so the advertised coverage must follow it (federation then routes older requests elsewhere). Evicting one over-share account's oldest rows does **not** change the advertised window (user: "technically the retention window hasn't changed, just one user's history has"): no per-target or per-owner coverage accounting. Those gaps are either invisible to clients or marked (user leans either; builder picks, preferring an existing marker such as the store's GAP row type if cheap).
6. **Fix the purge's existing bugs** found in recon: the reply cascade deletes replies still inside retention; the cascade deletes only a child's legacy msgid key (the new-scheme key is orphaned); a cascaded REDACT leaves its `redact_index` row forever; `history_emergency_evict` reads `msg_target` uninitialised when `parse_key` fails (~3870); quota counters drift past 512 purged rows per pass.

## Non-goals

- **GitSync's synchronous fetch/clone on the same 300 s tick** (`gitsync.c`) — a separate fix (user, 2026-11-02).
- The hourly metadata-env scans (`metadata_account_purge_expired`, the W4 tombstone purge) and `presence_retention_sweep` — separate; note them in the plan as the same class of problem.
- Changing what history is stored, the CHATHISTORY client protocol, or retention semantics beyond goal 5.

## Anti-goals (would be a failure even if it "works")

- A flood or one very active user causing **anyone else's** history to be evicted while that user is over their share.
- Any trim pass freezing the server for seconds, including the first pass on prod after deploy (prod has months of 7/14-day churn; it does age out today, but the full-scan cost grows with the store).
- Eviction keyed by nick (nicks change and are reused).
- Federation routing CHATHISTORY requests to a server for a span it has evicted.
- Losing a row's index rows out of step with the row in a way readers do not already tolerate (a row and its index deletes stay in one batch).

## Constraints

- Store: RocksDB 9.10.0 via the in-tree C API wrapper (`ircd/db_rocksdb.c`); history env CFs: messages, msgid_index, targets, quotas, reply_index, redact_index, ml_content, ml_paste_secrets. Key layout (recon): messages = `fold(target)\0<sec>.<ms>\0msgid` — time-ordered **within a target**, not across targets; `redact_index` is the only globally time-ordered store; msgid order is not time order.
- "Older than T" is one contiguous key range **per target** — the existing comment that a full scan is unavoidable is false (per-target skip-scan is valid; `history_purge_incarnation` already uses per-target range seeks).
- The `targets` CF cannot enumerate every target (JOIN/PART/QUIT-only channels never get an entry).
- Readers already tolerate missing rows and most orphans (lookups fall back to the msgid's embedded time; `attach_context` skips missing children; queries pin a snapshot). Not tolerated: an `ml_content` blob outliving its row (a paste URL keeps serving it).
- Available but unused today: DeleteRange, iterator bounds, compaction filters, periodic compaction, compact-on-deletion, `suggest_compact_range`; a 4-worker thread pool (`thread_pool.c`, used only by async crypt) whose results come back through a self-pipe on the event loop. Worker code must not call `log_write` or `feature_*`.
- Existing quota code is unreliable (user: written by an older model, often incomplete): it counts per **channel + account**, only for authenticated senders, its limit is derived from `CHATHISTORY_MAX` (the 100-row page size), `history_quota_check` has no caller, and it is write-only. Treat it as replaceable, not as a base.
- Federation coverage is advertised with `CH A S` at link time and relied on by `server_retention_covers` (`m_chathistory.c` ~4200-4223).
- Version skew is standing (the fork ships to F1 then F2; legacy peers never see chathistory S2S). Classify any wire change SKEW-SAFE / RECEIVER-FIRST / CAPABILITY-GATED.
- TDD: CMocka for pure logic (slicing, fairness selection, quota accounting), Vitest bed tests one file at a time.

## Decided (by the user unless marked)

- Both paths must stay under a small per-slice budget (user: "the former" — neither path ever freezes the server beyond a small budget).
- Restore a real size cap (user: "a cap is probably wise to have, better to hit a cap than to run out of disk space").
- Fairness: an account over its share loses its own oldest first; per-account share across the store; at the cap with nobody over their share, oldest overall goes first (user, 2026-11-02).
- The share applies only once the store reaches the cap (user).
- Per-account trims do not change the advertised retention window; no coverage accounting; gaps invisible or marked (user).
- **Controller's call (from the user's lean):** unauthenticated rows are owned by IP (IPv6 prefix), not session id, so reconnects and clones share one bucket.
- **Controller's call:** no exemptions (services, bridges, opers) in this work — with the share applied only at the cap, a bridge carrying most of a channel is trimmed only when the store is full; the user found exemptions "trickier" and left them open.
- GitSync is a separate fix (user).
- **Controller's call:** a per-slice budget of roughly 10–20 ms of main-loop time (or the equivalent if work moves off the main loop); the builder picks the exact number and makes it a feature.
- **Controller's call:** the purge bugs in goal 6 are fixed as part of this work, since every trim path runs through the same delete code.

## Left to the builder

- **Mechanism.** Recon's candidate shapes (none chosen): (A) per-target skip-scan on the main loop with a persistent cursor and a time budget per slice; (B) the trim work on a worker thread, with a main-thread callback for broadcasts/logging; (C) RocksDB compaction filters per CF with an atomically updated cutoff (non-deterministic timing; readers would need a retention clip); (D) a new time-ordered index CF written with every message, so age-out and "oldest overall" eviction walk exactly `[0, cutoff)` in bounded slices. Fair eviction needs "oldest messages of account X" and "oldest overall" cheaply — weigh how each shape supports that (an owner-ordered index may be needed).
- **How "size" is measured** (e.g. RocksDB live SST size properties) and what the cap is called/configured as (reuse or replace `HISTORY_MAP_SIZE_MB`), including headroom so the cap is reached well before ENOSPC; what `history_emergency_evict` becomes.
- **Quota accounting:** bytes vs rows, where per-owner totals live (persisted vs rebuilt by a sliced scan near the cap), how a row's owner is recorded (account, else IP bucket, at store time), and handling of rows stored before this change (no owner recorded).
- **Federation:** how eviction inside retention is advertised (new or existing `CH A` form, its skew class) and how peers treat it.
- **Tombstone build-up** from point deletes at target heads (DeleteRange / compact-on-deletion / suggest-compact).
- **Migration/backfill** for any new index or owner data, itself sliced.
- Observability: STATS output and log lines for slices, backlog, evictions and cap state.

## Open items (user undecided; the build must not block on them)

- **Per-IP storage rate limit** (user: "maybe better to cap how much they can store per time period by ip? Not sure"): a limit on how much history an IP may add per period, on top of IP-owned buckets. Not in this work unless the user decides; design the owner model so it can be added.
- **Exemptions / different shares** for services (X3), bridge/relay accounts, opers: undecided; leave a clean place for a per-owner override, implement none.
- `CH W` rows (history forwarded from servers that do not store it) carry only an account or `*`: builder decides their owner bucket without a wire change (e.g. the account if present, else one bucket per forwarding server), and notes it.
