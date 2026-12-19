# ZIT-15: Private Direct Message Admission and Access Control

| Field | Value |
| --- | --- |
| ZIT | 15 |
| Title | Private Direct Message Admission and Access Control |
| Status | Draft |
| Layer | Messaging and security |
| Requires | NIP-01, NIP-42 |
| Depends on | ZIT-13, ZIT-14, NIP-01, NIP-02, NIP-04, NIP-09, NIP-17, NIP-42, NIP-45, NIP-59, NIP-67, NIP-77 |
| Supersedes | — |

## Abstract

This document defines how a relay accepts, stores, and serves private direct
messages: NIP-04 kind `4`, and NIP-59 gift wraps (kind `1059` and ephemeral
kind `21059`) used by NIP-17. A DM is accepted only from a NIP-42
authenticated sender whom every addressed recipient follows, and is served
only to the authenticated participants of the conversation. Kind `4` is
refused by default. DMs are never imported, mirrored, or replicated to other
relays.

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHOULD**,
**SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be interpreted
as described in RFC 2119.

## 1. DM kinds

| Kind | Meaning | Treatment |
| --- | --- | --- |
| `4` | NIP-04 encrypted direct message | Refused by default (`allow_kind4 = 0`); when enabled, §2 |
| `1059` | NIP-59 gift wrap (NIP-17 transport) | §2 and §3 |
| `21059` | Ephemeral gift wrap | §2 and §3; delivered live, never stored |
| `13` | NIP-59 seal | Always refused |
| `14` | NIP-17 chat message | Always refused |

Kinds `13` and `14` travel only inside a gift wrap. A bare `13` or `14` is
refused with `invalid:` and a message telling the client to publish the kind
`1059` wrap.

When kind `4` is disabled, it is refused with
`blocked: kind 4 (NIP-04) DMs are deprecated and disabled here; send a NIP-17 gift wrap (kind 1059) instead`,
before any authentication check.

## 2. Write admission

A DM event (kind `4` when enabled, `1059`, or `21059`) MUST be accepted only
if all of the following hold. Let `A` be the key authenticated on the
publishing connection.

1. **NIP-42 is enabled on the relay.** If not, refuse with `restricted:`; no
   AUTH can be offered.
2. **The connection is authenticated as `A`.** Otherwise send a NIP-42 `AUTH`
   challenge and refuse with `auth-required: DMs are accepted only from an
   authenticated sender; AUTH and send again`.
3. **Kind `4` is signed by `A`.** Otherwise refuse with
   `restricted: a kind 4 DM must be signed by the authenticated sender`. A
   gift wrap is signed by a throwaway key (NIP-59), so for wraps `A` is the
   only sender identity.
4. **`A` is not banned** (ZIT-14 §5). Otherwise refuse with `blocked:`.
5. **The event names recipients in `p` tags,** at least one, and every `p`
   value is 64 lowercase hex characters. Otherwise refuse with `invalid:`.
6. **Every recipient `X` named in a `p` tag, other than `A` itself, follows
   `A`:** `X`'s newest stored kind `3` has a `p` tag naming `A`.
   - `X` has no stored kind `3`: `restricted: recipient ... has no follow list here; ...`
   - `X`'s list does not name `A`: `restricted: recipient ... does not follow you; ...`
   - The follow list cannot be read: `error: ...; try again` (fail closed).
   - A `p` tag naming `A` is the sender's own copy (NIP-17 publishes one wrap
     to the sender) and needs no follow.
7. **Several recipients.** If more than one `p` user other than `A` is named,
   the event is nonstandard (NIP-17 sends one wrap per recipient). It is
   accepted only if `A` is a trusted sender: the owner, the relay's own key, a
   NIP-86 administrator or allow-listed author, a NIP-43 member, or, when the
   web of trust is on, a key accepted by it (ZIT-14). Otherwise refuse with
   `restricted:`. Rule 6 still applies to every recipient.

There is no cap on the number of `p` tags beyond the relay's general tag
limits.

The rule is the same whether or not web-of-trust enforcement is on. With WoT
on, a kind `3` is stored only for admitted authors, so recipients are in
effect WoT members, while a sender only needs the recipient's follow.

The follow check reads the stored list on every DM, so a replaced or deleted
kind `3` takes effect on the next DM.

## 3. Read access

Kinds `4`, `1059`, and `21059` are served only to authenticated participants:

- kind `4`: the event author or a `p`-tagged recipient;
- kinds `1059` and `21059`: a `p`-tagged recipient only. The wrap author is a
  throwaway key and identifies no participant.

The check is per event, not per filter. A request by ID, author, or `#p` gets
the same per-event check.

| Path | Rule |
| --- | --- |
| `REQ` whose filter names kind `4`, `1059`, or `21059`, unauthenticated | Send an `AUTH` challenge and `CLOSED` with `auth-required:` |
| `REQ` with no `kinds`, unauthenticated | Withhold DM rows; if any were withheld, send an `AUTH` challenge before `EOSE` and add the NIP-67 `auth` hint |
| `REQ` authenticated | Deliver only events whose participant check passes |
| Live delivery | Only to connections authenticated as a participant |
| `COUNT` naming a DM kind | Unauthenticated: challenge and `auth-required:`. Authenticated: allowed only if `#p` or `authors` is exactly the authenticated key; otherwise `restricted:` |
| `COUNT` with no `kinds` | Excludes kinds `4`, `1059`, and `21059` |
| NIP-77 `NEG-OPEN` | The reconciled set is built with the same per-event delivery check, so DMs enter it only for an authenticated participant |
| Query cache | A result containing a DM MUST NOT be cached and served to other connections |

## 4. Deletion

Kind `5` deletions follow NIP-09 with one addition from NIP-59: the author of
a kind `4` may delete it, and a `p`-tagged recipient of a kind `1059` wrap may
delete that wrap, because the wrap's author is a throwaway key. Deleting a
nonstandard wrap with several `p` tags removes it for all its recipients.
Under WoT enforcement, a kind `5` from a recipient is accepted only if the
recipient is admitted (ZIT-14).

## 5. Isolation from relay-to-relay transfer

1. Acquisition and mirror pulls MUST NOT import DM kinds. Imported events have
   no authenticated sender, so they could not satisfy §2. DM kinds are removed
   from acquisition filters; a filter naming only DM kinds is refused.
2. Mirror pushes MUST NOT send DM kinds to another relay.
3. Chord-DSHT replication (ZIT-13 §8.1) MUST NOT replicate DM kinds.

Operator tools such as exports and backups are not network reads. Whoever
holds the database holds the stored DMs.

## 6. Kind `10050` DM relay lists

NIP-17 kind `10050` tells senders which relays a recipient reads DMs from.
This profile defines no relay-side rule for kind `10050`: it is an ordinary
replaceable event under the relay's write policy, and the relay does not use
it to decide DM admission. Clients SHOULD publish kind `10050` and send DMs to
the recipient's listed relays.

## 7. Differences from the NIPs and reference relays

| Aspect | NIP-04 / NIP-17 / NIP-59 | strfry / khatru | haven inbox / wot-relay | This profile |
| --- | --- | --- | --- | --- |
| AUTH to publish a DM | NIP-59 recommends AUTH to relays that restrict writes | Not required | haven requires AUTH; wot-relay does not | Required |
| Kind `4` | Deprecated in favor of NIP-17 | Stored; reads gated (strfry `restrictedReadKinds`, khatru snoop policy) | Refused | Refused by default; optional switch |
| Who may send | Not specified | Anyone | haven: author or AUTH user in the owner's WoT; wot-relay: 1059 only if its random author is trusted | AUTH sender followed by every recipient |
| Who may read | NIP-17: serve kind `1059` only to `p`-tagged users; NIP-42 AUTH recommended | strfry restricts reads of `4`, `1059` to involved pubkeys when configured | haven: authenticated owner or whitelist | Authenticated participants only |
| Recipient consent | NIP-17: a user without kind `10050` is not ready to receive | None | Owner-centric | Recipient's stored kind `3` must follow the sender |

Why this profile differs:

- **Per-recipient consent.** haven is a single-user inbox, so "in my WoT" fits
  it. A relay serving many users uses each recipient's own follow list.
- **Fail closed without a follow list.** A recipient with no stored kind `3`
  has given no consent signal, so the DM is refused.
- **Kind `4` off by default.** This follows the NIP-04 deprecation and matches
  haven and wot-relay; the switch keeps NIP-04-only clients working where an
  operator needs them.

## 8. Security and privacy considerations

- **Sender disclosure to the relay.** NIP-59 hides the sender by using a
  throwaway key. Requiring AUTH reveals to this relay that `A` sent a wrap to
  `X`, and when. NIP-59 accepts this cost for spam control. Users who need
  sender privacy from the operator should use inbox relays they trust.
- **Relaying wraps for others.** The relay cannot verify that the seal inside
  a wrap was written by `A`. An authenticated `A` whom the recipient follows
  can relay wraps for others; bans on `A` stop that.
- **Metadata.** Gift wraps hide content and sender from other clients, but the
  recipient `p` tag and timing remain visible to the relay.
- **Recipient enumeration.** Refusal reasons distinguish "no follow list"
  from "does not follow". They reveal only what the sender could learn from
  the recipient's public kind `3`.
- **Clients that do not AUTH.** A NIP-17 client that ignores the challenge
  sees `OK false` and its DM is not stored.

## 9. Conformance

A conforming relay:

1. MUST refuse kinds `13` and `14` (§1).
2. MUST refuse kind `4` by default (§1).
3. MUST apply every write rule in §2, failing closed on read errors.
4. MUST serve DM kinds only to authenticated participants on every read path
   in §3, including `COUNT` and NIP-77.
5. MUST allow recipient deletion of kind `1059` wraps (§4).
6. MUST NOT import, push, or replicate DM kinds (§5).

## 10. References

- ZIT-13: Chord-DSHT Storage Ring, Placement, and Peer Federation.
- ZIT-14: Web of Trust Relay Admission and Vouching.
- NIP-01: Basic protocol flow description.
- NIP-02: Follow list.
- NIP-04: Encrypted Direct Message (deprecated).
- NIP-09: Event deletion request.
- NIP-17: Private Direct Messages.
- NIP-42: Authentication of clients to relays.
- NIP-45: Counting results.
- NIP-59: Gift Wrap.
- NIP-67: EOSE completeness hint.
- NIP-77: Negentropy syncing.
- RFC 2119: Key words for use in RFCs to Indicate Requirement Levels.
- Reference relay sources: zion-relay `src/nips/nip17.c`, `src/nips/nip09.c`,
  `src/core/acquire.c`, `src/nips/nip77.c`, `docs/RELEASE-NOTES-trust.md` §1,
  §7, §8.
