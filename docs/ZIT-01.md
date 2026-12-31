# ZIT-01 — ZION Protocol Core

| Field | Value |
| --- | --- |
| ZIT | 01 |
| Title | ZION Protocol Core |
| Status | Draft |
| Layer | Core |
| Requires | NIP-01, NIP-09 |
| Depends on | — |
| Supersedes | The placeholder `docs/ZIT-01.md` title |

## Abstract

ZION is a content-distribution protocol that uses Nostr relays as a discovery and
signaling plane and WebRTC data channels as a peer-to-peer data plane. Content is
addressed by a 32-byte SHA-256 identifier. Peers announce content in signed Nostr
events, negotiate a direct WebRTC connection through signed signaling events, and
exchange verified content pieces over a compact binary protocol called WIRE.

This document defines the protocol core: identities, event kinds, canonical
serialization, content identity, the connection lifecycle, validation rules, and
the obligations of clients and relays. Every other ZIT specification extends these
primitives and must not redefine them.

## Status of this document

This is a draft specification derived from the reference implementation in this
repository. It is normative for implementers who want to interoperate with ZION
clients and relays. Where the reference implementation makes a choice that is not
required for interoperability, this document labels it as a recommendation or an
implementation note.

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHOULD**,
**SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be interpreted
as described in RFC 2119.

## 1. Protocol stack

ZION is layered. A conforming implementation does not have to implement every
extension, but it must implement the core in this document and every extension it
claims to support.

```
+--------------------------------------------------------------+
| Application: files, media streaming, browser serving         |
+--------------------------------------------------------------+
| ZIT-05  Swarm and piece exchange                             |
+--------------------------------------------------------------+
| ZIT-04  WIRE binary data-channel protocol                    |
+--------------------------------------------------------------+
| ZIT-03  WebRTC signaling                                     |
+--------------------------------------------------------------+
| ZIT-01  Identities, events, content IDs, lifecycle           |
+--------------------------------------------------------------+
| NIP-01  Nostr relay protocol (WebSocket, REQ/EVENT/CLOSE)    |
+--------------------------------------------------------------+
```

### 1.1 Specification suite

| ZIT | Title | Layer | Depends on |
| --- | --- | --- | --- |
| 01 | ZION Protocol Core | Core | NIP-01, NIP-09 |
| 02 | Content Metadata and Magnet Links | Content | 01 |
| 03 | WebRTC Signaling | Control | 01 |
| 04 | WIRE Data-Channel Protocol | Transport | 01, 03 |
| 05 | Swarm and Piece Exchange | Data | 02, 04 |
| 06 | Discovery and Retraction | Control | 01 |
| 07 | Relay Routing and Publication | Control | 01, 06 |
| 08 | Optional Encryption and Browser Serving | Optional | 01, 04 |

ZIT-08 is optional and experimental. The other extensions are required for the
profiles that use their corresponding features.

## 2. Terminology

- **Node** or **client**: a ZION participant with a Nostr keypair. A node can seed,
  download, or both.
- **Seeder**: a node that holds a complete copy of a content identifier and
  advertises it.
- **Downloader**: a node that discovers a content identifier and requests pieces.
- **Relay**: a NIP-01 Nostr relay. A relay carries ZION control events. It is not a
  WIRE peer and does not carry content pieces in the core protocol.
- **Content identifier** or **info hash**: the 32-byte SHA-256 digest of the
  canonical bencoded `info` dictionary. It is written as 64 lowercase hexadecimal
  characters. The same value is called a **topic** when used as a discovery key.
- **File SHA-256**: the digest of one file's exact bytes, used as its Blossom
  blob identifier (ZIT-09). File bytes and torrent metadata are separate hash inputs.
- **Announcement**: a kind `30600` event that advertises that a node can serve a
  content identifier.
- **Session**: one connection attempt, identified by the event ID of its kind
  `21600` `connect` event.
- **Signal**: a kind `21600` event carrying an operation such as `offer`, `answer`,
  or `candidate`.
- **WIRE**: the binary framing and message protocol carried by an open WebRTC data
  channel.
- **Peer**: another node, identified by its 32-byte Nostr public key.

All protocol-level key, event, session, content, and peer identifiers are
lowercase hexadecimal. Implementations MAY accept uppercase hexadecimal or NIP-19
`npub`/`note` forms at their API boundary, but they MUST normalize to lowercase
hex before signing, comparing, or putting a value on the wire.

## 3. Identities and canonical encoding

### 3.1 Public keys

A node identity is a secp256k1 x-only public key encoded as 64 lowercase
hexadecimal characters. The corresponding secret key is held by the user or by a
NIP-07 signer.

A node MUST NOT sign ZION events with a key different from the key it advertises
as its peer identity. If a signer returns a different public key, the event MUST
be rejected and the client MUST NOT publish it.

### 3.2 Event IDs

ZION uses the NIP-01 event identity:

```text
id = SHA-256(UTF-8(JSON.stringify([
  0,
  pubkey,
  created_at,
  kind,
  tags,
  content
])))
```

`pubkey` and `id` are 64 lowercase hex characters. `sig` is a 128-character
lowercase hexadecimal BIP-340 Schnorr signature over the 32-byte event ID.
`created_at` is an integer count of seconds since the Unix epoch. `tags` is an
array of arrays of strings, and `content` is a string. There MUST be no
insignificant whitespace in the serialized form.

An implementation MUST verify both the event ID and the signature before acting
on an event. Events that fail verification MUST be discarded without a response.

### 3.3 Content identifiers

A content identifier is:

```text
info_hash = SHA-256(bencode(info_dictionary))
```

It is exactly 32 bytes and is serialized as 64 lowercase hex characters. The
bencoded `info` dictionary and the piece hashing rules are defined in ZIT-02.

> **BitTorrent interoperability warning.** ZION uses the `urn:256ih:` prefix in
> magnet links but the digest is SHA-256, not the 20-byte SHA-1 v1 BitTorrent
> info hash. ZION torrents are not drop-in BitTorrent v1 torrents.

### 3.4 Session identifiers

A session identifier is the event ID of the kind `21600` `connect` event that
started the session. Both peers MUST use that same value in the `e` tag of
`offer`, `answer`, and `candidate` events for the session. A `pong` uses the event
ID of the `ping` it answers.

## 4. Event kinds

ZION reserves three Nostr kinds:

| Kind | NIP-01 class | Purpose | Storage expectation |
| --- | --- | --- | --- |
| `30600` | Addressable (parameterized replaceable) | Content/service announcement | Relays SHOULD store the latest per `(pubkey, kind, d)` |
| `21600` | Ephemeral | Signaling operation | Relays SHOULD NOT store; live delivery only |
| `5` | Regular | NIP-09 retraction/deletion | Relays SHOULD store and forward |

A relay that serves ZION clients MUST accept these kinds and MUST index at least
the `d`, `x`, `p`, and `e` tags. A relay SHOULD index the `a` tag for NIP-09
retractions.

### 4.1 Kind 30600 — announcement

A kind `30600` event advertises that its author can serve a content identifier or
participate in a topic. It is addressable: the tuple `(pubkey, 30600, d)` names
one announcement. A newer announcement from the same author for the same `d`
replaces the older one.

Required tags:

| Tag | Count | Value |
| --- | --- | --- |
| `d` | exactly 1 | Author-scoped addressable handle; defaults to the infohash |
| `x` | exactly 1 | `["x", <64-lowercase-hex-infohash>, "sha256", <host-hint>?]` |

`d` MUST be non-empty and MUST uniquely identify one of this author's
announcement slots. The author MUST reuse the same `d` when replacing that
announcement, and MUST NOT announce the same `x[1]` under multiple `d`
values. If no distinct handle is given, `d` MUST be the infohash. A handle
MAY be mutable: the same author MAY republish the same `d` with a new `x[1]`
when the content behind the handle changes, and the newer event replaces the
older one for `(pubkey, 30600, d)`. If `d` is a 64-character lowercase
hexadecimal value, it MUST equal `x[1]` at the time of publication.
Otherwise, `d` is independent of the torrent identifier. The `x[1]` value is
the torrent's SHA-256 infohash and MUST be exactly 64 lowercase hexadecimal
characters. The third element of `x` MUST be the literal string `sha256`. A
fourth element MAY carry an untrusted host or source hint for display; it MUST
NOT affect identity or validation.

Optional tags, each at most once:

| Tag | Meaning | Encoding |
| --- | --- | --- |
| `m` | Media type or mode hint | Free-form string, e.g. `video/mp4` |
| `name` | Display name | UTF-8 string |
| `size` | Total content length in bytes | Decimal string |
| `plen` | Piece length in bytes | Decimal string |
| `relays` | Relay discovery hints; one tag with one or more URLs | Nostr WebSocket relay URLs |

The `relays` tag MAY appear at most once. If present, it MUST contain at least
one relay URL after the tag name. Each URL MUST be a valid `ws:` or `wss:` Nostr
relay URL. These are untrusted discovery hints and do not prove that the relay
stores the event or currently has peers. Clients SHOULD query the listed relays
in addition to their configured relays and MUST validate received events as
usual.

`content` is a free-form UTF-8 description and MAY be empty. It has no protocol
semantics.

Validation:

```text
valid_announcement(event, expected_identifier):
  event.kind == 30600
  verify_event(event) == true
  d_tags(event).length == 1
  announcement_key = d_tags(event)[0][1]
  announcement_key is a non-empty string
  x_tags(event).length == 1
  torrent_infohash = x_tags(event)[0][1]
  torrent_infohash matches /^[0-9a-f]{64}$/
  expected_identifier is absent or equals torrent_infohash
  x_tags(event)[0][2] == "sha256"
  if announcement_key matches /^[0-9a-f]{64}$/:
    announcement_key == torrent_infohash
  each of m, name, size, plen, relays appears at most once
  if relays is present, it has at least one valid ws/wss relay URL
```

`x` always carries the torrent's SHA-256 infohash and never a handle.
Clients discover content by filtering kind `30600` and kind `5` events on
`#x` with the torrent infohash, or on `#a` with the author-scoped
coordinate `30600:<author-pubkey>:<d>`
(ZIT-06 §1.1). They also use `d` for the author's addressable announcement
coordinate and replacement slot.

An announcement is a claim, not a proof of possession. A peer proves possession
by answering a topic-gated `connect` and by serving verifiable metadata and
pieces.

Example event (the signature and ID are a valid test vector; see §11):

```json
{
  "kind": 30600,
  "created_at": 1700000000,
  "tags": [
    ["d", "<uniue-id/handle>"],
    ["x", "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64", "sha256"],
    ["name", "hello.txt"],
    ["size", "17"],
    ["plen", "16384"]
  ],
  "content": "Hello from ZION",
  "pubkey": "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  "id": "9a934b3055591d019a5fce6828cf5a90b387a9570896af6121ed55c0c306ae08",
  "sig": "7bb61079057e2eed5e1e2b0fbf06c3fc96ab97e4d08822eb5404762d30bd9b23306c1d3378ad55c53f7725af843eab5e52e5568fbec482a11a47d983f8a81fad"
}
```

Addressable replacement: when multiple kind `30600` events share a `pubkey` and
`d` tag, the event with the greatest `created_at` wins. If `created_at` is equal,
implementations MUST use a deterministic tie-break; they SHOULD follow NIP-01 and
keep the lexicographically lowest event ID. A stale announcement MUST NOT revive
after a retraction with an equal or later `created_at` (see ZIT-06).

### 4.2 Kind 21600 — signaling envelope

Kind `21600` is an ephemeral signaling event. It carries exactly one operation in
an `op` tag and exactly one recipient in a `p` tag. The full operation set,
payloads, and state machine are defined in ZIT-03.

Common rules:

- `kind` MUST be `21600`.
- The event MUST verify.
- The sender (`pubkey`) MUST NOT be the local node.
- Exactly one `op` tag and exactly one `p` tag MUST be present.
- The `p` value MUST be the local node's 64-hex public key.
- `op` MUST be one of `ping`, `pong`, `connect`, `offer`, `answer`, `candidate`.
- Unknown operations MUST be ignored.
- A duplicate event ID received from multiple relays MUST be processed once.

Operation summary:

| `op` | Direction | `e` tag | `d` tag | `content` |
| --- | --- | --- | --- | --- |
| `ping` | requester → responder | forbidden | optional topic | empty |
| `pong` | responder → requester | ping event ID | forbidden | empty |
| `connect` | requester → responder | forbidden | optional topic | empty |
| `offer` | responder → requester | session ID | forbidden | JSON offer bundle |
| `answer` | requester → responder | session ID | forbidden | JSON answer bundle |
| `candidate` | either direction | session ID | forbidden | JSON ICE candidate |

A `d` topic, when present, MUST be exactly one tag whose value is 64 lowercase
hex. `ping` and `connect` are the only operations that may carry `d`.

### 4.3 Kind 5 — retraction

A kind `5` event is a NIP-09 deletion/retraction request. ZION uses it to say
that an announcement is no longer valid: the author no longer holds the content,
or the author is rejecting a dial for content it does not hold.

Required for a content retraction:

| Tag | Count | Value |
| --- | --- | --- |
| `a` | at least 1 | `30600:<author-pubkey>:<d>`, where `<d>` is the retracted announcement's `d` handle |
| `k` | 1 | `30600` |

Recommended:

| Tag | Meaning |
| --- | --- |
| `d` | The author's announcement `d` handle (not used for discovery) |
| `e` | The specific announcement event ID being retracted |
| `p` | The peer that triggered a rejection (advisory) |

For a ZION torrent retraction, exactly one `x` tag MUST also contain the
64-character lowercase torrent infohash and the literal `sha256` marker, and
and the `a` tag MUST name the retracted announcement's coordinate
`30600:<author-pubkey>:<d>`. The `e` tag SHOULD name the announcement event
ID when it is known. Torrent retractions are discovered by filtering kind `5`
events on `#x` or on `#a` (ZIT-06 §1.1).

`content` is a human-readable reason and MAY be empty. The event's `pubkey` MUST
equal the author public key inside every `a` coordinate. A kind `5` event that
tries to retract another author's announcement MUST be ignored.

Retraction semantics, including how receivers suppress future adverts, are
defined in ZIT-06.

## 5. Connection lifecycle

ZION has two planes: the relay control plane and the WebRTC data plane. The
lifecycle below is normative at the level of observable events and state
transitions. Exact WebRTC API calls are implementation details.

### 5.1 States

A peer record moves through these states:

| State | Meaning |
| --- | --- |
| `discovered` | A valid announcement or retraction has been received; no dial yet |
| `connecting` | A `connect` event has been published or accepted; no data channel yet |
| `signaling` | An offer/answer exchange is in progress |
| `connected` | The WebRTC data channel is open and WIRE is available |
| `transferring` | Pieces are being requested or served |
| `disconnected` | The transport closed or failed; a retry may be scheduled |
| `retracted` | The peer declared it no longer holds the identifier; do not redial |

`connecting` and `signaling` are often the same externally observed phase. A
client MAY collapse them internally.

### 5.2 Happy path

1. **Discover.** The downloader subscribes to kind `30600` and kind `5` events
   whose `x` infohash or `a` coordinate is one of its tracked identifiers. It
   validates each event and records the announcer as a source.
2. **Dial.** The downloader publishes a kind `21600` `connect` with
   `p = announcer` and, for content, `d = identifier`. The event ID becomes the
   session ID.
3. **Accept.** The announcer verifies the event and checks that it still holds
   the `d` identifier. If it does not, it publishes a kind `5` retraction and
   sends no offer. If it does, it creates a WebRTC offer and publishes a kind
   `21600` `offer` with `p = requester`, `e = session ID`, and a JSON offer
   bundle.
4. **Answer.** The requester applies the offer, creates an answer, and publishes
   a kind `21600` `answer` with `p = responder`, `e = session ID`, and a JSON
   answer bundle.
5. **Trickle.** Both sides publish `candidate` events as ICE candidates become
   available. Candidates that arrive before the remote description are buffered
   and applied later.
6. **Connect.** When the WebRTC data channel opens, both sides create a WIRE
   stream and exchange the `fullId` extension so each side learns which content
   identifier the channel is for.
7. **Exchange.** The downloader requests metadata if needed, then bitfields and
   pieces. Every piece is verified against the content metadata.
8. **Close.** Either side may close the data channel. A peer that no longer holds
   content SHOULD publish a retraction. A failed dial is retried with backoff.

### 5.3 Roles and glare

The peer that publishes `connect` is the **requester**. The peer that receives it
is the **responder**. The responder creates the offer; the requester creates the
answer.

Two peers can dial each other at the same time. ZION resolves this deterministically:

- If a node has an outgoing requester session in `connecting` state and receives
  a `connect` from the same peer:
  - if the local 64-hex public key is lexicographically smaller than the remote
    public key, the node keeps its outgoing session and ignores the incoming
    `connect`;
  - otherwise, the node cancels its outgoing dial and accepts the incoming
    `connect` as responder.
- Equal public keys are impossible for distinct peers and MUST be rejected.

This rule ensures exactly one WebRTC peer connection per peer pair.

### 5.4 Duplicate and stale handling

- A `connect` for a peer that already has an open data channel and an open WIRE
  stream SHOULD be ignored. If the `connect` carries a topic, the existing peer
  MAY be attached to that torrent if not already attached.
- A redundant `answer` for an already-connected peer MUST be ignored rather than
  applied to the live peer connection.
- A stale offer for a session that is no longer current MUST be ignored.
- A `connect` with a `d` topic that the responder does not hold MUST cause a
  kind `5` retraction (targeted with `p` when possible) and MUST NOT produce an
  offer.
- Signaling events received from multiple relays are deduplicated by event ID.

### 5.5 Timing

The following values are RECOMMENDED defaults. They are not protocol constants,
but implementations should document any deviation because it affects recovery
behavior.

| Timer | Default | Purpose |
| --- | --- | --- |
| Connect timeout | 6 s | Give up on a `connect` that produced no offer/answer |
| Reconnect backoff | 500 ms, doubling to 10 s | Avoid hammering a relay or peer |
| ICE gathering wait | 5 s | Proceed with available candidates |
| ICE disconnected grace | 2 s | Allow transient network blips to recover |
| Wire RTT probe | every 5 s | Measure liveness and latency |
| Black-hole silence | 15 s | Close a data channel that is open but dead |
| Candidate buffer | 50 per peer | Bound out-of-order trickle candidates |

## 6. Client requirements

A conforming ZION client:

1. MUST verify event IDs and signatures before using an event.
2. MUST match relay events against its local filters; a relay is not trusted to
   have applied the filter correctly.
3. MUST deduplicate events by event ID across relays.
4. MUST validate the `op`, `p`, `e`, and `d` tag cardinalities and values defined
   in this document and in ZIT-03.
5. MUST ignore events addressed to another public key.
6. MUST ignore its own events received back from a relay.
7. MUST honor valid kind `5` retractions from the announcement author and stop
   dialing that peer for that identifier.
8. MUST verify metadata against the content identifier before using it.
9. MUST verify every piece against its SHA-256 digest before storing or serving
   it.
10. MUST NOT announce content it cannot serve. A client SHOULD announce only
    after it has the complete content and has imported it into storage.
11. SHOULD publish announcements through its NIP-65 write relays and through
    relay hints for the topic.
12. SHOULD wait for a relay `OK` before treating an announcement as published.
    Ephemeral signals MAY proceed without waiting because an offer can arrive
    before the `OK`.
13. SHOULD handle relay `AUTH` challenges when the relay requires authentication.
14. MUST clean up stale announcements on shutdown or when the content is removed,
    using kind `5` retractions (ZIT-06).

## 7. Relay requirements

A relay does not need to understand WebRTC or WIRE. It needs to store and
dispatch the control events correctly.

A ZION-compatible relay:

1. MUST implement NIP-01 over WebSocket: `EVENT`, `REQ`, `CLOSE`, `EOSE`,
   `OK`, `CLOSED`, and `NOTICE` where applicable.
2. MUST accept kind `30600`, kind `21600`, and kind `5` events when they are
   otherwise valid.
3. MUST treat kind `30600` as parameterized replaceable and keep the latest event
   for each `(pubkey, kind, d)`. If it stores only one, it MUST replace on a newer
   `created_at` and use a deterministic tie-break.
4. SHOULD treat kind `21600` as ephemeral and SHOULD NOT store it. If a relay
   stores signals for a short time, it MUST NOT replay them as if they were new
   beyond a small TTL, because stale offers and candidates are useless and can
   interfere with current sessions.
5. MUST store and forward valid kind `5` retractions as regular events.
6. MUST index the `d`, `x`, `p`, and `e` tags so that filters such as
   `{"kinds":[30600,5],"#x":["<infohash>"]}` and
   `{"kinds":[21600],"#p":["<pubkey>"]}` work.
7. SHOULD index the `a` tag for retractions.
8. MUST NOT rewrite, re-sign, or reorder the fields of a signed event.
9. SHOULD send `EOSE` after stored events for a subscription.
10. SHOULD support at least eight concurrent subscriptions per connection.
    Subscription limits are relay policy, but a limit below four makes the
    batched discovery design impractical.

A relay MAY require NIP-42 authentication. In that case it MUST send an `AUTH`
challenge, and clients MUST be able to complete it before publishing or
subscribing if the relay requires authentication.

## 8. Error handling

| Condition | Required behavior |
| --- | --- |
| Event ID or signature invalid | Discard silently |
| Event addressed to another `p` | Discard |
| Unknown `op` | Discard |
| Wrong number of `op` or `p` tags | Discard |
| `connect`/`ping`/`pong` with non-empty content | Discard |
| `offer`/`answer`/`candidate` without exactly one valid `e` | Discard |
| `d` topic not 64 lowercase hex | Discard |
| `connect` for content the responder does not hold | Publish kind `5`, send no offer |
| Duplicate `connect` for an open peer | Ignore; optionally attach topic |
| Redundant `answer` for an open peer | Ignore |
| Offer for a session with the wrong role or peer | Discard |
| Answer for a session with the wrong role or peer | Discard |
| Candidate before remote description | Buffer, up to the per-peer limit |
| Metadata info hash mismatch | Discard metadata; do not attach torrent |
| Piece hash mismatch | Discard piece; do not mark it verified; re-request |
| Oversized WIRE frame | Close the data channel; do not allocate unbounded memory |
| Relay publish rejected | Surface the reason; retry with backoff if appropriate |
| Relay requires AUTH | Complete NIP-42 authentication, then retry |

Implementations MUST bound all queues, maps, and buffers that are driven by
remote input. Recommended bounds are given in the extension specifications.

## 9. Security and privacy considerations

### 9.1 What the relay learns

A relay sees the author and recipient public keys, the content identifier, the
WebRTC SDP and ICE candidates, and the timing of the session. SDP and candidates
can reveal IP addresses and network topology. The core protocol does not encrypt
signaling. A relay can therefore observe who is trying to reach whom, and can
correlate that with announced content.

### 9.2 What peers learn

A peer learns the other peer's public key, IP addresses exposed by ICE, and the
content identifiers it requests. Content itself is not confidential in the core
protocol. The optional encryption helpers in ZIT-08 are not a substitute for an
anonymity network and are not negotiated by the core.

### 9.3 Integrity

Content integrity is end-to-end: the info hash authenticates the metadata, and
each piece digest authenticates the piece. A malicious peer cannot substitute
different content without producing a different info hash and piece digests.
However, a malicious peer can withhold data, lie about its bitfield, or send
malformed messages. Implementations must validate and bound all input.

### 9.4 Availability and abuse

- A node SHOULD rate-limit inbound `connect`, `offer`, and `candidate` events per
  peer and per relay.
- A node SHOULD limit concurrent dials per topic and globally.
- A node SHOULD ignore unsolicited offers that do not correspond to a session it
  started or accepted.
- A node SHOULD NOT expose its real identity or IP address if it does not want to
  be linked to a content identifier.
- Relays SHOULD apply normal NIP-01 spam controls and SHOULD NOT treat a kind
  `30600` announcement as proof that the content exists.

### 9.5 Replay and equivocation

Event IDs and signatures make events tamper-evident, but they do not make them
fresh. A relay or peer can replay an old announcement or signal. Clients MUST
compare `created_at`, session IDs, and retraction state. A relay can also show
different views to different clients; clients that require stronger consistency
SHOULD use multiple relays and local policy.

## 10. Conformance profiles

### 10.1 Minimal relay

A minimal ZION relay implements NIP-01, accepts kinds `30600`, `21600`, and `5`,
stores `30600` with addressable replacement, does not store `21600`, and indexes
`d`, `p`, and `e`.

### 10.2 Discovery-only client

A discovery-only client verifies announcements and retractions, follows ZIT-06,
and does not open WebRTC connections. It can index and display content but cannot
transfer it.

### 10.3 Signaling client

A signaling client implements ZIT-01 and ZIT-03. It can establish a data channel
but does not implement WIRE or piece exchange.

### 10.4 Full peer

A full peer implements ZIT-01 through ZIT-05. It can seed, download, verify, and
serve content. It SHOULD implement ZIT-06 and ZIT-07 for discovery and relay
routing.

### 10.5 Browser-serving peer

A browser-serving peer additionally implements the optional profile in ZIT-08.

## 11. Test vectors

### 11.1 Announcement event

The event in §4.1 has canonical serialization:

```json
[0,"79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",1700000000,30600,[["d","12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64"],["x","12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64","sha256"],["name","hello.txt"],["size","17"],["plen","16384"]],"Hello from ZION"]
```

Its event ID is
`9a934b3055591d019a5fce6828cf5a90b387a9570896af6121ed55c0c306ae08`.
The signature in §4.1 verifies against that ID and public key. Schnorr signing
may be randomized, so a different valid signature for the same event is allowed;
the event ID must not change.

### 11.2 Content identifier

The content identifier used above is derived in ZIT-02 §10. It is
`12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64`.

### 11.3 WIRE frames

Handshake, full-ID extension, request, keep-alive, and metadata-request test
vectors are in ZIT-04 §11.

## 12. References

- NIP-01: Basic protocol flow description.
- NIP-09: Event deletion request.
- NIP-11: Relay information document.
- NIP-19: bech32-encoded entities.
- NIP-42: Authentication of clients to relays.
- NIP-65: Relay list metadata.
- ZIT-02: Content Metadata and Magnet Links.
- ZIT-03: WebRTC Signaling.
- ZIT-04: WIRE Data-Channel Protocol.
- ZIT-05: Swarm and Piece Exchange.
- ZIT-06: Discovery and Retraction.
- ZIT-07: Relay Routing and Publication.
- ZIT-08: Optional Encryption and Browser Serving.
