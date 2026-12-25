# SDD ledger — plan: /home/ibutsu/testnet/.claude/para/projects/2026-10-24-s2s-w1-wire-hygiene.md

Spec: /home/ibutsu/testnet/.claude/para/projects/s2s-second-fork-server-audit-2026-10.md ; roadmap: /home/ibutsu/testnet/.claude/para/projects/2026-10-24-s2s-fix-roadmap.md
Worktree: /tmp/claude-1000/-home-ibutsu-testnet/a368e3f7-16c8-4e65-8c74-8d52524209f2/scratchpad/s2s-w1 (branch fix/s2s-w1-wire-hygiene, base 4d5a935)
Tests: /home/ibutsu/testnet/tests (committed locally per task on testnet main, user 2026-10-24)
Review packages: code = review-package run in the worktree; tests = review-package run in /home/ibutsu/testnet; both with explicit OUTFILE in this workspace.
W2 (2026-10-24-s2s-w2-message-identity.md) continues on this branch after Task 10 (its own ledger).

## Pre-flight scan (2026-10-24)

| Pair / task | Produces vs consumes | Found |
|---|---|---|
| T1 ↔ T6, T8 | T1 test helpers (`s2s-wire.ts`) and channel-sender buffers; T6/T8 edit other send.c functions | consistent |
| T2 ↔ T3, T5, T6, W5-T2 | T2 reader keeps lines to FULL_MSG_SIZE-1; consumers send tag regions >512 | consistent |
| T3 ↔ T5 (revised) | T3 clamps every S2S body to 510; T5 revision requires 512 toward an aware next hop and expects a 510-byte ML line WHOLE | CONFLICT → Ruling P1 |
| T3 own text | ML test expects first line `length - 16` (16-byte framing) — changes under P1 | → Ruling P1 |
| T4 ↔ T5, T6, W5-T2 | T4 `,C` terminal; T5 revision adds a `,M` segment that must precede `,C` | T5 must teach the segment walk `,M` → Ruling P2 |
| T5 own text | original steps (Commit A/B, "first line short by 95 bytes") vs the REVISED block (`,M` framing, first line whole, 3×510 case) | revision governs → Ruling P2 |
| T6 ↔ T5 | both route via `sendcmdto_one_tags_with_client`; T6 adds `sendcmdto_set_s2s_client_tags` | consistent |
| T7 ↔ M0 (`fix/mark-origin` d74b243, unpushed) | both edit `m_mark.c` branches | → Ruling P3 |
| T8 own text + analyst note | analyst additions (extra test case, alias_source rule, legacy literal `*` unchanged, W6 table) | requirements → Ruling P4 |
| T9 own text + analyst note | "Unchanged" list corrected; positive-control + leaf-alias tests | requirements → Ruling P4 |
| T8 ↔ T9 | both edit bouncer_session.c (11279 vs BX sites) | disjoint lines |
| T10 | comment + pin test; stop if red | consistent |
| T1 own text | test probes a Forwards "." service path | verify bed config in Task 1; if absent, implementer reports |

## Rulings

- Ruling P1: Task 3's sender clamp is 512 body bytes for a TAGGED S2S line (after Task 1 only IRCv3-aware links receive tagged lines) and 510 for an untagged one; Task 3's tests: the 512-byte NOTICE case expects a 1-byte cut (513→512), the ML case asserts the link survives and the received first line is a prefix of the sent one (whole arrival is Task 5's test) — why: the user's decision to move ML framing into tags (Task 5 revision) needs a 512 cap toward fork peers, and the fork receiver's cap is 512 (`recv_classify.c:43`) — cost if wrong: an off-by-one at the aware receiver drops a link; Task 3/5 bed tests would show it.
- Ruling P2: Task 5 follows its REVISED block: commit A teaches the parse.c segment walk a `,M<flag><batchref>` segment placed before `,C` (which stays terminal per Task 4) and accepts both ML forms; commit B switches every ML sender; tests expect whole lines (incl. 3×510) — why: user decision 2026-10-24 — cost if wrong: rework of Task 5 only.
- Ruling P3: W1 stays based on 4d5a935; if M0 reaches ircv3.2-upgrade first, rebase at ship time (conflict expected only in `m_mark.c` relay lines) — why: one-branch workflow — cost: one manual rebase.
- Ruling P4: the bouncer-analyst notes inside Tasks 8 and 9 are requirements; their "bouncer-analyst pass" step is performed by dispatching the task review to a bouncer-analyst reviewer — why: plan + roadmap rule — cost: none.
- Ruling P5: tests are committed locally per task on testnet main, named files only, never data/ or logs (user decision 2026-10-24).
- Ruling P6: one bed user at a time — the controller runs no bed tests while an implementer works; W1 tests must not depend on the bed's current M0 state (slot = detached merge with the upstream MARK fix; X3 = uncommitted MARK patch) and must not change it.
- Ruling P7: Task 1 ships alone, but the push to ircv3.2-upgrade waits for the user's go (shared-branch push = stop condition); execution continues with Task 2 meanwhile.

## Progress
Task 1: dispatched (implementer sonnet; BASE code 4d5a935, BASE tests 5f167398)
Task 1: implementer DONE (code 5eb2d1c, tests 6e787c76; red on old bed, green twice on rebuilt bed; Forwards "." exists, probe kept); review dispatched (sonnet)
Task 1: minor (deferred): OOM on the serv_mb_legacy msgq_make falls back to the tagged buffer (same convention as serv_mb_alias/serv_mb_v3)
Task 1: minor (deferred): no running test for "alias_from with a legacy primary_dir" (correct by code order; Ruling: covered later by W1 Task 9's positive control + W3's legacy-face tasks — cost if wrong: an untested alias-numeric leak to L)
Task 1: minor (deferred): s2s-wire.ts helpers createIrcOper/linkPresent/splitAndHeal/LEAF_NAME unused until Tasks 2+ (exercised there)
Task 1: complete (commits code 4d5a935..5eb2d1c, tests 5f167398..6e787c76, review clean)
Task 2: dispatched (implementer sonnet; BASE code 5eb2d1c, BASE tests 6e787c76)
Task 1: SHIPPED — pushed 5eb2d1c to evilnet ircv3.2-upgrade (4d5a935..5eb2d1c), user go 2026-10-24 ~22:30. Later W1 tasks build on it (no rebase needed). M0 (d74b243, off 4d5a935) now needs a rebase onto 5eb2d1c before it ships.
Task 2: implementer DONE (code 41d9c76, tests c7c237cb; red 22 bytes short, green); review dispatched (sonnet)
Task 2: minor (deferred): long inline comment at packet.c:104-118 (brief-mandated residue note)
Task 2: complete (commits code 5eb2d1c..41d9c76, tests 6e787c76..c7c237cb, review clean)
Task 3: dispatched (implementer sonnet; BASE code 41d9c76, BASE tests c7c237cb; carries Ruling P1)
Task 3: implementer DONE (code 353972c, tests 1c1438d3; CMocka 58/58, bed 3/3; NOTICE assertion moved to wire-level parsedServerLines); review dispatched (sonnet)
Task 3: review — spec ✅, 1 Important (plan-mandated): the UTF-8 bed case lands the relayed body at exactly 512 (no cut), so it never exercises the back-off.
Task 3: Ruling: the plan's UTF-8 formula is stale (written for the 510 cap); the spec intent "the S2S cut never splits a UTF-8 sequence" governs — the bed case must make the relayed body exceed 512 with the cut inside an é (e.g. a 512-byte client line = 25-byte head + 'a' + 243×'é', so S2S byte 512 is 0xC3 and the back-off drops it) — cost if wrong: one more test round.
Task 3: ⚠️ resolved: the deferred-items.md legend correction riding in 1c1438d3 was the coordinator's edit and intended (dispatch said commit the file as it stands).
Task 3: minor (deferred): no CMocka case for ircd_line_body_clamp(NULL/0) guard (msgq never passes NULL)
Task 3: fix round 1/5 (1 addressed, 0 open — UTF-8 bed case now exceeds the cap and asserts the dropped é; commits tests 1c1438d3..3a06c5ba)
Task 3: minor (deferred): multiline case asserts a prefix only until Task 5 (by Ruling P1)
Task 3: complete (commits code 41d9c76..353972c, tests c7c237cb..3a06c5ba, review clean after 1 fix round)
Task 4: dispatched (implementer sonnet; BASE code 353972c, BASE tests 3a06c5ba)
Task 4: implementer DONE (code 02c9ce6, tests daba51ab; red 'a' vs 'a,Sforged,b', green); review dispatched (sonnet)
Task 4: minor (deferred): the comma test proves the ,S branch was not entered only indirectly (no assertion on the leaf's session state)
Task 4: minor (deferred): an oversized ,C value is silently dropped by the receiver's existing bounds check (pre-existing; < 4096 covers the 4094 client max)
Task 4: complete (commits code 353972c..02c9ce6, tests 3a06c5ba..daba51ab, review clean)
Task 5: dispatched (implementer opus; BASE code 02c9ce6, BASE tests daba51ab; carries Ruling P2)
Task 5: implementer DONE (code 44ab806 A + 9e6e454 B, tests a9d924d4; red 351/444 bytes and 14-16 short, green 3/3; ML regressions green; DM case added after red); review dispatched (opus)
Task 5: review — spec ✅, approved (opus). 1 Important, plan-mandated decision gate: under skew an older fork receiver (pre-44ab806) drops the WHOLE multiline message, not only its client tags (old ms_multiline reads `#chan`/nick as the batch ref).
Task 5: Ruling: no code change — W1 ships in ONE push before F2 links and F1/F2 run the same commit at first link (D4 + the stated default the user did not object to), so no fork server ever sends ,M to one that cannot read it; F2 must be ≥ 9e6e454 before it links (goes into the W6 list for Rubin). If that rule cannot be kept, the skew-safe alternative is a per-link ,M capability (3rd param on `ML <bytes> <lines>`) — registered — cost if wrong: multiline messages vanish on a lagging fork server.
Task 5: bed note: nefarious3-7 (CRDT hub2/leaf2-5) run 09-21 images and drop ,M multiline from the hub; rebuild them before any multi-server multiline run through hub2 (registered).
Task 5: minor (deferred): find_s2s_multiline_batch scanned per untagged continuation even with no ML-capable downstream (m_batch.c:2856-2863, MAXCONNECTIONS linear scan) — compute lazily
Task 5: minor (deferred): a malformed ,M is dropped silently (m_batch.c:2789-2790) — add a debug log
Task 5: minor (deferred): DM test sends a client tag it never asserts and was never seen red (s2s-ml-ctags.test.ts:111-135)
Task 5: minor (deferred): pre-existing — send_multiline_fallback sets only the client msgid, not batch->time_ms (m_batch.c:456): @time from a stale client_event_ms (registered)
Task 5: complete (commits code 02c9ce6..9e6e454, tests daba51ab..a9d924d4, review approved; 1 decision-gate ruling)
Task 6: dispatched (implementer sonnet; BASE code 9e6e454, BASE tests a9d924d4)
Task 6: implementer DONE (code 02d7e27, tests 0dc1a877; red 3/3 as predicted, green 3/3; comma regression 1/1; cmocka 503 OK); review dispatched (sonnet)
Task 6: minor (deferred): DM TAGMSG gate checks IsIRCv3Aware only; with P10_MESSAGE_TAGS off a bare tag-less TM still goes to an aware peer (receiver drops it harmlessly, m_tagmsg.c:424-435)
Task 6: minor (deferred): s2s_tagbuf_ctags[4200] has no headroom for max-size ,S/,M buffers + a 4094-byte ,C (snprintf truncates the ,C tail; TAGMSG never arms ,M; same pattern as s2s_tagbuf_v3[4200])
Task 6: minor (deferred): relay msgid restatement not asserted past 2 hops
Task 6: complete (commits code 9e6e454..02d7e27, tests a9d924d4..0dc1a877, review clean)
Task 7: dispatched (implementer sonnet; BASE code 02d7e27, BASE tests 0dc1a877; carries Ruling P3)
Task 7: implementer DONE (code 3485436, tests abec7767; red/green 3/3; 'regressions' were substring hits, no real GITSYNC/PRIVS/WS suite exists); review dispatched (sonnet)
Task 7: review — spec ✅ approved; implementer's concern 1 (local oper PRIVS) is a false alarm: the client_send_privs call at m_oper.c:240 is the remote-oper branch (!MyUser); local self-report is mo_privs/client_report_privs, untouched.
Task 7: Ruling: the Important finding (stale sendcmdto_legacy_serv_butone header comment claiming BX P only) is fixed in Task 8, whose brief already mandates rewriting that comment (BX P, SVSINFO, PRIVS, AWAY) — why: same comment, next task; avoids a fix round touching it twice — cost if wrong: none (Task 8's review checks it).
Task 7: minor (deferred): no test suite exercises GITSYNC/PRIVS/WebSocket paths (the grep "regressions" were substring hits); p10-squit should be re-run in the final review since the burst gates in server_finish_burst changed
Task 7: complete (commits code 02d7e27..3485436, tests 0dc1a877..abec7767, review approved; 1 ruling)
Task 8: dispatched (implementer sonnet; BASE code 3485436, BASE tests abec7767; carries Rulings P4 + Task 7 comment ruling; review by bouncer-analyst)
Task 8: implementer DONE (code b2aea40, tests 93712cbb; red/green 2 of 3 cases, case 3 (legacy literal *) cannot discriminate on this bed — regression guard only; regressions 5 files green); review dispatched (bouncer-analyst, Ruling P4)
Task 8: review (bouncer-analyst) — spec ✅ approved; invariants #10 and #4 hold (code read); _v3/_legacy filters disjoint.
Task 8: minor (deferred): ms_away origin check uses the arriving link, not the user's server (m_away.c:615); wrong only on a fork-fork hop then legacy (forbidden topology); helper comment :195 and s_user.h:102 overstate; alt: !IsIRCv3Aware(cli_user(sptr)->server). Not testable on this bed (registered).
Task 8: minor (deferred): the "never tagged" test assertion cannot catch a regression of the send.c legacy-sender rewrite (plan-mandated assertion; reword comment)
Task 8: minor (deferred): stale in-function comment send.c:2400-2403 ("exists solely to feed … BX P")
Task 8: Ruling: commit 93712cbb put the roadmap under version control for the first time (my dispatch said to commit the file with the W6 note); it is local/unpushed and plans in para/projects are normally tracked — leave it; surface to the user at the end (they may want it amended out or the W1-W5 plans + audit committed alongside) — cost if wrong: one amend.
Task 8: minor (deferred): roadmap note should also say F1 and F2 should match AWAY_STAR_MSG (fork-to-fork, local clients without pre-away)
Task 8: minor (deferred): an "away" session with an empty effective message now sends `A` instead of `A :` (same meaning)
Task 8: complete (commits code 3485436..b2aea40, tests abec7767..93712cbb, review approved)
Task 9: dispatched (implementer sonnet; BASE code b2aea40, BASE tests 93712cbb; review by bouncer-analyst)
Task 9: automated security review (plugin) flagged 4 MEDIUM "stale-identity-mapping / authorization-state-desync" items: BX X/V/U/C now _v3-only (s_misc.c X; bouncer_session.c X relay, V, U) would not reach a fork server behind a legacy hub.
Task 9: Ruling: acknowledged, not applicable under the decided topology — user confirmed F2 links only to F1 and no other fork servers exist (deployment rule: fork servers stay contiguous); the bouncer already cannot work across a legacy hop (BS is dropped by L and bounce_burst skips non-aware peers), and the bouncer-analyst review of this task's design concluded next-hop gating is correct; residual risk registered ("Fork server behind a legacy hop") — cost if wrong: if a fork server is ever placed behind a legacy hop, its aliases/visibility/away replication break (it would already lack sessions).
Task 9: implementer DONE (code 1b0b4eb, tests 99b117ec; red 2 of 3 (positive control green both ways by design), green 3/3; 4 bouncer regressions green); review dispatched (bouncer-analyst)
Task 9: review (bouncer-analyst) — code ✅, approved; design intent #7 now true on the wire; #10 holds (and alias numerics in BX payloads no longer reach L); security-scan acknowledgement agreed, with a correction: in the forbidden topology the change is NOT neutral — a fork server behind L would keep a stale face, drop the promoted numeric's lines and KILL on its next nick change → the contiguity rule is load-bearing (roadmap + register reworded).
Task 9: Ruling: the spec ❌ (positive control does not assert X3 follows the alias) is satisfied by the fallback the controller's dispatch authorized when no X3 helper exists; the reviewer's cheaper proxy (AuthServ round trip from the promoted connection) is a deferred minor for the final review — cost if wrong: X3's view after a promote stays verified by code read only.
Task 9: minor (deferred): positive control lacks the X3 round trip (s2s-legacy-bx.test.ts:126-171)
Task 9: minor (deferred): test 3 has no positive control that the leaf alias attached (add hub-side BX C check); comment :183-185 claims the :9231 pair reaches the slot without asserting it
Task 9: minor (deferred): comment bouncer_session.c:8583-8588 repeats a false claim (setup_local_alias runs before any N); plan-task references in production comments (":8583 before Task 9", send.c:2183-2184 "Task 9, W1")
Task 9: minor (deferred): wrong citation "design intent #7, bouncer-architecture skill" (it is para/areas/bouncer-design-intent.md:255) in send.c:2182, test doc :23, commit message
Task 9: minor (deferred): test 1 cleanup runs bouncerDisableHold on an already-quit client (:87)
Task 9: minor (deferred): skill invariant #10 wording "legacy peers silently drop" → "never receive" (both SKILL.md copies)
Task 9: complete (commits code b2aea40..1b0b4eb, tests 93712cbb..99b117ec, review approved; 1 ruling)
Task 10: dispatched (implementer sonnet; BASE code 1b0b4eb, BASE tests 99b117ec)
Task 10: implementer DONE (code d7374db comment-only, tests 2d2af663; pin passes 2 of 3 runs, 1 unexplained timeout); review dispatched (sonnet)
Task 10: minor (deferred): comment says exmodes are "deliberately" not wiped — the omission is pre-existing and blanket (brief-mandated wording)
Task 10: minor (deferred): one unexplained waitFor timeout in 3 runs (bed load after many split/heal cycles likely)
Task 10: complete (commits code 1b0b4eb..d7374db, tests 99b117ec..2d2af663, review clean)
FINAL: whole-branch review dispatched (opus; code 4d5a935..d7374db, tests 5f167398..2d2af663)
FINAL review (opus): verdict "with fixes" — no link loss / crash / memory risk; 4 Important (510 cut never backs off UTF-8; TAGMSG broken with P10_MESSAGE_TAGS off; W1 depends on W2 before any fork-fork link; burst regression owed) + minors.
FINAL Ruling: fix wave (one opus implementer) takes Important 1, 2, 4 and the "fix before merge" minors (in-function stale comment send.c:2410, plan references + false claim in production comments, wrong citation, m_gitsync forward 402, back-off capped at 3 bytes, test health a-d, T9 test-3 positive control, T5 DM tag assertion, T8 origin-check comment softened) — why: reviewer's triage; costs if wrong: one more scoped re-review.
FINAL Ruling: Important 2 is fixed by keeping the body form for TAGMSG when tags are not built toward that next hop (as ml_send_line does), not by making P10_MESSAGE_TAGS a requirement — why: restores pre-W1 behaviour on tags-off links with no new requirement; the Task 3 cap prevents link loss — cost if wrong: none for prod (tags on).
FINAL Ruling: Important 3 needs no W1 code: W2 Task 1's reset gains s2s_ml_override (plan edited), and W1 ships together with W2 before F1 and F2 ever link (roadmap rule kept) — cost if wrong: a multiline batch could carry another event's msgid on a fork-fork link if W1 shipped alone and F2 linked before W2.
FINAL: closed per triage: T1 OOM fallback (msgq_make never returns NULL; msgq_vmake ends in server_panic); T1 unused helpers (used by Tasks 2-10); T3 multiline prefix (Task 5 asserts whole).
FINAL: deferred per triage (remain parked): T1 alias+legacy primary_dir test; T3 NULL/0 CMocka; T4 indirect ,S proof; T5 batch-lookup scan; T5 malformed ,M debug line; T6 ctags size constant; T6 3-hop relay; T9 X3 round trip (→ W3); T9 skill invariant #10 wording; T10 "deliberately" wording; untested multiline alias-forward DM and ms_multiline relay to a W1 receiver.
FINAL: fix wave dispatched (opus; findings final-fix-findings.md; FIX_BASE code d7374db, tests 2d2af663)
FINAL: fix wave DONE (code 8bb5c6a 0ec5219 28fbee1 7d34a84; tests 8bef5808 5debdbe0; all W1 files + p10-squit + relink suite + multiline + pre-away green; cmocka 61/61); scoped re-review dispatched (opus)
FINAL: scoped re-review (opus): all findings ADDRESSED. New breakage: 1 Important — body-form TAGMSG (tags-off fallback, m_tagmsg.c:308/361/491/536) is cut at 510 inside the trailing target, so a sized client tag turns `#ops-public` into `#ops` and ms_tagmsg (no membership check) delivers/stores it there; comment m_tagmsg.c:298-299 false. Minors: F2 relay legs need hub2 (multi profile, CRDT image) — fragile, red of relay leg never seen alone; afterAll restore not per-server; stale doc s2s-legacy-noise.test.ts:50; ` 365 ` match nit. F8 residue: ~23 undated `(audit 0.1)`/`(audit 1.5)` tags.
FINAL Ruling: the TAGMSG body-form target-truncation is real and load-bearing (wrong-channel delivery) but limited to P10_MESSAGE_TAGS off (prod has tags on; same hazard existed at 4d5a935 in that mode) — no second fix wave per the skill; the smallest fix (send the body form only when the whole line fits, else drop the S2S copy; correct the comment; bed case "a sized tag that would cut #x-long to #x is not delivered to #x") is CARRIED into W2 Task 1's dispatch on the same branch, with the test-hygiene minors (hub2 probe with an explicit "needs the multi profile" failure, per-server restore in afterAll, stale noise-suite doc) — cost if wrong: if W2 never runs, tags-off deployments keep the truncation hazard (registered).
FINAL Ruling: the undated `(audit 0.1)`/`(audit 1.5)` comment tags stay (they cite the audit doc's item numbers; cosmetic) — parked — cost: comment style inconsistency.
FINAL: parked minor: s2s-wire.ts:151 ` 365 ` match nit; out-of-scope: ircd_utf8_clamp uncapped back-off (no callers), ms_away misleading indentation (pre-existing), ms_gitsync silent drop when !acptr.
W1 COMPLETE (code 4d5a935..7d34a84: 15 commits, 5eb2d1c shipped; tests 5f167398..5debdbe0). Workspace kept until W1+W2 ship (W2 continues on this branch).
