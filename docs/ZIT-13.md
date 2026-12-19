# ZIT-13: Chord-DSHT Storage Ring, Placement, and Peer Federation

| Field | Value |
| --- | --- |
| ZIT | 13 |
| Title | Chord-DSHT Storage Ring, Placement, and Peer Federation |
| Status | Draft |
| Layer | Control |
| Requires | ZIT-07, NIP-01, NIP-11, NIP-42, NIP-77 |
| Depends on | ZIT-07, ZIT-14, NIP-01, NIP-09, NIP-11, NIP-40, NIP-42, NIP-62, NIP-65, NIP-70, NIP-77 |
| Supersedes | — |

## Abstract

A Chord-DSHT storage ring is a set of admitted Nostr relays that split the
public event space by author. Each relay's ring position is the raw 32-byte
public key it publishes as NIP-11 `self`. An author's events belong to the
relay whose key is the author's clockwise successor, and to a fixed number of
the next relays clockwise, which hold copies. Relays authenticate with NIP-42
and reconcile eligible public events with each other using NIP-77 Negentropy,
then exchange the missing events as ordinary Nostr `EVENT` messages.

This document defines the wire contract: node identity, placement, NIP-77
reconciliation, peer admission, public eligibility, and behavior when
membership changes. It does not define storage engines, file
layouts, or thread models. Client-side routing over the same ring is ZIT-07 §8;
admission of relays into a relay's trust graph is ZIT-14.

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHOULD**,
**SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be interpreted
as described in RFC 2119.

## 1. Terminology

- **Node key / node ID.** The relay's own signing public key, published as
  NIP-11 `self`, as 32 raw bytes. It is the relay's position on the ring.
- **Member.** A relay whose node key is in a relay's admitted storage
  membership (§7).
- **Ring view.** The sorted set of member node keys together with the replica
  count `R`.
- **`R`.** The number of *additional* clockwise holders per author, not counting
  the owner. The default is `R = 3`, so each author has up to four holders.
- **Owner.** The member responsible for an author's key (§3).
- **Holder.** The owner or one of its `R` clockwise backups.

## 2. Node identity

1. A storage member's node ID MUST be its NIP-11 `self` value decoded from
   64 hexadecimal characters (either case) or from `npub` form to exactly
   32 bytes. It MUST be a valid x-only secp256k1 public key.
2. The node ID MUST NOT be hashed, salted, or combined with the relay URL or a
   database identifier. Virtual nodes MUST NOT be used: one node key has one
   position.
3. For storage membership, NIP-11 `pubkey` (the administrative contact) and any
   `owner` field MUST NOT stand in for a missing or invalid `self`. A relay
   without a valid `self` is not a storage member.
4. Two members MUST NOT share a node key. If one node key is reachable at two
   URLs, it still occupies one position and one holder slot.
5. The ring coordinate is the unsigned big-endian integer value of the 32
   bytes, in `[0, 2^256 - 1]`, with modulus `2^256` (ZIT-07 §8.1). The
   secp256k1 group order is not the modulus.

NIP-11 `self` is self-asserted when read on its own. NIP-42 authentication
(§6) proves that the connected endpoint controls the matching secret key.

## 3. Placement

### 3.1 Placement key

The placement key of an event is the raw 32-byte public key of the event's
author (`event.pubkey`). The event ID, kind, and tags do not affect placement.
Every event by one author therefore lands with the same holders.

### 3.2 Owner and holders

Sort the member node keys in ascending unsigned order. For a placement key
`k`:

```text
owner(k) = the first member key >= k, or the smallest member key if none
holders(k) = owner(k) and the next min(R, N - 1) distinct members clockwise
```

where `N` is the number of members. The owner covers the interval
`(predecessor, owner]`, as in Chord. With fewer than `R + 1` members, every
member holds every author. A singleton ring holds everything at its only
member.

A member stores its own range and the ranges of the `R` members immediately
counter-clockwise from it (its predecessors). With `R = 3` and at least four
members, that is four ranges per relay.

Placement depends only on the member keys and `R`. Measured latency, relay
URLs, configuration order, and discovery order MUST NOT change it.

### 3.3 Latency tiers are for reads

The nested latency tiers of ZIT-07 §8.3 (`< 36 ms`, `< 72 ms`, `< 216 ms`,
global) choose which eligible relays a relay asks first when it looks up
events. They do not decide where events are stored. A holder that is also
listed in the author's current NIP-65 write relay list SHOULD be preferred as
the first handoff destination (§8.2).

## 4. Reconciliation with NIP-77 Negentropy

Storage peers reconcile with NIP-77 Negentropy. There is no ring view
commitment and no view gating: a peer is not required to share this relay's
member set, replica count, or any custom view value before events are
exchanged.

1. A storage relay that replicates MUST support NIP-77 (`NEG-OPEN`,
   `NEG-MSG`, `NEG-CLOSE`, `NEG-ERR`) as defined by NIP-77.
2. Reconciliation is per peer and per author range. For a peer, the relay
   reconciles the eligible public events (§8.1) of the authors whose ranges
   the two relays share: authors for which the local relay is a holder and
   the peer is expected to hold or forward copies, and the reverse.
3. The `NEG-OPEN` filter SHOULD restrict kinds to the public-v1 kinds of
   §8.1. When the shared author set is known and small enough for a filter, the
   filter SHOULD also list those authors in `authors`, so the reconciliation
   covers only the shared ranges. When authors are not listed, each side MUST
   still apply placement (§3) and eligibility to what it accepts and sends.
4. After reconciliation, missing events are transferred as ordinary Nostr
   `REQ`/`EVENT` messages, and events the peer lacks MAY be uploaded with
   `EVENT`, as NIP-77 describes.
5. Because reconciliation compares event ID sets, it does not depend on
   cursors, store incarnations, or matching views. A peer whose storage was
   replaced, or whose membership differs, simply shows the IDs it lacks, and
   those are transferred. Partially overlapping peer sets therefore converge
   on the events each side should hold without a shared view.
6. Relays SHOULD reconcile periodically and after reconnecting, in addition to
   live forwarding (§8.2).
7. A peer that does not support NIP-77 MAY be synchronized by ordinary `REQ`
   with `since` cursors. This is a fallback, not a replacement for NIP-77.

### 4.1 Superseded local-cluster proof mechanism (non-normative)

The current zion-relay `main` uses a local-cluster mechanism that this
section supersedes: a `dsht_view` commitment
(`hex(SHA256(0x04 || R || sorted member keys))`) and a short-lived signed
kind `36666` storage proof carried in NIP-11 fields (`dsht_view`,
`dsht_store`, `dsht_time`, `dsht_id`, `dsht_sig`), with replication cursors
scoped to both relays' views and store IDs. Older and standard relays do not
speak that mechanism and do not sign such proofs, while relays that support
NIP-77 can reconcile without it. Implementations MAY keep it for local
clusters, but it is not part of this specification's normative contract.

## 6. Transport and authentication

1. Storage peer connections MUST use `wss://` with verified TLS.
   `ws://127.0.0.1` MAY be used for a local cluster. Cleartext to any other
   host MUST NOT be used, including a host that resolves to loopback by DNS.
2. The receiving relay MUST have NIP-42 enabled. A storage relay MUST NOT
   start storage service without NIP-42.
3. A sending peer MUST authenticate to the receiver with NIP-42 using its own
   node key. The reference relay answers the receiver's NIP-42 challenge with
   its relay key and does not push storage events to a peer before that AUTH
   succeeds. The receiver sees replicated
   events as ordinary client publications and applies its normal write policy;
   it does not require the publishing connection to be authenticated as a
   member. Operators who want that must enable a write policy that requires
   authentication.
4. Before reconciling, the sender SHOULD fetch the peer's NIP-11 document to
   confirm its `self` equals the expected node key and whether it advertises
   NIP-77 in `supported_nips`. A `self` that differs from the expected node
   key MUST exclude the peer from storage transfers.
5. Events are transferred as ordinary `["EVENT", <event>]` messages and
   acknowledged with `OK`. There is no separate replication message type.

## 7. Membership and admission

### 7.1 Sources of members

A relay's storage membership consists of its own node key plus:

- **Pinned peers.** Operator-configured pairs of node key and URL.
- **Discovered peers.** Relays found through verified WSS discovery whose
  NIP-11 document carries a valid `self` and that authenticate with NIP-42 as
  that key (§6). A discovered relay that cannot authenticate as its `self` is
  a read source, not a storage member.

A deployment MAY also fill vacant local holder slots with admitted relays
that are reachable only locally (local-only neighbors). These relays are
members for placement, but they receive no storage pushes and give no
guarantee of a copy on another machine. Because they enter one relay's member
set without necessarily entering its peers' sets, member sets can differ
between relays. NIP-77 reconciliation (§4) handles such partially overlapping
sets without a shared view.

Pinned keys and URLs take precedence over discovered ones. A relay MUST reject
a peer entry whose URL or key equals its own.

### 7.2 Trust admission

When web-of-trust enforcement is on (ZIT-14), a candidate relay is admitted
only if it is not banned and at least one of these holds:

1. Its node key `self` is trusted in the current web of trust.
2. Its NIP-11 operator key (`pubkey`), as observed for that endpoint, is
   trusted.
3. A surviving, unexpired relay hint that names the endpoint was signed by a
   trusted key. Hints come from NIP-65 relay lists (kind `10002`), relay hints
   in kind `3` follow lists, and NIP-66 relay discovery events. For a kind
   `3` hint the signer is the author of the follow list. The server that
   delivered an event is not treated as having vouched for it.

Bans on the node key or the operator key exclude the relay regardless of the
paths above. A pinned peer that is not admitted gets only periodic NIP-11
requests and no storage transfers. An observation of a key at a URL grants no
authority by itself.

Admission MUST be rechecked when the trust graph, bans, or observed hints
change. A relay that loses admission MUST be removed from membership.

### 7.3 Limits

The reference relay keeps at most 16 remote storage peers. This is an
implementation limit, not a protocol limit. Discovered peers also share the
relay's outbound connection budget.

## 8. Replication

### 8.1 Public eligibility (public-v1)

Only eligible public events are replicated. An event is eligible if and only
if all of the following hold:

1. It has no `["-"]` tag (NIP-70 protected event) and no `["h", ...]` tag
   (NIP-29 group event).
2. It is not expired (NIP-40).
3. Its kind is one of:
   - `0`, `1`, `3`, `7`, `10002`, `30023`;
   - `62` (NIP-62 request to vanish) only if it has a
     `["relay", "ALL_RELAYS"]` tag;
   - `5` (deletion) only if it has no `a` tag, has at least one `e` tag, every
     `e` tag is a 64-hex ID with no relay-hint element, and every referenced ID
     is a deletion, by the same author, of a stored public event of kind
     `0`, `1`, `3`, `7`, `10002`, or `30023` that had no `-` or `h` tag. A
     deletion whose target is unknown or whose visibility is ambiguous is not
     eligible;
   - `6` or `16` (reposts) if the content is empty, or if the content parses
     as an event that is not of kind `5`, `6`, `16`, or `62`, is itself
     eligible, and has a valid ID and signature. Nested repost chains are not
     eligible.

All other kinds are not eligible. In particular, direct messages and gift wraps
(kinds `4`, `1059`, `21059`; ZIT-15), ephemeral events, and kind `36666` events
are never replicated.

Eligibility is checked when an event is sent and again when it is read for
sending, so an event that has since expired or been deleted is not sent. A
relay that reads from a storage peer over an authenticated connection MUST
apply the same eligibility check to events it receives on that connection's
ordinary read subscriptions, so content visible only to the authenticated
relay key is not imported.

### 8.2 Delivery

1. A relay that accepts an eligible event and does not hold the author's range
   MUST keep it durably for forwarding until a holder has received it.
2. A relay forwards eligible events to admitted holders of the author's range.
   A live holder named in the author's current NIP-65 write list gets priority.
   Otherwise the owner comes first, then backups in clockwise order.
3. Every holder reconciles with each destination using NIP-77 (§4). An
   offline holder catches up after reconnecting, and a replaced store at an
   existing endpoint is repaired by the same reconciliation, which transfers
   whatever IDs the peer lacks.
4. The receiving relay applies its normal admission rules (signature, expiry,
   bans, web of trust, plugins) to replicated events. Replication does not
   bypass local policy.
5. Replicated events keep their original ID, author, and signature.

### 8.3 Acknowledgement

A relay acknowledges a client's stored event only after its own durable commit.
That acknowledgement is not a promise that `R + 1` copies exist.

## 9. Membership change and rebalancing

1. When the admitted member set or `R` changes, the relay recomputes
   placement, moves stored rows to the ranges of the new member set, and keeps
   rows for ranges it no longer holds available for forwarding to their new
   holders.
2. Peers reconcile with NIP-77 (§4) after the change, so each peer receives
   what the new placement requires without rescoped cursors.
3. Latency changes MUST NOT cause rebalancing.
4. Enabling or disabling storage sharding MAY require a restart. Membership and
   replica changes SHOULD be applied without one.

Non-normative implementation note: the reference relay keeps one SQLite file
per resident owner range, named by the owner's node key, queues non-resident
writes under a handoff area, and archives retired files for offline recovery.
These are local choices.

## 10. Differences from reference designs

| Aspect | Stoica et al. Chord (2001) | This profile | Why |
| --- | --- | --- | --- |
| Node identifier | SHA-1 of the node's IP address | Raw 32-byte NIP-11 `self` key | A Nostr key is already 256 bits and uniformly random for honest keys; keeping the key ties the ring position to a signing identity that §5 can prove |
| Key identifier | SHA-1 of the key | Raw author public key | Same reasoning; author and relay keys share one space without rehashing |
| Identifier length | 160 bits, mod `2^160` | 256 bits, mod `2^256` | Matches Nostr keys and SHA-256 IDs |
| Virtual nodes | Common extension for load balance | None | One key, one position; keeps admission and bans per identity simple |
| Membership | Dynamic joins and leaves via stabilization | Admitted set, reconciled with NIP-77 | Operators need an explicit, auditable membership and deterministic rebalancing |
| Routing | Finger tables, `O(log N)` hops | Direct connections to admitted peers | Storage rings are small (tens of relays) |

Chord hashes node addresses partly to spread them. Honest Nostr keys are
random x-only points, so they are already spread. The cost is that an operator
can grind a key that sits just clockwise of a target author and capture that
author's range. Admission (ZIT-14) limits who can join; it does not prevent
grinding by an admitted operator.

Compared with strfry and khatru: neither defines relay-to-relay placement or
replication. strfry's stream plugin interface and generic mirroring move
events between relays without placement. This profile adds placement and
NIP-77 reconciliation and restricts replication to public-v1 events. strfry
supports NIP-77, which this profile reuses for reconciliation.

## 11. Conformance

### 11.1 Requirements

A conforming Chord-DSHT storage relay:

1. MUST use the raw 32-byte `self` key as its node ID, with no hashing, no
   virtual nodes, and no `pubkey` fallback (§2).
2. MUST place events by author public key with the owner and `R` clockwise
   backups of §3.
3. MUST match the placement, distance, and latency-tier vectors in
   `docs/conformance/dsht-ring-vectors.json` and ZIT-07 §16.
4. MUST support NIP-77 reconciliation of shared author ranges as in §4, with
   no view gating.
5. MUST use verified WSS (or loopback `ws://127.0.0.1`) and NIP-42 (§6).
6. MUST apply the admission rules of §7 when web-of-trust enforcement is on.
7. MUST replicate only public-v1 eligible events (§8.1) and keep non-resident
   writes durably until forwarded (§8.2).
8. MUST rebalance on membership or replica changes, never on latency changes
   (§9).

### 11.2 Test vectors

Members (labels used below), five node keys:

```text
M0 79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
M1 c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5
M2 f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9
M3 e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13
M4 00000000000000000000000000000000000000000000000000000000000000ff
```

Sorted ring order: `M4, M0, M1, M3, M2`.

The shared machine-readable fixture is
`docs/conformance/dsht-ring-vectors.json`. It carries these members, their
sorted order, the clockwise distances, the `R = 3` and `R = 1` placements, and
the latency-tier boundaries, for use by both the relay `ctest` and ZION
`npm test`.

Placement, distance, and latency-tier vectors for the same members are in
ZIT-07 §16.

## 12. Security considerations

- **Identity spoofing.** NIP-11 `self` alone proves nothing. Storage transfers
  require verified TLS to the pinned URL and NIP-42 authentication as the
  expected node key.
- **View disagreement.** Relays with different admitted sets place authors
  differently, so copies can be missing where membership differs. NIP-77
  reconciliation repairs missing IDs once membership agrees again, but it
  cannot make disagreeing placements agree.
- **Reconciliation cost.** A peer can force repeated reconciliation. Relays
  SHOULD bound reconciliation frequency and the size of each Negentropy
  session.
- **Key grinding.** See §10. Admitted operators can choose positions.
- **Eclipse and admission.** A relay that admits hostile members can be fed
  false or withheld data. Admission by web of trust (ZIT-14) narrows this but
  does not remove it.
- **Private data leakage.** Eligibility (§8.1) is the only barrier between
  local storage and peers. Unknown visibility is treated as ineligible.
- **Deletion evidence.** Deletions replicate only with known public targets by
  the same author, so a relay may keep an event that another relay deleted
  when the deletion cannot be classified.
- **Sybil positions through discovered peers.** Discovery is bounded by the
  trust graph; a URL or NIP-11 key alone never grants storage rights.

## 13. Appendix A: Proposed federation features (non-normative)

The following are proposals from the relay's Chord-DSHT design. None is
implemented in the reference relay, and none is part of this profile. They are
listed so that implementers do not mistake them for shipped behavior.

### A.1 Provider records

Signed, expiring records in which a relay advertises that it holds copies for
a key or range, placed at the key's successor and several successors, in a
Coral-style "sloppy" directory where copies may overlap and be temporarily
inconsistent. Kind `36666` has been named as a candidate carrier for node and
provider records. The superseded local-cluster proof of §4.1 used kind `36666`.

### A.2 Prefix federation

Placement by a prefix of the author key (prefix shards) instead of the full
key. The working spec records that prefix placement conflicts with full-key
ownership and keeps it outside active placement. The offline segment export
selects author prefixes independently of DSHT placement.

### A.3 Snapshot exchange

Bulk transfer of a range: a signed snapshot offer binding manifest and
suppression-evidence digests to an owner and an exact predecessor-to-owner
range, fetched over HTTPS with NIP-98 authentication, verified piece by piece,
with suppression evidence applied before payloads. Until then, peers
reconcile with live replay of eligible events (§8).

### A.4 Partial-result status

A client-visible signal that a query result is incomplete because a required
source timed out or failed, for example a bounded `NOTICE` naming the
subscription and the partial outcome before `EOSE`. Today clients cannot tell
a complete merged result from a partial one.

## 14. References

- ZIT-07: Relay Routing, Publication, and DSHT Integration (§8, §16).
- ZIT-14: Web of Trust Relay Admission and Vouching.
- ZIT-15: Private Direct Message Admission and Access Control.
- NIP-01: Basic protocol flow description.
- NIP-09: Event deletion request.
- NIP-11: Relay information document.
- NIP-40: Expiration timestamp.
- NIP-42: Authentication of clients to relays.
- NIP-62: Request to Vanish.
- NIP-65: Relay list metadata.
- NIP-70: Protected events.
- NIP-77: Negentropy syncing.
- NIP-98: HTTP Auth.
- RFC 2119: Key words for use in RFCs to Indicate Requirement Levels.
- Chord: A Scalable Peer-to-peer Lookup Service for Internet Applications
  (https://pdos.csail.mit.edu/papers/chord:sigcomm01/chord_sigcomm.pdf).
- Coral: Sloppy hashing and self-organizing clusters
  (https://www.cs.princeton.edu/~mfreed/docs/coral-iptps03.pdf).
- Reference relay sources: zion-relay `src/core/dsht.c`, `src/util/ring.c`,
  `src/storage/storage_dsht.c`, `src/storage/storage_participants.c`,
  `docs/DSHT-STORAGE.md`, `docs/CHORD-WORKING-SPEC.md`.
