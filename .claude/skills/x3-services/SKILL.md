---
name: x3-services
description: X3 services (AuthServ/ChanServ/OpServ) reference — the service bots, their access-level scales (olevel / channel access), and the common commands testnet sessions invoke. Use when writing tests that exercise X3 commands, debugging service-bot interactions, or reading code that crosses the IRCd↔services boundary.
---

# X3 Services Skill

X3 is the testnet's services daemon, speaking P10 to Nefarious. It exposes three public service bots (plus optional modules) and is administered by an olevel-gated OpServ.

## Service bots

- **AuthServ** — account registration, authentication, password / email management. Account-name prefix `*` distinguishes from nicks.
- **ChanServ** (a.k.a. **X3**) — channel registration, access lists, settings, modes.
- **OpServ** (a.k.a. **O3**) — network operator commands. Gated by **olevel**; needs an oper line + olevel ≥ the threshold for the specific command.
- Optional modules: MemoServ (`mod-memoserv`), HelpServ (`mod-helpserv`), Snoop (`mod-snoop`), SockCheck (`mod-sockcheck`), Blacklist (`mod-blacklist`).

## Communication pattern

```
Client → Service:  PRIVMSG <Service> :<command>
Service → Client:  NOTICE  <nick>    :<response>
```

Names are interpreted as nicks by default; prefix with `*` to mean an account name (e.g. `*alice` is the account "alice", `alice` is the nick "alice" currently in use).

## Access-level scales

### OpServ olevels

| Range | Role |
|---|---|
| 0–99 | (no oper access) |
| 100–199 | Helper |
| 200–399 | Oper |
| 400–599 | Admin |
| 600–899 | Network Admin |
| 900–999 | Support |
| 1000 | Root (full O3 access) |

### ChanServ channel access

| Range | Role |
|---|---|
| 1–99 | Peon / Voice |
| 100–199 | HalfOp |
| 200–299 | Op |
| 300–399 | Manager |
| 400–499 | Co-Owner |
| 500+ | Owner |

## Common commands

```text
# AuthServ
PRIVMSG AuthServ :REGISTER <account> <password> <email>
PRIVMSG AuthServ :AUTH <account> <password>
PRIVMSG AuthServ :COOKIE <account> <cookie>            # activate a registration

# ChanServ
PRIVMSG ChanServ :REGISTER #channel
PRIVMSG ChanServ :ADDUSER  #channel *account 200       # account-name prefix

# Staff account changes: security override first, then *account
PRIVMSG O3 :GOD ON                                     # else "must have security override"
PRIVMSG AuthServ :OSET *account FLAGS +L               # a bare name is looked up as a nick

# OpServ (requires olevel)
PRIVMSG O3 :ACCESS                                     # report your olevel
PRIVMSG O3 :GLINE *!*@host 1h reason                   # network ban
PRIVMSG O3 :REHASH                                     # reload services config
```

## Account activation in the testnet

The testnet's `x3.conf` has email verification enabled (`email_enabled=1` in `data/x3.conf`). On a fresh start the `x3-admin-init` container short-circuits this by temporarily disabling the feature, registering the admin account, then re-enabling it. First oper to register on a fresh database gets olevel 1000 — the `x3-admin-init` container races for that slot to claim it for `X3_ADMIN=testadmin` (password `X3_ADMIN_PASS=testadmin123`, defaults).

Manual activation when needed:
```bash
docker logs x3 | grep -i cookie   # find the cookie X3 emitted
# then in IRC:
PRIVMSG AuthServ :COOKIE <account> <cookie>
```

## Keycloak mode (x3 `feature/keycloak-backend`, bed since 2026-11-21)

The bed's X3 runs with `keycloak_enable 1` (realm `testnet`, client `x3-services`; keys and realm requirements: `FEATURE_FLAGS_CONFIG.md` "Keycloak Login Backend"). Logins only: AUTH, login-on-connect and SASL PLAIN through X3 are a password grant against Keycloak, answered in the background within `keycloak_timeout` (2500 ms); the x3.db password hash is never consulted, and SASL EXTERNAL (cert) never reaches Keycloak. `ldap_enable` must be 0.

- **Writes go by stored id.** A handle is bound to its Keycloak user by `kc_id` (22-char compact UUID, shown by `ACCOUNTINFO` as `Keycloak ID:`). Every Keycloak write (delete, oper group, level attribute) uses that id, never the name. **An unbound handle is X3-local**: nothing done to it touches Keycloak; opers get "Account X is not bound to a Keycloak user; only X3 was changed."
- **Off, answering with an address** (`keycloak_register_url`, else `keycloak_account_url`): `REGISTER`, `OREGISTER` -> "Accounts are registered on the web: <url>  Then log in here with AUTH."; `PASS`, `SET/OSET PASSWORD`, `SET/OSET EMAIL <value>`, `SEARCH ... SET` of those -> "Passwords and email addresses are changed on the web: <url>"; `RESETPASS`, `AUTHCOOKIE`, `COOKIE` -> "A lost password is reset on the web: <url>". Passwords given to them are masked in the logs.
- **Refused:** a user's own `UNREGISTER` ("Accounts are removed by network staff, not with this command."), `CHECKPASS` ("Passwords are checked by the account server; X3 keeps none to compare."), `RENAME` ("Accounts cannot be renamed while X3 uses Keycloak.").
- **Oper unregister** (`OUNREGISTER`, `MERGE`, `SEARCH UNREGISTER`, expiry), with `keycloak_writeback 1`: handle removed, then the Keycloak user deleted by id. Kept when another handle holds the same id ("shares its Keycloak user with ...; the Keycloak user was kept."). Outage: "... did not confirm deleting its Keycloak user; check for it there." Deletes past `keycloak_max_pending` queue behind queued look-ups. `REBIND` warns "Keycloak id X is also bound to account Y" but binds.
- **OpServ levels** (`ACCESS *acct N`, `OSET *acct LEVEL N`) of a bound handle with writeback + `keycloak_oper_group`/`keycloak_field_oslevel`: "Updating the account server for X..." then "OpServ level of X is now N." once Keycloak confirmed; X3's level is unchanged until then (outage: unchanged). Promotion writes the attribute then adds the group (above `keycloak_oper_group_level` 99); demotion removes the group first; 0 removes the attribute. Other replies: `..._IN_PROGRESS` (one change per account and per Keycloak user), "still being finished", "did not confirm ... may be partly made there", "refused ... check ... (REBIND)", "removed or rebound while ...". Audited like any level change.
- **Login replies:** "That account is disabled.", "That account is not fully set up: ...", "A login for this connection is already in progress.", "There was a problem contacting the account server..." (outage/timeout, not counted as a failed password), "The account server is busy...". A Keycloak id different from the stored one is refused (`keycloak_id_reset 0`).
- **Auto-create** (`keycloak_autocreate 1`): the first password login of a name only Keycloak knows creates the handle (no hash stored); a fork server's stamp for an unknown name triggers a look-up first. A stamp with no id and a non-zero timestamp (X3's own old stamp) never creates.
- **Switch order (LDAP -> Keycloak):** stop X3; back up x3.db + x3.conf; `tools/bind-keycloak-ids.py --db <copy> --conf x3.conf` (report), then `--out x3.db.new`; install it; set the `keycloak_*` keys and `ldap_enable 0`; start; then the one-time `BIND`s below. Bed history and restore steps: x3 worktree `.superpowers/sdd/2026-11-20-x3-keycloak-backend-plan/task-5b-report.md`.
- `RESETPASS`, `AUTHCOOKIE`, `COOKIE`, `SET EMAIL` exist in Keycloak mode whatever `email_enabled` says (outside it they check `email_enabled` when run). On the bed (AuthServ has saved bindings) the first three need `BIND AuthServ <CMD> *nickserv.<cmd>` once -- see the trap below; `x3-keycloak-accounts.test.ts` does it in setup.
- Bed tests: `tests/src/services/x3-keycloak-{login,nonblocking,autocreate,accounts,oslevel}.test.ts`, `x3-sasl-announce.test.ts`; run with `X3_KEYCLOAK_MODE=1` (else they skip), `KEYCLOAK_REALM` selects the realm (default `testnet`). Handles with a hash are made by an oper `MERGEDB` (`loadX3Handle`), since `OREGISTER` is off.

## Channel timestamps

Built, not yet shipped (not pushed; no pull request). X3 branches `feature/registration-timestamp` (saving, following, the link; base `upstream/master` `dbbd2a6`), `feature/status-after-timestamp-loss` (base `dbbd2a6`) and `feature/status-after-redate` (on top of the first); ircd branches `fix/redate-drops-interim-metadata` and `fix/redate-history-follows` (both on the fork tip `42a7eb14`). The bed's X3 (`99f1f90`) has none of it: there X3 bursts a registered channel at its own start time and takes the timestamp of any server MODE. Plan ledger: `.superpowers/sdd/2026-12-02-registration-timestamp-plan/progress.md`. Terms here: **S** = the registration's saved timestamp, **L** = the timestamp the network holds for the channel.

- **The saved key.** `channel_ts` in the channel's record (`chanData.channel_ts`, 0 = not captured; `chanserv_parse_channel_ts()` reads only a positive decimal time, anything else is 0). Written only by X3's ordinary database writes: no write is requested when S changes, so a key lost to a crash before the next write is captured again at the next link. An X3 without the field behaves as before (and drops the unknown key at its next write, as any unknown saxdb key).
- **When S is captured** (`chanserv_set_channel_ts()`, one CS_LOG line per change): at `REGISTER` (the channel's timestamp), at `MOVE` (the target's), and at the uplink's end of burst (`handle_server_link()`) for a registration that has none or whose saved S differs from the channel's timestamp then (the uplink's burst set it, or the channel was absent and X3 created it at its start time). That first capture can be **X3's start time**: a registration whose channel did not exist when X3 linked is created in X3's copy at "now", and that is where its identity begins. A saved key is also the timestamp X3 creates the channel with when it loads its database (`chanserv_channel_read()`).
- **Never newer.** A newer server MODE or CREATE is not taken by X3's copy of a registered channel (a newer CREATE that finds the copy empty keeps S and is re-dated, below); a newer BURST is taken only by adopt (below); a newer JOIN that finds the copy empty is adopted; with members present X3 keeps its own. Every line X3 sends for the channel is stamped with the node's timestamp, so it is never newer than the network's. X3 never sends a BURST, JOIN or CREATE older than L, except in the window below (pre-existing): an older timestamp is otherwise only ever sent in a server MODE, which re-dates without a wipe.
- **Limit (pre-existing, not closed by this work): X3's burst of an absent channel.** `cmd_eob()` bursts every registered channel the uplink did not burst (`unbursted_channels`) with the node's timestamp (S, or X3's start time without S). A CREATE of a registered channel that only ChanServ would hold, arriving between the uplink's end of burst and X3's answer, is met by that older BURST: every server wipes the channel, and fork servers delete the name's stored metadata (`m_burst.c` -> `channel_metadata_ts_lost()`), so X3's `+R` loads nothing. Today's X3 does the same with its start time.
- **Follow older** (`chanserv_ts_followed()`): an older timestamp from any line (BURST, CREATE, JOIN, a server or a user MODE) is taken, S follows it, when ChanServ is not opped in X3's copy and the registration is not suspended it is re-opped by `+o <ChanServ> <ts>`, which `mod_chanmode_announce()` sends from X3's server numeric (ChanServ, not opped, is no chanop there), or from ChanServ's own numeric when `off_channel` is set. An older **JOIN** wipes on the ircd, and X3's copy follows that wipe (`join_wipe()` in `proto-p10.c`): members other than X3's own services lose op, halfop and voice in X3's copy, bans and exceptions and the topic are kept; X3 then re-sends the registration's default topic, as an older BURST already does (so a user-set topic can be replaced by the default). When X3 has to re-op ChanServ after a bounce it re-announces the mode lock.
- **At a link** (`chanserv_burst_ts()`, `cmd_burst()`): a channel absent from the network is created with S (X3's burst carries S). A re-created channel, burst at L newer than S, is merged and then re-dated to S by **one** server MODE (`chanserv_burst_redate()`): `+Ro <ChanServ> <S>`, `+R <S>` or `+o <ChanServ> <S>`, whichever is a real change on every server (a MODE that changes nothing is not relayed by the stock server, and the stock and fork sides would then disagree about the timestamp). When no real change can carry it (the BURST already carries `R` and ChanServ's op is not available, e.g. a suspended registration), X3 **adopts** L and saves it as S. The re-date MODE never carries a status removal. Further lines of an answered BURST (`chanData.net_ts`) are not answered again; `net_ts` is cleared at every end of burst, when a server is deleted and when the channel empties.
- **First member after a re-creation** (X3 up, channel was empty): a first member arriving by CREATE gets `+R <S>`, a re-date by MODE; a first member by JOIN is adopted (L becomes S, no re-date).
- **X3's burst order.** `irc_burst()` lists members without status ahead of those with one: in P10 a member without a `:` suffix inherits the previous member's status. Its own commit, `80e4c32`, applies alone on `upstream/master`, but `feature/registration-timestamp` is only correct with it: without it an opped bot (Global, SpamServ, MemoServ autojoin) listed ahead of ChanServ bursts ChanServ opped, the `+o <ChanServ> <S>` re-date changes nothing on the stock server, which re-dates alone. Not purely behaviour-neutral: a bot X3 holds without status and lists after an opped one is no longer opped by inheritance at X3's link.
- **Status sweeps after a loss.** Both send one `MODE` stamped with the channel's timestamp, six modes to a line, and only for a registered, unsuspended channel.
  - *The network's copy lost* (`feature/status-after-timestamp-loss`; `wipeout_channel()` marks `modeNode.lost_status`): when an older BURST wipes a registered channel and another server's end of burst arrives (not X3's own uplink, not at equal timestamps), members who lost op, halfop or voice and hold none get their automode (`chanserv_join_modes()`, the join code moved out of `handle_join`). Limit: the sweep keys on "had op, halfop or voice", so a member who had given up op but kept voice is re-opped.
  - *X3's re-date* (`feature/status-after-redate`): after X3 re-dated a channel, the members a relinking server brings in **without status** (`modeNode.burst_arrival`) get their automode when none of that server's burst lines for the channel carried a status (`chanserv_redate_status()`). Limits: it acts only on channels X3 re-dated since it started (`redated_at`, not saved: lost at an X3 restart); the false positive: after a re-date, a server that later relinks with only statusless members in the channel has those with access given their automode again (also a member who had given up op); the marks are per channel, not per server, so two servers ending their bursts together are judged together (errs toward doing nothing). Only members that are not one of X3's own bots (`IsService && IsLocal`, as `join_wipe()` and `wipeout_channel()` judge; `handle_join()` exempts `IsLocal` alone, the same set here because every swept member is remote) are swept. A leaf that re-creates a channel during a split while the main side kept it (ChanServ held it) also loses at relink, and gets no sweep: X3 never re-dated that channel (`UP` works). The marks (`chanData.burst_seen` / `burst_status`, `modeNode.burst_arrival`) are cleared at the uplink's end of burst, at every end of burst that judges them, and at any server removal (`handle_server_del()`), so a server that split before its end of burst leaves none; a removal also drops the marks of a burst under way elsewhere (errs toward doing nothing). What remains: `burst_arrival` on members of a registration dropped between a BURST line and the end of burst (its `chanData` is gone, the `modeNode` keeps the mark) until a later registration of the name has its marks cleared. Both branches carry a copy of `chanserv_join_modes()`; whichever merges second drops its copy.
- **Known ircd-side limit.** A further line of a multi-line BURST that reaches the stock server after it has applied X3's re-date is relayed at S with its members deopped on the stock server only.
- **Going live: both ircd branches on every fork server before `feature/registration-timestamp` runs on any X3.** Without `fix/redate-history-follows`, the lines said since the re-creation are hidden for good by X3's link re-date, because the re-stamp happens only when the MODE is applied. Without `fix/redate-drops-interim-metadata`, the re-date's `+R` load writes the interim keys over the registration's stored ones.
- **The ircd's half** (fork servers): `docs/features/metadata.md` (the take-back replaces the re-created channel's keys with the registration's) and `docs/features/chathistory.md` (a MODE re-date re-stamps the rows written since the re-creation).
- **Tests:** `tests/src/ircv3/registration-timestamp-{saved,follow,link}.test.ts`, `status-after-timestamp-loss.test.ts`, `status-after-redate.test.ts`, `redate-interim-metadata.test.ts`, `redate-history-follows.test.ts`, `registration-timestamp-e2e.test.ts` (all five branches together; those that stop X3 or split the leaf run only with `RUN_RESTART_TESTS=1`; X3's state is read through `x3SavedChannelTs()` in the bed helpers).

## Test-helper alignment

For test code, `tests/src/helpers/x3-client.ts` exports two factories:

- `createX3Client()` — regular non-privileged client (covers AuthServ/ChanServ flows for normal users).
- `createOperClient()` — pre-authenticated as `X3_ADMIN` with olevel 1000, for tests that exercise OpServ. `X3_ADMIN_HUB_SASL=1` logs the admin in by SASL PLAIN on the hub (the fork's own Keycloak login, stamped to X3 with the id) instead of AuthServ AUTH, and drops the hub's hold (`MODE -b`): for runs against a realm the admin has no user in (`KEYCLOAK_REALM=testnet-native`).

See the `test-writing` skill for full helper patterns, retries, and tag handling.

## Trap: new module commands are not bound on an existing install

`create_default_binds()` skips a service that already has saved bindings (the modcmd section of x3.db), so a command added in code — e.g. `REBIND` (step 5) — is "an unknown command" after the upgrade until an oper binds it once: `/msg O3 BIND AuthServ REBIND *nickserv.rebind` (`*module.command` form; `bind` needs opserv level 800). Tests that use a new command bind it in their setup (idempotent: "already bound").
