# Registered channels stay when empty — short design (2026-12-23)

Status: **approved by the user 2026-12-23 02:10; amended 03:18 by the user's decision "drop the
X3 task, keep the JOIN fix".** What is built now is the ircd fix under "Design: the JOIN fix".
Keeping registered channels moved to "Long term". Line numbers are the checkouts of 2026-12-23
(ircd `815d6197`, X3 `423fadc`, stock `nefarious-upstream`).

**Built 2026-12-23, nothing pushed:** the JOIN fix, on `fix/destruct-join-ts` (`28ecf67f`, on the
fork tip `815d6197`) and by hand on `fix/destruct-join-ts-master` (`bc8bbaa0`, off `master`
`aa169044`). Fork: five unit cases in `s2s_handlers_cmocka` (three red before the fix), and the bed
file `tests/src/ircv3/destruct-resync-join-ts.test.ts` (testnet `0a5e6ac5`; a, b, c red on the
bed's build, all four green on the fix). `master`: a unit case for the receiving side in
`burst_exmode_t` (red, then green), the receiving side also run on the bed through the stock slot
(case e, red then green); its sending side compiled, not run. The long-term keep rule is not built.

**After the independent review (same day):** the two edits stand. Three texts were untrue of the
code and are corrected on both branches (the "Known limit" below, a third sender of a JOIN with no
timestamp, what the DESTRUCT answer's MODE carries). The user then agreed (05:39, "yeah I guess") to a third edit: the KICK bounce's JOIN names the
timestamp too. Built on both branches: a unit case on the fork (`reveal_handlers_cmocka`, red then
green), a bed case (case f, red on the bed's unfixed build; its green run waits for the bed
re-test at ship), compiled only on `master`. Still open for the user: whether "the server's own
time" stays the value.

The user also said, of this whole document's plan: "This wasn't really what I had been looking to
plan though". What was wanted is the design under "Long term" and beyond it (services the ircd
manages itself, no single point of failure); that design is not written.

## Intent

A registered channel should not be destroyed because its last user left. Today the only thing
that keeps one alive is ChanServ sitting in it (`off_channel` unset). When ChanServ is not there
(X3 split or restarting, a suspended channel, and one day no X3 at all) the channel is destroyed,
and whoever re-creates it gets ops and a new timestamp, which on the fork also hides its history.

The user's rule (2026-12-23): someone who joins an empty registered channel sees its topic and
its modes and **gets no ops**, "because they have no access and the ircd has no way to know if
they do." ZANNELS is not the way: it "can really only work as intended with oplevels on … but
that doesn't work for us."

Long term (user, same day): **`z` and `R` effectively merge.**

Direction set later the same night (user, 03:05-03:13): services are to be managed by the ircd
with **no single point of failure**, and a design "can assume every server is a fork server,
that is the goal and will become true as prod-test proves its stability" (stability "in the S2S
sense"). So registered channels are not kept through X3; the servers will keep them themselves.

## Goals

1. The JOIN with no timestamp that the DESTRUCT resync sends can no longer make a channel at
   timestamp 0, on the fork and on `master`.
2. The long-term shape is written down with what it has to solve.

## Non-goals

- Any X3 change (dropped 03:18).
- Keeping registered channels now. It waits for every server being a fork server.
- Access lists or op-granting in the ircd (X3's successor; direction and findings in the memory
  note `project_x3_nefarious_merge.md`).
- Repairing or turning on ZANNELS. It stays as it is, off by default.
- Surviving a whole-network restart.

## Anti-goals

For the JOIN fix:
- A channel left at timestamp 0 by a JOIN on a server that has the fix.
- Any change to a JOIN that carries a timestamp, to a JOIN for a channel the server already
  has, or to `J 0`.
- A new line or field between servers.

For the long-term keep rule (kept from the approved design):
- A joiner of an empty registered channel getting ops by any path.
- Servers disagreeing about whether a registered channel exists.
- A registered channel's timestamp moving because it emptied.

## What exists today (read, not run)

- Two keep-alive mechanisms. **ZANNELS**: when a channel with no Apass empties, its modes, key,
  bans and invites are wiped (`channel.c:411`); with OPLEVELS off it is destroyed at once even
  with ZANNELS on (`:431`); the first joiner gets ops and the timestamp goes up by one
  (`m_join.c:225`); it expires after 1-2 minutes (channel under 48 h old) or 48 h. **`+z`**:
  `sub1_from_channel()` returns before any of that (`channel.c:381`); nothing is wiped, no ops
  are given, the timestamp does not move; only services (or a BURST) can set it
  (`channel.c:6022`). Stock has the same `+z`.
- X3 sets `+R` on every registered channel and `+z` only with `off_channel > 0`
  (`chanserv_marker_modes()`, `x3/src/chanserv.c:1271-1276`). A suspended channel keeps its
  markers; ChanServ is not in it (`:10289`). Unregistering clears both (`:1848`).
- X3 at link takes the timestamp its uplink bursts for a channel it knows
  (`proto-p10.c:2340-2343`) and strips `+R`/`+z` from a channel it has no registration for
  (`:2348-2364`). An empty channel is burst like any other (`s_serv.c:671`).
- A `-z` on an empty channel schedules a destruct event whatever ZANNELS says
  (`channel.c:6027`; also `m_burst.c:1313`, `m_rename.c:3745`). When it fires the server sends
  DESTRUCT. A server that gets a DESTRUCT for a channel that has members resends PART, then
  **JOIN with no timestamp**, then the modes (`m_destruct.c:158-164`). Where the PART empties
  and destroys the receiver's copy, that JOIN re-creates it at 0 (`m_join.c:563`); stock is the
  same. ircu gave such a channel a fixed future timestamp until 2005 (`ChangeLog:2086`).
- `+z` has a second owner: the relocation tombstone. It is `+z` and deliberately **not** `+R`
  (`+R` on a tombstone cancels it), and the engine recognises a tombstone by its `+z`
  (`m_rename.c:1350`, `:3734`).

## Approaches

1. **X3 sets `+z` on every registered channel.** Picked for the short term at 02:10; **dropped by
   the user at 03:18.** Once every server is a fork server the servers can keep any `+R` channel
   themselves with no X3 change, so this bought only the time until then, at the cost of an X3
   release. What dropping it costs (told to the user): nothing changes for users before then; an
   emptied registered channel is still destroyed whenever ChanServ is not in it.
2. **Fork servers keep any `+R` channel themselves, no `+z`.** No X3 change, but stock servers
   do not follow, so it is only sound with no stock server left. This is the long-term shape.
3. **Repair ZANNELS.** Ruled out: it wipes the modes and gives the first joiner ops by design.

## Design: the JOIN fix (ircd)

Own change branch off the fork tip; the same fix as a PR to evilnet `master`.

- The DESTRUCT resync's JOIN carries the channel's timestamp (`"%H %Tu"`).
- Receiving side, because unfixed servers keep sending the old form: a JOIN that makes a channel
  and carries no timestamp (or 0) does not leave it at 0. The channel is made at the server's
  own time, and the resync's following MODE line, which carries the real timestamp, re-dates it
  (checked when the plan was written: `channel.c:3738-3742`, `:6114-6117`).
- Known limit (corrected after the review; the first wording had both the trigger and the
  consequence wrong): the server's own time is a guess, and it has to be newer than the real
  timestamp for that MODE to correct it. With the server's clock behind by more than the
  channel's age, the guess is the older timestamp and the older one wins: the server sends the
  correcting MODE back reversed and stamped with the guess, its JOINs and BURSTs carry the guess,
  and the real channel takes it and loses the modes, ops and voices those take away. After a
  DESTRUCT that met a JOIN the channel is at least a minute old. After two DESTRUCTs that crossed
  and a CREATE (`m_destruct.c`'s second case), or at a KICK bounce, it can be seconds old, and a
  clock one second behind is enough. The servers still end on one timestamp, which a channel at 0
  did not.
- A third sender of a JOIN with no timestamp, found by the review: a KICK bounce (`m_kick.c`: the
  kicked member is sent back with a JOIN). It now names the channel's timestamp too. What that
  changes on a server that still has the channel: the JOIN is judged like any other, so an older
  timestamp wins there with a wipe, where the JOIN without one changed only the membership.
- Not covered: a BURST or CREATE that carries 0 still puts the receiving server's channel at 0, so
  a relink of a server holding a 0 moves the 0 across (its restart removes it).
- Test first: unit cases and a bed case that show the 0, then the fix.

## Long term

**The keep rule: a server keeps a channel because it is `+R`.** It needs every server to be a
fork server and nothing else: X3 already sets `+R` on every registered channel and needs no
change. Proposal of the plan author, not ruled on by the user: build it as the first long-term
piece and ship it switched off until every server is a fork server.

**`z` leaves the wire** after that, when relocation tombstones have their own keep-alive and
nothing sets `z` any more (X3 sets it with `off_channel`).

What this has to solve, as found today:
- **Tombstones.** They are kept by `+z` and must not be `+R`. Before `z` can go they need their
  own keep-alive (their record already exists) and another way to be recognised.
- **`-R` on an empty channel** must remove it. Today `-z` does that through a destruct event and
  DESTRUCT, the path with the crossing above. Every server applies the `-R` itself, so each
  could drop its own empty copy with no timer and no DESTRUCT; to be decided then.
- **Who may set `R`.** Opers with OPMODE and servers can; with the keep rule that makes a kept
  channel.
- **Ops in a kept channel.** The successor holds the access list on every server (direction
  above); until it does, nobody gets ops in an empty one.
- **Whole-network restart.** The registration's store re-creates the channel with its saved
  timestamp.

## Left to the builder

Nothing open: the receiving-side rule and where the crossing is produced (unit suite, and the
fake server on the bed) are settled in the plan.
