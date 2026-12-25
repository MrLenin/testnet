# SDD ledger — plan: /home/ibutsu/testnet/.claude/para/projects/2026-10-24-s2s-w2-message-identity.md

Spec: /home/ibutsu/testnet/.claude/para/projects/s2s-second-fork-server-audit-2026-10.md (items 0.4a-d, 0.6); roadmap: /home/ibutsu/testnet/.claude/para/projects/2026-10-24-s2s-fix-roadmap.md
Worktree: /tmp/claude-1000/-home-ibutsu-testnet/a368e3f7-16c8-4e65-8c74-8d52524209f2/scratchpad/s2s-w1 (branch fix/s2s-w1-wire-hygiene — W2 continues on W1's branch), base for W2 = 7d34a84 (end of W1)
Tests: /home/ibutsu/testnet/tests (base 5debdbe0), committed locally per task on testnet main.
W1 ledger (rulings, carried item): /home/ibutsu/testnet/.superpowers/sdd/2026-10-24-s2s-w1-wire-hygiene/progress.md

## Pre-flight scan (2026-10-25)

| Pair / task | Produces vs consumes | Found |
|---|---|---|
| T1 ↔ T2 | T1 `sendcmdto_reset_s2s_overrides` + consumption in channel senders; T2 flips precedence (needs T1 first, else a leaked override wins) | consistent (order stated in plan) |
| T1 ↔ W1 T5/T6 | reset must clear W1's `s2s_ml_override` and client-tags override | plan edited 2026-10-25 (W1 final review) — consistent |
| T1 ↔ W1 fix 0ec5219 | T1 touches `m_tagmsg.c` mint sites; W1's tags-off body-form fallback lives there | carried item → Ruling W2-P1 |
| T2 ↔ W1 T1 | `reply_tags` already gated on `IsIRCv3Aware(cli_from(to))`; T2 adds the inbound-link condition | consistent |
| T2 ↔ W1 T5/T6 | ML and DM TAGMSG now go through `sendcmdto_one_tags_with_client` (takes `s2s_cptr_override`); T2's precedence fix is what keeps a leftover override from giving them another event's msgid | consistent; T2 must cover that path (final review) |
| T3 ↔ T2 | T3 consumes T2 precedence | consistent |
| T3 own text + analyst note | `bounce_forward_pm_to_aliases` gains `inbound`; arm per remote alias inside the loop; local-alias client event; duplicate-PM skip rules + 2 shape tests | requirements → Ruling W2-P3 |
| T4 ↔ T1 | `s2s_mint_link_event` | consistent |
| T5 | standalone; produces `FEAT_HLC_MAX_FORWARD_MS` consumed by W4 | consistent |
| T1 own text | test case 2 may pass on the old image if a server PING consumed the leaked override (plan says rerun once) | noted |

## Rulings

- Ruling W2-P1: the load-bearing item W1's final re-review left (tags-off body-form TAGMSG: the 510 cut can truncate the trailing target → wrong-channel delivery) is carried into Task 1's dispatch as an extra requirement in its own commit with its own failing test, plus W1's test-hygiene minors (hub2 probe with an explicit "needs the multi profile" failure; per-server restore in the tags-off afterAll; stale doc in s2s-legacy-noise.test.ts) — why: W1 allows no second fix wave; Task 1 already touches m_tagmsg.c — cost if wrong: Task 1's review is broader.
- Ruling W2-P2: W2 runs on W1's branch and worktree (plan says so); review packages per task in this workspace, code from the worktree, tests from testnet.
- Ruling W2-P3: Task 3's analyst note is a requirement; its "bouncer-analyst pass" is the task review by a bouncer-analyst reviewer.
- Ruling W2-P4: tests committed locally per task on testnet main, named files only (user decision 2026-10-24).
- Ruling W2-P5: shipping W1+W2 (one push of the branch tip) needs the user's go; nothing is pushed during execution.

## Progress
Task 1: dispatched (implementer opus; BASE code 7d34a84, BASE tests 5debdbe0; carries Ruling W2-P1)
Task 1: implementer DONE (code 98f2815 scope + 78d3a41 carried TAGMSG fix; tests 841eb7ef acdfc559; red/green both; regressions green); review dispatched (opus)
Task 1: review (opus) — Needs fixes: I1 burst N sessid hint not consumed when server_finish_burst runs from the burst-gate timer / bounce_release_idle_gates (audit misclassified it); Minors M1-M6
- Ruling W2-T1-a: I1 fixed by a consume after the burst N send (not a commit-body amendment) — why: one line, closes the leak at its source instead of relying on Task 2 — cost if wrong: none beyond one line. Task 2's ,S-gate test must also cover a timer-released burst (carry into Task 2 dispatch).
- Ruling W2-T1-b: M2 (tags-off ML start line can cut its target → wrong-channel batch) fixed in this round, own commit, red-first: send the start line without client tags when the body form would not fit (message crosses, client tags lost) — why: same wrong-channel class as W2-P1 — cost if wrong: one more commit in Task 1's range.
- Ruling W2-T1-c: M1 (precondition), M3 (DM guard case), M6 (sleep) fixed this round; M4 (no non-debug signal on drop) parked — client-triggerable, a log line per drop is a log flood, Debug() matches ms_tagmsg's existing drop; M5 (stale client_event_ms / invite @time) → deferred register.
Task 1: fix round 1 dispatched (resume implementer a2b3e0e757441b8c2; findings task-1-fix-1.md)
Task 1: fix round 1 DONE (code 0734836 I1 consume + 82d4af7 M2 ML fit, shared helper send_s2s_untagged_fits; tests 64661e42 M1, 24ad214e M2, 87a34772 M3; bed detached 82d4af7, images ircd.202610251103); I1 no bed test (nothing observable leaks on this bed; reasoning in commit body)
- Ruling W2-T1-d: implementer concern 2 accepted — a tags-off ML start line over 510 drops its client tags even when only the text overflowed — why: the message text crossing whole beats the client tags — cost if wrong: a reply/label tag lost on long tags-off first lines only.
Task 1: re-review dispatched (sonnet; fix base 78d3a41/acdfc559)
Task 1: re-review (sonnet) — I1/M1/M2/M3 ADDRESSED, no new breakage, no out-of-scope notes
Task 1: complete (code 98f2815 78d3a41 0734836 82d4af7; tests 841eb7ef acdfc559 64661e42 24ad214e 87a34772)
Task 2: dispatched (implementer opus a1d1b4d64f3757485; BASE code 82d4af7, BASE tests 87a34772; carries: sendcmdto_one_tags_with_client coverage + DM alias case (W1 final review), Review Focus 3 burst case as code-read unless observable in the prod graph, timer-released burst takes the override (W2-T1-a))
Task 2: implementer DONE_WITH_CONCERNS (code 198108d; tests ae53cac2; red on 82d4af7 with a warm-up, green 2/2; regressions green, 2 single reruns on purge stalls; bed detached 198108d, ircd.202610251156)
- Ruling W2-T2-a: SVSNICK → set_nick_name(acptr, acptr) on a remote target reads the target link's stash (another link's last line) for the NICK msgid/time, live delivery, stored rows and relay override — prod-reachable (X3 behind L renames a user on F2) and the same class as this task: fixed INSIDE Task 2 before review (gate the stash on cli_from(cptr) == sendcmdto_inbound_link()), own commit, red-first via X3 SVSNICK if X3 can issue one — why: same gate, one line, otherwise a known prod-reachable duplicate msgid ships — cost if wrong: Task 2 review slightly larger.
- Ruling W2-T2-b: the two stale s_serv.c comments fixed in the same pre-review round (comments only).
- Ruling W2-T2-c: relay_private_message/notice alias rewrite mints instead of pm_msgid when the target is outside the primary's direction → carried into Task 3 (its subject: PM relays and alias forwards carry @A).
- Ruling W2-T2-d: relays sourced from a directly linked server take tag source NULL (MyConnect(from)), so a third fork direction gets a fresh mint — not prod-reachable (F2's only fork peer is F1; L untagged) → deferred register.
Task 2: pre-review addition dispatched (resume a1d1b4d64f3757485)
Task 2: pre-review addition DONE (code c0a2dba SVSNICK gate + 7375dcc comments; tests 6786bd8d; RED on 198108d via O3 SVSNICK: hub NICK took the leaf PRIVMSG's msgid AND the PRIVMSG history row was overwritten by the NICK row; green 2/2; bed detached 7375dcc, ircd.202610251236)
Task 2: review dispatched (opus; BASE 82d4af7/87a34772 → 7375dcc/6786bd8d)
Task 2: review (opus) — APPROVED, spec ✅; Minors M1-M8. Controller verified ⚠️: Skew SKEW-SAFE + trailer on 198108d/c0a2dba/7375dcc, files per commit as briefed, testnet commits = one test file each.
- Ruling W2-T2-e: clear M2 (reply_tags reads the inbound stash directly), M3 (QUIT arm cleared after the loop; same leak class as T1-I1), M4 (one exported stash predicate), M5 (audit ref), M6 (TAGMSG echo equality) now in one small round — why: cheap, and the final review allows one fix wave — cost if wrong: one more short loop. M1 noted: multi-channel S2S JOIN relay now carries each channel's own msgid (was msgid1 for all) — a fix, SKEW-SAFE, unannounced in 198108d's body. M7/M8 parked (hub2-only coverage; purge stall; override-scope precondition fragile after hub restart).
Task 2: fix round 1 dispatched (resume a1d1b4d64f3757485; task-2-fix-1.md)
Task 2: fix round 1 DONE (code 5067821; tests dec82e23; 5 files green, no stalls); re-review dispatched (sonnet)
Task 2: re-review (sonnet) — M2/M3/M4/M5/M6 ADDRESSED, no new breakage
Task 2: complete (code 198108d c0a2dba 7375dcc 5067821; tests ae53cac2 6786bd8d dec82e23)
Task 3: dispatched (implementer opus a61dc3512b323fd42; BASE code 5067821, BASE tests dec82e23; review = bouncer-analyst per W2-P3)
Task 3: implementer DONE_WITH_CONCERNS (code 8c740db; tests 16b72afa; 5/5 red on 5067821 → green; regressions green; bed 8c740db ircd.202610251347, leaf first). Killed its leftover wait loop (pgrep matched itself).
- Ruling W2-T3-a: concern 2 (local primary + echo get a gettimeofday @time for a local sender's PM without client tags — one-time-per-message violation, same functions) folds into Task 3's fix round, with case 3 asserting @time — why: W2 subject, same code — cost if wrong: small.
- Ruling W2-T3-b: concern 4 accepted (FEAT_MSGID off: relays pass the inbound line's stash, gated). Concern 3 = registered M5 row.
- Concern 1 (3rd fork direction: target-direction skip + primary-as-source forward → alias gets no copy; candidate fix = per-alias source choice) → bouncer-analyst rules in the task review.
Task 3: review dispatched (bouncer-analyst, opus)
Task 3: review (bouncer-analyst opus) — spec PASS; prod matrix: every alias exactly one copy; Needs fixes: I1 (3rd-fork-only, introduced: rule-2 skip leaves F1's primary-sourced forward as ta's only copy; F3 drops it as fake direction)
- Ruling W2-T3-c: I1 fixed now per analyst (server_relay_* pass sptr; per-alias source = primary unless primary in alias's direction → from), hub2 bed case if hub2's old image hosts the session — why: this task introduced the loss; bed + CRDT roadmap have 3rd fork directions; guard already exists twice in the flow — cost if wrong: one guard.
- Ruling W2-T3-d: W2-T3-a done with the analyst's hazards 1-5 incl. bounce_echo_pm_to_session local sends; M3 test gaps (NOTICE, client-tags half, case 3 @time, session() sleep) and M4 comments in this round. M1 (prod-shape narrow promote race, needs BX P numeric map = user design question) and M2 (hard-mode, self-heals) → register.
Task 3: fix round 1 dispatched (resume a61dc3512b323fd42; task-3-fix-1.md)
Task 3: fix round 1 DONE (code 316a483 I1+M4, 93204ee W2-T3-a; tests f8184462; hub2 case 0→1 copy, red/green; time cases red/green; regressions green); re-review dispatched (resume bouncer-analyst ac02d3e828d19b96d)
Task 3: re-review (bouncer-analyst) — I1, W2-T3-a, M3, M4 ADDRESSED; no new breakage; Minor N1 open (case 3 local-primary @time half is a probabilistic red, ~80% at 10 PMs)
- Ruling W2-T3-e: N1 parked — the case can never fail falsely post-fix and the echo half is a deterministic red; raising the count costs bed time per run — cost if wrong: a regressed else-branch arm slips ~20% of runs. Notes for the final review: the hub2 describe FAILS (by design) on a linked-only bed; `CAP LS` setup timeout seen twice on fresh connections — register if it recurs.
Task 3: complete (code 8c740db 316a483 93204ee; tests 16b72afa f8184462)
Task 4: dispatched (implementer sonnet aa94201b25458366e; BASE code 93204ee, BASE tests f8184462)
Task 4: implementer DONE (code 7e51ae9; tests 56ad2fbf; red case 1 / guard case 2 → green; regressions green; bed 7e51ae9, leaf relinked first); review dispatched (sonnet)
Task 4: review (sonnet) — APPROVED, spec ✅ on all named risks; Important: case 1 asserts msgid but not @time
- Ruling W2-T4-a: the fix is one test assertion; the controller verifies its diff directly instead of a re-review seat — why: a one-line assertion, no production code — cost if wrong: none (the final review sees it too).
Task 4: fix round 1 dispatched (resume aa94201b25458366e: add tags.time equality, new test commit)
Task 4: fix round 1 DONE (tests 4c5a8921: server-time cap + tags.time equality; 2/2 green after one CAP LS rerun); controller verified the diff (W2-T4-a). Red-for-time unconfirmed on 93204ee (no time logged; reasoned only).
Task 4: complete (code 7e51ae9; tests 56ad2fbf 4c5a8921)
Task 5: dispatched (implementer sonnet a2440e2862afff319; BASE code 7e51ae9, BASE tests 4c5a8921; controller does the W6 roadmap note)
Task 5: implementer DONE_WITH_CONCERNS (code 4e5cf58; CMocka red→6 passed; image-build gate green; stopped before relink + smoke tests) — stash stack checked clean; resumed for bed verification; review dispatched in parallel (sonnet, read-only)
Task 5: review (sonnet) — spec ✅ (6 CMocka cases exact, refuse branch = local event, wrapper exact, feature tables aligned, parse.c refuses only the clock); Needs fixes: I1 uint64 overflow in `now + max_forward_ms` and `ahead_ms` (feature is an unchecked int; a negative typo → refuse almost everything). W6 note ⚠️ = done by controller.
Task 5: fix round 1 queued (task-5-fix-1.md) — send to a2440e2862afff319 after its bed verification reports
Task 5: bed verification DONE (relink, leaf first, chathistory-intrinsic 1/1, override-scope 2/2, no 'ahead of ours' notices); fix round 1 dispatched (resume a2440e2862afff319; task-5-fix-1.md)
Task 5: fix round 1 DONE (code 427356b: subtraction compare + negative feature = unbounded; CMocka 2 new cases red → 8 passed; image gate green). Implementer stopped before bed finish; controller finished it: readlink ircd.202610251615 both, relink, leaf re-linked to first downlink, chathistory-intrinsic 1/1, no refusal notices. Controller verified the 427356b diff directly (small, exact to the ruling) — no re-review seat (as W2-T4-a).
Task 5: complete (code 4e5cf58 427356b)
W2 final review dispatched (opus; code 7d34a84..427356b, tests 5debdbe0..HEAD; packages final-review-code.diff / final-review-tests.diff)
W2 final review (opus): no Critical; Important 1 = process (Task 5 residue unregistered/unreported); Minors 1-7; ready "with fixes" (register/docs only).
- Ruling W2-F-a: register/doc fixes done by the controller now: Task 5 HLC residue row (user decision), M5 row + W2 source, W2-T2-d row softened, AWAY/multiline-fallback rows re-owned, CAP LS row; W4 plan note for a shared HLC_MAX_FORWARD_MS helper (Minor 3 → W4). The residue goes to the user as a decision.
- Ruling W2-F-b: the ONE fix wave = Minor 2 (pre-line override reset, structural guard) + the full W1+W2 ship re-test (upstream 5eb2d1c is an ancestor → no rebase; the fix-wave re-test is the pre-push re-test) — why: one line, removes the audit dependence — cost if wrong: one more rebuild. Minor 7 (time-0 override falls back to HLC now, not the msgid's time) parked: one negligible reach (m_setname.c:246 with an empty stash).
W2 final fix wave dispatched (sonnet; final-fix.md)
W2 final fix wave DONE: code ca213aa (pre-line S2S override reset; CMocka gate 40/40 groups green; both binaries ircd.202610251646). Ship re-test: 20/21 files first pass (s2s-legacy-noise passed on its one CAP-LS rerun); s2s-legacy-ts-loss-modes timed out once ("Timeout waiting for parsed message", after several bed relinks) and PASSED on a solo controller rerun at ca213aa — ruled a timing flake, not a regression (the change cannot touch TS-loss mode handling). Leaf restored as the hub's first downlink.
- Ruling W2-F-c: the fix-wave re-review is the controller's direct read of ca213aa (one call + comment, exact to Minor 2) — cost if wrong: none functional.
W2: COMPLETE. Branch tip ca213aa; upstream/ircv3.2-upgrade 5eb2d1c is an ancestor → ship = `git push upstream fix/s2s-w1-wire-hygiene:ircv3.2-upgrade` (fast-forward) on the user's go. Workspaces (W1 + W2) kept until the push.
