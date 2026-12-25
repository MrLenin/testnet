# W4 Account State Across Fork Servers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-user S2S state is addressed by account (authenticated) or session id (unauthenticated), never by nick. Per-account stores (metadata rows, PERSISTENCE settings and profiles, read markers) converge between fork servers by last-writer-wins with tombstones: pulled when an account attaches and re-pulled at link end-of-burst.

**Architecture:** Every account-store write gets an HLC stamp in a new `metadata_clock` column family (live or tombstone). New `MD` target forms carry stamped rows (`=account`), unauthenticated users (`!sessid`) and a hop-local pull (`?` / `.`). Receivers merge by a pure LWW rule (`metadata_lww.c`, CMocka). A session-id → clients index (`sessid_index.c`, CMocka) resolves `!sessid`. Receivers ship first (push 1); senders and pulls ship second (push 2).

**Tech Stack:** C (ircu/Nefarious, RocksDB through `db_*`), CMocka, Vitest on the linked bed.

**Spec:** `.claude/para/projects/s2s-second-fork-server-audit-2026-10.md` (items 0.5, 1.3, 1.7, 1.8 "Metadata over the receiver's limits", Tier 2 `/REGISTER`). Roadmap: `.claude/para/projects/2026-10-24-s2s-fix-roadmap.md` (D1 decided: pull on attach + re-pull at EOB, per-key LWW with timestamped tombstones, markers ride the same mechanism. Alternatives not taken: full account-store burst at link; digest anti-entropy).

## Global Constraints

Copied from the roadmap:

- **Base and branches ([[fork-branch-workflow]], user 2026-10-24):** one branch per workstream off `upstream/ircv3.2-upgrade` @ `4d5a935`, in its own worktree under the session scratchpad. No hardening twin (`ircv3.2-hardening` is deleted). Ship = rebase onto the current `upstream/ircv3.2-upgrade`, re-test, fast-forward push to evilnet only. Bed = detached HEAD at the commit under test (a throwaway detached merge when several workstreams are tested together).
- **Read first:** `.claude/skills/nefarious-codebase`, `p10-protocol`, `test-writing`; any change to `bounce_*`/BS/BX also `bouncer-architecture` (hard invariants) and gets a bouncer-analyst pass.
- **Legacy peers never receive a token or tag they do not understand** — decide by `IsIRCv3Aware(<next hop>)` (`cli_from(target)`), never by "legacy drops it".
- **One event = one msgid and one time** across stored rows, live `@time`, presence and every relay path.
- **Per-user S2S state is addressed by account when authenticated, else session id** — never nick, never numeric (user, 2026-10-24).
- **Version skew is standing.** Every task that changes the wire is classed **SKEW-SAFE**, **RECEIVER-FIRST** or **CAPABILITY-GATED**; the class goes in the commit message (D4).
- **TDD:** the failing test first. CMocka for self-contained C logic; Vitest bed tests run from `tests/` one file at a time (`IRC_HOST=localhost npm test -- src/<path>`), never the full suite, never two runs at once.
- **Bed = the prod graph:** hub `nefarious` (port 6667) = F1; leaf `nefarious2` (port 6668) = F2; stock slot `nefarious-upstream` (port 6671) = L. Rebuild BOTH fork images for any cross-server change and confirm each container runs the new binary. After a hub restart, oper `CONNECT upstream.fractalrealities.net` and `CONNECT leaf.fractalrealities.net`.
- **Commits/pushes:** local commits per task on the workstream branch (D5); stage named files only, never `data/` confs; push only on the user's go.

W4-specific:

- **Branch:** `fix/s2s-w4-account-state`, created once W2 is on `upstream/ircv3.2-upgrade`. W4 consumes `feature_int(FEAT_HLC_MAX_FORWARD_MS)` (W2, default 60000). W2 normalises a negative value to 0 (unbounded) only at its parse.c call site (427356b): put that in one shared helper (e.g. `hlc_max_forward_ms()` in crdt_hlc.c) and use it in both parse.c and `md_stamp_ahead`'s caller, and compare by subtraction there too (W2 final review Minor 3). Line numbers below are @4d5a935; re-locate by the quoted code if W1–W3 moved them.
- **Two pushes (RECEIVER-FIRST):** push 1 = Tasks 1–7. Push 2 = Tasks 8–10, and only after F1 and F2 both run push 1. Push 1 by sha: `git push upstream <task-7-sha>:ircv3.2-upgrade`.
- **Store keys:** build every key and seek prefix with `build_lmdb_key` / `build_readmarker_key` (an empty second component gives the `name\0` prefix). Never hand-build one. Compare names with `ircd_strcmp`. Session ids are case-sensitive.
- **`$WT`** = `<session scratchpad>/w4-account-state`. **BD (bed deploy)** = `git -C /home/ibutsu/testnet/nefarious checkout --detach $(git -C $WT rev-parse HEAD) && cd /home/ibutsu/testnet && scripts/dc.sh -l build nefarious nefarious2 && scripts/dc.sh -l up -d && docker exec nefarious readlink /home/nefarious/bin/ircd && docker exec nefarious2 readlink /home/nefarious/bin/ircd`, then relink from a hub oper if the hub restarted. **VT f [-t name]** = `cd /home/ibutsu/testnet/tests && IRC_HOST=localhost timeout 400 npm test -- src/ircv3/<f> -t "<name>"`.
- **Bed trap:** the leaf autoconnects to the hub (`connectfreq = 30 seconds`, `data/ircd2.conf`). Work done inside a split must finish in under 20 s. Create fresh accounts before the SQUIT.
- **Testnet test files** (`tests/src/…`): commit them locally per task on testnet main, named files only, unpushed (user, 2026-10-24). The commit steps below name the nefarious files; add a testnet commit of the task's test files after each.

## Wire reference (every task uses these forms)

| Form | Meaning | First sender | An older fork receiver |
|---|---|---|---|
| `MD <nick> <key> [*\|P] [:v]` | legacy user target | today; fallback when `P10_MESSAGE_TAGS` is off | applies to `FindUser` (guarded from Task 3) |
| `MD *<account> <key> [*\|P] [:v]` | unstamped account write (oper) | today | applies to local clients + store |
| `MD =<account> <stamp> <key> <flags> [:piece]` | stamped account row: live write, relay, burst, pull reply. flags `*` public, `P` private, `D` tombstone (no value). `*+` / `P+` = more pieces of this value follow | Task 8 | drops it (no client named `=…`) |
| `MD !<sessid> <key> [*\|P] [:v]` | unauthenticated user's ephemeral key | Task 8 | drops it |
| `MD ? <seq> <A\|R> <acct>[,<acct>…]` | pull, hop-local, ≤16 accounts. `A` = rows + markers, `R` = rows. seq 0 = unqueued | Tasks 9, 10 | drops it |
| `MD . <seq>` | end of the reply to `<seq>` | Task 4 | drops it |
| `MR <account> <target> <ts>` | read marker (unchanged; pull replies use it too) | today | max-merge |

Stamp text = `<ms>.<logical>.<node>`, decimal, from the HLC (`struct HLC` physical_ms, logical, node_id). A row without a clock entry has stamp `0.0.0`.

**Why subcommands of `MD` and not a new token:** MD is already v3-only on every send path (`sendcmdto_serv_butone_v3`, burst gated on `IsIRCv3Aware`). Every new form lives in the one handler `ms_metadata`. An older fork peer drops all four new prefixes silently: `FindUser("=…")` is NULL at `m_metadata.c:1519-1521`, so nothing is applied, relayed or flagged as a protocol violation. `= ! ? .` cannot begin a nick (`table_gen.c` NTL_IRCNK) or a channel (NTL_CHPFX `#&`), and `*` keeps its meaning. A new token would need `msg.h` and parse-table entries and gain nothing: an older peer drops an unknown token too.

**Bounds:** chunk ≤300 value bytes per line. A pull reply sends ≤128 rows per account (`MDSYNC_MAX_ROWS`) and ≤256 markers per account, the newest by timestamp (`MDSYNC_MAX_MARKERS`). The EOB queue keeps one outstanding request per link, so at most 16 accounts' replies are in flight. An attach pull fires at most once per account per 60 s (`MDSYNC_PULL_INTERVAL`, a 4096-entry table; a full table is cleared). A tombstone lives `METADATA_TOMBSTONE_TTL` (new feature, default 2592000 s). Any cap that is hit is logged at `L_WARNING` with the account and link.

## Review Focus

1. A value longer than one S2S line (a PERSISTENCE profile `channels` list, up to 1023 bytes) must arrive whole and identical. Test in Task 8 ("channels list longer than one S2S line").
2. A store key of 64+ bytes (profile names of 26+ chars give `draft/persistence/profile/<name>/auto-replay`) must not hide later rows at attach (`metadata_account_list` `break`s today, metadata.c:794-797). It must not be truncated into memory (`create_entry` cuts at 63) and must still sync. Test in Task 3 ("64+ byte store key").
3. A peer stamp far in the future must be refused, not adopted. CMocka `stamp_ahead_*` in Task 2. The bed cannot skew clocks (shared host clock).
4. A `METADATA CLEAR` during a split must stay cleared after relink (`metadata_account_clear` must leave tombstones). Test in Task 10 ("CLEAR during a split").
5. An older fork peer that ignores `MD ?` stalls only its own link's EOB queue; attach pulls and other links continue. Review-only: the bed has no older fork peer (the slot is legacy and never sees MD).

---

## Stage 1 — receivers and local fixes (push 1)

### Task 1: Session-id → clients index

> **Bouncer-analyst review 2026-10-24: OK with edits.** The writer set is complete (`list.c:262`, `:280-283` + the nine `bouncer_session.c` sites; no whole-struct copies); unlinking in `free_client` is REQUIRED (a linked node that is memset corrupts its chain); no bouncer decision reads the index, so the swap is safe (record that verdict in the commit body). Edits: (1) `client_find_by_session_id(sessid, NULL, 0)` cannot filter to `IsUser` through `sessid_index_find(.., max 0)` — add a predicate/iterator to the pure API (`size_t sessid_index_count_if(const char *key, int (*pred)(void *owner))` or an iterator) and a CMocka case for a filtered count with max 0. (2) The setter must NOT call `presence_purge_session`; each call site keeps its own purge, and `make_client` adopting a shared `,S` id never purges. (3) Re-run Step 7's grep after rebasing onto W3 (its Tasks 6 and 8 touch rebind and demote). (4) The index answers "whose id is X", not "who is in session X": the demote leaves the demoted alias on its old id (`:6532`, `:6584`; pre-existing, registered), kept-apart sessions share an id, and in hard mode both servers restore a ghost of the same session (`:2840`, `:3536`) — one id, two user owners, one local and one remote. Task 4's "exactly one unauthenticated client" rule stays.

**Files:**
- Create: `ircd/sessid_index.c`, `include/sessid_index.h`, `ircd/test/sessid_index_cmocka.c`
- Modify: `include/client.h:605-611` (field), `:697-699` (accessor); `include/list.h`; `ircd/list.c:255-285` (make_client mint + adoption), `:316-345` (free_client); `ircd/bouncer_session.c:417-428` (sessid_in_use_locally) and the nine writers at `:1602, 1985, 3575, 4439, 4449, 6159, 8433, 8944, 9010`; `ircd/Makefile.in:211-228`; `ircd/test/Makefile.in:30-58, 66-100, 428-442` (copy the `bouncer_deauth` pure-module pattern)

**Interfaces:**
- Produces (pure, `sessid_index.h`, no ircd headers):
  `#define SESSID_INDEX_KEYLEN 40` (== `S2S_SESSID_BUFSIZE`; static-assert in list.c)
  `struct SessidLink { struct SessidLink *sl_next; void *sl_owner; char sl_key[SESSID_INDEX_KEYLEN]; unsigned char sl_linked; };`
  `void sessid_index_set(struct SessidLink *link, void *owner, const char *key);` unlinks if linked, copies the key, and links only if the key is non-empty
  `void sessid_index_unlink(struct SessidLink *link);` a no-op when not linked
  `size_t sessid_index_find(const char *key, void **owners, size_t max);` exact case-sensitive match; fills up to `max`, returns the total
- Produces (list.c / list.h): `void client_set_session_id(struct Client *cptr, const char *sessid);` is the only writer of `cli_session_id`. `size_t client_find_by_session_id(const char *sessid, struct Client **out, size_t max);` counts and fills `IsUser` clients only. Field `struct SessidLink cli_sesslink;` with accessor `cli_sesslink(c)`.
- Note: one id can name several clients (a bouncer primary and its aliases; kept-apart sessions). Callers decide what a multi-match means.

- [ ] **Step 1: Worktree and configure.** `git -C /home/ibutsu/testnet/nefarious fetch upstream && git -C /home/ibutsu/testnet/nefarious worktree add -b fix/s2s-w4-account-state $WT upstream/ircv3.2-upgrade && cd $WT && ./configure --enable-debug --with-maxcon=4096 >/dev/null && make >/dev/null`

- [ ] **Step 2: Write the failing CMocka suite** `ircd/test/sessid_index_cmocka.c` (owners are plain `int` addresses):

```c
find_returns_every_owner_of_a_key:  set(l1,&o1,"K"); set(l2,&o2,"K"); set(l3,&o3,"K");
                                    assert_int_equal(3, find("K", out, 8)); /* out holds &o1,&o2,&o3 in any order */
set_moves_owner_to_new_key:         set(l1,&o1,"K1"); set(l1,&o1,"K2"); assert 0 == find("K1",..), 1 == find("K2",..)
unlink_removes_only_that_owner:     two owners on "K", unlink(l1) -> find("K") == 1 and out[0] == &o2
empty_key_is_not_indexed:           set(l1,&o1,"") -> l1.sl_linked == 0, find("") == 0
keys_are_case_sensitive:            set(l1,&o1,"AbC") -> find("abc") == 0, find("AbC") == 1
find_respects_max_returns_total:    three on "K" -> find("K", out, 1) == 3, only out[0] written
relink_same_key_is_idempotent:      set twice with "K" -> find("K") == 1
unlink_unlinked_is_noop:            zeroed link -> unlink() does not crash, sl_linked stays 0
```

Add `sessid_index_cmocka` to CMOCKA_TESTPROGS, DEP_SRC and a rule like `bouncer_deauth`'s, then `./config.status`.

- [ ] **Step 3: Run, expect FAIL.** `cd $WT/ircd/test && make sessid_index_cmocka` fails with "No rule to make target ../sessid_index.c".

- [ ] **Step 4: Implement `ircd/sessid_index.c`.** 4096 buckets, FNV-1a over the key bytes, singly linked chains. Unlink walks the chain of `link->sl_key` (the indexed key, not the client's current id). A writer that ever bypassed the setter would then leave a stale entry that `client_find_by_session_id` filters out with `strcmp(cli_session_id(owner), sessid) == 0`; it can never return a wrong client.

- [ ] **Step 5: Run, expect PASS.** `make sessid_index_cmocka && ./sessid_index_cmocka` prints "8 passed".

- [ ] **Step 6: Wire it.** In make_client, mint into a local buffer and call `client_set_session_id` (both branches; adoption uses `cli_s2s_sessid(cptr)`). In free_client, call `sessid_index_unlink(&cli_sesslink(cptr))` before the client goes back to the free list. Replace the nine `ircd_strncpy(cli_session_id(x), …)` writers with `client_set_session_id`. `sessid_in_use_locally` returns 1 when `client_find_by_session_id(sessid, NULL, 0) > 0`, replacing its GlobalClientList walk; keep the persisted-record check.

- [ ] **Step 7: Verify there is one writer.** `grep -nE "ircd_strncpy\(cli_session_id|generate_sessid\(cli_session_id" $WT/ircd/*.c` prints nothing. `make -C $WT` builds with no warnings in the touched files.

- [ ] **Step 8: Bouncer-analyst pass** on the bouncer_session.c diff (mechanical writer swap; hard invariants unchanged). Record its verdict in the commit body.

- [ ] **Step 9: Commit.** `git -C $WT add ircd/sessid_index.c include/sessid_index.h ircd/test/sessid_index_cmocka.c include/client.h include/list.h ircd/list.c ircd/bouncer_session.c ircd/Makefile.in ircd/test/Makefile.in && git -C $WT commit -m "sessid: index clients by session id" -m "One id can name a primary and its aliases. cli_session_id has one writer, client_set_session_id. sessid_in_use_locally no longer walks every client." -m "Skew: SKEW-SAFE"`

### Task 2: Pure LWW, stamp and MD-wire codec

**Files:**
- Create: `ircd/metadata_lww.c`, `include/metadata_lww.h`, `ircd/test/metadata_lww_cmocka.c`
- Modify: `ircd/Makefile.in:211-228`, `ircd/test/Makefile.in` (same pattern as Task 1)

**Interfaces (produced, pure; only `<stdint.h>`/`<stddef.h>`):**
```c
struct md_stamp { uint64_t ms; uint16_t logical; uint16_t node; };
#define MD_STAMP_BUFSIZE 32
int  md_stamp_parse(const char *text, struct md_stamp *out);          /* 0 ok, -1 malformed */
int  md_stamp_format(char *buf, size_t len, const struct md_stamp *s); /* chars written, -1 */
int  md_stamp_cmp(const struct md_stamp *a, const struct md_stamp *b); /* ms, logical, node */
int  md_stamp_ahead(const struct md_stamp *s, uint64_t now_ms, uint64_t max_forward_ms);
struct md_version { struct md_stamp st; int tombstone; int vis; const char *value; size_t vlen; };
int  md_lww_take(const struct md_version *local /* NULL = absent */, const struct md_version *incoming);
int  md_clock_encode(char *buf, size_t len, const struct md_stamp *s, int tombstone); /* "L<stamp>"/"D<stamp>" */
int  md_clock_decode(const char *buf, size_t len, struct md_stamp *s, int *tombstone);
int  md_wire_key_valid(const char *key);
enum md_target_kind { MD_T_NICK, MD_T_CHANNEL, MD_T_ACCOUNT, MD_T_ACCOUNT_STAMPED,
                      MD_T_SESSION, MD_T_PULL, MD_T_PULL_END, MD_T_INVALID };
enum md_target_kind md_target_classify(const char *parv1);
int  md_flags_parse(const char *tok, int *vis /*0 pub,1 priv*/, int *tombstone, int *more);
struct md_chunk { char account[16]; char key[128]; char stamp[MD_STAMP_BUFSIZE]; int vis;
                  int active; int dropped; size_t len; char value[1024]; };
enum { MD_CHUNK_ERROR = -1, MD_CHUNK_PENDING = 0, MD_CHUNK_DONE = 1 };
int  md_chunk_feed(struct md_chunk *c, const char *account, const char *stamp, const char *key,
                   int vis, int more, const char *piece);
int  md_pull_parse(int parc, char *parv[], unsigned long *seq, char *scope,
                   char *accounts[], int max);   /* splits parv[4] on ',' in place; count or -1 */
```

Rules the tests pin:
- **LWW** (`md_lww_take`): take when local is absent. Otherwise the newer stamp wins. On equal stamps: two tombstones → keep; one tombstone → the live row wins; two live rows → the larger value wins (memcmp over the shorter length, then the longer one); identical → keep.
- **Keys:** a non-`draft/persistence/` key follows `is_valid_key` (`m_metadata.c:71-93`): 1–63 bytes, `[A-Za-z0-9_./-]`, no leading digit. A `draft/persistence/` key (case-insensitive prefix) is 1–127 bytes of 0x21–0x7e and may not start with `:`.
- **Classify:** `#`/`&` → CHANNEL. `*x` → ACCOUNT. `=x` → STAMPED. `!x` → SESSION. Exactly `?` → PULL, exactly `.` → PULL_END. A bare `* = !`, the empty string, or `?`/`.` followed by more → INVALID. Anything else → NICK.
- **Flags:** `*` `P` `D` `*+` `P+` are valid; anything else (including `D+`) → -1.
- **Chunks:** a line with no `+` and no pending value → DONE with `value` = piece. A line whose (account, stamp, key, vis) differ from the pending value drops the pending value, sets `dropped=1`, and starts fresh. Over 1023 bytes total → ERROR and reset.
- **Pull:** parv[2] = decimal seq, parv[3] = `A` or `R`. parv[4] holds 1–16 non-empty names of ≤15 bytes; otherwise -1.

- [ ] **Step 1: Write the failing suite** `ircd/test/metadata_lww_cmocka.c`:

```c
stamp_roundtrip:            parse("1729781234567.3.42") -> {1729781234567,3,42}; format -> same text
stamp_parse_rejects:        "", "1.2", "a.b.c", "1.65536.1", "1.1.65536", "1.2.3x", "-1.0.0" -> -1
stamp_cmp_order:            {5,0,9} < {5,1,0} < {6,0,0}; equal -> 0
stamp_ahead_boundary:       ahead({now+60000,0,0}, now, 60000) == 0; ahead({now+60001,..}) == 1
take_when_absent:           take(NULL, live) == 1; take(NULL, tomb) == 1
newer_wins_older_loses:     take({5},{6}) == 1; take({6},{5}) == 0
later_delete_beats_set:     take(live{5}, tomb{6}) == 1
later_set_beats_delete:     take(tomb{5}, live{6}) == 1
equal_live_beats_tomb:      take(tomb{5}, live{5}) == 1; take(live{5}, tomb{5}) == 0
equal_value_tiebreak_symmetric: a="abc",b="abd" at {0}: take(a,b) == 1 && take(b,a) == 0;
                            "ab" vs "abc": the longer wins
identical_keeps:            take(x, x) == 0
clock_codec:                encode({7,1,2},0) == "L7.1.2"; encode(..,1) == "D7.1.2"; decode both back;
                            decode("X7.1.2"), decode("L"), decode("") -> -1
wire_keys:                  valid "pronouns", "a.b-c/d_e"; invalid "1abc", "", 64*'a', "has space";
                            valid "draft/persistence/profile/" + 32*'p' + "/auto-replay" (70 bytes);
                            invalid "draft/persistence/" + 120*'x' (138 bytes)
classify_table:             "#c" CHANNEL, "&c" CHANNEL, "*acct" ACCOUNT, "=acct" STAMPED, "!Ab+/9" SESSION,
                            "?" PULL, "." PULL_END, "*" "=" "!" "" "?x" ".x" INVALID, "Nick[1]" NICK
flags_table:                "*" {0,0,0}, "P" {1,0,0}, "D" {-,1,0}, "*+" {0,0,1}, "P+" {1,0,1}; "D+","x","" -> -1
chunk_three_pieces:         feed(..,more=1,"aaa"), feed(..,1,"bbb") -> PENDING; feed(..,0,"cc") -> DONE, value "aaabbbcc"
chunk_single_line:          feed(..,0,"v") -> DONE, value "v"
chunk_mismatch_restarts:    pending for key k1, feed key k2 more=0 -> DONE with k2's piece, dropped == 1
chunk_overflow:             pieces summing to 1024 bytes -> ERROR, active == 0
pull_parse_ok:              {"?","7","A","acct1,acct2"} -> 2, seq 7, scope 'A', names "acct1","acct2"
pull_parse_rejects:         scope "X"; seq "7x"; 17 names; a 16-char name; empty list -> -1
```

- [ ] **Step 2: Run, expect FAIL.** `cd $WT/ircd/test && make metadata_lww_cmocka` fails on missing `../metadata_lww.c`.
- [ ] **Step 3: Implement `ircd/metadata_lww.c`** to the rules above (strtoull with full-string checks; no allocation).
- [ ] **Step 4: Run, expect PASS.** `./metadata_lww_cmocka` passes every case.
- [ ] **Step 5: Commit.** `git -C $WT add ircd/metadata_lww.c include/metadata_lww.h ircd/test/metadata_lww_cmocka.c ircd/Makefile.in ircd/test/Makefile.in && git -C $WT commit -m "metadata: pure LWW rule, stamps and MD wire codec" -m "Skew: SKEW-SAFE"`

### Task 3: Stamped account store; `=` and `*account` receivers; nick-target origin guard

**Files:**
- Create: `ircd/metadata_sync.c`, `include/metadata_sync.h`
- Modify: `include/metadata.h`; `ircd/metadata.c:92-94` (CF handle), `:238-328` (open `metadata_clock`, add it to the casefold `cfs[]` at `:305-309` with `DB_CASEFOLD_ALL`), `:509-607` (set_ts writes the clock), `:745-850` (`break`→`continue` at `:794-797`), `:856-904` (clear leaves tombstones), `:1023-1100` (purge old tombstones), `:1463-1549` (factor the memory+flags half); `ircd/m_metadata.c:765-847` (oper `*account` origin), `:1430-1571` (ms_metadata dispatch); `include/struct.h:45-71` (`struct MdSyncLink *mdsync;` in struct Server); `ircd/list.c:596-604` (free it); `include/ircd_features.h:~454`, `ircd/ircd_features.c:~1368` (`METADATA_TOMBSTONE_TTL`, F_I default 2592000); `ircd/test/db_casefold_cmocka.c` (case `migrate_metadata_clock_cf`, mirroring `migrate_moves_unfolded_rows` with CF name `metadata_clock`); `ircd/Makefile.in`
- Test: `tests/src/helpers/bed-control.ts`, `tests/src/ircv3/metadata-s2s-addressing.test.ts`

**Interfaces:**
- Consumes: Task 2 (`md_*`).
- Produces (metadata.h):
  `struct md_stamp metadata_stamp_now(void);` from `hlc_global_event()`
  `int metadata_account_put_versioned(const char *account, const char *key, const char *value /*NULL=tombstone*/, int vis, const struct md_stamp *st);` writes the value row (or deletes it) and the clock row in one write batch. `metadata_account_set_ts` becomes stamp-now + this writer, keeping its TTL encoding, so every existing writer is stamped and every delete leaves a tombstone.
  `int metadata_account_get_version(const char *account, const char *key, struct md_version *out, char *valbuf, size_t vlen);` returns 0 for a live row or a tombstone (a live row with no clock gets stamp 0.0.0), 1 when absent, -1 on error.
  `int metadata_account_merge(const char *account, const char *key, const struct md_version *in);` returns 1 taken, 0 kept, -1 error. On take it calls `put_versioned` with the incoming stamp and `hlc_global_receive`.
  `int metadata_account_foreach_version(const char *account, int (*cb)(const char *key, const struct md_version *v, void *arg), void *arg);` visits every live row and every tombstone, any key length; a non-zero cb return stops it.
  `void metadata_account_apply_memory(const char *account, const char *key, const char *value, int vis);` covers every `IsUser` client with that account, local and remote, plus mode-sync flags. It skips keys ≥ `METADATA_KEY_LEN`. It notifies subscribers once for a PRIVATE key, or once per distinct non-alias nick for a PUBLIC one.
- Produces (metadata_sync.h): `struct md_chunk *mdsync_link_chunk(struct Client *link);` (lazily allocates `cli_serv(link)->mdsync`), `void mdsync_link_free(struct Client *server);`
  `void metadata_emit_versioned(struct Client *src, struct Client *one, struct Client *butone, const char *account, const char *key, const struct md_version *v);` sends to `one` when it is non-NULL, else to all v3 servers except `butone`. It splits the value into ≤300-byte `+` pieces.
- Behaviour: `MD =` → classify, `md_wire_key_valid`, `md_stamp_parse`, then refuse a stamp that `md_stamp_ahead(…, hlc_wall_clock_ms(), FEAT_HLC_MAX_FORWARD_MS)` flags (log, no relay). Next `md_chunk_feed` on the link's chunk, the current limits rule (Task 5 changes it), and `metadata_account_merge`. On take: apply memory, then `metadata_emit_versioned(sptr, NULL, cptr, …)`. `MD *account` (receiver and oper origin) applies memory to every client of the account via `metadata_account_apply_memory`, not only local ones, plus the store write (stamped at receipt).
- **Nick-form guard:** apply only when `cli_user(target)->server == sptr`, or `target == sptr`, or `IsUser(sptr) && IsOper(sptr)`. Otherwise log `"ms_metadata: %s/%s from %C is not %s's server - dropped"` and do not relay. MD SESSION/PULL/PULL_END/INVALID → return 0 (Task 4).

- [ ] **Step 1: Bed helpers** in `tests/src/helpers/bed-control.ts`: `export const LEAF_NAME = 'leaf.fractalrealities.net'`, plus `leafLinked(op)` and `acrossLeafSplit(hubOper, during)`, copied from `src/services/keycloak-webhook-fanout.test.ts:209-241`. `acrossLeafSplit` sleeps 5 s after the link returns (EOB settles). In the new test file, add file-local helpers: `saslClient(server, acct, nick, ident)`, which is `createIRCv3Client({host, port, nick, username: ident, sasl_user, sasl_pass, caps: ['draft/metadata-2','batch','draft/read-marker','draft/persistence']})` then `bouncerDisableHold`; add a `username` option to createIRCv3Client if it lacks one, default unchanged. `mdClient(server, opts?: { nick?: string; ident?: string })` is an unauthenticated client with `draft/metadata-2`. `mdGet(c, target, key)` returns the 761 value, or null on 766/FAIL. `mdList(c, target)` returns a key→value map from LIST. `whoisLines(c, nick)` returns the raw lines up to 318. `poll(fn, ok, ms)` returns true once `ok(await fn())` holds, re-checking every 500 ms.

- [ ] **Step 2: Write the failing tests** (`metadata-s2s-addressing.test.ts`, `describe('MD addressing across the fork link (W4)')`; skip when `!isSecondaryServerAvailable()`):

```ts
it('a burst MD for a collided nick does not land on the survivor', async () => {
  const A = await getTestAccount({ requireFresh: true }), B = await getTestAccount({ requireFresh: true });
  const X = uniqueNick('w4x'); let b!: Client;
  await acrossLeafSplit(hubOper, async () => {
    b = track(await saslClient(PRIMARY_SERVER, B, X, 'w4b'));
    await sleep(1100);                                        // A's nick TS strictly newer
    const a = track(await saslClient(SECONDARY_SERVER, A, X, 'w4a'));
    a.send('METADATA * SET w4.collide :from-A'); await a.waitForLine(/ 761 .*w4\.collide/, 5000);
  });
  expect(await whoisAccount(hubOper, X), 'precondition: the hub kept B').toBe(B.account);
  const obs = track(await mdClient(PRIMARY_SERVER));
  expect(await mdGet(obs, X, 'w4.collide')).toBeNull();
  expect(Object.keys(await mdList(b, '*'))).not.toContain('w4.collide');
  b.send('QUIT'); await sleep(1500);
  expect(await mdGet(obs, B.account, 'w4.collide')).toBeNull();   // B's store untouched
}, 240_000);

it('an oper *account write reaches the account\'s replica on the other server', async () => {
  const A = await getTestAccount(); const X = uniqueNick('w4r');
  track(await saslClient(SECONDARY_SERVER, A, X, 'w4r'));
  const v = `v-${uniqueId()}`;
  leafOper.send(`METADATA *${A.account} SET w4.replica :${v}`);
  await leafOper.waitForLine(/ 761 .*w4\.replica/, 5000);
  const obs = track(await mdClient(PRIMARY_SERVER));
  expect(await poll(() => mdList(obs, X), m => m['w4.replica'] === v, 5000)).toBe(true);
  leafOper.send(`METADATA *${A.account} SET w4.replica`);           // cleanup
});

it('a 64+ byte store key does not hide later keys at attach', async () => {
  const A = await getTestAccount(); const name = `w4long${uniqueId()}${uniqueId()}`.slice(0, 30);
  let c = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4l'), 'w4l'));
  c.send(`PERSISTENCE PROFILE CREATE ${name}`); await c.waitForLine(/PROFILE CREATED/, 5000);
  c.send(`PERSISTENCE PROFILE SET ${name} auto-replay on`); await sleep(500);
  c.send('METADATA * SET zz.after :still-here'); await c.waitForLine(/ 761 .*zz\.after/, 5000);
  c.send('QUIT'); await sleep(1000);
  c = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4l'), 'w4l'));
  expect((await mdList(c, '*'))['zz.after']).toBe('still-here');
  c.send(`PERSISTENCE PROFILE DELETE ${name}`); c.send('METADATA * SET zz.after');
});
```

- [ ] **Step 3: Run on the bed at the base, expect FAIL.** `VT metadata-s2s-addressing.test.ts`. Case 1: `expected 'from-A' to be null`. Case 2: poll → `false`. Case 3: `expected undefined to be 'still-here'`.
- [ ] **Step 4: Implement** the interfaces and behaviour above (metadata.c, metadata_sync.c, m_metadata.c, struct.h, list.c, features, db_casefold case). Then purge: delete `D` clock rows whose `ms/1000 + METADATA_TOMBSTONE_TTL < CurrentTime`. `metadata_account_clear` writes a `D` clock row for each key it deletes, in the same batch.
- [ ] **Step 5: Host checks.** `make -C $WT` is clean. `cd $WT/ircd/test && make db_casefold_cmocka metadata_lww_cmocka && ./db_casefold_cmocka && ./metadata_lww_cmocka` passes.
- [ ] **Step 6: Commit.** `git -C $WT add include/metadata.h include/metadata_sync.h include/struct.h include/ircd_features.h ircd/metadata.c ircd/metadata_sync.c ircd/m_metadata.c ircd/list.c ircd/ircd_features.c ircd/Makefile.in ircd/test/db_casefold_cmocka.c && git -C $WT commit -m "metadata: stamped account store; MD =account and *account reach every client; nick MD only from the user's own server" -m "Skew: RECEIVER-FIRST (no sender emits =account before Task 8)"`
- [ ] **Step 7: BD, then expect PASS.** `VT metadata-s2s-addressing.test.ts` → 3 passed. If anything is red: fix, `git -C $WT commit --amend`, BD again.

### Task 4: `!sessid` receiver and the pull responder

**Files:** Modify `ircd/m_metadata.c` (ms_metadata SESSION/PULL/PULL_END branches), `ircd/metadata_sync.c`, `include/metadata_sync.h`, `ircd/metadata.c` (marker iterator), `include/metadata.h`.

**Interfaces:**
- Consumes: Task 1 `client_find_by_session_id`; Task 2 `md_pull_parse`; Task 3 `metadata_account_foreach_version`, `metadata_emit_versioned`.
- Produces: `int metadata_readmarker_foreach(const char *account, int (*cb)(const char *target, const char *ts, void *arg), void *arg);` and `void mdsync_answer_pull(struct Client *link, unsigned long seq, char scope, char *accounts[], int n);`
- `MD !sessid`: apply only if exactly one `IsUser && !IsAccount` client matches. Apply `metadata_set_client` (memory only, since there is no account) and notify under its nick, then relay the line unchanged to v3 peers except cptr. With 0 or ≥2 matches, log at debug and do not relay. An authenticated match is never written from a session target.
- `MD ?`: accept only from a direct link (`MyConnect(cptr) && sptr == cptr && IsServer(sptr)`). Never relay it. For each account, send every version (≤128) through `metadata_emit_versioned(&me, cptr, NULL, …)`. For scope `A`, also send the ≤256 newest markers as `MR <account> <target> <ts>`, writing `FindChannel(target)->chname` when that channel exists. Finish with `MD . <seq>`. `MD .` is ignored until Task 10.

- [ ] **Step 1: Test note (no new bed test).** No bed test can drive a `!` or `?` line until Tasks 8–10 add their senders, and the bed has no fake-server harness. The parsers are pinned by Task 2's `classify_table` and `pull_parse_*`. These handlers run end to end in Task 8 ("unauthenticated user's key") and in Tasks 9 and 10.
- [ ] **Step 2: Implement** as above.
- [ ] **Step 3: Verify.** `make -C $WT` is clean; `./metadata_lww_cmocka` passes; after BD, `VT metadata-s2s-addressing.test.ts` still shows 3 passed (no regression).
- [ ] **Step 4: Commit.** `git -C $WT add ircd/m_metadata.c ircd/metadata_sync.c include/metadata_sync.h ircd/metadata.c include/metadata.h && git -C $WT commit -m "metadata: accept MD !sessid; answer MD ? pulls with rows, tombstones and markers" -m "Skew: RECEIVER-FIRST (senders arrive in Tasks 8-10)"`

### Task 5: MD over this server's limits is relayed unapplied (1.8)

**Files:** Modify `ircd/m_metadata.c:1478-1486` (account form), `:1524-1535` (nick/channel), the Task 3 `=` branch; `ircd/metadata_sync.c` (notice); test `tests/src/ircv3/metadata-s2s-addressing.test.ts`.

**Interfaces:** Produces `void mdsync_limit_notice(struct Client *link, const char *target, const char *key, const char *why);`. It logs `L_WARNING "ms_metadata: %s/%s from %C exceeds this server's METADATA limits (%s) - relayed, not applied"` on every hit. At most once per link per 600 s it also sends `sendto_opmask_butone(0, SNO_NETWORK, "METADATA from %C exceeds this server's METADATA limits (%s); METADATA_MAX_KEYS / METADATA_MAX_VALUE_BYTES differ between servers", link, why)`. `why` is one of `"value is not UTF-8"`, `"value over METADATA_MAX_VALUE_BYTES %d"`, `"key count at METADATA_MAX_KEYS %d"`. On a violation, every form skips apply, store and notify but still relays: the `=` form via `metadata_emit_versioned` with the incoming version, the others as today's relay lines.

- [ ] **Step 1: Write the failing test:**

```ts
it('MD over this server\'s limits is not applied and opers are told', async () => {
  hubOper.send('SET METADATA_MAX_VALUE_BYTES 50');
  try {
    const u = track(await mdClient(SECONDARY_SERVER)); const big = 'a'.repeat(100);
    hubOper.clearRawBuffer();
    u.send(`METADATA * SET w4.big :${big}`); await u.waitForLine(/ 761 .*w4\.big/, 5000);
    await hubOper.waitForLine(/exceeds this server's METADATA limits/, 5000);   // throws if absent
    const obs = track(await mdClient(PRIMARY_SERVER));
    expect(await mdGet(obs, u.nick, 'w4.big')).toBeNull();
  } finally { hubOper.send('RESET METADATA_MAX_VALUE_BYTES'); }
});
```

- [ ] **Step 2: Run at the Task 4 commit, expect FAIL.** `VT metadata-s2s-addressing.test.ts -t "limits"` → timeout waiting for `/exceeds this server's METADATA limits/`.
- [ ] **Step 3: Implement.** The relay leg is not observable on a two-fork bed; review it against the wire table.
- [ ] **Step 4: Commit, BD, expect PASS.** `git -C $WT add ircd/m_metadata.c ircd/metadata_sync.c && git -C $WT commit -m "metadata: relay MD over local limits unapplied; tell opers once per link" -m "Skew: SKEW-SAFE"`, then BD and `VT metadata-s2s-addressing.test.ts -t "limits"` → passed.

### Task 6: MARK only from the user's own server

> **SUPERSEDED 2026-10-24:** done separately as M0 (`fix/mark-origin`, roadmap) — origin check by the user's own server, not the link; plus X3 and upstream-master fixes. Skip this task.

0.5 says to apply the addressing rule to every token found addressing user state by nick. The burst sends `MARK <nick> …` right after each N (`s_serv.c:420-457`). `ms_mark` applies every mark to `FindUser(parv[1])` with no check (`m_mark.c:105-188`), and `MARK … SSLCLIFP` overwrites `cli_sslclifp` (a per-Client field) of whoever holds the nick, including a local survivor. That field feeds SASL EXTERNAL (`m_authenticate.c:223, 297, 316`; `sasl_auth.c:1191`) and sslfp oper blocks (`s_conf.c:1714-1717`). The wire cannot change (L speaks MARK), so this is the receiver guard alone.

**Files:** Modify `ircd/m_mark.c:105-188`; `tests/src/helpers/cert-client.ts` (constructor option `{ port?: number; nick?: string }`, defaults unchanged); test `tests/src/ircv3/metadata-s2s-addressing.test.ts`.

**Interfaces:** `static int mark_target_ok(struct Client *sptr, struct Client *acptr);` is true when `!MyConnect(acptr) && cli_user(acptr)->server == sptr`. Every MARK branch applies and relays only when it is true; otherwise it logs `"ms_mark: %s %s from %C is not %s's server - dropped"`.

- [ ] **Step 1: Write the failing test** (leaf TLS port 6698 per `docker-compose.yml`; `makeCert` into a temp dir):

```ts
it('a burst MARK for a collided nick leaves the local survivor\'s certificate fingerprint alone', async () => {
  const X = uniqueNick('w4m'); makeCert(dir, 'w4m');
  await acrossLeafSplit(hubOper, async () => {
    track(await mdClient(PRIMARY_SERVER, { nick: X, ident: 'w4plain' }));     // no certificate
    await sleep(1100);
    const c = new CertClient(dir, 'w4m', { port: 6698, nick: X }); await c.connect(); certs.push(c);
  });
  const lines = await whoisLines(hubOper, X);                 // until 318
  expect(lines.some(l => / 311 \S+ \S+ ~?w4plain /.test(l)), 'precondition: the hub kept the plain client').toBe(true);
  expect(lines.some(l => / 616 /.test(l)), 'no certificate fingerprint on the survivor').toBe(false);
}, 120_000);
```

- [ ] **Step 2: Run at the Task 5 commit, expect FAIL.** `VT metadata-s2s-addressing.test.ts -t "MARK"` fails with `no certificate fingerprint on the survivor: expected true to be false`.
- [ ] **Step 3: Implement** `mark_target_ok` and use it in every branch.
- [ ] **Step 4: Commit, BD, expect PASS.** `git -C $WT add ircd/m_mark.c && git -C $WT commit -m "mark: apply a MARK only to a remote user behind its sender" -m "A netjoin collision installed the losing user's certificate fingerprint on the local survivor." -m "Skew: SKEW-SAFE"`, then BD and `VT … -t "MARK"` → passed.

### Task 7: `/REGISTER` after registration announces the account (Tier 2)

**Files:** Modify `ircd/sasl_auth.c:807-835` (factor the AC emit block); `include/sasl_auth.h`; `ircd/m_register.c:227-262`; test `tests/src/ircv3/account-registration.test.ts` (verification-off describe, uses its `trackCreatedAccount`).

**Interfaces:** Produces `void sasl_broadcast_account(struct Client *cptr, char type);`, which holds the four `FEAT_EXTENDED_ACCOUNTS` × ts/id variants, unchanged, and is called from SASL step 7. In the `IsRegistered` branch, `register_complete_success` sets `acc_create = 0` and `kc_id[0] = '\0'` (the create response carries no Keycloak id; a later SASL login adopts it, `sasl_auth.c:840-856`). Then it calls `bounce_emit_alias_update(acptr, "account", account)`, `sasl_broadcast_account(acptr, 'R')`, and `hide_hostmask(acptr)` when the style is 1 or 3 and `IsHiddenHost(acptr)`, all in the order of SASL step 7.

- [ ] **Step 1: Write the failing test:**

```ts
it('a REGISTER after connection registration is announced to the other servers', async () => {
  const acct = uniqueAccount('w4reg'); const nick = uniqueNick('w4reg');
  const c = await connectPreReg(PRIMARY_SERVER, ['draft/account-registration']);
  try {
    c.send('CAP END'); c.send(`NICK ${nick}`); c.send(`USER ${nick} 0 * :w4`);
    await c.waitForLine(/ 001 /, 10000); await sleep(300);
    c.send(`REGISTER ${acct} * ${PASSWORD}`);
    await c.waitForParsedLine(m => m.command === 'REGISTER' && m.params[0] === 'SUCCESS', 15000);
    trackCreatedAccount(acct);
    const leaf = await createClientOnServer(SECONDARY_SERVER);
    try { expect(await whoisAccount(leaf, nick)).toBe(acct); } finally { await quitAndClose(leaf); }
  } finally { await quitAndClose(c); }
});
```

- [ ] **Step 2: Run, expect FAIL.** `VT account-registration.test.ts -t "announced to the other servers"` → `expected '' to be '<acct>'`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Commit, BD, expect PASS.** `git -C $WT add ircd/sasl_auth.c include/sasl_auth.h ircd/m_register.c && git -C $WT commit -m "register: announce an account created after registration (AC R, alias update)" -m "Skew: SKEW-SAFE (existing AC R form)"`, then BD and the same VT → passed.

**Push 1 boundary.** On the user's go, rebase, re-run Tasks 3–7's VT files, and push the Task 7 sha. Push 2 waits until F1 and F2 both run push 1.

---

## Stage 2 — senders and pulls (push 2)

### Task 8: Every user-state MD names the account or the session; profiles replicate

**Files:** Modify `ircd/metadata_sync.c`, `include/metadata_sync.h`; `ircd/m_metadata.c:765-852` (oper `*account` origin → `metadata_account_write`), `:894-937` (SET), `:1046-1110` (CLEAR); `ircd/m_persistence.c:272-274, 289-291, 307-309, 701-713, 865-867`; `ircd/m_bouncer.c:720-731, 767-769`; `ircd/persistence_profile.c:237-246` (set), `:318-326` (delete loop); `ircd/s_serv.c:493-504` (burst); test `tests/src/ircv3/metadata-s2s-addressing.test.ts`.

**Interfaces:**
- Consumes: Task 3 `metadata_stamp_now`, `metadata_account_put_versioned`, `metadata_account_apply_memory`, `metadata_account_get_version`, `metadata_emit_versioned`.
- Produces:
  `int metadata_account_write(struct Client *src, const char *account, const char *key, const char *value, int vis);` mints a stamp, stores, applies memory to every client of the account, and emits `=` to all v3 peers.
  `int metadata_client_write(struct Client *src, struct Client *target, const char *key, const char *value, int vis);` uses `metadata_account_write` for an authenticated target. Otherwise it calls `metadata_set_client` (memory) and notifies, then emits `MD !<sessid> …` when `feature_bool(FEAT_P10_MESSAGE_TAGS)`, else the nick form (`,S` only crosses with tags on, `send.c:1346`).
- Every `metadata_set_client` + nick-`CMD_METADATA` pair listed above becomes one `metadata_client_write(&me or sptr, …)`. CLEAR on a user writes each in-memory key with `value=NULL` through `metadata_client_write`, then keeps `metadata_clear_client` for store residue. Profile set and delete use `metadata_account_write(&me, account, full_key, …)`. The burst sends authenticated users' rows as `=` with the stored stamp (`one = cptr`) and unauthenticated users' keys as `!sessid`.

- [ ] **Step 1: Write the failing tests:**

```ts
it('a key set on one connection reaches the same account\'s connection on the other server', async () => {
  const A = await getTestAccount();
  const x1 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4s'), 'w4s1'));
  const x2 = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4s'), 'w4s2'));
  const v = `v-${uniqueId()}`;
  x2.send(`METADATA * SET w4.sib :${v}`); await x2.waitForLine(/ 761 .*w4\.sib/, 5000);
  expect(await poll(() => mdList(x1, '*'), m => m['w4.sib'] === v, 5000)).toBe(true);
  x2.send('METADATA * SET w4.sib');
});

it('a profile created on the leaf is listed on the hub', async () => {
  const A = await getTestAccount(); const name = `w4p${uniqueId().slice(0, 6)}`;
  const x1 = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4p'), 'w4p1'));
  const x2 = track(await saslClient(SECONDARY_SERVER, A, uniqueNick('w4p'), 'w4p2'));
  x2.send(`PERSISTENCE PROFILE CREATE ${name}`); await x2.waitForLine(/PROFILE CREATED/, 5000);
  expect(await poll(() => profileList(x1), l => l.includes(`${name} parent=default`), 5000)).toBe(true);
  x2.send(`PERSISTENCE PROFILE DELETE ${name}`);
});

it('a profile channels list longer than one S2S line arrives whole', async () => {
  // x1, x2, name and the CREATE exactly as in the previous case; 30 names of 15 chars -> 479 bytes
  for (let i = 0; i < 30; i++) x2.send(`PERSISTENCE PROFILE SET ${name} channels +#w4chan${String(i).padStart(8, '0')}`);
  await sleep(1000);
  const want = await profileGet(x2, name, 'channels');           // leaf's own value
  expect(want.length).toBeGreaterThan(400);
  expect(await poll(() => profileGet(x1, name, 'channels'), v => v === want, 8000)).toBe(true);
  x2.send(`PERSISTENCE PROFILE DELETE ${name}`);
});

it('an unauthenticated user\'s key set on the leaf is readable on the hub', async () => {   // regression guard for !sessid
  const u = track(await mdClient(SECONDARY_SERVER)); const v = `v-${uniqueId()}`;
  u.send(`METADATA * SET w4.anon :${v}`); await u.waitForLine(/ 761 .*w4\.anon/, 5000);
  const obs = track(await mdClient(PRIMARY_SERVER));
  expect(await poll(() => mdGet(obs, u.nick, 'w4.anon'), x => x === v, 5000)).toBe(true);
});
```

(`profileList`/`profileGet` parse `PERSISTENCE PROFILE …` replies, as in `persistence-profile.test.ts`.)

- [ ] **Step 2: Run at the Task 7 commit, expect FAIL.** `VT metadata-s2s-addressing.test.ts -t "connection on the other server|profile"`: the sibling poll is `false`; the profile list poll is `false`; the channels poll is `false`. The unauthenticated case passes (regression guard).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Check that no nick-addressed user MD remains.** `grep -nE "CMD_METADATA.*cli_name" $WT/ircd/*.c` lists only `metadata_client_write`'s tags-off fallback.
- [ ] **Step 5: Commit, BD, expect PASS.** `git -C $WT add ircd/metadata_sync.c include/metadata_sync.h ircd/m_metadata.c ircd/m_persistence.c ircd/m_bouncer.c ircd/persistence_profile.c ircd/s_serv.c && git -C $WT commit -m "metadata: address user state by account or session id; replicate profile writes" -m "Skew: RECEIVER-FIRST (needs push 1 on every fork peer)"`, then BD and `VT metadata-s2s-addressing.test.ts` → all passed.

### Task 9: Pull on attach; markers ride it; notify only on accept (1.7)

**Files:** Modify `ircd/metadata_sync.c`, `include/metadata_sync.h`; `ircd/metadata.c:1683-1707` (call the hook at the end of `metadata_load_account`); `ircd/m_markread.c:490-529`; test `tests/src/ircv3/account-state-sync.test.ts`.

**Interfaces:**
- Produces `void mdsync_on_attach(struct Client *cptr, const char *account);` and `void mdsync_note_pulled(const char *account, char scope);` (the 60 s table, keyed by `db_casefold_bytes` of the account; scope `A` covers `R`).
- Rules: storage unavailable → return. Scope = `A` if `MyConnect(cptr)`, else `R`. Skip a remote `cptr` whose `cli_from` is `IsBurst` (Task 10 covers it). Skip when pulled within 60 s at an equal or wider scope. Otherwise send `MD ? 0 <scope> <account>` to every direct server link (`cli_serv(&me)->down`) that `IsIRCv3Aware && !IsBurst`. Replies come back through Task 3 (`=`) and `ms_markread`.
- `ms_markread`: `rc = metadata_lmdb_is_available() ? metadata_readmarker_set(…) : 0`. On `rc == 0`: notify local clients, `webpush_notify_read`, relay to v3 peers except cptr. On `rc == 1`: nothing. On `rc < 0`: relay only, and log.

- [ ] **Step 1: Write the failing test** (`describe('Account store across a split (W4)')`; T1 = `2026-01-01T00:00:01.000Z`, T2 = `…02.000Z`, T = `…03.000Z`; channels `#c`, `#d` from `uniqueChannel()`):

```ts
it('what the leaf learned during a split reaches the hub at attach, and older markers stay silent', async () => {
  const A = await getTestAccount();
  await acrossLeafSplit(hubOper, async () => {
    const h = await saslClient(PRIMARY_SERVER, A, uniqueNick('w4h'), 'w4h');
    h.send(`MARKREAD ${c} timestamp=${T2}`); await sleep(300); h.send('QUIT');
    const l = await saslClient(SECONDARY_SERVER, A, uniqueNick('w4l'), 'w4l');
    l.send(`MARKREAD ${c} timestamp=${T1}`); l.send(`MARKREAD ${d} timestamp=${T}`);
    l.send('METADATA * SET w4.split :from-leaf'); await l.waitForLine(/ 761 .*w4\.split/, 5000); l.send('QUIT');
  });
  const x = track(await saslClient(PRIMARY_SERVER, A, uniqueNick('w4x'), 'w4x'));
  await sleep(5000);
  expect(x.rawLines().some(r => r.includes(`MARKREAD ${c} timestamp=${T1}`)), 'never an older marker').toBe(false);
  expect(await markread(x, c)).toBe(T2);
  expect(await poll(() => markread(x, d), v => v === T, 5000)).toBe(true);
  expect(await poll(() => mdGet(x, '*', 'w4.split'), v => v === 'from-leaf', 5000)).toBe(true);
  x.send('METADATA * SET w4.split');
}, 180_000);
```

- [ ] **Step 2: Run at the Task 8 commit, expect FAIL** on the `#d` marker poll (`false`) and on `w4.split`.
- [ ] **Step 3: Implement `mdsync_on_attach` and the hook only.** Run again: expect FAIL `never an older marker: expected true to be false`. This is the 1.7 red: the pull now delivers the older MR and `ms_markread` notifies anyway.
- [ ] **Step 4: Implement the `ms_markread` change.** BD, run: expect PASS.
- [ ] **Step 5: Commit.** `git -C $WT add ircd/metadata_sync.c include/metadata_sync.h ircd/metadata.c ircd/m_markread.c && git -C $WT commit -m "metadata: pull an account's rows and markers from fork peers when it attaches; MR notifies only when stored" -m "Skew: RECEIVER-FIRST (needs push 1 on every fork peer; an older peer ignores MD ?)"`

### Task 10: Re-pull every attached account at link end-of-burst

**Files:** Modify `ircd/metadata_sync.c`, `include/metadata_sync.h`; `ircd/m_endburst.c:~185-190` (next to `presence_burst_sync`, under `MyConnect(sptr)`); `ircd/m_metadata.c` (`MD .` → `mdsync_on_pull_end`); test `tests/src/ircv3/account-state-sync.test.ts`.

**Interfaces:**
- Produces `void mdsync_link_eob(struct Client *link);` and `void mdsync_on_pull_end(struct Client *link, unsigned long seq);`
- Rules: when `IsIRCv3Aware(link)`, walk `GlobalClientList` for `IsUser && IsAccount` and dedupe by folded account; scope `A` if any local client (held ghosts are MyConnect), else `R`. Queue all `A` accounts, then all `R` accounts, on `cli_serv(link)->mdsync`. Send ≤16 accounts per `MD ? <seq> <scope> …` with seq = ++counter (never 0) and one outstanding request. The next batch goes out only on `MD . <outstanding seq>`. Each queued account calls `mdsync_note_pulled`. When the queue empties, log at `L_INFO` `"metadata sync with %C: %u accounts in %u requests"`. The queue dies with the link (Task 3's `mdsync_link_free`).

- [ ] **Step 1: Write the failing tests:**

```ts
it('a delete made during a split survives the relink', async () => {
  const A = await getTestAccount(); const X = uniqueNick('w4d');
  const l = track(await saslClient(SECONDARY_SERVER, A, X, 'w4d'));
  l.send('METADATA * SET w4.del :old'); await l.waitForLine(/ 761 .*w4\.del/, 5000);
  const obs = track(await mdClient(PRIMARY_SERVER));
  expect(await poll(() => mdGet(obs, X, 'w4.del'), v => v === 'old', 5000)).toBe(true);
  await acrossLeafSplit(hubOper, async () => { l.send('METADATA * SET w4.del'); await sleep(500); });
  expect(await poll(() => mdGet(obs, X, 'w4.del'), v => v === null, 10000)).toBe(true);
}, 180_000);

it('a METADATA CLEAR during a split stays cleared after the relink', async () => {
  const A = await getTestAccount(); const X = uniqueNick('w4c');
  const l = track(await saslClient(SECONDARY_SERVER, A, X, 'w4c'));
  for (const k of ['w4.c1', 'w4.c2']) { l.send(`METADATA * SET ${k} :old`); await l.waitForLine(new RegExp(` 761 .*${k.replace('.', '\\.')}`), 5000); }
  const obs = track(await mdClient(PRIMARY_SERVER));
  expect(await poll(() => mdGet(obs, X, 'w4.c2'), v => v === 'old', 5000)).toBe(true);
  await acrossLeafSplit(hubOper, async () => { l.send('METADATA * CLEAR'); await sleep(500); });
  for (const k of ['w4.c1', 'w4.c2'])
    expect(await poll(() => mdGet(obs, X, k), v => v === null, 10000), k).toBe(true);
}, 180_000);
```

- [ ] **Step 1b (coordinator review 2026-10-24, hard mode — [[bed-restart-hard-mode]]):** add a third case after the two prod-shape ones: set `w4.hm` to `a` on the hub and `b` on the leaf for the same account during a split (leaf write second), then restart BOTH fork containers together (`RUN_RESTART_TESTS=1`-gated, reconnect slot and leaf after), and assert both servers answer `b` once the EOB re-pulls settle. Label it hard mode in its name; a failure only there ranks below the prod-shape cases.
- [ ] **Step 2: Run at the Task 9 commit, expect FAIL.** The polls end `false` (the hub reloads its stale store at the burst N; the burst carries no tombstones; attach pulls skip bursting links).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Commit, BD, expect PASS.** `git -C $WT add ircd/metadata_sync.c include/metadata_sync.h ircd/m_endburst.c ircd/m_metadata.c && git -C $WT commit -m "metadata: re-pull every attached account from a fork peer at end of burst, one request in flight" -m "Skew: RECEIVER-FIRST (needs push 1 on every fork peer; an older peer ignores MD ? and stalls only its own queue)"`, then BD; run `VT account-state-sync.test.ts` and then `VT metadata-s2s-addressing.test.ts` (two separate runs, never together) → all passed.

**Push 2:** on the user's go, after F1 and F2 both run push 1: rebase, re-run both VT files and `account-registration.test.ts`, then push. The push note lists each task's class.
