# S2S Wire Hygiene (W1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Legacy links get only untagged lines they understand, no client-tag payload ever sits in an S2S body, every S2S body is ≤510 bytes, and the fork's server reader accepts a full tagged line.

**Architecture:** Every per-link choice is `IsIRCv3Aware(cli_from(target))` (next hop), the rule the `serv_butone` family already follows (`send.c:1883`, `:2054`): the channel senders get the same second, untagged buffer. Client-only tags move from the body into the compact `,C` segment (receivers already read it for TAGMSG; multiline learns it first). One sender-side choke point (`msgq_vmake`) cuts any S2S body to 510 bytes at a UTF-8 boundary; the reader in `packet.c` stops cutting server lines at 512.

**Tech Stack:** C (Nefarious ircd, autotools), CMocka (`ircd/test/`), Vitest bed tests (`tests/src/`, Node/TypeScript), Docker bed via `scripts/dc.sh`.

**Spec:** `.claude/para/projects/s2s-second-fork-server-audit-2026-10.md` (items 1.5, 0.1, 1.4, Tier-2 "Noise toward L", pre-#114 +H/+P), sequenced by `.claude/para/projects/2026-10-24-s2s-fix-roadmap.md`.

**Branch:** `fix/s2s-w1-wire-hygiene`, worktree `$WT` = `$SCRATCH/s2s-w1` (`$SCRATCH` = the executing session's scratchpad). W2 continues on this same branch. Paths below: `$WT/...` = nefarious worktree, `tests/...` = `/home/ibutsu/testnet/tests/...`. Line numbers are @`4d5a935`.

## Global Constraints

- **Base and branches (user 2026-10-24):** one branch per workstream off `upstream/ircv3.2-upgrade` @ `4d5a935`, in its own worktree under the session scratchpad. No hardening twin. Ship = rebase onto the current `upstream/ircv3.2-upgrade`, re-test, fast-forward push to evilnet only (`git push upstream fix/s2s-w1-wire-hygiene:ircv3.2-upgrade`), only on the user's go. Bed = `git -C /home/ibutsu/testnet/nefarious checkout --detach <sha>` at the commit under test, then rebuild both images.
- **Read first:** `.claude/skills/nefarious-codebase`, `p10-protocol`, `test-writing`; any change to `bounce_*`/BS/BX also `bouncer-architecture` (hard invariants) and gets a bouncer-analyst pass.
- **Legacy peers never receive a token or tag they do not understand** — decide by `IsIRCv3Aware(<next hop>)` (`cli_from(target)`), never by "legacy drops it".
- **One event = one msgid and one time** across stored rows, live `@time`, presence and every relay path.
- **Per-user S2S state is addressed by account when authenticated, else session id** — never nick, never numeric.
- **Version skew is standing.** Every wire change is classed **SKEW-SAFE** (sender-local or receiver-local), **RECEIVER-FIRST** (the receiver accepts the new form in an earlier commit than any sender emits it), or **CAPABILITY-GATED**; the class goes in the commit message.
- **TDD:** failing test first. CMocka for self-contained C logic; Vitest bed tests run from `tests/` one file at a time (`IRC_HOST=localhost timeout 400 npm test -- src/<path>`), never the full suite, never two runs at once.
- **Bed = the prod graph:** hub `nefarious` (Bj, port 6667) = F1; leaf `nefarious2` (port 6668) = F2; stock slot `nefarious-upstream` (port 6671, `upstream.fractalrealities.net`) = L; X3 behind the slot. Rebuild BOTH fork images for any cross-server change (`scripts/dc.sh -l build nefarious nefarious2 && scripts/dc.sh -l up -d`), confirm each runs the new binary (`docker exec nefarious readlink /home/nefarious/bin/ircd`, same for `nefarious2`). After a hub restart, oper `CONNECT upstream.fractalrealities.net` and `CONNECT leaf.fractalrealities.net`. The slot includes #114 and shares the host clock.
- **Commits:** local commits per task, named files only, never `data/` confs. C goes on the worktree branch; tests are committed in `/home/ibutsu/testnet` (local, unpushed). Commit message: subject, body, last body line `Skew: <CLASS>`, then the session's `Co-Authored-By` trailer.

`… npm test -- <file>` abbreviates `cd /home/ibutsu/testnet/tests && IRC_HOST=localhost timeout 400 npm test -- <file>`.

**Bed cadence:** the bed only ever runs a commit (CLAUDE.md: detached HEAD, never uncommitted diffs). So in every task the C commit is made locally *before* the green run: commit, `git -C /home/ibutsu/testnet/nefarious checkout --detach $(git -C $WT rev-parse HEAD)`, rebuild both images, confirm binaries, re-`CONNECT` slot and leaf if the hub restarted, run; if red, fix, `git -C $WT commit --amend`, rebuild. The red run happens on whatever image the bed runs before the task's C change. Rebuilds may be batched across consecutive tasks, but every task's test must be seen red before its implementation and green after. "Rebuild both images; run" below means this whole sequence, using the file list and message from that task's Commit step; the Commit step then only adds the test commit in testnet.

## Review Focus

1. **Client-tag values containing `,` (and a `,S…` look-alike)** — legal in IRCv3, they split the `,C` segment today and can forge a session-id hint. Pinned by Task 4's test.
2. **A multi-byte UTF-8 character straddling the 510-byte S2S cut** — the cut must drop the partial sequence. Pinned by Task 3's CMocka and bed tests.
3. **A fork peer on an older commit during skew** still sends TAGMSG/ML with body-form `@tags` — receivers must keep the `parv[1]=='@'` (`m_tagmsg.c:412`) and `parv[2][0]=='@'` (`m_batch.c:2761`) branches. Pinned by a grep step in Tasks 5 and 6.
4. **Service forwarding** (`Forwards { "." = "x3.services"; }` on the bed, X3 behind the slot) — the forward copy is chosen by its own next hop. Pinned by Task 1's test.
5. **A numeric reply to a legacy-side user while the link stash holds a minted msgid** (`reply_tags`, `ircd_reply.c:135-144`) — no deterministic bed trigger exists (needs an F1/L channel-state desync after the mint at `ircd_relay.c:862`, refusal at `:925`); covered by Task 1's code change and review, and by Task 1's test asserting zero tagged lines on the slot.

---

### Task 1: Legacy links get untagged channel copies (audit 1.5 — live on prod, ships alone)

**Files:**
- Modify: `$WT/ircd/send.c:2926-2944` (server buffers), `:2989-2995` (member loop, server arm), `:2997-3003` (service forward), `:3018-3020` (cleanup) in `sendcmdto_channel_butone`; `:3100-3141`, `:3191-3214`, `:3216-3225`, `:3227-3234` in `sendcmdto_channel_butone_with_client_tags`
- Modify: `$WT/ircd/ircd_reply.c:135-144` (`reply_tags` remote branch)
- Create: `tests/src/helpers/s2s-wire.ts`; Modify: `tests/src/helpers/index.ts` (export it)
- Test: `tests/src/ircv3/s2s-legacy-untagged.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces (tests, used by every later W1/W2 task):
  - `SLOT = { container: 'nefarious-upstream', name: 'upstream.fractalrealities.net', port: 6671 }`, `LEAF_NAME = 'leaf.fractalrealities.net'`
  - `parsedServerLines(container: 'nefarious' | 'nefarious2' | 'nefarious-upstream', sinceIso: string): string[]` — the text after `Server Parsing: ` in `docker logs --since <sinceIso> <container>` (stdout+stderr, `execFileSync`/`spawnSync`, no shell), oldest first. Every bed ircd runs `-x 8` with `--enable-debug`, so each parsed S2S line is logged exactly as the reader kept it.
  - `connectClient(server: ServerConfig, nickPrefix: string, caps: string[]): Promise<RawSocketClient>` — CAP LS/REQ/END, register `uniqueNick(nickPrefix)`, wait 001, settle 300 ms.
  - `connectSlotClient(nickPrefix: string): Promise<RawSocketClient>` — `connectClient` on port 6671; throws "the bed must be the prod graph (stock slot on 6671)" when unreachable (no silent skip).
  - `createIrcOper(server: ServerConfig): Promise<RawSocketClient>` — `OPER ${IRC_OPER.name} ${IRC_OPER.password}`, waits for 381.
  - `linkPresent(oper: RawSocketClient, serverName: string, timeoutMs = 3000): Promise<boolean>` — `LINKS` contains `serverName`.
  - `splitAndHeal(oper: RawSocketClient, serverName: string, during: () => Promise<void>): Promise<void>` — `SQUIT`, wait until `linkPresent` is false (≤20 s), sleep 3 s, `during()`, then always (`finally`) `CONNECT` and wait until `linkPresent` (≤60 s), sleep 2.5 s.
  - `longLine(prefix: string, marker: string, total = 510): string` — returns text `T` ending in `marker` with `(prefix + T).length === total` (ASCII `x` padding).
- Produces (C, used by W2): in both channel senders, server delivery picks `serv_mb_legacy` (untagged, primary numeric) for a member whose `cli_from()` is not IRCv3-aware, else the existing alias/`,C`/tagged choice.

- [ ] **Step 1: Set up the worktree and write the failing test**

`git -C /home/ibutsu/testnet/nefarious fetch upstream && git -C /home/ibutsu/testnet/nefarious worktree add -b fix/s2s-w1-wire-hygiene $SCRATCH/s2s-w1 upstream/ircv3.2-upgrade`, confirm `git -C $WT rev-parse --short HEAD` is `4d5a935` (or report the newer tip). Write the helper, then:

```ts
describe('legacy links get untagged copies (audit 1.5)', () => {
  it('the stock slot parses no tagged line for a shared channel, and a 510-byte line arrives whole', async () => {
    const since = new Date().toISOString();
    const chan = uniqueChannel('l15');
    const slot = await connectSlotClient('l15s');
    const hub = await connectClient(PRIMARY_SERVER, 'l15h', ['message-tags']);
    slot.send(`JOIN ${chan}`); hub.send(`JOIN ${chan}`);
    await slot.waitForJoin(chan); await hub.waitForJoin(chan); await sleep(1000);
    hub.send(`PRIVMSG ${chan} :short probe`);
    hub.send(`PRIVMSG ${chan} :${longLine(`PRIVMSG ${chan} :`, 'END-OF-LONG-PROBE')}`);
    hub.send(`NOTICE ${chan} :notice probe`);
    hub.send(`@+draft/react=x PRIVMSG ${chan} :ctag probe`);   // _with_client_tags path
    hub.send(`PRIVMSG ${chan} :.svc probe`);                   // Forwards "." -> x3.services, behind the slot
    await sleep(2000);
    const ours = parsedServerLines(SLOT.container, since).filter(l => l.includes(chan));
    expect(ours.length, 'the slot parsed nothing for the channel').toBeGreaterThanOrEqual(5);
    expect(ours.filter(l => l.startsWith('@')), 'tagged lines reached the legacy slot').toEqual([]);
    expect(ours.some(l => l.endsWith('END-OF-LONG-PROBE')), 'the 510-byte line was cut').toBe(true);
  }, 60000);
});
```

- [ ] **Step 2: Run it on the current bed to verify it fails**

Run: `cd /home/ibutsu/testnet/tests && IRC_HOST=localhost timeout 400 npm test -- src/ircv3/s2s-legacy-untagged.test.ts`
Expected: FAIL — `tagged lines reached the legacy slot: expected [ '@A… P #l15… :short probe', … ] to deeply equal []` (matches the 18:20 UTC probe).

- [ ] **Step 3: Implement the per-link choice in both channel senders and `reply_tags`**

In each sender, when a tagged server buffer was built, also build `serv_mb_legacy = msgq_make(&me, "%C %s %v", from, tok, &vd)` (eagerly, as the `serv_butone` family does; skip it when tags are off and `serv_mb` is already untagged). Server-arm selection, in this order:

| next hop `link = cli_from(member->user)` | buffer |
|---|---|
| `!IsIRCv3Aware(link)` and `serv_mb_legacy` | `serv_mb_legacy` (never an alias numeric: aliases never reach legacy peers, invariant #10) |
| `link == primary_dir` | existing alias choice (`serv_mb_alias_v3` / `serv_mb_alias`) |
| otherwise | existing (`serv_mb_v3` if aware and built, else `serv_mb`) |

Service forward: same rule with `link = cli_from(service)` (replaces `IsIRCv3Aware(service)` at `:3221`, which tested X3 itself, not its next hop). `msgq_clean(serv_mb_legacy)` with the others.
`reply_tags`: the remote branch also requires `IsIRCv3Aware(cli_from(to))`.

Decision recorded: do **not** use `msgq_strip_tags` (`msgq.c:669`, no callers). It re-parses a finished buffer, returns NULL for untagged input (an extra branch per call site), and the `serv_butone` family already builds its legacy twin from the format arguments — one reviewed idiom across every S2S sender. Leave `msgq_strip_tags` as is (removal is not this task).

- [ ] **Step 4: Commit the C change**

```bash
git -C $WT add ircd/send.c ircd/ircd_reply.c
git -C $WT commit -m "send: legacy links get untagged channel copies (audit 1.5)" -m "<why>" -m "Skew: SKEW-SAFE"
```

- [ ] **Step 5: Rebuild both images (bed at that SHA) and verify it passes**

Run: same command as Step 2. Expected: PASS. Then commit the test:

```bash
git -C /home/ibutsu/testnet add tests/src/helpers/s2s-wire.ts tests/src/helpers/index.ts tests/src/ircv3/s2s-legacy-untagged.test.ts
git -C /home/ibutsu/testnet commit -m "tests: legacy links get untagged channel copies (audit 1.5)"
```

- [ ] **Step 6: Ship alone (only on the user's go)**

`git -C $WT fetch upstream && git -C $WT rebase upstream/ircv3.2-upgrade`; re-run Step 2's command on a bed built from the rebased SHA (PASS); `git -C $WT push upstream fix/s2s-w1-wire-hygiene:ircv3.2-upgrade`. Push note: "SKEW-SAFE; L stops parsing `@A` tags; messages near 510 bytes no longer lose their tail on L/X3." Later tasks continue on the same branch.

---

### Task 2: The fork's server reader keeps a full tagged line (audit 1.4)

**Files:**
- Modify: `$WT/ircd/packet.c:104` (`server_dopacket` bound)
- Test: `tests/src/ircv3/s2s-reader-full-line.test.ts`

**Interfaces:**
- Consumes: `connectClient`, `longLine` (Task 1).
- Produces: **reader contract** — a fork server's `server_dopacket` keeps a server line of up to `FULL_MSG_SIZE - 1` (8702) bytes, tags included; `recv_classify` still kills a link whose tag region exceeds 8191 or whose body exceeds 512. Consumed by Tasks 5 and 6 (tag regions over ~480 bytes) and by **W5 Task 2** (`2026-10-24-s2s-w5-history-federation.md`).

Per-region caps already exist at 4d5a935 (`recv_classify.c:28-43`: server tag region ≤8191, body ≤512, link killed above); only the reader bound is left. Residue (record, do not fix): a line at both caps (8191 + 1 + 512 = 8704) still loses 2 bytes in the 8703-byte `con_buffer`; no fork sender comes near it (tags ≤ ~4.2 KB). `connect_dopacket` keeps `BUFSIZE` (handshake lines are untagged).

- [ ] **Step 1: Write the failing test**

```ts
it('a 510-byte channel message from a leaf user reaches a hub client whole', async () => {
  const chan = uniqueChannel('l14');
  const hub = await connectClient(PRIMARY_SERVER, 'l14h', ['message-tags', 'server-time']);
  const leaf = await connectClient(SECONDARY_SERVER, 'l14l', ['message-tags']);
  hub.send(`JOIN ${chan}`); leaf.send(`JOIN ${chan}`);
  await hub.waitForJoin(chan); await leaf.waitForJoin(chan); await sleep(1000);
  const text = longLine(`PRIVMSG ${chan} :`, 'END-OF-LONG-PROBE');
  leaf.send(`PRIVMSG ${chan} :${text}`);
  const m = await hub.waitForParsedLine(x => x.command === 'PRIVMSG' && x.params[0] === chan, 5000);
  expect(m.params[1]).toBe(text);
}, 30000);
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd /home/ibutsu/testnet/tests && IRC_HOST=localhost timeout 400 npm test -- src/ircv3/s2s-reader-full-line.test.ts`
Expected: FAIL — received text is 22 bytes short (the leaf sends 24 tag bytes + a 510-byte body; the hub keeps 512).

- [ ] **Step 3: Implement** — `server_dopacket`: advance `endp` while `endp < client_buffer + FULL_MSG_SIZE - 1` (room for the NUL in `con_buffer[FULL_MSG_SIZE]`, `client.h:426`). Comment the 8704-vs-8702 residue above.

- [ ] **Step 4: Rebuild both images, run Step 2's command.** Expected: PASS.

- [ ] **Step 5: Commit** — `git -C $WT add ircd/packet.c`, message "packet: a server line may use the full IRCv3 size (audit 1.4)", `Skew: SKEW-SAFE (receiver-local)`; commit the test in testnet.

---

### Task 3: Every S2S body is ≤510 bytes, cut at a UTF-8 boundary (audit 0.1, sender cap)

**Files:**
- Modify: `$WT/ircd/ircd_string.c` (new function after `ircd_utf8_clamp`, `:514-530`), `$WT/include/ircd_string.h:38`
- Modify: `$WT/ircd/msgq.c:347-353` (`msgq_vmake` clamp; add `#include "client.h"`, `"ircd_string.h"`)
- Test: `$WT/ircd/test/ircd_string_cmocka.c` (new cases + registration near `:871`); `tests/src/ircv3/s2s-body-cap.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers; Task 2 (the NOTICE case is observed on the hub).
- Produces: `size_t ircd_line_body_clamp(const char *line, size_t len, size_t body_max);` — pure: if `line[0]=='@'` the body starts after the first space (no space → return `len`); if the body is longer than `body_max`, return the length that keeps `body_max` body bytes minus any trailing partial UTF-8 sequence (back off while the byte at the cut is `10xxxxxx`); otherwise `len`. `msgq_vmake` applies it with `BUFSIZE - 2` to every line whose `dest` is a server or `&me` (`dest && (IsServer(dest) || IsMe(dest))`), tagged or not, after the existing clamps. Client-bound lines keep today's rule.

**DECIDED (user, 2026-10-24): (b) the ML framing moves into the tag region** — see the Task 5 revision. Context: for multiline the 16-byte framing overhead means every ML line over ~494 bytes is cut on the other fork server (start and continuation lines alike), so the options are (a) truncate as below, (b) move the ML framing (batch ref, +/c/- flag) into the tag region so the body fits like a PRIVMSG — the standing rule is "S2S body fixed at 512, growth goes in the tag region" ([[project-s2s-512-compression-rationale]]); RECEIVER-FIRST, extends Task 5 — or (c) send an over-long line as a line plus a continuation (costs a line against max-lines). The non-ML cases (NOTICE at 512) are out-of-spec client lines and truncate either way.

**Drafter's decision: truncate, do not FAIL.** Over-long S2S bodies come from server framing, not from an over-long client line: an ML start line adds 16 bytes over the client's `PRIVMSG` (`m_batch.c:1579-1585`; `<num> ML +<13-char batch> ` vs `PRIVMSG `), a NOTICE adds 1 (`<num> O ` vs `NOTICE `), and a client body may be 512 bytes (`recv_classify.c:43`, `msg_cap = BUFSIZE`, CR/LF uncounted) — so a 512-byte channel NOTICE becomes a 513-byte S2S body and drops the link at the peer (`s_bsd.c:1206-1207`). A FAIL would reject a line the client could not know was too long, and would have to be predicted in every handler for every relay form. Untagged S2S lines are already cut at 510 (`msgq.c:351`), so legacy links see exactly this behaviour today; one choke point covers every builder. The UTF-8 back-off also applies to the untagged copy so L and F2 receive identical text. Recorded, not done: a lossless ML split (an over-long ML line as a line plus a `c` continuation) — it costs a line against `MULTILINE_MAX_LINES` (`m_batch.c:2276`); add it to `.claude/para/areas/deferred-items.md`.

- [ ] **Step 1: Write the failing CMocka cases**

```c
static void test_line_body_clamp_tagged(void **s)   { /* "@Axx " + 600×'a' */ assert_int_equal(5 + 510, ircd_line_body_clamp(line, 605, 510)); }
static void test_line_body_clamp_untagged(void **s) { /* 600×'a' */            assert_int_equal(510, ircd_line_body_clamp(line, 600, 510)); }
static void test_line_body_clamp_fits(void **s)     { /* "@A " + 510×'a' */     assert_int_equal(513, ircd_line_body_clamp(line, 513, 510)); }
static void test_line_body_clamp_utf8(void **s)     { /* "@A " + 300×"é" */     assert_int_equal(3 + 508, ircd_line_body_clamp(line, 603, 509)); }
static void test_line_body_clamp_tag_no_space(void **s) { /* "@" + 700×'a' */   assert_int_equal(701, ircd_line_body_clamp(line, 701, 510)); }
```

- [ ] **Step 2: Write the failing bed tests** (`s2s-body-cap.test.ts`; a hub oper from `createIrcOper`; `afterAll` re-`CONNECT`s the leaf if `linkPresent` is false)

```ts
it('a multiline batch whose first line is at the client maximum keeps the hub-leaf link', async () => {
  // leaf: caps batch, draft/multiline, message-tags; hub observer: same + server-time; both in chan
  const first = longLine(`PRIVMSG ${chan} :`, 'END-FIRST');                 // client body 510 -> ML body 526
  leaf.send(`BATCH +ml1 draft/multiline ${chan}`);
  leaf.send(`@batch=ml1 PRIVMSG ${chan} :${first}`);
  leaf.send(`@batch=ml1 PRIVMSG ${chan} :second line`);
  leaf.send('BATCH -ml1');
  const b = await hub.waitForBatch('draft/multiline', 8000);
  const got = b.messages.map(m => m.params[1]);
  expect(first.startsWith(got[0])).toBe(true);
  expect(got[0].length).toBe(first.length - 16);
  expect(got[1]).toBe('second line');
  expect(await linkPresent(oper, LEAF_NAME)).toBe(true);
});
it('a 512-byte channel NOTICE from a leaf user keeps the link and arrives cut to a 510-byte S2S body', async () => {
  const text = longLine(`NOTICE ${chan} :`, 'END-NOTICE', 512);
  leaf.send(`NOTICE ${chan} :${text}`);
  const m = await hub.waitForParsedLine(x => x.command === 'NOTICE' && x.params[0] === chan, 5000);
  expect(m.params[1]).toBe(text.slice(0, text.length - 3));
  expect(await linkPresent(oper, LEAF_NAME)).toBe(true);
});
it('the S2S cut never splits a UTF-8 sequence', async () => {
  // pad the channel name so (500 - chan.length) is odd: byte 510 of "<num> O <chan> :" + é… lands inside an é
  const head = `NOTICE ${chan} :`; const text = 'é'.repeat(Math.floor((512 - head.length) / 2));
  leaf.send(`${head}${text}`);
  const m = await hub.waitForParsedLine(x => x.command === 'NOTICE' && x.params[0] === chan, 5000);
  expect(m.params[1]).not.toContain('�');
  expect(text.startsWith(m.params[1])).toBe(true);
});
```

- [ ] **Step 3: Run to verify both fail**

Run: `cd $WT && ./configure --enable-debug --with-maxcon=4096 >/dev/null && make -C ircd >/dev/null; make -C ircd/test ircd_string_cmocka && ircd/test/ircd_string_cmocka`
Expected: build FAIL — `implicit declaration of function 'ircd_line_body_clamp'`.
Run: `cd /home/ibutsu/testnet/tests && IRC_HOST=localhost timeout 400 npm test -- src/ircv3/s2s-body-cap.test.ts`
Expected: FAIL — `waitForBatch` times out and `linkPresent` is false (hub log `Excess Flood: S2S body exceeds 512`). This drops the bed's hub↔leaf link; tell other bed users first.

- [ ] **Step 4: Implement** `ircd_line_body_clamp` and the `msgq_vmake` call as specified in Interfaces.

- [ ] **Step 5: Verify** — the CMocka command prints `[  PASSED  ]` for all cases; rebuild both images; the Vitest command PASSES.

- [ ] **Step 6: Commit** — `git -C $WT add ircd/ircd_string.c include/ircd_string.h ircd/msgq.c ircd/test/ircd_string_cmocka.c`, message "msgq: an S2S body never exceeds 510 bytes (audit 0.1)", `Skew: SKEW-SAFE`; commit the test in testnet; add the ML-split line to `.claude/para/areas/deferred-items.md` (testnet commit).

---

### Task 4: `,C` is the last segment and takes the rest of the tag region (audit 0.1 — must land before any sender moves client tags into `,C`)

**Files:**
- Modify: `$WT/ircd/parse.c:1838-1885` (segment walk in `parse_server`; today `case 'C'` ends at the next comma, `seg_end = memchr(seg_data, ',', …)` at `:1851`)
- Modify (comment only): `$WT/ircd/send.c:584-598` (`format_s2s_tags_with_client` emit order)
- Test: `tests/src/ircv3/s2s-ctags-comma.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers.
- Produces: **`,C` contract** — a sender always emits `,C` as the last segment (rule stated at the emit site; `format_s2s_tags_with_client` already orders `,S` before `,C`); a receiver takes everything from after `,C` to the end of the tag region (`seg_end = tagend`) as the client-tag string and stops walking segments. Consumed by Task 5 (commit B), Task 6, and **W5 Task 2** (`2026-10-24-s2s-w5-history-federation.md`), all of which put client tags carrying arbitrary values into `,C`.

Class: RECEIVER-FIRST — it changes how receivers read `,C`; every commit that moves client tags into `,C` (Tasks 5B, 6, W5 Task 2) comes after it, and the push carrying those must follow a push of this task that both F1 and F2 run (or the user accepts that an older receiver cuts a comma-carrying value at the comma during skew — never a link loss). Existing senders are unaffected: they already emit `,C` last.

- [ ] **Step 1: Write the failing test**

```ts
it('a comma in a client-tag value crosses the link intact and cannot forge a ,S segment', async () => {
  const hub = await connectClient(PRIMARY_SERVER, 'ccs', ['message-tags']);
  const leaf = await connectClient(SECONDARY_SERVER, 'cco', ['message-tags']);
  /* both JOIN chan, settle 1000 ms */
  hub.send(`@+draft/react=a,Sforged,b PRIVMSG ${chan} :comma probe`);
  const m = await leaf.waitForParsedLine(x => x.command === 'PRIVMSG' && x.params[1] === 'comma probe', 5000);
  expect(m.tags['+draft/react']).toBe('a,Sforged,b');
});
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-ctags-comma.test.ts`. Expected: FAIL — `expected 'a' to be 'a,Sforged,b'`.
- [ ] **Step 3: Implement** the `case 'C'` change above and state the sender rule in a comment at `send.c:584-598` ("`,C` is always the last segment: receivers read it to the end of the tag region").
- [ ] **Step 4: Rebuild both images; run.** Expected: PASS.
- [ ] **Step 5: Commit** — `ircd/parse.c ircd/send.c`, "parse: the ,C segment is terminal; commas in client-tag values survive (audit 0.1)", `Skew: RECEIVER-FIRST (receiver half; senders: W1 Tasks 5B, 6, W5 Task 2)`.

---

### Task 5: Multiline start lines carry client tags in `,C` (audit 0.1)

> **REVISED 2026-10-24 (user decision on multiline length):** besides the client tags, every ML line (start, plain, `c` concat, end) moves its framing — the batch reference and its flag — into the tag region as a compact segment, `,M<flag><batchref>` (flag `+` start, `c` concat, `-` end, `.` plain), placed before `,C` (which stays last, Task 4). The body becomes `<num> ML <target> :<text>`, one byte longer than a PRIVMSG's, so a client line at the 510 maximum fits the fork receiver's 512-byte body cap: Task 3's sender clamp must allow 512 (not 510) toward an IRCv3-aware next hop and keep 510 toward a legacy one, and the ML test in Task 3 then expects the first line WHOLE (`expect(got[0]).toBe(first)`), not 16 bytes short. Commit A (receiver) accepts both forms: with a `,M` segment, flag and reference come from it and `parv[1]` is the target; without it, today's `parv[1]` = flag+reference. Commit B switches every ML sender (`m_batch.c` sites listed below plus the plain/`c`/`-` lines). Same class as before: RECEIVER-FIRST on commit A and Task 4. Add a bed case: a 3-line batch whose every line is 510 bytes arrives whole on the hub.

**Files:**
- Modify (commit A, receiver): `$WT/ircd/m_batch.c:2759-2768` (`ms_multiline` start-line parse)
- Modify (commit B, senders): `$WT/ircd/m_batch.c:1242-1251` (DM to alias server), `:1453-1461` (DM to remote target), `:1577-1585` (channel), `:2783-2792` (relay)
- Test: `tests/src/ircv3/s2s-ml-ctags.test.ts`

**Interfaces:**
- Consumes: `sendcmdto_one_tags_with_client(from, MSG_MULTILINE, TOK_MULTILINE, server, msgid, ctags, "+%s %s :%s", …)` (`send.c:1516`; builds `@A…,C<ctags>` toward an aware server and consumes the armed override); Tasks 2 and 3.
- Produces: `static void ml_send_start(struct Client *from, struct Client *server, const char *batch_ref, const char *target, const char *ctags, const char *text)` in `m_batch.c` — caller arms the msgid/time (`sendcmdto_set_s2s_tags`, or `sendcmdto_set_s2s_cptr(cptr)` at the relay) before calling; used by all four sites.

Receiver check (decides the class): `ms_multiline` reads client tags only from body form (`parv[2][0]=='@'`, `:2761`) and never reads `cli_s2s_client_tags` — so receivers must learn `,C` first. Commit A is the receiver half; commit B is RECEIVER-FIRST on commit A and Task 4. Push both together only if the user accepts that, during skew, an older receiver drops ML client tags (no link loss: Task 3 caps the body); otherwise push A (with Task 4), deploy it on F1 and F2, then push B.

- [ ] **Step 1: Write the failing test**

```ts
it('a multiline batch keeps its client tags and its first line when both are long', async () => {
  const pad = 'p'.repeat(100);
  const first = longLine(`PRIVMSG ${chan} :`, 'END-FIRST', 470);       // ML body 486: fits only without body tags
  leaf.send(`@+example.com/pad=${pad} BATCH +ml2 draft/multiline ${chan}`);
  leaf.send(`@batch=ml2 PRIVMSG ${chan} :${first}`);
  leaf.send(`@batch=ml2 PRIVMSG ${chan} :tail`);
  leaf.send('BATCH -ml2');
  const open = await hub.waitForParsedLine(x => x.command === 'BATCH' && x.params[1] === 'draft/multiline', 8000);
  expect(open.tags['+example.com/pad']).toBe(pad);
  const b = await hub.waitForBatch('draft/multiline', 8000);
  expect(b.messages[0].params[1]).toBe(first);
});
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-ml-ctags.test.ts`. Expected: FAIL — first line short by 95 bytes (119 bytes of body-form tags pushed the ML body to 605; Task 3 cut it to 510).
- [ ] **Step 3: Commit A** — in `ms_multiline`, when a start line has no `@` param, take `client_tags = cli_s2s_client_tags(cptr)` if non-empty; keep the `parv[2][0]=='@'` branch. Commit `ircd/m_batch.c`, "multiline: read start-line client tags from ,C (audit 0.1, receiver)", `Skew: RECEIVER-FIRST (receiver half; sender: commit B)`.
- [ ] **Step 4: Commit B** — add `ml_send_start`, route the four sites through it (body never carries `@ctags`). `grep -n "parv\[2\]\[0\] == '@'" ircd/m_batch.c` still matches (older senders). Commit "multiline: send start-line client tags in ,C (audit 0.1)", `Skew: RECEIVER-FIRST (receivers: commit A + Task 4)`.
- [ ] **Step 5: Rebuild both images; run.** Expected: PASS. Commit the test in testnet.

---

### Task 6: TAGMSG carries client tags in `,C`; a DM TAGMSG goes only toward an aware next hop (audit 0.1 + noise)

**Files:**
- Modify: `$WT/ircd/send.c` (new override next to `s2s_sessid_override`, `:139-144`, setter near `:231-237`; consumed in `sendcmdto_serv_butone_v3` `:2122-2172`; cleared in the other three `serv_butone` variants' override-clear blocks), `$WT/include/send.h:91`
- Modify: `$WT/ircd/m_tagmsg.c:288-293` (channel), `:330-334` (DM), `:452-453` (relay, channel), `:484-487` (relay, DM)
- Test: `tests/src/ircv3/s2s-tagmsg-ctags.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers; Task 2 (lines over 512 bytes); `sendcmdto_one_tags_with_client` (`send.c:1516`).
- Produces: `void sendcmdto_set_s2s_client_tags(const char *client_tags);` — stores the pointer (caller's buffer outlives the call); `sendcmdto_serv_butone_v3` builds its tag prefix with `format_s2s_tags_with_client` into a 4200-byte buffer when it is set, then clears it; every other `serv_butone` variant clears it unconsumed. W2 Task 1's reset also clears it.

Sites: channel origin arms `set_s2s_tags` + `want_s2s_tags(1)` + `set_s2s_client_tags(client_tags)`, sends `"%s"` with the channel name. Channel relay (`:452`) does the same with `sendcmdto_set_s2s_cptr(cptr)` instead of `set_s2s_tags` (today it relays untagged, losing the msgid). DM origin and DM relay: only when `IsIRCv3Aware(cli_from(acptr))`, arm (`set_s2s_tags(dm_ms, dm_msgid)` / `set_s2s_cptr(cptr)`) and call `sendcmdto_one_tags_with_client(sptr, MSG_TAGMSG, TOK_TAGMSG, acptr, msgid, client_tags, "%C", acptr)`; a legacy next hop gets nothing (it has no TAGMSG). Keep the `parv[1][0]=='@'` branch in `ms_tagmsg` (`:412`).

Class: RECEIVER-FIRST — `ms_tagmsg` reads `,C` since `3bf7fa8` (2026-04-29), on every fork server ≥ 4d5a935; a value with a comma needs Task 4 on the receiver, and a line over 512 bytes needs Task 2. An older receiver cuts such a value at its comma or drops such a line — never loses the link (today: link lost).

- [ ] **Step 1: Write the failing test**

```ts
const big = 'b'.repeat(3000);
it('a channel TAGMSG with a 3000-byte client tag crosses leaf to hub and the link stays', async () => {
  leaf.send(`@+example.com/big=${big} TAGMSG ${chan}`);
  const m = await hub.waitForParsedLine(x => x.command === 'TAGMSG' && x.params[0] === chan, 5000);
  expect(m.tags['+example.com/big']).toBe(big);
  expect(await linkPresent(oper, LEAF_NAME)).toBe(true);
});
it('a DM TAGMSG with a 3000-byte client tag reaches a hub user', async () => {
  leaf.send(`@+example.com/big=${big} TAGMSG ${hub.nick}`);
  const m = await hub.waitForParsedLine(x => x.command === 'TAGMSG' && x.params[0] === hub.nick, 5000);
  expect(m.tags['+example.com/big']).toBe(big);
});
it('a DM TAGMSG toward a stock-slot user never reaches the slot', async () => {
  const since = new Date().toISOString(); const slot = await connectSlotClient('tms');
  hub.send(`@+typing=active TAGMSG ${slot.nick}`); await sleep(1500);
  expect(parsedServerLines(SLOT.container, since).filter(l => / TM /.test(l))).toEqual([]);
});
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-tagmsg-ctags.test.ts`. Expected: FAIL — case 1 times out and the leaf link is gone (`Excess Flood: S2S body exceeds 512`); case 3 lists `… TM @+typing=active …`. (Drops the bed link; warn bed users; `afterAll` re-CONNECTs.)
- [ ] **Step 3: Implement** as described.
- [ ] **Step 4: Rebuild both images; run.** Expected: PASS. `grep -n "parv\[1\]\[0\] == '@'" ircd/m_tagmsg.c` still matches.
- [ ] **Step 5: Commit** — `ircd/send.c include/send.h ircd/m_tagmsg.c`, "tagmsg: client tags ride ,C; DM TAGMSG only toward IRCv3-aware next hops (audit 0.1, noise)", `Skew: RECEIVER-FIRST (receivers: 3bf7fa8 + W1 Tasks 2, 4)`; test in testnet.

---

### Task 7: GITSYNC, MARK SSLCLIEXP/WEBSOCKET and the GITSYNC privilege stay off legacy links (noise)

> **Coordinator note 2026-10-24:** M0 (`fix/mark-origin` d74b243) rewrites the target lookup in every `ms_mark` branch; if M0 is on `ircv3.2-upgrade` first, re-anchor `m_mark.c:152/173` on it (the relay lines are unchanged).

**Files:**
- Modify: `$WT/ircd/m_gitsync.c:417-428` (`mo_gitsync` targeted), `:711-720` (`ms_gitsync` forward)
- Modify: `$WT/ircd/m_mark.c:152`, `:173`; `$WT/ircd/s_user.c:1046-1052`; `$WT/ircd/s_serv.c:438-446` (burst)
- Modify: `$WT/ircd/client.c:270-285` (priv table), `:345-397` (`client_send_privs`, `client_sendtoserv_privs`); `$WT/ircd/m_privs.c:154` (relay)
- Test: `tests/src/ircv3/s2s-legacy-noise.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers; `createWebSocketClient()` (`helpers/websocket-client.ts:497`); `sendcmdto_serv_butone_v3`, `sendcmdto_legacy_serv_butone`.
- Produces: `int priv_is_fork_only(const char *name);` (client.c; true for `GITSYNC`, the only priv missing from upstream's table) and `void privs_strip_fork_only(const char *in, char *out, size_t outlen);` (drops whitespace-separated tokens, with or without `+`/`-`, naming a fork-only priv; comma lists split too).

Rules: `mo_gitsync` refuses a target whose next hop is not aware with `send_reply(sptr, SND_EXPLICIT | ERR_NOSUCHSERVER, "%s :Server does not take GITSYNC over a legacy link", cli_name(acptr))`; `ms_gitsync` drops such a forward. SSLCLIEXP and WEBSOCKET marks use `sendcmdto_serv_butone_v3` live, and the burst sends them only when `IsIRCv3Aware(cptr)`. PRIVS: `client_send_privs` skips fork-only privs when `!IsIRCv3Aware(cli_from(to))`; `client_sendtoserv_privs` sends the full list via `_v3` and the stripped list via `sendcmdto_legacy_serv_butone` (call `_v3` first); `ms_privs` relays `buf` via `_v3` and `privs_strip_fork_only(buf)` via `sendcmdto_legacy_serv_butone` (skip the legacy send when the stripped list is empty). Upstream ignores unknown priv names (`U:client.c:416-430`) and unknown MARK types (`U:m_mark.c`), and drops `GS` as an unknown token — this is noise, not breakage.

- [ ] **Step 1: Write the failing tests**

```ts
it('GITSYNC aimed at the stock slot is refused with 402 and never sent', async () => {
  const since = new Date().toISOString(); const op = await createIrcOper(PRIMARY_SERVER);
  op.send(`GITSYNC ${SLOT.name} status`);
  const r = await op.waitForParsedLine(x => x.command === '402', 5000);
  expect(r.params[1]).toBe(SLOT.name);
  expect(parsedServerLines(SLOT.container, since).filter(l => / GS /.test(l))).toEqual([]);
});
it('opering up on the hub and on the leaf never shows the slot the GITSYNC privilege', async () => {
  const since = new Date().toISOString();
  await createIrcOper(PRIMARY_SERVER); await createIrcOper(SECONDARY_SERVER); await sleep(1500);
  const privs = parsedServerLines(SLOT.container, since).filter(l => / PRIVS /.test(l));
  expect(privs.length).toBeGreaterThan(0);
  expect(privs.filter(l => /GITSYNC/.test(l))).toEqual([]);
});
it("a WebSocket user's MARK WEBSOCKET reaches the leaf but not the slot, live and in a relink burst", async () => {
  const since = new Date().toISOString(); const ws = await createWebSocketClient(); /* register it */ await sleep(1500);
  expect(parsedServerLines('nefarious2', since).some(l => / MK \S+ WEBSOCKET /.test(l))).toBe(true);
  expect(parsedServerLines(SLOT.container, since).filter(l => / WEBSOCKET /.test(l))).toEqual([]);
  const since2 = new Date().toISOString();
  await splitAndHeal(await createIrcOper(PRIMARY_SERVER), SLOT.name, async () => {});
  expect(parsedServerLines(SLOT.container, since2).filter(l => / WEBSOCKET /.test(l))).toEqual([]);
}, 120000);
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-legacy-noise.test.ts`. Expected: FAIL — no 402 (and `… GS upstream… status` parsed); PRIVS lines contain `GITSYNC` (global opers hold it by default, `client.c:174-190`); slot parses `… MK <nick> WEBSOCKET …`.
- [ ] **Step 3: Implement** as described.
- [ ] **Step 4: Rebuild both images; run.** Expected: PASS.
- [ ] **Step 5: Commit** — the files above, "s2s: GITSYNC, fork MARKs and the GITSYNC privilege stay off legacy links (noise)", `Skew: SKEW-SAFE`; test in testnet.

---

### Task 8: `AWAY *` reaches legacy links as the configured word; the legacy-only sender never tags (noise)

> **Bouncer-analyst review 2026-10-24: OK with additions.** Coverage is complete (the four `m_away.c` sites + `bouncer_session.c:11273/11279`; pre-away at registration/revive goes through `away_apply`; AWAY is not in the burst; BX U `aw=` is fork-only and unaffected). Add: (1) a test case that reaches `:11279` through `bounce_recompute_session_away` — a two-device session, device A sends `AWAY *`, the present device B QUITs, the slot's WHOIS reads `Away`; (2) the helper must never be used with an explicit `s2s_alias_source` (only the first send consumes it; AWAY never arms one — keep it that way); (3) the substitution applies only to a fork-origin pre-away `*`: in the `ms_away` relay, a legacy user's literal `*` (arriving from a non-aware link) is relayed unchanged; (4) add `AWAY_STAR_MSG` (F1's value is what L shows) to the W6 config table.

**Files:**
- Modify: `$WT/ircd/m_away.c` (new helper near `away_text_for`, `:150-162`; sites `:404-407`, `:441-445`, `:562-565`), `$WT/include/s_user.h:101-103`
- Modify: `$WT/ircd/bouncer_session.c:11279` (bouncer effective-away broadcast) — bouncer-analyst pass
- Modify: `$WT/ircd/send.c:2252-2297` (`sendcmdto_legacy_serv_butone` tag block)
- Test: `tests/src/ircv3/s2s-legacy-away-star.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers; `createBouncerClient` (`helpers/bouncer.ts:287`).
- Produces: `void away_send_to_servers(struct Client *from, struct Client *one, const char *away);` — `NULL`/empty → `sendcmdto_serv_butone(from, CMD_AWAY, one, "")`; a non-star message → `":%s"` via `sendcmdto_serv_butone`; the star → `":*"` via `sendcmdto_serv_butone_v3`, then `":%s"` with `away_text_for(NULL, "*")` via `sendcmdto_legacy_serv_butone` (v3 first: it consumes the armed tags). `sendcmdto_legacy_serv_butone` never builds a tagged buffer: it clears every S2S override like the untagged branch of `sendcmdto_serv_butone` (`send.c:2002-2013`) and always sends `"%C %s %v"`.

Decision: a legacy peer gets `FEAT_AWAY_STAR_MSG` ("Away" on the bed, `data/ircd.conf:677`; `"*"` if the feature is empty), the same words a non-pre-away client on the fork sees (`away_text_for`, `m_away.c:150-162`; pinned for fork clients by `pre-away-star-wire.test.ts`). L stores and shows the text as-is, so the substitution must happen at F1.

- [ ] **Step 1: Write the failing test**

```ts
it("a lone AWAY * from a hub guest, a hub bouncer user and a leaf user reads as 'Away' on the slot, untagged", async () => {
  const since = new Date().toISOString(); const slot = await connectSlotClient('aws');
  const guest = await connectClient(PRIMARY_SERVER, 'awg', ['draft/pre-away']);          // m_away.c:445
  const bnc = await createBouncerClient(acc.account, acc.password, { extraCaps: ['draft/pre-away'] }); // m_away.c:406
  const leafU = await connectClient(SECONDARY_SERVER, 'awl', ['draft/pre-away']);        // ms_away relay, m_away.c:564
  for (const c of [guest, bnc.client, leafU]) c.send('AWAY :*');
  await sleep(1500);
  for (const nick of [guest.nick, bnc.nick, leafU.nick]) {
    slot.clearRawBuffer(); slot.send(`WHOIS ${nick}`);
    const w = await slot.waitForParsedLine(x => x.command === '301', 5000);
    expect(w.params[2], nick).toBe('Away');
  }
  expect(parsedServerLines(SLOT.container, since).filter(l => / A :/.test(l) && l.startsWith('@'))).toEqual([]);
});
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-legacy-away-star.test.ts`. Expected: FAIL — `expected '*' to be 'Away'`.
- [ ] **Step 3: Implement** the helper, route the four sites through it, and strip the tag block from `sendcmdto_legacy_serv_butone` (update its header comment: BX P, SVSINFO, PRIVS, AWAY).
- [ ] **Step 4: Rebuild both images; run this test and `src/ircv3/pre-away-star-wire.test.ts`.** Expected: both PASS.
- [ ] **Step 5: bouncer-analyst pass** on the `bouncer_session.c:11279` change (invariant #10: the broadcaster may be a local alias; the helper keeps `sendcmdto_serv_butone`'s alias rewrite because `_v3` and `_legacy` both carry it).
- [ ] **Step 6: Commit** — `ircd/m_away.c include/s_user.h ircd/bouncer_session.c ircd/send.c`, "away: legacy links get the configured word for AWAY *; the legacy-only sender never tags (noise)", `Skew: SKEW-SAFE`; test in testnet.

---

### Task 9: Only `BX P` goes to legacy links (noise) — bouncer-analyst review required

> **Bouncer-analyst review 2026-10-24: OK with edits.** Nothing on the legacy side acts on C/X/N/U/V/K (L processes only P, `U:m_bouncer_transfer.c:69-156`; X3 applies only P, `x3 src/proto-p10.c:1771-1825`; design intent #7); the site list is complete; the `_v3` switch is mechanical; gating BX X leaves W3's 1.1 phantom paths unchanged. Gate by NEXT HOP (a destination behind L is unknowable: L re-emits SERVER flags as h/s/6/o only). Edits: (1) the "Unchanged" list: `:9231` is deleted by W3 Task 8 (R7) and `:10786` by W3 Task 11; W3's per-link legacy-face helper sends to links directly and is untouched by this task. (2) The BX set both plans agree legacy links get: BX P from `bounce_promote_alias` (`:5163`), the P relays (`:8174`, `:8183`, `:8308`) so promotions on F2 reach L through F1, W3's helper's per-link P, and ordinary Q. `:8613` (the `setup_local_alias` pair) is always a no-op on L (that alias is never N-introduced) — deleted with `:9231` in W3 Task 8. (3) Tests: add a positive control — QUIT the hub primary while a hub alias exists: the slot sees `BX P` and X3's numeric follows the alias — and a leaf-originated alias case exercising the relays `:9208`, `:9213`, `:9422`, `:9632`, `:9665` (the prod F2 shape). (4) Deployment rule (roadmap): fork servers stay contiguous; F2 has no connect block, backup autoconnect included, to any legacy server — behind L a fork server would get only BX P, which the fork handler does not swap in place (`:8170-8177`), giving the rdrake stale face and a KILL on the next nick change. (5) Register: the unknown-subcommand relay forwards only `parv[1]` (`:8115`).

**Files:**
- Modify (`sendcmdto_serv_butone` → `sendcmdto_serv_butone_v3`, same arguments): `$WT/ircd/bouncer_session.c` sites V `:936`, `:10761`, `:10772`; U `:1145`, `:5476`, `:5491`, `:7343`, `:7453`, `:9632`, `:9665`, `:10980`, `:11026`, `:11047`; C `:6657`, `:8603`, `:9208`, `:9213`; X `:9422`; N `:9481`; unknown-subcommand relay `:8115`; `$WT/ircd/s_misc.c:1010` (X); `$WT/ircd/s_user.c:1393` (N)
- Unchanged: every `P` site (`:5163`, `:8174`, `:8183`, `:8308`, `:10786`) and the legacy pairs (`:8613`, `:9231`); `sendcmdto_one` BX sites (burst `:3912-4055` already returns for non-aware peers, `:3881`; E/K/M sites address fork-only clients).
- Modify: `$WT/ircd/send.c:2085-2091` (the `_v3` comment: only BX P must reach legacy peers)
- Test: `tests/src/ircv3/s2s-legacy-bx.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers; `createSaslBouncerClient`, `bouncerEnableHold`, `bouncerDisableHold`, `getTestAccount`.
- Produces: legacy next hops receive BX only as `P`.

What L needs, from `U:m_bouncer_transfer.c`: it processes only `BX P` (membership swap or in-place numeric swap) and relays every subcommand unprocessed; X3 applies `P` and ignores C/X/N/U. Behind L sit only X3 and legacy leaves (no fork island), so non-P BX past F1 does nothing but cost bytes. Assumption for the analyst to confirm: no topology puts a fork server behind a legacy hop (upstream's own comment: "session transfers … can't cross a legacy server").

- [ ] **Step 1: Write the failing test**

```ts
it('an alias attach on the hub sends the slot no BX line other than P, while the leaf gets BX C', async () => {
  const since = new Date().toISOString();
  const p = await createSaslBouncerClient(acc.account, acc.password, {}); await bouncerEnableHold(p.client);
  const a = await createSaslBouncerClient(acc.account, acc.password, {});   // second hub connection: alias
  await sleep(1500); a.client.send('QUIT :bx probe'); await sleep(1500);
  expect(parsedServerLines('nefarious2', since).some(l => / BX C /.test(l))).toBe(true);
  expect(parsedServerLines(SLOT.container, since).filter(l => / BX /.test(l) && !/ BX P /.test(l))).toEqual([]);
}, 60000);
```

- [ ] **Step 2: Run to verify it fails** — `… npm test -- src/ircv3/s2s-legacy-bx.test.ts`. Expected: FAIL — the slot list contains `… BX C …` and `… BX U … cc=…`.
- [ ] **Step 3: Implement** the site changes listed.
- [ ] **Step 4: Rebuild both images; run this test plus `src/ircv3/bouncer-alias-remote-whois.test.ts` and `src/ircv3/bouncer-cross-server-promote.test.ts` (one at a time).** Expected: all PASS.
- [ ] **Step 5: bouncer-analyst pass** on the diff: invariants #10 (alias numerics never reach legacy peers) and the paired-BX-P rule; confirm 1.1's phantom paths (W3) are unchanged by gating BX X.
- [ ] **Step 6: Commit** — the files above, "bouncer: only BX P goes to legacy links (noise)", `Skew: SKEW-SAFE`; test in testnet.

---

### Task 10: Fork-only channel modes survive a TS loss to a legacy winner (pre-#114; core-P10 behaviour, pinned)

**Files:**
- Modify (comment only): `$WT/ircd/m_burst.c:372-375`, `$WT/ircd/m_join.c:665-668`
- Test: `tests/src/ircv3/s2s-legacy-ts-loss-modes.test.ts`

**Interfaces:**
- Consumes: `splitAndHeal`, `connectSlotClient`, `createIrcOper`, `connectClient`.
- Produces: nothing new.

Finding (contradicts the audit): both TS-loss paths — burst (`m_burst.c:361-395`) and JOIN-create (`m_join.c:659-690`) — wipe `mode.mode`, limit/key/passes/redirect, bans and op status, and never touch `mode.exmode`, where `+H` (`EXMODE_PUBLICHISTORY`) and `+P` (`EXMODE_NOSTORAGE`) live. Those two are the only channel modes pre-#114 L lacks (`U:` `5c548b2` adds exactly them). So the roadmap default "keep them" already holds, by code read; this task pins it. Upstream behaves the same for every exmode (+C, +N, +M, …) — inherited, not changed here.

- [ ] **Step 1: Write the test**

```ts
it('the hub keeps +H and +P when the stock slot wins the channel TS on relink', async () => {
  const chan = uniqueChannel('tsl'); const op = await createIrcOper(PRIMARY_SERVER);
  const slot = await connectSlotClient('tsls'); const hub = await connectClient(PRIMARY_SERVER, 'tslh', []);
  await splitAndHeal(op, SLOT.name, async () => {
    slot.send(`JOIN ${chan}`); await slot.waitForJoin(chan); await sleep(2000);   // older TS on L
    hub.send(`JOIN ${chan}`); await hub.waitForJoin(chan);                         // newer TS on the hub
    hub.send(`MODE ${chan} +mHP`); await sleep(500);
  });
  hub.send(`MODE ${chan}`); const m = await hub.waitForNumeric('324', 5000);
  expect(m.params[2], 'the TS loss ran: the hub lost its +m').not.toMatch(/m/);
  expect(m.params[2]).toMatch(/H/); expect(m.params[2]).toMatch(/P/);
}, 120000);
```

- [ ] **Step 2: Run it** — `… npm test -- src/ircv3/s2s-legacy-ts-loss-modes.test.ts`. Expected: PASS at 4d5a935. If it FAILS, stop: the wipe is somewhere this plan did not find, and changing TS-loss handling is core P10 — report to the user before writing code.
- [ ] **Step 3: Add the comment** at both wipe sites: exmodes are deliberately not wiped; fork-only `+H`/`+P` cannot be represented by a pre-#114 winner.
- [ ] **Step 4: Commit** — `ircd/m_burst.c ircd/m_join.c`, "burst/join: document that TS loss keeps extended modes (pre-#114 +H/+P)", `Skew: SKEW-SAFE (no wire change)`; test in testnet.

---

## Recorded, not in this plan

- `BX M` (`m_batch.c:357-361`) also carries client tags in its body; it is untagged, so `msgq` already caps it (no link loss) but the tags eat the text budget. Moving it to `,C` needs its receiver (`bouncer_session.c` `case 'M'`, `:8102`) — bouncer code, hand to W3. Add to `.claude/para/areas/deferred-items.md`.
- Lossless ML split (Task 3) and the 2-byte reader residue (Task 2): deferred-items register.
- An upstream-master PR for L's one-byte reader overrun is W6.
