# Chat History

Implementation of `draft/chathistory` IRCv3 extension in Nefarious IRCd with federation support.

## Overview

Chathistory provides message replay functionality, allowing clients to retrieve messages sent while they were offline or before they joined a channel. Nefarious implements both local LMDB storage and cross-server federation.

## Architecture

### Local Storage

```
Client Request
      │
      ▼
┌──────────────────┐
│ CHATHISTORY cmd  │
│ (m_chathistory.c)│
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│   LMDB Storage   │
│ (history/*.mdb)  │
└──────────────────┘
```

### Federation (Multi-Server)

```
Client ─► Server A ─┬─► Local LMDB
                    │
                    └─► CH Q ─► Server B ─► CH R ─► Merge ─► Client
                              ├─► Server C ─► CH R ─┘
                              └─► Server D ─► CH R ─┘
```

## Feature Flags

### Storage Configuration

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CAP_chathistory` | TRUE | Enable capability advertisement |
| `FEAT_CHATHISTORY_STORE` | TRUE | Store messages locally |
| `FEAT_CHATHISTORY_MAX` | 100 | Max messages per request |
| `FEAT_CHATHISTORY_DB` | "history" | LMDB database path |
| `FEAT_CHATHISTORY_RETENTION` | 7 | Days to keep messages |

### Federation Configuration

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CHATHISTORY_FEDERATION` | TRUE | Enable S2S queries |
| `FEAT_CHATHISTORY_TIMEOUT` | 5 | S2S response timeout (sec) |
| `FEAT_CHATHISTORY_WRITE_FORWARD` | TRUE | Forward writes to storage servers |
| `FEAT_CHATHISTORY_STORE_REGISTERED` | TRUE | Store registered channels on non-storage servers |

### Storage Management

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CHATHISTORY_HIGH_WATERMARK` | 85 | % usage to trigger eviction |
| `FEAT_CHATHISTORY_LOW_WATERMARK` | 75 | % usage target after eviction |
| `FEAT_CHATHISTORY_MAINTENANCE_INTERVAL` | 300 | Seconds between maintenance |
| `FEAT_CHATHISTORY_EVICT_BATCH_SIZE` | 1000 | Max entries per eviction cycle |
| `FEAT_CHATHISTORY_STRICT_TIMESTAMPS` | FALSE | Reject old timestamps |

### PM History Configuration

| Flag | Default | Description |
|------|---------|-------------|
| `FEAT_CHATHISTORY_PRIVATE` | FALSE | Enable PM history |
| `FEAT_CHATHISTORY_PRIVATE_CONSENT` | 2 | PM consent mode |
| `FEAT_CHATHISTORY_ADVERTISE_PM` | FALSE | Advertise PM policy in CAP |
| `FEAT_CHATHISTORY_PM_NOTICE` | FALSE | Send policy notice on connect |

## Client Commands

### CHATHISTORY Subcommands

```
CHATHISTORY LATEST <target> * <limit>
CHATHISTORY BEFORE <target> <msgid|timestamp> <limit>
CHATHISTORY AFTER <target> <msgid|timestamp> <limit>
CHATHISTORY AROUND <target> <msgid|timestamp> <limit>
CHATHISTORY BETWEEN <target> <start> <end> <limit>
CHATHISTORY TARGETS <timestamp> <timestamp> <limit>
```

### Reference Formats

- **Timestamp**: `timestamp=2024-01-15T10:30:00.000Z`
- **Message ID**: `msgid=ABC123-DEF456`

### ISUPPORT tokens

| Token | Source | Meaning |
|---|---|---|
| `CHATHISTORY=<n>` | draft/chathistory spec | Maximum rows per request (`CHATHISTORY_MAX`). |
| `MSGREFTYPES=timestamp,msgid` | draft/chathistory spec | Reference types accepted. |
| `evilnet/CHATHISTORYRETENTION=<seconds>` | **fork extension** | The widest retention over the stores this server can reach right now: itself when it stores, and every linked server advertising storage (`CHATHISTORY_RETENTION` days × 86400). `0` = a reachable store keeps history for good; absent = no store is reachable. |

`evilnet/CHATHISTORYRETENTION` is a hint, not a permission. A client should not page
past the horizon it names: a request past it still gets an honest answer (an
empty batch with `draft/chathistory-end`, or `FAIL CHATHISTORY MESSAGE_ERROR`
for an anchor msgid the store cannot place), it is just wasted round trips.
Since 2026-09-20 the value is network-wide as seen from this server: the
widest retention over the stores it can reach. It is recomputed and
re-announced whenever a store links (`CH A S`), changes its retention (`CH A
R`) or leaves (its entry goes with the link, with no grace: the store may not
be back for a while, or ever), and after a rehash or `SET
CHATHISTORY_RETENTION` here. So the horizon can rise again later; a client
must treat it as current, never final (park a scrollback that reached it,
do not kill it). It is re-announced to clients that negotiated
`draft/extended-isupport`. Why an ISUPPORT token and not a capability:
every client keeps an ISUPPORT map and no negotiation is needed. Why the
`evilnet/` prefix: IRCv3 prefixes work-in-progress ISUPPORT names the same
way it prefixes capabilities (the network-icon draft mandates `draft/ICON`
and reserves bare `ICON` for the final spec), so a fork-only token belongs
under the vendor namespace. The fork's older bare `RELOCATE` predates this
rule (`VAPID` is the draft/webpush spec's own token, not a fork one). Motivating case
(2026-09-08): a client kept paging a PM buffer back to May using a pre-repack
msgid, four months past a 7-day retention.

### Example

```
CHATHISTORY LATEST #channel * 50
:server BATCH +abc chathistory #channel
@batch=abc;time=... :nick!user@host PRIVMSG #channel :Hello
@batch=abc;time=... :nick!user@host PRIVMSG #channel :World
:server BATCH -abc
```

### TARGETS

`CHATHISTORY TARGETS <timestamp> <timestamp> <limit>` lists the requester's
**own** targets (W5 Task 11, 2026-11): the channels it is a member of now
(an unjoined `+H` channel is not one of them, though anyone may read its
history), and with `CHATHISTORY_PRIVATE` its PM conversations, each named
after the other party from the newest rows this server stores of it: the
nick the other party's newest row carries (that same session's current
nick while it is still connected), else the nick the requester addressed,
else the other party's account -- never another live client's nick. A
pair whose other party is only a session id with no row here, or a
service bot, is not listed. Each row carries the
target's latest stored message time, network-wide: the latest over every
store that answered. A server looks the requester's targets up one by one
(one read per channel, the PM pairs through a per-identity index); it no
longer walks every target it holds.

It has the spec's BETWEEN semantics (`extensions/chathistory.md`: TARGETS
"parameters have the same semantics as BETWEEN"):

- **Both bounds are exclusive.** A target whose latest is exactly a bound
  is not listed.
- **The limit counts from the first argument, and the argument order is
  the direction.** `TARGETS <older> <newer> N` pages forwards: the N
  oldest after `<older>`. `TARGETS <newer> <older> N` pages backwards: the
  N newest before `<newer>`.
- **Rows are sent in ascending time order** either way, ties ordered by
  the folded name, so the same request gives the same page.
- **A group of targets with the same latest millisecond is never split at
  the page's far edge**: the page runs on past `limit` to finish it (the
  spec lets a server return more). The next page from that time then
  starts exactly after the group: nothing is skipped and nothing repeats.
  A page is never shorter than `limit` while more is eligible (a client
  that stops on a short page, as goguma does, is right to).
- Times compare as integers, so any year works as a bound (a start before
  2001-09-09 or an end after 2286 used to list nothing and say so with
  the end tag). A far-future newer bound is just a bound: pad it for clock
  skew, as the spec's own example does (`now + 1 day` is fine).

**Paging.** A target's latest only ever moves forwards (a new message,
stored reaction, TOPIC or REDACT; the trim never lowers it). Paging
forwards is therefore the exhaustive direction: a target that moves while
a client pages is listed again later, never lost. Paging backwards suits
a single "newest N" request (gamja; Seance since evilnet/seance#217): a
target that moves above the cursor mid-way drops out of the remaining
pages, and live delivery of the new message covers it.

**The end tag.** `draft/chathistory-end` ("the next page will return an
empty batch") is set only when nothing eligible lies beyond the page in its
direction and every store that could hold one of the requester's targets
answered in full.

**Partial.** When a store's answer is known to be missing -- a storage
server is away right now (the absence table below), a responder timed out
or was split mid-query, a responder could not answer (`CH E ... U`), or no
federation request slot was free -- the batch opener carries
`evilnet.github.io/chathistory-partial` and never the end tag, as a
`chathistory` batch does. A responder sends at most 500 rows (in-window
rows nearest the first bound first); one that had more ends its answer `T`:
the page then has no end tag, and when that responder cut before any of its
veto rows, the page is partial if it reaches past the last in-window row
that responder sent or claims the rest of the window (nothing eligible
beyond it). A server whose PM conversation index could not be rebuilt at
its start (logged) answers every TARGETS that lists PM conversations
partial -- and a peer's request `U` -- until a start whose rebuild
completes.

**Federation.** A server asks the storage peers whenever one could hold a
newer stamp for one of the requester's targets than it does: with PM
history on, always (a PM conversation is stored only where one of its
parties had a connection); otherwise for a channel this server did not
receive, or that a storage peer's absence crosses, from the channel's own
latest here (or its creation) up to now.

Changed 2026-11 (W5 Task 11; ircv3/ircv3-specifications#604): TARGETS used
to return the newest `limit` targets whatever the argument order, newest
first, with inclusive bounds, from a walk over every target on the server
capped at three times the limit (so a requester with more targets got an
alphabetical slice), and listed every `+H` channel to everyone. A client
that sent the older bound first and relied on the newest `limit` must now
send the newer bound first. Not built (waiting for the spec, #604): the
latest msgid on each row, msgid references, the oldest message in the span.

Limits: the cost is the requester's own targets, one read per channel and
per PM conversation (a time-ordered per-identity index would bound it; not
needed for any real account yet). A server holding none of a PM
conversation's rows names it by the other party's account and drops it when
that party has only a session id (the fix needs the responder to send the
name: a new field).

### Completeness: the `evilnet.github.io/chathistory-partial` batch tag

A store holds a channel's messages only for the time its server received
them. P10 relays a channel `PRIVMSG`/`NOTICE`, `TAGMSG` and multiline batch
only toward links with members behind them (`TAGMSG` and multiline since W5
Task 13; a multiline batch goes to the links its start line went to), so a
server receives a channel's messages only while it has a local member there.
Channel events (JOIN/PART/MODE/TOPIC/KICK/NICK/QUIT) still reach every server,
but every channel row passes one storage gate (`channel_store_wanted`, W5
Task 13): it is stored only when it was made on this server or a local member
(a user, a local bouncer device, a local held ghost; not a remote alias
membership) is in the channel at that moment, and only past the
`CHATHISTORY_REQUIRE_AUTH` rule below. REDACT is not gated: it reaches every
server and is applied wherever its parent is, kept as a tombstone where it is
not. Stores therefore differ in two ways:
over the windows in which a server had no member in the channel, and over
netsplits. A query is answered by the local store plus, when the local answer
may be incomplete, a fan-out to the storage servers currently linked.

**Receive windows (W5 Task 9).** Each storage server records, per channel, the
windows during which it had a local member there that the channel's messages
are relayed to: a local user, a local bouncer alias or a local held ghost --
never a remote alias membership, a deaf (`+d`) member, or a member with any
positive `SILENCE` mask (the sender's server skips those, and which senders a
member silences is not something a window can record). They open and close
with membership and those two modes -- a stored row, a REDACT kept as a
tombstone for a message this server never held included, never opens one --
and with the channel's own storage rule (W5 Task 13 R43): a window is open
only while the store keeps the channel's rows at all (`channel_store_open`:
not `+P`, and with `CHATHISTORY_REQUIRE_AUTH` on, an authenticated member or
`+H`). That rule is channel state every server holds, but a row that crosses
a change of it made on another server (the channel's first authenticated
member arriving, its last leaving, `±H`, `±P`) is judged on either side of
the change, so the window opens and closes on those changes too, and on a
`SET CHATHISTORY_REQUIRE_AUTH`. A window opens when the first such member
joins or the rule starts to hold (at the channel's creation when that member,
with its own devices, created the channel and the rule has held since; else
30 s after now, since a relay sent before the change reached its sender is not
routed or kept here) and closes when the last one leaves or the rule stops
holding, 30 s back from then (a relay still in flight can carry earlier
times), so a stay shorter than that leaves no window. Both
30 s margins assume that an event reaches and is processed by every server
within 30 s; a sender whose main loop stalls longer than that can break them.
A channel row this server received but could not store (a failed write) drops
the channel's window until its next local member change. Nothing
opens after a restart until the first storage peer's burst has ended; the
restart closes the windows the last run left open at the windows' own
heartbeat (a row only a build that keeps the windows writes, each minute and at
shutdown, so a rollback in between cannot stretch them; with no heartbeat an
open window is dropped). A channel that takes another incarnation's TS -- it
loses its TS in a burst, arrives new in one, or a CREATE, JOIN or MODE moves
it -- starts over (as does a CREATE for a channel this server holds a window
on: the remote creator may have spoken before our CREATE reached it). Every
restart therefore starts every channel over at its first burst: a channel the
restart restored is recreated at boot time and loses that burst, any other
arrives new in it. Scrollback wholly before a server's last restart always
federates. The trim narrows the windows too: nothing at or below the
store's own floor (retention, and the coverage floor eviction leaves) counts
as received -- and that floor never goes down: a store keeps the highest floor
it has applied, across restarts too, so raising retention, setting it to 0 or a
clock stepped back never makes deleted rows look received again. A run never
raises it past now (a floor past now raises it only to now, logged); at boot a
stored floor beyond the last run's heartbeat (plus two minutes) and this run's
now is corrupt and is cut and logged, while one above a clock that is merely
behind is kept -- and an
over-share owner's eviction in a channel clips its windows up to the newest row
it deleted there, the one still open included.

A bouncer device is relayed a channel only through BX-aware servers (legacy
servers never learn aliases), so a server whose only member there is a device,
behind a legacy hop, would count as receiving what it is not sent; the
network's shape (fork servers linked through BX-aware servers) keeps that from
happening.

A **channel** page fans out when the span it claims is not inside one receive
window, or overlaps an absence interval (below) -- whether the local page is
full or short. A page that holds rows also carries their context: reactions and
REDACTs hang on their parents whatever their own time (and a REDACT hides its
parent from every requester), and a child can come at any time after its
parent. So such a page is answered locally only if everything from where its
claim starts up to now was received (inside one window) and no absence
overlaps that range; otherwise it fans out (`context` in the STATS line). An
empty page has no parents, and its own span decides (user decision
2026-11-08). Both are asked about the claimed span clamped to the channel's
creation and to the widest retention (below), so a storage peer's absence from
before the channel existed does not make its pages fan out. A short page over a span this server received is answered
locally and is complete. A **PM** page keeps the old rule: it fans out when it
is short, or overlaps an absence interval.

A page that fans out for its context only (its own span passed) keeps its
local rows as the page: they are complete for that span, so a peer's page --
wider where the peer lacks some of them -- never moves or trims it. From the
peers it takes only context for those rows: the children they declare, and any
row of theirs that is a reaction or REDACT of one of them; a row of theirs that
is one of the page's own lends it its client-only tags when the local copy has
none, as a merge does. A gap there never
makes the page partial and never withholds its end tag: its rows are complete,
and only a reaction or REDACT can be missing (user decision 2026-11-08). Any
other fan-out merges the peers' rows; a merged `AROUND` page is then cut on its
reference as a local one is (half the limit before it, the reference and what
follows after), not to the newest rows.

A peer declares context only for rows of its own page, and a peer that never
held a row cannot know its children belong on this page. So a channel page that
fans out also asks for the children of its own rows directly (the children
request, `CH Q K`; W5 Task 14): it lists the rows whose context range
`[row, now]` this server did not receive -- checked newest first, the first
such row taking every older one -- and sends them, beside the page query, to
every store that advertised it answers such requests (`K` on its storage ad).
A store finds the children by their parent's msgid in its reply index, which
it writes when it stores the child, so it answers for rows it never held: a
reaction said on one server while the other had no member, to a message only
the other holds, now reaches the other's pages. Every store that answers is
asked whatever the page's retention filter (a reaction can be much newer than
its message). The children are spliced in after their parents like any context
-- once, never counted against the limit -- and pass the same filters as
context attached locally: a REDACT hides its parent, strict presence judges
each child by its own time (a reaction does not inherit its parent's
visibility), and the client's caps decide which kinds it sees. A store that
does not answer, or answers late, costs the page context only: never partial,
never the end tag. Pages over spans this server fully received ask nothing.
`CHATHISTORY_FED_CHILDREN` (default on) turns the request off on a server, and
takes `K` off its storage ad at its next link; it still answers requests.
Turned off, it reopens on that server the gap the request closes: since Task
13 a store holds a reaction only if it had a member there, so a reaction said
on another store while this one had none, to a row only this one holds, never
reaches this server's pages. Leave it on wherever stores federate.

A peer declares each context child (`CH C`) right before it sends it, and the
page takes the declaration out when the row comes, so every declared child is
spliced as context, however many one page has (W5 Task 15). A peer's own
reaction inside its page's span is never declared and stays an ordinary row,
at its own time, as on a local page. Only if a declaration is lost (64 in
flight whose rows never came) does the page fall back to treating an
undeclared reaction or REDACT whose parent is on the page as context. The
context a page's peers send has a bound of its own (500), apart from the
rows' (500): past it a child is dropped, which is never partial and never
costs a row. A REDACT is never lost to a bound, nor to the merge's own limit:
the target of every REDACT a peer sends is kept and still hidden. A peer's row
lost before it could be read (a full reassembly table, an undecodable line)
makes the page partial; a REDACT lost that way still hides its target when it
was declared, and when its target cannot be known -- or the kept targets
overflow -- every row of the page a REDACT could name is withheld, this
server's own included (fail closed, not partial).

A page never shows what was redacted. Every message a REDACT on the page names
is hidden, however many REDACTs the page carries; the reactions hung on a
redacted message go with it, as context or as rows of the page (its REDACT
stays); a row whose children this server could not read is hidden; and a
reaction shown as context, whose own REDACT is on the page only when its time
is (context has no context of its own), is looked up in this server's store --
which holds every REDACT, a tombstone where the message is not held -- and
hidden if it was redacted, or if the lookup cannot tell (a read error). The
reply index records which child is a REDACT, so the lookup reads the answer
off the index however many reactions the reaction has; only entries an older
build wrote are read row by row, at most 32 of them: past 32 such children,
with no REDACT among them, the reaction is hidden. That one byte is ignored by
an older build, which reads the index's keys only, so rolling back is safe
(its lookups then read every child row, as before). A server with no store
hides every such reaction. A store does not send a peer a context reaction it
cannot show to be unredacted, and never leaves out a REDACT it sends as
context -- on a page or in a children answer -- not for the asking client's
caps, not for a cap on how many children it sends: the asking server's replay
drops REDACT lines for a client without `draft/message-redaction`, after its
redaction filter has used them. The REDACT *rows* of a store's own page follow
the asking client's caps, as a local page's do.

Log lines from these paths (SYSTEM log):

- INFO `history: CHATHISTORY_REQUIRE_AUTH changed: receive windows opened for
  N channel(s), closed for N` -- a `SET` of the rule re-decides every
  channel's window in one batch (WARNING `... not stored ...` if the batch
  fails);
- WARNING `chathistory <target>: N context row(s) not shown, their redaction
  could not be read` -- a store read error during the page's lookups, or a
  reaction with more than 32 children indexed before the upgrade (untyped,
  none a REDACT); the reactions were hidden (fail closed);
- NOTICE `chathistory <target>: request <reqid> lost a peer's row <msgid>
  (type N) before reading it` -- a reassembly slot was not free, or a line
  would not decode, or a compressed row came to a build without zstd;
- NOTICE `chathistory <target>: request <reqid> lost a REDACT it could not
  keep; N row(s) of the page withheld (fail closed)`.

The two NOTICEs should essentially never appear: they take a full 64-slot
reassembly table, an undecodable line, a build without zstd, or more than
2048 distinct REDACT targets in one request. Repeated, they point at a broken
or hostile peer.

The span a page claims runs from where it starts to where it stopped: its
last row when it filled up, the far bound when the walk ran out. `LATEST`
starts at now (`[oldest row, now]` when full, `[anchor or open, now]` when
short), `BEFORE` at its reference (`[oldest row or open, ref]`), `AFTER` at
its reference (`[ref, newest row or now]`), `BETWEEN` at its first reference,
and `AROUND` claims each half up to its last row when that half filled up.
For a channel, the span is clamped to the channel's creation and to `now`
minus the widest retention a reachable store keeps (a PM's absence check keeps
the span as claimed, its open ends reaching back to retention). A full `LATEST` page therefore fans out when
anything between its newest row and now was not received here.

Netsplits are tracked separately:

1. **A store that is split is not consulted and, until now, forgotten.** The
   server keeps an *absence interval* per storage server it has ever seen
   advertise (`[SQUIT time, relink time)`, open while the server is away --
   and, after a gated relink, until that server's burst has ended). An
   interval is forgotten only once the whole second it ends in is at or below
   this store's own floor as it is now (never with unlimited retention and no
   eviction floor) -- not the received floor's high-water mark below, which can
   sit above what was really deleted: an absence kept longer only adds
   fan-out, one forgotten early would let a full PM page over that split be
   answered locally; when a server's table is full its oldest interval is merged into
   the next-oldest, never dropped. The receive windows stay open across a
   split, so the absence is the only record of what the other side said
   meanwhile. A query whose own span overlaps an absence interval of a server
   that is **still absent** is answered `partial` (an overlap with only its
   context range is not: above).
2. **After a relink a full local page hides the other side's rows.** A query
   whose span overlaps a *closed* absence interval always fans out, even when
   the local page is full, so the merged answer really covers the span.

`STATS chathistory` reports `Federation: started N (unreceived N, short N,
absence N, context N), slot misses N, window misses N`: the pages this server fanned out since it started,
by reason; those that wanted to but found no request slot free; and the pages
fanned out for their context only whose peers held a row inside the page's
own span that this store lacks. That span was received, so such a row is a
sign -- not proof -- that a receive window claimed what this server did not
receive, and each is also logged (debug). It is not counted when the peers'
walks were wider than the page's own: under strict presence a responder
filters only by account presence, so a requester with no account gets the
peers' unfiltered rows; and a peer's presence records, replicated by
observation, can differ from this server's.

The next line, `Federation children: asked N (lines N), rows N, dropped N,
unanswered N`, counts the children request since the server started: the
stores asked and the lines sent them; the children kept, and those dropped
(past the request's cap of 500, with no parent, with a parent the request did
not ask about, arriving after the page was answered, or not a reaction or
REDACT); and the stores that had not answered when the request timed out.
`STATS chathistoryads` shows a store's feature letters after its retention, as
it sent them (` features=K` when it answers the children request); a server
passes every letter on with the store's ad, including ones it does not know.

`evilnet.github.io/chathistory-partial` is set on the `chathistory` batch
opener when any of these held when the answer was assembled:

- a storage server whose absence interval overlaps the page's own span is
  still absent;
- a responder was still outstanding when the federation timeout fired or when
  it was SQUIT mid-query;
- the aggregate federation cap dropped rows from the merge;
- no federation slot was free and the page fell back to local-only.

(The `draft/chathistory-targets` batch carries the same tag on the same
grounds: see TARGETS above.)

The last three apply only to a page that fanned out for its own span. A page
that fanned out for its context only is as complete as its local walk: a lost
responder or a missing slot costs it context, never a row.

When the tag is set `draft/chathistory-end` is withheld, so a client that does
not know the tag keeps its existing safe behaviour. When the tag is absent the
rows are a durable answer for the span they cover, whether or not the end tag
is present (the end tag still means only "the walk was exhausted"). A local
scan-cap truncation is not partial: it stops early but leaves no hole inside
the rows returned.

**Decommissioning a store.** An absence that is still open never ages out:
it closes only when a server with the same numeric links again and
advertises storage (once its burst has ended), and the table lives in
memory, so a fork server's restart clears it. A store removed from the
network for good therefore stays "away right now" on every remaining fork
server that saw it: every `TARGETS` (with `CHATHISTORY_PRIVATE` on), and
every page whose span reaches past the moment the store left -- any
`LATEST`, and any `BEFORE`/`AFTER`/`BETWEEN`/`AROUND` reaching that far --
is answered `evilnet.github.io/chathistory-partial` with no end tag, for
as long as that server runs. To decommission a store: SQUIT it for good,
then restart each remaining fork server in a maintenance window (or link a
storage server under the removed store's numeric). An operator command to
forget a store is registered, not built.

Limits: the absence table is per origin, so a server that never saw a store's
ad cannot flag its absence (wave-3 re-flooding makes that rare after the first
link cycle), and a store that links for the first time after this server
started brings no absence for what its side said before; a span older than a
store's own advertised retention is complete without that store by design (it
keeps nothing of it), but the absence check clamps to the widest retention,
not each store's own, so a store that has been away since before such a span
ended (longer than its own retention) still makes a page over it partial; and
traffic no storage server received (said on a server without a store while no
store had a member there) is not recoverable.

Motivation (2026-09-08): a client-side coverage map ("verified spans") needs to
know whether an answer can be trusted durably; without this bit it has to guess
splits from QUIT floods.

#### Companions: incarnation filter and gate-derived storage

Forcing the fan-out over split windows would surface a hole that already exists
today: a channel recreated on the split side (new creation timestamp; the burst
wipes it on relink) is a different incarnation, and its rows must not become
the surviving channel's history just because a main-side member's presence
record for that name was open. Every channel row records the channel's creation
timestamp at store time; the local walk and the federated responder drop rows
whose incarnation is not the live channel's (rows without a stamp, from before
this change, count as current). The losing side also **prunes** them: the burst
wipeout is the moment a server learns its incarnation lost, so it deletes every
row of that channel stamped with the losing creationtime (`history_purge_incarnation`,
called from `m_burst.c`). Every store that held them is on the losing side, so
all of them prune; the read-time filter stays as belt and braces. Prune, not
tombstone: the only person who could ever have reported those rows is a
bystander who saw them live, so an audit trail nobody can find is not one.

**Open (2026-09-08): identity across cold starts.** A channel's creation
timestamp is its incarnation, and today two paths mint a fresh one on a
network-wide cold start: X3 bursts registered channels at its own start time,
and the bouncer restore recreates held ghosts' channels at boot time. A whole-
network restart would therefore hide all stamped history (rows stamped before
this change count as current). Agreed direction with upstream: X3 captures the
channel's timestamp at registration and bursts it thereafter (the registered
channel's key becomes name + timestamp, like accounts); every other channel
takes its identity from the running network. The bouncer restore deliberately
recreates held channels at boot time so a restored copy always loses the burst
and adopts the network's incarnation: a persisted (older) timestamp would win
the burst and let a dead incarnation wipe a live one. Unregistered unheld
channels are ephemeral: their history dies with the incarnation (purge on
destruct, to follow X3). Losing that history on a full-network crash is
accepted. A same-incarnation split (both sides kept the
channel) merges normally: those rows are that channel's history and everyone
present on the surviving side sees them, ops included, and can REDACT.

Storage follows the retrieval policy: a row that no enabled gate would ever let
anyone retrieve is not stored. With `CHATHISTORY_REQUIRE_AUTH` on, a row sent
into a channel with no authenticated member (`authusers == 0`) is skipped
unless the channel is `+H` public-history. Since W5 Task 13 this is part of the
one storage gate every channel row passes (`channel_store_wanted`, channel.c):
messages, reactions (`TAGMSG`), multiline batches and every channel event alike;
and the receive windows read the same rule (`channel_store_open`), so a span
whose rows this rule refused is never answered locally as complete. The rule
should be set the same on every storage server. A mismatch is safe: a server
with it on refuses rows a peer without it keeps, and its windows send those
spans to the peers, so it only federates more. Strict presence never gates storage: every
connection has a presence anchor (account or ephemeral session), so someone
present can always retrieve. The sender counts as a member, so a user alone in
a scratchpad channel keeps their own history. There is no sole-member cull: it
would make history incomplete and break single-user channels. Policy changes
are not retroactive: rows skipped while a gate was on are gone.

## P10 Federation Protocol

### Token: `CH` (CHATHISTORY)

### Advertisement Subcommands (Phase 3)

| Subcmd | Format | Purpose |
|--------|--------|---------|
| `A S` | `CH A S <retention>` | Storage capability |
| `A R` | `CH A R <retention>` | Retention update |
| `A F` | `CH A F :<channels>` | Full channel list |
| `A +` | `CH A + :<channels>` | Add channel(s) |
| `A -` | `CH A - :<channels>` | Remove channel(s) |

### Query Subcommands

| Subcmd | Format | Purpose |
|--------|--------|---------|
| `Q` | `CH Q <target> <subcmd> <ref> <limit> <reqid>` | Query request |
| `T` | `CH T <reqid> <target> <latest>` | TARGETS row (`CH Q * T`: the named requester's own targets; see `P10_PROTOCOL_REFERENCE.md`) |
| `R` | `CH R <reqid> <msgid> <ts> <type> <sender> <acct> :<text>` | Response (plain text) |
| `Z` | `CH Z <reqid> <msgid> <ts> <type> <sender> <acct> :<b64_zstd>` | Response (compressed) |
| `B` | `CH B <reqid> <msgid> <ts> <type> <sender> <acct> [+] :<b64>` | Response (chunked) |
| `E` | `CH E <reqid> <count>` | End of response |

**Response Types**:
- `CH R`: Plain text content, used when message fits in single P10 line
- `CH Z`: Zstd-compressed content (base64 encoded) for bandwidth savings
- `CH B`: Base64-encoded content with chunking for large/multiline messages

### Write Forward Subcommands (Phase 4)

| Subcmd | Format | Purpose |
|--------|--------|---------|
| `W` | `CH W <target> <msgid> <ts> <sender> <acct> <type> :<text>` | Single message |
| `WB` | `CH WB <target> <msgid> <ts> <sender> <acct> <type> [+] :<b64>` | Batch chunk |

## PM Consent Modes

Users control PM history storage via metadata:

```
METADATA * SET chathistory.pm * :1    # Opt in
METADATA * SET chathistory.pm * :0    # Opt out
METADATA * CLEAR chathistory.pm       # Use server default
```

### Mode 0: Global (Least Private)

All PMs stored unless either party explicitly opts out.

### Mode 1: Single-Party

Store if sender OR recipient has opted in. Opt-out overrides.

### Mode 2: Multi-Party (Default, Most Private)

Store only if BOTH sender AND recipient have opted in.

## Storage Decoupling

The `STORE` flag decouples storage from capability:

| STORE | CAP | Behavior |
|-------|-----|----------|
| TRUE | TRUE | Full storage server |
| FALSE | TRUE | Relay server (queries only) |
| TRUE | FALSE | Silent storage |
| FALSE | FALSE | No chathistory |

**Relay servers** forward queries via federation without local storage overhead.

## Write Forwarding

When `STORE=FALSE` and `WRITE_FORWARD=TRUE`:

1. Message arrives at relay server
2. Relay forwards via `CH W` to storage servers
3. Storage servers store and ACK
4. Client queries hit storage servers via federation

## Watermark Eviction

Prevents unbounded storage growth:

1. Maintenance timer checks usage every `MAINTENANCE_INTERVAL`
2. If usage > `HIGH_WATERMARK` (85%), eviction starts
3. Oldest entries evicted in batches of `EVICT_BATCH_SIZE`
4. Continues until usage <= `LOW_WATERMARK` (75%)

## LMDB Storage Format

### Key Structure

```
Channel: c:<channel>:<msgid>
PM:      p:<account1>:<account2>:<msgid>
```

### Value Structure

```
<timestamp>|<sender>|<account>|<type>|<text>
```

## Example Configuration

```
features {
    "CAP_chathistory" = "TRUE";
    "CHATHISTORY_STORE" = "TRUE";
    "CHATHISTORY_MAX" = "100";
    "CHATHISTORY_DB" = "history";
    "CHATHISTORY_RETENTION" = "7";
    "CHATHISTORY_FEDERATION" = "TRUE";
    "CHATHISTORY_WRITE_FORWARD" = "TRUE";
    "CHATHISTORY_PRIVATE" = "TRUE";
    "CHATHISTORY_PRIVATE_CONSENT" = "2";
};
```

---

*Part of the Nefarious IRCd IRCv3.2+ upgrade project.*
