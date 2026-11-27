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
prefix: the `evilnet.github.io/metadata-batch` capability and the
`evilnet.github.io/metadata-batch`, `evilnet.github.io/metadata-batch-set` and
`evilnet.github.io/metadata-batch-sub` batch types. Software implementing it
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
tuned for one command at a time.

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
`batch` is required because the answer to a metadata batch is a
server-initiated batch holding nested batches. Once connection registration
has completed, a server refuses a metadata batch opened by a client that has
not negotiated `batch` as it refuses a batch type it does not support (see
Capabilities); for such a client before registration, see Sent by clients.

This specification also uses the [client batch][], [message tags][] and
[standard replies][] frameworks.

### Capabilities

This specification adds the `evilnet.github.io/metadata-batch` capability.

Clients requesting this capability indicate that they are capable of sending
the batch type described below and of handling the batch the server sends in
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

Each command in the batch contributes to `max-bytes` the length in bytes of
its command name, plus, for each of its parameters, one byte for the space
before it and the length of the parameter itself. The colon (`:`) (0x3A) that
introduces a trailing parameter is not counted, and neither are the command's
tags, its source if any, additional spaces, or the trailing CR LF. For
example, `METADATA * SET example.org/theme :dark` contributes 37 bytes. This
is not how the [multiline][] specification counts its own `max-bytes`, which
covers only the message texts.

Servers MAY change these values at any time and announce the change with
`CAP NEW`, as for any capability value. A metadata batch is held to the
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

* `evilnet.github.io/metadata-batch`, sent by clients to carry `METADATA`
  commands and by servers to carry the answer to such a batch;
* `evilnet.github.io/metadata-batch-set`, sent by servers only, nested in an
  answering batch, to carry the replies to its `SET` commands;
* `evilnet.github.io/metadata-batch-sub`, sent by servers only, nested in an
  answering batch, to carry the replies to its `SUB` and `UNSUB` commands.

In addition to the base batch parameters (reference tag and type), a metadata
batch has one additional parameter, the target. The two nested types have no
additional parameters.

#### Sent by clients

The target is a target the [metadata][] specification accepts in a `METADATA`
command that changes keys: `*`, the client's own nickname, or a channel name.
`*` and the client's own nickname name the same target. A server refuses a
batch with any other target as it is opened (see Errors). In particular, a
`SET` on another user, which the metadata capability may allow a privileged
client, is not available in a batch. Target names are compared using the
server's casemapping.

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

In each, `<target>` MUST name the batch's target. `SUB` and `UNSUB` commands
MUST only be sent in a batch whose target is the client itself. The three
kinds MAY be mixed in one batch; the order in which the server processes them
is described below. A batch MAY be empty.

Clients MUST NOT open a metadata batch before connection registration has
completed. A server refuses such an opening from a client that has
negotiated this capability, a metadata capability and `batch` (see Errors).
A client that has not negotiated `batch` is not using metadata batches: before
registration has completed, a server MAY ignore its opening `BATCH` without
a reply and process the commands tagged with its reference as the ordinary
commands they are, without the tag's meaning (a `SET` the metadata capability
accepts before registration is then applied).

After sending a metadata batch's closing `BATCH -` command, or after
receiving a `FAIL BATCH` reply for it, clients MUST NOT send any further
command tagged with its reference.

Clients MUST NOT open another client batch, of this or any other type, on a
connection while a metadata batch they opened on it has neither been ended
with `BATCH -` nor failed.

While a metadata batch is open a client MAY send other commands without its
`batch` tag, other than opening another client batch; the server processes
them as usual and, except as Server implementation considerations describes
for capability changes, they do not affect the batch. This is less strict
than the [client batch][] framework, which says that once a client has opened
a batch it MUST NOT send any messages that are not part of the batch until it
is closed: a client has to be able to answer a `PING` while it sends a batch,
and servers can treat commands sent during a [multiline][] batch the same
way.

When receiving a metadata batch, servers MUST collect its commands and wait
until the full batch has been received before processing any of them. Once the
batch has ended, the server processes all of its `SET` commands in the order
they were sent, then all of its `SUB` and `UNSUB` commands in the order they
were sent.

Each command is processed as the same command would be if it had been sent
alone, outside a batch, at that point in this order. It is subject to the same
checks and has the same effect, including the notifications the metadata
capability sends to subscribed clients and any notification it sends the
client itself. The one exception is synchronization after `SUB`, described
below. A command that fails does not prevent the commands after it from being
processed, and does not undo the commands before it.

Because the `SET` commands are processed first, a batch that subscribes to a
key and sets it does not run in the order sent. A client that was not
subscribed to the key before the batch receives the reply to its `SET` and no
notification of its own change. A client that was subscribed to it and sends
`UNSUB` and `SET` for it in one batch is still subscribed when the `SET` is
processed, and is notified of its change as for a single `SET`, where the
metadata capability notifies the client itself. A client that needs the other
order sends two batches.

A metadata batch is not a transaction. Other clients, and other servers on the
network, can observe the batch partly applied.

The server MUST treat the batch as one request for the purpose of rate
limiting: it MUST NOT answer an individual command of an accepted batch with
the metadata capability's rate-limit reply (`FAIL METADATA RATE_LIMITED` in
`draft/metadata-2`, which defines it for `SET`; `775 ERR_METADATARATELIMIT` in
`draft/metadata-3`). A server that will not take the batch now refuses it as a
whole; see Errors.

A batch is accepted once the server has received its closing `BATCH` and has
sent no `FAIL BATCH` for it. A server MAY refuse a batch at its opening or at
its closing `BATCH`.

Servers SHOULD limit how often a client may open metadata batches, whether or
not they succeed, and how often it may have one processed. Servers MAY take
the number of recipients of a batch's notifications into account, and MAY
apply lower limits to, or refuse, channel targets.

A server MAY fail a batch whose target cannot be written when the batch is
processed (a channel the client may no longer change, for example), instead of
answering each of its commands.

#### Sent by servers

After processing a metadata batch, the server MUST answer with one batch of
type `evilnet.github.io/metadata-batch` whose parameter is the target the
client gave, except that a batch opened on the client's own nickname is
answered with the client's nickname when the batch is processed: a self target
names the connection, and the nickname it was opened on may by then be
someone else's.

The server answers metadata batches in the order they were closed; at most one
metadata batch of a connection is open at a time.

The answering batch holds nothing but the following, each carrying the
answering batch's `batch` tag, in this order:

1. if the client's batch held at least one `SET` command, one
   `evilnet.github.io/metadata-batch-set` batch holding the replies to the
   `SET` commands;
2. if the client's batch held at least one `SUB` or `UNSUB` command, one
   `evilnet.github.io/metadata-batch-sub` batch holding the replies to the
   `SUB` and `UNSUB` commands;
3. under `draft/metadata-3`, the synchronization described below.

A nested batch of either type is present only when the client's batch held
commands of its kind: the answer to a batch of `SET` commands only holds one
`-set` batch, the answer to a batch of `SUB` and `UNSUB` commands only holds
one `-sub` batch, and the answer to an empty batch is an empty batch.

Matching replies to commands. The `-set` batch MUST hold exactly one reply
per `SET` command, in the order the commands were sent: a `761`, a `766` or a
`FAIL METADATA` standard reply (or, under `draft/metadata-3`, a `461` for a
malformed `SET`). Any other line in it, such as a `MODE` described below, is
not a reply. In the `-sub` batch the replies to the `SUB` and `UNSUB` commands
come in the order the commands were sent, and each reply that concerns a key
names it. A command naming several keys is answered as it would be alone,
which under `draft/metadata-2` can be one `770` or `771` reply per key, and
there may be fewer replies than keys: a server may answer nothing to the
`UNSUB` of a key the client was not subscribed to.

Servers MAY send the following inside the `-set` batch:

* `761 RPL_KEYVALUE`
* `766 RPL_KEYNOTSET`
* `461 ERR_NEEDMOREPARAMS` (`draft/metadata-3`)
* `FAIL METADATA` standard replies
* a line other than a reply or a notification of the metadata capability
  that the server sends the client as a direct consequence of one of the
  `SET` commands (for example a `MODE` for a key the server keeps in step
  with a user mode)

the following inside the `-sub` batch:

* `770 RPL_METADATASUBOK`
* `771 RPL_METADATAUNSUBOK`
* `461 ERR_NEEDMOREPARAMS` (`draft/metadata-3`)
* `FAIL METADATA`, `WARN METADATA` and `NOTE METADATA` standard replies

and the following directly inside the answering batch, after the `-sub`
batch (`draft/metadata-3`), as described under synchronization below:

* one `774 ERR_METADATASYNCLATER` with `*ALL` as its target, or
* one nested `metadata` batch with `*ALL` as its parameter

and MUST NOT send anything else in any of them, in particular not the
metadata capability's rate-limit reply. Clients process a line of the last
kind listed for the `-set` batch as they would outside a batch.

A malformed `SET`, `SUB` or `UNSUB` (one with no key, for example) is
answered as it would be alone, in the nested batch of its kind.

Notifications the metadata capability sends for changes the batch made, the
sending client's own among them, are not part of the answering batch, MUST NOT
carry its `batch` tag or that of a batch nested in it, and MAY arrive before,
between or after its lines.

A standard reply inside the answering batch is the reply to one `METADATA`
command of the client's batch and keeps the class (`FAIL`, `WARN` or `NOTE`)
the metadata capability gives it for that command. It does not mean the batch
failed.

Servers MUST NOT use any of these three batch types for any other purpose.

#### Synchronization after subscribing

Where the metadata capability makes synchronization after a subscription
optional, as `draft/metadata-2` does, it remains optional here. Under
`draft/metadata-2`, the current values a server sends after a subscription
are ordinary `METADATA` messages and are not replies to a command of the
batch. The server MUST send them after the answering batch's closing `BATCH`.
A `774` sent for the same reason is likewise sent after the answering batch,
once for each concrete target. `*ALL` is not used.

`draft/metadata-3` requires the server to synchronize after a `SUB` command
that added subscriptions, with a `metadata` batch with `*ALL` as its parameter
or a `774` reply with `*ALL` as its target. In a metadata batch the server
MUST NOT do so once per `SUB` command. If, after the last command of the
batch, the client is subscribed to at least one key it was not subscribed to
when processing began, a `draft/metadata-3` server MUST synchronize exactly
once, for those keys. The synchronization comes after the `-sub` batch and
directly inside the answering batch, as either one nested `metadata` batch
with `*ALL` as its parameter or one `774` with `*ALL` as its target. Otherwise
it MUST NOT synchronize. For a labeled metadata batch, the answering batch
takes the place of the `labeled-response` batch in which `draft/metadata-3`
nests the `metadata` batch of a labeled stand-alone `SUB`.

### Errors

Servers MUST use `FAIL` messages from the [standard replies][] framework to
notify clients of errors with a metadata batch as a whole. The command is
`BATCH` and the following codes are defined:

* `METADATA_BATCH_MAX_LINES <limit>`: `max-lines` limit exceeded
* `METADATA_BATCH_MAX_BYTES <limit>`: `max-bytes` limit exceeded
* `METADATA_BATCH_INVALID_TARGET <batch-target> <provided-target>`: a `SET`,
  `SUB` or `UNSUB` whose target does not name the batch's target, or a `SUB`
  or `UNSUB` in a batch whose target is not the client itself
* `METADATA_BATCH_COOLDOWN <seconds>`: the server will not take a batch now,
  for a rate-limiting reason, for example because the client opened it sooner
  after the last metadata batch the server processed for it than the server
  allows. `<seconds>` is a positive integer, the minimum time the client
  should wait before opening another
* `METADATA_BATCH_INVALID`: any other error, including an opening `BATCH`
  that has no target or whose target is not `*`, the client's own nickname or
  a valid channel name, an opening `BATCH` sent before connection
  registration has completed by a client that has negotiated `batch` (see
  Sent by clients for one that has not), a command in the batch that is not
  one of those listed above, and a line received while the batch is open that
  was too long for the server to read whole

A server also refuses or ends a metadata batch with the `FAIL BATCH` codes it
uses for client batches of any type, among them `UNKNOWN_TYPE <reference> <type>` (once
connection registration has completed: the capability is not offered, or the
client has not negotiated `batch`; before then, see Sent by clients),
`RATE_LIMIT_EXCEEDED <reference>` (the client has
opened more batches in a period than the server allows) and
`TIMEOUT <reference>` (the batch was not ended in time). A server that looks
for abandoned batches periodically can send `TIMEOUT` some time after the
batch's time ran out.

When a server sends any of these, or any other `FAIL BATCH` reply for the
batch, it MUST discard the whole batch. None of its commands is processed, no
answering batch is sent, and, unless the client has opened another client
batch in between (which Sent by clients forbids), the server sends nothing
more in reply to the `BATCH -` command that ends it (see Labeled response for
a label on that command).

The server MUST ignore every `METADATA` command tagged with that batch's
reference that arrives before the batch's closing `BATCH -` command, whether
it arrived before the failure or after it, unless the client has opened
another client batch in between (which Sent by clients forbids). After the
closing `BATCH -`, and after a batch has ended and been processed, the server
SHOULD ignore a `METADATA` command tagged with its reference; clients MUST
NOT send one (see Sent by clients).

A server is not required to drop other commands tagged with the reference of
a batch that failed or ended. It MAY process them as the ordinary commands
they are, without the tag's meaning; clients MUST NOT send them (see Sent by
clients).

These replies concern the batch as a whole, which is what `FAIL` means in the
[standard replies][] framework: the `BATCH` could not be carried out at all. A
command that is well formed but is refused for its own reasons (an invalid
key, a key limit reached, missing permission, too many subscriptions) is
reported inside the answering batch, in the nested batch of its kind, and does
not fail the batch.

## Interaction with other specifications

### Message tags ([spec][message tags])

Clients MUST NOT send tags other than `batch` on the commands within a
metadata batch.

### Labeled response ([spec][labeled response])

A client that wants a labeled response sends the `label` tag on the opening
`BATCH` command of its metadata batch. The server MUST include that label on
the opening `BATCH` command of its answering batch, or on the `FAIL BATCH`
reply if the batch fails. The server MUST NOT include the label on the
batches nested in the answering batch or on the replies inside them.

Clients SHOULD NOT send a label on the closing `BATCH -` command. A server
does not send a labeled response for that label when it processes the batch:
the label is not the batch's, and it appears neither on the answering batch
nor on any reply inside it. When the batch failed before its closing
`BATCH -`, that command produces no reply, and a labeled one is acknowledged
as [labeled response][labeled response] requires for such a command (an
`ACK`).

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
than one batch allows sends several batches, one after another. After a batch
has been processed the server may refuse the next for a time the client
cannot know in advance (`METADATA_BATCH_COOLDOWN <seconds>`), and it may
refuse any batch when too many were opened in a period. The commands of a
refused batch were not processed and need to be sent again in a new batch.
Commands the client had already sent behind the refused `BATCH +` are
ordinary commands as far as flood protection goes: on a server that delays
or disconnects clients that send too fast, a whole batch sent behind a
refused `BATCH +` can hold the connection back for minutes or end it. A
client that has had a batch processed on the connection should therefore
send the next `BATCH +` alone and send the batch's commands only once it
knows the open was not refused, for example when a `PING` sent after the
`BATCH +` is answered with no `FAIL BATCH` before it.

A `SUB` command names several keys, so a client can subscribe to several
hundred keys in a few dozen lines. `draft/metadata-3` advises no more than 12
keys per `GET`, `SUB` or `UNSUB` command unless the server is known to accept
more. A client that keeps its preferences in metadata can subscribe to
all of them in one batch right after registration.

Servers send a client its own metadata during connection registration, as the
[metadata][] specification requires, so a client does not need to list its own
keys after connecting. When a `draft/metadata-3` server answers the batch's
subscriptions with a `774` reply for `*ALL`, the client should request
synchronization later, as that specification describes. A client that keeps
hundreds of keys receives all of them at once during registration; it should
read its connection promptly while it registers.

Because a batch is not a transaction, a client must read the answering batch
to learn which keys were stored. The `-set` batch holds one reply per `SET`
in the order sent, so the n-th reply answers the n-th `SET`; the replies in
the `-sub` batch are matched by the key they name. A client should write only
the keys that changed, not its whole set, both to stay within the limits and
so that another device's concurrent change to a different key is left alone.

A client that is subscribed to keys it changes in a batch can also receive the
metadata capability's notification for a changed key, as it would for a
single command. Such a notification is not part of the answering batch,
carries no `batch` tag, and can arrive before, between or after its lines.

When the capability is not available, the same commands sent one at a time
have the same effect, more slowly.

## Server implementation considerations

This section is non-normative.

The purpose of the batch is to let a well-behaved client send a group of
changes without waiting out per-command flood protection. A workable model is
the one servers use for [multiline][] batches: the commands inside the batch
are not charged individually, the batch as a whole is charged about as much as
one ordinary command, and a separate cooldown, sized by the bytes of the batch,
limits only how soon the next metadata batch may be opened. Other commands are
not delayed by that cooldown. An empty batch is processed like any other: it
is charged and starts the cooldown.

A batch that fails as a whole, or is abandoned, has done none of the work the
cooldown is there to price: nothing was stored, nothing was relayed to other
servers, and no client was notified. It need not start a cooldown or add the
per-batch charge, so that a client that made a mistake can correct the batch
and send it again at once. That does not make it free, and a server should
make sure a failing batch cannot be used to send input at no cost:

* The opening `BATCH` command is an ordinary command and is charged as one,
  whatever becomes of the batch.
* The number of batches a client may open in a period should be limited
  whether or not they succeed. That bounds what a client can make the server
  read and throw away to that number of batches, each holding at most
  `max-bytes` as counted here plus the one command that fails it. The tags
  of the held commands are not counted in `max-bytes` and come on top. A
  server that sets no such limit leaves only the charge on each opening
  `BATCH` command to bound it.
* Commands that arrive tagged with the reference of a batch that has failed
  or ended are ordinary commands as far as flood protection goes, and are
  charged as usual; the `METADATA` ones among them are ignored as Errors
  describes.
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

Consider the size of what a full batch causes the server to send. The
answering batch holds one reply per `SET` command, each repeating the key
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

Keep in mind that a client may send an entire batch at once.

The [metadata][] specification's own advice applies to the answering batch as
it does to a `metadata` batch: a server with a traditional send queue should
make sure it does not disconnect a client over a large batch, for example by
producing the batch at the pace the client reads it.

A batch left open holds its commands in memory until it ends. Servers should
discard a batch that is not ended within a reasonable time. A server may
limit a connection to one open client batch, of any type. When the client
opens another all the same (Sent by clients forbids it), the open metadata
batch is then discarded; nothing of it is processed and no answering batch is
sent. A batch is discarded the same way when the client stops using this
capability, the metadata capability or `batch` while it is open; a labeled
batch discarded because the client stopped using one of those capabilities is
answered with an `ACK` while labeled-response remains in use. A discarded
batch did not fail, so the rule in Errors does not apply to it: a command
tagged with its reference that arrives later may be processed as an ordinary
command. The same holds for its closing `BATCH -`: the server no longer knows
the reference and sends no answering batch. It answers the command as it
answers a `BATCH -` that names no open client batch, for which this
specification defines no reply; a server that implements other client batch
types may send the error it uses for them. Such a reply does not mean the
batch failed in the sense of Errors.

A server that cannot echo a reference or type whole in a `FAIL BATCH` reply
(empty, starting with `:`, too long, or holding a byte that is not printable
ASCII, 0x21 to 0x7E, such as a space) can send `*` in its place; this one does, and refuses a reference that starts with `:` as
`INVALID_REFTAG`.

## Security considerations

A metadata batch does not relax any check. Each command passes the same
validation, permission and limit checks as it would alone, so a batch gives a
client no access it did not already have. In particular the limits on keys and
subscriptions for a connection that is not logged in to an account apply
unchanged.

The batch does relax flood protection, on purpose and within stated bounds.
The bounds are `max-lines`, `max-bytes`, the cooldown between batches that
were carried out, and a limit on how many batches may be opened in a period,
which is what bounds batches that fail.
Without a cooldown, a client could use consecutive batches to write far faster
than the server intends to allow, and each write may be relayed to other
servers and to subscribed clients.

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

**A file upload**, where the network offers one, stores a document of any size
but offers neither per-key merging nor notification of other connected
devices.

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

    Server: :irc.example.com BATCH +Zq3 evilnet.github.io/metadata-batch *
    Server: @batch=Zq3 :irc.example.com BATCH +Zq4 evilnet.github.io/metadata-batch-set
    Server: @batch=Zq4 :irc.example.com 761 nick nick example.org/theme * :dark
    Server: @batch=Zq4 :irc.example.com 761 nick nick example.org/font-size * :14
    Server: @batch=Zq4 :irc.example.com FAIL METADATA KEY_INVALID $bad :Invalid key name
    Server: @batch=Zq4 :irc.example.com 766 nick nick example.org/old-setting :key not set
    Server: @batch=Zq3 :irc.example.com BATCH -Zq4
    Server: :irc.example.com BATCH -Zq3

The two valid keys were stored and the old key, which was set before, was
removed. The invalid key did not stop the commands after it. The batch held
only `SET` commands, so the answer holds only a `-set` batch, with one reply
per `SET` in the order sent; both of its `BATCH` lines carry the answering
batch's `batch` tag, as nested batches do.

---

Writing several keys on a `draft/metadata-3` server

    Client: BATCH +s10 evilnet.github.io/metadata-batch *
    Client: @batch=s10 METADATA * SET example.org/theme :dark
    Client: @batch=s10 METADATA * SET $bad :x
    Client: @batch=s10 METADATA * SET example.org/never-set
    Client: BATCH -s10

    Server: :irc.example.com BATCH +Wd2 evilnet.github.io/metadata-batch *
    Server: @batch=Wd2 :irc.example.com BATCH +Wd3 evilnet.github.io/metadata-batch-set
    Server: @batch=Wd3 :irc.example.com 761 nick * example.org/theme * :dark
    Server: @batch=Wd3 :irc.example.com FAIL METADATA INVALID_KEY $bad :Invalid key
    Server: @batch=Wd3 :irc.example.com 766 nick * example.org/never-set :Key not set
    Server: @batch=Wd2 :irc.example.com BATCH -Wd3
    Server: :irc.example.com BATCH -Wd2

These are `draft/metadata-3`'s reply shapes: an invalid key is `INVALID_KEY`,
and removing a key that was not set succeeds with a `766`. The server in this
example echoes `*` as the target of the replies.

---

Subscribing after registration

    Client: BATCH +c1 evilnet.github.io/metadata-batch *
    Client: @batch=c1 METADATA * SUB example.org/theme example.org/font-size example.org/layout
    Client: @batch=c1 METADATA * SUB example.org/sounds example.org/notify
    Client: BATCH -c1

    Server: :irc.example.com BATCH +k8P evilnet.github.io/metadata-batch *
    Server: @batch=k8P :irc.example.com BATCH +k8Q evilnet.github.io/metadata-batch-sub
    Server: @batch=k8Q :irc.example.com 770 nick example.org/theme
    Server: @batch=k8Q :irc.example.com 770 nick example.org/font-size
    Server: @batch=k8Q :irc.example.com 770 nick example.org/layout
    Server: @batch=k8Q :irc.example.com 770 nick example.org/sounds
    Server: @batch=k8Q :irc.example.com 770 nick example.org/notify
    Server: @batch=k8P :irc.example.com BATCH -k8Q
    Server: :irc.example.com BATCH -k8P

---

Subscribing on a `draft/metadata-3` server, which must synchronize after `SUB`

    Client: BATCH +c2 evilnet.github.io/metadata-batch *
    Client: @batch=c2 METADATA * SUB example.org/theme example.org/font-size
    Client: @batch=c2 METADATA * SUB example.org/sounds
    Client: BATCH -c2

    Server: :irc.example.com BATCH +h2R evilnet.github.io/metadata-batch *
    Server: @batch=h2R :irc.example.com BATCH +h2S evilnet.github.io/metadata-batch-sub
    Server: @batch=h2S :irc.example.com 770 nick example.org/theme
    Server: @batch=h2S :irc.example.com 770 nick example.org/font-size
    Server: @batch=h2S :irc.example.com 770 nick example.org/sounds
    Server: @batch=h2R :irc.example.com BATCH -h2S
    Server: @batch=h2R :irc.example.com 774 nick *ALL 0 :Try again later
    Server: :irc.example.com BATCH -h2R

One synchronization reply for the whole batch, after the `-sub` batch and
directly inside the answering batch. The server could instead have sent one
nested `metadata` batch with `*ALL` there:

    Server: :irc.example.com BATCH +h3S evilnet.github.io/metadata-batch *
    Server: @batch=h3S :irc.example.com BATCH +h3T evilnet.github.io/metadata-batch-sub
    Server: @batch=h3T :irc.example.com 770 nick example.org/theme
    Server: @batch=h3T :irc.example.com 770 nick example.org/font-size
    Server: @batch=h3T :irc.example.com 770 nick example.org/sounds
    Server: @batch=h3S :irc.example.com BATCH -h3T
    Server: @batch=h3S :irc.example.com BATCH +y6 metadata *ALL
    Server: @batch=y6 :irc.example.com 761 nick nick example.org/theme * :dark
    Server: @batch=y6 :irc.example.com 761 nick othernick example.org/sounds * :off
    Server: @batch=h3S :irc.example.com BATCH -y6
    Server: :irc.example.com BATCH -h3S

Every inner `BATCH` line carries the `batch` tag of the batch it is nested
in, as nested batches do.

---

Unsubscribing

    Client: BATCH +u1 evilnet.github.io/metadata-batch *
    Client: @batch=u1 METADATA * UNSUB example.org/sounds example.org/notify
    Client: BATCH -u1

    Server: :irc.example.com BATCH +p0V evilnet.github.io/metadata-batch *
    Server: @batch=p0V :irc.example.com BATCH +p0W evilnet.github.io/metadata-batch-sub
    Server: @batch=p0W :irc.example.com 771 nick example.org/sounds
    Server: @batch=p0W :irc.example.com 771 nick example.org/notify
    Server: @batch=p0V :irc.example.com BATCH -p0W
    Server: :irc.example.com BATCH -p0V

The client was subscribed to both keys.

---

Setting and subscribing in one batch

    Client: BATCH +m1 evilnet.github.io/metadata-batch *
    Client: @batch=m1 METADATA * SUB example.org/layout $bad
    Client: @batch=m1 METADATA * SET $bad :x
    Client: @batch=m1 METADATA * SET example.org/theme :dark
    Client: @batch=m1 METADATA * UNSUB example.org/never-subscribed
    Client: BATCH -m1

    Server: :irc.example.com BATCH +Rb7 evilnet.github.io/metadata-batch *
    Server: @batch=Rb7 :irc.example.com BATCH +Rb8 evilnet.github.io/metadata-batch-set
    Server: @batch=Rb8 :irc.example.com FAIL METADATA KEY_INVALID $bad :Invalid key name
    Server: @batch=Rb8 :irc.example.com 761 nick nick example.org/theme * :dark
    Server: @batch=Rb7 :irc.example.com BATCH -Rb8
    Server: @batch=Rb7 :irc.example.com BATCH +Rb9 evilnet.github.io/metadata-batch-sub
    Server: @batch=Rb9 :irc.example.com 770 nick example.org/layout
    Server: @batch=Rb9 :irc.example.com FAIL METADATA KEY_INVALID $bad :Invalid key name
    Server: @batch=Rb7 :irc.example.com BATCH -Rb9
    Server: :irc.example.com BATCH -Rb7

The `SET` commands were processed first, though the `SUB` was sent before
them. The two `FAIL METADATA KEY_INVALID $bad` replies are told apart by the
nested batch they are in: the first answers the first `SET`, the second the
`SUB`. The `UNSUB` of a key the client was not subscribed to was answered with
nothing by this server.

---

A labeled batch

    Client: @label=abc BATCH +s2 evilnet.github.io/metadata-batch *
    Client: @batch=s2 METADATA * SET example.org/theme :light
    Client: BATCH -s2

    Server: @label=abc :irc.example.com BATCH +m4T evilnet.github.io/metadata-batch *
    Server: @batch=m4T :irc.example.com BATCH +m4U evilnet.github.io/metadata-batch-set
    Server: @batch=m4U :irc.example.com 761 nick nick example.org/theme * :light
    Server: @batch=m4T :irc.example.com BATCH -m4U
    Server: :irc.example.com BATCH -m4T

The label is on the answering batch's opening `BATCH` only.

---

A labeled batch that fails

    Client: @label=def BATCH +s11 evilnet.github.io/metadata-batch *
    Client: @batch=s11 METADATA * SET example.org/theme :light
    Client: @batch=s11 METADATA * GET example.org/theme
    Client: BATCH -s11

    Server: @label=def :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch

The `FAIL BATCH` carries the label of the opening `BATCH`. Nothing was stored,
and the server sends nothing in reply to `BATCH -s11`.

---

An empty batch

    Client: BATCH +s12 evilnet.github.io/metadata-batch *
    Client: BATCH -s12

    Server: :irc.example.com BATCH +e5L evilnet.github.io/metadata-batch *
    Server: :irc.example.com BATCH -e5L

It holds no nested batch. It is processed like any other batch: the server
may refuse the next batch for a time, as after any batch it processed.

---

Setting keys on a channel

    Client: BATCH +s3 evilnet.github.io/metadata-batch #channel
    Client: @batch=s3 METADATA #channel SET display-name :The Channel
    Client: @batch=s3 METADATA #channel SET avatar :https://example.org/c.png
    Client: BATCH -s3

    Server: :irc.example.com BATCH +b7N evilnet.github.io/metadata-batch #channel
    Server: @batch=b7N :irc.example.com BATCH +b7O evilnet.github.io/metadata-batch-set
    Server: @batch=b7O :irc.example.com 761 nick #channel display-name * :The Channel
    Server: @batch=b7O :irc.example.com 761 nick #channel avatar * :https://example.org/c.png
    Server: @batch=b7N :irc.example.com BATCH -b7O
    Server: :irc.example.com BATCH -b7N

---

A command for another target

    Client: BATCH +s4 evilnet.github.io/metadata-batch #foo
    Client: @batch=s4 METADATA #bar SET display-name :Bar
    Client: BATCH -s4

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID_TARGET #foo #bar :Invalid metadata batch target

The server sends nothing in reply to `BATCH -s4`: the batch had already
failed.

---

A registered client that has not negotiated `batch`

    Client: CAP REQ :message-tags draft/metadata-2 evilnet.github.io/metadata-batch
    ...
    Client: BATCH +s13 evilnet.github.io/metadata-batch *

    Server: :irc.example.com FAIL BATCH UNKNOWN_TYPE s13 evilnet.github.io/metadata-batch :Unknown batch type

Nothing is stored. Without `batch` the client cannot use the metadata
capability either, which also depends on `batch`; this server answers each
`METADATA` command such a client sends, tagged with `s13` or not, as an
unknown command (`421`).

---

A target that cannot hold a batch

    Client: BATCH +s8 evilnet.github.io/metadata-batch othernick

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch

---

`max-lines` exceeded

    Server: CAP * LS :evilnet.github.io/metadata-batch=max-lines=100,max-bytes=32768

    Client: BATCH +s5 evilnet.github.io/metadata-batch *
    Client: @batch=s5 METADATA * SET example.org/k000 :v
    ... 100 more lines ...

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_MAX_LINES 100 :Metadata batch max-lines exceeded

---

A batch opened too soon after the last

    Client: BATCH +s6 evilnet.github.io/metadata-batch *

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_COOLDOWN 6 :Metadata batch cooldown active; retry after the listed seconds

---

A command that does not belong in the batch

    Client: BATCH +s7 evilnet.github.io/metadata-batch *
    Client: @batch=s7 METADATA * SET example.org/theme :dark
    Client: @batch=s7 METADATA * CLEAR
    Client: BATCH -s7

    Server: :irc.example.com FAIL BATCH METADATA_BATCH_INVALID :Invalid metadata batch

Nothing was stored: the batch failed as a whole.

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
