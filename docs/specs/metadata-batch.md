---
title: Metadata Batches
layout: spec
work-in-progress: true
copyrights:
  -
    name: "AfterNET Development"
    period: "2026"
extends:
  - metadata
---

## Notes for implementing this vendored specification

This is a vendored specification. It is not an IRCv3 Working Group document and
has not been submitted to it.

Every name this specification defines carries the `evilnet.github.io/` vendor
prefix: the `evilnet.github.io/metadata-batch` capability and three batch
types, the client's `evilnet.github.io/metadata-batch` and the server's
`evilnet.github.io/metadata-batch-set` and
`evilnet.github.io/metadata-batch-sub`. Software implementing it
MUST NOT use an unprefixed or `draft/`-prefixed form of any of these names.

The [client batch][] framework requires specifications that depend on it to be
draft specifications using only capability names prefixed by `draft/`. This
is a vendor specification, not an IRCv3 draft, and it uses a vendor prefix in
the same spirit: its names cannot be mistaken for ratified ones, and they
cannot collide with a name the Working Group assigns.

This specification extends the work-in-progress [metadata][] specification. It
is written to hold for both `draft/metadata-2` and the `draft/metadata-3`
revision proposed in [ircv3-specifications#613][metadata-3]: wherever the two
differ (reply codes, how notifications and rate limits are sent, whether
subscribing triggers a synchronization), this document defers to whichever
metadata capability the client and server negotiated, and says so. "The
metadata capability" below means that negotiated capability.

This is a work-in-progress specification and may change in incompatible ways.


## Introduction

This specification adds a batch type that clients use to send many `METADATA`
changes, or many subscription requests, as one unit.

## Motivation

The [metadata][] specification changes one key per command. That suits a
client that sets an avatar or a status. It does not suit a client that keeps
several hundred keys, such as one that stores its user's preferences on the
server so that they follow the user to every device and survive a reinstall.
Such a client has to write its whole set once, subscribe to all of it on every
connection, and do both without being held back by flood protection that was
tuned for one command at a time. A first sync of such a client is on the
order of 130 `SET` commands; where each command is charged two seconds or
more, that is several minutes of waiting, which is why a client today has to
pack everything into one value or a file.

One key per preference is deliberate. Keys are independent, so two devices
that change different preferences at the same moment both succeed. A single
large value holding every preference would be replaced whole by whichever
device wrote last.

A metadata batch keeps one key per command and lets the server treat the group
as one request.

This paragraph is non-normative. The use case above also depends on server
behaviour that neither metadata version defines: a store of keys kept by
account rather than by connection, keys that only their owner can see, and
a user's own changes delivered to their other connections. This
specification does not define that behaviour, and a metadata batch works the
same on a server without it.

## Architecture

### Dependencies

This specification depends on the [`batch`][] capability and on a metadata
capability of the [metadata][] specification (`draft/metadata-2` or
`draft/metadata-3`). Both MUST be negotiated to use metadata batches. The
order of capability negotiation is not significant and MUST NOT be enforced.

The client's own batch is permitted by this specification's capability, as
the [client batch][] framework provides: a client batch "does not depend on
the `batch` capability, which is used for server-initiated batches only".
`batch` is required because the answer to a metadata batch is made of
server-initiated batches. Once connection registration
has completed, a server refuses a metadata batch opened by a client that has
not negotiated `batch` as it refuses a batch type it does not support (see
Capabilities); for such a client before registration, see Sent by clients.

This specification also uses the [client batch][], [message tags][] and
[standard replies][] frameworks. A metadata batch sent before connection
registration has completed (Sent by clients) additionally requires the client
to have authenticated with [SASL][].

### Capabilities

This specification adds the `evilnet.github.io/metadata-batch` capability.

Clients requesting this capability indicate that they are capable of sending
the batch type described below and of handling the batches the server sends in
answer.

The capability MUST be advertised by servers with a REQUIRED value: a comma
(`,`) (0x2C) separated list of tokens. Each token consists of a key with an
optional value attached. If there is a value attached, the value is separated
from the key by an equals sign (`=`) (0x3D). That is,
`<key>[=<value>][,<key2>[=<value2>][,<keyN>[=<valueN>]]]`. Each REQUIRED key
specified in this document MUST occur exactly once, with a non-negative
integer as its value. A client that finds a REQUIRED key missing, or its
value not a non-negative integer, MUST NOT open metadata batches.

Clients MUST ignore every token with a key that they don't understand.

The following capability keys are defined:

* `max-lines` - the maximum number of `METADATA` commands allowed in one
  metadata batch. *REQUIRED*
* `max-bytes` - the maximum total byte length of the commands in one metadata
  batch, as defined below. *REQUIRED*
* `before-connect` - the server accepts a metadata batch of subscription
  commands before connection registration has completed, as Sent by clients
  describes. *OPTIONAL*. It has no value; clients MUST ignore a value attached
  to it.

Each command in the batch contributes to `max-bytes` the length in bytes of
its command name, plus, for each of its parameters, one byte for the space
before it and the length of the parameter itself. The colon (`:`) (0x3A) that
introduces a trailing parameter is not counted, and neither are the command's
tags, its source if any, additional spaces, or the trailing CR LF. For
example, `METADATA * SET example.org/theme :dark` contributes 37 bytes. This
is not how the [multiline][] specification counts its own `max-bytes`, which
covers only the message texts.

Servers MAY change these values at any time and announce the change with
`CAP NEW`, as for any capability value; a server that starts or stops
accepting batches before registration announces the arrival or removal of the
`before-connect` token the same way. A metadata batch is held to the
`max-lines` and `max-bytes` in effect when it was opened, whatever the values
become while it is open. Servers MAY also stop offering the
capability, and announce that with `CAP DEL`. A client that, after
connection registration has completed, opens a metadata batch while the
capability is not offered (for example a client that did not negotiate
[`cap-notify`][cap-notify] and so was not told), or without having negotiated
`batch`, is answered as for any batch type the server does not support, with
`FAIL BATCH UNKNOWN_TYPE`.

Servers SHOULD NOT offer this capability while they offer no metadata
capability.

### Batch types

This specification adds three batch types:

* `evilnet.github.io/metadata-batch`, sent by clients only, to carry `METADATA`
  commands (a metadata batch);
* `evilnet.github.io/metadata-batch-set`, sent by servers only, to carry the
  replies to a metadata batch's `SET` commands;
* `evilnet.github.io/metadata-batch-sub`, sent by servers only, to carry the
  replies to a metadata batch's `SUB` and `UNSUB` commands.

In addition to the base batch parameters (reference tag and type), each of the
three has one additional parameter, the target.

#### Sent by clients

The target is the client itself: `*` or the client's own nickname, which
name the same target. A server refuses a batch with any other target, a
channel or another user among them, as it is opened (see Errors). In
particular, a `SET` on another user, which the metadata capability may allow
a privileged client, and a `SET` on a channel are not available in a batch.
Target names are compared using the server's casemapping.

A self target (`*` or the client's own nickname) names the client's
connection, whatever its nickname becomes. If the client's nickname changes
while the batch is open, the batch's commands still apply to the client, those
that name the nickname the batch was opened on included, and never to whoever
holds that nickname when the batch is processed. A command naming a nickname
the client no longer holds, other than the one the batch was opened on, does
not name the batch's target; in a batch opened on `*`, that includes every
former nickname of the client.

A metadata batch MUST contain only `METADATA` commands, and each of them MUST
be one of the following:

* `METADATA <target> SET <key> ...`, in any form the server accepts outside a
  batch
* `METADATA <target> SUB <key1> [<key2> ...]`
* `METADATA <target> UNSUB <key1> [<key2> ...]`

In each, `<target>` MUST name the batch's target, the client itself. A batch
holds one kind of command: `SET` commands only, or `SUB` and `UNSUB` commands
only. Its first command fixes the kind, and clients MUST NOT send a command of
the other kind in it; a server fails the batch at such a command (see
Errors). A client that needs both sends two batches, in the order it needs. A
batch MAY be empty.

Before connection registration has completed, clients MUST NOT open a
metadata batch unless the capability's value holds the `before-connect`
token. When it does, a client MAY open a metadata batch before registration
has completed, if all of the following hold:

* the client has authenticated: it has received `903 RPL_SASLSUCCESS` for a
  [SASL][] authentication on this connection;
* the client has not yet sent `CAP END`, and it sends the batch's closing
  `BATCH -` before it sends `CAP END`;
* the batch's target is `*`;
* the batch holds `SUB` and `UNSUB` commands only.

Both ends of this window are messages the client itself receives or sends. A
server completes registration at a moment the client cannot observe, which is
why the window is not defined as "until registration completes". Once it has
sent `CAP END`, a client MUST NOT open a metadata batch until registration
has completed.

A server refuses an opening `BATCH` sent before registration has completed
that does not meet these conditions, from a client that has negotiated this
capability, a metadata capability and `batch` (see Errors). It fails a batch
that breaks them after it was opened: one that holds a `SET`, and one that is
still open when the server receives `CAP END`. As after registration, no
other command may be sent while the batch is open, `NICK`, `USER`,
`AUTHENTICATE`, `PING` and `PONG` included; the server fails the batch at
such a command (see below) and processes the command as it would with no
batch open. Registration then goes on as it would have. An opening that does
meet the conditions is otherwise treated as one after registration is: its
reference is checked, the limit on openings applies, and the server judges
the batch when it is closed as it judges one after registration.

The subscriptions a batch makes before registration are the connection's own
and MUST be in effect when registration completes and afterwards, as those
made by `SUB` commands sent before registration are.

A client that has not negotiated `batch` is not using metadata batches: before
registration has completed, a server MAY ignore its opening `BATCH` without
a reply and process the commands tagged with its reference as the ordinary
commands they are, without the tag's meaning (a `SET` the metadata capability
accepts before registration is then applied).

After sending a metadata batch's closing `BATCH -` command, or after
receiving a `FAIL BATCH` reply for it, clients MUST NOT send any further
command tagged with its reference.

The [client batch][] framework's rules apply to a metadata batch as to any
client batch: "Once a client has opened a batch, it MUST NOT send any
messages that are not part of the batch, until it is closed (with BATCH
-reference-tag)", and "Clients MUST NOT send nested batches, i.e. clients may
not send BATCH commands with a batch tag." So while a metadata batch is open
on a connection -- it has neither been ended with `BATCH -` nor failed --
clients MUST NOT send on it anything but the batch's own `METADATA` commands,
tagged with its reference, and its closing `BATCH -`: no other command, a
`PING` or `PONG` included, and no opening of another client batch, of this
or any other type, with or without a `batch` tag. A client that has anything
else to send sends it before the opening `BATCH` or after the closing one; a
batch is open only briefly (a server fails one that is not ended in time, see
Errors).

The framework names no server action for a command that is not part of an
open batch. This specification does: a server MUST fail the batch at such a
command (`METADATA_BATCH_INVALID`, see Errors). The `FAIL BATCH` carries the
label of the batch's opening `BATCH`, and nothing of the batch is processed.
The server then processes the command as it would with no batch open, and
the command's reply carries the command's own label. A command tagged with
the batch's own reference that is not a `METADATA` command fails the batch
the same way and MUST NOT be processed (see Errors).

When receiving a metadata batch, servers MUST collect its commands and wait
until the full batch has been received before processing any of them. Once the
batch has ended and the server has taken it, the server processes its
commands in the order they were sent.

Each command is processed as the same command would be if it had been sent
alone, outside a batch, at that point. It is subject to the same checks and
has the same effect, including the notifications the metadata capability
sends to subscribed clients and any notification it sends the client itself.
The one exception is synchronization after `SUB`, described below. A command
that fails does not prevent the commands after it from being processed, and
does not undo the commands before it.

A metadata batch is not a transaction. Other clients, and other servers on the
network, can observe the batch partly applied.

The server MUST treat the batch as one request for the purpose of rate
limiting: it MUST NOT answer an individual command of an accepted batch with
the metadata capability's rate-limit reply (`FAIL METADATA RATE_LIMITED` in
`draft/metadata-2`, which defines it for `SET`; `775 ERR_METADATARATELIMIT` in
`draft/metadata-3`). A server that will not take the batch now refuses it as a
whole; see Errors.

A batch is accepted once the server has received its closing `BATCH` and has
sent no `FAIL BATCH` for it. A server fails a batch where it finds the
error: at its opening `BATCH`, at a command of the batch, at a command that
is not part of the batch (see Sent by clients), at its closing `BATCH`, or
when the batch was not ended in time. A `FAIL BATCH` reply for a batch can
therefore arrive at any point after its opening `BATCH`, before or after the
client has sent the closing `BATCH -`. A server sends exactly one
`FAIL BATCH` reply for a batch that fails, and none for a batch it accepts.
Servers MUST fail a batch at the command where the error is found, and leave
to the closing `BATCH` only what can be known there alone, such as a refusal
to take the batch now (`METADATA_BATCH_COOLDOWN`).

Servers SHOULD limit how often a client may open metadata batches, whether or
not they succeed, and how often it may have one processed. Servers MAY take
the number of recipients of a batch's notifications into account.

#### Sent by servers

Servers MUST NOT send a batch of type `evilnet.github.io/metadata-batch`.
After processing a metadata batch, the server answers it with one batch of
the metadata batch's kind:

* a batch of `SET` commands with one `evilnet.github.io/metadata-batch-set`
  batch holding the replies to the `SET` commands;
* a batch of `SUB` and `UNSUB` commands with one
  `evilnet.github.io/metadata-batch-sub` batch holding the replies to the
  `SUB` and `UNSUB` commands, followed, under `draft/metadata-3`, by the
  synchronization described below.

The parameter of the answer's batch is the client's nickname when the batch
is processed, or `*`: by a server that echoes `*` in its replies to a command
sent to `*`, and until the server has accepted a nickname for the connection.
A server may defer accepting a nickname until registration, so a client that
has sent `NICK` before registration can still be answered `*`. A client
matching the answer to a batch it sent before registration MUST accept either
`*` or the nickname it sent. A self target names the connection, and the
nickname the batch was opened on may by then be someone else's. The replies
inside a batch are those the commands would have been answered with alone.

A batch with no commands is answered with nothing (see Labeled response for a
labeled one). The server answers metadata batches in the order they were
closed; at most one metadata batch of a connection is open at a time. The
answer to a labeled metadata batch is wrapped as Labeled response describes;
otherwise the `-set` or `-sub` batch is not nested in any batch.

Matching replies to commands. The `-set` batch MUST hold exactly one reply
per `SET` command, in the order the commands were sent, and nothing else: a
`761`, a `766` or a `FAIL METADATA` standard reply (or, under
`draft/metadata-3`, a `461` for a malformed `SET`). In the `-sub` batch the
replies to the `SUB` and `UNSUB` commands come in the order the commands were
sent, and each reply that concerns a key names it. A command naming several
keys is answered as it would be alone, as the metadata capability answers it:
under `draft/metadata-2`, an `UNSUB` is answered with a `771` for every valid
key it names, whether or not the client was subscribed to it. A command that
stops at the subscription limit names the key it stopped at
(`FAIL METADATA TOO_MANY_SUBS <key>`): that key and the keys after it in the
same command were not processed and get no other reply, and the commands
after it are still processed. Clients SHOULD NOT name a key more than once
across the commands of one batch: replies are matched by the key they name,
and a key named twice has replies a client cannot tell apart.

Servers MAY send the following inside the `-set` batch:

* `761 RPL_KEYVALUE`
* `766 RPL_KEYNOTSET`
* `461 ERR_NEEDMOREPARAMS` (`draft/metadata-3`)
* `FAIL METADATA` standard replies

and the following inside the `-sub` batch:

* `770 RPL_METADATASUBOK`
* `771 RPL_METADATAUNSUBOK`
* `461 ERR_NEEDMOREPARAMS` (`draft/metadata-3`)
* `FAIL METADATA`, `WARN METADATA` and `NOTE METADATA` standard replies

and MUST NOT send anything else in either of them, in particular not the
metadata capability's rate-limit reply.

A malformed `SET`, `SUB` or `UNSUB` (one with no key, for example) is
answered as it would be alone, in the batch of its kind.

Notifications the metadata capability sends for changes the batch made, the
sending client's own among them, are not part of the answer, MUST NOT carry
the `batch` tag of the `-set` batch, and MAY arrive before, between or after
its lines.

A standard reply inside the `-set` or `-sub` batch is the reply to one `METADATA`
command of the client's batch and keeps the class (`FAIL`, `WARN` or `NOTE`)
the metadata capability gives it for that command. It does not mean the batch
failed.

Servers MUST NOT use the `-set` or `-sub` batch type for any other purpose.

#### Synchronization after subscribing

Where the metadata capability makes synchronization after a subscription
optional, as `draft/metadata-2` does, it remains optional here. Under
`draft/metadata-2`, the current values a server sends after a subscription
are ordinary `METADATA` messages and are not replies to a command of the
batch. The server MUST send them after the `-sub` batch's closing `BATCH`.
A `774` sent for the same reason is likewise sent after the `-sub` batch,
once for each concrete target. `*ALL` is not used.

`draft/metadata-3` requires the server to synchronize after a `SUB` command
that added subscriptions, with a `metadata` batch with `*ALL` as its parameter
or a `774` reply with `*ALL` as its target. In a metadata batch the server
MUST NOT do so once per `SUB` command. If, after the last command of the
batch, the client is subscribed to at least one key it was not subscribed to
when processing began, a `draft/metadata-3` server MUST synchronize exactly
once, for those keys. The synchronization comes after the `-sub` batch and is
sent as that capability sends the synchronization of a `SUB`: one `metadata`
batch with `*ALL` as its parameter or one `774` with `*ALL` as its target (for
a labeled metadata batch, inside its labeled response, as for a labeled
`SUB`). Otherwise it MUST NOT synchronize.

A metadata batch processed before connection registration has completed is
not followed by a synchronization, under either metadata version, and the
server MUST NOT send one for it. `draft/metadata-3` generates none for a
`SUB` used before connection registration has completed, and the client is
sent its own metadata during registration, as the metadata capability
requires.

### Errors

Servers MUST use `FAIL` messages from the [standard replies][] framework to
notify clients of errors with a metadata batch as a whole. The command is
`BATCH` and the following codes are defined:

* `METADATA_BATCH_MAX_LINES <limit>`: `max-lines` limit exceeded
* `METADATA_BATCH_MAX_BYTES <limit>`: `max-bytes` limit exceeded
* `METADATA_BATCH_INVALID_TARGET <batch-target> <provided-target>`: a `SET`,
  `SUB` or `UNSUB` whose target does not name the batch's target, the client
  itself
* `METADATA_BATCH_COOLDOWN <seconds>`: sent in reply to the closing `BATCH`
  only: the server will not take the batch now, for a rate-limiting reason.
  `<seconds>` is a positive integer, the time after which the server would
  take the same batch as things stand when it sends the reply. Activity of
  the client, or of other connections of the same account, can lengthen it
* `METADATA_BATCH_INVALID`: any other error, including:
    * an opening `BATCH` that has no target or whose target is not `*` or the
      client's own nickname;
    * an opening `BATCH` sent before connection registration has completed,
      by a client that has negotiated `batch` (see Sent by clients for one
      that has not), that Sent by clients does not allow: the server does not
      advertise `before-connect`, the client has not authenticated, it has
      already sent `CAP END`, or the target is not `*`;
    * a command in the batch that is not one of those listed above, which in
      a batch opened before registration includes `SET`;
    * a command of the other kind than the batch's first command;
    * a command that carries a tag other than `batch` (see Message tags);
    * a command longer than the server accepts as a command of a batch;
    * a batch opened before registration that is still open when the server
      receives `CAP END`;
    * a line received while the batch is open that was too long for the
      server to read whole;
    * a command received while the batch is open that is not part of it: any
      command other than the batch's own `METADATA` commands and its closing
      `BATCH -` (a `PING` or `PONG` among them), and a `BATCH` command that
      carries a `batch` tag (see Sent by clients). The server then processes
      that command as it would with no batch open, except a command tagged
      with the batch's own reference that is not a `METADATA` command: that
      one fails the batch the same way and is not processed;
    * another client batch opened while the batch is open, or the client
      ceasing to use this capability, the metadata capability or `batch`
      while it is open (see Server implementation considerations). The
      server MUST send the `FAIL BATCH` before the `CAP ACK` or `CAP DEL`
      that takes the capability away

A server also refuses or ends a metadata batch with the `FAIL BATCH` codes it
uses for client batches of any type, among them `UNKNOWN_TYPE <reference> <type>` (once
connection registration has completed: the capability is not offered, or the
client has not negotiated `batch`; before then, see Sent by clients),
`INVALID_REFTAG <reference>` (the reference is not valid; also for an opening
inside the window before registration),
`RATE_LIMIT_EXCEEDED <reference>` (the client has
opened more batches in a period than the server allows) and
`TIMEOUT <reference>` (the batch was not ended in time). A server that looks
for abandoned batches periodically can send `TIMEOUT` some time after the
batch's time ran out. A server MAY close a connection that never completed
registration without a `FAIL BATCH` reply for a batch still open on it; that
batch goes with the connection, and none of its commands is processed.

When a server sends any of these, or any other `FAIL BATCH` reply for the
batch, it MUST discard the whole batch. None of its commands is processed, no
`-set` or `-sub` batch is sent, and, unless the client has opened another client
batch in between (which Sent by clients forbids), the server sends nothing
more in reply to the `BATCH -` command that ends it (see Labeled response for
a label on that command).

The server MUST ignore every `METADATA` command tagged with that batch's
reference that arrives before the batch's closing `BATCH -` command, whether
it arrived before the failure or after it, unless the client has opened
another client batch in between (which Sent by clients forbids). After the
closing `BATCH -`, and after a batch has ended and been processed, the server
MUST ignore a `METADATA` command tagged with its reference; clients MUST
NOT send one (see Sent by clients).

A server is not required to drop other commands tagged with the reference of
a batch that failed or ended. It MAY process them as the ordinary commands
they are, without the tag's meaning; clients MUST NOT send them (see Sent by
clients).

These replies concern the batch as a whole, which is what `FAIL` means in the
[standard replies][] framework: the `BATCH` could not be carried out at all. A
command that is well formed but is refused for its own reasons (an invalid
key, a key limit reached, missing permission, too many subscriptions) is
reported in the `-set` or `-sub` batch, as its kind is, and does not fail the
batch.

## Interaction with other specifications

### Message tags ([spec][message tags])

Clients MUST NOT send tags other than `batch` on the commands within a
metadata batch. A server MUST fail the batch at a command that carries any
other tag (`METADATA_BATCH_INVALID`). A `label` on such a command is not the
batch's: the `FAIL BATCH` carries the label of the opening `BATCH`, and the
command's own label is acknowledged as [labeled response][labeled response]
requires for a command that produces no other response (an `ACK`).

### Labeled response ([spec][labeled response])

A client that wants a labeled response sends the `label` tag on the opening
`BATCH` command of its metadata batch. The answer to the batch (Sent by
servers) is then the response to that labeled command and follows
[labeled response][labeled response] as any response does: a
`labeled-response` batch carrying the label, holding the answer, when it is
more than one message; the label on the answer's one message (a lone `-set` or
`-sub` batch carries it on its opening `BATCH`) when it is one; an `ACK` when
the batch held no commands. A batch that fails carries the label on its
`FAIL BATCH` reply.

Clients SHOULD NOT send a label on the closing `BATCH -` command. That label
is not the batch's: it appears nowhere in the answer, or in a `FAIL BATCH`
sent at that command. The command has no response of its own, so a labeled
one is acknowledged as [labeled response][labeled response] requires for such
a command (an `ACK`), whether the batch is processed there, refused there, or
had failed before it.

### Metadata ([spec][metadata])

Nothing in this specification changes the limits the metadata capability
advertises (`max-keys`, `max-subs`, `max-value-bytes` and, in
`draft/metadata-3`, `max-key-bytes`), the rules for valid keys and values, or
who may set a key on a target. A metadata batch is another way to send
commands that specification already defines.

Clients that have not negotiated `evilnet.github.io/metadata-batch` are
unaffected. They receive the same notifications for a change made in a batch
as for a change made by a single command.

## Client implementation considerations

This section is non-normative.

A batch is bounded by `max-lines` and `max-bytes`. A client with more to send
than one batch allows sends several batches, one after another. The server
may refuse a batch at its closing `BATCH` for a time the client cannot know
in advance (`METADATA_BATCH_COOLDOWN <seconds>`), and it may refuse an
opening when too many batches were opened in a period. The commands of a
refused batch were not processed and need to be sent again, in a new batch,
once the time named has passed. A server may charge what it read for a batch
it did not process, the refused batch itself included, so the time it names
can include that charge; and a client that keeps sending commands the server
throws away (commands of a batch that failed, commands sent behind a refused
opening) can be held back or disconnected as it would be for any other input
it sends too fast.

A server may disconnect a client that has more unread input queued than it
allows. A server can leave room for one batch at the largest its limits
allow, but not for several. A client that sends one batch and waits for its
answer before it sends the next, or keeps what it has sent and not yet seen
answered within one batch of the largest size, stays within that room.

A batch the server has failed is still open on the client's side until the
client sends its closing `BATCH` command. A client that receives a
`FAIL BATCH` for a batch it is still sending stops sending the batch's
commands and sends the closing `BATCH` command before any other command.
Sent by clients forbids other commands until the batch is closed, and a
server may count the failed batch's room as in use until then, so a command
sent before the close with much input queued behind it can get the client
disconnected.

A `SUB` command names several keys, so a client can subscribe to several
hundred keys in a few dozen lines. `draft/metadata-3` advises no more than 12
keys per `GET`, `SUB` or `UNSUB` command unless the server is known to accept
more. A client that keeps its preferences in metadata can subscribe to
all of them in one batch.

Where the server advertises `before-connect`, that batch is best sent before
registration: after the client's SASL authentication has succeeded (`903`)
and before `CAP END`. The subscriptions are then in effect when the server
sends the client its metadata during registration, so a change another
connection makes cannot fall between that burst and the subscription. Without
the token the client subscribes right after registration, and a change made
between the burst and the subscription is not notified to it. Changes (`SET`)
belong after registration: a batch before registration cannot hold them. A
client should not expect to be sent anything about metadata before it has
registered, other than the answer to its batch. A batch processed before
registration counts toward the server's rate limiting as any other does, so a
client has to be ready for `METADATA_BATCH_COOLDOWN` on its first batch after
registration.

Subscriptions belong to the connection that made them. A client sends its
subscriptions on each connection, as it opens each one: nothing carries over
a disconnect.

Servers send a client its own metadata during connection registration, as the
[metadata][] specification requires, so a client does not need to list its own
keys after connecting. When a `draft/metadata-3` server answers the batch's
subscriptions with a `774` reply for `*ALL`, the client should request
synchronization later, as that specification describes. A client that keeps
hundreds of keys receives all of them at once during registration; it should
read its connection promptly while it registers.

Because a batch is not a transaction, a client must read the answer to learn
which keys were stored. The answer has no enclosing batch of its own: a client
knows which kind of command it sent, so it knows that a `-set` or a `-sub`
batch is coming (or nothing, for an empty unlabeled batch), and since at most
one metadata batch is open at a time and answers come in the order batches
were closed, the next `-set` or `-sub` batch it receives is that batch's. A
labeled batch's answer is told by its label. The `-set` batch holds one reply
per `SET` in the order sent, so the n-th reply answers the n-th `SET`; the
replies in the `-sub` batch are matched by the key they name. A client should
write only the keys that changed, not its whole set, both to stay within the
limits and so that another device's concurrent change to a different key is
left alone.

A client that is subscribed to keys it changes in a batch can also receive the
metadata capability's notification for a changed key, as it would for a
single command. Such a notification is not part of the answer, carries no
`batch` tag of the answer's, and can arrive before, between or after its
lines.

When the capability is not available, the same commands sent one at a time
have the same effect, more slowly.

## Server implementation considerations

This section is non-normative.

The purpose of the batch is to let a well-behaved client send a group of
changes without waiting out per-command flood protection, while paying for
them. A workable model is a meter: a debt, kept per account and per
connection, that drains at one second per second, apart from the per-command
flood protection. Each command of a batch is priced as the same command
would be charged alone. The batch is judged once, at its closing `BATCH`,
before any of its commands is processed, against the larger of the two
debts: it is taken when there is no debt or when the debt plus its price
stays within a window, and its price is then added to both debts. Otherwise
it is refused whole with `METADATA_BATCH_COOLDOWN`, naming when the same
batch would be taken. Other commands are not delayed by that debt. Keeping
the debt by account means a reconnect or a second connection does not clear
it; keeping it by connection too judges a connection that is not logged in.
A batch whose price alone is more than the window is best taken when there is
no debt, or it could never be taken. Nothing in this model needs to be sent
between servers.

A batch that fails, is refused or is abandoned has done none of the work the
meter prices: nothing was stored, nothing was relayed to other servers, and no
client was notified. But the server read it, and a client may have sent the
whole batch behind its `BATCH +` before it could read the failure; charging
those commands one by one as ordinary commands can hold the client back for
minutes, or disconnect it, for one mistake. A server can instead charge what
it reads and throws away by its size, to the connection's debt only (so that
one device's broken batches do not hold back the account's other devices),
and only up to a bound: once a connection has thrown away a window's worth,
further thrown-away input is charged as ordinary commands, and a client that
keeps sending it is held back and disconnected like any client that floods.
A batch the meter refuses can be charged the same way, as long as the time
the refusal names includes that charge, or the same batch sent again then
might not fit. That does not make a failure free, and a server should make
sure a failing batch cannot be used to send input at no cost:

* The opening `BATCH` command is an ordinary command and is charged as one,
  whatever becomes of the batch.
* The number of batches a client may open in a period should be limited
  whether or not they succeed. That bounds how many batches a client can make
  the server read and throw away in that period.
* Commands tagged with the reference of a batch that failed, was refused or
  ended, and a closing `BATCH -` that names no open batch, can be dropped as
  soon as they are read, without being processed, and charged by size as
  above; the `METADATA` ones among them are ignored as Errors describes.
* Only commands that belong to the open batch escape the per-command charge.
  Anything else a client sends while a batch is open is charged as usual.

A server that keeps one record of failed or ended references for all its
client batch types may ignore other commands tagged with such a reference too,
such as `PRIVMSG` and `NOTICE`; this specification asks it only of
`METADATA`. Such a server may also keep only the most recent such reference
of a connection and forget it when the client opens another client batch. A
client can see the difference in one case: it opens another batch before it
has read the `FAIL BATCH` for the previous one and goes on sending commands
tagged with the previous reference, which the server then processes as
ordinary commands. Sent by clients forbids opening a batch while another is
open for this reason.

A server that advertises `before-connect` holds a batch for a connection
that has not registered. Requiring authentication first keeps an anonymous
socket from making the server hold `max-bytes` of commands, or process them
without the per-command charge. For an authenticated connection the batch's
own bounds apply as they do after registration: `max-lines`, `max-bytes`, one
open client batch per connection, and the limit on openings, against which an
accepted opening before registration counts like any other. A server can
judge such a batch against the account the client authenticated as, as it
judges a batch after registration; that debt need not end when registration
completes. A batch left open before registration lasts at most until the
server closes the connection for not registering; it may be failed with
`TIMEOUT` before then, or go with the connection unanswered (see Errors). A
server's limit on what it queues for a connection that has not registered may
be lower than its limit after registration; size it for the answer to a
batch, which grows with the number of keys the batch names.

Subscriptions belong to one connection. A server where a new connection can
take over a client that already exists should give that client the new
connection's subscriptions and none of the previous connection's. A debt kept
by account stays with the account.

Keep in mind that a client may send an entire batch at once, and that a batch
waits unread like any input while per-command flood protection holds the
client back (its opening `BATCH` is an ordinary command). A server that
disconnects a client whose queue of unread input passes a limit should leave
room, while a batch is in flight, for one batch as large as its limits allow
on the wire: `max-lines` commands of the largest size a command of a batch
can have as sent, plus the opening and closing lines. `max-bytes` does not
bound that, as it leaves tags, the colon, additional spaces and line endings
uncounted. For example, with references of at most 64 bytes, a command body
of at most 512 bytes and a nickname of at most 30 bytes: a command is at most
`@batch=` (7 bytes), the reference (64), a space (1), the body (512) and CR LF
(2), 586 bytes; an untagged opening line is at most `BATCH +` (7), the
reference (64), ` evilnet.github.io/metadata-batch ` (34), the nickname (30)
and CR LF (2), 137 bytes; the closing line `BATCH -` (7), the reference (64)
and CR LF (2), 73 bytes. At `max-lines` 100 that is 100 x 586 + 137 + 73 =
58,810 bytes. A server that does this can fail a batch at a command longer
than the largest a command of a batch can be (`METADATA_BATCH_INVALID`), so
that the room holds. The room is for the batch, not for other commands queued
behind it: a server can treat a command that is not part of the batch, taken
from that input while a batch is in flight with more than the usual limit of
unread input still behind it, as it treats any client that passes the limit:
by disconnecting it.

Consider the size of what a full batch causes the server to send. The
`-set` batch holds one reply per `SET` command, each repeating the key
and the value; a `SUB` or `UNSUB` command naming several keys can be answered
with one reply per key, so the answer to such a batch grows with the number
of keys it names rather than with its bytes. Every connection that is
subscribed to the changed keys and allowed to see them receives a notification
per key (under `draft/metadata-2`, a `METADATA` message), the client's own
included when it is subscribed and the metadata capability notifies it.
Configure `max-lines`, `max-bytes` and the send queue length together, so that
a client reading at a normal pace is not disconnected by the answer to a batch
it was allowed to send. The same holds for what the batch makes possible: an
account whose client keeps hundreds of keys is sent all of them during
registration, and in answer to a request to list them, in one burst each.

A server that writes such a burst in one pass keeps in its send queue
whatever the connection does not accept during that pass. How much that is
depends on the size of the socket's send buffer and on how much the client's
side takes while the server is still writing, which a server cannot count
on. With a small socket send buffer, expect nearly all of the burst to wait
in the send queue. A send queue that holds the whole burst is the only size
that is safe for every client; a server that cannot afford that should
produce the burst at the pace the client reads it.

The [metadata][] specification's own advice applies to the `-set` and `-sub`
batches as it does to a `metadata` batch: a server with a traditional send
queue should make sure it does not disconnect a client over a large batch,
for example by producing the batch at the pace the client reads it. A server
that paces a synchronization this way should hold back the notification of a
change to a key the synchronization carries until that batch has closed: a
client that applies a batch when it closes would otherwise put the batch's
older value over the newer one it was notified of.

A batch left open holds its commands in memory until it ends. Servers should
fail a batch that is not ended within a reasonable time (`TIMEOUT`). A server
may limit a connection to one open client batch, of any type. When the client
opens another all the same (Sent by clients forbids it), such a server fails
the open metadata batch (`METADATA_BATCH_INVALID`): nothing of it is
processed, no `-set` or `-sub` batch is sent, and the commands tagged with its
reference are ignored as Errors describes. A `BATCH` command tagged with the
open batch's reference, a nested batch, is a command the batch may not hold
and fails it (`METADATA_BATCH_INVALID`). A batch fails the same way when the
client stops using this capability, the metadata capability or `batch` while
it is open; its `FAIL BATCH` carries the batch's label while labeled-response
remains in use.

A server that cannot echo a reference or type whole in a `FAIL BATCH` reply
(empty, starting with `:`, too long, or holding a byte that is not printable
ASCII, 0x21 to 0x7E, such as a space) can send `*` in its place; it can also
refuse a reference that starts with `:` as `INVALID_REFTAG`, so that every
reply naming the reference can send it as a middle parameter.

## Security considerations

A metadata batch does not relax any check. Each command passes the same
validation, permission and limit checks as it would alone, so a batch gives a
client no access it did not already have. In particular the limits on keys and
subscriptions for a connection that is not logged in to an account apply
unchanged.

A batch before registration is taken only from a connection that has
authenticated (see Sent by clients). A connection that has not logged in
cannot use one before it has registered.

The batch does relax flood protection, on purpose and within stated bounds. The
bounds are `max-lines`, `max-bytes`, the price charged for each batch that is
carried out, a charge by size for what the server reads and throws away, and
a limit on how many batches may be opened in a period. Without a price on each
batch, a client could use consecutive batches to write far faster than the
server intends to allow, and each write may be relayed to other servers and
to subscribed clients.

A full batch produces a large answer in one burst. An attacker who can make a
victim's own client send large batches cannot gain from this, but a server
whose send queue is small compared with a full batch's answer can disconnect
its own well-behaved clients. See the server implementation considerations.

## Alternatives

**A large value sent over several lines**, in the manner of [multiline][],
would let a client store all its preferences as one document. Values would
then be replaced whole, so two devices changing different preferences would
overwrite each other, and every server-side limit on value size would have to
be raised. This specification keeps values small and independent.

**A file upload**, where the network offers one, stores a document of any
size. A client can merge such a document entry by entry and announce a new
version through a metadata key. The cost is in every client: each has to
implement the merge, and the retry when another device uploaded first. And
the server sees one document: it cannot keep the entries independent, limit
them, or notify a device of the one entry that changed.

**Raising per-command rate limits** for `METADATA` would help writes but would
apply to every client at all times, and would not group the answers.

**A rate-limit rule alone**, one that told clients how many `METADATA`
commands a server accepts in a period, would let a client pace itself but not
send faster: several hundred commands would still be charged and answered one
by one, and the server could not price a group of changes as one request.

**A `SET` taking several key-value pairs**, added to `draft/metadata-3`,
would group writes but not subscriptions, would still have to fit each group
on one line, and would change a specification that is still under review. A
batch works with both metadata versions as they stand and holds as many
commands as `max-lines` allows.

## Examples

This section is non-normative. Replies are shown as a `draft/metadata-2`
server sends them, except where an example says otherwise. The server in
these examples answers a `SUB` or `UNSUB` command with one reply per key, and
names the client by its nickname in the replies to a command sent to `*`; a
server may echo `*` there instead.

Capability advertisement

    Server: CAP * LS :batch draft/metadata-2=before-connect,max-subs=550,max-keys=507,max-value-bytes=300 evilnet.github.io/metadata-batch=max-lines=100,max-bytes=32768

---

Writing several keys, one of them refused

    Client: BATCH +s1 evilnet.github.io/metadata-batch *
    Client: @batch=s1 METADATA * SET example.org/theme :dark
    Client: @batch=s1 METADATA * SET example.org/font-size :14
    Client: @batch=s1 METADATA * SET $bad :x
    Client: @batch=s1 METADATA * SET example.org/old-setting
    Client: BATCH -s1

    Server: :irc.example.com BATCH +Zq4 evilnet.github.io/metadata-batch-set nick
    Server: @batch=Zq4 :irc.example.com 761 nick nick example.org/theme * :dark
    Server: @batch=Zq4 :irc.example.com 761 nick nick example.org/font-size * :14
    Server: @batch=Zq4 :irc.example.com FAIL METADATA KEY_INVALID $bad :Invalid key name
    Server: @batch=Zq4 :irc.example.com 766 nick nick example.org/old-setting :key not set
    Server: :irc.example.com BATCH -Zq4

The two valid keys were stored and the old key, which was set before, was
removed. The invalid key did not stop the commands after it. The batch held
only `SET` commands, so the answer is one `-set` batch, named by the client's
nickname, with one reply per `SET` in the order sent.

---

Writing several keys on a `draft/metadata-3` server

    Client: BATCH +s10 evilnet.github.io/metadata-batch *
    Client: @batch=s10 METADATA * SET example.org/theme :dark
    Client: @batch=s10 METADATA * SET $bad :x
    Client: @batch=s10 METADATA * SET example.org/never-set
    Client: BATCH -s10

    Server: :irc.example.com BATCH +Wd3 evilnet.github.io/metadata-batch-set *
    Server: @batch=Wd3 :irc.example.com 761 nick * example.org/theme * :dark
    Server: @batch=Wd3 :irc.example.com FAIL METADATA INVALID_KEY $bad :Invalid key
    Server: @batch=Wd3 :irc.example.com 766 nick * example.org/never-set :Key not set
    Server: :irc.example.com BATCH -Wd3

These are `draft/metadata-3`'s reply shapes: an invalid key is `INVALID_KEY`,
and removing a key that was not set succeeds with a `766`. The server in this
example echoes `*` as the target of the replies, and so names the `-set`
batch `*`.

---

Subscribing after registration

    Client: BATCH +c1 evilnet.github.io/metadata-batch *
    Client: @batch=c1 METADATA * SUB example.org/theme example.org/font-size example.org/layout
    Client: @batch=c1 METADATA * SUB example.org/sounds example.org/notify
    Client: BATCH -c1

    Server: :irc.example.com BATCH +k8Q evilnet.github.io/metadata-batch-sub nick
    Server: @batch=k8Q :irc.example.com 770 nick example.org/theme
    Server: @batch=k8Q :irc.example.com 770 nick example.org/font-size
    Server: @batch=k8Q :irc.example.com 770 nick example.org/layout
    Server: @batch=k8Q :irc.example.com 770 nick example.org/sounds
    Server: @batch=k8Q :irc.example.com 770 nick example.org/notify
    Server: :irc.example.com BATCH -k8Q

---

Subscribing before registration

    Server: CAP * LS :batch sasl draft/metadata-2=before-connect,max-subs=50,max-keys=34,max-value-bytes=300 evilnet.github.io/metadata-batch=max-lines=100,max-bytes=32768,before-connect
    Client: CAP REQ :batch draft/metadata-2 evilnet.github.io/metadata-batch sasl
    Server: :irc.example.com CAP * ACK :batch draft/metadata-2 evilnet.github.io/metadata-batch sasl
    Client: AUTHENTICATE PLAIN
    Server: AUTHENTICATE +
    Client: AUTHENTICATE <base64>
    Server: :irc.example.com 900 * *!*@* account :You are now logged in as account
    Server: :irc.example.com 903 * :SASL authentication successful
    Client: NICK nick
    Client: USER nick 0 * :nick

    Client: BATCH +r1 evilnet.github.io/metadata-batch *
    Client: @batch=r1 METADATA * SUB example.org/theme example.org/font-size example.org/layout
    Client: @batch=r1 METADATA * SUB example.org/sounds example.org/notify
    Client: BATCH -r1

    Server: :irc.example.com BATCH +0-0 evilnet.github.io/metadata-batch-sub nick
    Server: @batch=0-0 :irc.example.com 770 nick example.org/theme
    Server: @batch=0-0 :irc.example.com 770 nick example.org/font-size
    Server: @batch=0-0 :irc.example.com 770 nick example.org/layout
    Server: @batch=0-0 :irc.example.com 770 nick example.org/sounds
    Server: @batch=0-0 :irc.example.com 770 nick example.org/notify
    Server: :irc.example.com BATCH -0-0

    Client: CAP END
    Server: :irc.example.com 001 nick :Welcome to the Example IRC Network, nick
    ...
    Server: :irc.example.com BATCH +2cb-1 metadata nick
    Server: @batch=2cb-1 :irc.example.com METADATA nick example.org/theme * :dark
    Server: :irc.example.com BATCH -2cb-1
    ...

The capability's value holds `before-connect`. The client sends the batch
after `903` and ends it before `CAP END`; the answer is the same `-sub` batch
as after registration, sent when the batch is closed. Had the client not yet
sent `NICK`, or had the server deferred accepting it until registration, the
batch's parameter and the replies would name `*`. No synchronization follows.
The subscriptions are in effect when the server sends the client its own
metadata during registration (here one key the account already had), and from
then on.

---

A `SET` in a batch before registration

    Client: BATCH +r2 evilnet.github.io/metadata-batch *
    Client: @batch=r2 METADATA * SET example.org/theme :dark

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch

A batch before registration holds `SUB` and `UNSUB` commands only; the batch
fails at the `SET` and nothing of it is applied. The same reply refuses an
opening before registration that the server does not accept: the token is not
advertised, the client has not authenticated, it has already sent `CAP END`,
or the target is not `*`.

---

Subscribing on a `draft/metadata-3` server, which must synchronize after `SUB`

    Client: BATCH +c2 evilnet.github.io/metadata-batch *
    Client: @batch=c2 METADATA * SUB example.org/theme example.org/font-size
    Client: @batch=c2 METADATA * SUB example.org/sounds
    Client: BATCH -c2

    Server: :irc.example.com BATCH +h2S evilnet.github.io/metadata-batch-sub nick
    Server: @batch=h2S :irc.example.com 770 nick example.org/theme
    Server: @batch=h2S :irc.example.com 770 nick example.org/font-size
    Server: @batch=h2S :irc.example.com 770 nick example.org/sounds
    Server: :irc.example.com BATCH -h2S
    Server: :irc.example.com 774 nick *ALL 0 :Try again later

One synchronization reply for the whole batch, after the `-sub` batch, sent
as `draft/metadata-3` sends it for a `SUB`. The server could instead have sent
one `metadata` batch with `*ALL` there:

    Server: :irc.example.com BATCH +h3T evilnet.github.io/metadata-batch-sub nick
    Server: @batch=h3T :irc.example.com 770 nick example.org/theme
    Server: @batch=h3T :irc.example.com 770 nick example.org/font-size
    Server: @batch=h3T :irc.example.com 770 nick example.org/sounds
    Server: :irc.example.com BATCH -h3T
    Server: :irc.example.com BATCH +y6 metadata *ALL
    Server: @batch=y6 :irc.example.com 761 nick nick example.org/theme * :dark
    Server: @batch=y6 :irc.example.com 761 nick othernick example.org/sounds * :off
    Server: :irc.example.com BATCH -y6

---

Unsubscribing

    Client: BATCH +u1 evilnet.github.io/metadata-batch *
    Client: @batch=u1 METADATA * UNSUB example.org/sounds example.org/notify
    Client: BATCH -u1

    Server: :irc.example.com BATCH +p0W evilnet.github.io/metadata-batch-sub nick
    Server: @batch=p0W :irc.example.com 771 nick example.org/sounds
    Server: @batch=p0W :irc.example.com 771 nick example.org/notify
    Server: :irc.example.com BATCH -p0W

The client was subscribed to both keys.

---

Setting and subscribing in one batch

    Client: BATCH +m1 evilnet.github.io/metadata-batch *
    Client: @batch=m1 METADATA * SUB example.org/layout
    Client: @batch=m1 METADATA * SET example.org/theme :dark
    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Batch m1 holds SUB and UNSUB lines only: a metadata batch holds one kind of command
    Client: BATCH -m1

The first command made the batch one of subscriptions, so the `SET` fails it.
Nothing was applied, the `SUB` included, and the server sends nothing in
reply to `BATCH -m1`. A client that needs both sends two batches. In this and
the examples below that fail at a command, the server sends the `FAIL BATCH`
when it reads that command; the client may have sent the rest of the batch by
then.

---

A labeled batch

    Client: @label=abd BATCH +s15 evilnet.github.io/metadata-batch *
    Client: @batch=s15 METADATA * SET example.org/theme :light
    Client: BATCH -s15

    Server: @label=abd :irc.example.com BATCH +m5U evilnet.github.io/metadata-batch-set nick
    Server: @batch=m5U :irc.example.com 761 nick nick example.org/theme * :light
    Server: :irc.example.com BATCH -m5U

The answer is one message, the `-set` batch, which carries the label itself.
An answer of more than one message would be wrapped in a `labeled-response`
batch carrying the label.

---

A labeled batch that fails

    Client: @label=def BATCH +s11 evilnet.github.io/metadata-batch *
    Client: @batch=s11 METADATA * SET example.org/theme :light
    Client: @batch=s11 METADATA * GET example.org/theme
    Server: @label=def :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch
    Client: BATCH -s11

The `FAIL BATCH` carries the label of the opening `BATCH` and is sent at the
`GET`, a command a batch may not hold. Nothing was stored, and the server
sends nothing in reply to `BATCH -s11`.

---

An empty batch

    Client: BATCH +s12 evilnet.github.io/metadata-batch *
    Client: BATCH -s12

The server sends nothing in answer. Labeled, it is answered with an `ACK`:

    Client: @label=ghi BATCH +s14 evilnet.github.io/metadata-batch *
    Client: BATCH -s14

    Server: @label=ghi :irc.example.com ACK

---

A target other than the client

    Client: BATCH +s3 evilnet.github.io/metadata-batch #channel
    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :A metadata batch targets the client itself only
    Client: @batch=s3 METADATA #channel SET display-name :The Channel
    Client: BATCH -s3

The opening is refused: a metadata batch targets the client itself. The
command tagged with `s3` is ignored, and the server sends nothing in reply to
`BATCH -s3`. An opening on another user's nickname is refused the same way.

---

A command for another target

    Client: BATCH +s4 evilnet.github.io/metadata-batch *
    Client: @batch=s4 METADATA * SET example.org/theme :dark
    Client: @batch=s4 METADATA othernick SET example.org/theme :dark
    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID_TARGET * othernick :Invalid metadata batch target
    Client: BATCH -s4

Nothing was stored, the first `SET` included, and the server sends nothing in
reply to `BATCH -s4`: the batch had already failed.

---

A registered client that has not negotiated `batch`

    Client: CAP REQ :message-tags draft/metadata-2 evilnet.github.io/metadata-batch
    ...
    Client: BATCH +s13 evilnet.github.io/metadata-batch *

    Server: :irc.example.com FAIL BATCH UNKNOWN_TYPE s13 evilnet.github.io/metadata-batch :Unknown batch type

Nothing is stored. Without `batch` the client cannot use the metadata
capability either, which also depends on `batch`; the server in this example
answers each `METADATA` command such a client sends, tagged with `s13` or
not, as an unknown command (`421`).

---

`max-lines` exceeded

    Server: CAP * LS :evilnet.github.io/metadata-batch=max-lines=100,max-bytes=32768

    Client: BATCH +s5 evilnet.github.io/metadata-batch *
    Client: @batch=s5 METADATA * SET example.org/k000 :v
    ... 99 more lines, example.org/k001 to example.org/k099 ...
    Client: @batch=s5 METADATA * SET example.org/k100 :v
    Server: :irc.example.com FAIL BATCH METADATA_BATCH_MAX_LINES 100 :Metadata batch max-lines exceeded
    Client: BATCH -s5

The 101st command fails the batch. Nothing was stored.

---

A batch the server will not take now

    Client: BATCH +s6 evilnet.github.io/metadata-batch *
    Client: @batch=s6 METADATA * SET example.org/theme :dark
    Client: @batch=s6 METADATA * SET example.org/font-size :14
    Client: BATCH -s6

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_COOLDOWN 42 :Metadata batch refused by the rate meter; retry after the listed seconds

The reply answers the closing `BATCH`, where the server judged the whole
batch; none of its commands was processed. The same batch sent again 42
seconds later is taken, unless the client or its account has been charged
more in the meantime.

---

A command that does not belong in the batch

    Client: BATCH +s7 evilnet.github.io/metadata-batch *
    Client: @batch=s7 METADATA * SET example.org/theme :dark
    Client: @batch=s7 METADATA * CLEAR
    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch
    Client: BATCH -s7

Nothing was stored: the batch failed as a whole.

---

A command sent while the batch is open that is not part of it

    Client: @label=b8 BATCH +s8 evilnet.github.io/metadata-batch *
    Client: @batch=s8 METADATA * SET example.org/theme :dark
    Client: @label=p8 PING :check
    Server: @label=b8 :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch
    Server: @label=p8 :irc.example.com PONG irc.example.com :check
    Client: @batch=s8 METADATA * SET example.org/font-size :14
    Client: BATCH -s8

The `PING` is not part of the batch: the batch fails under its own label,
and nothing was stored. The `PING` is then answered as it would be with no
batch open. The rest of the batch's commands and its closing `BATCH -` are
ignored.

---

A batch left open

    Client: BATCH +s9 evilnet.github.io/metadata-batch *
    Client: @batch=s9 METADATA * SET example.org/theme :dark

    Server: :irc.example.com FAIL BATCH TIMEOUT s9 :Batch timed out

Nothing was stored.

[`batch`]: https://ircv3.net/specs/extensions/batch
[cap-notify]: https://ircv3.net/specs/extensions/capability-negotiation#cap-notify
[client batch]: https://ircv3.net/specs/extensions/client-batch
[message tags]: https://ircv3.net/specs/extensions/message-tags
[standard replies]: https://ircv3.net/specs/extensions/standard-replies
[labeled response]: https://ircv3.net/specs/extensions/labeled-response
[metadata]: https://ircv3.net/specs/extensions/metadata
[metadata-3]: https://github.com/ircv3/ircv3-specifications/pull/613
[multiline]: https://ircv3.net/specs/extensions/multiline
[SASL]: https://ircv3.net/specs/extensions/sasl-3.1
