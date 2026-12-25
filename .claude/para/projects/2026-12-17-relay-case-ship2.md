# Ship 2: two copies of one session meet at a server between them (the relay case)

**State (2026-12-18 15:30 EST): SHIPPED.** The SQUIT crossing fix went
out alone on 12-18 00:55 (`48c1c31e`). Ship 2a, the pin, the cure and the
mixed-build guard went out together on 12-18 15:26 as fork tip `e3b85a34`
(`12bdab4f`, `e513c1dc`, `c6c0fef2`, `e3b85a34`), on the user's answers
"Push with the guard" and, for the pin, "Keep it" (section 10.10). Sections
1 to 8 are the design as approved on 12-17 ("yes to all five, build 2a");
section 9 is what was first built; section 10 is everything after the first
push questions, and where it differs from 9 it is the one that holds.
Ship 2b: its own note, `2026-12-18-relay-case-ship2b.md`, nothing built.
Asked for by the user 2026-12-17: "Ship 2 note, crossing in it" — the relay
case, with the SQUIT crossing as its own section and its own yes or no.

Every claim below is marked **run** (seen on the bed at `8bf19b71`) or
**read** (read in the code, not run). Where two read facts are combined into
a sequence nobody ran, it says **derived**.

Names: **J** and **G** are the two servers that each host a copy of the
session; **F** is a fork server between them that hosts neither; **L** is a
legacy link of F (or of a server above F). P_J and P_G are the two clients.
On the bed: hub — hub2 — { leaf2 — leaf4, leaf3 — leaf5 }, so F = hub2,
J = leaf2 (numeric AE), G = leaf3 (AG), and leaf5 (AI) sits behind G.

---

## 1. What is wrong (run)

New test file `tests/src/ircv3/bouncer-relay-two-primaries.test.ts`
(uncommitted; it fails on `8bf19b71` by design). One session, primary P on
leaf2, device D on leaf3. leaf3 is split from hub2 and promotes D; then it
links again.

**Case 1, both copies live.** Both connections were killed and the session
ended on every server. Two servers killed it independently:

1. **hub2 (F).** It received leaf3's `N` for P_G with `,S<id>,Hp` ("hold mark
   p, trusted"), found P_J under that nick behind another link, and ran the
   classic collision rules: equal nick times, so `D P_J` toward leaf2 and
   `D P_G` toward leaf3. It never passed P_G's `N` on to leaf2, so leaf2
   decided nothing.
2. **leaf5 (behind G).** leaf3 itself decided correctly ("demote, swap": its
   own client becomes the device of P_J) and sent `BX C P_J P_G`. But the `N`
   for P_J had reached leaf3 inside hub2's burst, which carries `,S` and no
   `,H`, and leaf3 passed it to leaf5 as it came. Ship 1's same-link rule
   needs a known live-primary mark, so leaf5 ran the classic rules and KILLed
   both.

**Case 2, a held ghost on leaf2 (P's socket dropped during the split) and
the live client on leaf3.** The live connection was killed, again by hub2
(which knew the session was held: "destroy@exit-holding-killed") and by
leaf5. And leaf3's own decision was wrong before either kill landed: it
demoted its **live** client under leaf2's **held ghost**, because it read the
ghost's state as unknown.

## 2. Why (read)

Three separate causes.

**a. F has no rule for this meeting.** The merge at `N` time runs only for a
client the server hosts (`m_nick.c`, the `MyConnect(acptr)` gate). Ship 1's
rule needs both clients behind one link (`bounce_successor_meets()`:
`cli_from(acptr) == cptr`). Two clients behind two links fall through to the
classic rules; one account at equal nick times loses both.

**b. A burst states no hold mark for another server's client.**
`s_serv.c` stages `,H` only for a user of the bursting server ("only its
home server stamps one, and what it stamped then is not known now"). A live
relay does pass the mark on (`relay_hold_mark()`), which is why the same
client's `N` carried `,Hp` at login and nothing in the burst five seconds
later (run).

**c. Two rules read a missing mark differently.**
- A home with no mark merges at equal nick times by lower numeric
  (`bounce_nick_verdict_ex()`, the user's 2026-11-06 ruling "Classic, but
  equal TS merges"). That is what demoted a live client under a ghost.
- A bystander with no mark does not follow (`incoming_live_primary` needs
  `state_known`). So a merge the home was allowed to make is one the server
  behind it cannot follow. **This is a gap in shipped ship 1**, not only in
  the relay case: it bites whenever the deciding server met the other copy
  through a burst relay.

One more fact the design rests on (read): for two live primaries at equal
nick times the verdict is decided by numeric order, and both ends compare the
same way. With both marks known, leaf2 would have kept and leaf3 demoted:
exactly one yields. The homes can settle this themselves if nobody in
between kills first.

---

## 3. The options

**A. F installs the incoming `N` beside the client it has, relays it, and
follows whichever home settles** (the direction I started from). It breaks
whenever the client F already has is the one that keeps:
- The settling line is then `BX C <existing> <incoming>`. A server holding
  the pair the other way round finds no pair and retracts the incoming
  client's face toward its legacy links (`successor_pair()` matches one
  orientation only; read). A bystander on `8bf19b71` above F does that too,
  so this mix is worse than today.
- G's burst channel lines follow its `N` at once, so F's users see a JOIN
  from a nick already in the channel, in every shared channel, every time.
  You rejected that artefact for ship 1.
- A home that rebinds a ghost tells nobody along the link the `N` came over
  (`rebind_announce()` skips it; read), so the pair never settles.
- L holds one numeric for a whole link round trip (or a whole gated burst)
  and drops the other client's lines meanwhile.

**B. F always refuses the incoming `N`; the linking home always yields.**
No pair, and L is never renumbered. But it needs homes to yield against
their own verdict. A home on `8bf19b71` that keeps is then left with a
primary no other server knows: worse than today. Two relays facing each
other would both refuse, and no home would ever hear of the other copy.

**C. F refuses only when the client it has is the one that keeps; the other
half waits for its own ship.** F computes the same pure verdict the homes
run, on behalf of the client it has, and acts only on "keep": it drops the
`N`, as that client's home would if the two servers were linked directly.
The linking home yields by the code it runs today. No pair, no new line, and
it works with homes on `8bf19b71` (derived).

**Recommended: C, as ship 2a.** The other half (the incoming client must
win) is ship 2b, with its own note.

---

## 4. Ship 2a (no new wire line)

### 4.1 What changes

1. **A burst restates the hold mark of another server's primary from the
   record.** Where a record on the bursting server names the client as a
   session's primary, its `N` goes out with `,H`: `h` for a session the
   record has as held, `p` otherwise, by the computation the home uses. No
   record, no mark, as today. A live relay keeps passing on what arrived.
   Receivers need no change: the trust rule already walks every hop from the
   client's home (`bounce_hold_marks_trusted()`).
2. **F refuses on "keep".** The incoming `N` is from a server, carries the
   session id of a client F has under that nick, F's record names that
   client as the session's primary, same account, no Keycloak conflict, and
   the client is behind **another** link. F runs `bounce_nick_verdict()` with
   the client it has as "local" (state from its record) and the `N`'s mark
   as "incoming". On keep it drops the `N` and logs it as a merge is logged.
   On anything else: the classic rules, as today.
3. **F and the linking home decide from one snapshot.** The mark F states
   for that client in its burst to that link is the mark F decides from,
   whichever line crosses first (a home already does this for its own
   client, `bounce_note_burst_stamp()`).
4. **F ignores the refused copy's `BS A`.** Today a `BS A` naming a numeric F
   does not have still overwrites the record's ghost numeric
   (`BOUNCE_BSA_NUMERIC`; read). After a refusal that numeric is the copy F
   refused.
5. **A bystander follows an unmarked `N` at equal nick times** (same link,
   same session id, the record names the client it has). This is the home's
   own condition for merging without a mark, so a merge the home may make is
   one the server behind it can follow. See call 4.

F never demotes, finishes or announces a client it does not host. It
declines one `N`.

### 4.2 The bed's case 1 under 2a (derived)

1. hub2's burst to leaf3 carries `N P_J` with `,S<id>,Hp`.
2. leaf3's burst `N P_G ,Hp` reaches hub2. Verdict for P_J against P_G: both
   live, equal times, `AE…` sorts before `AG…`: keep. hub2 drops the `N`.
   leaf3's burst channel lines name a numeric hub2 does not have and are
   ignored (`m_burst.c`; read).
3. leaf3 reads `N P_J ,Hp`: demote, swap (today's code). It passes the `N`
   with its mark to leaf5 and sends `BX C P_J P_G`, then P_G's channels.
4. leaf5 sees a marked `N` on the same link: ship 1's rule fires as shipped,
   and the `BX C` behind it settles the pair.
5. hub2 files P_G as a device of P_J from the `BX C` and passes it on. leaf2,
   the hub and the legacy side hear only a device attach. No `N` for P_G
   ever goes past hub2.

**What users see:** nothing, on any server. **What L and X3 see:** nothing;
the face they hold never changes.

### 4.3 What 2a does not cover

- **The incoming client must win.** F runs the classic rules as today and
  the session ends. That is:
  - two live copies when the lower-numbered server is the one that links
    (numeric order is fixed per pair of servers, so for a given pair it
    depends only on which one split away);
  - a held ghost on the linked side and the live client on the linking side
    (the bed's case 2). With the restated mark the linking home now keeps
    its live client instead of demoting it under a ghost, and F still kills
    both. Same end as today.
- **Two relays facing each other** (J — F1 — F2 — G, the middle link
  relinks). The side whose client keeps refuses; the other relay still runs
  the classic rules and its KILL of the kept client travels back. No gain,
  no loss.
- **Three copies**, and **two logins under different session ids**: as
  ship 1.
- **A record that lags its home.** A hold or revive in flight when the burst
  goes out states the older state. F and the linking home still agree with
  each other (item 3); they can both disagree with the truth. One sequence
  traced (derived): the linking home swaps its live client under what is by
  now a ghost, and the ghost's home promotes it back by its existing
  session-move path. Not run.
- **F's handling of the linking home's later session lines** after a
  refusal. Read so far: its burst `BS C` for the same id keeps what F has;
  `BS A` is item 4. Not read: the post-burst reconcile at F with a remote
  primary. To be pinned by unit cases before any code.

### 4.4 Mixed builds (derived)

- **New F, everything else `8bf19b71`:** the bed's case 1 converges; leaf3
  and leaf5 need nothing new once the mark arrives.
- **Old F, new homes:** F kills as today.
- **A restated mark at an `8bf19b71` receiver:** same tag, same trust walk;
  it now decides with known states, which its verdict already covers.
- No flag and no deployment order. Item 5 alone helps only the server that
  has it.

### 4.5 Tests first

- **Pure rules** (`bouncer_converge_cmocka`): F's verdict for (existing,
  incoming) equals the existing client's home's verdict over the suite's
  antisymmetry set; the predicate fires for another link and fails with each
  fact removed; the bystander's unmarked case.
- **Real `bouncer_session.c`** (`session_identity_cmocka`): the mark a burst
  states from a record (`p`, `h`, none); a refused `N` leaves the record
  whole, including after the refused copy's `BS A` (fails today); the lines
  a yielding home sends after a refusal.
- **Bed** (the new file): case 1 goes green. New cases: leaf2 splits instead
  (stays red until 2b, asserted as such); the ghost on the linking side;
  observers on hub2 and the hub assert no JOIN, QUIT or MODE for the nick;
  one primary in `/CHECK` on all seven fork servers.
- Mixed pass: hub2 new with leaves on `8bf19b71`, and the reverse.

---

## 5. Ship 2b in outline (its own note after 2a)

The incoming client wins, so the client behind F must yield, and its home
can only yield if it hears the `N`. F has to hold both clients until that
home answers: a pair, in ship 1's orientation. Missing today (read):

1. A home that yields to a relayed `N` by **rebinding a ghost** must say so
   back along the link the `N` came over, and F's `BX B` reader must accept a
   line that names its pair's successor (today it stops: "new server not
   behind the line's link").
2. F must add the successor to its predecessor's channels **silently** when
   the linking home's burst names it.
3. F must pass the yielding home's hand-over `J` and status `M` on even
   where they change nothing on F.
4. The +Z "Net Rider" kick goes to every link but the survivor's; from a
   leaf that is nobody.
5. L: renumber at the `N` and renumber back if the home does not comply, or
   withhold and lose the linking side's channels at L.

A second shape worth weighing there: the linking home, when adjacent to F,
yields to any relayed `N` of its own session whatever the verdict, and F
refuses. No pair, but it needs the home on the new build first, and a flag
or an order of deployment.

---

## 6. The SQUIT crossing (its own yes or no)

### 6.1 The race (read; never run)

Topology T — R — D, all fork servers. R holds the session's ghost.

1. T's side SQUITs D. T forgets D at once and sends `SQ D` toward R.
2. Before that `SQ` arrives, R reads D's `N`, rebinds its ghost and sends
   `BX B <R-yyy> … <D-xxx>` to T.
3. T no longer knows D. The line stops with a warning; T keeps R-yyy.
4. R reads `SQ D`. The rebound client is D's user by then, so it leaves as
   any user of a split server does. R's record goes with it. Nothing is sent
   toward T, which the `SQ` came from.

T and every server behind it keep R-yyy as a user. Nobody can end it until R
reuses that numeric slot or leaves.

### 6.2 What happens next (read)

D links again with the user still on it. R has no ghost and no record, so
D's `N` is a plain introduction and is relayed to T with its mark. At T every
condition of ship 1's rule holds (same link, same account, same session id,
T's record still names R-yyy as primary, live-primary mark). So T installs
D-xxx **beside** R-yyy and waits for a settling line. None comes: R decided
nothing. T and the servers behind it keep two clients under one nick, the
stale one in the ghost's channels, until the numeric is reused. Legacy links
behind T were renumbered in place and are clean.

Where marks are not trusted on the path, T runs the classic rules instead,
and at equal nick times the real user is KILLed.

### 6.3 Proposed fix

In the `BX B` reader, "the new client's server is not known here" gets its
own outcome. The line still stops. If T has a user (not a device) under
`<old>`, T exits it **in the name of the line's source**, as a plain QUIT:

- never as a KILL (a KILL of a session member ends the session);
- never in T's own name (that would send toward R, which may have reused
  the slot). This is the shape `SetRemoteNumNick()` already uses for a
  numeric collision.

Effects (read): `Q` for R-yyy goes to T's other links, fork and legacy,
which tells the servers behind T; the line is not passed on. T's users see
one QUIT. T's record goes the way a primary's exit takes it (**as built this
changed: see 9.2**). The source may only name a numeric of its own (already
checked), so a forged line does no more than a `Q` from that server would.

**Can a true line name an unknown server for any other reason?** None found
(read): a `SERVER` line is never burst-gated and always precedes a `BX B`
naming that server on the same link, and every way a receiver then loses
that server sends a SQUIT toward R. If that is wrong somewhere, the fix
removes a live user wrongly; that is its risk.

**Not covered:**
- A stock legacy server has the same gap: its `BX P` handler does nothing
  when the new server is unknown (`m_bouncer_transfer.c`; read) and keeps
  the old numeric. Fixing that is a change to master, not to the fork.
- The sibling stop, "new server not behind the link the line came over",
  can also be a true line if D relinks on T's other side while the line is
  in flight. Registered, not in this fix.
- With devices on the record, T's exit can send a `BS X`. Harmless in the
  plain case (R has no record by then); not traced with devices. **Wrong as
  written:** traced since, the `BS X` (or a `BX P`) did go back over the
  line's link, and a device of T's own was promoted after the copy's `Q`.
  9.2 says what was built instead.

**Tests first** (`session_identity_cmocka`): told onto an unknown server —
the copy is gone, `Q` to the other fork link and the legacy link, nothing
toward the teller, no KILL, nothing forwarded, one QUIT to a channel-mate;
then the returning server's `N` leaves one client under the nick and no
pair. The guards stay as they are: a device, a numeric not the teller's, a
user as teller.

**Worth checking before building:** bed and production logs for the warning
"its new server is not known here" (the race's fingerprint), and whether
X3's routing ever SQUITs a server in the seconds after it links.

---

## 7. Calls that need a yes or no

1. **Two ships.** 2a as in section 4 now; 2b gets its own note once 2a is on
   the bed. *No* means one design for both halves first: nothing ships until
   the pair half is solved, and ship 1's bystander gap stays open meanwhile.
2. **F computes the verdict for a client it does not host, and uses it only
   to refuse an `N`.** It never demotes, finishes or announces. *No* leaves
   option A (the pair in both orientations, with the JOIN artefact and a mix
   worse than today) or option B (homes yield against their own verdict).
3. **A burst restates another server's hold mark from the bursting server's
   record.** This replaces the rule "only the home stamps a mark". It can
   state a state that is a moment old. *No* means the mark as it was at
   introduction (wrong for every client held since) or none (today: the
   linking home decides blind and can demote a live client under a ghost).
4. **A bystander follows an unmarked `N` at equal nick times.** It closes
   ship 1's gap on paths where marks are missing or untrusted. If some path
   I did not find sends such an `N` without a merge behind it, that server
   keeps a pair nothing settles, where today it KILLs. *No* means the gap
   stays on those paths; with item 1 on every relay it is closed elsewhere.
5. **The SQUIT crossing: T removes its stale copy** as in 6.3, with the QUIT
   text `*.net *.split` (what the hidden-netsplit default shows; T no longer
   knows D's name). Built as its own small change with its own push
   question. *No* means the stale ghost and the unsettled pair of 6.2 stay
   registered.

---

## 8. Evidence

- Bed logs of both runs: scratchpad `relay1/` and `relay2/` (not durable);
  the lines quoted in section 1 are from them.
- Run: section 1. Read: sections 2, 6.1–6.3 and each item so marked.
  Derived, not run: 4.2, 4.4, the lagging-record sequence in 4.3.
- Related: `2026-12-16-same-link-successor-rule.md` (ship 1),
  `2026-12-16-rebind-announce.md` (`BX B`), `s2s-three-fork-audit-2026-12.md`
  findings 0.1–0.3.

---

## 9. As built (2026-12-17), and where it differs from sections 4 and 6

One local line of three commits on fork tip `8bf19b71`, not pushed (branch
`fix/relay-keeper-refuses`): the crossing fix `48c1c31e`, ship 2a `12bdab4f`,
the pin `928a582b`. The crossing fix is first because 2a's call 4 leaves an
unsettled pair in exactly the race the crossing fix closes.

**Ship 2a was built three times.** Each rebuild followed an independent
audit of the build before it. A fourth audit, of build 3, could not break
its rule and asked for no code change; it found two statements in the commit
message and the skill that said less than the code does. Those are
corrected in `12bdab4f` / `928a582b`, whose code is identical to `1207436b`
/ `72492078`, the commits the unit run and the bed used.

| Build | Commits (local) | Rule | Why it was replaced |
|---|---|---|---|
| 1 | `9c0c5fc1`, pin `386c2f79` (ref `ref/relay-2a-restated`) | Section 4: a burst restates another server's hold mark (call 3); F declines when its client keeps | A restated mark contradicts F wherever the nick times differ (9.1) |
| 2 | `eb90359e`, pin `dc2bec60` (ref `ref/relay-pre-tighten`) | No restating, no wire change; F declines at equal nick times, reading its client from its own record | A leaf one build older, with its burst gated, states another mark than it decided from; F trusted it and both ends could keep |
| 3 | `12bdab4f`, pin `928a582b` (same code as `1207436b` / `72492078`) | As build 2, and F declines only when its client has the LOWER numeric | Current |

**Three calls in this are mine, not rulings. Each goes to the user with the
push question:**

1. **Call 3 is withdrawn from 2a.** The user approved call 3 (restating) on
   2026-12-17 16:10. Restating can come back with 2b, together with F's
   ability to follow.
2. **The lower-numeric condition** (build 3). Its cost is one case left to
   the classic rules: see "Not covered".
3. **The pin** (9.3). After build 3 ship 2a does not need it.

### 9.1 Ship 2a

**What was wrong with restating (sections 4.1 item 1, 4.3 and 4.4).** A home
server that reads a hold mark acts on the full verdict at every nick time. F
can only decline or run the classic rules. With a restated mark the two can
contradict each other wherever the nick times differ. Read in the code:

- Ghost X behind F stated `h`, a later login Y on the leaf that links: the
  leaf refuses X's `N` (live beats held) while F's classic rules end the
  newer login Y.
- Two held ghosts are ordered by id and numeric at the home, by time at F.
- A ghost of another session on the leaf retires for a stated `p` while F's
  classic rules end the newer live X.
- Two live primaries under different session ids at differing times: the
  leaf swaps, F ends the new device.

4.3's "same end as today" and 4.4's "works with homes on `8bf19b71`" were
true only at equal nick times. My error, in the note the user approved.

**What the bed showed for the first bullet, and what it did not.** The
contradiction was seen on the wire on build 1: the leaf refused the ghost's
`N` and hub2 KILLed the leaf's login. The end state the audit derived from
it (the leaf knows neither while the network keeps the ghost) was NOT
produced. The login on the split-off leaf had started a session of its own,
so at the relink the ghost's server ended its held session for the login's
live one. Every server answered "nobody". **`8bf19b71` ends the same way**
(run 2026-12-17 21:30): hub2 ends the login by the older nick, the ghost's
server retires its held session. So this sequence does not separate the
builds, and it is a loss that is older than this work: the user loses the
held session and the new connection, and can log in again afterwards.
Registered.

**What 2a is now.** No wire change at all: a burst states no hold mark for
another server's client, as on `8bf19b71`.

- The home that links meets the client F has as a client nobody vouches for,
  as it always has. At differing nick times: the classic rules (or, for a
  held ghost of its own, the rebind, which asks no nick time). At ONE nick
  time it merges by itself: a live primary of its own keeps only with the
  lower numeric and demotes otherwise; a held ghost of its own never keeps.
- F reads the client it has from **its own record as it is** (held when the
  record is held and no device is connected, else a live primary). It
  declines the `N` only when the two nick times are **equal**, its client
  has the **lower numeric**, and the verdict keeps.
- **Why the two ends never both keep, however the home read its own
  client.** The home keeps its own client only as a live primary with the
  lower numeric. When F's client has the lower numeric, the home cannot
  keep: read as live it demotes and sends `BX C`, read as held it rebinds.
  So F does not rely on the hold mark the `N` carries being the one the home
  decided from. That is what closes the hole found in build 2 without the
  pin and without a deployment order.
- Still required: the `N` comes from the incoming client's own server over
  its own link, as part of that link's burst, with a hold mark on it; and
  **F's own burst to this establishment of that link introduced the client F
  has** (a note on the user, one link at a time, dropped when a rebind
  renumbers the copy). A client that reached F later was relayed to that
  server after its burst.
- Items 2, 4 and 5 of 4.1 stand (decline on keep; the declined copy's
  `BS A`; call 4, a bystander follows an unmarked `N` at equal nick times).
  Call 4 matters more now: every `N` a home relays after such a merge is
  unmarked.

**What this gives up against build 1.** The two bed cases 2a covers both
have F's client on the lower numeric and still pass (9.4). What is given up:

- A live client with the HIGHER numeric at F against a held ghost of its
  session arriving. Builds 1 and 2 declined the ghost's `N`; build 3 leaves
  it to the classic rules, as on `8bf19b71` (both end).
- A merge across F at differing nick times, which restating could give once
  F can follow (2b). It never worked in any build.

**Not covered** (beyond 4.3):

- **Differing nick times**, all as on `8bf19b71`: classic.
- **A live client with the higher numeric against a held ghost**: classic,
  as above.
- **The other server cannot carry its side out** (audit of build 3; traced
  in the code, not run). After F declines, that server swaps or rebinds. It
  falls back to the classic rules, which end both, when its demote is
  barred, its ghost was revived since its burst, its rebind is refused
  because the account has another held session there that was dropped more
  recently, or it sees a Keycloak conflict. Same end as on `8bf19b71`; but
  F's log line for the decline says "its server yields" in those cases too.
- **Lines from the declined client before its server has read F's `N`**
  (audit of build 3; traced, not run). F has no client under that numeric:
  what it says is dropped, and a nick change from it draws a KILL for an
  unknown numeric. A client's own server declining an `N` has the same
  window.
- **A promotion that crosses the other server's `BX C`** (audit of build 3;
  read, not run). Between F's decline and the other server's `BX C`, the
  kept client's socket drops with a device attached. `BX P` crosses `BX C`,
  and the device ends up known on its own side only. Two adjacent servers
  that host the two clients have this window on `8bf19b71`; at F it now
  replaces the KILL of both. Registered.
- **The declined copy's `BS D`, `BS T`, `BS X` and non-burst `BS A` still
  act on F's record** (audit of build 3; read, not run). Only a burst's
  `BS A` is guarded. It heals where the kept client's server answers with
  its own `BS A`. Registered.
- **An older ghost that every server but its own keeps** (derived while
  checking the first audit; read, not run): the linking home's held ghost is
  the OLDER client, F has a newer live client of the same session. The home
  rebinds its ghost; F's classic rules end the live client and install the
  ghost's `N`. Same on `8bf19b71`. Registered; belongs to 2b.
- F must already have the copy that keeps, on its record, and have burst it
  to the link. After F's own restart that depends on which side links, and
  finishes its burst, first. An F restart was not run.
- F's burst to the link still gated when the `N` arrives: classic.
- The note is one per user: a second link that bursts before the first is
  done replaces it; the first link's `N` is then classic.
- Two relays facing each other: neither declines; classic for both.
- `ms_nick()`'s call of the rule is in no unit suite (none links
  `m_nick.c`). The bed file is its only cover.

### 9.2 The SQUIT crossing

Built as 6.3, with these differences (the second audit):

- **T's record of the session is dropped first, silently.** Left to the exit
  it sent `BS X` (or, with a device of T's own, `BX P` after the copy's `Q`)
  back over the line's link, and told legacy links the user left before
  promoting. Neither is true: the session lives on with R. So T drops every
  record whose primary is the copy, with no `BS X` and no promotion.
- **A device of T's own on that record leaves** ("Bouncer session ended")
  before the copy. **This is my call, not the user's.** The alternative is to
  promote it: it stays connected, as a primary the line's side cannot be told
  of until the two sides link again.
- **The copy's QUIT is one event**: the line's msgid and time on every link,
  minted once when the line brought none.
- Still open: a fork server behind T hears a plain `Q` and ends its own
  record with `BS X` or promotes a device of its own; a copy T filed as a
  device's mirror and a held record that names nobody are not touched; an
  older fork server between R and T still stops the line.
- Unit-tested only. The race was never produced on the bed.

### 9.3 The pin (not in this note; my proposal, no ruling yet)

The audit of build 1 found a window that two servers hosting the two clients
already have: a server whose burst to a link is still gated decides an `N`
of that link from its client as it is then, and its burst states the client
as it is when the gate opens. Refused as a live primary, socket drops, burst
says held ghost: the other end's live client keeps too, and each side has a
client the other does not.

`928a582b` (was `386c2f79`, then `dc2bec60`, then `72492078` with the same
code): a refusal behind a gate pins
the mark it was decided from; the burst states the pinned mark, and until
the gate opens any other `N` of that link is decided from it. One link, one
establishment, the first refusal stands, only between "held ghost" and "live
primary". It is its own commit and drops alone.

**Ship 2a no longer needs it.** Builds 1 and 2 made the window reachable at
F, and the pin was what closed it there. Build 3's lower-numeric condition
closes it at F by itself. What the pin still closes is the older window
between two adjacent servers. Not covered: a server one release older; a
client that quits or changes nick between the refusal and the burst (older,
registered). Unit-tested only; nothing runs it live.

### 9.4 What was run

- **Build 3, unit:** 157 suites pass with 0 warnings at `1207436b` (2a
  alone) and at `72492078` (with the pin); `12bdab4f` / `928a582b` differ
  from those in the skill paragraph and the commit message only. New cases seen failing first:
  the pure rule's property test (every pair of sides, the home reading its
  own client held and live) and a session-level case.
- **Build 3, bed** (2026-12-17 21:36 to 23:30, the images of `72492078`,
  same code as `928a582b`; all seven fork servers, 9 links, hub2 linked
  throughout; no server restarted in any pass):
  - *Image build:* the same warning lines as the shipped tip's image (one
    existing warning moved three lines down in `s_serv.c`).
  - *Every server new:* 26 of 26 files pass. In the relay file the two 2a
    cases pass, the two 2b cases fail as marked (`it.fails`; the readable
    reporter prints them as failed, the file's exit code is 0), the
    differing-nick-time case passes.
  - *Mixed A (hub2 new, the other six on `8bf19b71`):* the live-primary
    against held-ghost case passes. The two-live-primaries case FAILS: hub2
    declines, the linking leaf (old build) swaps and sends `BX C`, and the
    leaf BEHIND it (old build, no unmarked-successor branch) runs the classic
    rules on the relayed `N` and KILLs; the session ends, as on the shipped
    tip. This is the commit message's last paragraph seen live: 2a carries
    a two-live-primaries merge only where every fork server that sees the
    pair has it, the ones behind the yielding server included. The other
    four files of the mixed set pass.
  - *Mixed B (hub2 on `8bf19b71`, the other six new):* all four relay cases
    end the session (hub2 KILLs as before); the differing-nick-time case
    and the other four files pass.
  - Not run: a mixed pass with no server behind the yielding leaf; the pin
    and the crossing fix's race (unit cases only); a restart of the server
    between.
- **Control on `8bf19b71`** (2026-12-17, every server linked): of the relay
  file, the two 2a cases and the two 2b cases fail (the session is killed),
  the differing-nick-time case passes with "nobody" on every server.
- **Build 1** (`9c4be6b0`, before its narrowing), every server linked: the
  relay file's two 2a cases pass, the two 2b cases fail as marked; 24 of 25
  regression files pass. `bouncer-split-merge-different-nick` failed on a
  counters check, and again (another case) in a solo re-run: a test race,
  not a server defect (hub2, taken away by SQUIT, had connected again by
  itself in the same second as the read). The file now stops hub2's
  container for its run, as its sibling does. Why it showed twice then after
  four clean runs on earlier builds is not explained.
- **Build 1, mixed pass A** (hub2 new, every other server on `8bf19b71`):
  the relay file, the successor file and the announce file pass.
- **Never run:** the pin; the crossing fix's race; an F restart; mixed
  builds for builds 2 and 3 before the run above; the audit findings marked
  "read, not run".

## 10. After the push questions (2026-12-18)

### 10.1 What the user decided

- **00:22 EST**, three push questions: the crossing fix, ship 2a and the pin
  each "Push it". The crossing fix's question named my call that the
  receiver's own device leaves; that call is ruled.
- **Before anything was pushed** the ship 2b analysis read one of 2a's
  "derived" windows as real and I confirmed the code points (10.2). I asked
  again. **About 00:28: "Crossing fix now, cure 2a"**: the crossing fix
  goes alone after a bed run of it alone; 2a and the pin stay local until
  the cure is built and tested, and then get a NEW push question. The 00:22
  yes for 2a and the pin is not a push permission any more.
- **00:55: the crossing fix is pushed alone**, fork tip `48c1c31e`
  (8bf19b71..48c1c31e). Its own run: 157 unit suites, 0 warnings; images of
  that commit on all seven fork servers; 10 of 10 rebind and split files
  pass; nothing restarted. The race itself is still never produced live.

### 10.2 The window in 2a (read; confirmed by me in the code)

F declines J's N for I because E (G's client) keeps. J reads F's burst N
for E, makes I E's device and says so (`BX C E I`). If E leaves F before
that line is read -- G splits from F, E quits or is killed, a device of E's
session is promoted into its place (`BX P`) -- then at F the `BX C` names
a primary it no longer has and creates nothing (`goto forward`), and at J
the device loses its primary and is promoted back (`BX P E I`, which F
forwards without knowing either numeric) or is re-pointed under the
promoted device without being announced again. I is then a live user that
F and every server behind it were never told of. Its lines are dropped
there with no error. It lasts until G links again with E live and the
lower numeric, J and F link again, I changes nick (answered with a KILL
for an unknown numeric) or the session ends. On the shipped tip the same
moment KILLs both, which the user sees.

In the push question I had described this only as "a promotion that
crosses the BX C can leave a device known on one side only", derived, not
run. A plain server split triggers it too.

### 10.3 The cure (built 2026-12-18; commit `7c24a8ee` on the pin, local; `cc7652a1` had a wrong bound, see 10.4; `929754df` ended only the declined client, see 10.5; `817838cc` could end a whole session for one late device, see 10.6)

- **Note:** at the decline (`ms_nick()`), `bounce_relay_declined()` writes
  on the kept user the numeric the N introduced and the establishment of
  the link it came over (`User.relay_declined`, `relay_declined_serial`;
  memory only, one at a time).
- **End:** `exit_one_client()` calls `bounce_relay_kept_left()` for every
  user that leaves. Pure rule `bounce_declined_ends()`, all of: a decline is
  noted; the link is still that establishment; the link has not answered
  our burst (its merge window is open: `cli_serv(link)->away_merge`, from
  `server_estab()` to its barrier PONG); no client under the declined
  numeric is known here. Then ONE `KILL <declined>` goes over that link
  ("Bouncer session merge interrupted"), nothing else.
- **Settle:** the `BX C` that files the declined client as a device clears
  the note (`bounce_alias_create()`, `track_alias:`).
- **Why the barrier PONG bounds it:** behind its burst F queues a PING for
  the link (`bounce_away_restate_to()`, at J's `EB` or at the burst gate's
  release; built for the away merge, W3 Task 16). J queues the PONG behind
  every line it made before it read that PING, its answer to F's N among
  them. Once the PONG is read the answer has been read.
- **Never the `EA`** (my first bound, wrong): this fork sends an `EA` right
  behind its own `EB` (`server_finish_burst()`), before it has read a line
  of the other side. I had taken the stock meaning (an `EA` answers the
  other side's `EB`) without reading where the fork sends it. 10.4 has the
  run that showed it.
- **At J:** I is by then E's device; a KILL of a device whose primary is
  another server's ends that device alone (`bounce_device_killed()`:
  ELSEWHERE). The user is disconnected and reconnects. Where J fell back to
  the classic rules or rebound a ghost, the KILL names a numeric it no
  longer has and is dropped.
- **Still nothing demoted, finished or announced** by F for a client it
  does not host; a KILL toward a client's own server is what the classic
  rules send.
- **Corrected while re-reading (before the commit):** my first version also
  ended the declined client when a told rebind (`BX B`) renumbered the kept
  one. Wrong: J is told of the rebind too and announces its device again
  under the new numeric (`rebind_tell_our_devices()`), so the KILL would
  have taken a device about to be announced. Now a rebind is no leaving and
  the note stays with the client. Changed test-first (the old case was
  rewritten, seen failing, then the hook removed).

**Not covered (in the commit message and the skill paragraph):** a `BX C`
J sends only after its PONG (a swap whose finish is deferred there; read,
not run); three copies (a kept client that yields to a third copy at its
own server inside the window is a leaving at F, so the declined client is
ended although J would have announced it again; a kept client made a
device at F keeps the note); a numeric J gave to a new client whose N is
still on its way (inside the window only); a link that never answers the
PING (the window then stays open for the link's life; every server answers
a one-parameter PING, and only an IRCv3-aware link has a window or an N
declined); a server between on an older build.

**Checks so far:** each unit case seen failing first; five mutations each
caught by a case; 157 unit suites, 0 warnings, at the committed tree. No
unit suite links `ms_nick()`'s or `exit_one_client()`'s call: the relay
test file has a new case that delays hub2's packets to leaf3 (tc netem in
hub2's network namespace) so that leaf2 can be cut off between hub2's
decline and leaf3's answer.

### 10.4 The window produced on the bed (2026-12-18)

The new case of `bouncer-relay-two-primaries.test.ts` ("the kept client's
server splits away before the other server answered"): P on leaf2 (the
lower numeric), D on leaf3; leaf3 splits and makes D its primary; hub2's
packets to leaf3 are held back 4 s; hub2 CONNECTs leaf3 and declines its
N for D; leaf2 is SQUIT from hub2 at the decline notice.

- **Without the cure** (every server on `:r1215-ra` = crossing fix, 2a,
  the pin), two runs, 01:02 and 01:07: the setup holds both times (hub2
  logged `BX C: primary <P> not found`, leaf2 stayed away, hub2 answers
  "nobody") and the verdict fails for the reason 10.2 states. Second run's
  answers: hub, leaf1 and hub2 "nobody"; leaf3 and leaf5 "primary AGAAD +
  devices none". D is a live user on leaf3's side that the rest of the
  network never heard of. So the window of 10.2 is no longer only read: it
  is run.
- **With the first build of the cure** (`cc7652a1`, every server on it),
  01:15: the case FAILED the same way (leaf3 and leaf5 "primary AGAAB").
  hub2's log: leaf3's `EB` and `EA` are read in the same second as its N,
  hub2's SQUIT of leaf2 follows, no KILL goes out, leaf3's `BX C` comes
  4 s later ("primary AEAAB not found"). The same log shows the bound that
  does hold: hub2's `G :bxaway.4` goes out behind its burst at the decline's
  second, leaf3's `BX C` is read at +4 s and its `Z ... :bxaway.4` after
  that. Unit cases restated to that first and seen failing (the kept client
  leaves after the `EA`, before the PONG), then the one line changed; 157
  unit suites, 0 warnings.
- **With the corrected bound** (`929754df`, every server on it), 01:29:
  the case PASSES. hub2's log of that run, in order: the notice "... left
  before leaf3 answered our N for it"; `AD D AGAAB :hub2... (Bouncer
  session merge interrupted)`; leaf3's `BX C` at +4 s ("primary AEAAB not
  found"); `AG Z AG :bxaway.4`; `AG BX P AEAAB AGAAB`; leaf3's bounce of
  the KILL (`AG D AGAAB ... (Ghost 5 Numeric Collided)`); `AG BS X pool00
  <sessid>`. So after a split the KILL hits a client leaf3 has promoted
  back, and leaf3 ends its whole copy.

### 10.5 The audit of the cure, and what it changed (2026-12-18)

An independent read of `929754df`. It found the PONG bound sound for
every answer the other server makes while reading our burst, and one real
gap, plus text that was wrong.

- **The gap (its B): the declined copy's other devices.** The other
  server answers our N with one `BX C` per client of its copy. The cure
  ended only the declined client. When the kept client is replaced by a
  promotion (`BX P`) or its session ends inside the window, the other
  server ends that one device alone and keeps the rest, re-pointed under
  the promoted client: live there, unknown to the server between and to
  every server behind it.
  - **Run, 01:49, every server on `929754df`:** new case "the kept client
    hands over to its own device before the other server answered" (P and
    P2 on leaf2, D and D2 on leaf3, hub2's packets to leaf3 held back 7 s,
    P's socket closed at the decline notice). Answers: hub, leaf1, hub2,
    leaf2, leaf4 "primary AEAAQ + devices none"; leaf3 and leaf5 "primary
    AEAAQ + devices AGAAQ". The case fails for that reason.
  - **Fix, in the cure's commit (now `817838cc`):** the kept client's
    leaving is remembered on the link until its PONG (whether or not the
    declined client's own `BX C` was read in time; that line now marks the
    note answered instead of dropping it). A `BX C` read over that link
    that names the client that left ends its device toward its server (one
    KILL, once for a device) and is not passed on. Never a client known
    here, never a device whose server is not behind that link, never the
    declined client twice. Forgotten at the PONG and with the link.
  - **What it costs:** a second KILL verb use by a server for clients it
    does not host; where the declined client's line WAS filed and the kept
    client's server then splits, the KILL of a sibling makes the other
    server end its whole copy, the filed client included (a KILL of a
    device whose primary is local ends the session there). Visible, where
    the alternative is one silently stranded device. My call, not ruled.
    **Reversed in `7c24a8ee` after the second audit (10.6): that line is
    now passed on and nobody is ended.**
- **Wrong text, corrected in the commit message and the skill paragraph:**
  - "a KILL of a device ... ends that device alone" holds only after a
    quit, a KILL or a handover of the kept client. After a split the KILL
    hits a promoted-back primary and the whole copy ends (10.4's log).
  - "called for every user that leaves": not for an alias's reap, a held
    ghost's yield (`BX X`) or a client converted in place.
  - The three-copies limit restated; one note per kept client (a second
    decline replaces it) listed; a dead link is sent nothing and nothing
    is said ended (code changed: `!IsDead(link)`).
- **Narrow, not covered, listed:** a told rebind of the kept client that
  the server between relays behind its PING (the second announcement
  comes behind the PONG); a device on a server BEHIND the declined
  client's server (its line is made later than that server's PONG; who
  announces it, and when, is not read).
- **Seen while reading, not part of this change, to register:** any
  `BX C` that crosses its primary's leaving or promotion is dropped by the
  receiver with a debug line, and the device stays unknown there. That is
  older than ship 2 and is the general form of this gap; the cure answers
  only the lines of a copy whose N this server declined.
- Unit: 157 suites, 0 warnings, on the tree that became `817838cc` (the
  new cases seen failing first: five in the session suite, two in the
  rule suite).

### 10.6 The second audit, the live failure that was the test's, and the guard (2026-12-18, 02:05-02:25)

**The handover case failed once on `817838cc` (02:04-02:06) and the code
was right.** Answers then: hub, leaf1, hub2, leaf2, leaf4 "primary AEAAC
+ devices none"; leaf3 and leaf5 "primary AEAAB + devices
AEAAC,AGAAB,AGAAC".

- hub2's log (UTC): 07:05:33 the decline; the same second `BX P AEAAB
  AEAAC` read, `KILL AGAAC` queued for leaf3 and the `BX P` relayed;
  07:05:40 both of leaf3's `BX C AEAAB ...` read ("primary AEAAB not
  found"), `KILL AGAAB` queued; 07:05:56 leaf3's barrier PONG.
- leaf3's log: 07:05:55 `D AGAAC` and the `BX P` read, 07:05:56 `D
  AGAAB`; each of its two sockets got its KILL and closing ERROR.
- The test read leaf3 between 07:05:48 and 07:05:55. Its fixed wait
  (delay + 6 s, lift the delay, 2 s) assumed the delayed link delivers
  within the delay. It does not: the link carries a burst at the pace of
  the delay (each flight waits for acknowledgements that wait for the
  delay), and deleting the netem qdisc drops the packets it holds, each of
  which then costs a retransmission timeout.
- **Test corrected (both delayed-link cases):** wait until hub2's log
  shows leaf3's answers naming the client that left (one for the split
  case, two for the handover case); then until a line from an oper on
  hub2 has reached an oper on leaf3 (it travels the same link behind
  everything hub2 queued, `readUpTo()`); only then lift the delay; then
  read every server again until all give hub2's answer, 20 s at most
  (`onceAgreed()`). New setup check: "leaf3 read all hub2 had sent it".
- **Run, 02:15-02:19, every server on `817838cc`:** both cases pass.
- **The corrected cases still fail without the cure** (hub2 on the image
  of `72492078` = ship 2a and the pin, every other server on `817838cc`):
  - handover case, 02:22: fails on its verdict. leaf3 and leaf5 "primary
    AEAAM + devices AGAAL,AGAAM", the other five "primary AEAAM + devices
    none".
  - split case, 02:24: failed on a SETUP check, not its verdict: leaf2
    connects again by itself about 31 s after a SQUIT, and without the
    cure the 20 s of re-reading runs past that. Changed: leaf2 is kept
    away by a local jupe on hub2 (`JUPE +leaf2 300`, lifted in the
    case's `finally`), as other test files hold a split.
  - split case again, 02:32: fails on its verdict. hub, leaf1, hub2
    "nobody"; leaf3 and leaf5 "primary AGAAQ + devices none".
  - split case with hub2 back on `817838cc`, 02:36: passes.
- The image build's "warning lines differ" was one line-number shift in
  `s_serv.c` (28 distinct warnings on both builds, same text).

**The second audit (of `929754df..817838cc`), one real finding.** Its
other points were text. Verified by me in the code:

- **Finding: a late device line could end a whole session.** When the
  declined client's own `BX C` was read in time (the note is answered)
  and the kept client then leaves in a way that gives the declined
  client its place -- its server had no other device and hands over
  (`BX P`), or its server splits and every server promotes the filed
  device (`bounce_execute_squit_promotions()`) -- the session lives on
  the declined copy's side, known here and agreed on. `817838cc` still
  remembered the leaving on the link, so a later `BX C` for another
  device of that copy got a KILL. At the server of its primary a
  device's KILL ends the whole session (`bounce_device_killed()`,
  END_HERE; also when the KILL only passes that server on its way to a
  device behind it). In the handover variant that is the only copy,
  network-wide. I had listed this cost in 10.5 and called it acceptable
  (visible, against one silently unknown device); the audit's point is
  that it ends a session this server holds consistently, against the
  rule's own "never a client known here".
- **Guard, in `7c24a8ee`:** one more fact for
  `bounce_left_announce_action()`, `session_behind`: the record the line's
  account and session id name has its primary behind the link the line
  came over. Then PASS: the line is passed on as any `BX C` whose primary
  is not known, nobody is ended, and that device stays unknown here, as
  on `929754df` and as for any `BX C` that crosses its primary's leaving
  (the general crossing, registered, older than ship 2). Still END: the
  unanswered split (our record of the session is gone), a handover to a
  device on the kept client's own side (the tested case), an answered
  note with a handover to the kept side.
- **MY CALL, not ruled:** pass on, not end. The other way (as
  `817838cc`): the user sees every connection on that side dropped and
  reconnects, which is what the shipped tip does at the N; this way the
  session lives and one device's lines are dropped by the other servers
  with no error until it reconnects or the servers link again.
- **Unit, test-first:** the rule's grid (now 32 combinations) and two
  session-suite cases (`a_late_device_does_not_end_a_session_that_went_to_its_side`,
  driving the real `BX C` and `BX P`;
  `..._whose_primary_is_behind_the_link`) failed first (`END` where
  `PASS` was wanted; a KILL sent), then passed. Full run on the tree that
  became `7c24a8ee`: 157 suites, 0 warnings.
- **Text corrected** (commit message, header, skill paragraph): after a
  KILL or collision of the kept client the other server ends the copy's
  devices itself and our KILLs are dropped (not "each ends that device
  alone"); a device on a server behind the declined client's server is
  announced by its own server when the pair settles there
  (`successor_settle()`), later than the declined client's server's own
  lines, not by construction later than its PONG; the reap of an alias
  does not reach the hook (the header said an alias never has a note; a
  kept client converted in place keeps one).
- **Listed, not fixed:** a device whose line crossed the kept client's
  leaving on the declined client's server too is not known there, so our
  KILL is dropped on its way while our notice says "ended" (derived);
  the link's list matches by numeric only (a numeric given out again
  inside the window, already listed).
- Not verified by me: whether a server's read loop can take another
  link's SQUIT between two adjacent lines of one link (the audit did not
  read it either); findings were derived from the code, none was
  produced on the bed.

### 10.7 The chain on `7c24a8ee`, and what the mixed pass showed (2026-12-18, 02:38-05:00)

**Run** (`rd-all.sh 7c24a8ee`): image build rc=0, the shipped build's
image warnings (line numbers aside). Every server on it: both
delayed-link cases pass (02:44-02:48); the 26-file regression set passes
26 of 26 (02:49-03:51). hub2 on the shipped tip, the rest new (04:18):
as predicted: the relay file fails (hub2 KILLs as today; the two
delayed-link cases fail their setup, hub2 never declines), the other
four files pass. Only hub2 new, the rest on the shipped tip (03:54): the
other four files pass; in the relay file the plain two-primaries case
ends the session (as on `72492078`), live against a held ghost passes,
the split case passes, and **the handover case leaves a live user
unknown on two servers**: hub, leaf1, hub2, leaf2, leaf4 answer "primary
<the promoted device>", leaf3 and leaf5 answer "nobody".

**Reproduced with every server's log** (`rs-mixA.sh`, 04:46-04:58; the
rest on the shipped tip, hub2 once on the cure and once on `:r1215-ra`,
ship 2a and the pin without the cure):

- leaf5 has no rule to follow the kept client's N that leaf3 relays
  after yielding (that rule is in ship 2a) and answers `D <kept>
  (overruled by older nick)`. It reaches leaf3 over the undelayed link
  while hub2's later lines are still on their way.
- leaf3 ends its copy as a KILL of a primary does
  (`destroy@exit-active-killed`): `BX X` for each device it has filed,
  then `BS X`.
- The kept client had handed over on leaf2 before the KILL got there:
  hub2 and leaf2 drop the KILL (no such client), and leaf3 gets the
  `BX P` with neither client known (forwarded only).
- **hub2 without the cure (04:54), and the chain's run with it:** the
  kept side's device was not yet filed on leaf3 when the KILL came
  (hub2's `BX C` for it arrived after), so no `BX X` names it; leaf2
  holds the primary and keeps the session at the `BS X`. The promoted
  device lives on five servers and is unknown on leaf3 and leaf5.
- **hub2 with the cure (04:49):** the device was filed on leaf3, its
  `AG BX X <device>` reached leaf2, and leaf2 closed its own promoted
  primary ("Bouncer session ended") and destroyed the session at the
  `BS X`. Everything ended, visibly.

So the outcome turns on what leaf3 had read when the KILL came, not on
the cure: hub2's own lines ran as designed in the 04:49 pass (the KILL
of the declined client at the handover; the copy's late devices ended).

**What it means.** With every server new nobody KILLs (run). On the
shipped tip hub2 KILLs both at the N with the device filed, so its
`BX X` ends a promoted device too: visible (derived, not run). With a
decline made while a fork server on the other side still runs the older
rules, a handover in the window can end silently where the shipped tip
ends visibly. The push question of 00:22 said neither mixed pass was
worse than the shipped tip; for this race that does not hold.

**The older race under it** (registered on its own): a KILL of a primary
that crosses the primary's handover is dropped where the handover was
read first, and where the KILL was read first the `BX P` finds nothing.

**Guard (MY CALL, unruled; a commit of its own on the cure):** the
server between declines only when every server that announces `F`
(speaks the bouncer lines) also announces a new SERVER flag letter for
these rules; otherwise the classic rules decide, as on the shipped tip.
A relaying server writes only the letters it knows, so an older fork
server on the path hides the letter and the answer is "no". The letter
goes when no older fork build is left.

**Built 05:05-05:25 as local `6d180228`** on the cure (one commit; letter
`K`, `FLAG_RELAY_RULES`; `relay_rules_everywhere()` walks the server
tree; fact `all_follow` in `bounce_relay_keeps()`). Both new unit cases
seen failing first (`test_relay_needs_every_fact`,
`the_server_between_declines_only_while_every_fork_server_follows`);
157 suites, 0 warnings at the commit. I chose "every `F` server we know
of", not "every one behind the N's link": a server on the kept side
that lacks the rule for a declined copy's `BS A` would be a second way
for a mixed network to differ from the shipped tip. Ship 2a is with it
no longer "no wire change". `:r1215-rd` (`7c24a8ee`, no guard) is kept
so either line can be pushed.

### 10.8 An independent read of the guard, and what it changed (2026-12-18, 05:30-05:50)

It found the walk, the five SERVER-line writers and the one reader
sound, and that the cure cannot act without a decline. Three findings
changed the local line; one stays open.

1. **`K` was announced always, but the servers behind a server follow a
   relayed N only by the session id on it** (verified in `send.c`): a
   server with `P10_MESSAGE_TAGS` off relays an N without `,S`, so a
   server behind it answers the relayed N with a KILL although every
   server announces `K`. (It still READS a region it is sent,
   `parse.c` has no feature test, and follows the N itself; my first
   wording, "neither reads nor passes on", was wrong on the reading and
   was corrected at 06:10 in every text.) **Fixed:** `K` is announced only while
   `P10_MESSAGE_TAGS` is on, as `H` is. Both ends of a handshake now take
   our own letters from one writer, `server_own_flags()` (new
   `server_flags.c`, suite `server_flags_cmocka`; the tags-off case seen
   failing first: `"+h6ovFNSK" != "+h6ovFNS"`).
2. **The pin's held direction protected nothing and did harm**
   (verified: a revived ghost keeps its Connection, so the pin survived;
   `bounce_set_burst_n_hint()` then stated `h` for a live client; the
   other server did `BNA_REBIND_HELD` and kept its record HOLDING, told
   on as `H`). A ghost keeps only against another held ghost, and that
   one yields to our client revived as well, so stating the revived
   client as it is contradicts nothing. **Fixed:** only a refusal decided
   as a live primary is pinned (`a_refusal_as_a_held_ghost_is_not_kept`,
   seen failing first). A claim I first wrote beside it, that a ghost
   revived on the other server would keep against a pinned `h`, is NOT
   established (that server reads its own client from its burst's stamp)
   and is in no text.
3. **Texts said more than the code:** "speaks the bouncer lines" (the
   bouncer lines go to any `v` link; `F` is the BX F handshake, announced
   by every fork build since 2026-05-06), "anywhere" (only the tree as
   read at that N), "nobody sends that KILL" (needed the tags-on
   condition). Corrected in the commit message, both skill passages, the
   header and the comments.
4. **OPEN, registered (not closable at the server between):** a fork
   server that cannot follow and links behind the incoming client's
   server after that server sent its burst is not in the tree when we
   decline. The window opens when the N we decline is SENT, not after the
   decline as my commit message said. Only the yielding server could
   close it (a check where it relays the kept N): a design of its own.

Not determined: what a fork server behind a stock hop does with the
`BX P` for a kept client it never heard of (the stock hop passes on
neither letter, so it is not counted); what the stale HOLDING of
finding 2 cost on a running network (it is gone now); whether any
production fork server runs with `P10_MESSAGE_TAGS` off.

**A second independent read, of the fix-up diff only (06:06):** no
defect in the code. It traced the pin both ways (a revive that opens the
gate itself states `h` with or without a pin; a gate that outlasts the
revive now states `p` and both ends agree), confirmed both SERVER-line
writers send the old string but for the `K` and that `SetHoldMarkSent()`
survived the refactor, and could construct no topology in which every
`F` server announces `K` and one still KILLs beyond the three documented
ones (a decline needs a trusted hold mark, which our own tags-off
setting already rules out). It found the wrong "reads" statement above
in six places, one stale test comment, and that the feature's relink
warning and `doc/readme.features` named only `H`: all corrected.
Derived by it, older than this line, not verified by me, not run
(registered): a held ghost revived on the OTHER server inside our gate
is still read there from its burst's stamp `h`, but the action for a
client no longer held falls to the classic rules; at differing nick
times it can send the KILL toward us only and keep a live client whose N
we refused. Bed note from it: `bouncer-untrusted-same-nick.test.ts`
turns the tags off and relinks best-effort in its cleanup; a server left
without `K` would switch every decline off on the bed, so the chain now
prints the letters hub2 holds at the start of each mixed pass.

**The local line after the fixes (ids as of 06:10, these supersede the
05:50 ids named below):** pin `e513c1dc`, cure `c6c0fef2`, guard
`e3b85a34`, on `12bdab4f`; unit suites 157 / 157 / 158, 0 warnings;
backup ref `backup/relay-final-tree-2`. The chain started at 05:54 on
`685d31c7` was stopped at 06:07 (it had shown the letters and both
delayed-link cases passing on that tree) and runs again from the build
on `e3b85a34` since 06:11.

**The local line after the fixes** (rebuilt on `12bdab4f`, which is
unchanged; backup refs `backup/relay-before-audit-fixes` = `6d180228`,
`backup/relay-final-tree`): pin `418ac785` (was `928a582b`), cure
`3c6ffb96` (was `7c24a8ee`; same cure, on the corrected pin), guard
`685d31c7` (was `6d180228`). Unit suites at each: 157, 157, 158 (the new
suite), 0 warnings. The chain that was running on `6d180228` was stopped
at 05:48 after 9 regression files (all passing) and after showing that
every fork server on the bed announces and relays the letter
(`+h6ovFHNSK` direct, `+6ovFHNSK` relayed for leaf4 and leaf5; X3
`+s6or`, stock `+h6r`). The build and the full chain run again on
`685d31c7` (`re-all.sh`, started 05:50). `:r1215-rd` is `7c24a8ee`, the
cure on the OLD pin: the line without the guard is now `3c6ffb96`, which
no image holds, so pushing that line would need its own build and run.

### 10.9 The chain on `e3b85a34` (2026-12-18, 06:11-08:41)

`re-all.sh e3b85a34`, one run, nothing restarted in any pass (restart
counts 0 on all seven fork servers at every checkpoint). The tree built
is the commit: the worktree was clean at `e3b85a34`.

- **Image build** (06:11-06:15): rc=0; 6 compiler warnings in the image
  build, the shipped build's (line numbers aside). The "lines differ"
  note on `685d31c7` was the cached build's missing compile output.
- **Every server on it** (06:15): hub2 was told every fork server with
  the letter (`+h6ovFHNSK` direct, `+6ovFHNSK` relayed for leaf, leaf4,
  leaf5); X3 `+s6or`, stock `+h6r`.
- **Both delayed-link cases pass** (handover 06:18-06:20, split
  06:20-06:21).
- **Regression set: 26 of 26 files clean** (06:22-07:25).
- **Mixed A, only hub2 new, the rest on the shipped tip `48c1c31e`**
  (07:25-07:51): hub2 holds every other fork server without `K`
  (`+h6ovFHNS`, `+6ovFHNS`) and **declined nothing** (0 "declined here"
  in its log for the pass). The four other files pass. In the relay
  file every case that needs a decline ends as on the shipped tip: both
  clients KILLed (hub2 heard leaf2's bounce `D <P> (Ghost 5 Numeric
  Collided)` and leaf5's `D <P> (overruled by older nick)`, then the
  `BX X` lines), and the two delayed-link cases stop at their setup
  check ("hub2 declined leaf3's N"), so the window of 10.2 and the race
  of 10.7 are never opened. This is the pass in which `7c24a8ee` left a
  live user unknown on two servers.
  - **Given up by the guard, and to say in the push question:** on
    `72492078` and `7c24a8ee` this pass had "a live primary at hub2
    against a held ghost arriving" working. With the guard hub2 declines
    nothing here, so that case ends the session too, as on the shipped
    tip. A mixed network gets nothing from 2a until every fork server
    it knows announces the letter.
- **Mixed B, hub2 on the shipped tip, the rest new** (07:51-08:15): the
  four other files pass; the relay file as on the shipped tip (hub2
  KILLs; the delayed-link cases stop at their setup check).
- **Mixed C, only leaf5 on the shipped tip** (08:16-08:39): hub2 was
  told leaf5 as `+6ovFHNS` and every other fork server with `K`;
  **0 declines**; the four other files pass; the relay file as in
  mixed A. So one server without the letter, two hops away and behind
  the yielding server, switches every decline off (the case the guard
  was built for).
- **Back to every server new** (08:39-08:41), 9 links.

Not looked for in the mixed passes: once a case's setup check fails
nothing in it reads every server for a stranded user. The lines hub2
heard in those cases end with the `BX X` of every client of the
session, and the one case that needs no decline (a fresh nick, run
after four sessions ended that way) passes in all three passes.

Run on the shipped tip itself in this chain: nothing (mixed B has only
hub2 on it). "As on the shipped tip" for mixed A and C rests on hub2's
0 declines and on what hub2 heard, not on a side-by-side run.

**The tags-off check, live** (`tagsoff.sh`, 08:43-09:01, every server on
`e3b85a34`): an oper on leaf5 set `P10_MESSAGE_TAGS` FALSE (the server
answered with the relink warning, which names flags H and K) and dropped
its link to leaf3; leaf5 linked again by itself after about 30 s. hub2
was then told leaf5 as `+6ovFNS` (before: `+6ovFHNSK`): `F`, no `H`, no
`K`. The relay file with leaf5 in that state: **0 declines** in hub2's
log, every case that needs a decline ends as in the mixed passes (hub2
KILLs both; the bounces it heard are all `Ghost 5 Numeric Collided`),
the delayed-link cases stop at their setup check, the case that needs no
decline passes; nothing restarted. All seven containers were then
recreated (the config has the feature on); hub2 was told leaf5 as
`+6ovFHNSK` again, 9 links.

Read while the check ran (for the letter's other readers): a stock
server's `set_server_flags()` ignores a letter it does not know and
writes the flags of a server it relays from its own bits (`h s 6 o r`),
so it passes on neither `K` nor any other fork letter; X3's `cmd_server`
only tests that the flags word starts with `+`.

**State at 09:02:** fork tip `48c1c31e` (fetched 08:43, unmoved); the
local line `12bdab4f` -> `e513c1dc` -> `c6c0fef2` -> `e3b85a34` sits on
it, worktree clean, the bed runs it. Next: the NEW push question.

### 10.10 The second push question and the push (2026-12-18, 09:05-15:26)

Asked about 09:05 as two questions; answered about 15:25.

- **The line** (2a, the cure, the guard): **"Push with the guard"**. The
  question named, as mine and unruled until then: the cure's verb (a KILL,
  also for the copy's other devices by their `BX C`) and the late device
  line passed on where the session moved to the declined side (10.6); the
  guard (10.7, 10.8: letter `K`, only with `P10_MESSAGE_TAGS` on, a decline
  only while every `F` server known announces it; 2a no longer "no wire
  change"; nothing gained in a mixed network, "live against a held ghost"
  with only the server between upgraded included); call 3 withdrawn; the
  lower-numeric condition; the two rules outside the relay shape. It said
  that my 00:22 statement on the mixed passes was wrong (10.7). The yes
  settles these as built.
- **The pin:** **"Keep it"**, as narrowed in 10.8.
- **Pushed 15:26:** fork tip fetched and unmoved (`48c1c31e`), the branch
  exactly four commits on it, its tree the tree the bed ran; one
  fast-forward `48c1c31e..e3b85a34` to `ircv3.2-upgrade`; the remote tip
  read back as `e3b85a34`. The change worktree, its branch and the three
  backup refs are removed; the bed checkout is detached at `e3b85a34` and
  all seven fork servers run its images.

**Open after the ship** (each in the register):

- The `K` check reads the server tree as it is at the declined N (10.8,
  finding 4). Only the yielding server could close it; a design of its own.
- A fork server behind a stock hop is not counted.
- Derived by an independent read, not verified, not run, older than 2a: a
  held ghost revived on the other server inside our burst gate (10.8).
- The cure's limits (10.3, 10.5, 10.6) and the general `BX C` crossing and
  KILL-against-handover races under it (10.5, 10.7).
- Never run: a restart of the server between; the pin and the crossing fix
  on a live network.
- Whether any production fork server runs with `P10_MESSAGE_TAGS` off: not
  known to me. The feature-flags document's uncommitted text (another
  session's) says production pins it TRUE; I have not checked that.
- What still ends the session: ship 2b's note.
