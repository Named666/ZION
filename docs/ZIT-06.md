# ZIT-06 — Discovery and Retraction

| Field | Value |
| --- | --- |
| ZIT | 06 |
| Title | Discovery and Retraction |
| Status | Draft |
| Layer | Control |
| Requires | ZIT-01, NIP-09 |
| Depends on | ZIT-01 |
| Supersedes | — |

## Abstract

ZION peers find each other through signed kind `30600` announcements and stop
dialing through kind `5` retractions. This document defines the announcement
lifecycle, the discovery subscription, the dial queue, the retraction event, and
the rules that keep stale announcements from causing endless failed connections.

## 1. Announcement event

A kind `30600` event says that its author can serve a content identifier. The
core requirements are in ZIT-01 §4.1; this section defines the discovery
semantics.

Required tags:

```json
["d", "<addressable handle, defaulting to the infohash>"]
["x", "<64-lowercase-hex torrent infohash>", "sha256"]
```

`d` MUST be a non-empty handle for the author's replaceable announcement
slot. It defaults to the infohash when no distinct handle is given. The
author MUST reuse it for replacements of that slot and MUST NOT announce the
same `x[1]` under multiple `d` values. A handle MAY be republished with a new
`x[1]` (§1.1). If `d` is a 64-character lowercase hexadecimal value, it MUST
equal `x[1]` at the time of publication.

The `x[1]` value is the torrent's SHA-256 infohash and MUST be exactly 64
lowercase hexadecimal characters. `x[2]` MUST be the literal string `sha256`.
An optional `x[3]` MAY carry an untrusted host or source hint for display; it
MUST NOT affect identity, validation, or dialing.

For a torrent, this identifier is the ZIT-02 `info_hash`. A file's SHA-256
belongs in its per-file Blossom URI when the announcement includes a ZIT-09
mapping.

Optional tags, each at most once:

```json
["m", "<media type>"]
["name", "<display name>"]
["size", "<decimal total bytes>"]
["plen", "<decimal piece length>"]
```

`content` is a free-form description and MAY be empty.

For content discovery, clients identify the torrent with the `x[1]` infohash
or the announcement with its author-scoped `a` coordinate (§1.1). The `d` value also identifies
the author's addressable replacement slot.

Implementations MUST use the infohash, not the announcement key, in a
kind `21600` `connect` `d` tag.

An announcement is a signed claim. It does not prove that the author still has
the content, that the content is complete, or that the author will answer a
dial. Those facts are established by the signaling and piece exchange.

## 1.1 Content-addressing contract

ZION uses one content-addressing contract on kind `30600` announcements and
kind `5` retractions. ZIT-01, ZIT-02, ZIT-07, ZIT-11, and ZIT-12 use the same
contract.

| Name | Value | Role |
| --- | --- | --- |
| `x` | The immutable 64-character lowercase hex SHA-256 torrent infohash, with the `sha256` marker | Content identity. `#x` is content-addressed lookup by exact infohash |
| `d` | The author's mutable handle for the announcement. Defaults to `x` when no distinct handle is given | Addressable replacement slot `(pubkey, 30600, d)` |
| `a` | The canonical coordinate `30600:<author-pubkey>:<d>` | Author-scoped handle identity. `#a` is handle lookup and names the slot a retraction removes |

Rules:

1. `x[1]` MUST be the SHA-256 infohash. It MUST NOT carry a handle or any
   other value.
2. `d` MUST be non-empty. If the publisher gives no distinct handle, `d` MUST
   be `x[1]`. If `d` is 64 lowercase hex characters, it MUST equal `x[1]`.
3. A handle is author-scoped and MAY be mutable: the same author MAY
   republish the same `d` with a new `x[1]` when the content behind the
   handle changes. The newer event replaces the older one for
   `(pubkey, 30600, d)` under the usual addressable replacement rules (§7).
   An author MUST NOT announce the same `x[1]` under more than one `d`.
   Different authors MAY use the same `d`; their `a` coordinates differ.
4. Lookup uses `#x` or `#a`:
   - **By infohash (`#x`).** Finds announcements of that exact torrent from
     any author, and their retractions.
   - **By handle (`#a`).** Finds the announcements of one author under one
     handle, and their retractions, with
     `"#a": ["30600:<author-pubkey>:<handle>"]`. Because the coordinate
     includes the author, handles never collide across authors.
   - A client MUST NOT rely on a bare `#d` filter for handle lookup. `#d`
     matches every author's announcements with that `d`.
   - A client MAY subscribe with both filters in one `REQ`.
5. A torrent retraction is a NIP-09 deletion request (kind `5`). NIP-09
   defines `e` tags (event IDs) and `a` tags (addressable coordinates), and
   says deletion requests SHOULD include a `k` tag for the kind. A torrent
   retraction MUST carry:
   - `["a", "30600:<author>:<announcement d>"]`, so `#a` subscribers
     receive it and the retracted slot is named;
   - `["x", "<infohash>", "sha256"]`, so `#x` subscribers receive it;
   - `["k", "30600"]`.
   It SHOULD carry `["e", "<announcement event id>"]` when the event ID is
   known. A `d` tag is not needed and MUST NOT be relied on for discovery.
   When `d` is the infohash, the coordinate ends in the infohash, but `x` is
   still present.
6. Kind `21600` `connect` messages keep the infohash in their `d` topic. That
   `d` is a signaling topic, not an announcement handle.

## 2. Announcing content

### 2.1 Preconditions

A node SHOULD announce a content identifier only when:

1. It has the complete content and has imported it into local storage.
2. It knows the metadata and can compute the info hash.
3. It is prepared to answer topic-gated `connect` requests and serve the
   metadata and pieces.

A node that only wants to discover peers, not seed, SHOULD use a discovery-only
mode and MUST NOT publish an announcement.

### 2.2 Announcement flow

```text
announce(identifier, options):
  1. Start or reuse a discovery subscription for identifier.
  2. Build the 30600 template with d, x, optional m/name/size/plen.
  3. Sign it with the node's identity.
  4. Publish to the node's write relays and the topic's relay hints.
  5. Record the signed event as the current own announcement for identifier.
  6. Keep the content attached to the torrent registry so the node can answer.
```

The reference implementation fills `name`, `size`, and `plen` from the tracked
torrent when available and allows options to override them. `description`
becomes `content`.

If the node already has a live torrent for the identifier, announcing again
SHOULD reuse the existing torrent and piece storage rather than construct a new
one.

### 2.3 Own-announcement tracking

A node SHOULD subscribe to its own announcements:

```json
{"kinds": [30600], "authors": ["<own pubkey>"]}
```

This serves two purposes:

1. It recovers announcements that survived an abrupt shutdown and were replayed
   by a relay.
2. It allows the node to compare relay state with its local torrent registry and
   retract stale announcements.

A later own announcement replaces an earlier one for the same `d` value. The
reference implementation compares `created_at`, then event ID. Implementations
SHOULD use the NIP-01 deterministic rule (latest `created_at`, then lowest event
ID) consistently with discovery.

### 2.4 Stale-announcement cleanup

After the own-announcement subscription reaches `EOSE`:

1. For each own announcement whose identifier is not in the local torrent
   registry, publish a kind `5` retraction with the exact announcement event ID
   when known.
2. Do not repeat a retraction for a coordinate already retracted in this
   session.
3. Do not retract content the node never announced.

This is the recovery path for a browser tab that closed without a clean
shutdown: the advert remains on the relay, the next session sees it, and the
next session retracts it if it no longer has the content.

### 2.5 Removing or stopping

When content is removed, the node MUST:

1. Stop serving it.
2. Close its discovery subscription for that identifier.
3. Remove it from the local torrent registry.
4. Publish a kind `5` retraction referencing the announcement coordinate and,
   when known, the specific event ID.
5. Mark the coordinate retracted locally so a replay does not re-dial or
   re-announce it.

A downloader that never published an announcement has nothing to retract and
SHOULD simply stop tracking the identifier.

## 3. Discovery

### 3.1 Subscription

To discover peers by infohash, a node subscribes with:

```json
{
  "kinds": [30600, 5],
  "#x": ["<64-character torrent infohash>", "..."]
}
```

To discover announcements and retractions by handle, a node subscribes with
the author's coordinate:

```json
{
  "kinds": [30600, 5],
  "#a": ["30600:<author-pubkey>:<handle>", "..."]
}
```

A node MAY send both filters in one `REQ`. Because every torrent announcement
is named by its coordinate `30600:<pubkey>:<d>` and every torrent retraction
carries both that `a` coordinate and `x` (§1.1), either subscription receives
both kinds.

The subscription is batched per relay: one discovery subscription can carry many
identifiers. A node SHOULD register the subscription before publishing an
announcement, because a relay can replay stored adverts immediately and
ephemeral replies are not replayed after `EOSE`.

The node MAY also subscribe to kind `10002` relay-list events for authors it
cares about (ZIT-07).

### 3.2 Event processing

For each event received:

```text
receive(event, relay):
  verify_event(event)
  event.pubkey != own_pubkey
  identifier = x_tag[1]            (the torrent infohash)
  lookup_key = identifier for an #x subscription,
               "30600:" + event.pubkey + ":" + d_tag(event) for kind 30600,
               an a_tag value for kind 5, on an #a subscription
  lookup_key is in the tracked set for this subscription
  identifier is a valid 64-lowercase-hex infohash

  if event.kind == 5:
      announcement_key = d_tag(event) or third_component(a_tag)
      if not (a_tag == "30600:" + event.pubkey + ":" + announcement_key
              or e_tag matches a previously seen 30600 from event.pubkey
                 whose x tag is identifier):
          ignore
      record retraction for (event.pubkey, identifier)
      remove sources, waiting, and active dials for that peer
      cancel any current dial
      stop processing this event

  if event.kind == 30600:
      x_tag[1] == identifier
      x_tag[2] == "sha256"
      d_tag(event) is non-empty
      if a retraction from this peer for this identifier has
         created_at >= event.created_at:
          ignore
      if an older 30600 from this peer is already current:
          ignore unless this event is newer
      record peer as a source for identifier on this relay
      emit a local discovered-peer notification
      if autoConnect:
          attach if already connected, else enqueue a dial
```

Implementation note (commit `9c6ad7a`, non-normative). The reference client
diverges from §1.1 and §3.1:

- It subscribes with `{kinds: [30600], "#x": hashes}` and
  `{kinds: [5], "#d": hashes}`. It never subscribes to announcements by `#d`,
  so it cannot do handle lookup.
- Its kind `5` retractions (`unannounce`, `_sendRejection`) carry `d` set to
  the infohash and an `a` coordinate ending in the infohash, but no `x` tag.
  A subscriber filtering kind `5` by `#x` does not receive them. A retraction
  of an announcement whose `d` is a handle names the infohash in `a` and `d`,
  not the handle.
- It keys a kind `30600` event by its `x` tag with the `sha256` marker,
  requires a non-empty `d`, and ignores the event if `d` is 64 lowercase hex
  characters and differs from `x[1]`. That check matches §1.1.
- It accepts a retraction if the `a` tag is `30600:<peer>:<infohash>`, or if
  an `e` tag names the peer's latest recorded event and that event is a kind
  `30600`. Retractions are recorded under the infohash.
- `createAnnouncement` always writes `d` equal to the infohash, so it cannot
  publish a distinct handle.

The reference implementation also keeps the latest event per peer, so a
retraction suppresses older adverts and a newer advert revives the peer. A node
SHOULD apply a clock-skew policy and ignore events whose `created_at` is far in
the future.

### 3.3 Event ordering

- A kind `5` with `created_at` earlier than the current announcement does not
  suppress a newer announcement.
- A kind `30600` with `created_at` earlier than the current retraction is
  ignored.
- For two kind `30600` events from the same author and identifier, the latest
  `created_at` wins. Ties SHOULD follow NIP-01 (lowest event ID).
- Multiple relays may deliver the same event; deduplicate by event ID.

### 3.4 Relay sources

A peer can be announced on several relays. The node SHOULD record which relay
delivered the announcement and use it as a preferred signaling destination. A
later announcement from the same peer on another relay may add a source.

## 4. Dialing

### 4.1 Queue

For each tracked identifier, maintain a set of discovered peers and a bounded
dial queue.

RECOMMENDED defaults:

| Limit | Value |
| --- | --- |
| Concurrent dials per topic | 4 |
| Concurrent dials globally | implementation policy |
| Connect timeout | 6 s |
| Reconnect backoff | 500 ms, doubling to 10 s |
| Tracked authors per topic | 8 |
| Relay hints per topic | 4–8 |

When a peer is discovered:

1. If already connected, attach the torrent and do not dial.
2. If already connecting, do not dial again.
3. If the peer has retracted this identifier, do not dial.
4. Otherwise enqueue the peer. The queue starts up to four dials per topic and
   feeds the next peer when a dial completes or fails.

### 4.2 Topic-gated connect

A content dial MUST include the identifier in the `d` tag of the `connect`
event. The responder uses this to reject stale adverts for content it no longer
holds. A dial without `d` is a generic peer connection and is outside the
content-discovery profile.

The dialer stores the topic with the peer so reconnect attempts carry the same
`d` value. Without this, a responder's content gate cannot reject a stale
advert on retry.

### 4.3 Failure and retraction

If a dial fails or times out, the node SHOULD retry with exponential backoff. If
the responder publishes a kind `5` retraction for the identifier, the node MUST
stop retrying that peer for that content. A retraction is stronger evidence than
a timeout: the peer explicitly says it does not hold the content.

## 5. Retraction event

A retraction is a kind `5` event with:

```json
{
  "kind": 5,
  "tags": [
    ["a", "30600:<author-pubkey>:<announcement-d-value>"],
    ["d", "<announcement-d-value>"],
    ["x", "<64-lowercase-hex-torrent-infohash>", "sha256"],
    ["k", "30600"],
    ["e", "<announcement-event-id>"],
    ["p", "<target-peer-pubkey>"]
  ],
  "content": "<reason>"
}
```

Requirements:

- `a` MUST be present and MUST name the author's own announcement coordinate.
- The event `pubkey` MUST equal the author public key inside `a`.
- `k` MUST be `30600`.
- For a torrent retraction, `x` MUST contain the retracted torrent's infohash
  and the literal `sha256` marker. It is required for discovery subscriptions
  that filter on `#x`. Together with `a`, it lets both `#x` and `#a`
  subscribers receive the retraction (§1.1).
- `d` MAY echo the author's announcement `d` value. It is not used for
  discovery. It is not the torrent infohash unless the announcement used the
  infohash as its `d` value.
- `e` is OPTIONAL. When present, it SHOULD be the event ID of the announcement
  being retracted.
- `p` is OPTIONAL and advisory. It names the peer that triggered a rejection.
  It does not grant that peer any special authority.
- `content` is a human-readable reason and MAY be empty.

A retraction with only `d` and no `a` or `e` is not sufficient to retract a
specific announcement. A receiver SHOULD require `a`, or an `e` that matches a
previously seen announcement from the same author.

## 6. Retraction handling

### 6.1 Receiver

On a valid torrent retraction:

1. Extract the torrent infohash from `x[1]` and the announcement key from the
   third component of `a`.
2. Verify that the author is the announcement author. For `a`, the pubkey inside
   the coordinate must equal `event.pubkey`. When matching `e`, the referenced
   event must be a previously seen kind `30600` from the same author with the
   same `d` and `x[1]`.
3. Record `(peer, identifier)` in a retracted set.
4. Remove the peer from the topic's sources.
5. Remove the peer from the waiting and active dial sets.
6. Cancel an in-flight dial for that peer and identifier.
7. Suppress any announcement for that peer and identifier with `created_at`
   less than or equal to the retraction's `created_at`.
8. Allow a later announcement with a greater `created_at` to revive the peer.

A retraction does not necessarily tear down an already-open data channel. The
peer may still be serving other content on the same channel. The node SHOULD
stop requesting the retracted identifier and SHOULD verify any in-flight pieces
normally.

### 6.2 Rejection of a dial

When a responder receives a `connect` with a torrent-infohash `d` topic it
does not hold:

1. It MUST NOT create an offer.
2. It SHOULD publish a kind `5` retraction with `a` naming its own coordinate
   for the announcement, `x` for discovery, `k = 30600`, and `p = requester`.
3. If it has a stale announcement for that identifier, it SHOULD retract it so
   other peers stop dialing too.
4. It MUST remember that the peer was rejected for this identifier so a repeated
   connect is not answered.

This is the lazy cleanup path for a stale advert: the first peer that dials
proves the advert is stale, and the responder retracts it.

### 6.3 Idempotence

A node SHOULD avoid publishing the same retraction repeatedly. It MAY track:

- the set of coordinates it has retracted in this session;
- the exact announcement event IDs it has retracted;
- the peers from which it has already seen a retraction.

A repeated retraction is harmless to correctness but wastes relay bandwidth.

## 7. Addressable replacement and races

Kind `30600` is addressable. Relays and clients must agree on which event is
current for `(author, kind, d)`.

Recommended rules:

1. The event with the greatest `created_at` is current.
2. If `created_at` is equal, use the lexicographically lowest event ID, as in
   NIP-01.
3. A retraction with `created_at >= current.created_at` suppresses the current
   announcement.
4. A new announcement with `created_at > retraction.created_at` revives the
   coordinate.
5. A retraction with `created_at < current.created_at` does not suppress a newer
   announcement.

The reference implementation has slightly different local tie-breaks in
different code paths. Implementations should normalize to one deterministic rule
and should not rely on relay ordering to resolve ties.

## 8. Relay behavior

A ZION-compatible relay:

1. MUST store kind `30600` as parameterized replaceable, keeping the latest event
   per `(pubkey, kind, d)`.
2. MUST store kind `5` as a regular event and make it available to `#x`
   subscribers.
3. SHOULD delete or hide the referenced announcement when a valid kind `5` from
   the same author is accepted. NIP-09 permits this, but clients MUST NOT rely on
   it: they must honor kind `5` even if the relay keeps the old event.
4. MUST index `d`, `x`, and `p` tags. SHOULD index `a` and `e` tags.
5. SHOULD deliver retractions to live subscribers even if the relay does not
   implement deletion.
6. SHOULD preserve the original signed event and not synthesize retractions.

A relay that does not store kind `5` cannot support discovery after the fact;
clients will still honor retractions they see live, but stale adverts may
persist. The discovery design therefore tolerates relays with different
retention policies, at the cost of occasional stale dials.

## 9. Limits and resource bounds

RECOMMENDED bounds:

| Structure | Bound |
| --- | --- |
| Tracked topics | application policy |
| Relay hints per topic | 4–8 |
| Authors watched per topic | 8 |
| Concurrent dials per topic | 4 |
| Seen signaling events | 1024 IDs |
| Incoming relay sources per peer | 512 |
| Retracted peers per topic | bounded by peer count |

A node MUST bound the number of topics, peers, authors, and relay hints it
tracks. A malicious relay can replay many announcements; without bounds, the
dial queue and WebRTC machinery can be exhausted.

## 10. Security and privacy

- **False announcements.** Anyone can announce any hash. An announcement is not
  proof of possession. Dial and verify metadata/pieces before trusting a peer.
- **Retraction authority.** Only the announcement author can retract it. A kind
  `5` that names another author's coordinate MUST be ignored.
- **Retraction spam.** A peer can retract its own content at any time. This is
  not a protocol attack; it is the peer's own availability decision. Rate-limit
  inbound retractions to avoid processing storms.
- **Stale adverts.** A relay can replay an old announcement after the author
  stopped seeding. The topic-gated `connect` and kind `5` rejection path exist to
  stop the resulting dial loop.
- **Interest disclosure.** A discovery subscription reveals which content
  identifiers a client is interested in to every relay it uses. Users who need
  privacy should use separate identities/relays or an anonymity layer.
- **Relay hints.** Magnet relay hints are untrusted. Sanitize them (ZIT-02) and
  never let them override local relay policy or reach private network addresses.
- **Eclipse.** A set of malicious relays or peers can hide honest announcements.
  Use multiple relays and do not treat one relay's view as authoritative.

## 11. Conformance

A conforming discovery implementation:

1. MUST validate kind `30600` and kind `5` events as defined here and in
   ZIT-01.
2. MUST support discovery by `#x` for tracked torrent infohashes, and SHOULD
   support discovery by `#a` for tracked author-handle coordinates.
3. MUST deduplicate events and apply the ordering rules in §3.3 and §7.
4. MUST dial with the identifier in the `d` tag.
5. MUST stop dialing a peer that published a valid retraction for the
   identifier.
6. MUST publish a retraction when it stops serving an announced identifier.
7. SHOULD subscribe to its own announcements and retract stale ones after
   `EOSE`.
8. SHOULD use bounded dial queues and retraction sets.
9. SHOULD prefer the relay that delivered an announcement for the reply.

## 12. Examples

### 12.1 Announcement

```json
{
  "kind": 30600,
  "tags": [
    ["d", "hello.txt"],
    ["x", "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64", "sha256"],
    ["name", "hello.txt"],
    ["size", "17"],
    ["plen", "16384"]
  ],
  "content": "Hello from ZION"
}
```

### 12.2 Retraction

```json
{
  "kind": 5,
  "tags": [
    ["a", "30600:<author-pubkey>:hello.txt"],
    ["d", "hello.txt"],
    ["x", "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64", "sha256"],
    ["k", "30600"],
    ["p", "<requester-pubkey>"]
  ],
  "content": "No longer hold this torrent"
}
```

### 12.3 Discovery filters

By infohash:

```json
{"kinds": [30600, 5], "#x": ["12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64"]}
```

By handle:

```json
{"kinds": [30600, 5], "#a": ["30600:<author-pubkey>:hello.txt"]}
```

## 13. References

- ZIT-01: ZION Protocol Core.
- ZIT-02: Content Metadata and Magnet Links.
- ZIT-03: WebRTC Signaling.
- ZIT-07: Relay Routing and Publication.
- NIP-01: Basic protocol flow description.
- NIP-09: Event deletion request.
