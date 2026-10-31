# W5 History Federation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A server that did not originate a channel event still answers history for it completely and correctly: client-only tags survive relay and federation, remote KICKs are stored, REDACT works when the row is only on a peer, redaction catch-up is quiet and honest, presence sync has no ceiling, pages over windows this server never received are filled from peers, and TARGETS lists exactly the requester's newest targets.

**Architecture:** Receiver-local fixes first (store tags and KICKs, redaction apply rules). Then the federation surface: tags on federated rows in the `,C` segment, a `U` flag on `CH E`, paced presence sync. Then (D2 decided: B) a per-channel coverage record (when this server could receive the channel's traffic) replaces the short-page trigger for channels. Last (Task 11, added 2026-10-25), TARGETS looks up the requester's own channels and PM pairs (a new per-identity pair index) instead of walking every target on the server, and decides federation with the coverage record.

**Tech Stack:** C (Nefarious IRCd, RocksDB through `db_*`), CMocka (`ircd/test`), Vitest bed tests (`tests/src/ircv3`).

**Spec:** `.claude/para/projects/s2s-second-fork-server-audit-2026-10.md` items 1.6 and Tier 2 (federation latency, redaction catch-up, presence cap, webpush). Roadmap: `.claude/para/projects/2026-10-24-s2s-fix-roadmap.md`.

---

## D2 options: no-member gaps — DECIDED 2026-10-24 (user): B, coverage windows

**What the code does @4d5a935:**
- **Receiving.** P10 sends a channel PRIVMSG/NOTICE/TAGMSG/ML only toward links with members behind them. JOIN/PART/MODE/TOPIC/KICK/REDACT reach every server.
- **Storing.** Only single-line PRIVMSG/NOTICE have the local-interest gate (`ircd_relay.c:205-229`: a local member or an alias membership, else "hub just relaying"). TAGMSG (`m_tagmsg.c:134`), remote multiline (`m_batch.c:2607-2655`), events (`channel.c:94`) and REDACT rows store whenever they arrive. So in a window where the server had no local member it holds the event rows but none of the messages.
- **Federating.** `should_federate` (`m_chathistory.c:1651`) fires on a short page. `split_check` (`:1634`) also forces it when the page's span overlaps a **known absence**. A known absence is a storage server's own link absence, [SQUIT, relink), kept per peer in `absences[]` (`:1497-1582`). It does not track membership. So there is no contradiction in the audit: short pages federate (and happen to fill gaps), and full pages federate only across a peer's netsplit. A full page whose span includes a window when this server had no member returns the event rows plus the other messages and silently skips the gap. Event rows make such pages fill up sooner.
- **This server's own downtime** is not recorded anywhere on itself, so it is the same kind of gap.

| | A. Store and route everywhere | **B. Coverage windows, federate on overlap** | C. Leave as is |
|---|---|---|---|
| Change | Drop the local-interest gate, and add a routing rule so F1 forwards every channel's traffic to fork storage peers without members (new SERVER flag) | Per channel, persist the intervals during which this server received the channel's traffic (≥1 local member or alias, server up). A page whose span is not inside one of them federates even when full. | none |
| Cost | Wire and routing change (CAPABILITY-GATED). F2 receives and stores all fork-relayed traffic (≈2× link and storage). F1 stores everything it relays. | ≈350 lines, one new column family (≤1 KB per channel, written only when the first member arrives or the last leaves), one `db_get` per page. Fewer federations than today on busy channels. SKEW-SAFE. | 0 |
| Still missing | Traffic among L users only (L routes to members). Each server's own downtime. | Traffic no fork server received (L-only windows). That is unrecoverable under any option. | Everything below |
| Strict presence | Correct for what it stores | Correct: the responder walks with the requester's replicated account presence (`P<yxx>`), and the origin post-filters with its own | The gap is hidden only from requesters who were absent everywhere. It shows to an account present through **another server** (F2, or L today on prod), which is the multi-device case the audit calls normal |
| +H / non-strict | Correct for what it stores | Correct (no filter; every peer's rows merge) | Gap visible to every reader (+H) or every member (STRICT_PRESENCE off on either server) |

**Recommendation: B.** It is the only option that also covers a server's own downtime, it changes nothing on the wire, and it makes the Tier-2 latency fix free. Under B a short page over a covered span is already complete, so the short-page trigger is dropped for channel targets. The 5 s wait and the 64 slots are then spent only on uncovered spans; PM targets keep the short-page rule. Under A or C the short-page trigger has to stay (it is the only gap filler), and latency needs a separate task. Tasks 8-9 implement B and are **D2 decided: B**.

## Other decisions for the user

- **D-W (webpush during a split): recommend keep.** At the split the remote alias clients exit and `bounce_alias_untrack` drops them from the roster. On the primary's side the primary alone decides, so a PM sent from that side pushes. The device that is active on the far side cannot receive that PM live (it is split away), so the push is its only delivery. Recommendation: pin this behaviour with a test and a comment (Task 10). The alternative is to remember split-lost aliases' last state and suppress; that drops the only notice. Task 10 is D-W decided: keep today's behaviour.
- **DECIDED (user, 2026-10-24): the live REDACT path stops storing orphan rows.** `REDACT` reaches every fork server, so `ms_redact` → `redact_apply_row` stores a REDACT row for a message the server never stored, on every server, for every channel, including +P channels. Task 5 stores the row only when the parent row is local, and live delivery to local members is unchanged (ruling [[redact-repeat-idempotent]]). Override if wrong.
- **DECIDED (user, 2026-10-25): TARGETS never lists a +H channel the requester is not in.** Today `check_history_access` lets anyone read a +H channel, so TARGETS lists every active +H channel on the server to every user. +H still opens the channel's history to non-members on the row subcommands; only the TARGETS listing changes (Task 11).
- **Every CH subcommand added after Task 6 is CAPABILITY-GATED** (follows from the decided skew policy D4) (sent only to peers with a SERVER flag for it). This supersedes the older "no capability negotiation for CH" note ([[project_chathistory_s2s_tag_migration]]) under D4.
- **Coordination with W1:** Task 2 needs W1's audit-1.4 reader (tag region beyond 512 bytes), and the `,C` segment must run to the end of the tag region. Today `parse.c:1846-1858` ends it at the next `,`, which cuts any client tag value that contains a comma.

## Global Constraints

- **Base and branches ([[fork-branch-workflow]], user 2026-10-24):** one branch per workstream off `upstream/ircv3.2-upgrade` @ `4d5a935`, in its own worktree under the session scratchpad. No hardening twin (`ircv3.2-hardening` is deleted). Ship = rebase onto the current `upstream/ircv3.2-upgrade`, re-test, fast-forward push to evilnet only. Bed = detached HEAD at the commit under test (a throwaway detached merge when several workstreams are tested together).
- **Read first:** `.claude/skills/nefarious-codebase`, `p10-protocol`, `test-writing`; any change to `bounce_*`/BS/BX also `bouncer-architecture` (hard invariants) and gets a bouncer-analyst pass.
- **Legacy peers never receive a token or tag they do not understand** — decide by `IsIRCv3Aware(<next hop>)` (`cli_from(target)`), never by "legacy drops it".
- **One event = one msgid and one time** across stored rows, live `@time`, presence and every relay path ([[single-msgid]], [[one-time-per-message]]).
- **Per-user S2S state is addressed by account when authenticated, else session id** — never nick, never numeric.
- **Version skew is standing.** Every task that changes the wire is classed **SKEW-SAFE**, **RECEIVER-FIRST** or **CAPABILITY-GATED**; the class goes in the commit message (D4).
- **TDD:** the failing test first. CMocka for self-contained C logic; Vitest bed tests run from `tests/` one file at a time (`IRC_HOST=localhost npm test -- src/<path>`), never the full suite, never two runs at once.
- **Bed = the prod graph:** hub `nefarious` (`testnet`, Bj, port 6667) = F1; leaf `nefarious2` (port 6668) = F2; stock slot `nefarious-upstream` (port 6671) = L; X3 behind the slot. Rebuild BOTH fork images for any cross-server change and confirm each container runs the new binary. After a hub restart, oper `CONNECT upstream.fractalrealities.net` and `CONNECT leaf.fractalrealities.net`.
- **Commits/pushes:** local commits per task (D5); stage named files only, never `data/` confs; push only on the user's go.
- **This plan:** branch `fix/s2s-w5-history`, created after W1 and W2 are on `upstream/ircv3.2-upgrade` (roadmap order). Line numbers are @4d5a935; re-locate them by the function names given. Code commits go in the worktree; tests and docs go in the testnet repo (`/home/ibutsu/testnet`), each a separate commit with the same skew line. Budget `timeout 400` for one bed file (cleanup stall). CRDT bed nodes advertise storage, and federation to them can take the full 5 s, so the helpers below wait 12 s.

**Rebuild step (referenced as "Rebuild"):**
```bash
git -C /home/ibutsu/testnet/nefarious checkout --detach <task-commit-sha>
cd /home/ibutsu/testnet && scripts/dc.sh -l build nefarious nefarious2 && scripts/dc.sh -l up -d nefarious nefarious2
docker exec nefarious readlink /home/nefarious/bin/ircd; docker exec nefarious2 readlink /home/nefarious/bin/ircd
# then, as oper on the hub: CONNECT upstream.fractalrealities.net ; CONNECT leaf.fractalrealities.net
```
**CMocka step (referenced as "CMocka <suite>"):** from a configured worktree (`./configure --enable-debug --with-maxcon=4096 && make` once): `cd ircd/test && make <suite> && ./<suite>`.

## Review Focus

1. **A client tag value containing `,`** (valid IRCv3) in a federated row. Expected: it arrives whole. Pinned in Task 2's test `a tag value with a comma survives federation`; it stays red until W1's `,C` framing ships (see Coordination).
2. **A hub crash with coverage open.** Expected: the restarted hub treats the time since its newest row as uncovered and federates over it. Pinned in Task 8's `test_cov_boot_close`.
3. **A catch-up that is still truncated after 8 rounds.** Today it sets the watermark to the round's start time and skips the rows it never fetched. Expected: the watermark stops at the newest row fetched. Pinned in Task 5's `test_rdx_wm_round_cap_keeps_last`.
4. **REDACT of a well-formed msgid that no store holds.** Expected: `FAIL REDACT UNKNOWN_MSGID <chan> <msgid>` after the round trip, and nothing relayed. Pinned in Task 4.
5. **A relink while a paced presence sync is still running.** Expected: the stale cursor stops and the new link gets a full sync. Pinned in Task 7's second case.
6. **TARGETS paging back past more newer targets than the old cap (3×limit).** Today the batch is empty and has no end tag, so the client has no edge to page from. Expected: the window's newest `limit` targets. Pinned in Task 11's second case.

## File map

| File | Responsibility | Tasks |
|---|---|---|
| `ircd/ircd_relay.c` | relayed rows keep `,C` tags; store gate uses the shared predicate | 1, 9 |
| `ircd/send.c`, `include/send.h` | `sendcmdto_one_ctags`: one S2S line with a given `@A` identity and `,C` | 2 |
| `ircd/chathistory_merge.c`, `include/chathistory_merge.h` (new) | merge/dedup of local and federated pages (moved out of `m_chathistory.c`) | 2 |
| `ircd/m_chathistory.c` | federated row tags, X reply context, `CH E` flags, catch-up apply, federation decision, TARGETS lookup | 2, 4, 5, 6, 9, 11 |
| `ircd/m_kick.c` | `ms_kick` stores | 3 |
| `ircd/redact_index.c`, `include/redact_index.h` | pure redaction rules: authorize, row decision, watermark, `CH E` flags | 4, 5, 6 |
| `ircd/m_redact.c` | local-miss federation; shared local announce; orphan rule | 4, 5 |
| `ircd/chathistory_presence.c` | paced `presence_burst_sync` | 7 |
| `ircd/chathistory_coverage.c`, `include/chathistory_coverage.h` (new) | pure coverage-interval algebra | 8 |
| `ircd/history.c`, `include/history.h`, `ircd/channel.c`, `include/channel.h`, `ircd/ircd.c` | coverage persistence and hooks | 9 |
| `ircd/pm_pair_index.c`, `include/pm_pair_index.h` (new) | per-identity PM pair index (pure over `db_*`) | 11 |
| `ircd/history.c`, `include/history.h` | pair index upkeep; `history_target_latest`, `history_identity_pm_targets` | 11 |
| `ircd/replay.c` | PM replay legs read the pair index | 11 |
| `ircd/test/db_fake.c` (new) | in-memory store shared by the db suites | 11 |
| `tests/src/helpers/chathistory-bed.ts` (new) | shared bed helpers | 1 (used by all) |

---

### Task 1: Relayed rows keep their client-only tags

**Files:**
- Modify: `ircd/ircd_relay.c:915` (`server_relay_channel_message`), `:1007` (`server_relay_channel_notice`)
- Create: `tests/src/helpers/chathistory-bed.ts`, `tests/src/ircv3/chathistory-relay-tags.test.ts`

**Interfaces:**
- Consumes (W1): every relayed PRIVMSG/NOTICE/TAGMSG/ML line from a fork peer carries its client-only tags only in the `,C` segment, and `parse_server` (`parse.c:1859-1867`) holds them in `cli_s2s_client_tags(link)` while that line is handled. PRIVMSG/NOTICE already do this @4d5a935.
- Produces (tests): `chathistory-bed.ts` exports `HUB`, `LEAF`, `LEAF_NAME = 'leaf.fractalrealities.net'`, `CH_CAPS` (`draft/chathistory batch server-time message-tags echo-message draft/event-playback draft/message-redaction`), `sleep`, `until(fn, ok, timeoutMs)`, `tagOf(line, name)`, `plain(server, prefix)`, `authed(server, prefix, pool, acct?)` (a given `{account, password}` or a fresh pool account), `operOn(server)`, `say(c, target, text, clientTags?, cmd = 'PRIVMSG'): Promise<string>` (msgid from the echo), `history(c, args): Promise<{ rows: Row[]; partial: boolean; end: boolean }>` with `Row = { cmd; msgid; tags: Record<string,string>; text }`, `pageView(server, chan, msgid, text)`, `splitLeaf(opHub, opLeaf)` and `healLeaf(opHub)`. Lift the bodies from `chathistory-partial.test.ts:27-80` and `chathistory-redact-catchup.test.ts:27-96`.
- Skew: SKEW-SAFE (receiver-local).

- [ ] **Step 1: Write the failing test** (`chathistory-relay-tags.test.ts`)
```ts
it.each(['PRIVMSG', 'NOTICE'])('a %s relayed from the hub keeps +reply in the leaf row', async (cmd) => {
  const chan = uniqueChannel();
  const w = await plain(LEAF, 'rtw'); w.send(`JOIN ${chan}`); await sleep(800);
  const h = await plain(HUB, 'rth'); h.send(`JOIN ${chan}`); await sleep(1000);
  const parent = await say(h, chan, 'parent');
  const child = await say(h, chan, 'child', `+reply=${parent}`, cmd);
  const after = await say(w, chan, 'after');
  const page = await history(w, `BEFORE ${chan} msgid=${after} 1`);   // full page: no federation
  expect(page.rows.map(r => r.msgid)).toEqual([child]);
  expect(page.rows[0].tags['+reply']).toBe(parent);
});
```
- [ ] **Step 2: Run, expect FAIL.** `cd /home/ibutsu/testnet/tests && timeout 400 env IRC_HOST=localhost npm test -- src/ircv3/chathistory-relay-tags.test.ts` → `expected undefined to be '<parent msgid>'` (both cases).
- [ ] **Step 3: Implement.** At both store sites pass `(client_tags && *client_tags) ? client_tags : NULL` instead of `NULL`. `client_tags` is already `cli_s2s_client_tags(one)`, taken before the alias rewrite (`:853-857`, `:946-950`).
- [ ] **Step 4: Rebuild; run, expect PASS** (2 passed).
- [ ] **Step 5: Commit**
```bash
git -C <worktree> add ircd/ircd_relay.c
git -C <worktree> commit -m "chathistory: relayed channel rows keep their client-only tags" -m "Skew: SKEW-SAFE"
git -C /home/ibutsu/testnet add tests/src/helpers/chathistory-bed.ts tests/src/ircv3/chathistory-relay-tags.test.ts
git -C /home/ibutsu/testnet commit -m "tests: relayed rows keep +reply on the leaf (W5 task 1)" -m "Skew: SKEW-SAFE"
```

### Task 2: Federated rows carry their client-only tags

**Files:**
- Modify: `ircd/send.c` (new function after `sendcmdto_one_tags_with_client`, `:1516-1605`), `include/send.h`
- Modify: `ircd/m_chathistory.c` `send_ch_response` `:137-235`, `struct ChunkEntry` `:3111-3125` and `create_chunk` `:4271`, `add_fed_message` `:4576-4630`, CH Z `:6807-6865`, CH R `:6768-6793`, CH B `:6867-6953`
- Move: `message_exists`/`merge_messages` `m_chathistory.c:4657, 4699-4815` → Create `ircd/chathistory_merge.c`, `include/chathistory_merge.h`
- Modify: `ircd/Makefile.in:117` (source), `ircd/test/Makefile.in:28-90, 195-206` (suite)
- Create: `ircd/test/chathistory_merge_cmocka.c`, `tests/src/ircv3/chathistory-fed-tags.test.ts`
- Modify (testnet): `P10_PROTOCOL_REFERENCE.md` CH section (R/B first line carries `@A<row time><row msgid>,C<tags>`)

**Interfaces:**
- Consumes (W1): the fork server reader accepts a tag region beyond 512 bytes ahead of a body of ≤510 bytes (audit 1.4), and `,C` runs to the end of the tag region.
- Produces:
  - `void sendcmdto_one_ctags(struct Client *from, const char *cmd, const char *tok, struct Client *to, uint64_t time_ms, const char *msgid, const char *client_tags, const char *pattern, ...);` Emits `@A<time7><msgid>,C<client_tags> ` before the line when `IsIRCv3Aware(cli_from(to))`, `P10_MESSAGE_TAGS` is on, `strlen(msgid) == 14` and the tags are non-empty; otherwise it emits the plain line. It touches no global override.
  - `struct HistoryMessage *hm_find_dup(struct HistoryMessage *list, const struct HistoryMessage *check);` (msgid match, else the existing same time/sender/type/content rule)
  - `struct HistoryMessage *hm_merge(struct HistoryMessage *a, struct HistoryMessage *b, int limit, int keep_oldest);` Behaviour as today, plus: when a duplicate is dropped and the kept row has empty `client_tags`, it adopts the duplicate's.
  - `static void add_fed_message(struct FedRequest *req, const char *msgid, const char *timestamp, int type, const char *sender, const char *account, const char *content, const char *client_tags);`
- Skew: SKEW-SAFE. A receiver without this commit parses the prefix into the link's per-line buffers (cleared per line, `parse.c:1781-1785`), and its CH handlers read only `parv`, so its rows stay tagless as today. CH C context declarations are unchanged.

- [ ] **Step 1: Write the failing CMocka suite** (`chathistory_merge_cmocka.c`; `row(msgid, ts, tags)` builds a calloc'd row with sender `n!u@h`, type 0, content `x`; the file defines `history_free_messages`; links `../chathistory_merge.o ../ircd_alloc.o ../ircd_string.o`)
```c
static void test_merge_adopts_tags_from_duplicate(void **s) {
  struct HistoryMessage *m = hm_merge(row("AAAAAAAAAAAAA1", "1790000000.000", ""),
                                      row("AAAAAAAAAAAAA1", "1790000000.000", "+reply=AAAAAAAAAAAAA0"), 10, 0);
  assert_null(m->next); assert_string_equal(m->client_tags, "+reply=AAAAAAAAAAAAA0"); }
static void test_merge_keeps_first_tags(void **s)   /* local "+reply=X", fed "+reply=Y" -> "+reply=X" */
static void test_merge_semantic_dup(void **s)       /* msgids ...A1 vs ...B1, same ts/sender/type/content -> 1 row */
static void test_merge_trim_direction(void **s)     /* rows t1<t2<t3, limit 2: keep_oldest -> t1,t2; else t2,t3 */
```
And the bed test (`chathistory-fed-tags.test.ts`):
```ts
it('rows federated from the hub keep +reply', async () => {
  const chan = uniqueChannel();
  const h = await plain(HUB, 'fth'); h.send(`JOIN ${chan}`); await sleep(800);       // leaf has no member: it stores nothing
  const parent = await say(h, chan, 'parent');
  const child = await say(h, chan, 'child', `+reply=${parent}`);
  const l = await plain(LEAF, 'ftl'); l.send(`JOIN ${chan}`); await sleep(1000);
  const r = (await history(l, `LATEST ${chan} * 10`)).rows.find(x => x.msgid === child);
  expect(r, 'child reached the leaf by federation').toBeTruthy();
  expect(r!.tags['+reply']).toBe(parent);
});
it('a tag value with a comma survives federation', async () => {   // Review Focus 1
  /* same shape; child sent with `+reply=${parent};+w5/t=a,b` */
  expect(r!.tags['+w5/t']).toBe('a,b');
});
```
- [ ] **Step 2: Run, expect FAIL.** `CMocka chathistory_merge_cmocka` → build error `undefined reference to 'hm_merge'`. Bed file → `expected undefined to be '<parent>'`.
- [ ] **Step 3: Implement.**
  - Move the two functions verbatim (renamed) and add tag adoption; `send_fed_response` calls `hm_merge`, and `splice_fed_context` calls `hm_find_dup(...) != NULL`.
  - `send_ch_response`: the R line and the first B line go through `sendcmdto_one_ctags(&me, MSG_CHATHISTORY, TOK_CHATHISTORY, sptr, history_parse_ms(msg->timestamp), msg->msgid, msg->client_tags, ...)`. Tags are sent verbatim, internal `+evilnet.github.io/ssid=`/`rsid=` included, because `replay.c` PM naming reads them and replay strips them before clients. Z is unchanged: its record already holds the tags.
  - Receivers: R passes `cli_s2s_client_tags(cptr)`. B saves it in a new `ChunkEntry.client_tags[512]` from the first line and passes it at the final chunk. Z passes `rec.client_tags`. Fix the stale comment at `:6838-6844`.
- [ ] **Step 4: Rebuild; run both, expect PASS.** The comma case passes once W1's framing is in. If it fails, report it to W1; do not patch the parser here.
- [ ] **Step 5: Commit** — worktree: `ircd/send.c include/send.h ircd/m_chathistory.c ircd/chathistory_merge.c include/chathistory_merge.h ircd/Makefile.in ircd/test/Makefile.in ircd/test/chathistory_merge_cmocka.c`, message `chathistory: federated rows carry their client-only tags in ,C` + `Skew: SKEW-SAFE`. Testnet: `tests/src/ircv3/chathistory-fed-tags.test.ts P10_PROTOCOL_REFERENCE.md`, same skew line.

### Task 3: `ms_kick` stores KICKs from other servers

**Files:**
- Modify: `ircd/m_kick.c:446-457` (the `if (member)` branch of `ms_kick`)
- Create: `tests/src/ircv3/chathistory-remote-kick.test.ts`

**Interfaces:** Consumes `store_kick_event(sptr, chptr, who, comment, msgid, event_ms)` (`m_kick.c:113`, same file). Skew: SKEW-SAFE.

- [ ] **Step 1: Write the failing test**
```ts
it('a KICK by a hub op is stored on the leaf under the live msgid', async () => {
  // H (hub) creates chan (op); V (victim) and O (observer, CH_CAPS) join on the leaf
  H.send(`KICK ${chan} ${vNick} :w5-kick`);
  const live = await O.waitForLine(new RegExp(` KICK ${chan} ${vNick} `), 5000);
  const after = await say(O, chan, 'after-kick');
  const rows = (await history(O, `BEFORE ${chan} msgid=${after} 1`)).rows;
  expect(rows.map(r => [r.cmd, r.msgid])).toEqual([['KICK', tagOf(live, 'msgid')]]);
});
it('a KICK by X3 behind the stock slot is stored on the leaf', async () => {
  // X3 account owner registers chan on the hub (registerChannel); V joins on the leaf; owner.ban(chan, `${vNick}!*@*`, 'w5-x3')
  const live = await O.waitForLine(new RegExp(` KICK ${chan} ${vNick} `), 15000);
  const after = await say(O, chan, 'after-x3-kick');
  const kick = (await history(O, `BEFORE ${chan} msgid=${after} 3`)).rows.find(r => r.cmd === 'KICK');
  expect(kick?.msgid).toBe(tagOf(live, 'msgid'));
});
```
- [ ] **Step 2: Run, expect FAIL.** First: `expected [['JOIN', …]] to equal [['KICK', …]]`. Second: `expected undefined to be '<msgid>'`.
- [ ] **Step 3: Implement.** Inside `if (member)`, after the channel send and before `presence_set_event_time`/`make_zombie`, add `store_kick_event(IsServer(sptr) ? &his : sptr, chptr, who, comment, kick_msgid[0] ? kick_msgid : NULL, kick_time_ms)` under `#ifdef USE_ROCKSDB`. The row then carries the live msgid and the origin time, the same stamp the presence close uses, and the same source clients saw.
- [ ] **Step 4: Rebuild; run, expect PASS.**
- [ ] **Step 5: Commit** — `ircd/m_kick.c`: `chathistory: store KICKs that arrive from other servers` + `Skew: SKEW-SAFE`. Testnet: the test file.

### Task 4: REDACT on a local miss asks the peers; one authorization rule

**Files:**
- Modify: `ircd/redact_index.c`, `include/redact_index.h` (add `redact_authorize`), `ircd/test/history_cmocka.c:239-303, 987-989`
- Modify: `ircd/m_redact.c:188-285` (use the rule), `:194-198` (local miss federates), `:56-94` (export the announce helpers)
- Modify: `ircd/m_chathistory.c:43` (prototypes), `complete_redact_fed` `:5267-5418`, X responder `:6601-6622`; factor the responder loop `:6682-6722` into `send_ch_rows`
- Create: `tests/src/ircv3/redact-remote-miss.test.ts`; Modify (testnet): `docs/features/redaction.md`, `P10_PROTOCOL_REFERENCE.md` (X reply may carry `C` + context rows)

**Interfaces:**
- Produces:
```c
enum redact_auth { REDACT_AUTH_OK, REDACT_AUTH_NOT_MESSAGE, REDACT_AUTH_EXPIRED, REDACT_AUTH_FORBIDDEN };
struct redact_auth_in {
  int msg_type;                       /* enum HistoryMessageType value (history.h) */
  long msg_time, now;                 /* unix seconds */
  const char *msg_account, *msg_sender, *req_account, *req_mask;   /* "" when none */
  int is_oper, is_chanop, chanop_others;
  long window, oper_window;           /* REDACT_WINDOW, REDACT_OPER_WINDOW; 0 = none */
};
enum redact_auth redact_authorize(const struct redact_auth_in *in, long *window_out);
void redact_announce_local(struct Client *src, struct Channel *chptr, const char *msgid,
                           const char *redact_msgid, uint64_t time_ms, const char *reason);   /* m_redact.c: arm event, fan out, clear */
void redact_echo_requester(struct Client *sptr, const char *target, const char *msgid, const char *reason);
static void send_ch_rows(struct Client *to, const char *reqid, struct HistoryMessage *rows);   /* m_chathistory.c */
```
- The rule is the existing local logic (`m_redact.c:203-280`). Not PRIVMSG/NOTICE/TAGMSG/MULTILINE → NOT_MESSAGE. Oper: within `oper_window` → OK. Account owner (`ircd_strcmp`) → OK, no window. Both unauthenticated and `req_mask` equals `msg_sender` → OK. Otherwise: outside `window` → EXPIRED (`*window_out` = that window); chanop with `chanop_others` → OK; else FORBIDDEN.
- Skew: SKEW-SAFE. Context rows after an X reply are ignored by an older requester (`complete_redact_fed` reads the first row only).

- [ ] **Step 1: Write the failing tests.** CMocka in `history_cmocka.c`:
```c
test_redact_auth_owner_no_window      /* acct "w5a" vs "W5A", age 3600, window 60 -> OK */
test_redact_auth_oper_window          /* oper, oper_window 600, age 601 -> EXPIRED, window_out 600 */
test_redact_auth_chanop_others        /* chanop, age 10, window 60: chanop_others 1 -> OK; 0 -> FORBIDDEN */
test_redact_auth_not_message          /* msg_type HISTORY_JOIN -> NOT_MESSAGE */
test_redact_auth_unauth_mask          /* both accounts "", "N!u@h" vs "n!u@h" -> OK; "m!u@h", window 0 -> FORBIDDEN */
test_redact_auth_window_expired_other /* member, age 61, window 60 -> EXPIRED, window_out 60 */
```
Bed setup (`redact-remote-miss.test.ts`): leaf speaker S and leaf witness W (CH_CAPS) join `chan`, and the hub has no member. S sends M (`w5-remote-miss`) and M2. Then hub oper O (`operOn(HUB)`, CH_CAPS) and hub member P join.
```ts
it('an oper on the hub redacts a row only the leaf stores', async () => {
  O.send(`REDACT ${chan} ${M} :w5`);
  expect(await O.waitForLine(new RegExp(`REDACT ${chan} ${M}|FAIL REDACT`), 12000)).not.toMatch(/FAIL/);
  await W.waitForLine(new RegExp(` REDACT ${chan} ${M}`), 8000);
  expect(await pageView(LEAF, chan, M, 'w5-remote-miss')).toEqual({ contentVisible: false, redactRows: 1 });
});
it('a repeat is an idempotent success: echo only, nothing relayed', async () => {
  const n = W.allLines.filter(l => l.includes(` REDACT ${chan} ${M}`)).length;
  O.send(`REDACT ${chan} ${M} :again`);
  expect(await O.waitForLine(new RegExp(`REDACT ${chan} ${M}|FAIL REDACT`), 12000)).not.toMatch(/FAIL/);
  await sleep(2000);
  expect(W.allLines.filter(l => l.includes(` REDACT ${chan} ${M}`)).length).toBe(n);
});
it('a msgid no store holds fails UNKNOWN_MSGID', async () => {          // Review Focus 4
  O.send(`REDACT ${chan} AAAAAAAAAAAAAA`);
  expect(await O.waitForLine(/FAIL REDACT UNKNOWN_MSGID/, 12000)).toContain(`${chan} AAAAAAAAAAAAAA`);
});
it('a non-author non-op is refused with the target-msgid context', async () => {
  P.send(`REDACT ${chan} ${M2}`);
  expect(await P.waitForLine(/FAIL REDACT \S+/, 12000)).toMatch(new RegExp(`FAIL REDACT REDACT_FORBIDDEN ${chan} ${M2} `));
});
```
- [ ] **Step 2: Run, expect FAIL.** CMocka: `undefined reference to 'redact_authorize'`. Bed: cases 1, 2 and 4 get `FAIL REDACT UNKNOWN_MSGID … Message not found`.
- [ ] **Step 3: Implement.**
  - `m_redact` found path: `redact_authorize`, with the existing FAIL texts and contexts.
  - On `rc == 1`, call `start_redact_fed_query(...)` (as the no-storage branch `:290` does) and fail `UNKNOWN_MSGID` only when it returns -1.
  - `complete_redact_fed`: the parent is the first non-context row. Authorize with `redact_authorize`, building the requester mask from `sptr`. FAIL contexts are `<target> <msgid>` (`+ <window>`). If a context REDACT row has `ctx_parent == msgid`, or `history_message_is_redacted(target, msgid) == 1` locally, send `redact_echo_requester` and return. Otherwise mint, call `redact_announce_local`, and relay as today. No local row is stored (Task 5 orphan rule). This also clears the client msgid that `:5386` leaves armed today.
  - X responder: `history_attach_context(target, single_msg)`, then `send_ch_rows`.
- [ ] **Step 4: Rebuild; CMocka history_cmocka; bed file; expect PASS.** Re-run `src/ircv3/redaction.test.ts` as a regression.
- [ ] **Step 5: Commit** — worktree: `ircd/redact_index.c include/redact_index.h ircd/test/history_cmocka.c ircd/m_redact.c ircd/m_chathistory.c`, message `redact: a local miss asks the storage peers; one authorization rule` + `Skew: SKEW-SAFE`. Testnet: test, `docs/features/redaction.md`, `P10_PROTOCOL_REFERENCE.md`.

### Task 5: Applying redactions stores no orphans, repeats nothing, keeps an honest watermark

**Files:**
- Modify: `ircd/redact_index.c`, `include/redact_index.h`, `ircd/test/history_cmocka.c`
- Modify: `ircd/m_redact.c` `redact_apply_row` `:390-447`; `ircd/m_chathistory.c` `complete_redact_catchup` `:4428-4469`
- Modify (testnet): `tests/src/ircv3/chathistory-redact-catchup.test.ts`, `docs/features/redaction.md`

**Interfaces:**
```c
enum rdx_row { RDX_ROW_APPLY, RDX_ROW_SKIP_APPLIED, RDX_ROW_SKIP_ORPHAN, RDX_ROW_RETRY };
enum rdx_row rdx_row_decide(int parent_lookup_rc, int already_redacted);   /* rc of history_lookup_message */
enum rdx_wm  { RDX_WM_KEEP, RDX_WM_SET, RDX_WM_SET_CONTINUE };
enum rdx_wm  rdx_watermark_decide(int cut, int truncated, int round, int max_rounds,
                                  uint64_t last_ms, uint64_t start_ms, uint64_t *wm_out);
```
Skew: SKEW-SAFE.

- [ ] **Step 1: Write the failing tests.** CMocka:
```c
test_rdx_row_decide                 /* (0,0)=APPLY (0,1)=SKIP_APPLIED (1,0)=SKIP_ORPHAN (-1,0)=RETRY */
test_rdx_wm_cut_keeps               /* cut=1 -> KEEP */
test_rdx_wm_truncated_continues     /* (0,1,1,8,500,900) -> SET_CONTINUE, wm 500 */
test_rdx_wm_round_cap_keeps_last    /* (0,1,8,8,500,900) -> SET, wm 500 (today: 900) -- Review Focus 3 */
test_rdx_wm_complete_sets_start     /* (0,0,1,8,500,900) -> SET, wm 900 */
test_rdx_wm_truncated_no_rows_keeps /* (0,1,1,8,0,900) -> KEEP */
```
Bed additions to `chathistory-redact-catchup.test.ts`:
- In `beforeAll`, keep `witness` in scope. Hub H (`plain(HUB)`) joins `#o`, which has no leaf member, and sends N (`nText`). Then leaf V (CH_CAPS) joins `#o`.
- In the existing split case, also `REDACT #o N` during the split.
```ts
it('a redaction the leaf applied live is not sent to its clients again at relink', () => {
  expect(witness.allLines.filter(l => l.includes(` REDACT ${chan} ${rows[0].id}`)).length).toBe(1);
});
it('a catch-up row for a message the leaf never stored reaches no client', async () => {
  expect(V.allLines.some(l => l.includes(` REDACT ${o} ${N}`))).toBe(false);
  expect(await pageView(LEAF, o, N, nText)).toEqual({ contentVisible: false, redactRows: 1 });   // via federation
});
```
- [ ] **Step 2: Run, expect FAIL.** CMocka: undefined `rdx_row_decide`. Bed: `expected 2 to be 1` and `expected true to be false`.
- [ ] **Step 3: Implement.**
  - `redact_apply_row` stores the REDACT row only when `history_lookup_message(target, msgid, &m) == 0` and the message is not already redacted. It always announces to local members (live ruling).
  - `complete_redact_catchup` calls `rdx_row_decide` per row and applies only `APPLY`; `RETRY` sets `req->cut`. Then `rdx_watermark_decide`, with `max_rounds = 8`, replaces `:4453-4465`. Log `applied N, skipped N applied, N orphan`.
- [ ] **Step 4: Rebuild; CMocka history_cmocka; bed file; expect PASS.**
- [ ] **Step 5: Commit** — worktree: `ircd/redact_index.c include/redact_index.h ircd/test/history_cmocka.c ircd/m_redact.c ircd/m_chathistory.c`, message `redact: apply only what this store holds; catch-up repeats nothing; watermark stops at what was fetched` + `Skew: SKEW-SAFE`. Testnet: test + doc.

### Task 6: `CH E` says "unanswered" apart from "no rows"

**Files:**
- Modify: `ircd/redact_index.c`, `include/redact_index.h`, `ircd/test/history_cmocka.c`
- Modify: `ircd/m_chathistory.c` responders `:6337-6345` (D with no store), `:6393-6396` (TARGETS, no store), `:6446-6449` (no store), `:6623-6628` (unknown subcommand); requester E `:6975-7016`
- Modify (testnet): `P10_PROTOCOL_REFERENCE.md` (`CH E <reqid> <count> [T|U]`, plus the rule that new subcommands are CAPABILITY-GATED)

**Interfaces:** `#define CH_E_TRUNCATED 0x1`, `#define CH_E_UNANSWERED 0x2`, `unsigned int ch_e_flags(const char *param);` (letters T/U, in any order, NULL-safe).

**Skew: RECEIVER-FIRST.**
- **Receiver half.** Every fork build that can link reads only `parv[4][0] == 'T'` (`:6997`), so an older requester treats `U` as "no rows", as today. The receiver-first step is already satisfied, and this single commit adds both sides.
- **Older responder.** It still answers an unknown subcommand with a bare `E 0`. D and S exist in both builds (≥4d5a935 at first link, D4), so nothing today is mis-read. Every later subcommand is CAPABILITY-GATED (decision above).
- The responder never sends `U` together with `T`.

- [ ] **Step 1: Write the failing test** (CMocka): `test_ch_e_flags` — `NULL`→0, `""`→0, `"T"`→`CH_E_TRUNCATED`, `"U"`→`CH_E_UNANSWERED`, `"TU"` and `"UT"`→both, `"x"`→0. No bed test can be built: a client cannot send an unknown CH subcommand, and no bed peer advertises storage without a store (noted per [[no-silent-defer]]). The watermark consequence is pinned by Task 5's `test_rdx_wm_cut_keeps`.
- [ ] **Step 2: Run, expect FAIL.** `CMocka history_cmocka` → undefined `ch_e_flags`.
- [ ] **Step 3: Implement.** The four responder sites send `E %s 0 U`. In the E handler, compute `flags = ch_e_flags(parc > 4 ? parv[4] : NULL)`: TRUNCATED → `fed_truncated` as today; UNANSWERED → `req->cut = 1`, before the pending decrement. A catch-up then keeps its watermark (`:4453`), and pages and searches turn partial.
- [ ] **Step 4: Rebuild; CMocka; regression runs `chathistory-federation.test.ts`, `chathistory-redact-catchup.test.ts`, `chathistory-partial.test.ts`; expect PASS.**
- [ ] **Step 5: Commit** — worktree: `ircd/redact_index.c include/redact_index.h ircd/test/history_cmocka.c ircd/m_chathistory.c`, message `chathistory: CH E U = the responder did not answer; never advance on it` + `Skew: RECEIVER-FIRST (receivers already ignore flags other than T)`. Testnet: `P10_PROTOCOL_REFERENCE.md`.

### Task 7: Presence burst sync without a ceiling, paced by the link's sendq

**Files:**
- Modify: `ircd/chathistory_presence.c:1078-1161`, `include/chathistory_presence.h:206`, `ircd/ircd_features.c:1398`, `include/ircd_features.h:429`
- Create: `tests/src/ircv3/chathistory-presence-burst-sync.test.ts`; Modify (testnet): `FEATURE_FLAGS_CONFIG.md`

**Interfaces:**
- `void presence_burst_sync(struct Client *cptr)` keeps its signature; it now starts or replaces this peer's paced sync.
- New feature `CHATHISTORY_PRESENCE_SYNC_SLICE`: `F_I(…, 0, 2000, 0)`, lines per slice.
- Skew: SKEW-SAFE (same PN lines, only paced).

- [ ] **Step 1: Write the failing test.** Strict presence ON (GET, restore after) and `SET CHATHISTORY_PRESENCE_SYNC_SLICE 1` on the hub (RESET after). Leaf witness W keeps `chan` stored on the leaf. `splitLeaf`. Three pool accounts A1-A3 (`authed(HUB)`) each JOIN `chan`, `say` `w5-ps-<i>`, PART (`bouncerDisableHold` in cleanup). `healLeaf`.
```ts
it('every split-time window reaches the leaf when the sync spans many slices', async () => {
  for (const a of accts) {                                  // each reconnects on the LEAF as itself
    const c = await authed(LEAF, 'psy', pool, a); c.send(`JOIN ${chan}`); await sleep(1000);
    const page = await until(() => history(c, `LATEST ${chan} * 20`), p => p.rows.some(r => r.text === a.text), 60000);
    expect(page.rows.some(r => r.text === a.text)).toBe(true);   // leaf post-filter needs a's hub window from PN
  }
});
it('a relink during a running sync still delivers every window', async () => {   // Review Focus 5
  /* same, with splitLeaf → 3 windows → healLeaf → immediately splitLeaf+healLeaf again */
});
```
The 20 000 ceiling cannot be reached on the bed; the slice knob makes multi-slice delivery observable, and red is "unknown feature".
- [ ] **Step 2: Run, expect FAIL.** `SET CHATHISTORY_PRESENCE_SYNC_SLICE` → `FAIL … unknown feature`, so `beforeAll` fails (rerun with `--reporter=verbose` to see it).
- [ ] **Step 3: Implement.**
  - Per peer, keep `{ peer, yxx, link_ts = cli_serv(peer)->timestamp, last_key, sent, slices, timer }`. A new call for the same `yxx` replaces the old entry.
  - Each tick: if `FindNServer(yxx) != peer || cli_serv(peer)->timestamp != link_ts || IsDead(peer)`, drop the entry. Otherwise open an iterator, seek to `last_key` (skip it if equal), and emit whole records until the slice is spent or `MsgQLength(&cli_sendQ(peer)) > get_sendq(peer) / 2`. Re-arm the timer for 0 s when the slice ran out and 1 s when the sendq is the limit.
  - At the end, log `presence: burst-synced %u interval(s) to %s in %u slice(s)`. The 20 000 ceiling and its warning go.
- [ ] **Step 4: Rebuild; run, expect PASS.**
- [ ] **Step 5: Commit** — worktree: `ircd/chathistory_presence.c include/chathistory_presence.h ircd/ircd_features.c include/ircd_features.h`, message `presence: link-time sync paced by sendq, no line ceiling` + `Skew: SKEW-SAFE`. Testnet: test + `FEATURE_FLAGS_CONFIG.md`.

### Task 8: Coverage record (pure) — D2 decided: B

**Files:** Create `ircd/chathistory_coverage.c`, `include/chathistory_coverage.h`, `ircd/test/chathistory_coverage_cmocka.c`; Modify `ircd/Makefile.in:117-119`, `ircd/test/Makefile.in` (prog + rule linking `../chathistory_coverage.o`).

**Interfaces (produced):**
```c
#define COV_MAX 64
#define COV_CLOSE_SLACK_MS 30000      /* in-flight relays carry origin times before the last PART */
struct cov_interval { int64_t start, end; };                   /* epoch ms, inclusive */
struct cov_record { uint8_t count; int64_t open_since; struct cov_interval iv[COV_MAX]; };
void cov_open(struct cov_record *r, int64_t start_ms);         /* no-op when open */
void cov_close(struct cov_record *r, int64_t now_ms);          /* end = now - slack; dropped if end < start; FIFO-drop oldest when full */
int  cov_covers(const struct cov_record *r, int64_t lo_ms, int64_t hi_ms, int64_t now_ms);
                                                               /* 1 iff one interval (or [open_since, now]) contains [lo, hi] */
void cov_prune(struct cov_record *r, int64_t horizon_ms);      /* drop intervals ending before horizon */
void cov_boot_close(struct cov_record *r, int64_t alive_ms);   /* a record left open by a crash closes at alive - slack */
```
Skew: SKEW-SAFE (local). Intervals are separated by at least the slack by construction, so containment in one interval is the whole test.

- [ ] **Step 1: Write the failing suite:**
  - `test_cov_open_covers`: open 1000 → covers(2000,5000,6000)=1, covers(500,2000,6000)=0.
  - `test_cov_close_slack`: open 1000, close 100000 → covers(60000,69000,…)=1, covers(60000,80000,…)=0.
  - `test_cov_short_interval_dropped`: open 1000, close 20000 → count 0.
  - `test_cov_gap_not_covered`: two intervals, a span across the gap → 0.
  - `test_cov_fifo`: 65 cycles → count 64, the oldest span → 0.
  - `test_cov_prune`.
  - `test_cov_boot_close`: open 1000, boot_close 200000 → open_since 0 and covers(150000,169000)=1, covers(150000,199000)=0 (Review Focus 2).
  - `test_cov_open_idempotent`.
- [ ] **Step 2: Run, expect FAIL.** `CMocka chathistory_coverage_cmocka` → no rule or undefined symbols.
- [ ] **Step 3: Implement** the six functions. No ircd dependencies.
- [ ] **Step 4: CMocka, expect PASS** (8 tests).
- [ ] **Step 5: Commit** — the five files, message `chathistory: coverage intervals (pure)` + `Skew: SKEW-SAFE`.

### Task 9: Record coverage and federate spans this server did not receive — D2 decided: B

**Files:**
- Modify: `include/channel.h:386` (add `unsigned char cov_open` to `struct Channel`; prototype), `ircd/channel.c:772-833` (after the membership is linked), `:841-870` (after unlink, **before** the counter block and `sub1_from_channel`, which may free `chptr`)
- Modify: `ircd/ircd_relay.c:205-229` (gate = `channel_has_local_interest`)
- Modify: `ircd/history.c:80-81, 1033-1065` (CF `coverage`, casefold list `{ history_cf_coverage, "coverage", 1u }`), new functions after `:3030`, `history_report_stats` `:4173`; `include/history.h`; `ircd/ircd.c:1369` (boot close beside the presence hint); `ircd/test/db_casefold_cmocka.c` (case for the new CF)
- Modify: `ircd/m_chathistory.c:1604-1680` (`federation_wanted` replaces `split_check` + `should_federate`), call sites `:1927-1928, 2028-2029, 2124-2125, 2220-2221, 2328-2329`
- Create: `tests/src/ircv3/chathistory-coverage.test.ts`; Modify (testnet): `docs/features/chathistory.md` (Completeness), `P10_PROTOCOL_REFERENCE.md` (correct "Each server stores all channel messages")

**Interfaces:**
- Consumes: Task 8's `cov_*`; `chathistory_retention_advertised()` (`m_chathistory.c:3678`; days, 0 = forever, -1 = none).
- Produces:
```c
int  channel_has_local_interest(const struct Channel *chptr);    /* a MyConnect member or an alias membership */
void history_coverage_update(struct Channel *chptr);             /* opens/closes on interest transitions (chptr->cov_open) */
int  history_coverage_covers(const char *chname, uint64_t lo_ms, uint64_t hi_ms);   /* 1 covered; 0 not or unknown */
void history_coverage_boot_close(uint64_t alive_ms);
void chathistory_fed_report(struct Client *to);   /* STATS chathistory "H :  Federation: started N (uncovered N, short N, absence N), slot misses N" */
static int federation_wanted(const char *target, int count, int limit, struct HistoryMessage *rows,
                             enum HistoryRefType t1, const char *v1, enum HistoryRefType t2, const char *v2, int *partial);
```
- **Open start:** `chptr->creationtime * 1000` when the new member is the only member (nobody could have spoken earlier); else HLC ms + 1. The close time is HLC ms.
- **Rule:**
  - Channel target: `lo' = max(lo, creationtime*1000, now - widest*86400000 when widest > 0)`, `hi' = hi or now`. Federate iff not `history_coverage_covers(lo', hi')` or the span overlaps an absence; an absence still open sets `*partial`.
  - PM target: `count < limit` or absence, as today.
  - Spans come from `query_span` (seconds) widened to whole seconds.
- Skew: SKEW-SAFE (local decision; responders unchanged).

- [ ] **Step 1: Write the failing test** (`chathistory-coverage.test.ts`)
```ts
it('a full hub page across a window with no hub member is filled from the leaf', async () => {
  // L1 (leaf) and H1 (hub) join chan; A from L1; H1 PARTs; B1..B3 from L1; H2 (hub) joins; C1..C3 from L1
  const page = await history(H2, `LATEST ${chan} * 4`);     // hub alone: A,C1,C2,C3 (full, span covers the gap)
  expect(page.rows.map(r => r.text)).toEqual(['B3', 'C1', 'C2', 'C3']);
});
it('strict presence: an account present via the leaf sees the gap rows on the hub', async () => {
  // strict ON (GET/restore). X (pool, leaf) joins before A, stays through C3, QUITs (bouncerDisableHold);
  // Y (hub) holds hub coverage for A, PARTs for B1..B3, rejoins for C1..C3; X reconnects on the HUB and joins
  expect((await history(X, `LATEST ${chan} * 4`)).rows.map(r => r.text)).toEqual(['B3', 'C1', 'C2', 'C3']);
});
it('a short page over a covered span answers locally', async () => {
  const before = await fedStarted(operHub);                  // parses the STATS chathistory "Federation:" line
  // H creates a fresh channel (sole member), says 'one', 'two'
  const page = await history(H, `LATEST ${chan} * 10`);
  expect(page.rows.map(r => r.text)).toEqual(['one', 'two']); expect(page.end).toBe(true);
  expect(await fedStarted(operHub)).toBe(before);
});
```
- [ ] **Step 2: Run, expect FAIL.** Cases 1 and 2: `expected ['A','C1','C2','C3'] to equal ['B3','C1','C2','C3']`. Case 3: `fedStarted` throws `no Federation line`.
- [ ] **Step 3: Implement** per the Interfaces. Hooks call `history_coverage_update(chptr)`, which persists only on a transition (read-modify-write, `cov_prune` at the widest horizon). Boot: `history_coverage_boot_close(history_newest_activity_ms())`. Counters are incremented where federation starts.
- [ ] **Step 4: Rebuild; CMocka `db_casefold_cmocka`; bed file; regression `chathistory-federation.test.ts`, `chathistory-partial.test.ts`, `chathistory-presence-paging.test.ts`; expect PASS.**
- [ ] **Step 5: Commit** — worktree: `include/channel.h ircd/channel.c ircd/ircd_relay.c ircd/history.c include/history.h ircd/ircd.c ircd/test/db_casefold_cmocka.c ircd/m_chathistory.c`, message `chathistory: federate the spans this server did not receive, not every short page` + `Skew: SKEW-SAFE`. Testnet: test + both docs.

### Task 10: Webpush during a split — D-W decided: keep today's behaviour

**Files:** Modify `ircd/m_webpush.c:856-860` (comment on `webpush_account_unattended`); Create `tests/src/ircv3/webpush-split.test.ts`. Skew: SKEW-SAFE.

- [ ] **Step 1: Write the test** (a characterization pin, so it is green before and after; TDD exception noted). Use the `webpush-attention.test.ts` helpers (`pushKeys`, `statsCounters`, `createSaslBouncerClient`). Set up account A with a primary on the hub and a subscription, an alias on the leaf that speaks, and the primary dropped to held. Then `splitLeaf`.
```ts
it('a PM during a split pushes from the primary side though the far-side alias was active', async () => {
  const c0 = await statsCounters(opHub);
  sender.send(`PRIVMSG ${aNick} :w5 split push`); await sleep(2000);
  const c1 = await statsCounters(opHub);
  expect(c1.sent + c1.notSubmitted).toBe(c0.sent + c0.notSubmitted + 1);
  expect(c1.attended).toBe(c0.attended);
});
```
- [ ] **Step 2: Run; expect PASS** (documents the current behaviour). If the user chose "suppress", expect `attended` +1 instead, and replace this task with a design for remembering split-lost aliases (not planned here).
- [ ] **Step 3: Add the comment.** It records that at a split the far-side aliases are untracked, and that a push from this side is that message's only delivery.
- [ ] **Step 4: Rebuild not needed for a comment; build check: `make -C <worktree>/ircd`.**
- [ ] **Step 5: Commit** — `ircd/m_webpush.c`: `webpush: document the split rule (a push is the far side's only delivery)` + `Skew: SKEW-SAFE`. Testnet: the test.

### Task 11: TARGETS looks up the requester's own targets instead of walking the server's

Added 2026-10-25. Asked whether TARGETS needs Task 7's pacing: it does not. Its replies are already bounded (`limit` rows to the client, at most 500 `CH T` lines per peer) and the client pages. The defects are in how the targets are found. Runs after Task 9 (coverage) and Task 6 (`U`). The line numbers below are the same at 4d5a935 and at the bed's 3485436.

**What the code does @4d5a935:**
- `history_query_targets` (`history.c:2717`) walks the whole `targets` column family in key order: every channel and every PM pair the server keeps. It does this on every TARGETS, on the origin and again on each storage peer asked (`m_chathistory.c:6384-6440`). Both stop after min(3×limit, 500) matches (`:2930-2939`, `:6409-6412`) and sort by time only afterwards (`merge_targets` `:2478`).
- So a requester with more visible targets than that cap gets the newest `limit` of an alphabetical slice. Veto rows (`include_newer=1`: targets whose latest is newer than the window) count toward the cap and are removed later (`filter_targets_window` `:2545`). Paging back past more newer targets than the cap returns an empty batch with no end tag. The end tag is withheld correctly, but paging by timestamp then moves past the skipped targets for good.
- `should_federate_targets` (`:2442`) skips the peers whenever the local walk filled the page. A target only a peer holds and newer than the page edge is lost the same way: a PM conversation held where the account had another connection, or a channel whose newest traffic this server never received.
- `check_history_access` (`:1366`) lets anyone read a +H channel, so TARGETS lists every active +H channel to every user (decided 2026-10-25: it must not).
- The PM legs of `replay.c` use the same walk with a 200-row cap in key order (`:431`, `:906`), so a session with more than 200 PM pairs replays an alphabetical slice.

**Files:**
- Create: `ircd/pm_pair_index.c`, `include/pm_pair_index.h`, `ircd/test/pm_pair_index_cmocka.c`, `ircd/test/db_fake.c` (the in-memory store moved out of `db_casefold_cmocka.c`, plus `db_iter_seek`)
- Modify: `ircd/Makefile.in:117-119`, `ircd/test/Makefile.in` (new suite; `DB_CASEFOLD_CMOCKA_OBJS` `:286` gains `db_fake.o`), `ircd/test/db_casefold_cmocka.c` (fake removed)
- Modify: `ircd/history.c` CF open and close (`:1036`, `:1103-1110`), casefold list `:1054`, `stage_target_stamp` `:1277`, `history_cleanup_empty_targets` `:3175-3240`, new functions after `history_query_targets` `:2717`; `include/history.h:361-372`
- Modify: `ircd/m_chathistory.c` `struct TargetsFedContext` `:2428`, `should_federate_targets` `:2442`, `merge_targets` `:2478`, `complete_targets_fed` `:2850`, `chathistory_targets` `:2899`, CH T responder `:6384-6440`
- Modify: `ircd/replay.c` `replay_pm_pair_for_nick` `:414-445`, auto-replay PM leg `:895-910`
- Create: `tests/src/ircv3/chathistory-targets-own.test.ts`; Modify: `tests/src/ircv3/chathistory-targets-end-tag.test.ts` (first case, see Step 1)
- Modify (testnet): `docs/features/chathistory.md` (TARGETS), `P10_PROTOCOL_REFERENCE.md` (`CH T` row `:754`: the responder answers for the named requester, newest first, at most 500 lines, `T` on `E` when it cut)

**Interfaces:**
- Consumes: Task 9's `history_coverage_covers()` and its retention-horizon rule; Task 6's `CH E U`, which sets `req->cut`.
- Produces:
```c
/* pm_pair_index.c: the PM pairs each identity takes part in.  Key "<identity>\0<pair key>",
 * both components folded; value "1".  No ircd dependencies beyond db_* and db_casefold. */
int pm_pair_split(const char *pair, size_t len, size_t *colon);   /* 0 for "a:b" (one ':', both halves non-empty), else -1 */
int pm_pair_index_key(char *out, size_t outsz, const char *identity, size_t ilen,
                      const char *pair, size_t plen);            /* key length, -1 if it does not fit */
int pm_pair_index_stage(struct db_writebatch *wb, struct db_cf *idx, const char *pair, size_t plen);    /* a row under each half */
int pm_pair_index_unstage(struct db_writebatch *wb, struct db_cf *idx, const char *pair, size_t plen);
typedef int (*pm_pair_fn)(const char *pair, size_t plen, void *ctx);   /* nonzero stops the walk */
int pm_pair_index_walk(struct db_env *env, struct db_cf *idx, const char *identity,
                       pm_pair_fn fn, void *ctx);                /* pairs walked, -1 on error */
int pm_pair_index_rebuild(struct db_env *env, struct db_cf *targets, struct db_cf *idx);
      /* every open: a row under each half of every pair key in targets, and no row whose
       * pair key is gone; bounded batches; 0, or -1 (retried at the next open) */

/* history.c */
int history_target_latest(const char *target, char *ts, size_t tslen);   /* 0 found, 1 none, -1 error */
int history_identity_pm_targets(const char *identity, const char *ts1, const char *ts2,
                                int include_newer, int max, struct HistoryTarget **result,
                                history_target_filter_fn filter, void *filter_ctx);
      /* identity's PM pairs whose stamp is >= ts1 (and <= ts2 unless include_newer), filter
       * applied, newest first, at most max (<= 0: all); count or -1 */

/* m_chathistory.c */
#define CH_T_MAX_ROWS 500
static int targets_collect(struct Client *rq, const char *ts1, const char *ts2, struct HistoryTarget **out);
      /* rq's channels (cli_user(rq)->channel, the set find_member_link accepts) that have a local
       * stamp, plus rq's PM pairs when FEAT_CHATHISTORY_PRIVATE; include_newer; each through
       * targets_visible_cb; newest first; uncapped */
static int targets_federation_wanted(struct Client *sptr);
```
- **Rebuild, not a one-time backfill.** The rebuild at every open costs one walk of `targets` at boot (Task 9's boot close already walks it). It also repairs the index after a downgrade and re-upgrade. An older build opens the new family and ignores it (`db_rocksdb.c:285` lists the existing families), so pairs created or purged under it would otherwise never be indexed or unindexed.
- **Federation rule:**
  - No federation feature, or no storage peers: 0.
  - PM history on: 1. A pair can be held only where the account had another connection, and this server cannot know where that was. So on prod (PM history on, F2 storing) TARGETS still asks the peers on every call, as it already does for most users today. The gain is correctness, not fewer round trips.
  - Otherwise: 1 iff some channel the requester is in (visible or not) is not covered from `lo` to now (`history_coverage_covers`). `lo` = max(the channel's local stamp, else `creationtime*1000` when it has none; the widest retention horizon when > 0).
- **Completeness:** not federating → complete (the local answer is exact). Federation wanted but no free slot → not complete. Federated → `!req->fed_truncated && !req->cut`; this replaces `local_count + fed_count < limit`, and `local_count`/`fed_count` go. `send_targets_batch` keeps its test that everything eligible fits the limit.
- **Responder:** answers for the requester named by `P<yxx>` (every build since 4d5a935 sends it, `m_chathistory.c:2841`). It calls `targets_collect(rq)` and sends newest first, at most `CH_T_MAX_ROWS` lines, with `E <reqid> <n> T` when it cut. If the requester is gone: `E <reqid> 0`. The unfiltered walk goes.
- Skew: SKEW-SAFE. The `CH T` and `CH E` lines are unchanged, and every linkable build already reads `T` on `E` (`:6996`). An older responder still answers with its capped key-order walk and does not flag its cut. During skew a federated page can therefore miss what that walk cut, so both fork servers take this commit together (the W1 deploy rule).

- [ ] **Step 1: Write the failing tests.**
  CMocka `pm_pair_index_cmocka.c` (store from `db_fake.c`):
```c
test_pair_split               /* "a:b" -> 0, colon 1; ":b", "a:", "ab", "a:b:c" -> -1 */
test_key_folds_both           /* ("Rubin", "Rubin:Zed[") -> "rubin\0rubin:zed{" */
test_stage_both_halves        /* stage "alice:bob" -> rows "alice\0alice:bob" and "bob\0alice:bob" */
test_walk_either_half         /* pairs alice:bob, bob:carol, dave:erin: walk "BOB" -> {alice:bob, bob:carol}; walk "bo" -> none */
test_unstage_both_halves
test_rebuild_indexes_pairs_only   /* targets #chan, alice:bob, bob:carol -> 4 index rows, none for #chan */
test_rebuild_drops_orphans        /* an index row for "x:y" with no targets row -> gone */
test_rebuild_idempotent           /* a second run leaves the same rows */
test_rebuild_many_batches         /* 5000 pairs -> 10000 rows */
test_rebuild_skips_malformed      /* targets "a:b:c" and ":b" -> no rows */
```
  Bed file `chathistory-targets-own.test.ts`:
  - Helpers come from `chathistory-bed.ts` (Task 1), plus two local ones:
    - `targets(c, from, to, limit): Promise<{ rows: string[]; end: boolean }>` waits up to 12 s for the batch's closing line; `end` means the opener carries `draft/chathistory-end`.
    - `timeOf(c, msgid)` returns the `time` tag of that echo.
  - `from` = 1 s before the case starts; `FUTURE` = now + 60 s.
  - Accounts come from the pool, and `bouncerDisableHold` runs before every QUIT.
```ts
it('lists the newest targets when the requester has more than three times the limit', async () => {
  // me (pool, HUB) joins #w5own-<tag>-a .. -h, then says one line in each, a first and h last
  const r = await targets(me, from, FUTURE, 2);
  expect(r.rows).toEqual([chans[7], chans[6]]);          // today [f, e]: the walk stopped after a..f
  expect(r.end).toBe(false);
});
it('paging back past more newer targets than the cap still lists the window', async () => {   // Review Focus 6
  // fresh account and channels; one line in each in the order h .. a (a newest)
  const r = await targets(me, from, timeOf(me, gMsgid), 2);
  expect(r.rows).toEqual([chans[6], chans[7]]);          // today []: a..f filled the cap as veto rows
});
it('an unjoined +H channel is not listed; a joined one is', async () => {                    // decided 2026-10-25
  // other (plain, HUB) creates pubOut and pubIn, sets +H on both, speaks in both; me joins pubIn and mine, speaks in mine
  expect((await targets(me, from, FUTURE, 10)).rows.sort()).toEqual([mine, pubIn].sort());   // today pubOut too
});
it('PM conversations are listed whichever half of the pair key the requester is', async () => {
  // three pool accounts sorted by name: lo, me, hi (all HUB); lo PMs me, then me PMs hi
  expect((await targets(me, from, FUTURE, 10)).rows).toEqual([hiNick, loNick]);   // green before and after: pins the index
});
it('a PM conversation only the leaf holds is listed on the hub when it is the newest', async () => {
  // r1 (account R, HUB) joins chan, says 'hub-side', QUITs; p (pool, LEAF) connects;
  // r2 (account R, LEAF) PMs p and QUITs; r3 (account R, HUB) joins chan
  const r = await targets(r3, from, FUTURE, 1);
  expect(r.rows.map(x => x.toLowerCase())).toEqual([pAccount.toLowerCase()]);   // today [chan]: the local page was full, no peer asked
});
```
  The hub names the leaf-only pair by `p`'s account because it holds none of the pair's rows (`replay_pm_display_nick`, `replay.c:352`; Findings 12).

  `chathistory-targets-end-tag.test.ts`: its first case (`a page filled by the local walk alone is not marked complete`) encodes the rule this task removes. Under this task a one-target page with limit 1 is complete once the peers have answered, or when coverage proves it. Replace that case with `a page with more eligible targets than the limit is not marked complete` (two channels, limit 1: one row, no end tag). The control case stays.
- [ ] **Step 2: Run, expect FAIL.** `CMocka pm_pair_index_cmocka` → no rule, or undefined `pm_pair_index_*`. Bed: case 1 `expected ['#…-f', '#…-e'] to equal ['#…-h', '#…-g']`; case 2 `expected [] to equal ['#…-g', '#…-h']`; case 3 lists `pubOut` as well; case 5 `expected ['#…'] to equal ['<account>']`. Case 4 and the rewritten end-tag file pass.
- [ ] **Step 3: Implement.**
  - `pm_pair_index.c` per the Interfaces. `db_fake.c` gains `db_iter_seek` (positions at the first key ≥ the given one).
  - `history.c`:
    - Open `pm_pairs` beside `targets`, and add `{ history_cf_pm_pairs, "pm_pairs", DB_CASEFOLD_ALL }` to the casefold list. Rows are written folded, and stores that already ran the one-time migration skip it.
    - Call `pm_pair_index_rebuild` after the migration.
    - `stage_target_stamp` stages the index rows when the pair key has no stamp yet, using the `db_get` it already does.
    - `history_cleanup_empty_targets` unstages them with the pair, in its second pass.
    - Add `history_target_latest` and `history_identity_pm_targets`.
  - `m_chathistory.c`:
    - `chathistory_targets`: `targets_collect(sptr)`, window, then `targets_federation_wanted`. The over-fetch goes.
    - `merge_targets` sorts an array with `qsort` and dedups after a sort by name; the bubble sort's "lists are small" premise is gone.
    - `complete_targets_fed` and the responder as in the Interfaces.
  - `replay.c`:
    - `replay_pm_pair_for_nick` reads `history_identity_pm_targets(<identity>, "0", "99999999999.999", 1, 0, …)`.
    - The auto-replay leg reads `history_identity_pm_targets(<identity>, since, now, 0, REPLAY_PM_TARGETS_MAX, …)`, so it gets the newest 200 rather than the alphabetically first.
    - `replay_pm_target_cb` goes if nothing else uses it.
- [ ] **Step 4: Rebuild; run CMocka `pm_pair_index_cmocka` and `db_casefold_cmocka`, then the bed file; expect PASS.** Regression, one file at a time:
  - every `chathistory-targets-*.test.ts`, plus `chathistory-target-case.test.ts`, `chathistory-pm-batch-target.test.ts` and `chathistory-pm-on-demand-target.test.ts`;
  - `chathistory-federation.test.ts`, `bouncer-pm-replay.test.ts` and `chathistory-replay-pipeline.test.ts`.
- [ ] **Step 5: Commit**
  - Worktree: `ircd/pm_pair_index.c include/pm_pair_index.h ircd/test/pm_pair_index_cmocka.c ircd/test/db_fake.c ircd/test/db_casefold_cmocka.c ircd/Makefile.in ircd/test/Makefile.in ircd/history.c include/history.h ircd/m_chathistory.c ircd/replay.c`. Message `chathistory: TARGETS looks up the requester's own targets, not every target on the server` + `Skew: SKEW-SAFE`.
  - Testnet: both test files, `docs/features/chathistory.md` and `P10_PROTOCOL_REFERENCE.md`, with the same skew line.

**Not here (registered in `deferred-items.md`):**
- The cost is now the requester's own targets: one point read per channel and per PM pair. An account with thousands of PM pairs pays thousands of reads per TARGETS. A time-ordered per-identity index would bound that, at two extra writes per PM row; build it only if a real account needs it.
- A server holding none of a PM pair's rows names the pair by the other party's account. When the other party is a session id, it does not list the pair at all. Fixing that needs the responder to send the name, a new field and so CAPABILITY-GATED.

---

## Self-review

- **Coverage of the spec.**
  - 1.6: tags (Tasks 1, 2), gaps (Tasks 8, 9 / D2), REDACT local miss (Task 4), `ms_kick` (Task 3).
  - Tier 2: latency and slots (Task 9; depends on D2), catch-up watermark / U / orphans / re-send (Tasks 5, 6), presence cap (Task 7), webpush (Task 10 / D-W).
  - Beyond the spec (added 2026-10-25): TARGETS selection, federation and +H listing (Task 11).
  - Not here (other owners or registered): F1's 5-minute purge stall ([[purge-mainloop-stall]]); msgid unification of PM relays (W2 0.4c); `,C` framing (W1).
- **Names checked across tasks:**
  - `add_fed_message(..., client_tags)` (T2) is used by the R/B/Z receivers only.
  - `redact_announce_local` (T4) is used by T4 and by `redact_apply_row` (T5).
  - `rdx_watermark_decide` (T5) consumes `req->cut`, which T6 sets.
  - `cov_*` (T8) are consumed only by T9's `history.c`.
  - `channel_has_local_interest` (T9) replaces the inline gate in `ircd_relay.c` and feeds the hooks.
  - `history_coverage_covers` (T9) is also consumed by T11's `targets_federation_wanted`, and `req->cut` (set by T6's `U`) by T11's completeness rule.
  - `pm_pair_index_*` (T11) are consumed only by T11's `history.c`; `history_identity_pm_targets` by `m_chathistory.c` and `replay.c`.
- **Proportion.** The tasks give signatures, tests and anchors only; the only code bodies are tests.

## Findings that correct or extend the audit (for the coordinator)

1. "Short page or known absence" vs "full pages skip no-member periods": both are true. A known absence is a storage peer's [SQUIT, relink) window, never membership.
2. The local-interest gate covers single-line PRIVMSG/NOTICE only. TAGMSG, remote multiline, events and REDACT store whenever received.
3. `ms_kick` never stores: confirmed. On prod today F1 also lacks every KICK that arrives from L, X3's included. Not only F2.
4. "Watermark advances on E 0 from a peer without D support" cannot happen between two ≥4d5a935 servers. The live hazards are `E 0` from a responder with no store and a new one: after 8 truncated rounds the watermark jumps to the round's start time (`m_chathistory.c:4465`) and skips unfetched rows.
5. Orphan REDACT rows come mostly from the live path: `ms_redact` on every fork server, for every channel, +P included. First-link catch-up is the smaller source.
6. `complete_redact_fed` (new findings): it leaves the client msgid override armed (`:5386`, never cleared), uses `<msgid>`-only FAIL contexts, and has no type check, no unauthenticated-mask path and no idempotence.
7. Webpush "remote aliases count as held": they are untracked at the split. The primary decides alone, and its push is the far side's only delivery.
8. CH Z rows already contain the tags in the record; only R/B lose them. Multiline rows store no client tags anywhere, the origin included (not a relay gap).
9. `P10_PROTOCOL_REFERENCE.md` says "Each server stores all channel messages": wrong (Task 9 corrects it).
10. Pre-existing, not fixed here (register it): REDACT in a +P channel answers `UNKNOWN_MSGID` on any storage server, because no row exists.
11. TARGETS (2026-10-25, Task 11): the walk covers the whole server in key order, and the cap applies before the sort by time. Veto rows count toward the cap, the peers are skipped whenever the local page is full, and every active +H channel is listed to everyone. The `CH T` responder also never flags its own cut.
12. Pre-existing, registered: a server that holds none of a PM pair's rows names the pair by the other party's account, and drops it when the other party is a session id (`replay_pm_display_nick` reads local rows only).
