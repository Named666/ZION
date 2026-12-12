# ZIT-03 — WebRTC Signaling

| Field | Value |
| --- | --- |
| ZIT | 03 |
| Title | WebRTC Signaling |
| Status | Draft |
| Layer | Control |
| Requires | ZIT-01, NIP-01 |
| Depends on | ZIT-01 |
| Supersedes | — |

## Abstract

ZION establishes a direct WebRTC data channel between two Nostr identities. The
relay is used only to exchange signed signaling events: a `connect` request, an
SDP `offer`, an SDP `answer`, and trickled ICE `candidate`s. This document
defines the kind `21600` envelope, the six operations, the session state machine,
and the validation rules that prevent crosstalk between sessions.

## 1. Design

Signaling events are Nostr events of kind `21600`. They are ephemeral: a relay is
expected to deliver them to current subscribers, not to store them for later
replay. Each event is signed by its sender and addressed to exactly one recipient
with a `p` tag.

The event ID of the `connect` event is the session identifier. Both peers use it
in the `e` tag of every subsequent `offer`, `answer`, and `candidate` event. A
`pong` instead references the event ID of the `ping` it answers.

```
requester                          relay                          responder
    |                                |                                |
    |-- connect (p=responder) ------>|------------------------------->|
    |                                |                                |
    |<------------------------------|<-- offer (p=requester, e=session)
    |                                |                                |
    |-- answer (p=responder, e=session)------------------------------>|
    |                                |                                |
    |<---------- candidate (trickle) <-> candidate (trickle) -------->|
    |                                |                                |
    |<================ WebRTC data channel ==========================>|
```

## 2. Common envelope

Every signal is a kind `21600` event with exactly one `op` tag and exactly one
`p` tag.

| Field | Requirement |
| --- | --- |
| `kind` | Exactly `21600` |
| `pubkey` | Sender's 64-hex public key; not the local node |
| `p` | Exactly one tag; value is the recipient's 64-hex public key |
| `op` | Exactly one tag; one of `ping`, `pong`, `connect`, `offer`, `answer`, `candidate` |
| `e` | Zero or one tag, depending on `op` |
| `d` | Zero or one tag, depending on `op` |
| `content` | Empty or JSON, depending on `op` |
| `sig` | Valid BIP-340 signature over the event ID |

Validation order:

```text
on_signal(event):
  event.kind == 21600
  verify_event(event) == true
  event.pubkey != local_pubkey
  p_tags(event).length == 1
  p_tags(event)[0][1] == local_pubkey
  op_tags(event).length == 1
  op = op_tags(event)[0][1]
  op in {ping, pong, connect, offer, answer, candidate}

  if op in {ping, pong, connect}:
      event.content == ""
  if op in {connect, ping}:
      e_tags(event).length == 0
      d_tags(event).length in {0, 1}
      if d present: d is 64 lowercase hex
  else:
      e_tags(event).length == 1
      e is 64 lowercase hex
```

Additional role and session checks are defined per operation. Any failure MUST
cause the event to be discarded. A receiver SHOULD record the event ID and
ignore duplicates received from other relays.

## 3. Operations

### 3.1 `connect`

The requester asks the responder to open a WebRTC connection.

| Property | Value |
| --- | --- |
| Direction | Requester → responder |
| `p` | Responder public key |
| `d` | Optional content identifier / topic |
| `e` | Forbidden |
| `content` | Empty |

When a responder receives a `connect`:

1. Verify the envelope.
2. If `d` is present and the responder does not hold that content, publish a
   kind `5` retraction (ZIT-06) and do not create an offer.
3. If the peer already has an open data channel and WIRE stream, ignore the
   `connect`. If `d` is present, attach the existing peer to that torrent if
   needed.
4. Apply the glare rule in §6.3.
5. Create a responder session keyed by `event.id`.
6. Create the offer and publish it as in §3.4.

The requester installs a session keyed by the signed `connect` event ID before
or immediately after publishing. Because an offer can beat the relay's `OK`, the
session SHOULD be installed in the publish callback using the signed event ID.

### 3.2 `ping`

A relay-level reachability probe used when no data channel is open.

| Property | Value |
| --- | --- |
| Direction | Requester → responder |
| `p` | Responder public key |
| `d` | Optional topic; ignored by the receiver |
| `e` | Forbidden |
| `content` | Empty |

A receiver of `ping` SHOULD publish a `pong` addressed to the sender with
`e = ping event ID`. A `ping` MUST NOT be used as proof that the peer holds any
content.

### 3.3 `pong`

| Property | Value |
| --- | --- |
| Direction | Responder → requester |
| `p` | Requester public key |
| `e` | Event ID of the `ping` being answered |
| `d` | Forbidden |
| `content` | Empty |

A receiver SHOULD match the `pong` to a locally recorded outstanding `ping` and
compute RTT from the local send time. If no pending ping is known, the receiver
MAY fall back to `(now - created_at)` as a coarse estimate, but MUST NOT treat
the relay timestamp as authoritative.

`ping`/`pong` are not the WIRE RTT probe defined in ZIT-04. They are the
fallback when a data channel is not yet open.

### 3.4 `offer`

The responder sends its SDP offer.

| Property | Value |
| --- | --- |
| Direction | Responder → requester |
| `p` | Requester public key |
| `e` | Session ID (the `connect` event ID) |
| `d` | Forbidden |
| `content` | JSON offer bundle |

Offer bundle:

```json
{
  "from": "<sender 64-hex public key>",
  "signal": "<base64url(JSON SDP)>",
  "candidates": [],
  "bool": true,
  "label": "nostr"
}
```

| Field | Requirement |
| --- | --- |
| `from` | Sender's 64-hex public key. MUST be hex, not `npub`, so candidate routing uses the same key |
| `signal` | Base64url of the UTF-8 JSON of an `RTCSessionDescription`-shaped object |
| `candidates` | Array of ICE candidate objects; MAY be empty when trickling |
| `bool` | `true` for an offer; reserved for compatibility |
| `label` | Data-channel label; default `nostr` |

The requester MUST verify that the `e` tag names a current session, that the
session role is `requester`, and that the sender is the session peer. It then
applies the offer, creates an answer, and publishes it.

### 3.5 `answer`

The requester sends its SDP answer.

| Property | Value |
| --- | --- |
| Direction | Requester → responder |
| `p` | Responder public key |
| `e` | Session ID |
| `d` | Forbidden |
| `content` | JSON answer bundle |

Answer bundle:

```json
{
  "from": "<sender 64-hex public key>",
  "signal": "<base64url(JSON SDP)>",
  "candidates": [],
  "bool": false,
  "label": "nostr"
}
```

The responder MUST verify that the `e` tag names a current session, that the
session role is `responder`, and that the sender is the session peer. A
redundant answer for a peer that already has an open data channel MUST be
ignored; applying it to a live peer connection can tear down a healthy channel.

### 3.6 `candidate`

Either side trickles an ICE candidate.

| Property | Value |
| --- | --- |
| Direction | Either direction |
| `p` | Recipient public key |
| `e` | Session ID |
| `d` | Forbidden |
| `content` | JSON ICE candidate object |

Candidate content SHOULD be an `RTCIceCandidateInit`-shaped object:

```json
{
  "candidate": "candidate:1 1 UDP 2122260223 192.0.2.10 54321 typ host",
  "sdpMid": "0",
  "sdpMLineIndex": 0,
  "usernameFragment": "abcd"
}
```

A receiver MUST ignore a candidate that lacks a non-empty `candidate` string.
The reference implementation also accepts a JSON string for legacy senders, but
new implementations SHOULD send an object. A candidate received before the
remote description exists MUST be buffered and applied after the remote
description is set, up to a bounded queue (RECOMMENDED: 50 candidates per peer).
Duplicate candidates SHOULD be ignored.

## 4. Payload encoding

### 4.1 Base64url SDP

`signal` is the base64url encoding of the UTF-8 JSON serialization of:

```json
{
  "type": "offer",
  "sdp": "v=0\r\n..."
}
```

The encoding uses the URL-safe alphabet (`-` and `_` instead of `+` and `/`)
and omits `=` padding. A decoder MUST accept both padded and unpadded input and
both standard and URL-safe alphabets where possible.

Example: the JSON

```json
{"type":"offer","sdp":"v=0\r\n"}
```

encodes to:

```text
eyJ0eXBlIjoib2ZmZXIiLCJzZHAiOiJ2PTBcclxuIn0
```

### 4.2 `bool` and `label`

`bool` is `true` on an offer and `false` on an answer. It is a convenience flag;
receivers MUST determine the role from the `op` tag and their local session
state, not from `bool`.

`label` is the WebRTC data-channel label. ZION uses one peer connection per peer
pair and normally one data channel labeled `nostr`. Implementations MAY use
another label if both sides agree, but the label MUST be carried in both the
offer and answer bundles so the receiver can find the corresponding channel.

### 4.3 Multiple data channels

The core profile creates one data channel per peer. A WebRTC peer connection can
carry multiple labeled channels, but ZION treats the peer connection as one
transport. A second channel with a different label is outside this
specification.

## 5. Session state

### 5.1 Requester

```text
idle
  -> publish connect
  -> connecting (session installed, 6 s deadline)
  -> receive offer (role requester, sender matches)
  -> apply remote offer, create answer, publish answer
  -> awaiting ICE / data channel
  -> connected
  -> transfer
```

### 5.2 Responder

```text
idle
  -> receive connect (valid, content held, no glare loss)
  -> connecting (session keyed by connect event ID)
  -> create offer, publish offer
  -> receive answer (role responder, sender matches)
  -> apply remote answer
  -> awaiting ICE / data channel
  -> connected
  -> transfer
```

### 5.3 Session record

A session record SHOULD contain at least:

| Field | Meaning |
| --- | --- |
| `sessionId` | `connect` event ID |
| `peerNpub` | Remote 64-hex public key |
| `role` | `requester` or `responder` |
| `state` | `connecting`, `connected`, or `disconnected` |
| `topic` | Optional `d` identifier |
| `request` | The signed `connect` event, for retransmission |
| `answered` | Whether an offer has been consumed |
| `sent` | Relays to which the `connect` has already been sent |

A node MUST keep at most one current session per peer. A new session replaces a
stale one only after the old session is either connected or explicitly
cancelled.

### 5.4 Session lookup and role checks

For `offer`, `answer`, and `candidate`, the `e` tag MUST name a session whose
`peerNpub` is the event sender and whose ID is the peer's current session. In
addition:

- an `offer` is valid only for a `requester` session;
- an `answer` is valid only for a `responder` session;
- a `candidate` is valid for either role.

A `pong` is validated against the `e` tag's pending `ping`, not against a
WebRTC session.

## 6. Concurrency and glare

### 6.1 Duplicate signals

The same event can arrive from several relays. A node MUST process each event ID
at most once. The reference implementation keeps a bounded seen-set of 1024
event IDs; implementations SHOULD use a bounded cache or a time window.

### 6.2 Duplicate connects

A `connect` for a peer that is already connected and has an open WIRE stream
MUST NOT start a second WebRTC connection. If it carries a topic, the existing
peer MAY be attached to that torrent if it is not already attached.

### 6.3 Simultaneous dial (glare)

If both peers publish `connect` at the same time, exactly one session must
survive:

- Let `me` and `peer` be the 64-hex public keys.
- If the node already has an outgoing requester session in `connecting` state
  for `peer`:
  - if `me < peer` lexicographically, keep the outgoing session and ignore the
    incoming `connect`;
  - otherwise, cancel the outgoing dial and accept the incoming `connect` as
    responder.
- If there is no outgoing requester session, accept the incoming `connect`.
- A node MUST NOT accept two sessions for the same peer.

The comparison is on lowercase hexadecimal strings, which is equivalent to
comparing the 32-byte public keys lexicographically.

### 6.4 Candidate ordering

ICE candidates can arrive before the remote description, before the peer
connection exists, or out of order. A node MUST buffer candidates for a peer
until the remote description is available, then flush them in arrival order.
Candidates received after the session is closed MUST be discarded.

### 6.5 Teardown

When the peer connection reports `failed` or `closed`, or the data channel
closes:

1. Remove the session and peer-session index.
2. Close and discard the peer connection and all its data channels.
3. Cancel pending candidates.
4. Mark the peer `disconnected`.
5. Schedule a reconnect with backoff if the peer is still a valid source for a
   tracked identifier.

A transient `disconnected` state SHOULD be given a grace period (RECOMMENDED:
2 seconds) before teardown, because ICE can recover from a network blip.

## 7. Relay routing for signals

Signals are published only to relays where the recipient is likely to be
subscribed. A node SHOULD use, in order:

1. The relay on which the triggering `connect` or `offer` arrived.
2. Relays that carried the peer's announcement for the current topic.
3. The peer's NIP-65 read relays, if known.
4. The node's own configured relays as a fallback.

At most four destinations are RECOMMENDED per signal. The `connect` MAY be
extended to additional relays while the session is still connecting; it SHOULD
NOT be re-sent after an answer is received.

A relay that carries signals only needs to match `{"kinds":[21600],"#p":[me]}`
and deliver the event. It does not need to parse SDP.

## 8. Timers and limits

| Parameter | Recommended value | Notes |
| --- | --- | --- |
| Connect timeout | 6 s | Requester gives up if no offer/answer/data channel |
| ICE gather wait | 5 s | Proceed with candidates gathered so far |
| Disconnected grace | 2 s | Allow transient ICE recovery |
| Candidate buffer | 50 per peer | Bound out-of-order candidates |
| Seen-event cache | 1024 IDs | Bound duplicate suppression |
| Sessions per peer | 1 | Reject or replace stale sessions |
| Signal destinations | 4 relays | Avoid relay fan-out amplification |

These values are recommendations, not wire constants. A peer must tolerate a
peer that uses different timers.

## 9. Security and privacy

- **SDP and candidates are public to the relay.** They contain ICE credentials,
  IP addresses, and possibly hostnames. A relay can log them. The core protocol
  does not encrypt signaling.
- **IP address disclosure.** WebRTC candidates can reveal a peer's public and
  private addresses. Users who need network privacy should use a VPN, a TURN
  relay, or an anonymity layer; ZION does not provide one.
- **Unsolicited offers.** A node SHOULD ignore an offer that does not match a
  session it created or accepted. Otherwise an attacker can consume resources.
- **Resource exhaustion.** Creating a peer connection and gathering ICE is
  expensive. Bound concurrent sessions, inbound signals per peer, and candidate
  queues.
- **Replay.** Signed signals are not fresh. The session ID, role, and peer checks
  prevent most replay, but a relay can replay an old `connect`. Clients SHOULD
  ignore connects for peers that are already connected and SHOULD apply
  rate limits.
- **Spoofed `from`.** The `from` field is inside signed content, but the
  authoritative sender is the event `pubkey`. Receivers MUST use `pubkey` for
  identity and MAY reject a bundle whose `from` differs.
- **Downgrade.** The core has no encryption negotiation. A peer that expects
  encrypted signaling must not assume it from the presence of ZIT-08 helpers.

## 10. Conformance

A conforming signaling implementation:

1. MUST implement all six operations and the envelope validation in §2.
2. MUST key sessions by the `connect` event ID and enforce the role checks in
   §5.4.
3. MUST implement the glare rule in §6.3.
4. MUST deduplicate events and buffer out-of-order candidates.
5. MUST ignore redundant answers for an open connection.
6. MUST bound sessions, candidate queues, and seen-event caches.
7. SHOULD prefer the relay on which a connect/offer arrived for the reply.
8. SHOULD implement the WIRE handshake and full-ID exchange once the data
   channel opens (ZIT-04).

## 11. Test vectors

### 11.1 Base64url SDP

Input JSON:

```json
{"type":"offer","sdp":"v=0\r\n"}
```

Output:

```text
eyJ0eXBlIjoib2ZmZXIiLCJzZHAiOiJ2PTBcclxuIn0
```

Decoding the output MUST reproduce the exact UTF-8 JSON, including the literal
`\r\n` escape sequence in the `sdp` field.

### 11.2 Candidate object

```json
{
  "candidate": "candidate:1 1 UDP 2122260223 192.0.2.10 54321 typ host",
  "sdpMid": "0",
  "sdpMLineIndex": 0
}
```

### 11.3 Envelope example

```json
{
  "kind": 21600,
  "pubkey": "<requester 64-hex>",
  "created_at": 1700000001,
  "tags": [
    ["p", "<responder 64-hex>"],
    ["op", "connect"],
    ["d", "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64"]
  ],
  "content": "",
  "id": "<computed>",
  "sig": "<computed>"
}
```

The event ID is the session ID used by the resulting offer, answer, and
candidate events.

## 12. References

- ZIT-01: ZION Protocol Core.
- ZIT-04: WIRE Data-Channel Protocol.
- ZIT-06: Discovery and Retraction.
- ZIT-07: Relay Routing and Publication.
- RFC 8445: Interactive Connectivity Establishment (ICE).
- RFC 8829: JavaScript Session Establishment Protocol (JSEP).
- W3C WebRTC 1.0: Real-Time Communication Between Browsers.
