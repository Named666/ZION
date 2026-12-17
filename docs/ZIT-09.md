# ZIT-09: Blossom Blob Storage Interoperability

| Field | Value |
| --- | --- |
| ZIT | 09 |
| Status | Draft |
| Layer | Content availability |
| Requires | ZIT-01, ZIT-02, ZIT-06 |
| Depends on | Blossom BUD-01, BUD-02, BUD-03, BUD-10, BUD-11; NIP-01 |

## Abstract

This document defines how ZION may use existing Blossom servers as an optional
HTTP source and mirror for files already described by a ZION torrent. Blossom is
an independent ecosystem: ZION consumes its published BUDs and does not change
their endpoints, event kinds, authorization, or URI format.

The integration keeps three identifiers distinct:

1. A Nostr public key is 32 bytes, conventionally represented by 64 hex
   characters. In the Nostr Chord DSHT, the relay's self npub/public key is its
   node ID and determines its placement on the 256-bit ring.
2. A ZION torrent `info_hash` is 32 bytes (64 lowercase hex characters),
   computed as `SHA-256(bencode(info))` per ZIT-02.
3. The Blossom blob identifier, called `file_sha256` here, is 32 bytes (64
   lowercase hex characters), computed as
   `SHA-256(exact file bytes)` per BUD-01.

All three fit the 256-bit namespace, but their values have different meanings.
In particular, the torrent info hash is **not** a file hash and MUST NOT be
passed to `GET /<sha256>` as though it identified a blob. A peer or client MUST
verify both the complete file hash and the ZION piece hashes before making
fallback bytes available to the torrent.

## 1. Scope and relationship to the Chord DSHT

ZION uses Nostr relays for signed event discovery and signaling. Its Chord DSHT
places relay nodes using the relay's self npub as the 256-bit node ID. Blossom
servers provide an optional HTTP blob-storage plane; they are not Chord nodes,
do not acquire a ring placement from a blob hash, and do not replace relays.

Resolve ZION events and the publisher's Blossom server list through configured
Nostr relays, including the Chord DSHT path when available. Apply the routing
policy defined by the Chord ZITs: consult the three primary rings at 36 ms,
72 ms, and 216 ms before global fallback to other relays. These are relay
discovery stages/timeouts, not Blossom-server delays or guarantees. Once the
event and candidates are known, the client can request the referenced bytes
directly from a Blossom server.

Blossom fallback is optional and follows peer transfer in ZION's retrieval
policy. It supplements peer availability; it does not replace torrent metadata,
piece exchange, relay discovery, or local verification.

## 2. File-to-blob association

ZIT-02's info hash commits to file layout and piece digests, not to the
concatenated file bytes as one digest. A client therefore needs an explicit,
authenticated association between a torrent file and its Blossom URI.

This ZIT defines an optional repeated `blossom` tag on the signed kind `30600`
ZION announcement (ZIT-06):

```text
["blossom", "<relative-file-path>", "blossom:<sha256>.<ext>[?params]"]
```

- For a single-file torrent, `<relative-file-path>` is the single `name` from
  the verified info dictionary.
- For a multi-file torrent, it is the slash-joined `files[].path` from that
  dictionary.
- `<sha256>.<ext>[?params]` MUST follow BUD-10. Use `.bin` when the extension
  is unknown. The tag's URI hash is the SHA-256 of that exact file's bytes.
- The tag MUST refer to a path in the torrent and its `sz` value, when present,
  MUST equal that file's declared length. A client MUST reject conflicting
  repeated mappings for the same path. Tags are covered by the Nostr event
  signature; the file bytes still require hash verification.
- A creator MAY omit the tag when no Blossom copy exists. Unknown tags remain
  ignorable by Nostr clients that do not implement this ZIT.

Example:

```json
["blossom", "images/cover.png", "blossom:<64-lowercase-hex>.png?xs=cdn.example&as=<publisher-64-hex>&sz=12345"]
```

The 64-character placeholders above represent lowercase hex strings, not
literal values. This extension uses standard Blossom URIs and does not require
any changes to Blossom servers. Until this association is implemented and
published, a client MUST NOT infer a Blossom URI from the torrent `info_hash`.

### 2.1 Folders

A folder can be serialized into a single binary blob, such as an archive. A
client can upload those bytes to Blossom and seed the same binary as a
single-file ZION torrent. For a folder blob exposed as `.bin`, use
`blossom:<sha256>.bin[?params]`, where `sha256` is the digest of the serialized
bytes. The mapping's path is the binary file's name in the verified torrent
metadata, and `sz`, when present, is the serialized byte length. The ZION
`info_hash` still hashes the canonical torrent `info` dictionary.

A folder can also be seeded as a native multi-file ZION torrent. Its Blossom
mappings refer to the individual files and their digests. A binary containing
the whole folder has its own digest and cannot be used as the per-file
mapping for a member. The `.bin` suffix identifies a generic binary and does
not specify a folder serialization format.

## 3. Blossom interoperability profile

### 3.1 Retrieval (BUD-01)

Fetch a blob with `GET /<sha256>` on a candidate server. BUD-01 also defines
`HEAD /<sha256>` for metadata checks. The request path may include the BUD-10
extension, for example `/<sha256>.png`; do not rely on an extension being
required by every server. A `HEAD` result is only an availability hint, not
proof that the later GET will succeed or return valid bytes.

Treat responses individually: `401` and `403` indicate access/policy failure;
`404` means that candidate does not have the blob; `429` and `503` may be
temporary; redirects and range responses must be handled according to BUD-01
and the browser's CORS policy. Do not interpret every non-404 response as`r`n"present." BUD-01 range support is a server capability to test, not an`r`nassumption for the fallback path.

For the first implementation, retrieve the complete file. Check the expected
length when known, compute SHA-256 over the exact bytes, compare it with the
BUD-10 URI hash, then split those bytes according to the verified ZIT-02 file
layout and verify every corresponding ZION piece digest. Do not expose or seed
the data before these checks pass. Range-based recovery may be added later, but
must preserve whole-file and piece verification.

### 3.2 Upload and optional preflight (BUD-02, BUD-06)

Upload raw file bytes using `PUT /upload` (BUD-02). Send `Content-Type` when
known, `Content-Length` where the client can provide it, and optionally
`X-SHA-256`. The server computes the hash from the exact bytes; it must not
transform the content. A successful upload returns a Blob Descriptor. BUD-02
uses `201` for a new blob and `200` when the blob already exists.

`HEAD /upload` is the optional BUD-06 upload preflight. It may be used as a
capability hint, but is not required for interoperability and does not reserve
space or guarantee the subsequent upload. A client MUST be prepared to handle
the result of `PUT /upload` directly. Do not require path-based `PUT /<sha256>`:
that is a separate optional/draft capability and is outside this profile.

After successful upload, the publisher may add or update the file's `blossom`
tag in a newly signed kind `30600` announcement. Do not publish a mapping for a
failed upload. A user's BUD-03 server list is a preference list, not evidence
that a particular server holds this blob.

### 3.3 Server discovery (BUD-03)

The publisher's server list is a replaceable Nostr event of kind `10063`, with
one or more ordered tags of the form:

```text
["server", "https://cdn.example"]
```

The tag contains the server's full HTTP(S) base URL. Preserve the author's
order. Resolve the list from Nostr relays (and the Chord DSHT relay path where
available), then try the BUD-10 `xs` hints and configured user candidates
according to the client's policy. These sources locate candidates; none
proves that a blob is present. Validate URLs and apply the user's transport
policy before fetching.

### 3.4 BUD-10 Blossom URI

The URI has this form:

```text
blossom:<64-lowercase-hex>.<extension>[?as=<pubkey>&xs=<server>&sz=<bytes>]
```

The extension is required; use `bin` if unknown. `as` is an author public key,
`xs` is a repeatable server hint, and `sz` is the exact file size when supplied.
The URI identifies a blob by its SHA-256, independent of its filename or ZION
torrent ID. `blossom://server/hash` is not the BUD-10 URI syntax and MUST NOT
be emitted as a BUD-10 reference.

### 3.5 Authorization (BUD-11)

If a server requires authorization, send a signed kind `24242` event using the
BUD-11 `Authorization: Nostr <base64-encoded-event>` header. Include the
required action `t` tag (for example `upload` or `get`), a short-lived
`expiration`, and the blob `x` hash when required by the operation. Scope a
`server` tag to the server hostname in the format BUD-11 specifies; this is not
the full base URL used in a BUD-03 `server` tag. Send only the token needed for
that request. Tokens are bearer credentials and MUST NOT be logged or embedded
in public torrent metadata. Anonymous access is server policy, not a ZION
assumption.

## 4. Retrieval and publication flows

### 4.1 Retrieval

1. Resolve and verify the kind `30600` announcement and its torrent metadata as
   specified by ZIT-02 and ZIT-06.
2. Find the `blossom` tag whose normalized path exactly matches the requested
   file. Parse it as BUD-10; reject malformed hashes, paths, sizes, and
   conflicting mappings.
3. Try available ZION peers according to the client policy.
4. If peers cannot complete the file, resolve `xs` candidates and, when
   present, the `as` publisher's kind `10063` event through Nostr/Chord DSHT.
5. Fetch the complete blob from candidates in order. Continue after a
   candidate-specific not-found, policy, or transient failure where
   appropriate; do not weaken URL or privacy policy to reach a candidate.
6. Verify exact size (when known), whole-file SHA-256, and all applicable
   ZION piece digests. Only then make bytes available to the application or
   seed peers.

### 4.2 Publication

1. Complete the ZION file metadata and compute its SHA-256 over the exact file
   bytes independently of the ZION info hash.
2. Select an authorized Blossom server from the publisher's configured
   candidates. If the server requires BUD-11, obtain a user-approved signer
   authorization with a narrowly scoped token.
3. Upload with BUD-02 `PUT /upload`; optionally use BUD-06 preflight as a hint.
4. Verify the returned descriptor's hash and size against the local file.
5. Create a BUD-10 URI and publish it in the matching `blossom` tag of the
   signed ZION announcement. Include only servers on which the blob is known
   to exist. Mirroring to additional servers is optional.

## 5. Live interoperability requirements

Blossom and Nostr are deployed ecosystems with independent implementations and
server policies. Mocks and local fixtures are useful for unit tests but do not
establish interoperability. Before release, run this profile against multiple
independent live Blossom servers and multiple live Nostr relays, including the
ZION Chord DSHT lookup path. Record server software/version, test date, endpoint
capabilities, and outcomes; repeat periodically as the ecosystem evolves.

The live test suite MUST cover:

- BUD-01 retrieval of known test blobs with GET and HEAD; missing blobs; status
  handling; content length/type; redirects; and Range behavior when offered.
- Browser-origin CORS preflight and actual requests for GET/HEAD, plus
  `Authorization` and `X-SHA-256` headers where applicable. CORS support must
  be measured per server and deployed origin, not assumed from the spec.
- BUD-03 kind `10063` discovery from live relays, preserving server-tag order
  and resolving the event through the Chord DSHT path.
- BUD-02 upload and duplicate-upload behavior, descriptor validation, and
  BUD-11 authorization success/failure, expiration, action, hash, and server
  scoping. Perform write tests only on a controlled or explicitly authorized
  server/account; never use an arbitrary public server for upload tests.
- BUD-06 preflight behavior where implemented, while confirming the client
  still works when it is absent or unsupported.
- End-to-end ZION retrieval: publish a test torrent and per-file Blossom tag to
  live relays, retrieve it through relay/Chord discovery, fall back from peers
  to a live Blossom copy, and verify the whole-file and piece hashes.
- Failure cases: absent server list, stale `xs`, missing object, denied or
  expired auth, malformed URI, mismatched `sz`, corrupted bytes, and a relay
  that does not return the expected event.

Interoperability must not be declared from mock-only results. Keep test blobs
small, non-sensitive, and clearly identified; delete them when the authorized
server's policy permits. Do not make live writes to third-party infrastructure
without explicit authorization.

## 6. Security and privacy

- Treat Nostr event fields, URI parameters, filenames, and server hints as
  untrusted input. Validate them before network access or filesystem use.
- Prefer HTTPS for Blossom fetches. Reject unsafe schemes and destinations
  according to the application's network policy; do not leak auth tokens
  across redirects or to a different origin.
- A blob hash proves byte equality, not authorship, safety, or permission to
  redistribute. The signed ZION event authenticates its author and mapping;
  piece and file hashes authenticate the received bytes.
- Keep Blossom auth tokens short-lived and request-scoped. Never publish them
  in Nostr events, BUD-10 URIs, logs, or browser persistence.
- A BUD-03 server list describes the user's preferred servers and can reveal
  storage relationships. Apply the user's relay and privacy choices when
  resolving it.
- Browser storage persistence, cross-session re-announcement, and background
  seeding are not specified here. They require separate ZITs and explicit
  implementation support; do not promise durability based on browser cache
  or a successful Blossom upload.

## 7. Compatibility boundaries and implementation status

- NIP-35 is an optional draft for Nostr torrent indexing using kind `2003` and
  BitTorrent conventions. It is separate from ZION's kind `30600` events and
  ZIT-02's 32-byte SHA-256 info hash. Do not interpret a NIP-35/BitTorrent
  identifier as a ZION or Blossom hash.
- The BUD-10 URI defined here is the upstream Blossom URI. ZION's existing
  `blossom://server/hash` helper form is a private convenience syntax and is
  not interchangeable with BUD-10; interoperability code must parse and emit
  BUD-10.
- Existing Blossom helper functions provide some request/auth primitives but
  do not by themselves implement this complete integration. In particular,
  file-to-URI announcement mapping, standards-compliant BUD-10 parsing,
  strict HEAD status interpretation, and live interop coverage are required
  before advertising end-to-end fallback support.
- This ZIT defines a ZION-side optional association tag. It does not modify
  Blossom BUDs, require Blossom servers to understand ZION metadata, or make
  Blossom availability mandatory for ZION torrents.

## 8. References

- [ZIT-01: ZION Protocol Core](ZIT-01.md)
- [ZIT-02: Content Metadata and Magnet Links](ZIT-02.md)
- [ZIT-06: Discovery and Retraction](ZIT-06.md)
- [Blossom BUD-01: Server Requirements and Blob Retrieval](https://github.com/hzrd149/blossom/blob/master/buds/01.md)
- [Blossom BUD-02: Blob Upload](https://github.com/hzrd149/blossom/blob/master/buds/02.md)
- [Blossom BUD-03: User Server List](https://github.com/hzrd149/blossom/blob/master/buds/03.md)
- [Blossom BUD-06: Upload Preflight](https://github.com/hzrd149/blossom/blob/master/buds/06.md)
- [Blossom BUD-10: Blossom URI Schema](https://github.com/hzrd149/blossom/blob/master/buds/10.md)
- [Blossom BUD-11: Server Authentication](https://github.com/hzrd149/blossom/blob/master/buds/11.md)
- [NIP-01: Basic protocol flow](https://github.com/nostr-protocol/nips/blob/master/01.md)
- [NIP-35: Torrents](https://github.com/nostr-protocol/nips/blob/master/35.md)
