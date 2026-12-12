# ZIT-07 — Relay Routing and Publication

| Field | Value |
| --- | --- |
| ZIT | 07 |
| Title | Relay Routing and Publication |
| Status | Draft |
| Layer | Control |
| Requires | ZIT-01, ZIT-06 |
| Depends on | ZIT-01, ZIT-06, NIP-01, NIP-11, NIP-42, NIP-65 |
| Supersedes | — |

## Abstract

ZION uses ordinary Nostr relays. This document defines how a client chooses
relays, which subscriptions it keeps open, how it publishes announcements,
signals, and retractions, and how it can use NIP-11 relay identities and
NIP-65 relay lists to route events. It also defines an optional latency-aware,
Chord-shaped relay selection heuristic. The relay does not forward events
between relays; all routing is local client policy.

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
implementation uses a 3-second timeout for NIP-11 fetches.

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

```json
{"kinds": [30600, 5], "#d": ["<identifier>", "..."]}
```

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

Because discovery subscriptions filter on `#d`, every retraction MUST carry the
identifier in a `d` tag (ZIT-06).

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

## 8. Optional Chord-shaped relay selection

ZION can use relay identities to choose a small set of publication targets. This
is a local heuristic; relays do not forward events to one another.

### 8.1 Ring identity

A relay's ring identity is its NIP-11 `self`/`pubkey` interpreted as a 32-byte
unsigned integer. A client computes the clockwise distance from a target public
key to a relay identity modulo the secp256k1 curve order:

```text
distance(a, b) = (a - b) mod curve_order
```

The reference implementation uses the secp256k1 curve order
`0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141`,
not `2^256`. Implementations that want to match its selection must use the same
modulus.

### 8.2 Latency groups

Relays and peers can be grouped by measured latency:

| Group | Latency |
| --- | --- |
| 1 | `< 36 ms` |
| 2 | `>= 36 ms` and `< 72 ms` |
| 3 | `>= 72 ms` or unknown |

Groups are a preference hint, not a hard partition. A client can still use a
group-3 relay when no better relay is available.

### 8.3 Selection

To select `p` relays for a target public key:

1. Build a list of relays with a valid NIP-11 identity.
2. Sort by ring identity bytes.
3. Find the first relay whose identity is greater than or equal to the target,
   wrapping to the smallest if none.
4. Take the successor and up to `p - 1` predecessors.
5. If no relay has an identity, fall back to the configured relay set.

The reference implementation uses `p = 1` for publication. It fetches NIP-11
documents with a 3-second timeout and ignores relays without an identity for
this purpose. The result is a deterministic, latency-aware subset, not a
consensus or a guarantee that the relay stores the event.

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
5. Deliver `5` events to `#d` and `#a` subscribers.
6. Support `#d`, `#p`, and `#e` filters.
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
6. MUST publish retractions with a `d` tag so `#d` subscribers see them.
7. SHOULD implement NIP-65 read/write routing and NIP-11 identity discovery.
8. SHOULD implement exponential backoff for failed publications.
9. MAY implement the Chord-shaped selection in §8.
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
["REQ", "<sub-id>", {
  "kinds": [30600, 5],
  "#d": [
    "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64",
    "<another-identifier>"
  ]
}]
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

## 15. References

- ZIT-01: ZION Protocol Core.
- ZIT-03: WebRTC Signaling.
- ZIT-06: Discovery and Retraction.
- NIP-01: Basic protocol flow description.
- NIP-11: Relay information document.
- NIP-42: Authentication of clients to relays.
- NIP-65: Relay list metadata.
- Chord: A Scalable Peer-to-peer Lookup Service for Internet Applications
  (Ring distance and successor selection).
