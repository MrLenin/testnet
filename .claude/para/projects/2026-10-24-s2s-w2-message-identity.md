# S2S Message Identity (W2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every event that crosses the F1↔F2 link keeps the one msgid and time its origin minted, and no peer clock can push F1's stamps arbitrarily far ahead.

**Architecture:** S2S tag overrides become scoped to the event that armed them (the channel senders consume them; every parsed line resets them). The precedence in `format_s2s_tags_with_client` flips: an armed override (a local mint) wins, and a link's saved tags are consulted only while that link's line is being handled — known from an inbound-link marker that `packet.c` sets around `parse_server`. PM relays and alias forwards carry `@A` like local PMs do; a legacy-origin QUIT is minted once into its link's stash. The HLC refuses a remote reading more than `HLC_MAX_FORWARD_MS` ahead and tells opers.

**Tech Stack:** C (Nefarious ircd), CMocka, Vitest bed tests, Docker bed via `scripts/dc.sh`.

**Spec:** `.claude/para/projects/s2s-second-fork-server-audit-2026-10.md` (items 0.4a-d, 0.6), sequenced by `.claude/para/projects/2026-10-24-s2s-fix-roadmap.md`.

**Branch:** continues on W1's branch `fix/s2s-w1-wire-hygiene` in W1's worktree `$WT` (coordinator 2026-10-24; supersedes the roadmap's `fix/s2s-w2-msgid`). Start after W1's last task. Line numbers are @`4d5a935`; W1 shifts some of them in `send.c`, `packet.c`, `m_tagmsg.c` — re-anchor by the named function.

**Consumes from W1** (`2026-10-24-s2s-w1-wire-hygiene.md`):
- Task 1: the channel senders' buffer set and selection rule — `serv_mb` / `serv_mb_v3` (tagged), `serv_mb_alias` / `serv_mb_alias_v3`, `serv_mb_legacy` (untagged, chosen when `!IsIRCv3Aware(cli_from(member))`), service forward chosen by `cli_from(service)`; and the test helpers `SLOT`, `LEAF_NAME`, `connectClient`, `connectSlotClient`, `createIrcOper`, `parsedServerLines`.
- Task 6: `void sendcmdto_set_s2s_client_tags(const char *client_tags)` (pointer override consumed by `sendcmdto_serv_butone_v3`).
- Task 8: `sendcmdto_legacy_serv_butone` never tags and clears every S2S override.
- Task 2's edit to `packet.c` (`server_dopacket`), which this plan edits again.

## Global Constraints

- **Base and branches (user 2026-10-24):** one branch off `upstream/ircv3.2-upgrade` @ `4d5a935` in a scratchpad worktree (here: W1's). No hardening twin. Ship = rebase onto the current `upstream/ircv3.2-upgrade`, re-test, fast-forward push to evilnet only (`git push upstream fix/s2s-w1-wire-hygiene:ircv3.2-upgrade`), only on the user's go. Bed = `git -C /home/ibutsu/testnet/nefarious checkout --detach <sha>` at the commit under test, then rebuild both images.
- **Read first:** `.claude/skills/nefarious-codebase`, `p10-protocol`, `test-writing`; any change to `bounce_*`/BS/BX also `bouncer-architecture` and a bouncer-analyst pass.
- **Legacy peers never receive a token or tag they do not understand** — decide by `IsIRCv3Aware(<next hop>)`.
- **One event = one msgid and one time** across stored rows, live `@time`, presence and every relay path.
- **Per-user S2S state is addressed by account when authenticated, else session id** — never nick, never numeric.
- **Version skew is standing.** Each wire change is classed **SKEW-SAFE** / **RECEIVER-FIRST** / **CAPABILITY-GATED**; the class goes in the commit message.
- **TDD:** failing test first; CMocka for self-contained C logic; Vitest from `tests/`, one file at a time (`IRC_HOST=localhost timeout 400 npm test -- src/<path>`), never the full suite, never two runs at once.
- **Bed = the prod graph:** hub `nefarious` (port 6667) = F1; leaf `nefarious2` (port 6668) = F2; stock slot `nefarious-upstream` (port 6671) = L; X3 behind the slot. Rebuild BOTH fork images for any cross-server change and confirm both binaries (`docker exec <c> readlink /home/nefarious/bin/ircd`); after a hub restart, oper `CONNECT upstream.fractalrealities.net` and `CONNECT leaf.fractalrealities.net`. All containers share one clock (0.6 is CMocka-only).
- **Commits:** local commits per task, named files only, never `data/` confs; C on the branch, tests in `/home/ibutsu/testnet` (local, unpushed). Last body line `Skew: <CLASS>`, then the session's `Co-Authored-By` trailer.

**Bed cadence** (same as W1): the bed runs only commits — make the task's C commit, point the bed at it, rebuild both images, run; amend and rebuild while red. "Rebuild both images; run" below means that sequence.

## Review Focus

1. **An override armed outside any parsed line** (timer or callback: hold expiry, burst-gate release, Keycloak callbacks) is not covered by the per-line reset. Pinned by Task 1's audit step (every arming site listed with its consuming send).
2. **A remote user leaving by KILL, collision or SQUIT** (not its own QUIT line) must not borrow its link's stash (`s_misc.c:508-523`). Pinned by Task 4: the mint happens only in `ms_quit`, and its test checks a KILL leaves no shared id with an earlier line.
3. **Burst lines for users of other links** must not carry those links' stashes. Pinned by the Task 2 gate (stash only for the inbound link) and its burst case.
4. **A peer clock exactly at the bound, the feature at 0, a remote behind us, a corrupt far-future time.** Pinned by Task 5's CMocka cases.
5. **A message the hub relays while handling a different link's line** (bouncer convergence on F2's EB, a federation reply) gets a fresh mint, never the other link's stash. Pinned by Task 2's gate unit (the alias case) and its TAGMSG case.

---

### Task 1: Overrides end with their event (audit 0.4b)

**Files:**
- Modify: `$WT/ircd/send.c` — `sendcmdto_channel_butone` (tagged-buffer build, `:2926-2944` @4d5a935) and `sendcmdto_channel_butone_with_client_tags` (`:3100-3141`): consume overrides; new `s2s_mint_link_event`, `sendcmdto_reset_s2s_overrides` next to `sendcmdto_set_s2s_tags` (`:214-224`); `$WT/include/send.h:87-91`
- Modify: `$WT/ircd/packet.c:95` (`server_dopacket`), `:186` (`connect_dopacket`), `:222` (`client_dopacket`) — reset after each parse
- Modify (mint sites → `s2s_mint_link_event`): `$WT/ircd/ircd_relay.c:862-863`, `:953-954`, `:1652-1654`, `:1762-1764`; `$WT/ircd/m_tagmsg.c:439-440`, `:471-472`
- Test: `tests/src/ircv3/s2s-msgid-override-scope.test.ts`

**Interfaces:**
- Consumes: W1 Task 1 buffers and helpers; W1 Task 6 client-tags override.
- Produces:
  - `void s2s_mint_link_event(struct Client *link);` — `generate_msgid(cli_s2s_msgid(link), S2S_MSGID_BUFSIZE)`, then `cli_s2s_time_ms(link) = hlc_global()->physical_ms` (the msgid's mint time). Used by Task 4.
  - `void sendcmdto_reset_s2s_overrides(void);` — clears `s2s_cptr_override`, `s2s_msgid_override`, `s2s_time_override`, `s2s_sessid_override`, `s2s_raw_tags`, `s2s_want_tags`, `s2s_alias_source`, and W1's client-tags override and W1's `,M` override `s2s_ml_override` (W1 Task 5, added after this plan was written — W1 final review 2026-10-25). Also note (W1 final review): W1 routes multiline lines and DM TAGMSG through `sendcmdto_one_tags_with_client`, which takes `tag_cptr = s2s_cptr_override`, so Task 2's precedence fix is what keeps a leftover override from giving a multiline batch another event's msgid — W1 must not reach a fork-to-fork link without this plan. Client-facing overrides (`client_msgid_override`, `client_time_override`, `fwd_batch_id_override`) are untouched.
  - Both channel senders clear `s2s_msgid_override` and `s2s_time_override` once their tagged prefix is built (or tags are off), like the `serv_butone` family (`send.c:1827-1829`). `_with_client_tags` formats once: the `,C` prefix via `format_s2s_tags_with_client`, and the plain prefix is that string cut before its `,C` segment (search from offset 23, after `@A`+7+14; `,S` data is base64url and has no comma) plus a space — so both buffers carry one msgid and one `,S`.

Why: `relay_channel_message` arms the override (`ircd_relay.c:598`) and the channel senders never clear it, so the next server-bound `sendcmdto_one` (`send.c:1348-1359`; any token, e.g. a QUIT relay at `s_misc.c:1044-1045`, even a PING) carries that message's msgid and time; and an L-origin message, minted into the link stash with no time, takes the stale override's time (`send.c:570-575`). `_with_client_tags` formats twice, so with no override its two buffers get two different minted msgids, and the first call eats the `,S` hint.

- [ ] **Step 1: Write the failing tests**

```ts
it('a QUIT relayed right after a channel message carries its own msgid', async () => {
  // hub A, hub B, leaf observer O (message-tags) all in chan, settle 1000 ms
  a.send(`PRIVMSG ${chan} :before quit`);
  const x = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'before quit', 5000);
  b.send('QUIT :bye');
  const q = await o.waitForParsedLine(m => m.command === 'QUIT' && m.source?.nick === b.nick, 5000);
  expect(q.tags.msgid).not.toBe(x.tags.msgid);
});
it("a legacy user's channel message reaches the leaf with its own time", async () => {
  // hub A, slot L (connectSlotClient), leaf observer O (message-tags, server-time) in chan
  a.send(`PRIVMSG ${chan} :hub first`);
  const h = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'hub first', 5000);
  await sleep(1500);
  const sentAt = Date.now(); l.send(`PRIVMSG ${chan} :slot second`);
  const s = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'slot second', 5000);
  expect(s.tags.msgid).not.toBe(h.tags.msgid);
  expect(Math.abs(Date.parse(s.tags.time) - sentAt)).toBeLessThan(1000);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd /home/ibutsu/testnet/tests && IRC_HOST=localhost timeout 400 npm test -- src/ircv3/s2s-msgid-override-scope.test.ts`
Expected: FAIL — case 1 `expected '<id>' not to be '<id>'`; case 2 the time is ~1.5 s early (the hub message's time). If case 2 passes on the old image, rerun once: a server PING may have consumed the leaked override first.

- [ ] **Step 3: Audit the arming sites** — `grep -n "sendcmdto_set_s2s_tags\|sendcmdto_want_s2s_tags\|sendcmdto_set_s2s_sessid\|sendcmdto_set_s2s_raw_tags\|sendcmdto_set_alias_source\|sendcmdto_set_s2s_cptr\|sendcmdto_set_s2s_client_tags" $WT/ircd/*.c`; for each, confirm the consuming send runs in the same call (not after the handler returns). Expected: all do. List any exception in the commit body; it is outside the reset and needs its own consume.
- [ ] **Step 4: Implement** the two functions, the consumption in both channel senders, the single format in `_with_client_tags`, the six mint sites, and `sendcmdto_reset_s2s_overrides()` after each of the three parse calls in `packet.c`.
- [ ] **Step 5: Rebuild both images; run Step 2's command and `src/ircv3/s2s-msgid-override-leak.test.ts`.** Expected: both PASS.
- [ ] **Step 6: Commit** — `ircd/send.c include/send.h ircd/packet.c ircd/ircd_relay.c ircd/m_tagmsg.c`, "send: S2S tag overrides end with their event (audit 0.4b)", `Skew: SKEW-SAFE`; test in testnet.

---

### Task 2: A link's saved tags count only while its line is handled; a local mint wins (audit 0.4a)

**Files:**
- Modify: `$WT/ircd/send.c:529-607` (`format_s2s_tags_with_client` precedence), new marker next to the overrides (`:131-144`); `$WT/include/send.h`
- Modify: `$WT/ircd/packet.c:95` (set/clear the marker around `parse_server`)
- Modify: `$WT/ircd/s_misc.c:1044` (QUIT relay of a local victim)
- Modify: `$WT/ircd/ircd_reply.c:135-144` (`reply_tags` remote branch)
- Test: `tests/src/ircv3/s2s-msgid-alias-split.test.ts`

**Interfaces:**
- Consumes: Task 1 (`sendcmdto_reset_s2s_overrides`, consumption — without it an unconsumed override would now win over a link's stash, which is why Task 1 comes first); W1 Task 1 helpers; `createSaslBouncerClient`, `bouncerEnableHold`, `bouncerDisableHold`, `getTestAccount`, `releaseTestAccount`.
- Produces:
  - `void sendcmdto_set_inbound_link(struct Client *link);` and `struct Client *sendcmdto_inbound_link(void);` — `packet.c` sets the link right before `parse_server` and `NULL` right after (both return paths). NULL outside server-line handling (client lines, timers, callbacks).
  - Precedence in `format_s2s_tags_with_client`, msgid and time always from the same source: (1) an armed override (`s2s_msgid_override` with `s2s_time_override`); (2) the stash of `cptr` only if `cptr && cli_from(cptr) == sendcmdto_inbound_link()`; (3) a fresh mint (time read after the mint). A source with time 0 falls back to `hlc_global()->physical_ms`. The `,S` hint: the stash under the same gate, else the sessid override.
  - `s_misc.c:1044`: for a local victim, arm `sendcmdto_set_s2s_tags(cli_s2s_time_ms(victim), cli_s2s_msgid(victim))` per downlink iteration (its exit pre-stamp, `:1019`); a remote victim keeps `sendcmdto_set_s2s_cptr(victim)` (its link is the inbound one on its own QUIT line).
  - `reply_tags` remote branch: tag only when `cli_from(to) == sendcmdto_inbound_link()` (correlation with the line being answered).

Why the marker: the stash is cleared only when the next line from that link is parsed (`parse.c:1781-1785`), so outside that line it holds whatever the link sent last. With the primary P on F2 and alias A on F1, `relay_channel_message` mints and arms the override, swaps `from` to P, and the channel sender passes `cptr = cli_from(P)` = the F2 link, whose stale stash today beats the override (`send.c:561-575`) — the same in every `serv_butone` variant (`:1812`, `:1982`, `:2143`). Since `cli_connect()` of a remote client is its link's connection, gating on `cli_from(cptr)` covers both a link and a remote user passed as `cptr`.

- [ ] **Step 1: Write the failing test**

```ts
it("an alias's channel message and TAGMSG carry the hub's own msgid, not the leaf's previous one", async () => {
  const caps = ['message-tags', 'echo-message'];
  const p = await createSaslBouncerClient(acc.account, acc.password, { host: SECONDARY_SERVER.host, port: SECONDARY_SERVER.port, extraCaps: caps });
  await bouncerEnableHold(p.client); p.client.send(`JOIN ${chan}`); await p.client.waitForJoin(chan);
  const o = await connectClient(SECONDARY_SERVER, 'a4o', ['message-tags']); o.send(`JOIN ${chan}`); await o.waitForJoin(chan);
  const a = await createSaslBouncerClient(acc.account, acc.password, { extraCaps: caps });   // hub: attaches as alias
  await sleep(1500);
  p.client.send(`PRIVMSG ${chan} :one`);
  const one = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'one', 5000);
  await sleep(300);
  a.client.send(`PRIVMSG ${chan} :two`);
  const echo = await a.client.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'two', 5000);
  const two = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'two', 5000);
  expect(two.tags.msgid).not.toBe(one.tags.msgid);
  expect(two.tags.msgid).toBe(echo.tags.msgid);
  p.client.send(`PRIVMSG ${chan} :three`);                                                  // serv_butone_v3 path
  const three = await o.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'three', 5000);
  await sleep(300);
  a.client.send(`@+draft/react=x TAGMSG ${chan}`);
  const tm = await o.waitForParsedLine(m => m.command === 'TAGMSG' && m.params[0] === chan, 5000);
  expect(tm.tags.msgid).not.toBe(three.tags.msgid);
}, 90000);
```

(cleanup: `bouncerDisableHold`, release the pool account.)

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-msgid-alias-split.test.ts`. Expected: FAIL — `expected '<msgid of one>' not to be '<msgid of one>'`.
- [ ] **Step 3: Implement** the marker, the precedence, the `s_misc.c` per-iteration arm and the `reply_tags` gate.
- [ ] **Step 4: Rebuild both images; run this file, then Task 1's file, `s2s-msgid-override-leak.test.ts`, `chathistory-intrinsic-msgid.test.ts`, `chathistory-multichannel-msgid.test.ts` (one at a time).** Expected: all PASS.
- [ ] **Step 5: Commit** — `ircd/send.c include/send.h ircd/packet.c ircd/s_misc.c ircd/ircd_reply.c`, "send: a link's saved tags count only while its line is handled; a local mint wins (audit 0.4a)", `Skew: SKEW-SAFE`; test in testnet.

---

### Task 3: PM relays and alias forwards carry the event's `@A` (audit 0.4c) — bouncer-analyst pass

> **Bouncer-analyst review 2026-10-24: CHANGE (folded into this task).** (1) `sendcmdto_one_tags_with_client` consumes the overrides (`send.c:1587-1592`), so arm `sendcmdto_set_s2s_tags` INSIDE the loop, once per remote alias; skip arming when the msgid is empty (`FEAT_MSGID` off). (2) Local aliases break one-time-per-message today: `server_relay_private_message` clears the client event (`ircd_relay.c:1702`) before the forward (`:1706`), so a local alias gets a `gettimeofday` `@time` and loses the client tags the primary got — in the local branch arm `sendcmdto_set_client_event(msgid, event_ms)`, send through `sendcmdto_one_tags_with_client`'s local path, then clear. (3) **Duplicate PM to an alias** (strong code read): every hop forwards to every alias in its replica, including aliases the target's own server also serves — shape 1: a hub/slot/X3 sender PMs a session whose primary and alias are both on the leaf; shape 2: a leaf alias of a hub primary PMs a hub target with a leaf alias. Fix in the same signature change: add `struct Client *inbound` (the link the PM arrived on, NULL when local) and skip a remote alias when `cli_from(alias) == inbound`, or when `!MyConnect(target) && cli_from(alias) == cli_from(target)`. Tests: both shapes, the alias receives exactly one copy. (4) In the local relay path drop `sendcmdto_set_s2s_cptr(cli_from(sptr))` (it points at the local client). (5) Register: BX E echoes carry the msgid but not the time.

**Files:**
- Modify: `$WT/ircd/ircd_relay.c:1692-1700` (`server_relay_private_message` send), `:1814-1823` (`server_relay_private_notice` send), `:1350-1352` and `:1563-1564` (`relay_private_message`/`_notice`: also arm for alias senders), callers `:1361`, `:1572`, `:1706`, `:1830`
- Modify: `$WT/ircd/bouncer_session.c:6991-7012` (`bounce_forward_pm_to_aliases`), `$WT/include/bouncer_session.h:857-859`
- Test: `tests/src/ircv3/s2s-msgid-pm-relay.test.ts`

**Interfaces:**
- Consumes: Task 2 precedence; `sendcmdto_one_tags_with_client(from, cmd, tok, to, ext_msgid, client_tags, pattern, …)` (`send.c:1516`; tags toward an aware server, bare toward a legacy one, consumes overrides).
- Produces: `void bounce_forward_pm_to_aliases(struct Client *from, struct Client *target, struct Client *inbound, const char *cmd, const char *tok, const char *text, const char *msgid, uint64_t event_ms, const char *client_tags);` (`inbound` per the review note above) — for a remote alias: `sendcmdto_set_s2s_tags(event_ms, msgid)` then `sendcmdto_one_tags_with_client(from, cmd, tok, alias, msgid, client_tags, "%C :%s", alias, text)`; a local alias keeps `sendcmdto_one_tags_ext`. Callers pass `history_parse_ms(pm_timestamp)` and their client tags.

Rules: in both `server_relay_*` functions, a remote `acptr` gets `sendcmdto_set_s2s_tags(history_parse_ms(pm_timestamp), pm_msgid)` + `sendcmdto_one_tags_with_client(send_from, …, pm_msgid, client_tags, …)` (today `sendcmdto_one_tags_ext` builds client-only tags, so a server gets none and mints its own, `ircd_relay.c:1652-1676`; it also leaves the `s2s_cptr_override` from `:1697`/`:1820` unconsumed). In `relay_private_message`/`_notice` drop the `from == sptr` condition on arming (an alias sender with a remote primary sends a fresh mint today; latent on a 2-fork bed — it needs a third direction — so no bed test).

- [ ] **Step 1: Write the failing tests**

```ts
it('a PM from the slot to a session with its primary on the leaf and an alias on the hub has one msgid on both', async () => {
  // primary p on the leaf (+hold), alias a on the hub, both with message-tags; slot client l
  l.send(`PRIVMSG ${p.nick} :pm one`);
  const onP = await p.client.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'pm one', 5000);
  const onA = await a.client.waitForParsedLine(m => m.command === 'PRIVMSG' && m.params[1] === 'pm one', 5000);
  expect(onA.tags.msgid).toBe(onP.tags.msgid);
});
it('a PM from the slot to a session with its primary on the hub and an alias on the leaf has one msgid on both', async () => { /* same, sides swapped */ });
it("a hub user's PM to a hub primary with a leaf alias has one msgid on both", async () => { /* sender: connectClient(PRIMARY_SERVER) */ });
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-msgid-pm-relay.test.ts`. Expected: FAIL in all three — `expected '<leaf-minted>' to be '<hub-minted>'`.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Rebuild both images; run this file and `src/ircv3/bouncer-cross-server-promote.test.ts`.** Expected: PASS.
- [ ] **Step 5: bouncer-analyst pass** on the `bounce_forward_pm_to_aliases` diff (invariant #10: a remote alias's server is always IRCv3-aware; the fake-direction drop when the sender's link equals the alias's link is unchanged).
- [ ] **Step 6: Commit** — `ircd/ircd_relay.c ircd/bouncer_session.c include/bouncer_session.h`, "relay: PM relays and alias forwards carry the event's msgid and time (audit 0.4c)", `Skew: SKEW-SAFE` (fork receivers already take a PM's msgid from its tag, `ircd_relay.c:1652-1666`); test in testnet.

---

### Task 4: A legacy-origin QUIT is minted once (audit 0.4d)

**Files:**
- Modify: `$WT/ircd/m_quit.c:211-231` (`ms_quit`)
- Test: `tests/src/ircv3/s2s-msgid-legacy-quit.test.ts`

**Interfaces:**
- Consumes: Task 1 `s2s_mint_link_event`; Task 2 gate (the relay reads the inbound link's stash).
- Produces: in `ms_quit`, when `FEAT_P10_MESSAGE_TAGS` is on and `cli_s2s_msgid(cptr)` is empty, `s2s_mint_link_event(cptr)` before `exit_arm_s2s_event(...)`, so the relay to F2 (`s_misc.c:1023-1048`) and the local broadcast and rows (`:508-523`) share one id and time. Only `ms_quit` mints: a KILL, collision or SQUIT exit keeps `exit_armed_msgid` empty and mints locally, as today.

- [ ] **Step 1: Write the failing test**

```ts
it("a slot user's QUIT carries one msgid on the hub and on the leaf", async () => {
  // slot client l, hub observer h, leaf observer o (both message-tags) in chan
  l.send('QUIT :legacy bye');
  const onH = await h.waitForParsedLine(m => m.command === 'QUIT' && m.source?.nick === l.nick, 5000);
  const onO = await o.waitForParsedLine(m => m.command === 'QUIT' && m.source?.nick === l.nick, 5000);
  expect(onO.tags.msgid).toBe(onH.tags.msgid);
});
it("a KILLed slot user's exit does not reuse the id of that user's last line", async () => {
  // slot client l2 in chan says something, hub oper KILLs l2; o's QUIT msgid != the msgid o saw on l2's line
});
```

- [ ] **Step 2: Run to verify it fails** — Expected: case 1 FAIL `expected '<leaf id>' to be '<hub id>'`; case 2 PASS (guard).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Rebuild both images; run.** Expected: PASS.
- [ ] **Step 5: Commit** — `ircd/m_quit.c`, "quit: a legacy-origin QUIT is minted once (audit 0.4d)", `Skew: SKEW-SAFE`; test in testnet.

---

### Task 5: The HLC refuses a peer clock beyond `HLC_MAX_FORWARD_MS` (audit 0.6)

**Files:**
- Modify: `$WT/ircd/crdt_hlc.c:52-85`, `:123-126`; `$WT/include/crdt_hlc.h:36-41`, `:74-75`
- Modify: `$WT/ircd/parse.c:1889-1906` (caller + oper notice)
- Modify: `$WT/include/ircd_features.h:448` and `$WT/ircd/ircd_features.c:1427` (new entry right after `AWAY_STAR_MSG` in both, same order)
- Create: `$WT/ircd/test/crdt_hlc_cmocka.c`; Modify: `$WT/ircd/test/Makefile.in` (`CMOCKA_TESTPROGS`, the source list, rule `CRDT_HLC_CMOCKA_OBJS = crdt_hlc_cmocka.o test_stub.o ../crdt_hlc.o`)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `struct HLC hlc_receive_bounded(struct HLC *local, const struct HLC *remote, uint64_t now_ms, uint64_t max_forward_ms, int *rejected);` — pure. If `max_forward_ms > 0` and `remote->physical_ms > now_ms + max_forward_ms`: set `*rejected = 1` and advance `local` exactly as a local event at `now_ms` (`now > physical` → physical = now, logical 0; else logical+1, with the existing overflow wrap). Otherwise `*rejected = 0` and run today's receive algorithm with `now_ms`. `rejected` may be NULL.
  - `struct HLC hlc_receive(struct HLC *local, const struct HLC *remote)` = `hlc_receive_bounded(local, remote, hlc_wall_clock_ms(), 0, NULL)` (unchanged behaviour).
  - `int hlc_global_receive(const struct HLC *remote, uint64_t max_forward_ms, uint64_t *ahead_ms);` — returns 1 when refused, `*ahead_ms = remote - now`.
  - Feature `HLC_MAX_FORWARD_MS`: `F_I(HLC_MAX_FORWARD_MS, 0, 60000, 0)`; 0 = unbounded.
  - `parse.c`: on refusal, `sendto_opmask_butone_ratelimited(0, SNO_NETWORK, &hlc_refuse_rate, "Clock of %s is %llu ms ahead of ours (HLC_MAX_FORWARD_MS %d); its time was not adopted", cli_name(cptr), (unsigned long long)ahead, feature_int(FEAT_HLC_MAX_FORWARD_MS))` (static `time_t hlc_refuse_rate`; one notice per 30 s).

**Decision: refuse the reading, do not clamp it — DECIDED (user, 2026-10-24); the event keeps its origin time on every server.** `hlc_receive` exists only to keep local stamps at or after the remote readings it has seen (`crdt_hlc.c:52-85`). A clamp to `now + max` would still drag every local msgid time field, row, `@time` and presence stamp up to 60 s ahead for as long as a faulty peer keeps talking; refusing keeps F1 on its own clock. Beyond the bound causality is lost either way (a local reply sorts before the faulty peer's message under a clamp too). The event itself keeps the origin's time and msgid on every server (rows on F1 store F2's `@A` time; the msgid embeds it) — rewriting it would break one-event-one-time; that residue is the user's call (see report).

- [ ] **Step 1: Write the failing CMocka suite**

```c
static void test_within_bound_adopts(void **s) {      /* local {1000,0,1}, remote {31000,5,2}, now 1000, max 60000 */
  int rej = -1; struct HLC r = hlc_receive_bounded(&local, &remote, 1000, 60000, &rej);
  assert_int_equal(0, rej); assert_true(r.physical_ms == 31000); assert_int_equal(6, r.logical); }
static void test_at_bound_adopts(void **s)            { /* remote 61000 -> rej 0, physical 61000 */ }
static void test_beyond_bound_refuses(void **s)       { /* remote 61001 -> rej 1, physical 1000, logical 1 */ }
static void test_beyond_bound_wall_moved(void **s)    { /* local {900,7}, remote 99999999, now 1000 -> rej 1, physical 1000, logical 0 */ }
static void test_zero_is_unbounded(void **s)          { /* max 0, remote 10^12 -> rej 0, physical 10^12 */ }
static void test_remote_behind_unchanged(void **s)    { /* local {5000,3}, remote {1000,9}, now 1000 -> rej 0, physical 5000, logical 4 */ }
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd $WT && ./config.status >/dev/null && make -C ircd >/dev/null; make -C ircd/test crdt_hlc_cmocka && ircd/test/crdt_hlc_cmocka`
Expected: build FAIL — `implicit declaration of function 'hlc_receive_bounded'`.

- [ ] **Step 3: Implement** the functions, the feature, the `parse.c` call (`hlc_global_receive(&remote_hlc, feature_int(FEAT_HLC_MAX_FORWARD_MS), &ahead)`) and the notice.
- [ ] **Step 4: Verify** — the CMocka command prints `[  PASSED  ] 6 test(s).`; rebuild both images (the Dockerfile runs `make cmocka && make test-cmocka`, so the image build is the gate) and run `src/ircv3/chathistory-intrinsic-msgid.test.ts` as a smoke check (shared clock: no refusal expected). Expected: PASS.
- [ ] **Step 5: Commit** — `ircd/crdt_hlc.c include/crdt_hlc.h ircd/parse.c include/ircd_features.h ircd/ircd_features.c ircd/test/crdt_hlc_cmocka.c ircd/test/Makefile.in`, "hlc: refuse a peer clock more than HLC_MAX_FORWARD_MS ahead (audit 0.6)", `Skew: SKEW-SAFE (receiver-local)`. Add `HLC_MAX_FORWARD_MS` to the W6 config table note ("same on F1 and F2; NTP on both").
