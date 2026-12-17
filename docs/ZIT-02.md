# ZIT-02 — Content Metadata and Magnet Links

| Field | Value |
| --- | --- |
| ZIT | 02 |
| Title | Content Metadata and Magnet Links |
| Status | Draft |
| Layer | Content |
| Requires | ZIT-01 |
| Depends on | ZIT-01 |
| Supersedes | — |

## Abstract

This document defines ZION content metadata: the bencoded dictionary that
describes files and pieces, the SHA-256 content identifier derived from it, and
the magnet-link grammar used to exchange content identifiers and relay hints.
ZION reuses the shape of BitTorrent metadata but replaces SHA-1 with SHA-256 and
uses WebSocket relay hints instead of BitTorrent trackers.

## 1. Bencoding profile

ZION metadata uses a restricted bencoding profile. Implementations MUST use the
following canonical form when producing bytes that will be hashed or signed:

- A byte string is `<length>:<bytes>`, where `<length>` is the decimal byte
  length without leading zeros.
- An integer is `i<decimal>e`, with no leading zeros and no `+` sign. Negative
  zero is not allowed.
- A list is `l` followed by its elements followed by `e`.
- A dictionary is `d` followed by key/value pairs followed by `e`.
- Dictionary keys are byte strings sorted by their UTF-8 byte sequence,
  lexicographically. Duplicate keys are not allowed.
- Text values are UTF-8. Binary values, especially `pieces`, are byte strings and
  MUST NOT be re-encoded as text.

The reference implementation sorts keys by UTF-8 bytes and preserves a byte
string as `Uint8Array` when it is not valid UTF-8. A decoder that converts
`pieces` to a JavaScript string would corrupt the hashes; implementations MUST
preserve the raw bytes of `pieces`.

Canonicalization matters: the content identifier is the hash of the exact
`info` bytes. Re-encoding a decoded `info` dictionary is acceptable only if the
encoder produces byte-identical canonical bencoding. If it does not, the hash
will differ.

## 2. Content model

A ZION torrent describes one file or a set of files concatenated in order. The
concatenated byte stream is split into fixed-size pieces. The last piece may be
shorter. Each piece is hashed independently with SHA-256.

```
file A bytes | file B bytes | ... | file N bytes
--------------------------------------------------
piece 0        piece 1        ...   last piece
```

The content identifier is not the hash of the files directly. It is the hash of
the bencoded `info` dictionary, which contains the file layout and all piece
digests.

## 3. The `info` dictionary

| Key | Type | Required | Meaning |
| --- | --- | --- | --- |
| `name` | string | yes | Display name; also the file name for a single-file torrent |
| `piece length` | integer | yes | Bytes per piece; RECOMMENDED default is `16384` |
| `length` | integer | single-file only | Total content length in bytes |
| `files` | list | multi-file only | List of file dictionaries |
| `pieces` | byte string | yes | Concatenated 32-byte SHA-256 piece digests |
| `private` | integer | no | `1` marks the torrent private; ZION does not otherwise use it |

Exactly one of `length` and `files` MUST be present.

A file dictionary in `files` has:

| Key | Type | Required | Meaning |
| --- | --- | --- | --- |
| `length` | integer | yes | File length in bytes |
| `path` | list of strings | yes | Path components relative to the torrent root |

The order of `files` is the concatenation order. File paths MUST be relative:
components MUST NOT be empty, `.`, or `..`, and MUST NOT contain `/` or `\`.
Implementations MUST reject metadata that violates this rule. A single-file
`name` MUST be one path segment for the same reason.

The total length is `length` for a single-file torrent, or the sum of all
`files[].length` values. A total length of zero is outside this specification;
implementations MAY reject it.

The number of pieces is:

```text
total_pieces = ceil(total_length / piece_length)
```

The `pieces` byte string MUST be exactly `32 * total_pieces` bytes. Each
consecutive 32-byte slice is the SHA-256 digest of the corresponding piece. The
last piece is hashed at its actual shorter length, without zero padding.

```
piece i bytes = concatenated[ i * piece_length : min((i + 1) * piece_length, total_length) ]
pieces[i]     = SHA-256(piece i bytes)
```

## 4. Info hash

The content identifier is:

```text
info_hash = SHA-256(bencode(info))
```

`bencode(info)` is the canonical bencoded `info` dictionary only, not the outer
metadata dictionary. The digest is 32 bytes and is serialized as 64 lowercase
hex characters.

The `file_sha256` used by Blossom is SHA-256 of one file's exact bytes. A one-piece
single-file torrent has that same value in its sole piece digest. Its
`info_hash` still commits to the full `info` dictionary, including the filename,
length, piece length, and piece digest. Renaming the file in the torrent or
changing the piece length changes the `info_hash` while preserving `file_sha256`.
See ZIT-09 for the per-file mapping between the two identifiers.

A folder serialized as a single binary is a single file for these rules. Its
`file_sha256` covers the serialized bytes. A native multi-file torrent instead
commits to the layout and piece digests of the individual files through its
`info` dictionary. See ZIT-09 §2.1 for the Blossom mapping in both cases.

A receiver MUST recompute this hash from received metadata and MUST reject the
metadata if it differs from the identifier it requested. This check is the
root of content integrity in ZION.

> **Compatibility note.** `urn:btih:` normally denotes a 20-byte SHA-1
> BitTorrent v1 info hash. ZION puts a 32-byte SHA-256 digest in the same
> position. A standard BitTorrent client will not recognize a ZION magnet.

## 5. Outer metadata dictionary

The outer dictionary is bencoded and carried as the torrent metadata. Only its
`info` key affects the content identifier.

| Key | Type | Required | Meaning |
| --- | --- | --- | --- |
| `info` | dictionary | yes | The info dictionary from §3 |
| `created` | integer | no | Unix timestamp in seconds |
| `author` | string | no | Free-form author name |
| `encoding` | string | no | Text encoding; the reference implementation writes `UTF-8` |
| `comment` | string | no | Free-form comment |
| `announce` | string | no | Unused by ZION; reserved for compatibility |
| `announce-list` | list of lists | no | Unused by ZION; reserved for compatibility |

ZION relay hints belong in the magnet link, not in `announce`/`announce-list`.
The reference generator still writes these keys if trackers are supplied, for
file-format compatibility only.

## 6. Magnet links

### 6.1 Grammar

A ZION magnet link has the form:

```text
magnet:?xt=urn:btih:<64-hex-info-hash>
        [&dn=<display-name>]
        [&tr=<relay-url> ...]
        [&relay=<relay-url> ...]
        [&pubkey=<64-hex-author-pubkey>]
```

Parameters are standard URL query parameters and are percent-encoded. Parameter
order is not significant. `xt` is required and MUST contain exactly the
`urn:btih:` form followed by 64 hexadecimal characters. The parser MUST
lowercase the hash. A bare 64-hex string MAY be accepted as shorthand for a
magnet with no hints.

`dn` is an untrusted display name. `pubkey` is an untrusted author hint; it does
not authenticate the content or the announcement. `tr` and `relay` are
equivalent relay hints; a generator SHOULD emit `tr`, and a parser MUST accept
both.

### 6.2 Relay hints

A relay hint is a WebSocket URL used by ZION for discovery and signaling. It is
not a BitTorrent tracker. Hints are untrusted input and MUST be sanitized:

- The value MUST be at most 512 characters.
- The scheme MUST be `ws:` or `wss:`.
- The URL MUST NOT contain a username, password, query string, or fragment.
- The hostname MUST NOT be `localhost`, a `.localhost`, `.local`, `.internal`, or
  `.lan` name, or a private, loopback, link-local, CGNAT, or IPv6 ULA/link-local
  address. The reference implementation rejects `0.0.0.0/8`, `127.0.0.0/8`,
  `10.0.0.0/8`, `192.168.0.0/16`, `169.254.0.0/16`, `172.16.0.0/12`,
  `100.64.0.0/10`, `::`, `fc00::/7`, and `fe80::/10` forms.
- A trailing slash is removed.

After sanitization, duplicates are removed. A generator MUST emit at most four
hints. A parser MAY accept more but MUST cap the number it stores or uses.

### 6.3 Generation

A conforming generator:

1. Reads the input files in order and builds the concatenated byte stream.
2. Splits it into `piece length` pieces and computes a 32-byte SHA-256 digest for
   each piece.
3. Builds the `info` dictionary with `name`, `piece length`, the appropriate
   single-file or multi-file fields, and the concatenated `pieces`.
4. Bencodes `info` canonically and hashes it to obtain the content identifier.
5. Builds the outer metadata dictionary and bencodes it.
6. Builds the magnet link with `xt`, optional `dn`, optional sanitized `tr`
   hints, and optional `pubkey`.

The reference generator uses a default piece length of `16384` bytes. A
generator MAY choose another positive piece length, but it SHOULD use a power of
two and SHOULD document the choice. Changing the piece length changes the info
hash even if the file bytes are identical.

### 6.4 Parsing and validation

A conforming parser:

1. Accepts either a bare 64-hex string or a `magnet:` URL.
2. Requires `xt=urn:btih:<64 hex>` and lowercases the digest.
3. Rejects a 40-hex SHA-1 `btih` value; it is not a ZION content identifier.
4. Sanitizes `tr` and `relay` values as in §6.2.
5. Accepts `pubkey` only if it is 64 hex; otherwise ignores it.
6. Ignores unknown parameters.

A parsed magnet is a discovery hint, not proof that the content exists. The
receiver still has to obtain metadata and verify its hash.

## 7. Relation to discovery events

The info hash is the value used in the `d` and `x` tags of a kind `30600`
announcement (ZIT-06). A client that receives a magnet with relay hints SHOULD:

1. Track the identifier with those hints.
2. Subscribe to kind `30600` and kind `5` events with `#d = [identifier]` on the
   hinted relays, plus its own relays.
3. Validate that an announcement's `d` and `x[1]` equal the identifier and that
   `x[2]` is `sha256`.
4. Dial only peers whose announcements pass validation.

The `dn` and `pubkey` parameters MAY be used for display and relay-list lookup,
but MUST NOT be treated as authenticated metadata.

## 8. Conformance

- A **metadata generator** MUST produce canonical bencoding, SHA-256 piece
  digests, a correct `pieces` length, and an info hash over the exact `info`
  bytes.
- A **metadata consumer** MUST verify the info hash, the `pieces` length, and
  every piece digest before trusting the data.
- A **magnet generator** MUST emit a 64-hex SHA-256 `xt`, MUST sanitize relay
  hints, and MUST NOT emit more than four hints.
- A **magnet parser** MUST distinguish a ZION SHA-256 magnet from a BitTorrent
  v1 SHA-1 magnet and MUST NOT silently treat one as the other.

## 9. Security considerations

- **Hash confusion.** A 40-hex `btih` value is not a ZION identifier. Reject it
  rather than padding or truncating it.
- **Path traversal.** File paths and names come from untrusted metadata. Reject
  absolute paths, `..`, empty components, and separators inside components
  before exposing files to an application or a service worker.
- **Metadata bombs.** A malicious metadata dictionary can be very large or
  deeply nested. Receivers MUST bound metadata size and nesting before decoding
  (see ZIT-04).
- **Non-canonical bencoding.** Two different byte encodings can decode to the
  same dictionary. Always hash the exact canonical `info` bytes and reject
  metadata whose re-encoded `info` does not reproduce the requested hash.
- **Untrusted hints.** Relay hints can point at attacker-controlled relays or
  private network addresses. Sanitize them and never let a hint override the
  user's relay policy.
- **Display-name spoofing.** `dn`, `name`, `m`, and announcement `content` are
  untrusted. Escape them in user interfaces.

## 10. Test vectors

### 10.1 Single-file metadata

Content (17 bytes, UTF-8 `Hello from ZION!\n`):

```text
48656c6c6f2066726f6d205a494f4e210a
```

File SHA-256 (`file_sha256`), also the only piece digest:

```text
1dd215c53560dfa4010ab84d174ebfdc82e4916f54125bbffd9c7187a0bb4a6f
```

The `info` dictionary:

```text
name           = "hello.txt"
piece length   = 16384
length         = 17
pieces         = <the 32-byte digest above>
```

Canonical bencoded `info` bytes:

```text
64363a6c656e67746869313765343a6e616d65393a68656c6c6f2e74787431323a7069656365206c656e67746869313633383465363a70696563657333323a1dd215c53560dfa4010ab84d174ebfdc82e4916f54125bbffd9c7187a0bb4a6f65
```

Torrent info hash (`info_hash`):

```text
12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64
```

Magnet:

```text
magnet:?xt=urn:btih:12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64&dn=hello.txt
```

### 10.2 Outer metadata

Using `created = 1700000000`, `author = "Anonymous"`, and `encoding = "UTF-8"`,
the canonical outer metadata is 161 bytes:

```text
64363a617574686f72393a416e6f6e796d6f7573373a63726561746564693137303030303030303065383a656e636f64696e67353a5554462d38343a696e666f64363a6c656e67746869313765343a6e616d65393a68656c6c6f2e74787431323a7069656365206c656e67746869313633383465363a70696563657333323a1dd215c53560dfa4010ab84d174ebfdc82e4916f54125bbffd9c7187a0bb4a6f6565
```

The info hash is unchanged because it covers only the `info` dictionary.

### 10.3 Multi-piece example

For a file of `40000` bytes with `piece length = 16384`:

```text
total_pieces = ceil(40000 / 16384) = 3
piece lengths = 16384, 16384, 7232
pieces bytes  = 96 bytes = 3 * 32
```

The last piece is hashed at 7232 bytes, not padded to 16384.

## 11. References

- ZIT-01: ZION Protocol Core.
- ZIT-04: WIRE Data-Channel Protocol (metadata transport).
- ZIT-06: Discovery and Retraction.
- BEP-3: The BitTorrent protocol specification (bencoding shape).
- BEP-9: Extension for Peers to Send Metadata Files (metadata message shape).
