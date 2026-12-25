# W3 Bouncer Cross-Server Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A second fork server (F2) can link to Fractal (F1) without bouncer moves ending in KILLs, lost sessions, legacy phantoms or stale numerics on L and X3.

**Architecture:** Every same-nick convergence decision becomes one pure verdict both servers compute from the same facts (Task 5), fed with the peer's hold state by a capability-gated `,H` mark (Task 6). Every bouncer move that changes a face legacy links learned by N goes through one helper that answers "which of my links know this face" and sends the BX P swap or the Q retraction (Task 2). The rest are local fixes in the BS/BX handlers, SQUIT promotion, the exit paths and the burst gate.

**Tech Stack:** C (Nefarious fork, P10), CMocka, Vitest bed tests (TypeScript) on the testnet Docker bed.

**Spec:** `.claude/para/projects/s2s-second-fork-server-audit-2026-10.md` (items 0.2, 0.3a, 0.3b, 1.1, 1.2, 1.8 realname, 1.8 burst gate, Tier 2 RESUME / race #7 / BS A replica / BX C profile), roadmap `.claude/para/projects/2026-10-24-s2s-fix-roadmap.md` (W3, D3). Code refs are `ircv3.2-upgrade` @ `4d5a935`; `U:` = evilnet master (legacy hub model).

## Decisions (2026-10-24)

The bouncer-analyst reviewed this plan against the invariants on 2026-10-24; its required changes are in **Review revisions** below, which override task text where they disagree.

- **W3-A (Task 1)** — (b): drop the session-id hint's account fallback; only session members carry the session id. Analyst agrees, adding: the fallback also lets F2 stamp a non-member's N once F1's BS C has arrived, and F1 then rebinds its ghost onto a client not in the session (`:10912-10919`, `:6331-6338`).
- **W3-B (Task 6)** — (a) CAPABILITY-GATED `,H` mark, with the analyst's three conditions (R3). **DROP = silent swap — DECIDED (user, 2026-10-24).**
- **W3-C (Task 3)** — (a) BX P old face → new numeric, after the eligibility check (R4). L also keeps the old face's user@host, IP, realname and user modes (residue R-d).
- **W3-D (Task 8)** — (a) `hs_peer_sessid`; clear it at SQUIT.
- **W3-E (Task 7)** — (a) decide SQUIT promotion by where the primary is; plus the other `hs_origin` readers and the user's same-session decision (R6).
- **W3-F (Task 12)** — (a) exit, now done where the session holder decides (R2). After-the-fact promotion rejected: it makes a non-home server a decider (the "both sides own the session" pattern the bouncer moved away from in fa81e2f) for a ~1 RTT window.
- **W3-G (Task 14)** — modified (R8): only D and SQ pass the gate; ban bursts are re-sent at release.
- **W3-H (Task 13)** — (a) RECEIVER-FIRST full numeric.
- **W3-I — DECIDED (user, 2026-10-24): promote on QUIT regardless of the hold preference, the deferred way** (same path as a hold-on QUIT: momentary hold + the 0-tick deferred cross-server promote, d8236f7). Folded into Task 10 (R1).
- **Same session after a restart — DECIDED (user, 2026-10-24): the live copy wins** (R6).
- **D-LH — DECIDED (user, 2026-10-27): (b) standard (classic) collision** — "which should favor the ghost in most cases" (the held ghost usually holds the older nick TS). The verdict's single D-LH switch stays at (b); the PENDING option-(a) CMocka case and its gated equal-id sub-case are moot (keep or remove in T15; the switch comment records the decision). Original text: (was OPEN, user deferred 2026-10-24, consulting others) a live client of the same account that is NOT in the session meets a held ghost (no live devices) holding the same nick. (a) the live client wins and the held session is retired; (b) classic collision (older nick TS wins, usually killing the live client). Until decided, the verdict keeps today's behaviour for this case behind one isolated branch (R3).

Decided (roadmap): D3 a dead socket with a live alias promotes like a clean QUIT — including the EOF/read-error and WebSocket-close paths (coordinator reading of D3; flagged to the user); D4 skew classes; D5 local commits per task.

- **`+b` on a non-member — DECIDED (user, 2026-10-27): it JOINS the account's existing session** (including one mirrored from the other server) rather than starting a distinct one — "since at this time they're only supposed to get the one". Implement in Task 12 (membership); it closes the W3 8b concern-2 one-sided-demote residue.
- **Fresh sessions on both servers within one round trip — ACCEPTED (user, 2026-10-27):** not preventable, only converged (next link burst, or W3-T8-c prevention when either ends).
- **Nick-dependent outcomes — user 2026-10-27: "I'd need more details, but nicks are generally supposed to match the session"** — details given in the session; open until the user answers.

- **BX P / BX X promote race — DECIDED (user, 2026-10-27): clean up, accept the loss.** When a handover BX P names a device the receiver already dropped, the receiver removes the old connection instead of keeping a phantom, and the session ends cleanly (the user loses the hold in this rare race). No two-phase confirm. → Task 12.
- **Punitive exits — DECIDED (user, 2026-10-27): bans end it; faults promote.** G-/K-lines and other oper enforcement end the whole session like a KILL (every device disconnected); connection faults (Excess Flood variants, WebSocket frame/size/UTF-8 errors, buffer failures) promote the user's other device like a dead socket. → Task 12.

- **Remote ban — DECIDED (user, 2026-10-27): end the whole session.** A ban matching only a device whose session primary is on the OTHER server is carried to the holding server as a KILL-class end: every device of the session is disconnected. → Task 12b.
- **Post-deauth device limbo — DECIDED (user, 2026-10-27): accept.** Deauth disconnects nobody live (held ghosts leave); live alias devices end when their primary leaves; the nick-follow gap meanwhile is accepted. → Task 12b adds a test that pins it.
- **`+b` join details — DECIDED (user, 2026-10-28):** (U1) the joiner LEAVES its own channels the session is not in — its old face quits once everywhere (L included) and its socket gets PART; (U2) a refused join (other Keycloak user, session full, TLS required) → FAIL with registration's REJECT text (no disconnect), `+b` NOT set, nothing on the wire; (U3) all three hold-on paths join — MODE +b, BOUNCER SET HOLD on, PERSISTENCE SET ON. Design: `.superpowers/sdd/2026-10-24-s2s-w3-bouncer-cross-server/task-12c-design.md` (ephemeral) → T12c.

## Review revisions (bouncer-analyst, 2026-10-24) — authoritative where a task disagrees

- **R1 → Task 10 (D3 + W3-I).** `bounce_promote_or_hold()` keeps every non-preference guard of `bounce_should_hold` on the promote path (not `FLAG_KILLED` #6/#12, account still set #12, bouncer enabled, `MyUser`, the session's ACTIVE primary; `bouncer_session.c:5411-5432`); only the hold preference (`:5435-5454`) decides hold-or-exit when nothing can be promoted. Order: local promote; else, if aliases remain, momentary hold + `bounce_schedule_cross_server_promote` (hold-on and hold-off alike); at fire time with no alias left, hold-on stays held, hold-off exits; else exit. Route every disconnect path through it: `m_quit` (today gated at `m_quit.c:140`), `exit_dead_client`, the EOF/read-error path (`s_bsd.c:1997-2009`), WebSocket close (`:1436-1441`). Tests: hold-off QUIT with only a leaf alias → the alias is promoted; the primary's TCP socket dropped with a leaf alias → promoted.
- **R2 → Task 12.** The BS X handler (`:4750-4766`) ends that session's local aliases (match by session id, Keycloak-id checked) with "Bouncer session ended" at the moment the holder decides. The 1 s sweep stays only as a backstop (a SQUIT promote that finds no viable alias, a failed finish-demote). The hold-off trigger no longer orphans after R1, so: CMocka for the sweep decision; the bed race needs injected link latency (e.g. `tc netem` on the leaf link — check the container allows it). Residue R-b removed.
- **R3 → Tasks 5/6 (W3-B + DROP + D-LH).** `held` = a held ghost AND its session has no live aliases (else RETIRE runs `bounce_kill_session` and exits live devices, `:2196-2203`). RETIRE only when the session ids differ; same session id → DROP (reachable when `bounce_find_best_held` refuses a rebind with matching ids, `:6295-6301`). DROP = silent rebind-as-held: the ghost takes the incoming numeric, stays HOLDING, timer off — no QUIT/JOIN locally or toward L (DI-8). Sound only while held state does not change mid-burst (revives are held back during a burst, `s_auth.c:768`). D-LH: the verdict returns today's outcome (classic collision) for "live non-member vs held ghost" in one isolated branch; CMocka carries both expectations, the (a) one marked pending. Task 5's reconcile call passes `link_gated = 0` explicitly. Tests: CMocka per case; same-session held-vs-held prod shape (primary on the hub, alias on the leaf; split; the leaf promotes; both drop; relink → one face, no QUIT/JOIN on either side or on the slot) and a hard-mode variant (simultaneous hub+leaf restart; both restore a ghost for the session, `:2840`, `:3536`).
- **R4 → Task 3.** Decide demote eligibility first (the finish-demote guards can fail, `:2449-2455`); withhold the N and send BX P only when the demote will succeed, else classic. If BX P went out and the demote failed, L would lose a face that is still a live primary and KILL it on its next nick change. Test: start P2 ≥1 s before P1 (lastnick has 1 s resolution).
- **R5 → Task 4.** Build the old numeric before `RemoveYXXClient`. Its bed test passes only because the leaf's numeric sorts first; on prod (F1 = `Gk`) the outcome depends on numeric order until Task 6 — run it again in Task 6's regression set.
- **R6 → Task 7 (W3-E + same-session decision).** Also cover the other `hs_origin` readers: the BS C same-token yield gate (`:4282`), `bounce_auto_resume`'s `FindNServer(hs_origin)` (`:1347`, `:1464`), `s_user.c:549`. Decided: for same-session-id copies, drop the `hs_origin` check so a held ghost always yields to a peer's live copy; guard `bounce_hold_expire` so it never broadcasts BS X for a session whose primary is not local (`:774-780`). Prod-shape test: F1 restarts while the user changes nick on F2 → no session is destroyed, one face on both sides and on the slot.
- **R7 → Task 8.** BS A never replaces a LOCAL primary or ghost (held or live) and leaves `hs_ghost_numeric` alone then (install check `:2784-2818` never asks whether the slot is local; install `:4605`). `bounce_finish_live_primary_demote` takes the session explicitly instead of the account's first session (`:6579`). The paired BX P is at `:9230-9236`.
- **R8 → Task 14 (W3-G).** L accepts only `?Q`, `D` and `K?L` from a sender it does not know (`U:parse.c:1484-1500`); oper-sourced G/Z-lines, shuns and jupes (`m_gline.c:360` etc.) would be dropped by L while gated. Pass only D and SQ; re-send the ban bursts when the gate releases (verify a repeated ban burst is a no-op on L). Test with `RUN_RESTART_TESTS` (a restored session holds the gate up to 30 s).
- **R9 → Task 11.** Return -2 only from the "held, ghost elsewhere" branch (`:1970`); the orphan-reclaim caller (`:1491`) must not see it.
- **R10 → Task 13.** `hs_ghost_numeric` will hold 3- or 5-character values: audit its 24 uses; `bounce_resolve_hs_client_from_ghost` builds hs_origin + numeric (`:1072-1078`).
- **R12 → Task 8 (from the W1 Task 9 review).** Delete the `:8613` paired BX P (the `setup_local_alias` pair) together with `:9231`: that alias is never N-introduced, so it is always a no-op on L (`s_user.c:703-709`).
- **R13 → new Task 16 (from the W1 Task 8 review): away aggregation with a remote primary.** `bounce_compute_effective_away` reads the primary's own state only when the primary is local (`:11117`); `hs_primary_away` is stored (`:9531`) but never read there. With a present hub primary and its leaf alias at `AWAY *`, the leaf aggregates to away and sends `<alias> A :*`; `ms_away` sets the primary away without re-aggregating (`m_away.c:506-512`) and relays it to L, so a present user shows as away. Test first: hub primary present, leaf alias `AWAY *` → no 301 on the hub or the slot. Fix: aggregate with `hs_primary_away` for a remote primary, and re-aggregate in `ms_away` for a session member. SKEW-SAFE.
- **R11 → Task 15 (residue).** Add: L keeps the old face's attributes (R-d); third-server SQUIT split — each surviving fork server calls `bounce_promote_alias` (`:5382`) and picks by its own idle clock (`:4957-4959`), so two survivors could pick different winners (R-e, latent with two fork servers); Task 4's numeric-order dependence until Task 6.

- **R14 → Task 6 (controller ruling W3-T5-c, 2026-10-25, from the bouncer-analyst review of W3 Task 5).** A bare `,H` cannot be symmetric if D-LH is decided (b): the held side cannot tell "primary of a session the peer made during the split" from "a login in no session" (both carry a fresh minted `,S`; the burst sends every N before BS C), so it RETIREs while the live side runs classic → both the live client and the held session are lost. **Membership goes into the `,H` payload** (same SERVER flag `H`, same CAPABILITY-GATED class, no new letter): every account-bearing N from a home server toward an H-capable link carries `,H<x>` — `h` = held (`bounce_nick_side_held`), `p` = live session primary (`bsess && bsess->hs_client == cptr`), `n` = live, in no session. It ships in the SAME commit as the mark (a later addition could not be told apart from "sessionless"). Task 6 is split: **6a** = the mark on the wire (flag, stamp, segment, trust, relay copy, CMocka for the stamp); **6b** = the decision core (verdict fixes: a known non-member never DROPs, the D-LH switch covers held-vs-unknown-while-gated, `kc_conflict` without bsess; one session object per decision; BS C's retire branch shares the held predicate on that object) — CMocka-heavy; **6c** = the N-time wiring (rebind skip for `h`/`n`, the held-local block, D.2 with the incoming mark, retire/drop implementations, no synchronous burst-gate release inside an N line) and the bed tests (split 2026-10-25 after the 6a review). Requirements (analyst a-g): (a) stamp predicates = the local verdict's predicates, computed only at the home server; relays copy or omit; (b) `state_known` only when `hold_marks_trusted` AND a mark is present; (c) the rebind refuses `n` as well as `h`; (d) the D-LH switch stays ONE switch and covers both held-vs-`n` and held-vs-unknown-while-gated (under (b) both CLASSIC; deleting the switch gives (a) for both); an `n` client carrying an equal (stale) session id never DROPs; (e) `kc_conflict` at D.2 does not depend on bsess (session kc id, else `cli_user(acptr)->kc_id`); (f) a held ghost with a live alias uses ONE predicate at N time and in BS C's retire branch (BS C never `bounce_kill_session`s a session with live aliases on a "holding" announcement); (g) no hold/membership transition between a client's burst N and the end of that link's burst, or decide from the stamped snapshot (known gaps: `+b`/`-b` mid-burst, a socket dying mid-burst). Also: `held` is computed from the session object the action will use (`bounce_find_best_held`), and DROP branches on the incoming state (incoming live same session → rebind as ACTIVE; incoming held same session → R3 rebind-as-held).

- **R15 (controller ruling W3-T6-e, 2026-10-26, bouncer-analyst review of 6c):** the legacy ghost rebind is skipped for EVERY trusted incoming state (`h`, `p` and `n`), extending R14(c): the legacy rebind authorizes by origin / session id / account-TS without age or id equality and would act where the verdict says KEEP/YIELD/RETIRE; same-id held-vs-`p` is DROP→rebind-as-live through the same core with the decision's session. Untrusted paths keep the legacy rebind.
- **R16 (controller ruling W3-T6-f, 2026-10-26): ship set.** T1-T6 alone must not ship for F2 linking. With them: a burst fix for the P1 gap (Task 17 — `bounce_burst` sends BX C only for ACTIVE sessions, so a held session's live aliases stay unknown to the peer from the first link), T7, T8 (widened: BS A never installs an alias or roster member as hs_client; the BX X / convert count leaks), T12 (MUST once users spread — 6c re-review: an end on one fork server leaves the other's aliases connected and primary-less); T10 strongly recommended. One mixed-version bed pass before shipping; one push.

- **R17 (controller ruling W3-T7-b, 2026-10-26, bouncer-analyst review of T7):** residue **R-a moves into Task 8** (once T8's BS A guard lands, the leaf's post-burst reconcile deterministically demotes its live primary into the hub's departing ghost: same `,S`, no kept mark) — the reconcile keeps the `,H` mark per remote client (or the peer's BS C "holding" for that id) and never demotes live under held. Task 8 also: BS A never replaces a local primary OR our held ghost; the after-yield burst BS A naming the peer's client by its 3-char numeric (~4433) is a no-op; flip T7's carry-2 "open" assertion and make the restart case assert the leaf record. Task 12 also: R2's alias exits only in the BS X destroy branch; member-initiated ends (DISCONNECT, hold-off, `-b`, PERSISTENCE OFF/DETACH from a non-primary server) are carried to the holder (design intent #11; since T7 the BS X guard keeps the holder's record); RESET/ORESET drop the `exit_client` on a remote primary (B-2); aliases of an ended session get their own id (T7 M8). Task 17 also: the BX C receiver re-files a known alias under a different primary (today "duplicate BX C, skip", ~9836) AND renames its replica to the new primary's nick (BX C carries no nick). Task 17 also (8b re-review): the prevention re-announce (ruling W3-T8-c) sends the aliases' BX C as the burst does; the BX C receiver re-files an alias it already knows into the record its id names (today a duplicate BX C is skipped); BX P APPLY re-points EVERY alias whose `alias_primary == old_client`, not only roster entries. Task 12 also (T7 re-review): R2's alias exits stay on the BS X destroy path after the keep `break`; an oper's DISCONNECT/ORESET from a non-holder is carried to the holder too; flip both interim cases in `bouncer-remote-member-end`. Task 8 is split into 8a/8b/8c (ruling W3-T8-a; carries in the SDD workspace `task-8-carries.md`). W6: P10_MESSAGE_TAGS = TRUE on prod F1 and F2 (default FALSE; T7 retired the rebind's origin arm, so a same-session rebind needs `,S`).

## Global Constraints

- Base: one branch `fix/s2s-w3-bouncer` off `upstream/ircv3.2-upgrade` @ `4d5a935` in its own worktree under the session scratchpad. No hardening twin. Ship = rebase onto the current `upstream/ircv3.2-upgrade`, re-test, fast-forward push to evilnet only, on the user's go.
- Read first: `.claude/skills/nefarious-codebase`, `p10-protocol`, `test-writing`, `bouncer-architecture` (hard invariants); the plan gets a bouncer-analyst pass.
- Legacy peers never receive a token or tag they do not understand — decide by `IsIRCv3Aware(<next hop>)`, never by "legacy drops it".
- One event = one msgid and one time across every path.
- Per-user S2S state is addressed by account when authenticated, else session id — never nick, never numeric.
- Every wire change is classed SKEW-SAFE / RECEIVER-FIRST / CAPABILITY-GATED; the class ends the commit message.
- TDD: failing test first. CMocka for self-contained C logic; Vitest bed tests run from `tests/` one file at a time, never the full suite, never two runs at once.
- Bed = prod graph: hub `nefarious` (`testnet.fractalrealities.net`, Bj, 6667) = F1; leaf `nefarious2` (`leaf.fractalrealities.net`, 6668) = F2; slot `nefarious-upstream` (`upstream.fractalrealities.net`, 6671) = L; X3 behind the slot. Rebuild BOTH fork images for any cross-server change; confirm the binary; after a hub restart/recreate, oper `CONNECT upstream.fractalrealities.net` and `CONNECT leaf.fractalrealities.net`.
- Commits: local per task, named files only, never `data/` confs; bed = detached HEAD at the commit under test; nothing pushed without the user's go.

## Conventions

- **Worktree:** `W=$SCRATCH/nef-w3; git -C /home/ibutsu/testnet/nefarious worktree add -b fix/s2s-w3-bouncer $W upstream/ircv3.2-upgrade` ($SCRATCH = your session scratchpad).
- **CMocka (host):** first time `(cd $W && autoreconf -fi && ./configure --enable-debug --with-rocksdb=/usr --with-zstd=/usr)`; then `make -C $W/ircd/test <prog> && $W/ircd/test/<prog>`. The test Makefile tracks no header deps: `make -C $W/ircd/test clean` after a header change. The Docker build runs `make test-cmocka` and is the gate.
- **Bed red:** the bed runs the branch's previous commit (`4d5a935` before Task 1). **Bed green:** commit the task in `$W`, then `git -C /home/ibutsu/testnet/nefarious checkout --detach $(git -C $W rev-parse HEAD)`; `cd /home/ibutsu/testnet && scripts/dc.sh -l build nefarious nefarious2 && scripts/dc.sh -l up -d`; `docker exec nefarious readlink /home/nefarious/bin/ircd` (and `nefarious2`); restore the slot and leaf links (`restoreLinks` in `helpers/topology.ts`). A failing green run: fix, `git commit --amend`, redeploy.
- **Run:** `cd /home/ibutsu/testnet/tests && timeout 400 env IRC_HOST=localhost npm test -- src/ircv3/<file>.test.ts`. Restart cases are gated by `RUN_RESTART_TESTS=1`.
- **Testnet files** (tests, docs) are committed in `/home/ibutsu/testnet` on `main`, named files only.
- **Wire-change overlap:** Task 6 edits `format_s2s_tags_with_client` (W2 territory) and Task 14 the `serv_butone` downlink loops (W1 territory); rebase on whichever lands first.

## Review Focus

1. A line from the user right after its numeric changed (rebind, lost D.2): the slot must already hold the new numeric, or a nick change makes it KILL the user ("Unknown numeric nick", `U:parse.c:1487-1494`). → Tasks 3 and 4 test a NICK right after the swap.
2. A legacy link still burst-gated when a face changes: nothing is sent to it and its later burst carries the final face once. → Task 2 CMocka gated case.
3. A network KILL of the surviving primary after a merge still ends the whole session everywhere (invariants #6, #12). → Task 3 KILL step.
4. Mixed versions: a peer without flag `H` gets today's behaviour, except our own held ghost against a link we have not burst to yet. → Task 5 CMocka unknown-state cases.
5. A same-account user who is not a session member never receives the session id and is never demoted into. → Task 1 (legacy alt); the fork-local variant is not reproducible on the bed (hub replicas vanish at the split) — see W3-A.

## Residue (registered by Task 15, not fixed here)

- R-a Different-nick held ghost vs live primary after a split: the reconcile can demote a live primary under a remote held ghost and rename the user to the ghost's nick (it converges through the BX C session move). Shape: keep the `,H` mark on the remote client and feed Task 5's verdict from the reconcile.
- ~~R-b Hold-off QUIT with aliases does not promote (W3-I).~~ Folded into Task 10 (W3-I decided 2026-10-24, R1).
- R-c User-sourced KICK/MODE toward a gated legacy link stay lost (Task 14 only passes server-actionable tokens).
- R-d After a D.2 swap L keeps the union of both faces' channels; fork servers show only the new primary's.
- R-e Third-server wire (Task 13) is verified by CMocka and a two-server regression only; the bed has no third server on this tree (`nefarious3`–`7` build `nefarious-crdt`).

## File map

| File | Responsibility | Tasks |
|---|---|---|
| `include/bouncer_wire.h`, `ircd/bouncer_wire.c` (new, pure) | which legacy link knows a face; BS A numeric resolution; burst-gate token pass list | 2, 13, 14 |
| `include/bouncer_converge.h`, `ircd/bouncer_converge.c` (pure) | same-nick convergence verdict | 5 |
| `ircd/test/bouncer_wire_cmocka.c` (new), `ircd/test/bouncer_converge_cmocka.c` | CMocka | 2, 5, 13, 14 |
| `ircd/bouncer_session.c`, `include/bouncer_session.h` | hint, reconcile, demote, rebind, BX X/C, BS A/C, SQUIT promotion, face helper, retire/drop, promote-or-hold, orphan sweep | 1–13 |
| `ircd/m_nick.c` | N-time decisions | 3, 5, 6 |
| `ircd/s_user.c`, `include/s_user.h` | withhold a relayed N from legacy links | 3 |
| `ircd/parse.c`, `ircd/send.c`, `include/client.h`, `ircd/m_server.c`, `ircd/s_serv.c`, `ircd/s_bsd.c` | `,H` segment and SERVER flag `H`; burst gate | 6, 14 |
| `ircd/m_quit.c`, `ircd/s_bsd.c` | dead socket promotes like QUIT | 10 |
| `ircd/m_bouncer.c` | RESUME refusal | 11 |
| `tests/src/helpers/topology.ts` (new) | split/relink, slot client, WHOIS server, X3 numnick | 1 (used by all) |

---

### Task 1: The session-id hint names only session members; reconcile and demote refuse a legacy home (0.2)

**Files:**
- Modify: `ircd/bouncer_session.c:10889-10932` (`bounce_set_n_sessid_hint`), `:1813-1838` (reconcile candidate filter), `:6472-6495` (`bounce_demote_live_primary_to_alias` guards)
- Create: `tests/src/helpers/topology.ts`; Modify: `tests/src/helpers/index.ts` (re-export)
- Test: `tests/src/ircv3/bouncer-legacy-alt-no-demote.test.ts`

**Interfaces — Produces (tests):** `LEAF_NAME`, `SLOT_NAME`, `HUB_NAME`, `SLOT_PORT = 6671`; `ircOper(host?, port?): Promise<RawSocketClient>`; `linkedServers(oper): Promise<Set<string>>`; `waitLink(oper, name, up: boolean, ms): Promise<boolean>`; `acrossASplit(oper, name, during: () => Promise<void>): Promise<void>` (SQUIT, wait down, `during`, CONNECT in `finally`, wait up, settle 3 s); `restoreLinks(names: string[])`; `slotUp(): Promise<boolean>`; `slotClient(nick): Promise<RawSocketClient>` (001 wait 25 s); `whoisServer(c, nick): Promise<string | null>` (312 server, null on 401); `x3Numnick(o3: X3Client, nick): Promise<string | null>` (`O3 WHOIS <nick>` → "Numnick : X", null on "does not exist"); `closedOrKilled(c, mark): string[]` (ERROR or a KILL/QUIT of its own nick since `mark`); `lastNick(c): string` (the latest self-NICK echo, else the registration nick). Lift from `bouncer-restore-fakelag.test.ts` and `keycloak-webhook-fanout.test.ts`; leave those files alone.

**Invariants:** #5 (every N still calls the hint), #10, #16 (Keycloak check kept); design intent #1, #7. **Skew:** SKEW-SAFE (same `,S` form; the gate is receiver-local and also refuses what an older F1 still stamps).

- [ ] **Step 1: Write the failing test** (skip when the slot or leaf is down)

```ts
it('a same-account user on the legacy slot never takes over a leaf session', async () => {
  const { account, password } = await getTestAccount();
  const altNick = uniqueNick('alt');
  const alt = await slotClient(altNick);                       // older nick TS
  alt.send(`PRIVMSG AuthServ :AUTH ${account} ${password}`);
  expect(await whoisAccount(alt, altNick)).toBe(account);
  await sleep(1100);
  const r = await createSaslBouncerClient(account, password, { ...leafAddress(), nick: uniqueNick('rub') });
  expect(await bouncerEnableHold(r.client)).toBe(true);
  const mark = r.client.allParsedLines.length;
  await acrossASplit(await ircOper(), SLOT_NAME, async () => {});  // slot re-bursts alt with +r
  await sleep(5000);
  expect(r.client.allParsedLines.slice(mark).filter(m => m.command === 'NICK'),
    'the leaf session was not handed to the legacy alt').toEqual([]);
  const st = await runCheck(await createLeafOperClient(...Object.values(leafAddress())), r.nick);
  expect(st.primary?.nick).toBe(r.nick);
  expect(st.primary?.locality).toBe('local');
  expect((await bouncerInfo(r.client))?.live).toBe(1);
}, 180_000);
```

- [ ] **Step 2: Run red** — Expected: FAIL "the leaf session was not handed to the legacy alt" (a `NICK` to the alt's nick; leaf SNO "Bouncer post-burst reconcile: demoted local primary").
- [ ] **Step 3: Implement**
  - `bounce_set_n_sessid_hint(struct Client *cptr)`: stamp `hs_sessid` only when `bounce_get_session(cptr)` finds a session (primary, held ghost or roster alias); otherwise `cli_session_id(cptr)`. Delete the `bounce_find_any_session` fallback (W3-A ★b; option a = keep it under `MyConnect(cptr)`). Rewrite the comment: why 8cf493c added it and why 841f3ce made it unreachable.
  - Reconcile candidate loop: `if (!IsIRCv3Aware(cli_user(acptr)->server)) continue;` (comment: mirrors `m_nick.c:570`; a legacy home never runs the symmetric pass).
  - `bounce_demote_live_primary_to_alias`: return -1 when `!IsIRCv3Aware(new_primary_server)`.
- [ ] **Step 4: Bed green** — the new file PASS; regression PASS: `bouncer-cross-server-rebind.test.ts`, `bouncer-stale-replica.test.ts`.
- [ ] **Step 5: Commit** — nefarious `ircd/bouncer_session.c`: `bouncer: the session-id hint names only session members; reconcile and demote refuse a legacy home (0.2) [SKEW-SAFE]`; testnet the two test files + `helpers/index.ts`.

### Task 2: One legacy-face helper; a relayed BX X retracts the face legacy links know (1.1)

**Files:**
- Create: `include/bouncer_wire.h`, `ircd/bouncer_wire.c` (no ircd headers), `ircd/test/bouncer_wire_cmocka.c`
- Modify: `ircd/Makefile.in:223-226` (source list), `ircd/test/Makefile.in:40-60, 66-96, 420-450` (prog, DEP_SRC, rule like `bouncer_converge`)
- Modify: `ircd/bouncer_session.c:2643-2730` (add the sender beside the legacy-face helpers), `include/bouncer_session.h:1354, 1400-1410, 1473-1484`
- Modify: `ircd/bouncer_session.c:9339-9425` (BX X handler), `:6566-6707` (`bounce_finish_live_primary_demote`), `:2457-2465` (BST_DEMOTE passes the new field)
- Test: CMocka above; `tests/src/ircv3/bouncer-legacy-face-retire.test.ts`

**Interfaces — Produces:**
```c
/* bouncer_wire.h: 1 iff a direct link learned `face_numeric` by N from us and still holds it */
int bounce_legacy_link_knows(int link_aware, int link_gated, int face_behind_link,
                             const char *recorded_face, const char *face_numeric);
/* bouncer_session.h: tell every direct legacy link that knows `face` (not toward except_link):
 * new_numeric != NULL -> "BX P <face> <new> <sessid|*> <nick>" from &me; else "Q :<reason>" from face.
 * Retract clears the session's recorded face; a swap records the new numeric. */
void bounce_legacy_face_change(struct Client *face, struct BouncerSession *sess,
                               struct Client *except_link, const char *new_numeric,
                               const char *reason);
int bounce_finish_live_primary_demote(struct Client *demoted_alias, struct Client *new_primary,
                                      int legacy_done);        /* 1: caller already swapped the face */
struct bounce_transition_params { ...; int legacy_done; };
```
Predicate inputs per link: `IsIRCv3Aware(l)`, `IsBurstGated(l)`, `!MyConnect(face) && cli_from(face) == l`, `bounce_session_legacy_face_for(sess, cli_yxx(l))`, the face's `YYXXX` (from `cli_user(face)->server`). Callers invoke it before they change the face's flags or numeric.

**Invariants:** #7 (a retired ghost leaves legacy views with a Q), design intent #6/#7 (legacy vocabulary stays BX P + standard Q). **Skew:** SKEW-SAFE (relay-local translation; L understands Q and BX P).

- [ ] **Step 1: Write the failing tests**

```c
static void aware_link_never_knows(void **s)  { assert_false(bounce_legacy_link_knows(1,0,0,NULL,"BjAAB")); }
static void gated_link_knows_nothing(void **s){ assert_false(bounce_legacy_link_knows(0,1,0,NULL,"BjAAB")); }
static void own_direction_excluded(void **s)  { assert_false(bounce_legacy_link_knows(0,0,1,NULL,"ACAAB")); }
static void other_face_recorded(void **s)     { assert_false(bounce_legacy_link_knows(0,0,0,"BjAAC","BjAAB")); }
static void same_or_no_record(void **s) {
  assert_true(bounce_legacy_link_knows(0,0,0,"BjAAB","BjAAB"));
  assert_true(bounce_legacy_link_knows(0,0,0,NULL,"BjAAB"));
  assert_true(bounce_legacy_link_knows(0,0,0,"","BjAAB"));
}
```
```ts
it('a held ghost the leaf retires leaves the slot and X3 too', async () => {
  let ghostNick = '';
  await acrossASplit(await ircOper(), LEAF_NAME, async () => {
    const g = await createSaslBouncerClient(account, password, { ...leafAddress(), nick: uniqueNick('lg') });
    expect(await bouncerEnableHold(g.client)).toBe(true);
    ghostNick = g.nick; disconnectAbruptly(g.client); await sleep(2000);           // held on the leaf
    const p = await createSaslBouncerClient(account, password, { nick: uniqueNick('hp') }); // live on the hub
    expect(await bouncerEnableHold(p.client)).toBe(true);
  });                                     // relink: the leaf's BS C rule retires its held session
  await sleep(5000);
  expect(await whoisServer(await slotClient(uniqueNick('obs')), ghostNick), 'slot dropped it').toBeNull();
  expect(await x3Numnick(await createOperClient(), ghostNick), 'X3 dropped it').toBeNull();
}, 180_000);
```

- [ ] **Step 2: Run red** — CMocka: build fails (`bounce_legacy_link_knows` undefined). Bed: FAIL "slot dropped it" (the phantom answers 311/312).
- [ ] **Step 3: Implement** the pure predicate, the sender, and:
  - BX X handler: when `target` resolves and `!was_alias`, call `bounce_legacy_face_change(target, bounce_get_session(target), cptr, NULL, "Bouncer session moved")` before removing it (BX X itself is still forwarded; W1 owns BX noise toward L).
  - `bounce_finish_live_primary_demote`: replace the hand-rolled legacy loop (`:6672-6706`) with the helper (reason `"Promoted to alias of <nick>"`) unless `legacy_done`; reconcile and today's D.2 pass 0.
- [ ] **Step 4: Run green** — CMocka PASS; bed PASS; regression `bouncer-alias-multi-server.test.ts` PASS.
- [ ] **Step 5: Commit** — `bouncer: one legacy-face helper; a relayed BX X retracts the face legacy links know (1.1) [SKEW-SAFE]` (nefarious: the new module, cmocka, both Makefile.in, bouncer_session.[ch]; testnet: the test).

### Task 3: A lost same-nick merge swaps the legacy face instead of colliding it (0.3b)

> **Revised by R4** (Review revisions, top of plan) — apply it over the text below.

**Files:**
- Modify: `ircd/m_nick.c:614-637` (D.2 `we_lose`), `ircd/s_user.c:986-1008` (remote N relay), `include/s_user.h`
- Test: `tests/src/ircv3/bouncer-split-merge-legacy-swap.test.ts`

**Interfaces — Consumes:** `bounce_legacy_face_change`, `params.legacy_done` (Task 2). **Produces:** `void set_nick_relay_withhold_legacy(void);` — one-shot; the next `register_user` of a remote client relays its N only to IRCv3-aware links (one `sendcmdto_flag_serv_butone(..., FLAG_IRCV3AWARE, FLAG_LAST_FLAG, <IPv6 form>)` after `bounce_set_n_sessid_hint`; every fork server announces `6`, `ircd.c:1273`) and clears it; every `register_user` call clears it.

Verified (`U:m_bouncer_transfer.c:96-150`, X3 `proto-p10.c:1775-1820`): with the old face known and the new numeric unknown, L and X3 swap the numeric in place, keep nick and channels, and L relays BX P on. Relaying N(P2) first makes L collide the nick and KILL one side (`U:m_nick.c:456-509`), and either KILL ends the session (#6).

**Invariants:** #2 (no rename needed: same nick), #5, #6, #10. **Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing test**

```ts
it('the hub losing a same-nick merge hands its face to the leaf user on the slot', async () => {
  // During a leaf split: P2 on the leaf first (older), then P1 on the hub, same account, same nick X, hold on both.
  // P1 joins #c; a slot observer joins #c.  Relink: the hub's D.2 finds P1 newer -> P1 becomes P2's alias.
  await sleep(5000);
  expect(closedOrKilled(p1.client, m1), 'P1 survives').toEqual([]);
  expect(closedOrKilled(p2.client, m2), 'P2 survives').toEqual([]);
  expect(await whoisServer(slotObs, X), 'the slot routes X to the leaf').toBe(LEAF_NAME);
  expect(await x3Numnick(o3, X)).toBe((await runCheck(leafOper, X)).primary!.numeric);
  p2.client.send(`NICK ${X2}`); await sleep(2000);                         // Review Focus 1
  expect(await whoisServer(slotObs, X2)).toBe(LEAF_NAME);
  expect(closedOrKilled(p2.client, m2)).toEqual([]);
  hubOper.send(`KILL ${X2} :w3 kill check`); await sleep(3000);            // Review Focus 3
  expect(closedOrKilled(p1.client, m1).length).toBeGreaterThan(0);
  expect(closedOrKilled(p2.client, m2).length).toBeGreaterThan(0);
}, 240_000);
```

- [ ] **Step 2: Run red** — Expected: FAIL "P1 survives" or "P2 survives" (Killed by the slot's collision).
- [ ] **Step 3: Implement** in the `we_lose` branch: `set_nick_relay_withhold_legacy()` before `set_nick_name`; when `new_primary` resolves, `bounce_legacy_face_change(acptr, bsess, cptr, parv[parc - 2], NULL)` (sent whatever the demote returns: L never got the N), then the transition with `p.legacy_done = 1`.
- [ ] **Step 4: Bed green** — PASS; regression Task 2 test PASS.
- [ ] **Step 5: Commit** — `bouncer: a lost same-nick merge swaps the legacy face with BX P instead of relaying a colliding N (0.3b) [SKEW-SAFE]`.

### Task 4: A ghost rebind tells legacy links the new numeric (1.1)

> **Revised by R5** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `ircd/bouncer_session.c:6366-6372` (after the Keycloak check, before `hRemClient(ghost)`); Test `tests/src/ircv3/bouncer-rebind-legacy-swap.test.ts`.

**Interfaces — Consumes:** `bounce_legacy_face_change` (Task 2): `(ghost, session, NULL, new_numeric, NULL)`.

**Invariants:** #3 (unchanged: rebind uses the wire numeric), #10. **Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing test**

```ts
it('after a rebind the slot and X3 follow the user to the leaf numeric', async () => {
  // A on the hub (hold on, joins #c, slot observer in #c); B attaches on the leaf (alias).
  // Split the leaf: the leaf promotes B; A drops abruptly (held on the hub).  Relink: the hub rebinds
  // its ghost to B's numeric (sessid match).  (The leaf refuses N(ghost): equal TS, "AC" < "Bj" — Task 6 makes it state-based.)
  expect(await whoisServer(slotObs, nick)).toBe(LEAF_NAME);
  expect(await x3Numnick(o3, nick)).toBe((await runCheck(leafOper, nick)).primary!.numeric);
  b.client.send(`PRIVMSG #c :after-rebind-${id}`);
  await slotObs.waitForLine(new RegExp(`after-rebind-${id}`), 5000);
  b.client.send(`NICK ${nick2}`); await sleep(2000);                        // Review Focus 1
  expect(closedOrKilled(b.client, mark)).toEqual([]);
}, 240_000);
```

- [ ] **Step 2: Run red** — FAIL: the slot answers `testnet.fractalrealities.net` (stale hub numeric).
- [ ] **Step 3: Implement** the call; comment that the rebind sends nothing else and L/X3 swap in place.
- [ ] **Step 4: Bed green** — PASS; regression `bouncer-cross-server-rebind.test.ts` PASS.
- [ ] **Step 5: Commit** — `bouncer: a ghost rebind swaps the legacy face to the new numeric (1.1) [SKEW-SAFE]`.

### Task 5: One verdict for same-nick convergence; D.2 and the reconcile use it

> **Revised by R3** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `include/bouncer_converge.h`, `ircd/bouncer_converge.c`, `ircd/test/bouncer_converge_cmocka.c`, `ircd/m_nick.c:586-612` (D.2 age rule), `ircd/bouncer_session.c:1850-1872` (reconcile age rule).

**Interfaces — Produces:**
```c
struct bounce_nick_side {
  int held;              /* a held ghost */
  int state_known;       /* incoming side: every server on its path announces flag H */
  time_t lastnick;
  const char *sessid;
  const char *numeric;   /* full YYXXX */
};
enum bounce_nick_verdict {
  BNV_CLASSIC,           /* not a bouncer case: classic P10 collision */
  BNV_KEEP_LOCAL,        /* ours stays; refuse the incoming N silently */
  BNV_RETIRE_LOCAL,      /* our held session ends (BS X + Q); accept the incoming N */
  BNV_DROP_LOCAL_GHOST,  /* our ghost leaves, the shared session record stays; accept */
  BNV_DEMOTE_LOCAL       /* our live primary becomes the incoming one's alias (D.2) */
};
enum bounce_nick_verdict bounce_nick_verdict(const struct bounce_nick_side *local,
    const struct bounce_nick_side *incoming, int local_is_session_primary,
    int kc_conflict, int link_gated);
```
Rule, in order: kc conflict → CLASSIC. Local held: incoming known live → RETIRE; known held → lower sessid keeps (strcmp), equal sessid → lower numeric keeps, else RETIRE (sessids differ) / DROP (equal); unknown → `link_gated` ? RETIRE : CLASSIC. Local live: incoming known held → KEEP; otherwise `!local_is_session_primary` → CLASSIC; else older `lastnick` keeps, equal → lower numeric keeps, loser DEMOTE. Matches BS C (live beats held, older sessid between equals, `bounce_converge_peer_wins`).

Behaviour change: none for two live primaries. D.2 additionally requires `MyConnect(acptr)` and builds the local numeric from `cli_user(acptr)->server` (was `cli_yxx(&me)`).

**Invariants:** #16 (kc → CLASSIC), design intent #8. **Skew:** SKEW-SAFE (local refactor).

- [ ] **Step 1: Write the failing tests** (sessids `OLDER`/`NEWER` from the existing suite; numerics `"ACAAA"` < `"BjAAA"`):
  - `held_vs_known_live_retires_whatever_the_age` → RETIRE for lastnick 100 vs 50 and 50 vs 100.
  - `live_vs_known_held_keeps` → KEEP with `local_is_session_primary` 1 and 0.
  - `held_vs_held_older_sessid_keeps` → (OLDER,NEWER) KEEP; (NEWER,OLDER) RETIRE.
  - `held_vs_held_same_sessid_lower_numeric_keeps` → ("ACAAA","BjAAA") KEEP; reverse DROP_LOCAL_GHOST.
  - `live_vs_live_is_d2` → 100 vs 200 KEEP, 200 vs 100 DEMOTE, equal → "ACAAA" KEEP / "BjAAA" DEMOTE; `local_is_session_primary=0` → CLASSIC.
  - `unknown_incoming` → held local: gated 0 CLASSIC, gated 1 RETIRE; live session primary: as live-vs-live.
  - `kc_conflict_is_classic` → every combination above with `kc_conflict=1`.
  - `antisymmetric` → for every ordered pair of distinct known sides from {held OLDER "ACAAA", held NEWER "BjAAA", live 100 "ACAAB", live 200 "BjAAB"} (both session primaries): `v(a,b) == KEEP` iff `v(b,a)` ∈ {RETIRE, DROP, DEMOTE}.
- [ ] **Step 2: Run red** — `make -C $W/ircd/test bouncer_converge_cmocka` fails to link.
- [ ] **Step 3: Implement** the function; replace D.2's and the reconcile's inline age/lex blocks with calls (D.2: `local_is_session_primary = bsess && bsess->hs_client == acptr`, incoming `state_known=0` until Task 6; reconcile: `local.held = IsBouncerHold(local_primary)`, candidate `state_known=0` — a held local ghost then gets CLASSIC = no action, exactly as today, where the demote refuses a held ghost).
- [ ] **Step 4: Run green** — CMocka PASS; bed regression `bouncer-split-merge-legacy-swap.test.ts` and `bouncer-cross-server-rebind.test.ts` PASS.
- [ ] **Step 5: Commit** — `bouncer: one verdict for same-nick convergence; D.2 and the post-burst reconcile use it [SKEW-SAFE]`.

### Task 6: Held ghosts carry a hold mark; held-vs-live resolves at N time (0.3a)

> **Revised by R3** (Review revisions, top of plan) — apply it over the text below.

**Files:**
- Modify: `include/client.h:208` (flag enum: `FLAG_HOLDMARK`), `:1280, :1432` (`IsHoldMark`/`SetHoldMark`), `:469, :697, :1028` (`con_s2s_held`, `cli_s2s_held`)
- Modify: `ircd/m_server.c:489-499` (`case 'H'`), `:792-799`; `ircd/s_serv.c:142, :198-206, :277-286`; `ircd/s_bsd.c:734` (emit `H`, own line only when `FEAT_P10_MESSAGE_TAGS`)
- Modify: `ircd/parse.c:1781-1786` (reset), `:1855-1885` (`case 'H'`)
- Modify: `ircd/send.c:144, :225-236` (one-shot), `:546-596` (append `,H` after `,S`; preserve from `cli_s2s_held(cptr)` on relay), every site that clears `s2s_sessid_override` (`:1378, :2011, :2296`, …)
- Modify: `ircd/s_serv.c:401-411` (burst N of a held ghost toward an aware link)
- Modify: `ircd/m_nick.c:515-655` (rebind skip, held-local block, D.2 block)
- Modify: `ircd/bouncer_session.c:4394-4410` (extract), `include/bouncer_session.h`
- Test: `tests/src/ircv3/bouncer-held-vs-live-failover.test.ts`

**Interfaces — Consumes:** `bounce_nick_verdict` (Task 5), Task 3's `we_lose` branch. **Produces:**
```c
void sendcmdto_set_s2s_held(void);            /* stage ",H" for the next tagged S2S emit */
void bounce_retire_held_session(struct BouncerSession *s, struct Client *link, const char *reason);
     /* = BS C's body: bounce_kill_session(s, reason); exit_client(link, ghost, &me, reason) */
void bounce_drop_held_ghost(struct BouncerSession *s, struct Client *link);
     /* hs_client = NULL, restore_pending = 0, hold timer off, bounce_db_del; exit the ghost
      * ("Bouncer session moved": BX X to aware links, Q to legacy); record stays a replica */
static int hold_marks_trusted(struct Client *home);  /* m_nick.c: every server home..us has H */
```
Wire: `@A<time><msgid>,S<sessid>,H N …` for a held ghost's burst N; SERVER flags `+…vFH`.

**m_nick:** `incoming_known = hold_marks_trusted(sptr)`, `incoming_held = incoming_known && cli_s2s_held(cptr)`. Rebind block: add `&& !incoming_held`. New block after a refused rebind, for `IsBouncerHold(acptr)`, same account, `IsIRCv3Aware(sptr)`: verdict with `link_gated = IsBurstGated(cptr)` → RETIRE: retire, `bounce_release_idle_gates()`, `return set_nick_name(...)`; DROP: drop, `return set_nick_name(...)`; KEEP: SNO, `return 0`; CLASSIC: fall through. D.2 block: entered for any live same-account non-alias user; KEEP → SNO, `return 0`; DEMOTE → Task 3 branch; CLASSIC → fall through. One SNO_OLDSNO line per decision with verdict, both numerics, account.

**Invariants:** #5 (marker staged after the hint), #6, #7 (retired ghost leaves with Q/BX X), #16 (kc → classic), design intent #8. **Skew:** CAPABILITY-GATED — old peers skip the unknown `,H` segment (`parse.c` default) and flag (`set_server_flags` default); without `H` on the path `state_known=0`: today's behaviour except our own ghost against a link we have not burst to (the peer never saw it).

- [ ] **Step 1: Write the failing tests**

```ts
it('a live user on the leaf survives the hub\'s held ghost of the same nick', async () => {
  // A on the hub (hold on, nick X, #c); split the leaf; A drops abruptly (held on the hub);
  // B on the leaf, same account, nick X, hold on.  Relink.
  await sleep(5000);
  expect(closedOrKilled(b.client, mark), 'B is not killed').toEqual([]);
  expect(await whoisServer(hubObs, X)).toBe(LEAF_NAME);
  expect(await whoisServer(slotObs, X)).toBe(LEAF_NAME);
  expect((await bouncerInfo(b.client))?.state).toBe('active');
}, 240_000);
it('two held ghosts of one nick: one survives, nobody is KILLed', async () => {
  // as above, then B drops abruptly too (held on the leaf).  Relink.  Leaf observer in #c.
  expect(leafObs.allParsedLines.slice(mark).some(m => m.command === 'QUIT' && /Killed/.test(m.params[0] ?? ''))).toBe(false);
  expect(await whoisServer(hubObs, X)).toBe(HUB_NAME);         // the hub's session is the older
  expect(await whoisServer(leafObs, X)).toBe(HUB_NAME);
}, 240_000);
(RUN ? it : it.skip)('a user who failed over during a hub restart is not killed', async () => {
  // A held on the hub; docker restart nefarious; B on the leaf (nick X) while it is down;
  // restoreLinks([SLOT_NAME, LEAF_NAME]); assertions as in the first case.
}, 400_000);
```

- [ ] **Step 2: Run red** — case 1 FAIL "B is not killed" ("Killed (… overruled by older nick)"); case 2 FAIL (a Killed quit).
- [ ] **Step 3: Implement** per Interfaces; BS C's cross-sessid branch calls `bounce_retire_held_session`.
- [ ] **Step 4: Bed green** — all three PASS (restart case with `RUN_RESTART_TESTS=1`); regression Tasks 1–4 tests, `bouncer-cross-server-rebind`, `bouncer-stale-replica`, `bouncer-channel-restart` (restart-gated) PASS.
- [ ] **Step 5: Commit** — `bouncer: held ghosts carry a hold mark; same-nick held-vs-live resolves at N time (0.3a) [CAPABILITY-GATED: SERVER flag H, ,H segment]`.

### Task 7: SQUIT promotes the sessions whose primary left (1.2)

> **Revised by R6** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `ircd/bouncer_session.c:5286-5367`; Test `tests/src/ircv3/bouncer-squit-promote-by-location.test.ts`.

**Interfaces — Produces:** `static int bounce_server_behind(const struct Client *srv, const struct Client *departing)` (walk `cli_serv(x)->up` to `&me`). A session is prepared when its primary is a remote user whose server is `departing` or behind it; a session with no primary still goes by `hs_origin == departed` (what BS C records for a clientless replica). Alias pruning uses the same "behind" test on `ba_server`.

**Invariants:** #1 (promotion path unchanged), #3, design intent #11. **Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing test**

```ts
it('a hub alias of a leaf primary is promoted when the leaf splits, whatever hs_origin says', async () => {
  // Task 4's setup up to the rebind (the hub keeps hs_origin = hub); then C attaches on the hub (alias of B).
  expect((await runCheck(hubOper, nick)).aliases.some(a => a.locality === 'local')).toBe(true);
  await acrossASplit(hubOper, LEAF_NAME, async () => {
    await sleep(2000);
    expect(await whoisServer(hubObs, nick), 'the hub promoted its alias').toBe(HUB_NAME);
    expect((await bouncerInfo(c.client))?.state).toBe('active');
  });
}, 240_000);
```

- [ ] **Step 2: Run red** — FAIL "the hub promoted its alias" (null: C is out of the nick hash).
- [ ] **Step 3: Implement** the rule above.
- [ ] **Step 4: Bed green** — PASS; regression `bouncer-stale-replica`, `bouncer-cross-server-promote` PASS.
- [ ] **Step 5: Commit** — `bouncer: SQUIT promotes the sessions whose primary left, not those whose hs_origin did (1.2) [SKEW-SAFE]`.

### Task 8: BS A keeps a live local primary; the reconcile knows the beaten session id; a converted face is retracted (1.2, 1.1)

> **Revised by R7** (Review revisions, top of plan) — apply it over the text below.

**Files:**
- Modify: `ircd/bouncer_session.c:4587-4605` (BS A install), `:4467-4476` (cross-sessid "we win": record), `:1813-1838` (candidate match), `include/bouncer_session.h:~640` (`char hs_peer_sessid[S2S_SESSID_BUFSIZE]`, memory only)
- Modify: `ircd/bouncer_session.c:8842-8930` (convert-in-place: helper Q; canary SNO → Debug, comment rewritten), `:9208-9227` (delete the paired BX P)
- Test: `tests/src/ircv3/bouncer-split-merge-different-nick.test.ts`

**Interfaces — Consumes:** Task 2 helper, Task 5 verdict. BS A does not install when `hs_client` is a live local primary (`MyConnect`, `!IsBouncerHold`, `!IsBouncerAlias`) other than the candidate, and then leaves `hs_ghost_numeric` alone; the reconcile decides. A candidate matches when `cli_session_id == hs_sessid` or `== hs_peer_sessid`. Convert-in-place calls `bounce_legacy_face_change(alias, session, cptr, NULL, "Promoted to alias of <primary nick>")` before the relabel; the paired BX P went to every BX C and only ever did harm (both numerics known → L silently exits the face, X3 ignores it and keeps a phantom) or nothing (alias unknown to L).

**Invariants:** #2 (the demote's rename + NICK echo, unchanged), #3, #7, #16 (assign_checked keeps the kc check). **Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing test**

```ts
it('two live primaries of one account with different nicks merge after a split', async () => {
  // P1 on the hub (hold on, nick A); split the leaf; P2 on the leaf (nick B, hold on); relink; settle 5 s.
  expect((await bouncerInfo(p2.client))?.sessionId, 'one session').toBe((await bouncerInfo(p1.client))?.sessionId);
  expect(lastNick(p2.client), 'the newer took the older nick').toBe(A);
  expect((await bouncerInfo(p1.client))?.live).toBe(2);
  expect(await whoisServer(slotObs, B), 'slot dropped the converted face').toBeNull();
  expect(await x3Numnick(o3, B), 'X3 dropped it').toBeNull();
}, 240_000);
```

- [ ] **Step 2: Run red** — FAIL "one session" (P2 fell out of its session: BOUNCER INFO none or another id).
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Bed green** — PASS; regression Tasks 2, 3, 6 tests, `bouncer-alias-multi-server` PASS.
- [ ] **Step 5: Commit** — `bouncer: BS A keeps a live local primary, the reconcile matches the beaten session id, a converted face is retracted on legacy links (1.2, 1.1) [SKEW-SAFE]`.

### Task 9: An alias's realname crosses whole (1.8)

**Files:** Modify `ircd/bouncer_session.c:7343-7345` (emit `"U %s :%s=%s"`), `:9674-9675` (forward `"U %s :%s"` — the relay drops the colon too); Test `tests/src/ircv3/bouncer-alias-realname.test.ts`.

**Skew:** SKEW-SAFE (old receivers read `parv[3]` whole once it is trailing). **Invariants:** #10 (the alias realname becomes the face after a promote).

- [ ] **Step 1: Write the failing test** — P on the hub (`extraCaps: ['setname','message-tags']`, joins `#c`), A on the leaf (alias); `P: SETNAME :Two Words Here`; sleep 1.5 s; leaf oper `CHECK #c` → the `~` row's `(<info>)` is `Two Words Here`; P QUITs; within 5 s an observer's WHOIS shows 311 realname `Two Words Here` and 312 `LEAF_NAME`.
- [ ] **Step 2: Run red** — FAIL: the `~` row reads `(Two)`.
- [ ] **Step 3: Implement** both format strings.
- [ ] **Step 4: Bed green** — PASS.
- [ ] **Step 5: Commit** — `bouncer: BX U carries a realname as a trailing parameter, emitted and relayed (1.8) [SKEW-SAFE]`.

### Task 10: A dead socket promotes like a clean QUIT (D3, decided)

> **Revised by R1** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `ircd/bouncer_session.c` (new function beside `bounce_schedule_cross_server_promote`, `:5259`), `include/bouncer_session.h:988`, `ircd/m_quit.c:120-162`, `ircd/s_bsd.c:763-772`; Test `tests/src/ircv3/bouncer-dead-link-promote.test.ts`.

**Interfaces — Produces:** `int bounce_promote_or_hold(struct Client *cptr, const char *reason)` — m_quit's block moved verbatim: when `bounce_should_hold(cptr)`: session primary with aliases → `bounce_promote_alias(bsess, 1)`; success → 1 (caller exits normally; channels already stripped, BX P + BS T sent); else `bounce_hold_client(cptr, reason) == 0` → schedule the cross-server promote when aliases remain → 0 (caller keeps the client); otherwise -1. `exit_dead_client`: alias → exit; held → 0; `bounce_promote_or_hold(cptr, msg) == 0` → 0; else `exit_client`. The ping-timeout path (`ircd.c:760-770`) is unchanged.

**Invariants:** #1, #9, #15 (the bouncer is asked first; the reason stays out of `cli_info`). **Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing tests** (setup and `stallReader`/`flood`/`sessionState` as in `bouncer-dead-link-hold.test.ts`, pool account): (a) primary = stall reader, second SASL client on the hub = local alias; after the sendQ overflow `sessionState(op, nick)` matches `/ACTIVE/` and no observer QUIT for the nick; (b) the alias on the leaf: polling every 2 s for up to 120 s (the dead socket is acted on at the next `check_pings` sweep), leaf oper `runCheck(leafOp, nick).primary.server` becomes `LEAF_NAME` and stays there (the hub reads `HOLDING` for one tick at most: a remote alias is promoted on the next tick, as after a QUIT).
- [ ] **Step 2: Run red** — (a) FAIL: state `HOLDING`; (b) FAIL: the hub holds the ghost and the primary stays on the hub.
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Bed green** — both PASS; regression `bouncer-dead-link-hold.test.ts`, `bouncer-alias-promote.test.ts` PASS.
- [ ] **Step 5: Commit** — `bouncer: a dead socket promotes a live alias like a clean QUIT before holding (D3) [SKEW-SAFE]`.

### Task 11: Cross-server BOUNCER RESUME is refused (Tier 2)

> **Revised by R9** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `ircd/m_bouncer.c:123-190`, `ircd/bouncer_session.c:1969-1977` (`bounce_attach` returns -2 when the session's ghost/primary is not on this server), delete `bounce_initiate_transfer` (`:10781-10800`, `include/bouncer_session.h:1232`); Test `tests/src/ircv3/bouncer-resume-cross-server.test.ts`.

Reply (exact): `FAIL BOUNCER SESSION_REMOTE <sessid> :Session is held on <server name>; reconnect with SASL to attach`. Today the transfer broadcasts BX P with 3-char numerics and leaves the holding server's ghost flagged with no session or timer (`:4646-4654`).

**Skew:** SKEW-SAFE (local refusal; a broken emission removed).

- [ ] **Step 1: Write the failing test** — hub client (SASL, pool account; `BOUNCER INFO` none, else `BOUNCER RESET`) OPERs, `BOUNCER TOKEN` → 781 token, `BOUNCER SET HOLD on`, drops abruptly (held); leaf client registers without SASL, `PRIVMSG AuthServ :AUTH <acct> <pw>` (WHOIS 330 = account), OPERs, `BOUNCER RESUME <token>` → a `FAIL BOUNCER SESSION_REMOTE` line; `whoisServer(hubObs, ghostNick)` is `HUB_NAME`.
- [ ] **Step 2: Run red** — FAIL: `NOTE BOUNCER SESSION_RESUMED`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Bed green** — PASS, plus a second case in the same file that must pass before and after (no suite covers RESUME today): token on the hub, held, `BOUNCER RESUME <token>` from a new hub client (AuthServ login, OPER) → `NOTE BOUNCER SESSION_RESUMED` and its `bouncerInfo` state is `active`.
- [ ] **Step 5: Commit** — `bouncer: BOUNCER RESUME of a session held on another server is refused (Tier 2) [SKEW-SAFE]`.

### Task 12: A local alias left without a primary is never left invisible (race #7)

> **Revised by R2** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `ircd/bouncer_session.c:2735-2748` (`bounce_null_alias_primary_pointing_at` arms the sweep) plus a static sweep and timer beside it; Test `tests/src/ircv3/bouncer-orphan-alias.test.ts`.

**Interfaces — Produces:** `static void bounce_orphan_alias_sweep(struct Event *ev)`, armed once (TT_RELATIVE, 1 s) when the nulling touched a `MyConnect` alias: for each local alias with `alias_primary == NULL` — `bounce_get_session(alias)` has a live `hs_client` → re-point it; else `exit_client(a, a, &me, "Bouncer session ended")`. Covers the race (F1 expires the hold while F2's BX C is in flight: F2 gets BS X and Q, F1 drops the BX C, `:8822-8827`) and every other handover-less primary exit.

**Invariants:** #6 (no new flag), #9, #12. **Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing test** (deterministic trigger: hold off) — P on the hub (hold on → session), A on the leaf (alias; leaf `runCheck` shows it); P sends `BOUNCER SET HOLD off`, then `QUIT`; within 5 s A receives `ERROR` containing `Bouncer session ended`.
- [ ] **Step 2: Run red** — FAIL: no ERROR; A stays connected and `whoisServer(leafObs, nick)` is null.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Bed green** — PASS; regression Task 10 tests, `bouncer-alias-promote` PASS.
- [ ] **Step 5: Commit** — `bouncer: an alias left with no primary is exited, never left invisible (race #7) [SKEW-SAFE]`.

### Task 13: Third-server wire: BS A names a replica's primary in full; the BX C relay keeps the profile (Tier 2)

> **Revised by R10** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `include/bouncer_wire.h`, `ircd/bouncer_wire.c`, `ircd/test/bouncer_wire_cmocka.c`; `ircd/bouncer_session.c:4587-4605` (receiver), `bounce_resolve_hs_client_from_ghost` (uses a 5-char `hs_ghost_numeric` as is), `:3946-3952` (sender), `:9196-9206` (BX C forward adds `alias_profile` when present).

**Interfaces — Produces:** `int bounce_bsa_full_numeric(const char *sender_yy, const char *wire, char out[6]);` — 3 chars → `sender_yy` + wire; 5 chars → wire; else -1.

**Skew:** two commits — 13a receiver (RECEIVER-FIRST step 1), 13b sender + BX C forward (step 2; an older receiver already mis-resolves replica BS A today, so the 5-char form is no worse there; the BX C profile form is the M4b form receivers already parse at `parc >= 9`).

- [ ] **Step 1: Write the failing test** — `("AC","AAB")` → 0 and `"ACAAB"`; `("AC","BjAAB")` → 0 and `"BjAAB"`; `("AC","")` → -1; `("AC","ABCD")` → -1. No bed test is constructible: the bed runs two servers of this tree (R-e).
- [ ] **Step 2: Run red** — link failure.
- [ ] **Step 3: Implement** 13a (resolver + receiver) → CMocka PASS → commit `bouncer: BS A accepts a full YYXXX numeric (Tier 2) [RECEIVER-FIRST step 1]`; then 13b (burst sends `YYXXX` when `hs_client` is not ours; BX C relay keeps the profile).
- [ ] **Step 4: Bed regression** — `bouncer-stale-replica`, `bouncer-alias-multi-server`, `bouncer-cross-server-rebind` PASS.
- [ ] **Step 5: Commit** 13b — `bouncer: burst BS A names a replica's primary in full; BX C relay keeps the profile (Tier 2) [RECEIVER-FIRST step 2]`.

### Task 14: The burst gate lets KILL, SQUIT and ban changes through (1.8)

> **Revised by R8** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify `include/bouncer_wire.h`, `ircd/bouncer_wire.c`, `ircd/test/bouncer_wire_cmocka.c`; `ircd/send.c:1874-1882` and `:2044-2051` (`if (IsBurstGated(l) && !bounce_burst_gate_passes(tok)) continue;`). The v3-only and legacy-only senders stay fully gated.

**Interfaces — Produces:** `int bounce_burst_gate_passes(const char *tok);` — 1 for `D`, `SQ`, `GL`, `ZL`, `SU`, `JU`. These act on state the gated link already has (our servers and bans go out before the gate, `s_serv.c:185-215`) and the burst never re-sends them; legacy accepts `D` from an unknown prefix (`U:parse.c:1495-1500`). Everything else stays gated: the burst snapshot re-sends it, or the link cannot attribute it yet.

**Skew:** SKEW-SAFE.

- [ ] **Step 1: Write the failing test** — passes: `"D","SQ","GL","ZL","SU","JU"`; gated: `"N","P","O","J","C","L","M","B","K","Q","BX","BS","EB","AC"`. No deterministic gate window on the bed (it closes at the next EB).
- [ ] **Step 2: Run red** — link failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run green** — CMocka PASS; bed regression `bouncer-channel-restart` and `bouncer-restore-fakelag` (`RUN_RESTART_TESTS=1`) PASS.
- [ ] **Step 5: Commit** — `send: KILL, SQUIT and ban changes pass a burst gate (1.8) [SKEW-SAFE]`.

### Task 15: Register the residue and teach the skill

> **Revised by R11** (Review revisions, top of plan) — apply it over the text below.

**Files:** Modify testnet `.claude/para/areas/deferred-items.md` (rows R-a … R-e, owner "bouncer"), `.claude/skills/bouncer-architecture/SKILL.md` and `$W/.claude/skills/bouncer-architecture/SKILL.md` (two invariants: 17 — every change to a face legacy links learned by N goes through `bounce_legacy_face_change`; 18 — same-nick convergence is `bounce_nick_verdict`, fed by the `,H` mark and flag `H`; held never beats live).

- [ ] **Step 1:** Write the rows and invariants (exact text from this plan's Residue and Interfaces).
- [ ] **Step 2: Commit** — testnet: `docs: W3 residue and bouncer invariants 17-18`; nefarious: `docs: bouncer invariants 17-18 (legacy face helper, N-time verdict)`.

### Task 16: A present user with a remote primary never shows away (R13; written 2026-10-25 by the controller from the W3 pre-flight)

**Files:**
- Modify: `$WT/ircd/bouncer_session.c` (`bounce_compute_effective_away` ~11167-11251, primary block ~11189-11201; recompute ~11254-11358; the `hs_client` change sites below; burst ~4052-4058), `$WT/ircd/m_away.c` (`ms_away` ~548-660)
- Test: extend `tests/src/ircv3/pre-away-session.test.ts`

**Interfaces:**
- Consumes: T10 (promote paths change `hs_client`).
- Produces: the effective away of a session with a REMOTE primary aggregates from `hs_primary_away` (today read only by `m_webpush.c` ~874; written only at ~9603-9604).

Rules:
- Aggregate from `hs_primary_away` when the primary is remote (today the primary's state counts only when local, ~11189-11201).
- Keep `hs_primary_away` fresh wherever `hs_client` changes: BX P (~8332-8343), promote (~5128), rebind (~6443), finish-demote (~6583), BS A install (~4605), BST_RECEIVE (~2476). A cross-server promote today leaves the old primary's away state in place (webpush already reads it).
- Burst the primary's `aw=` as well (the burst sends it only for local aliases, ~4052-4058).
- `ms_away`: for a session member, re-aggregate instead of setting the primary away directly (~506-512 at 4d5a935); keep W1's legacy-star branch (~624-636) and the never-arm-`s2s_alias_source` rule; reuse the inbound line's msgid and time — no new `gettimeofday`.

- [ ] **Step 1: Write the failing test** — hub primary present (not away), leaf alias `AWAY *` (or a real away) → no 301 / away state for the user on the hub, on the leaf, or on the slot (WHOIS from a slot client). Second case: hub primary away, leaf alias present → present everywhere.
- [ ] **Step 2: Run to verify it fails** on the base image.
- [ ] **Step 3: Implement** per the rules.
- [ ] **Step 4: Rebuild both images; run this file, `ircv3/webpush-attention.test.ts`, `ircv3/s2s-legacy-away-star.test.ts`, `ircv3/pre-away-session.test.ts` (one at a time).**
- [ ] **Step 5: Commit** — "bouncer: a remote primary's own away state counts in the session's away (R13)", `Skew: SKEW-SAFE`.

### Task 17: The link burst announces a held session's live aliases (P1 burst gap; written 2026-10-26 by the controller from the W3 6b/6c reviews; R16 ships it with the gate)

**Problem:** `bounce_burst` sends BX C only for ACTIVE sessions (`ircd/bouncer_session.c` ~4363 at 060f6f6). An F1 session that is HOLDING (primary held as a ghost) while one of its aliases is still connected leaves that alias UNKNOWN to F2 from the first link — no split needed. Its channel lines toward F2 are dropped; after a hold-expiry promotion F2 keeps a phantom face; the promoted device's first NICK is KILLed (unknown numeric) → the whole session ends (#6). W3 Task 6c's C10 keep direction also relies on it (the yield announces the alias; the keep path does not).

**Files:** `ircd/bouncer_session.c` (`bounce_burst`, the BX C receiver if it refuses an alias of a held primary), tests `tests/src/ircv3/bouncer-burst-held-alias.test.ts`.

**Requirements:**
- The burst announces every live alias of a HOLDING session toward an aware link, exactly as for an ACTIVE session: BX C naming the held ghost's numeric as the primary (the ghost is N-introduced earlier in the same burst; a held ghost WITH a live alias stamps `,Hp`, per 6a/6b) and the alias's own data; never toward legacy links (#10, design intent #7).
- The receiver files it by the primary's session (6b's BX C order) and the alias becomes known (its lines are relayed; a later promote BX P finds it).
- Check the receiver's BX C path accepts an alias whose primary is a held ghost (or `p`-stamped held-with-live-alias); fix receiver-side if not (SKEW-SAFE when receiver-first; say the class).
- Interactions: Task 6c's C10 keep direction (now announced); T8's BS A / two-ids work; the burst gate (gated links get it at release).

- [ ] **Step 1: Write the failing test** — prod shape: a hub session with its primary held and an alias live on the hub; split and relink the leaf (or link the leaf fresh); a leaf user in a channel with the alias sees the alias's PRIVMSG; the leaf's `/CHECK` shows the alias; after the hub's hold expires (or a forced expiry) the promoted alias's NICK is not KILLed by the leaf.
- [ ] **Step 2: Run red** on the base.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Bed green; regressions** `bouncer-held-vs-live-failover` (case 5's P1 soft assertion becomes hard), `bouncer-held-live-alias-bsc`, `bouncer-alias-multi-server`, `bouncer-hold-mark-wire`.
- [ ] **Step 5: Commit** — "bouncer: the link burst announces a held session's live aliases", `Skew:` per the receiver change.

## Coverage

0.2 → T1 · 0.3a → T5, T6 · 0.3b → T3 · 1.1 rebind → T4, BX X → T2, convert-in-place → T8 · 1.2 hs_origin → T7, BS A over a live primary → T8 · 1.8 realname → T9 · 1.8 burst gate → T14 · RESUME → T11 · race #7 → T12 · BS A replica, BX C profile → T13 · D3 → T10. Gate "before F2 links": T1–T6.
