# ZIT-04 — WIRE Data-Channel Protocol

| Field | Value |
| --- | --- |
| ZIT | 04 |
| Title | WIRE Data-Channel Protocol |
| Status | Draft |
| Layer | Transport |
| Requires | ZIT-01, ZIT-03 |
| Depends on | ZIT-01, ZIT-03 |
| Supersedes | — |

## Abstract

WIRE is the binary protocol carried by an open WebRTC data channel. It provides
a compact framing layer, the standard BitTorrent message IDs, a custom full-ID
exchange that binds a peer-scoped channel to one or more content identifiers, a
BEP-9-style metadata exchange, and a data-channel RTT probe. WIRE does not
provide encryption or peer authentication; those come from the Nostr signaling
layer and, optionally, ZIT-08.

## 1. Transport

WIRE runs over a reliable, ordered WebRTC data channel. The channel MUST be
opened in binary mode. The reference implementation sets
`dc.binaryType = "arraybuffer"` and sends `Uint8Array` frames.

The default data-channel label is `nostr` (ZIT-03). A peer connection may carry
multiple labeled channels, but ZION binds one WIRE stream to the peer connection
and uses the label only to locate the channel.

WIRE is peer-scoped, not torrent-scoped. One data channel can serve several
content identifiers. The `fullId` extension tells the receiver which torrent a
stream of piece messages belongs to.

## 2. Bootstrap

When the data channel opens, both peers create a WIRE stream and immediately
send a `fullId` extension (EXT message with extension ID 1). The initial
handshake fields are:

- `info_hash`: 32 zero bytes, because the channel is not yet bound to a torrent;
- `peer_id`: the local peer's 32-byte public key.

A peer MAY also send the 92-byte WIRE handshake described in §3 before the
`fullId`. The reference implementation defines the handshake but initiates the
current data path with `fullId` directly. A receiver MUST accept either order:

1. optional 92-byte handshake, then messages;
2. messages starting immediately, with `fullId` as the first EXT message.

A receiver detects a handshake only when the first byte is a plausible protocol
length and the following bytes decode to the exact protocol string. Otherwise it
treats the bytes as a normal framed message. Once a handshake has been parsed,
the receiver MUST NOT attempt to parse another handshake on that stream.

## 3. Handshake

The handshake is a fixed 92-byte record modeled on the BitTorrent handshake but
with 32-byte identifiers:

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 1 | `pstrlen` = `19` (`0x13`) |
| 1 | 19 | Protocol string `WIRE Protocol`, NUL-padded to 19 bytes |
| 20 | 8 | Reserved bytes |
| 28 | 32 | `info_hash` |
| 60 | 32 | `peer_id` |
| 92 | — | End of handshake |

Reserved bytes are all zero except byte index 5, bit `0x10`, which advertises
BEP-10 extension-protocol support. This is the same reserved-bit convention used
by common BitTorrent implementations.

`info_hash` and `peer_id` are 32 bytes each. The reference implementation always
uses 32 bytes; it rejects a `Wire` construction whose IDs are not exactly 32
bytes.

A handshake is optional in the current ZION data path. Its main value is
compatibility with implementations that expect a BitTorrent-shaped opening and
a place to advertise extension support.

## 4. Framing

After the optional handshake, every message is:

```text
+----------------------+----------+-------------------+
| length: uint32 BE    | id: u8   | payload: bytes    |
+----------------------+----------+-------------------+
```

- `length` counts the ID byte plus the payload. It does not count itself.
- `length = 0` is a keep-alive and has no ID or payload.
- A message with `length >= 1` has exactly one ID byte and `length - 1` payload
  bytes.
- All integers in payloads are unsigned big-endian.
- A frame may be split across multiple data-channel messages or coalesced with
  the next frame. A receiver MUST reassemble a byte stream and parse complete
  frames only.

A receiver MUST bound the frame length before allocating memory. The
RECOMMENDED maximum is 4 MiB (`4 * 1024 * 1024`) per frame, configurable by the
implementation. A frame larger than the configured maximum MUST cause the
receiver to close the data channel rather than allocate unbounded memory. A
sender MUST NOT request or send a piece whose block exceeds the negotiated or
configured maximum.

## 5. Message IDs

| ID | Name | Payload |
| --- | --- | --- |
| 0 | `CHOKE` | none |
| 1 | `UNCHOKE` | none |
| 2 | `INTERESTED` | none |
| 3 | `NOT_INTERESTED` | none |
| 4 | `HAVE` | `index: uint32` |
| 5 | `BITFIELD` | bitfield bytes |
| 6 | `REQUEST` | `index: uint32`, `begin: uint32`, `length: uint32` |
| 7 | `PIECE` | `index: uint32`, `begin: uint32`, `block: bytes` |
| 8 | `CANCEL` | `index: uint32`, `begin: uint32`, `length: uint32` |
| 9 | `PORT` | `port: uint16` (legacy; ignored by ZION) |
| 20 | `EXT` | `extId: u8`, extension payload |

Unknown message IDs MUST be ignored. A malformed payload for a known ID SHOULD
be ignored rather than closing the stream, unless the framing itself is invalid.

### 5.1 Choke and interest

- `CHOKE` means the sender will not serve piece requests until it sends
  `UNCHOKE`.
- `UNCHOKE` means the sender is willing to serve requests.
- `INTERESTED` means the sender wants pieces from the receiver.
- `NOT_INTERESTED` means it does not.

A peer starts choked by default. A downloader MUST NOT send `REQUEST` to a peer
that has not unchoked it. ZION's reference policy unchokes any interested peer
that has pieces to serve; tit-for-tat choking is not required by the core.

### 5.2 `HAVE`

`HAVE` announces that the sender now has the piece at `index`. It is sent after
a piece is verified and stored. The index MUST be less than the torrent's
`total_pieces`.

### 5.3 `BITFIELD`

A bitfield has `ceil(total_pieces / 8)` bytes. Bit 0 (piece index 0) is the most
significant bit of byte 0:

```text
piece 0 -> byte 0, mask 0x80
piece 1 -> byte 0, mask 0x40
...
piece 7 -> byte 0, mask 0x01
piece 8 -> byte 1, mask 0x80
```

Spare bits in the last byte MUST be zero when sending and MUST be ignored when
receiving. Example: a torrent with three pieces where the sender has pieces 0
and 2 has bitfield byte `0xa0` (`10100000`).

A bitfield is advisory. A receiver MUST NOT assume a peer still has a piece
later; a peer may drop content or fail. It MUST verify every received piece.

### 5.4 `REQUEST`

A request asks for `length` bytes starting at `begin` within piece `index`.
`begin + length` MUST NOT exceed the piece's actual length. The reference
implementation requests a whole piece as one block (`begin = 0`,
`length = piece_size`), but a receiver MUST support arbitrary in-piece ranges so
that other implementations can use smaller blocks.

### 5.5 `PIECE`

`PIECE` carries the requested block. The receiver assembles blocks by `begin`
offset. When the assembled buffer reaches the piece's expected length, the
receiver verifies the SHA-256 digest before marking the piece complete (ZIT-05).
A `PIECE` for an unknown or unrequested piece MAY be ignored.

### 5.6 `CANCEL`

`CANCEL` tells the sender to stop serving a request, typically because another
peer delivered the piece or the selection was cancelled. A sender SHOULD honor
it when possible. A receiver of a late `PIECE` after `CANCEL` MUST still verify
it before deciding whether to store it.

## 6. Extension protocol

An EXT message has the form:

```text
id = 20
payload[0] = extId
payload[1..] = extension payload
```

| extId | Name | Required | Purpose |
| --- | --- | --- | --- |
| 0 | BEP-10 handshake | optional | JSON capability map |
| 1 | fullId | yes | Bind a content identifier to this channel |
| 2 | ut_metadata | yes for metadata exchange | BEP-9 metadata request/data/reject |
| 3 | ping | optional | Data-channel RTT probe |
| 4 | pong | optional | RTT reply |

Unknown extension IDs MUST be ignored. An implementation MUST NOT assume a peer
supports an optional extension unless it has seen evidence (for example a
BEP-10 handshake or a successful use of the extension).

### 6.1 `fullId` (extId 1)

Payload:

```text
+--------+--------+----------------+----------------+
| 0x01   | 0x20   | info_hash (32) | peer_id (32)   |
+--------+--------+----------------+----------------+
```

The first byte is the extension ID. The second byte is the info-hash length,
which MUST be `32` in this version. The remaining 64 bytes are the info hash and
the sender's 32-byte peer ID.

The peer ID SHOULD be the sender's 32-byte Nostr public key. A receiver MAY
compare it with the signaling identity, but it MUST NOT treat it as
authentication: the data channel's authority comes from the Nostr signaling
session, not from this field.

A sender SHOULD send `fullId` when the channel opens and again when it attaches a
new torrent to the channel. A receiver that has a matching torrent MUST attach
the peer to it. If no torrent is known, the receiver MAY ignore the message or
remember it briefly; the reference implementation forwards it to all tracked
torrents, and the matching torrent attaches.

### 6.2 `ut_metadata` (extId 2)

ZION uses a single-piece subset of BEP-9. All dictionaries are bencoded and
concatenated after the 1-byte extension ID; metadata data messages append the
raw metadata bytes after the dictionary.

Request:

```text
[0x02] bencode({"msg_type": 0, "piece": 0})
```

Data:

```text
[0x02] bencode({"msg_type": 1, "piece": 0, "total_size": N}) <raw metadata bytes>
```

Reject:

```text
[0x02] bencode({"msg_type": 2, "piece": 0})
```

Rules:

- `piece` MUST be `0`. The reference implementation only supports a metadata
  blob that fits in one message. Multi-piece metadata is reserved for a future
  extension.
- `total_size` is advisory. The receiver MUST use the actual length of the bytes
  appended after the bencoded dictionary and MUST bound it (RECOMMENDED: 4 MiB).
- The data is the full bencoded outer metadata dictionary from ZIT-02. The
  receiver MUST decode it, recompute SHA-256 of the canonical bencoded `info`
  dictionary, and reject the metadata if the digest differs from the requested
  torrent identifier.
- A peer that does not have metadata for the requested torrent SHOULD send a
  reject rather than silence.
- A receiver MUST NOT use `total_size` to allocate an unbounded buffer.

### 6.3 `ping` and `pong` (extId 3 and 4)

Payload:

```text
[0x03 or 0x04] timestamp: float64 BE (milliseconds since epoch)
```

`ping` asks for an RTT sample. `pong` is the reply. The timestamp is an IEEE-754
double in big-endian byte order, carrying the sender's `Date.now()` value. It is
informational; a receiver MAY ignore it and compute RTT from its own pending
send time.

A receiver of `ping` SHOULD reply with `pong`. A receiver of `pong` SHOULD match
it to the oldest outstanding ping for that peer and update the smoothed RTT. The
reference implementation sends a wire ping every five seconds on connected peers.

### 6.4 BEP-10 handshake (extId 0)

An EXT message with `extId = 0` carries a UTF-8 JSON object after the extension
ID. It is optional. ZION does not require any keys. Implementations MAY use it to
advertise support for `ut_metadata`, `fullId`, or RTT probing, but MUST NOT
require it before accepting those messages.

## 7. Keep-alive and liveness

A keep-alive is a four-byte zero frame:

```text
00 00 00 00
```

A peer SHOULD send a keep-alive if it has not sent any WIRE message for 110–120
seconds. A receiver MUST accept keep-alives at any time and MUST NOT treat them
as a request for data.

Data-channel `readyState === "open"` does not prove the path is alive: an
asymmetric ICE failure can leave the channel open while no data flows. ZION
therefore uses the extId 3/4 RTT probe every five seconds and closes a channel
that has produced no pong and no other wire activity for 15 seconds. The exact
timer is implementation policy, but a liveness mechanism is REQUIRED for robust
operation.

## 8. Error handling

| Condition | Behavior |
| --- | --- |
| Invalid optional handshake | Fall back to framed-message parsing |
| `length` exceeds local maximum | Close the data channel |
| `length = 0` | Keep-alive; no payload |
| Unknown message ID | Ignore the message |
| Known ID with malformed payload | Ignore the message; do not crash |
| `BITFIELD` with wrong byte length | Ignore, or mark peer as unknown |
| `REQUEST` outside piece bounds | Ignore; do not read out of bounds |
| `PIECE` with wrong index/begin | Ignore or discard after verification |
| `fullId` with non-32 hash length | Ignore |
| `fullId` for an unknown torrent | Ignore or remember briefly |
| `ut_metadata` piece other than 0 | Send reject |
| `ut_metadata` data exceeds cap | Drop metadata; optionally close |
| Decrypted piece fails authentication | Discard piece |

WIRE errors SHOULD NOT tear down a healthy data channel unless they indicate a
framing desynchronization or an unbounded resource attack.

## 9. Security

- **No transport authentication.** WIRE has no handshake authentication. A
  relay or network attacker cannot forge the Nostr signaling events, but any
  peer that completes signaling can send arbitrary WIRE frames. Treat all WIRE
  data as untrusted.
- **No confidentiality.** Piece blocks and metadata are plaintext. ZIT-08
  describes optional encryption, but it is not negotiated by the core.
- **Resource bounds.** The 4-byte length field can claim up to 4 GiB. Always
  check a configurable maximum before allocating. Bound metadata size, piece
  count, bitfield length, and outstanding requests.
- **Metadata trust.** A metadata blob is only as trustworthy as the info-hash
  check. Never decode and use metadata before verifying it.
- **Peer-ID spoofing.** The `peer_id` field is not authenticated by WIRE. Use the
  Nostr session identity for authorization.
- **Keep-alive black holes.** An open data channel can be dead. Use the RTT
  probe and a silence watchdog.

## 10. Conformance

A conforming WIRE implementation:

1. MUST implement the framing in §4 and all message IDs in §5.
2. MUST implement the `fullId` extension and bind matching torrents.
3. MUST implement the single-piece `ut_metadata` exchange.
4. MUST send and accept keep-alives.
5. MUST bound frame, metadata, and bitfield sizes.
6. SHOULD implement the optional 92-byte handshake and accept either bootstrap
   order.
7. SHOULD implement extId 3/4 RTT probing and a liveness watchdog.
8. MAY implement the BEP-10 JSON handshake.

## 11. Test vectors

### 11.1 Handshake

Using info hash
`12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64` and
peer ID
`79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798`, the
92-byte handshake is:

```text
13574952452050726f746f636f6c000000000000000000000010000012ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc6479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
```

Breaking it down: `13` is `pstrlen`; the next 19 bytes are `WIRE Protocol` plus
six NUL padding bytes; the next 8 bytes are reserved with byte 5 equal to
`0x10`; the next 32 bytes are the info hash; the final 32 bytes are the peer ID.

### 11.2 `fullId` payload and frame

Extension payload:

```text
012012ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc6479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
```

Complete frame (length `0x43` = 67, message ID `0x14` = 20):

```text
0000004314012012ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc6479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
```

### 11.3 `REQUEST` frame

Request piece 0, begin 0, length 16384:

```text
0000000d06000000000000000000004000
```

The length field is 13: one ID byte plus 12 payload bytes. `06` is `REQUEST`,
followed by three big-endian uint32 values: `0`, `0`, `16384` (`0x4000`).

### 11.4 Keep-alive

```text
00000000
```

### 11.5 Metadata request frame

Request metadata piece 0:

```text
0000001b140264383a6d73675f74797065693065353a706965636569306565
```

The length field is 27. `14` is `EXT`, `02` is `ut_metadata`, and the remaining
bytes are the bencoded dictionary `d8:msg_typei0e5:piecei0ee`.

### 11.6 Bitfield

Three pieces, pieces 0 and 2 present:

```text
a0
```

## 12. References

- ZIT-01: ZION Protocol Core.
- ZIT-02: Content Metadata and Magnet Links.
- ZIT-03: WebRTC Signaling.
- ZIT-05: Swarm and Piece Exchange.
- BEP-3: The BitTorrent protocol specification.
- BEP-9: Extension for Peers to Send Metadata Files.
- BEP-10: Extension Protocol.
