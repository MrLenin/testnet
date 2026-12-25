# Channel avatar on LIST rows

A vendored message tag on `LIST` replies in Nefarious IRCd: a channel list
can show each channel's picture without a `METADATA <channel> GET avatar`
per channel.

## The tag

```
@evilnet.github.io/avatar=https://files.example/a.webp :srv 322 nick #chan 42 :topic
```

- Name: `evilnet.github.io/avatar` (our own extension, vendor-prefixed).
- Carried only by `322` (RPL_LIST) rows that name a channel: the plain
  `LIST`, a `LIST #mask*` wildcard, and `LIST #chan[,#chan2]`. The
  `LIST_PRIVATE_CHANNELS` placeholder row never carries it.
- Added after the reply's own tags (`batch`, `label`, `time`), in the same
  tag region.

## Who gets it

All of these:

1. The server's `LIST_AVATAR_TAG` setting is on (the default).
2. A local client with `message-tags` on **this connection's own**
   capabilities (a bouncer device's own, not the session's).
3. The client "takes metadata" as the JOIN path judges it
   (`MetadataAware()`): `draft/metadata-2` **and** `batch` negotiated. On a
   bouncer session this reads the session's capabilities (the union of its
   connections'), exactly as the JOIN path's metadata notifications do.
4. The client is subscribed to the key: `METADATA * SUB avatar`.
5. `METADATA <channel> GET avatar` would give this client the value: the
   channel is one it may see (not `+s`/`+p`, or it is a member, or it is an
   IRC operator). A `+s` channel that LIST names to a client only because it
   was invited, or to a local operator listing secret channels, carries no
   tag.

There is no capability for it. The subscription is the client's opt-in.

## The value

- The channel's `draft/metadata-2` key `avatar`, when it is **public** and
  set. A private value is never put in the tag, even for a chanop that
  `GET` would show it to (the tag has no visibility field, and a JOIN
  notification never carries a private key either).
- Escaped per the IRCv3 message-tags rules: `;` → `\:`, space → `\s`,
  `\` → `\\`, CR → `\r`, LF → `\n`. Clients unescape it as any tag value.
- Whole or not at all: a value that does not fit the row's tag region is
  left off, and the row goes out without the tag. The server writes a
  debug-level log line naming the channel (no server notice).

## Setting

| Feature | Type | Default | Effect |
|---|---|---|---|
| `LIST_AVATAR_TAG` | boolean | `TRUE` | `FALSE`: no LIST row carries the tag; LIST is byte-for-byte as before the tag existed. |

Changeable at runtime with oper `SET LIST_AVATAR_TAG FALSE` / `RESET LIST_AVATAR_TAG`.

## Cost

The value is read from the channel's in-memory metadata. A LIST does no
store read for it. The added work per row is a few flag tests, one
subscription lookup, one key lookup on the channel, and the visibility
check.

## Clients

A client that does not know `evilnet.github.io/avatar` must ignore it, as
the message-tags specification requires for every unknown tag. Clients
that do know it should treat a row without the tag as "no avatar known
here", not as "the avatar was removed": use `METADATA <channel> GET avatar`
or a subscription notification for an authoritative answer.

## Tests

- Unit: `nefarious/ircd/test/reply_tag_cmocka.c` (the tag region, escaping,
  the fit boundary, who gets it, which value).
- Live: `tests/src/ircv3/list-avatar-tag.test.ts`.
