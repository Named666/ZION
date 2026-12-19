# ZIT-11: Typed Object Tags

| Field | Value |
| --- | --- |
| ZIT | 11 |
| Title | Typed Object Tags |
| Status | Draft |
| Layer | Content metadata |
| Requires | ZIT-01, ZIT-02, ZIT-06, ZIT-09, NIP-01, NIP-35, Blossom BUD-01, BUD-02, BUD-03, BUD-06, BUD-10, BUD-11 |

## Abstract

This ZIT defines one optional typed object tag for kind `30600` announcements.
A torrent represents one object, so it can have only one object category. The
tag contains the literal tag name `type` and the object's category. The
object's handle is the announcement's `d` tag; the `type` tag does not repeat
it. An optional `m` tag gives a MIME type hint for files. Existing announcement
name and URL-related metadata retain their existing roles.

## 1. Typed object tag

A typed object tag has exactly two elements:

```json
["type", "<object-type>"]
```

An event MAY contain zero or one such tag. It describes the single object
represented by that torrent. A torrent MUST NOT have multiple typed object
associations, even when they have the same category.

### 1.1 Object type namespace

| `<object-type>` | Meaning |
| --- | --- |
| `file` | A single file |
| `folder` | A directory or multi-file object |
| `package` | A package or Git repository |
| `site` | A static website |

These four categories are the complete namespace. Media and format
distinctions that earlier drafts encoded as categories (`audio`, `image`,
`video`, `html`, `js`, `css`, and similar) are expressed with the optional
`m` MIME type hint (§1.4) on a `file`.

`audio`, `image`, and `video` files are `file` objects whose `m` hint names
the format, such as `audio/mpeg`, `image/png`, or `video/mp4`. The `site`
category describes one static website represented by a torrent file tree. A
site torrent MUST use ZIT-02 multi-file `files` metadata. Clients MUST derive
site resource paths from the verified torrent file paths and MUST NOT infer
paths from the site handle or other event tags. Site files may include HTML,
JavaScript, icons, stylesheets, and other assets.

### 1.2 Normative grammar

```text
object-tag  := [ "type", object-type ]
object-type := "file" | "folder" | "package" | "site"
mime-tag    := [ "m", mime-type ]
```

The tag MUST contain exactly two elements. Its first element MUST be the
literal string `type`. A kind `30600` event MUST NOT contain more than one
`type` tag. A `type` tag with a third element (the handle form of earlier
drafts) is malformed.

For this rule, a torrent is identified by its ZION torrent identifier. Across
all kind `30600` events for that identifier, there MUST be at most one
distinct typed object category. An announcement MAY omit the tag. Repeated
announcements MAY repeat the same category.

### 1.3 Default categories and inference

When a publisher adds a typed object tag but the client does not specify the
category, the category is chosen by the shape of the object:

- a single-file object defaults to `file`;
- a directory or multi-file object defaults to `folder`.

A client MAY refine the default by inference:

- for a folder, it MAY infer `package` if the folder contains a `README.md`
  or Git repository metadata;
- for a single file, it MAY infer `["m", "<MIME type>"]` from the file
  extension, for example for audio, video, image, HTML, JavaScript, or CSS
  files (§1.4).

A category or MIME type the client specifies explicitly is authoritative.
Explicit choices MUST override both the default and any inference. Inference
is a publishing convenience only. Resolvers MUST use the category in the
signed tag and MUST NOT re-infer it (§4).

### 1.4 MIME type hint

A kind `30600` announcement MAY carry one `m` tag, as in NIP-94:

```json
["m", "<MIME type>"]
```

`<MIME type>` MUST be a non-empty media type such as `text/html` or
`image/png`. The hint is advisory. It MUST NOT change identity, validation,
or the category. Clients serving content MUST still apply their normal
content-type and safety policies and MUST NOT trust the hint over the
verified bytes.

## 2. Binding and interpretation

- The second element is the object's category.
- The object's handle is the announcement `d` value. `d` is distinct from the
  torrent-level `name` tag, which remains the display name for the torrent or
  primary file as defined by ZION.
- The typed tag contains no URL or Blossom URI. Existing announcement URL and
  Blossom metadata retain their existing meaning and validation. A typed
  object tag does not create a separate per-object URL association.
- On kind `30600`, `d` is the author's addressable, author-scoped handle for
  the announcement. It defaults to the 64-character torrent infohash when no
  distinct handle is given, and MAY be a different non-empty handle. Its tag
  form is `["d", "<handle or 64-character infohash>"]`. The author MUST reuse
  the same `d` when replacing that slot and MUST NOT use multiple `d` values
  for the same `x` infohash. A handle MAY be mutable: the author MAY
  republish the same `d` with a new `x[1]`. `x` is always the 64-character
  SHA-256 torrent infohash, never a handle, and MUST use the `sha256`
  marker. If `d` is a 64-character lowercase hex value, it MUST equal `x[1]`.
- The `x` value identifies the torrent across authors. A client MAY look up
  announcements and retractions by `#x` (exact infohash) or by `#a`
  (`30600:<author-pubkey>:<d>`, author-scoped handle), as defined by the
  content-addressing contract in ZIT-06 §1.1. Retractions carry `a`, `x`, and
  `k` so both lookups receive them. The `d` value also identifies the
  author's replaceable announcement slot. It does not change the `d` topic in
  kind `21600` connect messages, which remains the torrent infohash.
- A typed object tag does not change torrent metadata validation, peer
  transfer, or piece verification. Clients that do not implement this ZIT MAY
  ignore the `type` tag.
- Resolvers MUST ignore unknown `<object-type>` values while preserving the
  event for other processing.

### 2.1 Optional image references

Announcements whose `type` is `package`, `site`, `folder`, or `file` MAY include one `thumb` tag and one `image` tag. Each tag has exactly
two elements:

```json
["thumb", "<image-reference>"]
["image", "<image-reference>"]
```

`thumb` identifies a thumbnail; `image` identifies a representative or cover
image. `<image-reference>` MUST be a non-empty string and MAY be one of:

1. A path in this torrent's verified file tree. A leading `/` means a path
   rooted at the torrent file tree, not an operating-system absolute path.
2. A 64-character lowercase SHA-256 torrent infohash, optionally followed by
   `/` and a path within that image torrent. The referenced torrent MUST be
   discovered and verified using its `x` infohash, and the matching torrent
   announcement MUST be a `file` whose `m` hint is an image type, or a
   single-file torrent whose bytes decode as an image. If a path is given, it MUST exist in
   the verified file tree. If omitted, the referenced torrent MUST identify a
   usable image file unambiguously.
3. A reference using a URL or URI scheme supported by the client. Clients MAY
   support HTTP(S), Nostr content paths, and ZION SHA-256 magnet URIs. A URI is
   a retrieval hint and MUST NOT bypass content verification.

Examples of torrent-local references:

```json
["thumb", "/thumbnail.jpg"]
["image", "/cover-image.jpg"]
```

Examples of cross-torrent references:

```json
["thumb", "myname@example.com/example-audio/album-cover-thumb.jpg"]
["image", "12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64/album-cover.jpg"]
```

For a given announcement, each of `thumb` and `image` MUST appear at most
once. These tags are display hints; clients MAY ignore missing, malformed, or
unsupported references. Clients MUST validate torrent-local paths against the
verified torrent file tree, SHOULD confirm that the referenced bytes decode as
an image, and MUST treat fetched image bytes as untrusted.

### 2.2 Optional site metadata

A kind `30600` event with `type` value `site` MAY include these presentation
tags, each at most once:

```json
["title", "My Site"]
["description", "A static website"]
```

These tags provide display metadata only. They MUST NOT affect the site handle,
the file paths, or the bytes represented by the torrent.

### 2.3 Relay hints

A kind `30600` event MAY include one `relays` tag containing one or more relay
URLs:

```json
["relays", "wss://relay.example.com", "wss://relay2.example.com"]
```

Each value MUST be a valid Nostr WebSocket relay URL. The values are discovery
hints for relays that may track the torrent; they do not prove that a relay
stores the event or currently has peers. Clients SHOULD query these relays in
addition to their configured relays and MUST apply normal relay connection and
event validation rules. Clients MUST ignore invalid entries. The `relays` tag
does not replace NIP-01 relay hints inside an `naddr` or relay metadata from
NIP-05.

## 3. Example

This kind `30600` event announces one torrent that represents one static site.
The `d` and `x` tags remain as required by ZIT-01 and ZIT-06.

```json
{
  "kind": 30600,
  "tags": [
    ["d", "example-site"],
    ["x", "<torrent-info-hash>", "sha256"],
    ["name", "My site torrent"],
    ["type", "site"],
    ["server", "https://blossom.example.com"],
    ["title", "My Site"],
    ["description", "A static website"]
  ]
}
```

Clients MAY use a relay's custom tag indexing to find events with a `type`
tag. NIP-01 does not require relays to index this multi-character tag name,
so clients MUST also be able to inspect the tag after retrieving events by
other means.

## 4. Interoperability requirements

1. Publishers MUST emit the literal `type` tag name and exactly one of the
   four categories `file`, `folder`, `package`, or `site`, with no handle
   element. They MUST use `package` for packages and Git repositories, and
   MUST use `folder` for a folder that is not published as a package, unless
   the client specifies another category (§1.3).
2. A torrent MUST have at most one typed object category across all kind
   `30600` announcements. Repeated announcements MAY carry the same category.
3. Resolvers MUST treat a torrent's typed object metadata as conflicting and
   unusable if they find different categories for its identifier. They MUST
   NOT select one category based on event order or author.
4. Resolvers MUST treat malformed tags, three-element `type` tags, and unknown
   categories as unusable for typed-object matching. They MUST NOT infer a
   missing category from the torrent-level `name` or URL-related metadata.
5. When the category is `site`, clients MUST derive resource paths from the
   verified ZIT-02 multi-file metadata. They MUST treat `title` and
   `description` as optional display metadata only.

## 5. Security considerations

Kind `30600` events are signed publisher statements, not proof that an object
is currently available or that a publisher controls a file, folder, package,
or site handle. A typed object tag or `m` hint alone does not identify or
verify object bytes. Clients MUST use the existing URL and content
verification rules when retrieving content and apply their normal content
handling and safety policies.

## 6. Reference implementation notes

Non-normative. These notes are updated by the implementation commit that
follows this specification commit; see that commit for the final state.

## References

- [ZIT-01: ZION Protocol Core](../frontend/node_modules/zion/docs/ZIT-01.md)
- [ZIT-02: Content Metadata and Magnet Links](../frontend/node_modules/zion/docs/ZIT-02.md)
- [ZIT-06: Discovery and Retraction](../frontend/node_modules/zion/docs/ZIT-06.md)
- [ZIT-09: HTTP and Blossom Fallback Interoperability](../frontend/node_modules/zion/docs/ZIT-09.md)
- [Blossom BUD-01: Server Requirements and Blob Retrieval](https://github.com/hzrd149/blossom/blob/master/buds/01.md)
- [Blossom BUD-02: Blob Upload](https://github.com/hzrd149/blossom/blob/master/buds/02.md)
- [Blossom BUD-03: User Server List](https://github.com/hzrd149/blossom/blob/master/buds/03.md)
- [Blossom BUD-06: Upload Preflight](https://github.com/hzrd149/blossom/blob/master/buds/06.md)
- [Blossom BUD-10: Blossom URI Schema](https://github.com/hzrd149/blossom/blob/master/buds/10.md)
- [Blossom BUD-11: Server Authentication](https://github.com/hzrd149/blossom/blob/master/buds/11.md)
- [NIP-01: Basic protocol flow](https://github.com/nostr-protocol/nips/blob/master/01.md)
- [NIP-35: Torrents](https://github.com/nostr-protocol/nips/blob/master/35.md)
