# S2S fixes for the second fork server — roadmap (2026-10-24)

**Spec:** `.claude/para/projects/s2s-second-fork-server-audit-2026-10.md` (the audit; item numbers below are its numbers).
**User 2026-10-24 14:25:** "we need to fix all these." This roadmap splits the work into one plan per subsystem; each plan produces a branch that builds, passes its own tests, and can ship alone.
**Status:** plans being drafted. D1, D3, D4, D5 DECIDED ~14:35; D2, D-W, W4 settings and MARK-first DECIDED ~15:05 (all as recommended). W3 reviewed by the bouncer-analyst ~19:00; W3-I (deferred promote on QUIT regardless of hold), same-session live-copy-wins, silent ghost DROP DECIDED ~21:25; D-LH OPEN (user consulting others). Execution method DECIDED (user ~22:00): subagent-driven (fresh implementer + reviewer per task, whole-branch review at the end). Plan reviews done ~21:50: multiline framing into the tag region, HLC refuse (not clamp), orphan REDACT rows not stored, testnet tests committed locally per task — all DECIDED (user, as recommended). Defaults stated, not objected to: AWAY * → configured word on legacy; W1 Task 1 ships alone, then W1+W2 in one push before F2 links; new CH subcommands CAPABILITY-GATED; D3 includes EOF + WebSocket close.

## Workstreams

| Plan | Scope (audit items) | Branch | Depends on | Gate |
|---|---|---|---|---|
| M0 MARK origin (security) | audit "Found while planning": a MARK applies only when it comes from the user's own server (services tags also from a services server); X3 MARK handler and upstream master likewise | fork `fix/mark-origin` d74b243 · x3 `fix/mark-origin` 8b23b0a · upstream `fix/mark-origin-master` 25a8d8d | — | DONE locally, all green on the bed 10-24; push / PRs / disclosure = user |
| W1 wire hygiene | 1.5 (legacy links get untagged copies — LIVE on prod), 0.1 (client tags never in an S2S body; tagged S2S body ≤510), 1.4 (fork server reader: FULL_MSG_SIZE line, per-region caps), noise toward L (DM TAGMSG, targeted GS, MARK/PRIVS/`AWAY :*`, non-P BX subcommands), pre-#114 +H/+P wipe on TS loss to a legacy winner | `fix/s2s-w1-wire-hygiene` | — | 1.5 ships first, alone |
| W2 message identity | 0.4a (local mint wins over a link's saved tags), 0.4b (channel senders clear overrides), 0.4c (PM relays carry `@A`), 0.4d (QUIT minted once), 0.6 (HLC drift clamp) | `fix/s2s-w2-msgid` | W1 (same send.c functions) | before F2 links |
| W3 bouncer cross-server | 0.2, 0.3a, 0.3b, 1.1 (three legacy-face paths), 1.2 (hs_origin; BS A over a live primary), 1.8 realname, burst gate (1.8), Tier 2: cross-server RESUME, race #7 cross-server, BS A replica numeric, BX C relay profile token; dead-socket promote (D3: promote like QUIT) | `fix/s2s-w3-bouncer` | — (W1 for BX gating) | 0.2 + 0.3 before F2 links; bouncer-analyst reviews the plan |
| W4 account state | 0.5 (MD by account else session id; sessid→client index), 1.3 (account-store sync — D1: pull on attach), 1.7 (marker sync + notify on accept), 1.8 MD over-limit, Tier 2 `/REGISTER` AC R | `fix/s2s-w4-account-state` | W2 (`,S` reliability) | before users spread across both |
| W5 history federation | 1.6 (client tags in relayed rows; `ms_kick` store; REDACT federates on local miss; no-member gaps — OPEN D2), Tier 2: federation latency/slots, redaction catch-up (unsupported vs empty `E`; watermark; orphan rows; no client re-send), presence burst cap, webpush attended during a split; TARGETS looks up the requester's own targets (Task 11, added 2026-10-25) | `fix/s2s-w5-history` | W2 | after W2 |
| W6 ops (no fork code) | config table for Rubin (audit "Config that must match"), NTP, TLS on F1↔F2, same commit at first link (HARD: F2 ≥ W1 9e6e454 before it links — a fork server without W1's multiline receiver commit 44ab806 silently drops whole multiline messages); `AWAY_STAR_MSG` is not config L needs to match — F1's value is what L shows, since F1 substitutes it for the star before the wire reaches L (W1 Task 8); `HLC_MAX_FORWARD_MS` (W2 Task 5, default 60000; 0 = unbounded) set the same on F1 and F2, with NTP on both — a peer clock beyond it is refused (not adopted) with a rate-limited SNO_NETWORK notice; optional upstream-master PR for the L reader one-byte overrun (own PR, not stacked) | — | — | before F2 links |

Order: **W1 task "1.5" → push** (live on prod) — PUSHED 2026-10-24 ~22:30 as 5eb2d1c (evilnet ircv3.2-upgrade 4d5a935..5eb2d1c); M0 must rebase onto it · W1 rest + W2 + W3(0.2, 0.3) + W6 → **F2 may link** · W3 rest + W4 → users spread across both · W5.

## Rules every plan inherits (Global Constraints)

- **Base and branches ([[fork-branch-workflow]], user 2026-10-24):** one branch per workstream off `upstream/ircv3.2-upgrade` @ `4d5a935`, in its own worktree under the session scratchpad. No hardening twin (`ircv3.2-hardening` is deleted). Ship = rebase onto the current `upstream/ircv3.2-upgrade`, re-test, fast-forward push to evilnet only. Bed = detached HEAD at the commit under test (a throwaway detached merge when several workstreams are tested together).
- **Read first:** `.claude/skills/nefarious-codebase`, `p10-protocol`, `test-writing`; any change to `bounce_*`/BS/BX also `bouncer-architecture` (hard invariants) and gets a bouncer-analyst pass.
- **Legacy peers never receive a token or tag they do not understand** — decide by `IsIRCv3Aware(<next hop>)` (`cli_from(target)`), never by "legacy drops it" (user, 2026-10-24: "the hub is legacy, so it shouldn't be emitting any tags to it").
- **One event = one msgid and one time** across stored rows, live `@time`, presence and every relay path ([[single-msgid]], [[one-time-per-message]]).
- **Per-user S2S state is addressed by account when authenticated, else session id** — never nick, never numeric (user, 2026-10-24).
- **Version skew is standing** (Rubin deploys F2, not lockstep). Every task that changes the wire is classed **SKEW-SAFE** (sender-local or receiver-local), **RECEIVER-FIRST** (the receiver accepts the new form in an earlier commit than any sender emits it), or **CAPABILITY-GATED** (new SERVER flag letter, as `F` gates BX F). The class goes in the commit message. (Policy D4, decided.)
- **TDD:** the failing test first. CMocka (`nefarious/ircd/test/*_cmocka.c`) for self-contained C logic; Vitest bed tests under `tests/src/` run from `tests/` one file at a time (`IRC_HOST=localhost npm test -- src/<path>`), never the full suite, never two runs at once.
- **Bed = the prod graph:** hub `nefarious` (`testnet`, Bj, port 6667) = F1; leaf `nefarious2` (port 6668) = F2; stock slot `nefarious-upstream` (port 6671) = L; X3 behind the slot. Rebuild BOTH fork images for any cross-server change (`scripts/dc.sh -l build nefarious nefarious2 && scripts/dc.sh -l up -d`) and confirm each container runs the new binary (`docker exec <c> readlink /home/nefarious/bin/ircd`). After a hub restart, oper `CONNECT upstream.fractalrealities.net` and `CONNECT leaf.fractalrealities.net`. The slot includes #114 and shares the host clock (pre-#114 L and clock drift need special setups).
- **Deployment rule (bouncer-analyst, 2026-10-24):** fork servers stay contiguous — F2 links only to F1 and has no connect block (backup autoconnect included) to any legacy server; no fork server ever sits behind a legacy hop (behind L it would get only BX P, which the fork handler does not swap in place → a stale face, the promoted user's lines dropped, and a KILL "Unknown numeric nick" on that user's next nick change — W1 Task 9 makes this load-bearing). Goes into the W6 table for Rubin. User 2026-10-24 ~22:00: F2 connects only to F1; no other fork-built server on prod.
- **Commits/pushes:** local commits per task on the workstream branch (D5, decided); test files committed locally per task on testnet main (user 2026-10-24); stage named files only, never `data/` confs; push only on the user's go: one fast-forward push of the rebased branch to `upstream ircv3.2-upgrade` ([[fork-branch-workflow]]).

## Decisions

- **D1 (W4, 1.3) account-store sync model — DECIDED (user): pull on attach.** pull on attach + re-pull for attached accounts at link EOB, per-key last-writer-wins with timestamped tombstones; markers (1.7) ride the same mechanism.
- **D2 (W5, 1.6) no-member gaps — DECIDED (user): B, coverage windows** (per-channel record of when this server received the channel; pages outside it federate even when full; replaces the short-page trigger for channels). W5 tasks 8-9 unblocked.
- **D-W (W5) webpush during a split — DECIDED (user): keep today's behaviour** (primary decides alone); pin with a characterization test.
- **W5 TARGETS and +H — DECIDED (user, 2026-10-25): TARGETS never lists a +H channel the requester is not in** (W5 Task 11).
- **W4 settings — DECIDED (user): accept all** — METADATA_TOMBSTONE_TTL 30 days; pre-upgrade rows = time zero, no migration; pull limits as written (128 rows, 256 markers, 16 accounts/request, 1 in flight/link, 60 s per account); plus a separate small fix keeping `draft/persistence/` rows out of a client METADATA CLEAR.
- **MARK-by-nick security fix — DECIDED (user): reproduce now, ship first**, alone on its own branch ahead of the S2S work, plus an upstream-master PR (wording/timing the user's).
- **D3 (W3) dead socket with a live alias — DECIDED (user): promote like QUIT.** Today: clean QUIT promotes (local now, remote next tick), ping timeout promotes, a dead socket holds without trying any alias (6083279, 10-22). A dead socket now tries the same promote as QUIT before holding.
- **D4 version-skew policy — DECIDED (user): classed per change** (SKEW-SAFE / RECEIVER-FIRST / CAPABILITY-GATED, class in every push note), plus the same commit on both at first link.
- **D5 — DECIDED (user): local commits per task OK** on workstream branches in scratchpad worktrees, named files only, never `data/` confs; nothing pushed without the user's go.

Defaults taken (override if wrong): cross-server `BOUNCER RESUME` is refused with a clear reply (not routed); HLC drift bound = new feature `HLC_MAX_FORWARD_MS` default 60000, oper notice when exceeded — user 2026-10-24 chose REFUSE (the reading is not adopted) over clamp; MD over the receiver's limits is relayed unapplied (config should still match); `/REGISTER` after connection registration emits `AC R` + alias update like SASL; fork-only channel modes are kept when a legacy server wins the channel TS (it cannot represent them).

## Plans

- W1: `2026-10-24-s2s-w1-wire-hygiene.md`
- W2: `2026-10-24-s2s-w2-message-identity.md`
- W3: `2026-10-24-s2s-w3-bouncer-cross-server.md`
- W4: `2026-10-24-s2s-w4-account-state.md`
- W5: `2026-10-24-s2s-w5-history-federation.md`

**2026-10-25 ~14:00 W1 + W2 SHIPPED:** evilnet ircv3.2-upgrade 5eb2d1c..ca213aa (one fast-forward push, user go; 29 commits; full W1+W2 re-test green at ca213aa). HLC refuse residue: user ACCEPTED, no code. M0 (`fix/mark-origin` d74b243) must now rebase onto ca213aa. W3 branches off ca213aa. SDD ledgers archived at `para/archives/2026-10-25-s2s-w{1,2}-sdd-ledger.md`.
