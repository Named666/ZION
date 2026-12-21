# ZIT-12: Git Repositories over ZION

| Field | Value |
| --- | --- |
| ZIT | 12 |
| Title | Git Repositories over ZION |
| Status | Draft |
| Layer | Application transport |
| Requires | ZIT-01, ZIT-02, ZIT-06, ZIT-09, ZIT-11, NIP-01, NIP-05, NIP-19, NIP-35, Blossom BUD-01, BUD-02, BUD-03, BUD-06, BUD-10, BUD-11, Git remote helpers |

## Abstract

This ZIT defines a read-only Git clone and fetch transport over ZION torrents
announced on Nostr. A `git-remote-nostr` helper lets Git resolve a repository
announcement, retrieve and verify its torrent, and expose the repository to
Git. Repository announcements are kind `30600` events with a ZIT-11 `package`
type.

## 1. Repository announcements

A Git repository announcement MUST be a valid kind `30600` event under
ZIT-01 and ZIT-06, and MUST include exactly one typed-object tag of this form:

```json
["type", "package"]
```

The `package` category is also used for Git repositories. The repository
handle is the announcement's `d` value, the public name used to resolve the
repository. The `type` tag carries no handle. The
announcement's `x` tag identifies the exact torrent snapshot. A publisher MAY
publish a later snapshot under the same package handle: the announcement `d`
is the handle and keeps its value while `x` changes to the new snapshot's
infohash (ZIT-06 §1.1). When an author has more than
one valid snapshot for the same handle, clients MUST select the event with the
greatest `created_at`; if timestamps tie, they MUST select the event with the
lexicographically lowest event ID. Clients MUST verify the selected event and
the torrent infohash before using the repository.

The optional `relays` tag from ZIT-01 and ZIT-11 MAY list relays likely to
track the announcement. Clients SHOULD query those relays in addition to
configured relays. Relay hints are untrusted and do not replace event
signature or torrent verification.

### 1.1 Torrent payload

A repository torrent MUST contain either:

1. A complete bare Git repository at the torrent root, with its `HEAD`, Git
   object database, and refs; or
2. One Git bundle file at the torrent root, containing the refs and objects
   intended to be cloned.

The torrent MUST contain all objects reachable from the advertised refs.
Clients MUST verify the ZION torrent infohash and pieces before passing the
repository to Git. A client MUST NOT execute hooks, filters, or other programs
from the downloaded repository as part of resolving or cloning the URL.

## 2. `nostr://` clone URLs

When the `git-remote-nostr` helper is installed, Git MUST dispatch a
`nostr://` URL to it using the Git remote-helper mechanism. This specification
defines these forms:

```text
nostr://<naddr>
nostr://<npub-or-nip05>/<identifier>
nostr://<npub-or-nip05>/<relay-hint>/<identifier>
```

`<naddr>` MUST decode to an addressable Nostr event reference for kind `30600`.
The helper MUST use its author, `d` identifier, and any relay hints from that
address to locate and validate the announcement. The referenced event MUST
have the ZIT-11 type `package`.

In the other forms, `<npub-or-nip05>` identifies the author. An `npub` MUST be
decoded to its public key. A NIP-05 identifier MUST be resolved according to
NIP-05, and the helper MUST use the resulting public key as the author. The
`<identifier>` MUST be either a repository handle or a 64-character lowercase
hexadecimal torrent infohash. For a handle, the helper MUST select a valid
announcement by that author whose type is `package` and whose `d` handle
matches exactly. The author-scoped lookup filter is `#a` with
`30600:<author-pubkey>:<handle>` (ZIT-06 §1.1). For an infohash, it MUST select a valid announcement by that author
whose `x[1]` matches exactly.

The optional `<relay-hint>` is one URL path component. A value containing a
scheme MUST be URL-decoded and validated as a Nostr WebSocket relay URL. A
scheme-less host is interpreted as `wss://<relay-hint>`. The helper MUST query
that relay as well as configured relays. Relay hints MUST NOT change the
author, repository handle, or torrent identity.

If resolution produces no matching announcement, or multiple equally ranked
matches, the helper MUST fail with an actionable error. It MUST NOT choose an
announcement from a different author or package type to resolve an ambiguous
handle.

Examples:

```text
nostr://npub15qydau2hjma6ngxkl2cyar74wzyjshvl65za5k5rl69264ar2exs5cyejr/my-repo
nostr://npub15qydau2hjma6ngxkl2cyar74wzyjshvl65za5k5rl69264ar2exs5cyejr/relay.ngit.dev/ngit
nostr://myname@exampledomain.com/my-repo
nostr://myname@exampledomain.com/relay.example.com/my-repo
```

## 3. Resolution and Git behavior

The helper MUST obtain a valid kind `30600` announcement and the torrent
identified by its `x` tag. It SHOULD use the event's `relays` values, the
optional URL host hint in `x`, NIP-05 relay metadata, the relay hint in the
URL, and the client's configured relays as retrieval hints. Hints are
untrusted. The helper MUST verify the event signature, torrent infohash, and
all torrent pieces before exposing the repository to Git.

For a bare repository payload, the helper MUST expose the downloaded bare
repository as a local Git repository. For a bundle payload, it MUST import the
bundle into a local repository using Git's bundle support. It MUST preserve
the refs contained in the published repository and MUST NOT invent refs.

The initial protocol supports clone and fetch only. Push MUST fail clearly;
publishing updated repository snapshots is performed by creating new torrents
and kind `30600` announcements. The helper MAY cache verified torrents by
infohash. A cache entry MUST be keyed by the full SHA-256 infohash and MUST NOT
be reused for a different hash.

## 4. Domain-scoped content paths

These `nostr://` forms are content URLs, not Git clone URLs:

```text
nostr://<domain>/<web-file-handle>
nostr://<domain>/<site-handle>
nostr://<domain>/<site-handle>/<file-path>
```

Examples:

```text
nostr://exampledomain.com/index.html
nostr://exampledomain.com/my-site
nostr://exampledomain.com/my-site/index.html
```

For these forms, a client MUST interpret `<domain>` as a NIP-05 domain scope and
fetch `https://<domain>/.well-known/nostr.json` without a `name` query. It MUST
not follow redirects from this endpoint. It MUST read candidate author public
keys from the response's `names` map and relay hints from its optional
`relays` map. For each candidate author, it MUST query the advertised relays
and its configured relays for matching valid kind `30600` events. An event's
`relays` tag MAY supply additional relay hints.

When the URL has exactly one path component and it ends in `.html`, `.js`, or
`.css`, the client MUST resolve it as a domain-root web file. The
announcement MUST have the ZIT-11 type `file`, and its `d` handle MUST
exactly match the URL component. The optional `m` hint MAY name the media
type (`text/html`, `text/javascript`, or `text/css`). For example, a
publisher can make `nostr://exampledomain.com/index.html` work by announcing
the file as:

```json
["d", "index.html"],
["type", "file"],
["m", "text/html"]
```

The selected torrent MUST contain exactly one root file with that filename.
The file's bytes MUST be verified using its torrent metadata before delivery.
Clients SHOULD use the corresponding media type when serving the file, and
MUST apply their normal security policies for active HTML and JavaScript.

For a one-component path that does not end in `.html`, `.js`, or `.css`, the
component is a ZIT-11 `site` handle (the announcement `d`) and the client MUST serve its root
`index.html`. When the URL has at least two path components, the first
component is a ZIT-11 `site` handle (the announcement `d`) and the remaining components are the file
path within that site's verified torrent file tree. The client MUST match the
site handle exactly.

Each URL MUST resolve to exactly one torrent. If it resolves to no torrent or
more than one torrent, the client MUST fail as ambiguous. For site URLs, it
MUST validate `<file-path>` against the verified torrent file tree. If the
path is omitted or names a directory, the client MUST serve `index.html` in
that directory, as defined by the ZION content-path rules. It MUST reject
traversal and paths that are absent from the torrent.

For each candidate author, if multiple valid snapshots match the same file or
site handle, the client MUST apply the latest-snapshot ordering in Section 1.
If more than one candidate author still resolves to the requested handle, the
URL is ambiguous and MUST fail. A client MUST NOT pick the first match by
response order. NIP-05 identifies candidate keys; it is not proof of the
content's safety or of the availability of its bytes.

## 5. Security considerations

Git repositories are untrusted input. Clients SHOULD apply Git's normal
repository safety checks and MUST NOT automatically run downloaded hooks or
filters. Torrent verification establishes byte integrity against the
announced infohash; it does not establish that the repository is safe or that
the publisher is trustworthy.

NIP-05 documents, relays, relay hints, announcements, and repository handles
may change or be malicious. Clients MUST validate event signatures and
metadata, MUST verify the torrent before exposing its files, and MUST avoid
interpreting relay or URL hints as proof of identity.

## References

- [ZIT-01: ZION Protocol Core](../frontend/node_modules/zion/docs/ZIT-01.md)
- [ZIT-02: Content Metadata and Magnet Links](../frontend/node_modules/zion/docs/ZIT-02.md)
- [ZIT-06: Discovery and Retraction](../frontend/node_modules/zion/docs/ZIT-06.md)
- [ZIT-09: HTTP and Blossom Fallback Interoperability](../frontend/node_modules/zion/docs/ZIT-09.md)
- [ZIT-11: Typed Object Tags](ZIT-11.md)
- [NIP-01: Basic protocol flow](https://github.com/nostr-protocol/nips/blob/master/01.md)
- [NIP-05: Mapping Nostr keys to DNS-based internet identifiers](https://github.com/nostr-protocol/nips/blob/master/05.md)
- [NIP-19: bech32-encoded entities](https://github.com/nostr-protocol/nips/blob/master/19.md)
- [NIP-35: Torrents](https://github.com/nostr-protocol/nips/blob/master/35.md)
- [Blossom BUD-01: Server Requirements and Blob Retrieval](https://github.com/hzrd149/blossom/blob/master/buds/01.md)
- [Blossom BUD-02: Blob Upload](https://github.com/hzrd149/blossom/blob/master/buds/02.md)
- [Blossom BUD-03: User Server List](https://github.com/hzrd149/blossom/blob/master/buds/03.md)
- [Blossom BUD-06: Upload Preflight](https://github.com/hzrd149/blossom/blob/master/buds/06.md)
- [Blossom BUD-10: Blossom URI Schema](https://github.com/hzrd149/blossom/blob/master/buds/10.md)
- [Blossom BUD-11: Server Authentication](https://github.com/hzrd149/blossom/blob/master/buds/11.md)
- [Git remote helpers](https://git-scm.com/docs/gitremote-helpers)
