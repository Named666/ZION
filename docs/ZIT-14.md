# ZIT-14: Web of Trust Relay Admission and Vouching

| Field | Value |
| --- | --- |
| ZIT | 14 |
| Title | Web of Trust Relay Admission and Vouching |
| Status | Draft |
| Layer | Control |
| Requires | NIP-01, NIP-02 |
| Depends on | ZIT-13, ZIT-15, NIP-01, NIP-02, NIP-09, NIP-11, NIP-42, NIP-62, NIP-65, NIP-86 |
| Supersedes | — |

## Abstract

A web-of-trust (WoT) relay accepts writes only from keys its owner trusts,
directly or through the owner's follow graph, up to a bounded number of hops.
Trust is computed outward in rings from a root set. Keys beyond the first hop
must be followed ("vouched for") by a minimum number of already accepted keys.
Bans always win. Relays are admitted to routing and storage by the same trust
graph, through their own key, their operator key, or relay hints signed by
trusted keys.

This document defines the admission rules as observable relay behavior. It
does not define how the graph is stored or indexed. Nostr has no WoT NIP; the
de facto references are bitvora/haven and bitvora/wot-relay, and §9 compares
this profile with them.

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHOULD**,
**SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be interpreted
as described in RFC 2119.

## 1. Configuration model

| Parameter | Default | Meaning |
| --- | --- | --- |
| WoT enforcement | on | Whether writes are gated by the web of trust |
| Owner | none | The owner's public key; the same key as the NIP-11 administrative `pubkey` |
| Depth `D` | 3 | Highest ring accepted, `0..1000` |
| Vouches `V` | 2 | Distinct accepted followers a key at hop 2 or more needs; `0` disables the check |
| Full rebuild interval | 1 hour | Periodic full rebuild of the trust graph |

A relay with WoT enforcement on and no owner MUST refuse to start. This
matches haven and wot-relay, which also require an owner key.

## 2. Inputs

1. The graph is built from the newest stored kind `3` follow list of each key
   (NIP-02). A follow is a `p` tag on that list.
2. Only lists stored on the relay count. A relay SHOULD fetch missing lists of
   graph keys from upstream relays so that outer rings are not empty. The
   reference relay turns acquisition on by default when WoT is on.
3. An expired follow list (NIP-40) MUST NOT contribute follows.
4. The graph uses committed lists only. A newly stored, deleted, or replaced
   kind `3`, `5`, or `62` from a key whose list shapes the graph SHOULD trigger
   a rebuild.

## 3. Rings

Rings are built outward:

- **Ring 0** is the owner plus the relay's NIP-86 administrators.
- **Ring 1** is every key followed by a ring 0 key. Ring 1 keys are accepted
  without a vouch count.
- **Ring `N >= 2`** holds keys first reached at hop `N`: followed by at least
  one accepted key in ring `N - 1` and by no accepted key in a nearer ring.
  Such a key is accepted only if at least `max(V, 1)` distinct accepted keys
  follow it.

Rules:

1. A key is judged once, at its shortest hop.
2. Only accepted keys vouch. A key that fails the vouch threshold at its hop
   is rejected, never vouches, is not reconsidered at a later ring, and its
   follow list extends nothing.
3. One follow list gives at most one vote for a key.
4. Banned keys (§5) are never placed in a ring.
5. The build stops when a ring adds no keys, because nothing further out can
   be reached.

`V = 0` or `V = 1` means one accepted follower is enough.

## 4. Write admission

When WoT enforcement is on, a published event is accepted only if its author
is in ring `0..D` or is exempt. Exempt at every depth:

- the owner;
- the relay's own key (NIP-11 `self`);
- NIP-86 administrators and allow-listed authors;
- NIP-43 members.

The allow list is therefore a union with the web of trust.

Direct messages and gift wraps (kinds `4`, `1059`, `21059`) are not judged by
the web of trust. They follow ZIT-15.

A refused author receives `OK false` with
`restricted: this relay only accepts events from its web of trust`.

| Depth | Accepted rings |
| --- | --- |
| 0 | ring 0 |
| 1 | rings 0–1 |
| 3 (default) | rings 0–3 |
| `D` | rings `0..D` |

Admission applies to the event author. It does not gate reads.

A stored event pushed to a mirror upstream MUST be skipped if its author is
banned or no longer admitted when the row is reached. Events pulled from
upstreams go through normal admission.

## 5. Bans

Bans are checked before, and always win over, the web of trust, the allow
list, and exemptions. Ban sources are:

- the ban file (one `npub` or hex key per line), also edited by NIP-86
  `banpubkey` / `unbanpubkey`;
- configured banned public keys;
- NIP-86 banned public keys;
- public `p` tags on the latest kind `10084` published by the owner or a
  NIP-86 administrator (a haven-compatible convention, not a NIP). The owner
  and administrators are never banned this way.

A banned key is refused with a `blocked:` reason.

## 6. Startup and refresh

1. The relay MUST NOT serve writes under WoT enforcement before the first
   graph build has completed (fail closed). The reference relay waits for the
   first build before listening.
2. If no snapshot is available, writes that need the graph are refused with
   `restricted: the web of trust is loading; try again in a moment`.
3. Rebuilds SHOULD happen soon after a relevant list change, and in full at
   least every rebuild interval. The reference relay rebuilds at most every
   `max(1 s, 10 × last build time)` after a change.
4. The WoT parameters take effect at restart. A change to the NIP-86
   administrator list rebuilds live.

While WoT enforcement is on, the relay SHOULD set NIP-11
`limitation.restricted_writes` to `true`.

## 7. Relay admission through trust and signed hints

The same trust graph decides which other relays this relay routes to and
stores with (ZIT-13 §7). When WoT enforcement is on, a remote relay is
admitted only if neither its node key nor its observed operator key is banned,
and at least one of these holds:

1. Its NIP-11 `self` key is trusted (§4: in ring `0..D`).
2. Its NIP-11 `pubkey` operator key, observed for that endpoint, is trusted.
3. A surviving, unexpired signed relay hint naming its endpoint was signed by
   a trusted key. Hint sources are NIP-65 kind `10002` relay lists, relay URLs
   in kind `3` `p` tags, and NIP-66 relay discovery events. The signer of a
   kind `3` hint is the author of the follow list, which may differ from the
   hinted key. A relay that merely delivered someone else's event does not
   vouch for that event's source.

A configured upstream MAY still be used to fetch bootstrap data. A URL alone
grants no routing or storage rights. A relay with no valid public key is not a
ring member (ZIT-13 §2). Observations are rechecked against the current graph,
so revocation removes a relay from admission.

Hinted relay URLs MUST use `wss://`. Unless private hinted relays are
explicitly allowed, hinted names that are local or resolve to local or private
addresses MUST be refused.

## 8. Interaction with NIP-86

- NIP-86 administrators are ring 0 and exempt from the WoT check.
- NIP-86 `allowpubkey` adds an exemption; `banpubkey` adds a ban that wins.
- NIP-86 allow and ban lists are evaluated in the order described by the
  relay's NIP-86 implementation; bans are always evaluated first.
- NIP-86 cannot lift a kind `10084` ban; the list must be republished.

## 9. Differences from reference implementations

References: bitvora/wot-relay `8d86e3e`, bitvora/haven `59ded4d`,
nostr-protocol/nips `f6a79e4` (no WoT NIP; NIP-85 defines provider
assertions, not relay write policy), strfry `e96f967` and khatru `9f99b98`
(no built-in WoT; policy plugins or hooks only).

| Aspect | wot-relay | haven | This profile |
| --- | --- | --- | --- |
| Roots | One relay pubkey | Owner plus whitelist | Owner plus NIP-86 administrators |
| Depth | Fixed: follows and follows of follows | `WOT_DEPTH` 1–3 (owner counts as hop 1) | `0..1000` rings, default 3 |
| Threshold | `MINIMUM_FOLLOWERS` applies to every key, direct follows included | Applies only at depth 3; direct follows always kept | `V` from ring 2; rings 0–1 never filtered |
| Who counts as a follower | Any crawled key | Seeds and direct follows | Only accepted keys in nearer rings |
| List source | Crawls seed relays | Crawls import seeds | Stored kind `3`, plus fetched missing lists |
| Before first build | Fail open | Fail closed | Fail closed |
| Refresh | Timer (default 3 h) | Timer (default 24 h) | On relevant list change, plus periodic full rebuild |
| DMs | Kind 4 refused; 1059 only if its random author is trusted | Inbox: 1059 if author or AUTH user is in the owner's WoT | ZIT-15: AUTH sender followed by each recipient |

Why this profile differs:

- **Accepted vouchers only.** Counting only accepted keys stops a rejected or
  untrusted cluster from vouching its own accounts further out. This is
  stricter than both references from ring 3 on.
- **Direct follows unfiltered.** A key the owner or an administrator follows
  is trusted by that choice alone, as in haven.
- **Deeper default.** At default depth 3 this profile includes one more hop
  than either reference. Raise `V` or lower `D` to tighten.
- **Stored lists.** The graph reflects what this relay stores and fetches, not
  a crawl of public relays, so results can differ where lists are missing.

Migration: haven `WOT_DEPTH` 1/2/3 maps to `D` 0/1/2. At `D = 2` the trusted
set matches haven's except for lists not stored here. wot-relay
`MINIMUM_FOLLOWERS = N` gives a different set whenever `N > 1`, because it can
drop direct follows.

## 10. Security considerations

- **Vouch clusters.** A cluster that gets `V` of its accounts accepted can
  vouch its own accounts into the next ring, and so on. `D` bounds the reach.
  From depth 3 the vouchers include keys the owner knows only second-hand.
- **Missing lists.** Outer rings depend on stored lists. Missing lists narrow
  the graph, which is safe but can refuse legitimate authors.
- **Follow-list trust.** A follow is a weak signal. The vouch threshold raises
  the cost but does not make follows endorsements.
- **Relay hints.** Hints are signed statements by their authors. Only hints
  from trusted signers admit a relay, and hinted URLs are checked against
  local address ranges.
- **Operator key.** Trusting a relay through its operator key admits a node
  key that the operator controls indirectly. Bans on either key remove it.
- **Read privacy.** WoT does not gate reads in this profile.

## 11. Conformance

A conforming WoT relay:

1. MUST refuse to start with WoT enforcement on and no owner.
2. MUST build rings as in §3, judging each key once at its shortest hop and
   counting only accepted vouchers.
3. MUST accept writes only from rings `0..D` and exempt keys (§4), and MUST
   NOT apply the WoT check to DM kinds (ZIT-15).
4. MUST let bans win over every trust path (§5).
5. MUST fail closed before the first build (§6).
6. MUST admit remote relays only through §7 when WoT enforcement is on.
7. SHOULD advertise `limitation.restricted_writes` while enforcing.

## 12. References

- ZIT-13: Chord-DSHT Storage Ring, Placement, and Peer Federation.
- ZIT-15: Private Direct Message Admission and Access Control.
- NIP-01: Basic protocol flow description.
- NIP-02: Follow list.
- NIP-09: Event deletion request.
- NIP-11: Relay information document.
- NIP-42: Authentication of clients to relays.
- NIP-62: Request to Vanish.
- NIP-65: Relay list metadata.
- NIP-86: Relay management API.
- RFC 2119: Key words for use in RFCs to Indicate Requirement Levels.
- bitvora/haven (https://github.com/bitvora/haven).
- bitvora/wot-relay (https://github.com/bitvora/wot-relay).
- Reference relay sources: zion-relay `src/nips/wot.c`,
  `src/storage/storage_participants.c`, `src/nips/nip86.c`, `docs/WOT.md`.
