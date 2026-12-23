# No channel at timestamp 0 from a JOIN — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

This is what remains of the registered-channels plan of 2026-12-23. The user dropped its X3 half at 03:18
("drop the X3 task, keep the JOIN fix"); the file keeps its name because other notes point at it.

**Goal:** a server JOIN with no timestamp can no longer make a channel at timestamp 0, on the fork and on
evilnet `master`.

**Architecture:** one change, made twice. The DESTRUCT resync's JOIN carries the channel's timestamp, and
`ms_join()` gives a channel made by a JOIN with no timestamp (or 0) the server's own time. It goes on a fork
change branch and, by hand, on a branch for evilnet `master`.

**Tech stack:** C (Nefarious fork and stock), the CMocka suite `s2s_handlers_cmocka` (runs in the ircd image
build), Vitest bed tests against the Docker bed (hub and leaf = fork, a stock server, X3 behind the stock
server), the fake P10 leaf `tests/src/helpers/fake-server.ts`.

**Spec:** `/home/ibutsu/testnet/.claude/para/projects/2026-12-23-registered-channels-persist-design.md`
(approved by the user 2026-12-23 02:10, amended 03:18). Read it first; this plan builds its section "Design:
the JOIN fix" and nothing else.

## Rulings (plan author, 2026-12-23) — these settle what the spec left open; tell the user with the plan

1. **A JOIN with no timestamp makes the channel at `TStime()`.** Checked: the resync's MODE line is stamped
   with the sender's real timestamp (`channel.c:3738-3742`) and an older timestamp on a server MODE re-dates
   without a wipe (`channel.c:6114-6117`), but that MODE is sent only when the channel has a status, a mode
   or a ban to send. With the server's own time the channel is newer than any real copy, so the first MODE,
   JOIN or BURST from the other side corrects it; at 0 nothing but a BURST ever does.
2. **`master` gets the two code edits and the document edit by hand, no unit test.** `master` has no
   `s2s_handlers_cmocka`. Its receiving half is run on the bed through the stock slot; its sending half
   (one format string) is proven by reading and the compile only. Say so in the report.

## Global Constraints

`$TN` = `/home/ibutsu/testnet`; `$SCR` = `/home/ibutsu/.cache/claude-scratch/44bf26e8/backlog/join-ts`.

**Anti-goals (the spec's, verbatim):**
- A channel left at timestamp 0 by a JOIN on a server that has the fix.
- Any change to a JOIN that carries a timestamp, to a JOIN for a channel the server already has, or to `J 0`.
- A new line or field between servers.

**Also from the spec:** no X3 change; ZANNELS is not changed or turned on; nothing here keeps a registered
channel when it empties.

**Branches and worktrees** (not stacked):

| Work | Repository | Branch | Base | Worktree |
|---|---|---|---|---|
| ircd, fork | `$TN/nefarious` | `fix/destruct-join-ts` | `upstream/ircv3.2-upgrade` (`a042ce1e`) | `$SCR/wt-ircd` |
| ircd, master | `$TN/nefarious` | `fix/destruct-join-ts-master` | `upstream/master` (`aa169044`) | `$SCR/wt-master` |

`git -C $TN/nefarious fetch upstream` first; if a base moved, use the new tip and say so.
`git -C $TN/nefarious worktree add -b <branch> <worktree> <base>`. Never check out `ircv3.2-upgrade`. **Never
push, never open a pull request.** Nothing ships without the user's go.

**Bed baseline** (what BACK restores): ircd `815d6197`, stock slot `7b43ee95`. X3 (`423fadc`) is not rebuilt.
The ircd baseline is the fork tip plus `fix/netjoin-mode-history` (one commit, not pushed), so the fix is
tested on a throwaway merge with it, never on the branch tip alone.

**Commands**
- **CM**, in `$SCR/wt-ircd`. Once, if `config.h` is missing:
  `./configure --enable-debug --with-maxcon=256 --with-rocksdb=/usr --with-zstd=/usr --enable-keycloak`.
  Then `make -j4 -C ircd m_burst.o m_destruct.o m_endburst.o m_join.o m_part.o m_svsnick.o m_svsquit.o
  m_topic.o numnicks.o ircd_snprintf.o ircd_string.o ircd_alloc.o match.o
  CPPFLAGS="-I. -I.. -I../include -I$HOME/.local/include"` and
  `make -C ircd/test s2s_handlers_cmocka && timeout -k 5 120 ircd/test/s2s_handlers_cmocka`.
- **IMG** (every ircd unit suite), in `$SCR/wt-ircd`:
  `docker build --build-context data=/home/ibutsu/testnet/data -t join-ts-ircd-check -f Dockerfile .`
- **BD `<sha>`**, from `$TN`, under the lock: `git -C nefarious checkout --detach <sha>`,
  `scripts/dc.sh -l build nefarious nefarious2 && scripts/dc.sh -l up -d`; wait for both `(healthy)` in
  `docker ps`, then a full minute, then **LINKS**. Only committed code. **BACK:** BD `815d6197`.
- **BDM** (the fix on the baseline), from `$TN`, under the lock: `git -C nefarious checkout --detach 815d6197`,
  `git -C nefarious merge --no-edit fix/destruct-join-ts` (a throwaway merge on the detached HEAD; if it
  conflicts, `git -C nefarious merge --abort`, BACK and report), then the build, `up -d`, wait and **LINKS**
  of BD.
- **SBD** (stock slot under test), from `$TN`, under the lock:
  `git -C nefarious-upstream fetch $SCR/wt-master HEAD`, `git -C nefarious-upstream checkout --detach 7b43ee95`,
  `git -C nefarious-upstream cherry-pick FETCH_HEAD`,
  `scripts/dc.sh -l build nefarious-upstream && scripts/dc.sh -l up -d nefarious-upstream`, then **LINKS**
  (it waits for the slot and X3 to relink; if it is not green within 5 minutes, **SBACK** and report).
  **SBACK:** `git -C nefarious-upstream checkout --detach 7b43ee95`, the same build and `up -d`, **LINKS**.
- **VT `<file>`**: `cd $TN/tests && IRC_HOST=localhost npm test -- src/ircv3/<file>`.
- **LINKS**: `VT bed-staging.test.ts` — its ungated case passes when the bed is whole.
- **IDLE**: `ps -eo args | grep -E 'npm test|vitest|cleanup-tests' | grep -v grep` prints nothing.
- **LOCK**: `L=$TN/.superpowers/sdd/2026-11-25-metadata-settings-store-plan/bed.lock.d; until mkdir "$L"
  2>/dev/null; do sleep 30; done; echo "<your task>" > "$L/holder"` (inside `timeout 540`, repeated).
  Release: `rm -rf "$L"` — always, also when you stop early. Never remove a lock you did not take.

**Bed rules**
- Do everything that needs no bed first. Then LOCK, hold it from your first BD/BDM/SBD/VT to your last, put
  the bed back to the baseline with LINKS green, release, and say so in your report. IDLE before every
  build and every VT. One test file at a time, never the whole suite, nothing left running in the background.
- `df -h /home` shows at least 4G free before any image build; if not, stop and report. No `docker image
  prune -a`, no blanket prune.
- `scripts/dc.sh` only. Never `down -v`. Never touch the `x3_data` volume by hand. Never `KILL` a user.
- X3 is not stopped or rebuilt by this plan. SBD takes its only uplink away while the stock slot restarts;
  that is the one time X3 is off the network, and LINKS must be green again before anything else runs.
- Resource caps: `--with-maxcon=256`, `make -j4` at most, every test binary under `timeout -k 5 <secs>`,
  scratch files under `$SCR/tmp/` only.

**Work rules**
- Test first: write the failing test, run it, see it fail for the stated reason, keep the output for the
  report, then implement. Every "RED" below is reasoned from the code: confirm it in the run, and if a
  case is not red for the stated reason, report that before implementing.
- If the code contradicts your task, stop and report NEEDS_CONTEXT with what you found.
- Commits: in the worktree, the subject the task gives, a body saying why, trailer
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. Testnet: `git add <exact path>` only; commit a
  testnet file only if `git -C $TN status --short -- <path>` printed nothing or `??` for your own file before
  you started. A file that showed ` M` holds another session's work: edit it, leave it uncommitted, list it.
- Bed facts: hub `localhost:6667`, leaf `:6668`, stock `:6671` (container `nefarious-upstream`, X3's only
  uplink). The fake leaf (`linkFakeServer()`) links to the hub as `fuzz.fractalrealities.net`, is not
  U-lined, and sends any P10 line. Skills to read: `$TN/.claude/skills/test-writing/SKILL.md`,
  `p10-protocol/SKILL.md`.

## Review Focus

1. **The resync for a channel with several members, an op, a voice and a key.** Every member's JOIN carries
   the timestamp; nothing goes to any other link. → Task 1 unit case 1, bed case a.
2. **`J <chan> 0`**, what a server whose own copy is at 0 sends. Treated as no timestamp. → Task 1 unit
   case 3; on `master`, Task 2 Step 4 (bed case e).
3. **A JOIN with no timestamp for a channel the server already has.** Timestamp and modes stay as they are.
   → Task 1 unit case 5. And **`J 0`** (leave every channel) still does that. → Task 1 bed case d.
4. **The correction.** A channel made at the server's own time takes the real, older timestamp from the
   MODE that follows, on every server, and keeps its members. → Task 1 bed case c.
5. **A clock behind by more than the channel's age.** (Rewritten after the review; the first wording said
   "more than a minute behind" and "until the next BURST", both wrong.) The channel is then made older than
   the real one, and the older timestamp wins: the correcting MODE is bounced, the guess spreads in this
   server's JOINs and BURSTs, and the real channel loses modes and status. A minute holds only for a
   DESTRUCT that met a JOIN; after two crossed DESTRUCTs and a CREATE, or at a KICK bounce, the channel can
   be seconds old. No test. → named in `doc/p10.txt` and the commit body.

---

### Task 1: ircd (fork) — no channel at timestamp 0 from a JOIN

**Files** (in `$SCR/wt-ircd`):
- Modify: `ircd/m_destruct.c:164`, `ircd/m_join.c:615`
- Modify: `doc/p10.txt` (the JOIN section, the paragraph that names `MAGIC_REMOTE_JOIN_TS`),
  `doc/readme.features` (the `ZANNELS` entry), `.claude/skills/p10-protocol/SKILL.md`
- Test: `ircd/test/s2s_handlers_cmocka.c`; `$TN/tests/src/ircv3/destruct-resync-join-ts.test.ts` (create)

**Interfaces:**
- Consumes: the suite's `linked()`, `remote_user()`, `fake_channel()`, `add_member()`, `deliver()`,
  `sent_to()`, `sent_count_to()`, `hSeekChannel()`, `CurrentTime`; `linkFakeServer()`, `FakeServer.send`,
  `.waitFor`, `.introduceUser`, `.roundTrip`, `.mark`; `channelTs`, `nickPrefix`, `hubClient`
  (`tests/src/helpers/registered-channel.ts`); `assertBedLinks` (`tests/src/helpers/bed-control.ts`).
- Produces: the two edits Task 2 repeats on `master`:
  `sendcmdto_one(member->user, CMD_JOIN, cptr, "%H %Tu", chptr, chptr->creationtime);` and
  `chptr->creationtime = creation ? creation : TStime();`.

- [ ] **Step 1: write the unit cases** in `s2s_handlers_cmocka.c`, registered in `main()`:

  1. `test_destruct_resync_join_carries_the_timestamp` — links `AC` and `AE`; `bob` (`AEAAA`) and `carol`
     (`AEAAB`) behind `AE`; `#busy`, `creationtime = 999000`, key `sekrit`, `bob` an op, `carol` voiced
     (set `users` to 2 if `add_member()` does not count them).
     `deliver(ms_destruct, ac, ac, "#busy 999000")`. Some line sent to `ac` equals `AEAAA J #busy 999000`
     and some line equals `AEAAB J #busy 999000`; no line sent to `ac` equals `AEAAA J #busy`;
     `sent_count_to(ae) == 0`.
  2. `test_join_without_a_timestamp_makes_the_channel_at_our_time` — `alice` (`ACAAA`) behind `AC`;
     `CurrentTime = 1700000000`; `deliver(ms_join, ac, alice, "#fresh")`;
     `hSeekChannel("#fresh")->creationtime == 1700000000`.
  3. `test_join_with_timestamp_zero_makes_the_channel_at_our_time` — the same with `"#fresh 0"`.
  4. `test_join_with_a_timestamp_makes_the_channel_at_it` — `"#fresh 999000"` → `999000`.
  5. `test_join_without_a_timestamp_leaves_an_existing_channel` — `#x` at `2000000` with
     `EXMODE_NOCTCPS` (use `exmode_world()`); `deliver(ms_join, xa_ac, alice, "#x")`; `creationtime` is
     still `2000000`, `mode.exmode` unchanged, `njoined == 1`.

- [ ] **Step 2: CM** — expected: 1, 2 and 3 fail (`AEAAA J #busy` without the number; `creationtime` 0);
  4 and 5 pass.
- [ ] **Step 3: make the two edits** (Interfaces). Above the `m_join.c` one, a comment: a JOIN that carries
  no timestamp comes from a server without this fix (its DESTRUCT resync) or from one whose own copy is at
  0; at 0 the channel would be older than every real copy and refuse every server's MODE for good; at our
  own time the first MODE, JOIN or BURST from the other side corrects it. Add one
  `log_write(LS_SYSTEM, L_WARNING, 0, …)` there naming the channel, the user and the link. The
  `history_recv_reset(chptr)` after it stays.
- [ ] **Step 4: CM** — all pass. Then **IMG** — rc 0.
- [ ] **Step 5: the documents.** `doc/p10.txt`: the JOIN paragraph says a channel made by a JOIN with no
  timestamp or 0 takes the receiving server's own time, that a clock more than a minute behind leaves it
  older than the real channel until the next BURST, that the DESTRUCT resync now sends the timestamp, and
  that `MAGIC_REMOTE_JOIN_TS` was removed in 2005. `doc/readme.features`, `ZANNELS`: add that it has no
  effect unless `OPLEVELS` is on, and that the first user to join a kept channel gets ops and the
  timestamp goes up by one. The skill: the same JOIN facts, under the channel commands.
- [ ] **Step 6: commit:** `join: a JOIN with no timestamp never makes a channel at timestamp 0`. The body
  gives the crossing (DESTRUCT sent, the other side resends PART then JOIN, the PART destroys the copy, the
  JOIN made it at 0), what a channel at 0 does (every server MODE refused and undone network-wide), and
  the clock limit.
- [ ] **Step 7: write the bed file** `destruct-resync-join-ts.test.ts` (the fake server is linked in
  `beforeAll`, squit in `afterAll`, which also calls `assertBedLinks()`):

  a. `a DESTRUCT for a channel with members is answered with JOINs that carry the timestamp` — two hub
     clients make `#drj-a-<id>`: `u` an op, `v` voiced, `MODE +k drj-key`; `T = channelTs`. Their numerics
     come from the `N` lines the fake server received. `fake.send('<fake numeric> DE <chan> <T>')`. The
     fake server receives `<u> J <chan> <T>` and `<v> J <chan> <T>`, and a `M <chan> …` line from the hub
     that ends in `<T>`; it receives no `<u> J <chan>` without a number.
  b. `a JOIN with no timestamp makes the channel at the server's own time, on every server` —
     `f = fake.introduceUser(…)`; `fake.send('<f.numeric> J #drj-b-<id>')`; `channelTs` on the hub, the
     leaf and the stock server is one number, within 60 s of `Date.now() / 1000`.
  c. `a later MODE with the real timestamp re-dates it` — then
     `fake.send('<fake numeric> M <chan> +n <now - 86400>')`; `channelTs` is that number on all three;
     `f` is still in `NAMES`.
  d. `JOIN 0 from a server still leaves every channel` — `f` joins two channels (with timestamps), then
     `fake.send('<f.numeric> J 0')`; `f` is in neither channel's `NAMES` on the hub.
  e. *(only with `RUN_STOCK_SLOT_CASE=1`, for Task 2)* `the stock server does not take 0 from an unfixed
     hub` — as b, asserting only the stock server's `channelTs` (within 60 s of now).

- [ ] **Step 8: red on the baseline, green on the fix.** LOCK, IDLE, LINKS.
  `VT destruct-resync-join-ts.test.ts` on the baseline: a, b and c fail (a bare JOIN; `channelTs` 0; a
  channel at 0 refuses the MODE), d passes. Then, still on the baseline and one file at a time,
  `VT chathistory-netjoin-mode.test.ts` and `VT bouncer-alias-creates-channel-ts.test.ts` (neighbours of
  this code): keep their results. BDM, `VT destruct-resync-join-ts.test.ts`: a-d pass; the two neighbours
  again: as on the baseline. BACK, LINKS, release.
- [ ] **Step 9: commit** (testnet): `tests: the DESTRUCT resync's JOIN carries the timestamp, and a JOIN
  without one makes no channel at 0 (fork branch fix/destruct-join-ts)`.

### Task 2: ircd (`master`) — the same fix for the stock server

**Files** (in `$SCR/wt-master`):
- Modify: `ircd/m_destruct.c:161`, `ircd/m_join.c:417`, `doc/p10.txt` (the same paragraph),
  `doc/readme.features` (`ZANNELS`, the same two facts)

**Interfaces:**
- Consumes: Task 1's two edits (its Interfaces block) and its bed case e.
- Produces: one commit on `fix/destruct-join-ts-master`.

- [ ] **Step 1: make the edits by hand** (no cherry-pick: `master` has neither the fork's unit suite (it does have `burst_exmode_t`, which links `m_join.o`: found by the review, a case was added there) nor the
  fork's lines around them). `master`'s `ms_join()` has no `history_recv_reset()`; add nothing but the
  timestamp line, its comment and the `log_write`.
- [ ] **Step 2: compile gate:**
  `docker build --build-context data=/home/ibutsu/testnet/data -t join-ts-master-check -f Dockerfile .` — rc 0.
- [ ] **Step 3: commit:** the same subject and body as Task 1 Step 6.
- [ ] **Step 4: the receiving half on the bed.** LOCK, IDLE, LINKS, with the hub on the baseline (unfixed).
  `RUN_STOCK_SLOT_CASE=1 VT destruct-resync-join-ts.test.ts`: case e fails (the stock server shows 0).
  SBD. The same VT: case e passes (a, b and c fail, the hub is unfixed: expected). SBACK, LINKS, release.
- [ ] **Step 5: report** that the sending half on `master` was compiled and read, not run (ruling 2).

### Task 3: documents (testnet)

**Files:**
- Modify: `.claude/skills/p10-protocol/SKILL.md` (the same text as the copy in Task 1's commit)
- ~~Modify: `FEATURE_FLAGS_CONFIG.md` (`ZANNELS`)~~ (not done, found while executing: that file has no
  `ZANNELS` entry; the two facts are in `doc/readme.features` on both branches)
- Modify: `.claude/para/projects/2026-12-23-registered-channels-persist-design.md` (status line: the JOIN
  fix built, branches and commits, nothing pushed)
- Modify: `.claude/para/areas/deferred-items.md` (three entries, below; the file is not tracked, so it is
  edited and never committed)

- [ ] **Step 1: write them.** Deferred entries, in the register's format: (1) ~~the DESTRUCT resync sends a
  PART and a JOIN for every member, bouncer devices included~~ (wrong, found while executing: the fork's
  resync skips bouncer devices, `m_destruct.c:158-165`; no entry written); (2) `master`'s sending half of
  the fix was not run on the bed; (3) a
  server keeping a channel because it is `+R`, once every server is a fork server, and `z` leaving the
  wire after it (point at the design's "Long term" section).
- [ ] **Step 2: commit** the files that were clean or new; list the others as "edited, left uncommitted".

## After the last task

Report to the user: the two branches and their commits, every test file with its red and green runs, what
was not run (ruling 2), the files left uncommitted, and that the bed is back on the baseline. Nothing is
pushed. What waits for the user's go, each separately: `fix/destruct-join-ts` rebased and fast-forwarded
onto `ircv3.2-upgrade`; the `master` branch pushed to `origin` and opened as a pull request. After a ship:
the project board, and the memory notes `registered-channel-persistence` and `jetstream-channel-ts-zero`.

## Not in this plan

- X3 setting `+z` on every registered channel (dropped by the user 2026-12-23 03:18).
- A server keeping a channel because it is `+R`, and the merge of `z` into `R` (the design's "Long term").
- ZANNELS itself, and prod's `ZANNELS`/`OPLEVELS` settings (still unknown).
