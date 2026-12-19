# ZIT-09: HTTP and Blossom Fallback Interoperability

| Field | Value |
| --- | --- |
| ZIT | 09 |
| Title | HTTP and Blossom Fallback Interoperability |
| Status | Draft |
| Layer | Content availability |
| Requires | ZIT-01, ZIT-02, ZIT-06 |
| Depends on | Blossom BUD-01, BUD-02, BUD-03, BUD-10, BUD-11; NIP-01 |

## Abstract

This ZIT defines two optional HTTP fallback sources for files described by a
ZION torrent: a path-based HTTP mirror and Blossom blob storage. Both supplement
peer transfer; neither changes the torrent identifier or piece verification.

A kind `30600` `server` tag identifies a path-based mirror for the torrent's
files. Blossom remains supported through BUD-10 file-to-blob mappings and
Blossom server discovery. Clients MUST verify downloaded bytes against the
Blossom file hash when using BUD-10 and against ZIT-02 piece hashes before
exposing or seeding bytes.

## 1. Path-based HTTP server tag

This ZIT defines an optional, repeatable `server` tag on a signed kind `30600`
announcement:

```json
["server", "https://blossom.example.com"]
```

The second element MUST be an absolute HTTP or HTTPS base URL. It MUST NOT
contain user information, a query, or a fragment. It MAY include a path
prefix. Multiple `server` tags MAY name mirrors. Each listed server MUST make
the torrent's complete file tree available using the relative paths in its
verified torrent metadata.

On a kind `30600` event, `server` means a path-based mirror. On a kind `10063`
event, the BUD-03 `server` tag means a candidate Blossom server in the
publisher's ordered server list. These tags have the same two-element shape
but different event kinds and meanings.

A `server` tag is a retrieval hint, not proof that the server is reachable or
has the correct files. A client MUST validate the URL and apply its network,
privacy, and browser transport policies before making requests.

## 2. Torrent-relative paths

Clients MUST derive requested paths from verified ZIT-02 torrent metadata:

- For a single-file torrent, use the verified info dictionary's `name` as the
  file path.
- For a multi-file torrent, use each file's `files[].path` components,
  joined with `/`, relative to the torrent root.

Clients MUST NOT infer paths from the kind `30600` `name` tag, a `type` tag,
site title, or description. Validate path components according to ZIT-02,
encode them as URL path segments, and ensure resolution stays within the
published base URL.

For a site torrent identified by `["type", "site", "<site-name>"]`, the
verified multi-file paths define site resources. If a request omits a filename
or ends at a directory, resolve it to `index.html` within that directory. The
resolved path MUST identify a file in the verified torrent metadata or the
request MUST fail.

## 3. Blossom BUD-10 file mappings

Blossom blob retrieval remains supported. The following optional repeated tag
continues to associate a torrent file with a BUD-10 URI:

```json
["blossom", "<relative-file-path>", "blossom:<sha256>.<ext>[?params]"]
```

For a single-file torrent, `<relative-file-path>` is the verified info
dictionary's `name`. For a multi-file torrent, it is the slash-joined
`files[].path` from that dictionary. The URI MUST follow BUD-10; use `.bin`
when the extension is unknown. The URI's SHA-256 MUST equal the digest of the
exact mapped file bytes. If `sz` is present, it MUST equal the declared file
length. A client MUST reject conflicting mappings for the same path.

New path-based mirrors SHOULD be advertised with the `server` tag in section
1. The `blossom` tag remains valid for Blossom BUD-10 compatibility; it is a
per-file blob mapping and MUST NOT be interpreted as a base URL.

### 3.1 Blossom URI

A BUD-10 URI has this form:

```text
blossom:<64-lowercase-hex>.<extension>[?as=<pubkey>&xs=<server>&sz=<bytes>]
```

The extension is required; use `bin` if unknown. `as` is an author public
key, `xs` is a repeatable server hint, and `sz` is the exact file size when
supplied. The URI identifies blob bytes by SHA-256 and is independent of the
ZION torrent infohash. `blossom://server/hash` is not BUD-10 syntax and MUST
NOT be emitted as a BUD-10 reference.

## 4. Blossom server discovery, retrieval, and publication

### 4.1 Server discovery (BUD-03)

The publisher's ordered Blossom server list is a replaceable Nostr event of
kind `10063`, with tags of the form:

```json
["server", "https://cdn.example"]
```

These URLs identify candidate Blossom servers; they do not prove that a server
has a blob. Clients MUST preserve the author's order and MAY combine this list
with the BUD-10 URI's `xs` hints and the client's configured server candidates.

### 4.2 Retrieval (BUD-01)

1. Resolve and verify the kind `30600` announcement and torrent metadata.
2. Find the `blossom` tag whose normalized path exactly matches the requested
   torrent file, then parse its BUD-10 URI. Reject malformed URIs, invalid
   paths, and conflicting mappings.
3. Try available ZION peers according to client policy.
4. If peers cannot complete the file, try a path-based `server` mirror using
   the path rules in section 2. The client MAY also try Blossom candidates for
   the BUD-10 mapping.
5. For Blossom retrieval, request the blob with `GET /<sha256>` as defined by
   BUD-01. A `HEAD /<sha256>` response is only an availability hint.
6. Check the expected file length when known, compute SHA-256 over the exact
   file bytes, compare with the BUD-10 URI hash, and verify the applicable
   ZIT-02 piece hashes before exposing or seeding the bytes.

For either HTTP source, unsuccessful requests or invalid bytes MUST NOT be
treated as verified content. A client MAY continue to another configured
server or to peer retrieval.

### 4.3 Upload (BUD-02) and optional preflight (BUD-06)

Upload raw file bytes with `PUT /upload` as defined by BUD-02. A successful
upload returns a Blob Descriptor. Verify its hash and size against the local
file before publishing a BUD-10 mapping. `HEAD /upload` is the optional BUD-06
preflight; it is a capability hint and does not reserve space or guarantee a
later upload.

After a successful upload, a publisher MAY add or update the matching
per-file `blossom` tag in a newly signed kind `30600` announcement. A publisher
MUST NOT publish a Blossom mapping for a failed upload. A `server` tag MAY be
published separately after the complete path-based mirror is available.

### 4.4 Authorization (BUD-11)

If a Blossom server requires authorization, send a signed kind `24242` event
using the BUD-11 `Authorization: Nostr <base64-encoded-event>` header. Include
the required action `t` tag, a short-lived `expiration`, and the blob `x` hash
when required. Scope the `server` tag as BUD-11 specifies. Tokens are bearer
credentials and MUST NOT be logged or published in Nostr events, magnet URIs,
or browser persistence.

## 5. Magnet backup hints

ZIT-02 defines optional `server` and `blossom` magnet query parameters. A
`server` value is a path-based HTTP mirror base URL and uses section 2. A
`blossom` value is a Blossom server base URL candidate and is used with the
matching per-file BUD-10 mapping in section 3. These hints do not replace the
kind `30600` `blossom` file mapping or prove that the backup is available.

## 6. Security and privacy

- Treat event fields, URI parameters, filenames, and server hints as untrusted
  input. Validate URLs and paths before network access or filesystem use.
- Prefer HTTPS. Reject unsafe schemes and destinations according to the
  application's network policy. Do not leak authorization tokens across
  redirects or to a different origin.
- A server response is not proof of availability or correctness. Verify the
  exact BUD-10 file hash when applicable and verify ZIT-02 piece hashes before
  displaying, executing, or seeding bytes.
- Blossom server lists and backup hints can reveal storage relationships and
  client IP addresses. Apply the user's relay and privacy choices when
  resolving or fetching them.

## References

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
