# A ghost rebind is told to the other fork servers

Design note, 2026-12-16 (revision 2, after an independent read of the design
and one bed run), approved 2026-12-16 ("yes to all three"). Revision 3,
2026-12-17: brought in step with what was built.

**State 2026-12-17:** problem 2 (the shown host) shipped as `afd3f394`, and
its sibling at a restart as `d302ccf6`. **The announce shipped as fork tip
`8bf19b71`** (one commit on `d302ccf6`; the owner's go, 2026-12-17). Three
things differ from the note as approved; each is marked "changed while
building" below and was put to the owner with the push question: the `N`
rides as one trailing parameter, the rebinding server announces its own
devices again, and a line that cannot be genuine stops instead of being
passed on. **Next (owner, 2026-12-17):** ship 2's design note (the relay
case), with the SQUIT crossing as its own section and its own yes or no.

## What is wrong

A **rebind** is what a server does when it holds a session's ghost and another
server introduces a client of the same session (same account, same session
id): it keeps its ghost's Client and renumbers it in place to the other
server's client. Channel memberships stay, nobody sees a QUIT or a JOIN.
This is the everyday failover: the user's connection drops, they are (or log
in) on another server, the two servers link again.

Two things are wrong with it today. Both were run on the bed at `36ad2eda`
(`tests/src/ircv3/bouncer-rebind-announce.test.ts`, hub2 linked throughout).

1. **Fork servers are not told.** The rebinding server tells only its legacy
   links (`BX P <old> <new> <sessid> <nick>`, they renumber in place). The `N`
   that caused the rebind is not relayed. Any other fork server on its side
   keeps the ghost's old numeric as the user: on the bed hub2 kept `BjAA5`
   while the user was `ACAAh`, heard only `BX U` lines and a burst member for
   a numeric it did not know, and so drops the real user's lines.
2. **The rebinding server shows the user's real host** (found by the read,
   confirmed by the run; needs no third server). The rebind copies the `N`'s
   host, which is the real one, over the host it shows, and never applies the
   hiding rule again. On the bed an ordinary user on the hub saw
   `rb8bd93@pool00.Users.Network` before the rebind and `rb8bd93@172.29.0.1`
   after it; the user's own server still showed the hidden host. It lasts
   until the user leaves. Every fork build with the rebind has this.

## Two ways to tell fork servers

### A. A line of its own (recommended)

A new `BX` subcommand that says "this client was renumbered in place" and
carries the `N` that caused it. The receiver does to its copy what the
rebinding server did to its ghost, in one step.

- **One step:** no moment with two clients under one nick, so none of ship
  1's window hazards.
- **Both kinds of rebind:** the incoming client is live, or it is itself a
  held ghost on its server (both servers held; one copy wins).
- **Mixed builds are harmless:** a fork server without the handler changes
  nothing and stays as stale as it is today, whatever its age (read in the
  dispatch at `36ad2eda`).
- **Cost:** one new line on the wire, and a third server is only fixed once
  it runs the new build.

### B. Relay the `N` and send fork links the `BX P` too

No new line: the third server takes the `N` by ship 1's same-link rule and
the `BX P` moves the channels over.

- **Fixes a third server already on `36ad2eda` without upgrading it** (traced
  in the code end to end, not run).
- **Weakens:** a third server older than `36ad2eda` meets the relayed `N` by
  the classic collision rules and KILLs both copies, which ends the session
  everywhere. Today that server only keeps a stale ghost. B must not reach
  any server before `36ad2eda` is on all of them.
- **Cannot announce a held incoming client:** ship 1's rule takes only a live
  primary, so a held one collides on every build that exists.
- Two lines, so the pair window exists between them.

## The line (A)

    <server> BX B <old> <sessid> <L|H> :<the N as it arrived>

that is

    <server> BX B <old> <sessid> <L|H> :<nick> <hops> <nick time> <user> <host> [+<modes> [<arguments>]] <ip> <new> :<realname>

**Changed while building (2026-12-17), told with the push question:** the `N`
rides as ONE trailing parameter (the `:` before `<nick>`), and the receiver
splits it again itself. The text from the subcommand letter on is at most
504 bytes: a longer one gives up bytes of the realname only, cut between
characters, so a very long realname is shorter on the servers told than on
the rebinding server; an `N` that does not fit even with an empty realname
is not told at all (the rebind still happens; logged). As approved (the `N`'s parameters as the line's own)
it cannot be parsed: the server parser splits a line into at most 15
parameters and the 15th takes the rest of the line, an `N` has up to 14 (a
hidden, logged-in user's has 12: account, cloaked host, cloaked IP; seen on
the bed), and the rebind's four in front make 16 to 18. The content of the
line is the same: the whole `N`, applied by one function.

- `<old>`: the ghost's numeric on the rebinding server. `<new>`: the `N`'s
  own numeric, the one the client has now.
- `L`: the session is live on the other server. `H`: it is held there.
- **Why the whole `N`:** the rebinding server and every receiver then apply
  the same bytes with the same function, so they end in the same state by
  construction, including the shown host (which depends on the modes). A
  line with hand-picked fields would have spread problem 2 to every server.
- **Sent by** the rebinding server, at the rebind, to every fork link except
  the one the `N` came from (that side never had the ghost), before anything
  else names the new numeric. Legacy links keep getting `BX P` as today. A
  link whose burst is still held back is skipped too: it has nothing to
  renumber and learns the client under its new numeric from that burst.
- **Changed while building:** the rebinding server also announces its own
  devices of the session again under the new numeric, as a receiver does
  (step 5 below). The note as approved gave that step to receivers only.
- The letter `B` is my pick; nothing handles it today.

## What a receiver does

`<old>` must be a user of the server that sent the line, known over the link
the line came from, and not a device. `<new>` must be free, and its server
must be one we know behind that same link (never ourselves). Then:

1. **Renumbers its copy in place**, always: server, numeric, and what the
   `N` says. Memberships are untouched and its users see nothing. It does not
   make this depend on its session record: the rebinding server has already
   given the old numeric up, so a copy left under it would belong to nobody.
2. **Sets its record**, when the copy is the primary of a record of that
   session: for `L` active, held nowhere, origin and numeric the new
   server's; for `H` still held, held by the new server. A record that
   disagrees with the line (it names another primary, the copy is the
   primary of a record under another session id, or no record has the copy
   as its primary) is logged and **not repaired**: the client is renumbered
   all the same, and a record under another id keeps its id.
3. Tells its **own legacy links** `BX P <old> <new>` (today they are told
   nothing).
4. Passes the line on to its other fork links.
5. Tells its own devices of the session again under the new numeric, if it
   has any. Normally it has none: a device anywhere on the ghost's side takes
   the session over instead of leaving it held (run on the bed).

A line that fails a check changes nothing here. What happens to it next
was **changed while building (my call, told with the push question)**; the note
as approved passed every whole line on:

- **It stops here** (logged as a warning, not passed on) when it is not
  what the rebinding server says: the source is not a server; `<old>` is not
  a numeric of the source's own (checked whether or not we have a client
  under it); `<new>`'s server is unknown, is this server, is not behind the
  link the line came over, or is the source itself; the `N`'s address does
  not decode.
- **It is passed on** (logged) when only our own copy lacks something: no
  such client here, ours is a device, `<new>` is in use here. The servers
  behind us may still have the copy the line is for.
- **It is dropped** when it is not whole: the bare letter, a missing
  parameter, a state other than `L` or `H`, numerics that are not full or
  are equal, an `N` with too few or too many parameters.

Why stop: a line that names a client behind the wrong link, or a ghost that
is not the sender's, would renumber some other server's user on every server
it reached.

An independent audit (2026-12-17) attacked the rule. It found one genuine
line that stops, and no case where stopping leaves a server worse off than
passing on did:

- **A SQUIT that crosses the line.** A third server's side removes the new
  client's server (an operator's or services' SQUIT) while the line is on
  its way. The third server no longer knows that server and stops the line.
  The client is gone there and behind it either way, and the rebinding
  server removes its rebound client when the SQUIT reaches it. But the third
  server, and the servers behind it, keep the ghost under its old numeric,
  and nothing ends it until the rebinding server reuses that numeric or
  leaves. Before this change every rebind left that ghost on every third
  server, so this is the old behaviour surviving in one race, not a new one.
  The warning logged names the case. Not fixed: closing it means a third
  server removes a user on the strength of this line, which the approved
  design does not let a receiver do ("a receiver never decides anything").
  Registered; it gets its own section in ship 2's design note.

The audit also found two line shapes the first version of the rule missed
(`<old>` under another server's numeric where the receiver has no such
client; `<new>` on the rebinding server itself). Neither can be a genuine
line and neither was ever applied wrongly on a server that had the client's
real owner, but both were passed on. Both stop now.

A receiver never decides anything: only the server that held the ghost says
it was rebound, and the Keycloak check stays with that server.

## Mixed builds

- **New sender, older fork server beside it:** the older server has no
  handler. It passes on the bare subcommand letter, without parameters, and
  changes nothing: it keeps the stale ghost as today. A new server *behind*
  an older one gets the bare letter and drops it: also as today. Run on the
  bed 2026-12-17 with the third server one build older: it heard the whole
  line, kept the stale ghost, and nothing else failed.
- **Older sender:** sends nothing, as today. Run on the bed 2026-12-17 with
  the rebinding server one build older: the third server stays stale, as
  today, and nothing else failed.
- **Legacy servers and X3:** unchanged from the rebinding server. From a new
  third server they now get the `BX P` they were missing.

No flag, and no ordering constraint on deployment.

## Problem 2, the shown host: its own change, first

The rebind writes the `N`'s host to the real-host field only and derives the
shown host by the ordinary rule, as an `N` does. A hidden host stays hidden;
users are sent a host change only when the shown host really changes.

It is separate from the announce because it is a privacy bug on two servers
today, and small. The announce is then built on it.

**What it leaves open** (already in the register as "rebind ignores the N
mode string"): the rebound client keeps the ghost's other user modes. If the
user's modes changed on the other side during the split (oper, `+x` taken
off, TLS), the rebinding server and now the third servers keep the ghost's.
Taking the `N`'s modes as the truth touches oper state and wants its own
design; the line above already carries them.

## Not covered

- The relay case (a server standing between two servers that each hold a
  live copy): ship 2.
- A SQUIT of the new client's server from a third server's side that
  crosses the line: see "What a receiver does". Read, not run; registered.
- A KILL of the ghost from a third server's side that crosses the rebind:
  the rebinding server no longer has the numeric and drops it, the third
  server has already removed the user. The user then exists on two servers
  and not on the third until the next relink. Read, not run; registered.

## Tests

- Unit (cmocka, first): the shown host after a rebind; the receiver's guards
  one by one, the renumbering, the record for `L` and `H`, the `BX P` to
  legacy links, the forward, the bare line; the sender's line from both
  rebind paths.
- Bed, hub2 linked throughout (written, failing on `36ad2eda` for both
  problems): primary on the hub with a hidden host, a device on the leaf; the
  leaf splits and promotes its device; the hub's primary drops and is held;
  relink. The hub and hub2 must show the leaf's client as the primary and the
  hidden host, hub2's users must have seen nothing, and a message from hub2
  to the nick must arrive.
