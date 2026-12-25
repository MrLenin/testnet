# Channel metadata: LWW stamps, tombstones, and the TS rule

Metadata S2S audit 2026-11-23, item 1 (`.claude/para/areas/deferred-items.md`).
Owner's rulings 2026-11-24 ("go with your recommendations"):

- (a) channel keys get the same LWW stamps + tombstones as account keys; stamps
  kept in memory for unregistered channels too; same tombstone lifetime.
- (b) a channel that LOSES on channel TS in a burst drops its metadata like its
  modes and topic, including a +R channel's stored rows, and takes the winner's.
- (c) an unstamped channel row from an older fork peer counts as stamp 0 (it
  loses to any stamped row).

Code map: the 2026-11-24 explorer report (summary below). Branch:
`fix/md-channel-stamps` off the tip, own worktree. Test-first per step.

## Today (what breaks)

- Only wire form: `MD #chan key [*|P] :value` / `MD #chan key`. No stamp, no
  tombstone. `ms_metadata` never looks at channel TS.
- Burst (`send_channel_modes`, channel.c ~2010) sends live in-memory rows after
  BURST+TOPIC; never tombstones. So after a split each half takes the other's
  values (swap), and a delete made during a split is never learned.
- m_burst.c's TS-loss branch (~715-790) wipes modes/topic/bans, not metadata.
  When WE win, the loser's MD rows still arrive and apply. A +R winner persists
  them (`metadata_set_channel` -> `metadata_account_set_permanent`, fresh stamp).
- Every node mints its own stamp when it persists a +R row (+R hook, receive,
  `HISTORY SET`), so stored stamps disagree across servers.

## Design

1. **Wire.** `MD %<chan> <ms.logical.node> <key> <flags> [:piece]` — the
   stamped account form's grammar (`*`/`P`, `D` tombstone, `+` continuation,
   300-byte pieces) with sigil `%` + channel name. An old fork peer reads
   `%#chan` as a nick, finds none, drops it without relay (verify in the old
   `ms_metadata`). New `md_target_classify` kind `MD_T_CHANNEL_STAMPED`.
2. **Who gets which form.** Every IRCv3-aware (`v`) peer gets the stamped form
   only. No server flag and no legacy fallback for older fork builds (owner,
   2026-11-24: the fork adds nothing for old versions of itself). A legacy
   `MD #chan` row that still arrives merges at stamp 0.0.0 (ruling c).
3. **Memory.** `struct MetadataEntry` gains `struct md_stamp st`. A channel
   gains a tombstone list (`chptr->metadata_dead`: key + stamp + when), so an
   older live row cannot resurrect a delete. Tombstones expire after
   `metadata_tombstone_lifetime()` (the account rule), dropped lazily on walk
   and on channel destroy. User entries leave `st` zero (unused).
4. **Merge.** `metadata_channel_merge(chptr, key, &in)`: compare against the
   memory entry or tombstone with `md_lww_take`; for a +R channel with a store,
   persist under the INCOMING stamp (`metadata_account_merge(chname, ...)`, the
   target-agnostic store merge). Returns taken/same/kept like the account merge.
   Folds the stamp into the HLC (`hlc_global_receive`, with the ahead check).
5. **Origin writes** stamp once with `metadata_stamp_now()` and use that stamp
   in memory, store and wire: client SET/delete, client CLEAR (one stamp, a
   tombstone per key, plus the channel CLEAR floor, step 6), `HISTORY SET
   LIMIT|QUOTA` (m_history.c:149 — today its own relay line). The +R hook
   persists entries under their own stamps (not fresh ones);
   `metadata_channel_load` hydrates stamps (`metadata_account_foreach_version`).
6. **CLEAR floor.** Mirror the account `$cleared` floor for channels, and like
   the account one it never travels (`md_key_replicable()` refuses `$`): it
   lives on the server that ran the CLEAR (memory; +R: store too), which
   converts an older row reaching it into a tombstone at the floor and
   broadcasts that.
7. **Burst send.** Per channel after BURST+TOPIC, to v-peers: every live row
   and live tombstone, stamped (+ the floor).
8. **TS rule.** One function `metadata_channel_ts_lost(chptr)`: drop every
   memory entry, tombstone and floor; for a +R channel FORGET its store rows —
   value rows AND clock rows, no fresh `D` rows (a fresh tombstone would beat the
   winner's rows); tell local subscribers each key is gone. Called in
   m_burst.c's we-lose branch (channel existed: `creationtime > timestamp`), and
   the m_join.c server-JOIN wipeout (~623-657). When WE win: mark the link's
   burst for that channel lost (`cli_serv(link)->md_lost_chan = chptr`, set at
   that BURST, cleared at the link's next BURST line and at its END_OF_BURST);
   `ms_metadata` drops (no apply, no relay) channel rows from a bursting link
   for its marked channel. Equal TS: plain LWW merge.
9. **Receive.** Stamped channel twin of `ms_metadata_stamped`: parse, chunk
   (`md_chunk.account` widened from 16 to CHANNELLEN+1, `md_chunk_feed`'s name
   bound a parameter), clock-ahead refusal, floor conversion, receive check
   (item 3's `metadata_check_received`), merge, notify (vis-aware), relay. Channel unknown here: drop, no relay (as today).
10. **Hazards to close on the way:** the GET fallback (m_metadata.c ~577-637)
    re-fills memory from the store without stamps — load the stamp too; the
    tombstone purge and `metadata_clock_seed` already walk channel clock rows
    (fine). `metadata_account_clear` (used by -R and CLEAR) mints `D` rows with
    a fresh stamp — -R keeps that (every node applies the mode); TS loss must
    not use it.

Out of scope (noted): channel pulls (the burst carries every row of every
channel both sides hold); relocation does not carry metadata (low priority,
rename-relocate memory); a -R made during a split comes back with an equal-TS
burst's mode union (pre-existing mode behaviour).

## Tests (red first)

- CMocka `metadata_lww_cmocka`: `md_target_classify("%#c")` ->
  `MD_T_CHANNEL_STAMPED`; `"%"` invalid; chunk feed with a 200-byte channel
  name; name bound refused past it.
- CMocka (new or `metadata_store_cmocka`): channel merge — newer wins, older
  kept, tombstone blocks an older live row, tombstone expiry, floor conversion,
  stamp 0 loses to any stamp, +R store gets the incoming stamp, TS-lost forget
  leaves no clock row.
- Bed (`metadata-channel-s2s.test.ts`): (1) equal-TS split: set a key on each
  side of a split (SQUIT leaf), relink, both converge on the newer value; a
  delete during the split is learned. (2) TS loss: a fake P10 leaf
  (`helpers/fake-server.ts`) bursts the channel with a NEWER TS plus MD rows ->
  the hub ignores them; with an OLDER TS -> the hub drops its own keys and takes
  the fake's. (3) a legacy-form row (`MD #chan`) does not beat a stamped one. (4) +R channel: TS loss forgets stored rows (restart not needed:
  GET after the hub's channel recreate shows only the winner's).

## Deploy

Wire change: F1 and F2 both need it (W6 window; they move together).

## Status (2026-11-24)

Built on `fix/md-channel-stamps` (worktree `~/.cache/claude-scratch/6614fe8a/wt-chan`),
on the tip bd6e331e: 1e3b24ed (classify + chunk target), 5e5d8248 (memory/store
LWW), 4152fdfd (wire, writers, burst, TS rule). As built, beyond the design:
the GET fallback no longer copies a stored row into memory (it had no stamp);
`metadata_set_channel()` is a stamped write; an empty channel taking a younger
TS from a server JOIN keeps its metadata (not a TS loss).
Tests: CMocka (lww classify/chunk; 9 channel cases in metadata_store_cmocka),
all 120 suites green; bed `metadata-channel-stamps.test.ts` A-E red on the old
bed, A-G green on bed 903c75e6.
Known consequence of ruling (b): a channel restored at boot loses its first
burst (R34), so its rows come from the winner; a row written only on this
server during a split, before a restart, is gone.
