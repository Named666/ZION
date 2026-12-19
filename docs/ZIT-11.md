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
A torrent represents one object, so it can have only one object category and
one handle. The tag contains the literal tag name `type`, the object's
category, and its handle. Existing announcement name and URL-related metadata
retain their existing roles; this tag does not duplicate those values.

## 1. Typed object tag

A typed object tag has exactly three elements:

```json
["type", "<object-type>", "<handle>"]
```

An event MAY contain zero or one such tag. It describes the single object
represented by that torrent. A torrent MUST NOT have multiple typed object
associations, even when they have the same category.

### 1.1 Object type namespace

| `<object-type>` | Meaning | `<handle>` |
| --- | --- | --- |
| `package` | Package or repository | Package handle |
| `emoji` | Emoji | Emoji handle |
| `audio` | Audio | Audio handle, commonly `name.<ext>` |
| `image` | Image | Image handle, commonly `name.<ext>` |
| `video` | Video | Video handle, commonly `name.<ext>` |
| `html` | HTML document | HTML file handle, commonly `name.html` |
| `js` | JavaScript source | JavaScript file handle, commonly `name.js` |
| `css` | CSS stylesheet | Stylesheet handle, commonly `name.css` |
| `app` | Application | App handle; Zappstore interoperability is TODO |
| `site` | Static website | Site name |
| `file` | A single file, such as `.txt` or `.doc` | File handle |
| `folder` | A directory or multi-file object | Folder handle |
| `other` | An object outside the categories above | Object handle |

`package` is for packages and repositories. A folder is `folder` unless it is
published as a package (§1.3).

`audio`, `image`, and `video` are distinct categories. Their handles MAY
include a file extension, such as `song.mp3`, `cover.png`, or `clip.mp4`, to
help identify the format. The `html`, `js`, and `css` categories identify
standalone web resources of those types. The `site` category describes one static website
represented by a torrent file
tree. A site torrent MUST use ZIT-02 multi-file `files` metadata. Clients MUST
derive site resource paths from the verified torrent file paths and MUST NOT
infer paths from the site name or other event tags. Site files may include
HTML, JavaScript, icons, stylesheets, and other assets. The `other` category
is a catch-all and adds no subtype semantics. The `file` category is for
arbitrary file objects outside the other defined categories.

The `app` category identifies an application object. Zappstore comparison and
interoperability are TODO: this ZIT does not define an app package format,
installer behavior, or Zappstore compatibility. Clients MUST NOT infer those
properties from the `app` type alone.

### 1.2 Normative grammar

```text
object-tag  := [ "type", object-type, utf8-handle ]
object-type := "package" | "emoji" | "audio" | "image" | "video"
             | "html" | "js" | "css" | "app" | "site" | "file" | "folder" | "other"
utf8-handle := non-empty UTF-8 string
```

The tag MUST contain exactly three elements. Its first element MUST be the
literal string `type`. `<utf8-handle>` MUST be non-empty. A kind `30600` event
MUST NOT contain more than one `type` tag.

For this rule, a torrent is identified by its ZION torrent identifier. Across
all kind `30600` events for that identifier, there MUST be at most one
distinct typed object association: one category and one exact handle. An
announcement MAY omit the tag. Repeated announcements MAY repeat the same
association.

There is no prescribed Unicode normalization or case folding for handles.
Implementations matching a handle MUST compare its UTF-8 value exactly.

### 1.3 Default categories and inference

When a publisher adds a typed object tag but the client does not specify the
category, the category is chosen by the shape of the object:

- a single-file object defaults to `file`;
- a directory or multi-file object defaults to `folder`.

A client MAY refine the default by inference:

- for a single-file object, it MAY infer `audio`, `video`, or `image` from
  the file extension;
- for a folder, it MAY infer `package` if the folder contains a `README.md`.

A category the client specifies explicitly is authoritative. Explicit choices
MUST override both the default and any inference. Inference is a publishing
convenience only. Resolvers MUST use the category in the signed tag and MUST
NOT re-infer it (§4).

## 2. Binding and interpretation

- The second element is the object's category. The third element is the
  handle of that single object.
- `<handle>` is distinct from the torrent-level `name` tag, which remains the
  display name for the torrent or primary file as defined by ZION.
- The typed tag contains no URL or Blossom URI. Existing announcement URL and
  Blossom metadata retain their existing meaning and validation. A typed
  object tag does not create a separate per-object URL association.
- On kind `30600`, `d` is the author's addressable handle for the
  announcement. It defaults to the 64-character torrent infohash when no
  distinct handle is given, and MAY be a different non-empty handle. Its tag
  form is `["d", "<handle or 64-character infohash>"]`. The author MUST reuse
  the same `d` when replacing that slot and MUST NOT use multiple `d` values
  for the same `x` infohash. A handle MAY be mutable: the author MAY
  republish the same `d` with a new `x[1]`. `x` is always the 64-character
  SHA-256 torrent infohash, never a handle, and MUST use the `sha256`
  marker. If `d` is a 64-character lowercase hex value, it MUST equal `x[1]`.
- The `x` value identifies the torrent across authors. A client MAY look up
  announcements and retractions by `#x` (exact infohash) or by `#d` (handle),
  as defined by the identity and lookup model in ZIT-06 §1.1. Retractions
  carry `x`, `d`, and `a` so both lookups receive them. The `d` value also
  identifies the author's replaceable announcement slot. It does not change
  the `d` topic in kind `21600` connect messages, which remains the torrent
  infohash.
- The typed object `<handle>` and the announcement `d` are separate tags.
  When a publisher uses a human handle, it SHOULD use the same value for
  both, so that `#d` lookup finds the typed object by its handle.
- A typed object tag does not change torrent metadata validation, peer
  transfer, or piece verification. Clients that do not implement this ZIT MAY
  ignore the `type` tag.
- Resolvers MUST ignore unknown `<object-type>` values while preserving the
  event for other processing. Future ZIT revisions may define additional
  categories.

### 2.1 Optional image references

Announcements whose `type` is `package`, `app`, `audio`, `video`, `site`, or
`other` MAY include one `thumb` tag and one `image` tag. Each tag has exactly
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
   announcement MUST be typed as `image`. If a path is given, it MUST exist in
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
    ["type", "site", "example-site"],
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

1. Publishers MUST emit the literal `type` tag name, one defined category,
   and one non-empty handle. They MUST use `package` for packages and
   repositories, and MUST use `folder` for a folder that is not published as
   a package, unless the client specifies another category (§1.3).
2. A torrent MUST have at most one typed object association across all kind
   `30600` announcements: one category and one handle. Repeated announcements
   MAY carry the same association.
3. Resolvers MUST treat a torrent's typed object metadata as conflicting and
   unusable if they find different categories or handles for its identifier.
   They MUST NOT select one association based on event order or author.
4. Resolvers MUST treat malformed tags and unknown categories as unusable for
   typed-object matching. They MUST NOT infer a missing category or handle
   from the torrent-level `name` or URL-related metadata.
5. When the category is `site`, clients MUST derive resource paths from the
   verified ZIT-02 multi-file metadata. They MUST treat `title` and
   `description` as optional display metadata only.

## 5. Security considerations

Kind `30600` events are signed publisher statements, not proof that an object
is currently available or that a publisher controls a package, emoji, audio,
image, video, HTML, JavaScript, CSS, app, site, file, or other handle. A typed object tag alone does
not identify or verify object bytes. Clients MUST use the existing URL and
content verification rules when retrieving content and apply their normal
content handling and safety policies.

## 6. Reference implementation notes

Non-normative. These notes describe the JavaScript reference implementation at
commit `9c6ad7a` ("Typed objects").

### 6.1 Module `typed-object.js`

The module is importable as `zion/typed-object.js` through the package's
`./*.js` export pattern. `index.js` does not re-export it.

- `typedObjectTag(category, handle)` returns `["type", category, handle]`.
  It throws a `TypeError` ("Expected a ZIT-11 category and non-empty handle")
  if `category` is not one of the twelve categories in §1.1 (`package`,
  `emoji`, `audio`, `image`, `video`, `html`, `js`, `css`, `app`, `site`,
  `file`, `other`) or if `handle` is not a non-empty string. It does not
  accept `folder`, which §1.1 adds.
- `readTypedObject(event)` returns `{ category, handle }` or `null`. It
  returns `null` unless the event is kind `30600` and has exactly one `type`
  tag, and that tag has exactly three elements, a known category, and a
  non-empty string handle. It does not verify the event signature.

### 6.2 Publishing

- `seed(inputFiles, opts)` accepts `opts.object = { category, handle }`. The
  value is validated with `typedObjectTag` before seeding, stored on the
  torrent as `typedObject`, and copied into later announcements as
  `metadata.object`.
- Implemented: an explicit `opts.object` is used as given. Omitting
  `opts.object` omits the `type` tag.
- Not yet implemented (§1.3): defaulting to `file` for a single file or
  `folder` for a directory or multi-file object; inferring `audio`, `video`,
  or `image` from a file extension; inferring `package` for a folder that
  contains `README.md`. The reference client also has no `folder` category.
- `createAnnouncement` in `signaling.js` adds
  `typedObjectTag(metadata.object.category, metadata.object.handle)` when
  `metadata.object` is set. The tag is appended after `m`, `name`, `size`,
  and `plen`.
- Re-seeding a torrent that is already tracked with an `opts.object` whose
  category or handle differs from the stored `typedObject` throws
  "This torrent already has a different typed object". This enforces the
  single-association rule of §1.2 within one running client only.
- Re-seeding with `opts.object` or `opts.blossomURI` re-announces the torrent.

### 6.3 Reading

The discovery path (`torrent-routes.js`) does not read or match `type` tags.
Typed-object resolution, including the `nostr://` site and web-file paths in
ZIT-12 §4, is not implemented in the reference client. `readTypedObject` is
available for callers that do their own matching.

### 6.4 Announcement `d` value

`createAnnouncement` still writes `["d", identifier]` and
`["x", identifier, "sha256"]` with the same identifier, the torrent
infohash. The reference publisher therefore cannot yet emit a `d` value that
is a separate handle, although §2 and ZIT-06 allow it.

Retraction and lookup gaps against ZIT-06 §1.1:

- Kind `5` retractions carry `d` (the infohash) and `a` but no `x`, so a
  subscriber filtering kind `5` by `#x` does not receive them.
- Discovery subscribes with `{kinds: [30600], "#x": hashes}` and
  `{kinds: [5], "#d": hashes}`, so announcements are never looked up by
  `#d`.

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
