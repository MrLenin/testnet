# S2S weak points before a second fork server links to Fractal (2026-10-24)

**Status:** audit complete (read-only, nothing built or run); findings open; sequencing below is a PROPOSAL, not decided.
**Trigger:** Rubin wants a second prod server on the ircv3 branch. User 2026-10-24: it links **directly to Fractal**.
**Code read:** fork `evilnet/nefarious2 ircv3.2-upgrade` @ `4d5a935` (what prod tracks); legacy hub modelled by `evilnet/nefarious2 master` @ `161bfb7`; X3 `upstream/master` `5d7fadb`. Line numbers below are @4d5a935 unless prefixed `U:` (upstream master).
**User answers 2026-10-24 14:15:** prod F1 has `P10_MESSAGE_TAGS`, `BOUNCER_ENABLE` and `STRICT_PRESENCE` **enabled**; prod L does **not yet** include #114 (fork mode letters); F2 gets a round-robin DNS name, which probably geo-routes like the main RR, so failover to F2 during an F1 restart is possible but not guaranteed; **Rubin deploys F2, probably not in perfect lockstep** with F1. Effects are folded in below (1.5 is live on prod today; 0.3 likelihood; version skew; config ownership).
**Method:** four parallel read-only audits (bouncer, F1→L emission/relay sweep, message identity/history, state/auth/config), merged and de-duplicated here. Items marked **[checked]** were re-read by the coordinating session; the rest are auditor code reads (VERIFIED-BY-CODE-READ unless marked HYPOTHESIS). Nothing has been reproduced on the bed yet.

## Topology

```
legacy leaves — L (legacy hub) — X3
                |
legacy leaf — F1 FractalRealities (Gk)          (client-less legacy leaf)
                |
                F2 (new fork server)
```

What L does with fork traffic (U: master): skips leading `@tags` and never relays them (`U:parse.c:1375`); drops every unknown server token without relaying it (`U:parse.c:1592`, `is_unco++`); handles `BX` (`U:m_bouncer_transfer.c`): applies `BX P` (numeric swap if the new numeric is unknown, channel transfer + silent exit of the old client if both are known) and relays every BX subcommand rebuilt from parv. So `BS`, `MD`, `CH`, `MR`, `ML`, `RD`, … never pass L; F1↔F2 is the only place they run. X3 also applies `BX P` (swap in place; ignored if the new numeric already exists) and ignores `BX C/X/N/U`.

What is new with F2:
1. The first fork↔fork link on prod. Every fork↔fork path has only run on the bed.
2. F1 becomes the relay between a fork peer and L; relay sites toward L become live.
3. F1 and F2 may run different fork commits for a day or two (prod deploys trail pushes by 1-2 days; possibly different admins). The "carte blanche, cut over, no dual-emit" policy for IRCv3 tokens assumed lockstep.
4. Two independent clocks feed one HLC.

The bed has the same graph: hub `testnet` = F1, `leaf` (nefarious2 container) = F2, stock slot `upstream.fractalrealities.net` = L, X3 behind the slot. Caveats: the CRDT servers (hub2, leaf2-5, stale 09-21 images) also hang off the hub; the slot runs the #126 carrier branch (includes #114), not prod L's exact build; all containers share one host clock.

## Ranked findings

Severity scale: link loss / crash > wrong user gets something / identity confusion > silent divergence that never heals > divergence that heals on relink > latency / noise.

### Tier 0 — fix before F2 links

**0.1 Any client can drop the F1↔F2 link with an oversized tag. [checked]**
TAGMSG puts the client's raw tags into the S2S *body*: channel `m_tagmsg.c:289-291` (`"@%s %s"`), DM `:332-333`; client tags are up to 4094 bytes (`include/client.h:457`). Multiline start lines do the same (`m_batch.c:1579-1585`, relay `2785-2789`; tags ≤511 + text). The line is tagged, so `msgq.c:347-353` does not cap it. The receiving fork's `recv_classify` caps the server body at 512 (`recv_classify.c:42`) and `s_bsd.c:1206-1207` exits the link: "Excess Flood: S2S body exceeds 512". An ML line within ~16 bytes of the client maximum also overruns without any client tags. Requires `P10_MESSAGE_TAGS` on (it must be on for everything else; see config). NEW (today F1 sends these to no fork peer). Bed: from a `leaf` client, `@+x=<600×a> TAGMSG #c` → leaf SQUIT. Fix direction: move client tags into the `,C` tag segment (as PRIVMSG does) and never build an S2S body over 510.

**0.2 A legacy alt with the same account takes over a session on F2. [checked]**
F1 relays a legacy user's N to F2 (remote `register_user` `s_user.c:988/999`; burst `s_serv.c:410`) after `bounce_set_n_sessid_hint` (`bouncer_session.c:10889-10920`), which, for a client in no session, falls back to `bounce_find_any_session(account)` and stamps that session's id. F2 adopts it (`list.c:279-281`). `bounce_post_burst_reconcile` (`bouncer_session.c:1785ff`, run on EVERY end-of-burst from any server, `m_endburst.c:127,170`, including L's and X3's relayed via F1) matches candidates on account + sessid + no Keycloak-id conflict, with **no check that the candidate's home server is a fork server** (`:1815-1838`; the legacy N carries no id so the id check cannot veto). If the alt's nick TS is older, F2 demotes its own primary to an alias of the alt (`:6583`, rename + NICK echo `:6603-6611`, BX C). F1 converts in place (QUIT "Session converging" `:8918`) and sends L a paired `BX P <F2 client> <alt>` (`:9230-9236`); L knows both numerics, so it moves the user's channels and status, ops included, onto the alt and exits the user silently (`U:m_bouncer_transfer.c:88-113`) — HYPOTHESIS for the legacy-client view. Afterwards the user's F2 traffic goes out under the alt's numeric; if the alt is KILLed the session dies. This is memory's "latent" legacy-alt-demote hazard: F2 provides the topology it needed. Likelihood medium (Rubin's alt exists; every L↔F1 relink re-bursts). Bed: primary on `leaf`, alt on the slot (same account, connected first), SQUIT+CONNECT the slot; leaf logs "Bouncer post-burst reconcile: demoted local primary". Fix direction: stamp the session id only for real session members (primary/alias roster); reconcile and the demote helper refuse a candidate whose home server is not IRCv3-aware (mirror `m_nick.c:570`). Keep invariants #5 #6 #7 #10 #16, symmetric.

**0.3 Failing over between the forks ends in KILLs and lost sessions. [partly checked]**
- (a) Restored ghost vs live user (bouncer audit). F1 restart restores its sessions as held ghosts with nick TS = session creation (`bouncer_session.c:3029-3059, 3159`); F2 drops its replicas at the split (`:5351-5356`); a user who reconnects to F2 gets a fresh session S′ with the same nick. On relink F2's N hits the ghost: rebind refused (origin and sessid differ, `:6331-6351`), D.2 skipped for a held ghost (`m_nick.c:571`), the same-account override forces older-wins (`m_nick.c:823-833` [checked]), F1 KILLs the live user toward F2 (`m_nick.c:889-896`), the session teardown destroys S′ (`s_misc.c:685-700`), then F2's `BS C` arrives and "live beats held" (841f3ce, `:4394-4410`) retires F1's held session too. Both gone. Mirror image on an F2 restart; same on a plain F1–F2 split. Likelihood high on every fork restart, for each user who fails over. Bed: hold on hub, stop hub, same nick on leaf, start hub → "Killed (… overruled by older nick)".
- (b) F1 loses the live-vs-live tiebreak (gating audit). `m_nick.c:614-637`: `set_nick_name` (`:623`) relays F2's same-nick primary to L **before** the demote, then `bounce_finish_live_primary_demote` sends L a Q (`bouncer_session.c:6683-6695`). L sees a nick collision (`U:m_nick.c:456-509`) and KILLs one side; either KILL ends the session. Wire order verified; reachability HYPOTHESIS.
Likelihood with the answers: F2 gets an RR name that probably geo-routes, so failover during a restart is "possible", and — more importantly — geo-routing can put one account's devices on different servers routinely (a phone on a carrier network vs a laptop at home), which makes split F1/F2 sessions normal and feeds 0.3, 0.4a, 1.1 and 1.2 on every restart or split.
Fix direction: (a) when a local held ghost meets a same-account same-nick live N from a fork peer and the rebind is refused, apply the `BS C` live-beats-held rule at N time (Q + `BS X` for the ghost, accept the N; Keycloak-id conflict keeps classic collision, #16). (b) on the losing side, do not relay the incoming N to legacy peers; send them `BX P` (old face → new numeric) instead of Q.

**0.4 msgid integrity on the fork↔fork link (single-msgid rule broken). [0.4a checked]**
- (a) An alias's events reuse the peer's previous msgid and time. With the primary P on F2 and alias A on F1, `relay_channel_message` mints a msgid and arms the override (`ircd_relay.c:598`), swaps `from`=P (`:613-617`); the channel sender then takes `cptr = cli_from(P)` = the F2 link (`send.c:2902-2903`) and `format_s2s_tags` prefers that link's saved msgid/time over the override (`send.c:561-575`). The saved values are cleared only when the next line from that link is parsed (`parse.c:1781-1785`), so they hold F2's previous tagged event. F2 stores and delivers A's message under F2's earlier msgid (`ircd_relay.c:884-891, 915`); dedup-by-msgid clients drop it; REDACT/reply hit the wrong row. Same pattern in every `serv_butone` variant (`send.c:1770/1812, 1937/1982, 2114/2143`): alias TAGMSG, KICK, MODE, TOPIC, JOIN, REDACT. High likelihood for multi-device users split across F1/F2.
- (b) The override armed by a local channel message is never cleared by the channel senders (`send.c:2927, 3106`; 7586489 only fixed the `serv_butone` family). The next `sendcmdto_one` to F2 takes the stale msgid and time (`send.c:1351-1359`), e.g. every QUIT relay (`s_misc.c:1044-1045`); an L-origin channel message reaches F2 with F1's fresh msgid but a stale time.
- (c) PM relays drop the msgid: `server_relay_private_message` (`ircd_relay.c:1698`) and `bounce_forward_pm_to_aliases` (`bouncer_session.c:7006-7010`) use `sendcmdto_one_tags_ext`, which builds only client tags; the receiver mints its own (`ircd_relay.c:1652-1676`). A PM to a session split across F1/F2 gets two ids; an L→F2 PM is stored under different ids on F1 and F2; federated PM pages show it twice (time differs by link latency, so the exact-match dedup `m_chathistory.c:4699-4719` misses).
- (d) An L-origin QUIT gets two msgids (`send.c:561-567` vs `s_misc.c:523`). Cosmetic.
Fix direction: a locally minted event's override wins; consult a link's saved tags only while handling a line that link delivered; clear the overrides in the channel senders; PM relays arm the override and use `sendcmdto_one_tags_with_client`; mint the QUIT msgid once before the relay loop.

**0.5 Metadata is addressed by nick and lands on the wrong account. [checked]**
Burst sends `MD <nick> …` right after each N (`s_serv.c:495-504`, `cli_name`); live paths too (`m_persistence.c:273/290/308`, `m_metadata.c:930`); the receiver does `FindUser(target)` (`m_metadata.c:1519`) with no "behind this link" check. When the local user wins the netjoin collision, the incoming N is dropped and the following MD resolves to the survivor; `metadata_set_client` stores it under the survivor's account (`metadata.c:1506`) and flips mode-synced flags (+i, +Y, +y, +b; `metadata.c:1443-1452, 1527-1545`). Likely trigger: an F2 restart re-announcing restored ghosts. Bed: SQUIT leaf, account B nick X on hub, account A nick X on leaf (newer) with a key set, relink, `METADATA GET X key` on hub shows A's value. **Fix direction (user ruling 2026-10-24): address by account when authenticated, else session id — the chathistory identity rule (`pm_effective_identity`, `ircd_relay.c:137`) — never nick or numeric (numerics are reused; BX P swaps them).** Prerequisites: a sessid→client lookup (none exists); `,S` only crosses with `P10_MESSAGE_TAGS` on. A `*account` target already exists on the client METADATA path (`m_metadata.c:734`, oper-only); check whether `ms_metadata` accepts it. Apply the same rule to any other S2S token found addressing user state by nick or numeric.

**0.6 Peer clock drift has no bound.** Every received tag time goes into `hlc_receive` (`parse.c:1890-1906`), which adopts any remote time ahead of local (`crdt_hlc.c:41-85`). Today F1 receives no tags; with F2, an F2 clock Δ ahead pushes F1's msgids, rows, `@time` and presence stamps Δ ahead; a corrupt field can push them years ahead; MARKREAD clamps to `CurrentTime`, so future rows stay unread. Not visible on the bed (shared clock; needs libfaketime). Fix direction: clamp/reject remote times more than N seconds ahead and notice opers. Ops: NTP on F2.

### Tier 1 — silent divergence that does not heal

**1.1 L and X3 keep stale numerics or phantom users after bouncer moves that F2 originates.**
- Ghost rebind changes the numeric without telling L: `bounce_rebind_ghost_to_remote_primary` (`bouncer_session.c:6271-6466`, from `m_nick.c:518-538`) moves F1's held ghost to F2's numeric (`:6426`) and sends nothing. L/X3 keep the old numeric; the user's lines are dropped at L as unknown prefix. Fix: `BX P (old,new)` to legacy peers via `sendcmdto_legacy_serv_butone`.
- F2 retiring a held ghost leaves a phantom: the ghost exits with the hold flag set (`:4401-4403`, `:4333-4334`); `exit_client` sends BX X to all and Q only to *direct* legacy peers (`s_misc.c:1006-1012, 1029-1046`); F2 has none; F1's BX X handler removes it silently and relays only BX X (`:9339-9424`); L relays it (`U:m_bouncer_transfer.c:158-178`). The phantom keeps nick and channels on L/X3/leaves. Fix: when relaying BX X for a numeric L knew, send legacy peers a Q.
- An F2-originated demote reaches L only as the paired `BX P` from F1's convert-in-place (`:9230-9236`); L applies it, X3 ignores it (new numeric exists) and keeps the demoted user; it also fires F1's "should never fire" SNO "BX C convert-in-place fired" (`:8883`). Fix: when the converted numeric was N-introduced to legacy peers, send them the Q the originator would.
Common cause: "next hop is aware ⇒ peer handles it" decisions (`s_misc.c:1032`, `bouncer_session.c:6688`) don't hold when L sits one hop past aware F1.

**1.2 Bouncer session bookkeeping after splits.**
- `hs_origin` stale after a sessid rebind (`:6438-6445`; `BS C` existing-token path `:4337`; `BS A` never sets it); `bounce_prepare_squit_promotions` decides by `hs_origin` (`:5296`), so the next F2 split skips promotion and orphans F1's aliases (out of the nick hash, invisible; `s_misc.c:724`). Fix: decide by where the primary is (redesign C.2) or set `hs_origin` on rebind as the demote path does (`:6540`).
- After a different-nick split, the peer's burst `BS A` (`:3946-3952` → `:4587-4605`) installs the peer's primary over a live local primary (assignment check `:2784-2818` checks only account + Keycloak id); the local primary falls out of its session (not reconciled, not held on disconnect `:5432`). Fix: `BS A` never replaces a live local primary; re-announce the sessid after a rename.

**1.3 Per-account stores are per server and never synced** (metadata rows, PERSISTENCE settings/profiles). The burst carries only live users' in-memory metadata (`s_serv.c:495`); every account attach reloads the local store wholesale, remote users included (`s_user.c:457-458`, `m_account.c:238`, `sasl_auth.c:773`, `metadata.c:1683-1708`); profile writes are local (`persistence_profile.c:237`, `m_persistence.c:596`). Consequences: a PM opt-out stored on F1 is unknown on F2, so F2 stores and serves that user's PMs (`ircd_relay.c:290-301`) — **privacy**; webpush mutes/idle ignored when the user's home is F2 (`m_webpush.c:826, 897`); hold/replay/profile resolve per server; F1's view of F2 users carries keys the user cannot see or delete from F2. F2 starts empty. Fix direction: sync the account store at link (rows or digest), replicate writes by account (the 0.5 addressing), timestamped tombstones (LWW) so split-time deletes survive.

**1.4 The fork's server reader cuts every line at 512 bytes including tags.** `packet.c:104` keeps upstream's `BUFSIZE` although `con_buffer` is `FULL_MSG_SIZE` (`client.h:426`) and `recv_classify` allows 8191 tag bytes. F2's `@A` (24 bytes, more with `,C`) + a near-maximum PRIVMSG, or multi-msgid CREATE/PART prefixes (≤256, `channel.c:5784-5801`), lose their tail on F1, which stores and relays the cut text to L; a tag region over 512 makes the line unparseable. Fix: server line limit = FULL_MSG_SIZE, per-region caps in `recv_classify`.

**1.5 Channel messages to L carry `@A` tags and can exceed 512 — LIVE ON PROD TODAY (F1 has `P10_MESSAGE_TAGS` on). FIXED + PUSHED 2026-10-24 as 5eb2d1c (W1 Task 1); reaches prod on the next redeploy.** `sendcmdto_channel_butone` and `_with_client_tags` send the tagged copy to every server link (`send.c:2927-2936, 2989-3002, 3106-3123, 3207-3212`); `reply_tags` tags numerics toward L when the link buffer holds a msgid (`ircd_reply.c:135-144`, written by `ircd_relay.c:862/954/1654/1764`). L's reader keeps the first 512 bytes of the whole line, tags included, then skips the tags, so a near-maximum channel message from a Fractal user loses up to ~25 bytes of text for every legacy-side user and for X3. One-byte overrun on L [checked]: `U:packet.c:77-101` lets `endp` reach `client_buffer + BUFSIZE` and keeps writing there (and the final `'\0'`), one byte past `con_buffer[BUFSIZE]` (`U:client.h:304`); the next field is `con_sslerror` (`:307`, a pointer, normally NULL on a healthy link), so the byte lands in alignment padding or that pointer's low byte and ends as `'\0'` — benign in practice; an old upstream ircu quirk any >512 server line triggers. Fix (fork side, no hub upgrade needed): an untagged server copy chosen per `IsIRCv3Aware(cli_from(member))`, as the `serv_butone` family does; optionally an upstream-master fix for the reader bound. Moved to "now" in the sequencing.
**Design intent (user 14:16): "the hub is legacy, so it shouldn't be emitting any tags to it."** The code breaks that intent here: `send_buffer` (`send.c:1208ff`) does no per-link stripping and `msgq_strip_tags` (`msgq.c:669`) has no callers [checked]. **Observed on the bed 2026-10-24 18:20 UTC** (`scratchpad/tagprobe.py`: a slot client and a hub client in a fresh channel): the stock slot parsed `@AaFvJHpgBjAAAaFvJHpgh2 BjAC9 P #tagprobe66020 :short tagprobe line`; a client-maximum (510-byte) PRIVMSG from the hub client arrived at the slot as exactly 512 bytes including the 24-byte tag, its last 23 bytes of text (an `END-OF-LONG-PROBE` marker and 6 more bytes) missing. Sweep for the fix: every place a tagged msgbuf built once is handed to server links — the channel senders (`send.c:2927-2936, 2989-3002, 3106-3123, 3207-3212`), the service-forwarding send in the same functions (`send_buffer(service, serv_mb, 0)`), and `reply_tags`' remote branch.

**1.6 History gaps on the server that did not originate the event.** Client-only tags dropped from relayed rows (`ircd_relay.c:915, 1007`; federated rows `m_chathistory.c:137-235`) → +reply threading lost there (reply index from stored tags, `history.c:626-645`). A server stores remote messages only while it has a local member (`ircd_relay.c:206-229`) and federates only on a short page (`m_chathistory.c:1688, 1634`), so full pages silently skip its no-member periods (wrong for +H, non-strict mode, users present via the other server). `m_redact` answers UNKNOWN_MSGID on a local miss when it has storage (`m_redact.c:188-199, 286-303`). `ms_kick` never stores (only `m_kick.c:311`) — F1's KICKs (and X3's, already today) are missing from F2's pages.

**1.7 Read markers: no link-time sync.** MR is sent only when a marker is set (`m_markread.c:399, 517`); F2 starts with none (everything unread); split-time markers never cross. `ms_markread` notifies clients with the incoming value even when the store rejected it as older (`:505-509`). Fix: marker burst (like `presence_burst_sync`), notify only on accept.

**1.8 Smaller divergences.**
- Cross-server alias realname cut to its first word: `BX U <alias> realname=<v>` has no trailing `:` (`bouncer_session.c:7343-7345`); receiver reads/forwards `parv[3]` (`:9511`, `:9666`); it overwrites F2's correct SETNAME value and is re-broadcast (`m_setname.c:269`); becomes the public realname after a promote. Fix: `U %s :%s=%s` (old receivers already read parv[3] whole).
- Metadata over the receiver's `METADATA_MAX_*` limits is dropped and not relayed, burst included (`m_metadata.c:1529-1537`). Config must match.
- The dynamic burst gate also holds back L; KICK, KILL, mode removals and G/Z-lines/shuns sent while gated are skipped for L and never re-sent (`s_serv.c:307-317`; `send.c:1881, 2050, 2190, 2321`); F2 linking (`IsBurst`) is a new trigger. Pre-existing, worse. Fix: gate only N introductions, or queue.

### Tier 2 — low likelihood, latency, noise

- Cross-server `BOUNCER RESUME` sends `BX P` with 3-char numerics (`bouncer_session.c:1971-1977`, `10781-10800`); fork peers reject, L may mis-resolve via the 1-char server table (`U:numnicks.c:202-216`, HYPOTHESIS); F1's ghost keeps its hold flag with no session and no timer and holds the nick forever (`:4646-4654`). Token shown only on `BOUNCER CREATE`. Fix: refuse cross-server RESUME or route via the BX C move.
- Race #7 cross-server form: F2's `BX C` in flight while F1's hold timer expires → alias with no primary (`:8822-8827`). HYPOTHESIS; ~1 RTT window.
- `/REGISTER` after registration sets the account locally and sends no `AC R` (`m_register.c:229-252`; compare `sasl_auth.c:810-824`). `CAP_draft_account_registration` defaults off — keep it off on both until fixed.
- Federation now fires on every short page: up to `CHATHISTORY_TIMEOUT` (5 s) per small channel/PM page; 64 global slots (`m_chathistory.c:2365`); a reconnect storm returns partial pages. F1's 5-minute purge stall ([[purge-mainloop-stall]]) delays F2's queries.
- Redaction catch-up: watermark advances on an `E 0` from a peer without D support (`m_chathistory.c:4465, 6624`); each applied row re-sends REDACT to clients (`m_redact.c:443`); F2's first link stores up to 1600 orphan REDACT rows (`:405-436`).
- `presence_burst_sync` stops at 20 000 lines (`chathistory_presence.c:1082-1088`, STRICT_PRESENCE only); beyond the cap F2 post-filters F1's federated rows to nothing (HYPOTHESIS — check F1's presence store size).
- Webpush: decided once per session at the primary (sound); during a split remote aliases count as held, so a push can fire while the user is active elsewhere.
- Cross-area cleanup with F2: `bounce_burst` `BS A` for a replica sends a 3-char numeric the receiver combines with the sender's prefix (`:3946-3952, 4590`); the `BX C` relay drops the profile token (`:9207-9215`). Latent for a third fork server.
- Noise toward L: DM TAGMSG via ungated `sendcmdto_one` (`m_tagmsg.c:333`, relay `:486`; typing indicators); targeted GS (`m_gitsync.c:424-426, 718-720`); every BX subcommand fanned out to X3 and leaves; tagged numerics; with a pre-#114 L, 501 "Unknown MODE flag" to fork users on every N/MODE and +H/+P wiped when L's channel TS wins; MARK SSLCLIEXP/WEBSOCKET, PRIVS GITSYNC, `AWAY :*`.

### Sound (one line each)

`BS` never leaves the fork pair (`send.c:2184-2196`; `bounce_burst` returns early for legacy, `:3881`) · all `sendcmdto_serv_butone_v3` sites and every burst helper (BS/BX/MD/WP/ML/PN/CI/CH ads) gated on the direct link · per-peer untagged copies in the `serv_butone` family · SERVER flag relay (L relays only h/s/6/o, so servers behind L look legacy — correct) · SASL: three-tier dispatch on F2 as on F1, relay F2→F1→L→X3 by numeric (`m_sasl.c:136-146`), AR_SASL_PENDING local · login caches independent per server (300 s positive / 60 s negative = Rubin's tolerance; CI is webhook-only) · AC R/M/U by numeric, id relayed by F1, stripped by L (known; #126) · RENAME refused while L is linked (`m_rename.c:177-185`) · GS pushes no config between peers · VAPID ring converges (union + fixed current-key rule); subscriptions fully burst · msgid/time for non-alias F1/F2-origin PRIVMSG/NOTICE/TAGMSG/JOIN/PART/MODE/TOPIC/NICK and multiline · REDACT authorization at origin, repeat idempotent · retention ISUPPORT, channel incarnation, SEARCH fan-out · SQUIT promotions send `BX P` before SQUIT and L's swap handles them.

## Version skew (F1 ≠ F2 for 1-2 days)

- Bouncer: `BX U cc=` (10-20), `ta=` (10-22), `kcid=` (10-23) degrade to noise on an older receiver (parked in the pending-BX table, 30 s TTL). The Keycloak-id merge gate (4d5a935) only protects on the newer side — both servers at ≥4d5a935 before they link. `BS C/A/D/X/T`, `BX C/P/X/N` unchanged.
- State: AC 5th field, `+r acct:ts:id`, `WP K`, `TK G/U`, 5-field CI are additive. Receiving-side fixes that matter if either side is older: fdcf967 (server user MODE args read as letters → spurious +o on replicas) and 4786b11 (AC without ts clears the old one; an older F1 bursts a stale ts to L/X3 — HYPOTHESIS: X3 refuses).
- History: additive CH subcommands degrade **silently** — an older responder answers `S` (SEARCH) and `D` (redaction catch-up) with `E 0`, indistinguishable from "nothing"; searches lose results without a partial flag and the catch-up watermark advances. What breaks is changing the meaning of an existing field (PN time units ba869de, msgid layout 522f1fb, new HISTORY_* types shown as PRIVMSG by an old origin `m_chathistory.c:1197`, msgid-reuse rules d55797c/7586489): rows stored during the window keep divergent ids forever. Any change to the `@A` time field interacts with 0.6. Fixing 0.4 on one server at a time is itself a skew hazard.
- **User 14:15: Rubin deploys F2, probably not in perfect lockstep.** So skew is a standing condition, not a window to avoid. Proposal (open, user's call): (1) at first link both servers run the same pushed commit, ≥4d5a935; (2) every fix in Tier 0/1 that changes what goes on the wire is designed skew-tolerant — receiver accepts both forms first, sender switches later or behind a SERVER capability flag (as 'F' gates BX F); fixes that are purely local to the sender (0.1's body cap, 0.4's override precedence) are safe in either order; (3) make "unsupported" distinguishable from "empty" in CH `E` replies; (4) every push note says whether it is skew-safe or needs both servers.

## Config that must match on F1 and F2

F2's config is Rubin's (he deploys it), so this table is what he needs before linking. F1 already has `P10_MESSAGE_TAGS`, `BOUNCER_ENABLE`, `STRICT_PRESENCE` on (user 14:15); F2 must match.

| Setting | Why / symptom if it differs |
|---|---|
| `P10_MESSAGE_TAGS`=TRUE, `MSGID`=TRUE (both) | `P10_MESSAGE_TAGS` defaults FALSE (`ircd_features.c:1426`) [checked]; bed confs set TRUE; prod F1 value unknown. Off on either side: each mints its own msgids (REDACT/reply/history dedup break) and the `,S` session hint (bouncer convergence, 0.5's session-id targets) is lost. Turning it on changes what L receives (1.5). |
| `EXTENDED_ACCOUNTS`=TRUE (both, and L) | otherwise AC is a protocol violation and accounts never set |
| Keycloak block: url, realm, client_id/secret, `issuer`, `allowed_clients`, `insecure_token_validation`=no | different realm → different ids → 904 "belongs to the previous Keycloak user" and refused cross-server attaches; unset issuer/allowed_clients → F2 rejects every OAUTHBEARER. Do not copy the bed confs (insecure=yes). |
| `SASL_LOCAL_MECHANISMS` | a mechanism missing on one side falls through to the X3 relay there: different ts, no id, no OAUTHBEARER re-auth |
| `SASL_SERVER` + Uworld block naming X3 on F2 | "SASL service unavailable"; services modes/kills refused |
| `METADATA_MAX_KEYS`, `METADATA_MAX_VALUE_BYTES` (≤300; burst lines are not split), `METADATA_BURST` | 1.8 drop-not-relay; burst off → no metadata at link |
| `HIDDEN_HOST`, `HOST_HIDING_STYLE` (and L) | styles 1/3 recompute per server (`m_account.c:332-335`); bans match on one side only |
| `NETWORK`, Authtoken blocks (service, key, pass, url) | JWT issuer/key differ → filehost rejects one server's tokens |
| `WEBPUSH_VAPID_PRIVKEY` (unset on both or identical), `CAP_draft_webpush`, `WEBPUSH_IDLE`/`COOLDOWN` | push behaviour depends on the home server |
| F1↔F2 Connect block with TLS | the link carries the VAPID private key (`WP K`, `m_webpush.c:1567-1586`), subscription secrets, authtokens, private metadata, relayed SASL PLAIN |
| `BOUNCER_ENABLE`, `BOUNCER_DEFAULT_HOLD`, hold/decay timers, `BOUNCER_MAX_ALIASES` | off on one side → no session burst from it; others change hold/admission by entry server |
| `CHATHISTORY_STORE`/`PRIVATE`/`RETENTION`, `STRICT_PRESENCE` | storage and advertised retention differ by server |
| `MULTILINE_MAX_*`, `CAP_draft_multiline` | exchanged over ML but should match |
| `CAP_draft_account_registration` off on both | until the Tier-2 `/REGISTER` item is fixed |
| NTP on both | 0.6 |
| `AWAY_STAR_MSG` | cosmetic |

## Open questions (need the user / Rubin)

1. ~~Prod F1 values~~ — ANSWERED: all three enabled. 0.1, 1.4 apply as written once F2 links; 1.5 is live today.
2. ~~#114 on L~~ — ANSWERED: not yet. The pre-#114 noise (501 "Unknown MODE flag" to fork users on every N/MODE; +H/+P dropped by L and wiped on the fork side when L's channel TS wins a relink) is live today and stays until the hub upgrade; the bed slot includes #114, so the bed cannot show it without a pre-#114 slot build.
3. ~~Failover~~ — ANSWERED: possible (RR, probably geo-routed). See 0.3.
4. ~~Lockstep~~ — ANSWERED: Rubin deploys F2, not perfect lockstep. See version skew.
5. Prod server numerics: any below 64? (Tier-2 RESUME mis-resolution.)
6. Rubin's alt's nick TS vs his session primary's (0.2).
7. Size of F1's presence store (Tier-2 presence cap).

## Proposed sequencing (PROPOSAL — not decided)

0. **Now (live on prod, independent of F2):** 1.5 (untagged copy toward legacy links in the channel senders).
1. **Before F2 links:** 0.1 (link drop), 0.2 (legacy-alt takeover), 0.4 (msgid integrity), 1.4 (server line limit), 0.6 (drift clamp); both servers on the same commit ≥4d5a935; config table applied; TLS on the link.
2. **Before users spread across both:** 0.3 (failover KILLs), 1.1 (L/X3 phantoms and stale numerics), 1.2 (session bookkeeping), 0.5 (metadata addressing by account/session id) with 1.3 (store sync), 1.7 (marker burst).
3. **Then:** 1.5 if tags go on, 1.6, 1.8, Tier 2.
Each fix: failing bed test first (the bed has the prod graph), per CLAUDE.md TDD default.

## Bed verification checklist (not yet run)

The bed checks named under each finding; the decisive cheap ones: 0.1 (one TAGMSG — drops the hub↔leaf link, coordinate with other bed users), 0.2 (slot SQUIT/CONNECT with an alt), 0.3a (hub stop/start with a held session), 0.4a (back-to-back PRIVMSG from leaf client and hub alias; compare `@msgid` on a leaf observer), 0.5 (split + same-nick collision + METADATA GET). Not reproducible on the bed: 0.6 (shared clock), pre-#114 L behaviour (slot includes #114).

Related memory: prod-second-fork-server, s2s-target-by-session-id, bouncer-legacy-alt-demote, rdrake-session-2026-10-02, prod-deploy-path-first.

## Found while planning (2026-10-24, plan drafters; not in the original ranking)

- **SECURITY — MARK by nick hands a collision survivor the loser's TLS client-cert fingerprint.** `ms_mark` (`m_mark.c:142-143`, identical on upstream master) applies `MARK <nick> SSLCLIFP` to whoever holds the nick, no `cli_from(acptr) == cptr` check; the burst sends it right after each N (`s_serv.c:438`). After a netjoin collision the local survivor gets the loser's fp → SASL EXTERNAL / X3 cert login / certfp oper blocks. All MARK types share the lookup. Code-verified by the coordinator; NOT reproduced yet. Independent of F2; likely live on prod. W4 Task 6; recommended to ship alone first, plus an upstream-master PR.
- `metadata_account_list` stops at the first key of 64+ bytes (`metadata.c:794-797`, `break`) — a 26+ char profile name hides every later row from attach loads, profile LIST and the child-profile delete check. W4 Task 3.
- `METADATA CLEAR` / bouncer deauth wipe PERSISTENCE rows too (`metadata_account_clear`); with sync the wipe reaches every fork server. Separate small fix proposed (not in W4).
- `ms_kick` not storing already loses every KICK arriving at F1 from L (X3's included) on prod today. W5 Task 3.
- Redaction catch-up: after 8 truncated rounds the watermark is set to the round's start time (`m_chathistory.c:4465`), skipping rows never fetched; `complete_redact_fed` leaves the client msgid override armed (`:5386`) and lacks the type check, unauthenticated-mask path and idempotence. W5 Tasks 4-5.
- `,C` segment ends at the next comma (`parse.c:1851`): client tag values containing a comma are cut on receipt. Sent to W1.
- REDACT in a +P channel answers UNKNOWN_MSGID on every storage server (pre-existing). Not in any plan yet.
