# ZIT-07 — Relay Routing, Publication, and DSHT Integration

| Field | Value |
| --- | --- |
| ZIT | 07 |
| Title | Relay Routing, Publication, and DSHT Integration |
| Status | Draft |
| Layer | Control |
| Requires | ZIT-01, ZIT-06 |
| Depends on | ZIT-01, ZIT-06, ZIT-13, NIP-01, NIP-11, NIP-42, NIP-65 |
| Supersedes | — |

## Abstract

ZION uses Nostr relays for its control plane and is designed to work with the
Nostr Chord DSHT implemented by compatible relays. This document defines how a
client manages ordinary Nostr subscriptions and publication, and the shared
identity, ring, and locality contract needed to find relevant relay records.
The relay DSHT handles distributed lookup and placement; ZION consumes those
results and retains responsibility for validating events, content metadata,
and pieces.

Relay-side Chord-DSHT storage, placement by author, NIP-77 reconciliation,
and peer federation are defined in ZIT-13.
Relay admission by web of trust is ZIT-14. This document covers the client
side and the identity, coordinate, and latency-tier contract shared by both.

## 1. Relay URLs and policy

A relay URL uses `ws:` or `wss:`. For relay hints and publication, it SHOULD NOT
contain a username, password, query string, or fragment. A trailing slash MAY be
removed for comparison.

A client SHOULD allow the application to restrict the relay set. The reference
implementation exposes an `allowedRelays(urls)` hook and applies it before
opening a subscription or publishing. An implementation MUST apply its relay
policy to relay hints from magnets and announcements; a hint must never override
a user's blocklist or reach a private address.

The reference client defaults to `ws://localhost:7447` when no relay is
configured. Production clients should require an explicit relay configuration.

## 2. NIP-01 client behavior

For every relay connection, a client MUST implement:

- `REQ` to open a subscription with one or more filters.
- `CLOSE` to close it.
- `EVENT` to publish a signed event.
- `OK` to learn whether a published event was accepted.
- `EOSE` to mark the end of stored events.
- `CLOSED` to learn why a subscription ended.
- `AUTH` when the relay requests authentication (NIP-42).
- `NOTICE` for human-readable relay messages.

The client MUST verify every incoming event and MUST match it against the
subscription's filters locally. A relay is not trusted to filter correctly or to
return only events the client asked for.

The client MUST deduplicate events by event ID. A single event can arrive from
multiple relays, or from multiple subscriptions on the same relay.

Publication SHOULD wait for an `OK` before treating an event as stored. The
reference `Relay` class rejects a publish after 10 seconds if no `OK` arrives.
Ephemeral signals MAY proceed without waiting, because an offer can arrive
before the relay's acknowledgment.

## 3. NIP-11 relay identity

A client MAY fetch a relay information document to learn a relay's identity and
capabilities. The request is an HTTP `GET`:

```text
ws://relay.example  -> http://relay.example
wss://relay.example -> https://relay.example
```

with `Accept: application/nostr+json`.

The response MUST be a JSON object. The relay's identity is the first valid
64-hex value in `self` or `pubkey`:

```text
relayIdentity(info) = lowercase(info.self) if info.self is 64 hex
                      else lowercase(info.pubkey) if info.pubkey is 64 hex
                      else null
```

A missing or malformed document excludes the relay from identity-based routing
but does not make it unusable for normal publication. The reference
implementation uses a 3-second timeout for NIP-11 fetches. For DSHT ring
placement, only the `self` field is the node ID; the administrative `pubkey`
fallback described by the older helper behavior is not valid for Chord placement.

NIP-11 identity is self-asserted. It is not a cryptographic proof unless the
relay signs something with the corresponding key. Treat it as a routing hint,
not as an authority.

## 4. NIP-65 relay lists

A kind `10002` event carries relay preferences:

```json
{
  "kind": 10002,
  "tags": [
    ["r", "wss://write.example", "write"],
    ["r", "wss://read.example", "read"],
    ["r", "wss://both.example"]
  ],
  "content": ""
}
```

Rules:

- A tag without a mode is both read and write.
- `read` means the author reads from that relay.
- `write` means the author publishes to that relay.
- Only `ws:` and `wss:` URLs are valid.
- The latest kind `10002` event per author is authoritative.
- The event MUST verify and the author MUST be the pubkey being queried.

A client that wants to publish an author's event SHOULD use the author's write
relays. A client that wants an author to receive an event SHOULD use the
author's read relays. If no list is known, fall back to the client's configured
relays.

The reference implementation fetches relay lists with a 3-second timeout, keeps
the newest event per author, and limits an author's read set to two relays and
write set to three for signaling/discovery purposes. Those caps are policy, not
protocol limits.

## 5. Subscription plan

A ZION client keeps a small, batched set of subscriptions. The reference design
uses one signaling subscription and one discovery subscription per relay,
regardless of how many transfers are active.

### 5.1 Signaling

```json
{"kinds": [21600], "#p": ["<own pubkey>"]}
```

One per relay. It receives all kind `21600` operations addressed to the local
node. The client processes each event through the ZIT-03 validation and session
logic.

### 5.2 Discovery

Discovery follows the identity and lookup model in ZIT-06 §1.1. A client
discovers by infohash, by handle, or by both:

```json
[
  {"kinds": [30600, 5], "#x": ["<infohash>", "..."]},
  {"kinds": [30600, 5], "#a": ["30600:<author>:<handle>", "..."]}
]
```

- `#x` is content-addressed lookup by the exact SHA-256 infohash. `x` always
  carries the infohash.
- `#a` is handle-addressed lookup by the author-scoped coordinate
  `30600:<author>:<d>`. `d` is the author's handle and defaults to the
  infohash. A mutable handle keeps its `d` while its `x` changes on
  republish, so a handle lookup finds the current snapshot. Because the
  coordinate names the author, handles never collide across authors. A bare
  `#d` filter MUST NOT be relied on for handle lookup.

Every torrent retraction is a NIP-09 deletion request carrying `a`, `x`, and
`k` = `30600` (ZIT-06 §1.1), so either filter delivers both kinds.

Implementation note (commit `9c6ad7a`, non-normative). The reference client
subscribes with

```json
[
  {"kinds": [30600], "#x": ["<identifier>", "..."]},
  {"kinds": [5], "#d": ["<identifier>", "..."]}
]
```

This is an implementation gap. It never looks up announcements by handle (`#a`), and
its kind `5` retractions carry `d` (set to the infohash) but no `x` tag, so a
subscriber filtering kind `5` by `#x` does not receive them. The gap is to be
aligned in code later.

One per relay, batched over all tracked identifiers that should be discovered on
that relay. The client updates the subscription when the tracked set changes.
The reference implementation closes and reopens a discovery subscription when
its identifier list changes.

### 5.3 Own announcements

```json
{"kinds": [30600], "authors": ["<own pubkey>"]}
```

One per relay set. It recovers the node's own announcements after a restart and
supports stale-announcement cleanup (ZIT-06).

### 5.4 Relay lists

```json
{"kinds": [10002], "authors": ["<author>"], "limit": 1}
```

Opened only for authors the client needs to route to. The reference
implementation watches up to eight authors per topic and closes these
subscriptions when the topic is dropped.

## 6. Publication routing

### 6.1 Kind 30600 announcements

An announcement SHOULD be published to:

1. The author's NIP-65 write relays.
2. The topic's relay hints from the magnet or discovery state.
3. Relays that previously accepted the topic's announcement.

A publish failure is retried with exponential backoff. The reference
implementation starts at 2 seconds and doubles to a 60-second cap, and tracks
which relays accepted the announcement. A relay that accepted the announcement
is added to the magnet's relay hints.

### 6.2 Kind 21600 signals

A signal SHOULD be published to:

1. The relay on which the triggering `connect` or `offer` arrived.
2. Relays that carried the peer's announcement for the current topic.
3. The peer's NIP-65 read relays.
4. The client's own relays as a fallback.

At most four destinations are RECOMMENDED. A `connect` may be extended to more
relays while the session is still connecting. An `answer` or `candidate` SHOULD
go only to relays where the peer has a signaling subscription or is likely to
have one.

### 6.3 Kind 5 retractions

A retraction SHOULD be published to:

1. The author's own relays.
2. Relays that previously accepted or stored the announcement.
3. The relay on which the rejected `connect` arrived, when the retraction is a
   rejection response.

Every torrent retraction MUST carry the infohash in an `x` tag, the
announcement's coordinate `30600:<author>:<d>` in an `a` tag, and
`["k", "30600"]`, so that it
reaches subscribers looking up by `#x` and subscribers looking up by `#a`
(ZIT-06 §1.1, §5). At commit `9c6ad7a` the reference retraction carries `d`
but no `x`; this is a non-normative implementation gap.

### 6.4 Kind 10002 relay lists

A relay-list event SHOULD be published to the author's write relays. The
reference implementation also publishes it to all configured relays so that a
new client can discover it from any starting point. This is a policy choice; it
trades privacy for discoverability.

### 6.5 Generic events

For other kinds, the reference implementation:

1. Lets the ZION routing layer handle kinds it knows.
2. Otherwise collects the authors from `p` tags plus the event author.
3. Fetches their kind `10002` lists.
4. Publishes to the author's write relays.
5. Adds recipients' read relays.
6. If no write relay is known, uses the Chord-style selection in §8 or the
   client's configured relays.

This generic path is optional for a ZION-only implementation.

## 7. Deduplication and ordering

- Deduplicate events by event ID across all relays and subscriptions.
- Keep the newest event per `(author, kind, d)` for addressable events.
- For replaceable events, use `created_at`; ties SHOULD follow NIP-01.
- Do not assume a relay delivers events in `created_at` order.
- Do not assume `EOSE` means every relay has every event; it only means the
  relay finished its stored replay for that subscription.
- A `CLOSED` reason should be surfaced to the application and may require
  re-subscribing or authenticating.

## 8. Nostr Chord DSHT integration

ZION is designed to work with the Nostr Chord DSHT implemented by compatible
Nostr relays. The DSHT is the distributed directory and placement layer. ZION
uses it to find the relay nodes and records relevant to a content or author key,
then uses ordinary Nostr subscriptions/publications and WebRTC for its existing
event and content flows. ZION must not invent a second, independent ring over
application peers.

This section records the intended integration contract. It supersedes the
optional relay-selection heuristic in the earlier draft. Current ZION has a
partial local publication heuristic, but not the DSHT integration or tier
contract; see §8.6.

### 8.1 One 256-bit coordinate space

The ring coordinate is exactly 32 bytes, interpreted as an unsigned,
big-endian integer in `[0, 2^256 - 1]`. Its modulus is `2^256`:

```text
RING_SIZE = 2^256
clockwise_distance(a, b) = (b - a) mod RING_SIZE
```

Hex is a representation, not a different identifier: 64 hexadecimal
characters encode the same 32 bytes. Decode before comparing; preserve leading
zero bytes. A Nostr public key and a SHA-256 content identifier can both be
coordinates because each is 32 bytes. They remain different semantic key
namespaces even when their coordinates happen to match. Do not hash either key
again for ordinary ZION ring placement.

The secp256k1 scalar order is **not** the ring modulus. The prior `routing.js`
implementation used that order and therefore did not implement the 256-bit
Chord ring described here.

### 8.2 Relay identity and Chord placement

For ZION's relay directory, a relay's NIP-11 `self` value is its public-key
identity as exactly 32 bytes encoded in 64-character hex (the same key clients
may display as an npub). NIP-11 `self` is hex, not bech32; decode it to the raw
32 bytes before ring comparison. A compatible DSHT member MUST publish a
stable `self` identity. This identity is the relay's Chord node ID and
placement coordinate. The same
32-byte value MUST be used when comparing the relay with author-public-key or
content-hash coordinates. Do not substitute the relay URL, hash the key, or use
the secp256k1 curve order.

NIP-11 `self` is a 32-byte hex public key; `pubkey` is an administrative
contact and MUST NOT be used as a fallback node ID for this profile. The
identity is self-asserted, so it identifies a claimed node; it does not prove
admission, availability, or honest behavior. The DSHT membership and relay
policy determine which node IDs are eligible. A NIP-11 identity alone does not
add a relay to the ring. If an implementation uses a federation-scoped token
internally, it MUST expose that same token as the ring identity used by ZION or
provide an explicit, deterministic mapping; it cannot silently substitute a
different coordinate.

Given an eligible ordered ring, the Chord successor of a key is the first node
ID whose unsigned value is greater than or equal to that key; if none exists,
wrap to the smallest node ID. This deterministic successor rule is the base placement primitive. Replication,
if enabled by the DSHT policy, walks to subsequent distinct eligible nodes in
ring order. For stored events, the placement key is the author's raw public
key, and the holders are the owner plus `R` clockwise backups (default
`R = 3`); see ZIT-13 §3.

### 8.3 Nested latency rings and global fallback

Build three nested views from one eligible membership set and measured
round-trip latency. Keep every relay's NIP-11 node ID unchanged across views.
Try the narrowest view first, widening when it is empty or cannot provide a
usable result:

| Lookup tier | Eligible measured RTT | Role |
| --- | --- | --- |
| 1 | `< 36 ms` | Nearest primary ring |
| 2 | `< 72 ms` | First wider primary ring; includes tier 1 |
| 3 | `< 216 ms` | Widest primary ring; includes tiers 1 and 2 |
| Global fallback | Every admitted node | Full ring; skip candidates already tried |

These are nested views, not four unrelated hash spaces and not four different
node IDs. For a given key, compute the successor in each view using the same
unsigned 256-bit comparison. A node at 35 ms first appears in tier 1; 36 ms
first appears in tier 2; 72 ms first appears in tier 3; 216 ms or unknown RTT
first appears in global fallback. The global view includes nodes already
present in earlier views; keep a tried-identity set so widening only adds
candidates not yet queried. This keeps widening deterministic and avoids
silently dropping distant or not-yet-measured relays.

Start with the local tier, then widen on a miss, empty result, unusable or
unreachable candidate, or a bounded hedge timer. Keep one overall deadline,
attempt cap, and concurrency cap. Deduplicate candidates by canonical relay
identity across tiers so a relay is not queried twice. Measure relay RTT
separately from peer/provider fetch time. RTT changes may change which tier is
tried first; they MUST NOT by themselves change global placement or trigger
content migration/deletion. The relay applies the same tiers when choosing
read sources; storage placement uses only the global ring (ZIT-13 §3.3).

### 8.4 How the DSHT and ZION cooperate

The intended division of work is:

1. ZION supplies the 32-byte author key or SHA-256 content key to the relay's
   Chord/DSHT lookup interface.
2. The DSHT uses its admitted relay node IDs and nested latency views to find
   the relevant placement/directory node(s), starting locally and widening to
   global fallback as needed.
3. The DSHT returns candidate relay nodes or Nostr directory records according
   to its record, expiry, and replication rules.
4. ZION verifies event signatures, validates record fields, applies local relay
   policy, then uses Nostr REQ/EVENT for discovery/publication and its existing
   WebRTC/WIRE path for content bytes.

The DSHT's relay placement is not a promise that the selected relay has the
content. ZION still validates kind-30600 announcements and metadata, verifies
pieces, and handles relay failure. NIP-65 preferences and explicit caller
destinations remain application routing inputs; DSHT assistance must not
silently claim that delivery to a named destination succeeded.

### 8.5 First-principles design choices

- **Chord:** keep the small, deterministic primitive: one key, one ordered
  membership view, successor lookup, and wraparound. Add repair and replication
  only where the DSHT's failure model requires them.
- **Coral:** borrow locality as nested views and bounded widening. Do not add
  shared cluster protocols or load-aware placement until measurements show a
  need.
- **EpiChord:** reactive observations or parallel hedged lookups may reduce
  latency, but they add routing state and traffic. Begin with one successor
  attempt per tier under a fixed budget; measure before adding parallelism.
- **Pastry:** prefix routing is an alternative routing substrate, not needed
  to define this ring placement contract. Do not combine two overlay algorithms
  in the first integration.

The aim is a correct, observable global fallback path first. Locality is a
bounded optimization over the same identity and placement primitive.

### 8.6 Current implementation gap

The current `routing.js` `RoutingTable` is a local routing helper, not a
complete Chord DSHT client. `dht.js` fetches NIP-11 documents for the configured
relay URLs and, when no NIP-65 write relay is known, uses
`RoutingTable.getParallelHops(authorPubkey, 1)` to choose a publication target
from that local set. The current NIP-11 helper accepts `self` or falls back to
the administrative `pubkey`. The ring helper uses the secp256k1 curve order,
has only `<36 ms`, `<72 ms`, and `>=72 ms/unknown` groups, and chooses from
local entries. It does not query the relay DSHT, route content-hash lookups
through it, maintain the required four nested lookup tiers, or provide the
specified global fallback. These functions are partial local routing support,
not proof of distributed Chord correctness. The shared relay/DSHT integration
remains an implementation task.

Conformance for this section requires shared 32-byte coordinate vectors across
ZION and the relay DSHT, NIP-11 `self` to node-ID mapping, exact threshold
vectors (35/36/71/72/215/216 ms, unknown and stale RTT), wraparound, empty and
singleton views, duplicate identity suppression, and bounded widening through
global fallback. Test lookup behavior against the compatible relay implementation;
unit tests of a local sort are insufficient. §16 provides shared vectors
computed with the relay implementation's ring code.

## 9. Subscription limits and batching

Relays commonly limit concurrent subscriptions. The reference `Relay` class
defaults to at most 20 subscriptions per connection and reserves four slots for
subscriptions whose handler has priority `>= 50`. Normal subscriptions are
therefore limited to 16 by default.

A client SHOULD:

- batch discovery identifiers into one `REQ` per relay;
- keep one signaling `REQ` per relay;
- avoid one subscription per torrent or per peer;
- close subscriptions when a topic is dropped;
- coalesce rapid subscription changes so a navigation does not briefly open and
  close many subscriptions;
- handle a relay `CLOSED` by re-subscribing with fewer filters or after
  authentication.

A relay MAY impose a lower limit. The client SHOULD treat the limit as opaque
and back off rather than retrying immediately.

## 10. Authentication

If a relay sends `AUTH` with a challenge, the client SHOULD complete NIP-42:

1. Build a kind `22242` authentication event with the relay URL and challenge.
2. Sign it with the active identity.
3. Send `["AUTH", event]`.
4. Wait for `OK`.
5. Retry the rejected subscription or publication.

The reference implementation verifies that the signer did not modify the
challenge, relay URL, kind, content, or tags before sending the authentication
event. A client MUST NOT sign an arbitrary challenge with a different identity
than the one it uses for ZION.

## 11. Relay conformance

A relay that wants to serve ZION clients should:

1. Implement NIP-01 and, optionally, NIP-11, NIP-42, and NIP-65.
2. Accept and index kinds `30600`, `21600`, and `5`.
3. Treat `30600` as addressable; do not keep multiple current events for the
   same `(pubkey, kind, d)`.
4. Treat `21600` as ephemeral; do not replay stale signals.
5. Deliver `5` events to `#x`, `#a`, and `#d` subscribers.
6. Support `#x`, `#a`, `#d`, `#p`, and `#e` filters.
7. Send `EOSE`, `OK`, `CLOSED`, and `AUTH` with meaningful reasons.
8. Allow event sizes large enough for SDP offers and answers (at least 64 KiB
   RECOMMENDED).

A relay is not required to understand the content of `21600` or to validate
WebRTC payloads. It only needs to store and dispatch signed events.

## 12. Security and privacy

- **Relay visibility.** Every relay in the path sees the client's IP address,
  public keys, subscriptions, and signaling metadata. Use trusted relays or an
  anonymity layer if this matters.
- **Eclipse.** A malicious relay or relay set can hide announcements, signals,
  or retractions. Use multiple relays and do not treat one relay's view as
  complete.
- **NIP-11 spoofing.** A relay can claim any `self`/`pubkey`. Chord-style
  selection is a performance heuristic, not a trust decision.
- **Relay hints.** Hints from magnets and events are untrusted. Sanitize them
  and apply local policy. Do not let a hint cause a request to a private or
  loopback address.
- **Authentication phishing.** A relay can send an `AUTH` challenge for any
  string. Sign only the NIP-42 event with the correct relay URL and a challenge
  the client intentionally accepts.
- **Subscription exhaustion.** A malicious relay can `CLOSED` subscriptions or
  refuse new ones. Bound reconnect attempts and surface persistent failures.
- **Traffic analysis.** Batched discovery subscriptions reveal a set of
  identifiers to each relay. Consider per-topic relay separation for sensitive
  use cases.

## 13. Conformance

A conforming routing implementation:

1. MUST verify all incoming events and apply local filters.
2. MUST deduplicate events by ID and maintain addressable replacement state.
3. MUST keep signaling and discovery subscriptions batched per relay.
4. MUST publish announcements to the author's write relays and topic hints.
5. MUST publish signals to at least the source relay and fall back to other
   known relays.
6. MUST publish retractions with an `x` tag (infohash), a `k` tag of
   `k` = `30600`, and an `a` coordinate so `#x` and `#a` subscribers see them.
7. SHOULD implement NIP-65 read/write routing and NIP-11 identity discovery.
8. SHOULD implement exponential backoff for failed publications.
9. MUST use the Chord DSHT integration and identity/tier rules in §8 when
   operating as a ZION-compatible relay-directory client. An implementation
   without that integration is a standalone Nostr client, not a conforming
   globally routed ZION client.
10. MUST apply relay policy to all relay hints.

## 14. Examples

### 14.1 Relay list

```json
{
  "kind": 10002,
  "tags": [
    ["r", "wss://write.example", "write"],
    ["r", "wss://read.example", "read"]
  ],
  "content": ""
}
```

### 14.2 Signaling subscription

```json
["REQ", "<sub-id>", {"kinds": [21600], "#p": ["<own-pubkey>"]}]
```

### 14.3 Batched discovery subscription

```json
["REQ", "<sub-id>",
  {"kinds": [30600, 5], "#x": [
    "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64",
    "<another-infohash>"]}]
```

### 14.4 Publication

```json
["EVENT", {
  "kind": 30600,
  "pubkey": "<author>",
  "created_at": 1700000000,
  "tags": [
    ["d", "<identifier>"],
    ["x", "<identifier>", "sha256"]
  ],
  "content": "",
  "id": "<id>",
  "sig": "<sig>"
}]
```

## 16. Conformance test vectors

These vectors were computed with the ring code of the reference relay
(zion-relay `main`, `src/util/ring.c` and its SHA-256) and independently
recomputed in Python. All values agreed. Member labels `M0`–`M3` are the
secp256k1 generator multiplied by 1–4; `M4` is a small key chosen to test
ordering near zero.

### 16.1 Coordinates and ordering

```text
M0 79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
M1 c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5
M2 f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9
M3 e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13
M4 00000000000000000000000000000000000000000000000000000000000000ff
```

Sorted ascending by unsigned big-endian value, leading zero bytes preserved:
`M4, M0, M1, M3, M2`. Note that `M3` (`e4…`) sorts before `M2` (`f9…`), and
`M4` sorts first despite being numerically small.

NIP-11 node ID mapping: `self` = `M0` (upper or lower case hex, or its `npub`)
gives node ID `M0`. A document with no valid `self` but a valid `pubkey` gives
no DSHT node ID (ZIT-13 §2).

### 16.2 Clockwise distance mod `2^256`

`clockwise_distance(a, b) = (b - a) mod 2^256`

| From | To | Distance (hex) |
| --- | --- | --- |
| `M2` | `M4` | `06cf75fe6da73cefb6cbb07a0762add64ace37ba7c90664f79fe0eec431fca06` |
| `M4` | `M0` | `79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81699` |
| `ff…ff` | `00…00` | `00…01` (wraparound) |
| `00…00` | `ff…ff` | `ff…ff` |
| `M0` | `M0` | `00…00` |

An implementation that reduces modulo the secp256k1 group order produces
different distances for these inputs whenever the subtraction wraps.

### 16.3 Successor, owner, and `owner + R` holders

Five members `M0`–`M4`, ring order as above. Holders are listed owner first,
then clockwise.

| Key | Successor (owner) | Holders, `R = 3` | Holders, `R = 1` |
| --- | --- | --- | --- |
| `00…00` | `M4` | `M4 M0 M1 M3` | `M4 M0` |
| `00…00ff` | `M4` (key equals member) | `M4 M0 M1 M3` | `M4 M0` |
| `00…0100` | `M0` | `M0 M1 M3 M2` | `M0 M1` |
| `M0` | `M0` (key equals member) | `M0 M1 M3 M2` | `M0 M1` |
| `a0` followed by 62 zeros | `M1` | `M1 M3 M2 M4` | `M1 M3` |
| `M2` | `M2` | `M2 M4 M0 M1` | `M2 M4` |
| `ff…ff` | `M4` (wraparound) | `M4 M0 M1 M3` | `M4 M0` |

Edge cases: an empty member set has no successor. A singleton ring returns
its only member for every key and every `want`.

### 16.4 Latency tiers

| Measured RTT | Tier |
| --- | --- |
| 0 ms | 1 (`< 36 ms`) |
| 35 ms | 1 (`< 36 ms`) |
| 36 ms | 2 (`< 72 ms`) |
| 71 ms | 2 (`< 72 ms`) |
| 72 ms | 3 (`< 216 ms`) |
| 215 ms | 3 (`< 216 ms`) |
| 216 ms | Global |
| 1000 ms | Global |
| Unknown | Global |
| Older than 2 days | Global (treated as unknown) |

Widening lookup. Same five members, with tiers: `M0` tier 3, `M1` tier 1,
`M2` global, `M3` tier 2, `M4` not choosable. For key `a0…00` (and also for
`ff…ff`), asking for `want` distinct relays returns:

| `want` | Choice order |
| --- | --- |
| 1 | `M1` |
| 2 | `M1 M3` |
| 3 | `M1 M3 M0` |
| 4 | `M1 M3 M0 M2` |
| 5 | `M1 M3 M0 M2` |

Within a tier the walk goes clockwise from the key's successor; widening adds
only relays not yet chosen, and an unchoosable relay is skipped.

### 16.5 Shared JSON fixture

The vectors in §16.1–§16.4 are published as
[`docs/conformance/dsht-ring-vectors.json`](conformance/dsht-ring-vectors.json)
so that zion-relay (`ctest`) and ZION (`npm test`) check the same values. The
fixture uses zero-based tier numbers: `0` is `< 36 ms`, `1` is `< 72 ms`, `2`
is `< 216 ms`, and `3` is global fallback, matching the relay's `ring_tier`.
In `placements`, `replicas` is `R`, the number of additional clockwise
holders, so `holders` lists the owner plus `R` backups.

The `dsht_view` commitment of earlier drafts is no longer normative (ZIT-13
§4.1).

## 17. References

- ZIT-01: ZION Protocol Core.
- ZIT-03: WebRTC Signaling.
- ZIT-06: Discovery and Retraction.
- ZIT-13: Chord-DSHT Storage Ring, Placement, and Peer Federation.
- ZIT-14: Web of Trust Relay Admission and Vouching.
- NIP-01: Basic protocol flow description.
- NIP-11: Relay information document.
- NIP-42: Authentication of clients to relays.
- NIP-65: Relay list metadata.
- Chord: A Scalable Peer-to-peer Lookup Service for Internet Applications
  (Ring distance and successor selection,
  https://dspace.mit.edu/entities/publication/5ae198a3-2f6b-4e21-b90f-153b93b6ea67).
- Coral: Sloppy hashing and self-organizing clusters
  (https://www.cs.princeton.edu/~mfreed/docs/coral-iptps03.pdf).
- CoralCDN: Democratizing Content Distribution
  (https://www.usenix.org/legacy/events/nsdi04/tech/full_papers/freedman/freedman_html/index.html).
- EpiChord: Parallelizing the Chord lookup algorithm with reactive routing
  state management (https://doi.org/10.1016/j.comcom.2005.07.014).
- Pastry: Scalable, decentralized object location and routing for large-scale
  peer-to-peer systems (https://rowstron.github.io/PAST/pastry.pdf).
- NIP-11: Relay information document, `self` field
  (https://github.com/nostr-protocol/nips/blob/master/11.md).
