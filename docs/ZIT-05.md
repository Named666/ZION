# ZIT-05 — Swarm and Piece Exchange

| Field | Value |
| --- | --- |
| ZIT | 05 |
| Title | Swarm and Piece Exchange |
| Status | Draft |
| Layer | Data |
| Requires | ZIT-02, ZIT-04 |
| Depends on | ZIT-01, ZIT-02, ZIT-03, ZIT-04 |
| Supersedes | — |

## Abstract

This document defines how ZION peers use WIRE to acquire metadata, advertise
pieces, request blocks, verify content, and complete a download. It covers the
peer record, the bitfield and interest handshake, request scheduling, endgame
mode, selection, cancellation, and failure recovery. It does not define the
metadata format (ZIT-02) or the framing (ZIT-04).

## 1. Torrent state

A torrent is identified by its 32-byte info hash. A peer may know the hash
without knowing the metadata; in that state it cannot request pieces because it
does not know the piece length or piece digests.

The local torrent record SHOULD contain:

| Field | Meaning |
| --- | --- |
| `info_hash` | 64-hex ZIT-02 torrent metadata identifier |
| `metadata` | Raw bencoded metadata, once known |
| `piece_length` | Bytes per piece from metadata |
| `total_pieces` | `ceil(total_length / piece_length)` |
| `piece_hashes` | One 32-byte SHA-256 digest per piece |
| `bitfield` | Local verified-piece bitmap |
| `piece_store` | Verified piece bytes |
| `peers` | Attached peer records |
| `selections` | Ranges the user wants |
| `inflight` | Requests awaiting a block |
| `done` | Whether all selected files are complete |

A peer record SHOULD contain:

| Field | Meaning |
| --- | --- |
| `peerId` | Remote 64-hex public key |
| `wire` | WIRE stream |
| `choked` | Whether the remote peer has choked us |
| `sentInterested` | Whether we have sent `INTERESTED` |
| `remoteBitfield` | Pieces the peer claims to have |
| `pendingPieces` | Piece indices with an outstanding request |
| `latency` | Estimated RTT in milliseconds |
| `announced` | Whether we have sent `fullId` for the current torrent |
| `requestedMetadata` | Whether we have requested metadata |
| `sentMetadata` | Whether we have sent our metadata |

## 2. Peer attachment

A peer is attached to a torrent only after a `fullId` extension names that
torrent's info hash (ZIT-04 §6.1). A node MAY attach a peer at the DHT level
before that, but it MUST NOT treat WIRE piece messages as belonging to the
torrent until the hash matches.

On attachment, a peer that has metadata SHOULD:

1. Send `fullId` for the torrent if not already sent.
2. Send `UNCHOKE` if it is willing to serve.
3. Send its `BITFIELD` and any subsequent `HAVE` messages.

A peer that does not have metadata and wants the torrent SHOULD send a metadata
request for piece 0. It SHOULD NOT send piece requests until metadata is known.

## 3. Metadata acquisition

If `metadataReady` is false:

1. Send an `ut_metadata` request for piece 0 (ZIT-04 §6.2).
2. If the peer has metadata, it responds with a data message containing the full
   outer metadata dictionary.
3. The receiver decodes the metadata, recomputes the info hash, and rejects it if
   the hash does not match.
4. On success, derive piece length, total pieces, piece hashes, file layout, and
   initialize the local bitfield.
5. Apply any bitfields that arrived before metadata was ready.
6. Send the local bitfield to peers, evaluate interest, and start requesting.

A peer that already has metadata SHOULD answer a request immediately. A peer
that does not have metadata SHOULD send a reject. The receiver MUST bound the
metadata size (RECOMMENDED: 4 MiB) and the number of files and pieces it will
allocate.

The reference implementation requests metadata piece 0 and treats the appended
bytes as the complete outer metadata. Multi-piece metadata is reserved for a
future extension.

## 4. Bitfield and availability

A peer advertises its verified pieces with `BITFIELD` and incremental `HAVE`
messages. A receiver:

- MUST validate that a bitfield byte length is `ceil(total_pieces / 8)` or ignore
  it.
- MUST ignore bits beyond `total_pieces - 1`.
- MUST treat the bitfield as advisory; a peer may fail to serve a piece it
  advertised.
- SHOULD store a bitfield received before metadata and apply it after metadata
  arrives.

The local node sends `HAVE index` after it verifies and stores a piece. It
SHOULD also send a `BITFIELD` when a peer attaches or when metadata becomes
ready. It MUST NOT advertise a piece it has not verified.

## 5. Interest and choking

A peer starts choked. The downloader sends `INTERESTED` when it lacks at least
one piece the peer may have. It sends `NOT_INTERESTED` when it has no missing
selected pieces.

Rules:

- A downloader MUST NOT send `REQUEST` to a choked peer.
- A seeder SHOULD `UNCHOKE` a peer that is interested and has pieces to serve.
- A downloader SHOULD re-send `INTERESTED` if it is still interested and still
  choked, because the first `INTERESTED` may have been sent before the seeder
  attached the torrent.
- `INTERESTED` and `NOT_INTERESTED` are idempotent; repeated messages are
  allowed.
- A peer MAY choke a peer at any time. Outstanding requests may be cancelled or
  allowed to finish; the downloader must not rely on them.

ZION's reference policy is optimistic: it unchokes any interested peer with
pieces. Tit-for-tat and upload-slot management are allowed but not required.

## 6. Requests

A request is `REQUEST(index, begin, length)` (ZIT-04 §5.4). The reference
implementation requests a whole piece as one block:

```text
index  = piece index
begin  = 0
length = piece size (last piece may be shorter)
```

A conforming implementation MUST support arbitrary `begin` and `length` within
the piece so that another implementation can use smaller blocks.

### 6.1 Ordering

A downloader SHOULD schedule pieces in this order:

1. Pieces in a critical/streaming range.
2. Pieces ahead of the current playback position.
3. Pieces closest to the playback position.
4. Rarer pieces, to avoid a piece becoming a bottleneck.
5. Remaining pieces.

The reference implementation combines playback distance and rarity into a score
with weights `PLAYBACK_WEIGHT = 0.72` and `RARITY_WEIGHT = 0.36`, then sorts by
"ahead of playback" first and distance second. These weights are implementation
policy, not wire constants.

### 6.2 Concurrency

RECOMMENDED defaults:

| Limit | Value |
| --- | --- |
| Outstanding requests per peer | 6 |
| Outstanding requests globally | 16 |
| Request timeout | 5 s |
| Pump rate limit | 100 ms |
| Data-channel backpressure threshold | 64 KiB buffered |

A downloader MUST bound outstanding requests. It SHOULD prefer peers with lower
estimated latency and fewer pending requests. It SHOULD avoid sending more data
when the underlying data channel's `bufferedAmount` exceeds its threshold.

### 6.3 Selection

A torrent can have multiple selected ranges, including per-file selections and
streaming selections. A piece is requestable only if it is missing and inside at
least one selected range. If no file is selected, the downloader must not request
anything.

The reference implementation:

- selects all files by default;
- merges adjacent selected file ranges;
- keeps streaming selections separate from per-file selections;
- cancels in-flight requests when a file is deselected;
- treats a fully selected torrent as a fast path with no per-piece filter.

A downloader MUST NOT mark a torrent complete while a selected file still has
missing pieces. Deselected files do not block completion.

## 7. Piece assembly and verification

A `PIECE` message carries `(index, begin, block)`. The receiver writes the block
at `begin` in a piece buffer of the expected size. It completes the piece when
all bytes are present.

A robust receiver MUST:

- reject or ignore a block whose `begin + block.length` exceeds the piece size;
- ignore a block for an index it did not request, unless it chooses to accept
  unsolicited data;
- detect duplicate or overlapping blocks and avoid double-counting bytes;
- bound the number of partial pieces held in memory;
- verify the completed piece with SHA-256 against `piece_hashes[index]`.

If the digest does not match:

1. Discard the piece buffer.
2. Do not set the bitfield bit.
3. Do not send `HAVE`.
4. Remove the request from the inflight table.
5. Re-request the piece, preferably from a different peer.
6. MAY penalize or disconnect a peer that repeatedly sends invalid pieces.

Only a verified piece may be stored, served, streamed, or announced.

The reference implementation verifies with SHA-256 and stores only on success.
Its simple assembler assumes one outstanding request per piece; a more robust
implementation should track byte ranges as described above.

## 8. Endgame

When the number of missing selected pieces falls to a small threshold
(RECOMMENDED: 10), a downloader MAY enter endgame mode:

- It may request the same piece from up to two peers.
- When one peer delivers and verifies the piece, it sends `CANCEL` to the other
  peers for that piece.
- It may exceed the normal global request limit by up to the endgame threshold.

Endgame mode reduces the tail latency caused by one slow peer. It increases
duplicate traffic and must be bounded. A receiver MUST still verify the piece and
MUST NOT store two copies of the same index.

## 9. Completion and seeding

When every piece of every selected file is verified:

1. Mark the torrent complete and switch to seeding mode.
2. Stop requesting pieces.
3. Keep serving verified pieces to interested peers.
4. Emit a local `done` event.
5. The DHT layer may keep the kind `30600` announcement alive.

A seeder that removes content MUST publish a retraction (ZIT-06) and MUST stop
serving that content. A connected peer MAY finish an in-flight block, but new
requests for the removed content SHOULD be rejected.

## 10. Failure handling

| Event | Behavior |
| --- | --- |
| Request timeout | Remove from inflight, increase peer latency estimate, re-request elsewhere |
| Peer choked us | Stop new requests; keep pending until timeout or cancel |
| Peer detached | Drop its inflight requests, availability, and pending pieces; re-pump |
| Data channel closed | Detach peer; clear state; rely on DHT reconnect |
| Invalid piece | Discard, re-request, optionally penalize peer |
| Metadata mismatch | Discard metadata; do not attach torrent |
| Torrent removed | Cancel requests, detach peers, publish retraction |

The reference implementation increases a timed-out peer's latency estimate by a
factor of 1.5 (capped at 10 s) and re-pumps requests. A peer that repeatedly
times out should eventually be deprioritized or disconnected.

## 11. Limits and resource bounds

Implementations MUST bound:

- number of torrents tracked;
- number of peers per torrent and globally;
- number of selections and their total piece coverage;
- partial piece buffers;
- metadata size and nesting;
- outstanding requests per peer and globally;
- queued WIRE frames and data-channel backpressure;
- duplicate/seen event and message caches.

RECOMMENDED starting points are given in §6.2. A browser implementation should
be more conservative than a native implementation because data channels and
memory are shared with the page.

## 12. Security

- **Lying bitfields.** A peer can claim pieces it does not have. Requests will
  time out; verify everything and do not trust availability for completion.
- **Invalid pieces.** A peer can send corrupt data. SHA-256 verification is
  mandatory; discard and re-request.
- **Metadata poisoning.** A peer can send metadata for a different torrent.
  Verify the info hash before decoding or allocating file structures.
- **Amplification.** A small request can cause a large response. Bound request
  lengths and do not serve more than the requested range.
- **Memory exhaustion.** Bound partial pieces, metadata, and the number of
  tracked torrents/peers. Do not allocate `length` from an untrusted request
  without checking it against the piece size and a global cap.
- **Slowloris.** A peer can trickle blocks. Use request timeouts and do not let
  one peer monopolize the global request budget.
- **Path traversal.** File layout comes from metadata; validate paths before
  exposing files to an application or service worker (ZIT-02, ZIT-08).

## 13. Conformance

A conforming swarm implementation:

1. MUST attach peers only after a matching `fullId`.
2. MUST acquire and verify metadata before requesting pieces.
3. MUST implement `BITFIELD`, `HAVE`, `INTERESTED`, `UNCHOKE`, `REQUEST`,
   `PIECE`, and `CANCEL`.
4. MUST verify every piece with SHA-256 before storing or serving it.
5. MUST bound outstanding requests per peer and globally.
6. MUST handle request timeouts and peer detach without losing the torrent.
7. MUST honor per-file and streaming selections.
8. SHOULD implement endgame mode and playback-aware ordering.
9. SHOULD send `HAVE` after storing a verified piece.
10. SHOULD send `CANCEL` when a piece is no longer needed.

## 14. Test vector

Using the ZIT-02 single-file torrent:

```text
info_hash   = 12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64
piece length = 16384
total length = 17
total pieces = 1
piece 0 bytes = 48656c6c6f2066726f6d205a494f4e210a
piece 0 hash  = 1dd215c53560dfa4010ab84d174ebfdc82e4916f54125bbffd9c7187a0bb4a6f
```

A `REQUEST` for piece 0 is:

```text
index = 0, begin = 0, length = 17
```

A correct `PIECE` carries those 17 bytes. A receiver that computes any digest
other than the piece hash above MUST discard the piece.

## 15. References

- ZIT-01: ZION Protocol Core.
- ZIT-02: Content Metadata and Magnet Links.
- ZIT-04: WIRE Data-Channel Protocol.
- ZIT-06: Discovery and Retraction.
- BEP-3: The BitTorrent protocol specification.
