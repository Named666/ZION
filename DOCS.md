# ZION documentation map

ZION is a JavaScript Nostr toolkit with an additional browser peer-to-peer content transfer stack. This file is the source-oriented index: the HTML pages are the guided reading experience, while the ZITs specify the custom torrent profile.

## Start here

- [`README.md`](README.md): package overview, quick start, scope and source ownership.
- [`docs/index.html`](docs/index.html): documentation home and navigation.
- [`docs/walkthrough.html`](docs/walkthrough.html): end-to-end client, relay and file workflow.
- [`docs/api.html`](docs/api.html): public entry point, client methods, file and browser helpers.
- [`docs/nips.html`](docs/nips.html): NIP module inventory and support boundaries.
- [`docs/architecture.html`](docs/architecture.html): code ownership and data flow.
- [`docs/protocol.html`](docs/protocol.html): custom event profile, identifiers and transport overview.
- [`docs/relay-lab.html`](docs/relay-lab.html): interactive relay tooling; live behavior depends on external relays.

## ZIT coverage

| ZIT | Scope | Main implementation | HTML guide |
| --- | --- | --- | --- |
| [ZIT-01](docs/ZIT-01.md) | Core profile, event kinds, lifecycle and conformance | `index.js`, `dht.js`, `signaling.js`, `tools.js` | `protocol.html`, `architecture.html` |
| [ZIT-02](docs/ZIT-02.md) | Bencoded metadata, content ID and magnet links | `magnet.js`, `torrent.js`, `utils.js` | `protocol.html`, `api.html` |
| [ZIT-03](docs/ZIT-03.md) | Signed relay signaling and WebRTC session roles | `signaling.js`, `dht.js`, `webrtc.js` | `protocol.html`, `architecture.html` |
| [ZIT-04](docs/ZIT-04.md) | WIRE framing, handshake and message encoding | `wire.js`, `utils.js` | `protocol.html`, `architecture.html` |
| [ZIT-05](docs/ZIT-05.md) | Swarm state, piece scheduling, verification and files | `torrent.js`, `file.js`, `dht.js` | `architecture.html`, `api.html` |
| [ZIT-06](docs/ZIT-06.md) | Discovery, announcement replacement and retraction | `dht.js`, `signaling.js`, `nips/09.js` | `protocol.html`, `architecture.html` |
| [ZIT-07](docs/ZIT-07.md) | Relay publication plus Chord DSHT identity, 256-bit placement, and nested locality tiers | `dht.js`, `routing.js`, `nips/65.js`, `tools.js` | `protocol.html`, `architecture.html` |
| [ZIT-08](docs/ZIT-08.md) | Optional encryption helper and browser serving profile | `encryption.js`, `browserServer.js`, `sw-zion.js` | `api.html`, `architecture.html` |
| [ZIT-13](docs/ZIT-13.md) | Chord-DSHT storage ring, author placement, `dsht_view`, signed storage proofs, peer federation | Relay side: zion-relay `src/core/dsht.c`, `src/storage/storage_dsht.c` | — |
| [ZIT-14](docs/ZIT-14.md) | Web of trust relay admission, vouching, bans, signed relay-hint admission | Relay side: zion-relay `src/nips/wot.c`, `src/storage/storage_participants.c` | — |
| [ZIT-15](docs/ZIT-15.md) | Private direct message admission (NIP-17/NIP-59), participant-only reads, isolation from replication | Relay side: zion-relay `src/nips/nip17.c` | — |

ZIT-01 through ZIT-07 and ZIT-13 through ZIT-15 are drafts. ZIT-08 is explicitly experimental/optional. A ZIT describes the custom ZION interoperability profile; it does not imply the corresponding behavior is implemented or fully conformant. Check the implementation notes in the ZIT and the current source before relying on a requirement.

ZION's intended global discovery path is the Nostr Chord DSHT implemented by compatible relays. For this integration, NIP-11 `self` is the relay node ID; ZION's 64-hex public-key and SHA-256 content keys share the 256-bit placement space. The relay implementation (zion-relay `main`) now uses the raw 32-byte NIP-11 `self` key as the ring position, with no hashed node token; the relay-side storage contract is [ZIT-13](docs/ZIT-13.md). ZION's code has not yet implemented the intended ring lookup and four-tier fallback.

## Source map

| Area | Files | Notes |
| --- | --- | --- |
| Public package surface | `index.js`, `package.json`, `client.mjs` | `index.js` is the root export; `package.json` exposes individual `zion/nipNN` entry points. `client.mjs` preserves a legacy entry point. |
| Nostr event and relay utilities | `tools.js`, `nostr-core.mjs`, `filter.js`, `references.js`, `nips/` | NIP modules are operation-level helpers with varying coverage. An export is not evidence of an end-to-end NIP workflow. |
| Client lifecycle and peer discovery | `dht.js`, `event-emitter.js`, `signaling.js` | Relay control plane, announce/discovery, sessions, retries and torrent coordination. `NostrDSHT` is currently a thin client wrapper; it does not yet integrate with the relay Chord DSHT. |
| Content identity and transfer | `magnet.js`, `torrent.js`, `file.js`, `wire.js`, `routing.js`, `utils.js` | ZION-specific metadata and WIRE; SHA-256 piece digests and 32-byte content IDs are not BitTorrent v1 compatibility. |
| WebRTC | `webrtc.js` | Peer connection and data-channel setup; network reachability depends on ICE configuration and topology. |
| Chord ring helper | `routing.js` | Current helper is legacy/incomplete relative to the intended relay DSHT contract: secp256k1-order arithmetic and three groups, with no relay DSHT lookup or global fallback. See ZIT-07 §8 for the intended `2^256` ring and `<36 / <72 / <216 / global` widening. |
| Typed objects (ZIT-11) | `typed-object.js`, `signaling.js`, `dht.js` | `typedObjectTag` / `readTypedObject` validate the `["type", category, handle]` tag; `seed(files, { object })` stores it and announcements carry it. Discovery does not match on `type`. See ZIT-11 §6. |
| Browser serving and media | `browserServer.js`, `sw-zion.js`, `mediastream.js` | Optional service-worker HTTP range bridge and browser media helpers. |
| Optional crypto | `encryption.js` | Standalone ECDH/AES-GCM helpers; not automatically used by signaling or WIRE. |

## Checked-in regression coverage

`npm test` runs the Node test files in `tests/`. They cover core interoperability, NIP-19/NIP-35 interoperability and exports, relay subscription paths, filter pools, publish routing, and stale announcement deletion. They are regression tests, not a complete conformance suite. They do not establish live-relay compatibility, browser service-worker behavior, cross-browser WebRTC transfers, or security review of the optional encryption profile.

## Documentation maintenance

When public exports or package subpaths change, update `docs/api.html` and `docs/nips.html`. When metadata, event tags, signaling, WIRE, swarm verification, retraction, or relay routing changes, compare the implementation with the corresponding ZIT and update `docs/protocol.html` or `docs/architecture.html`. Keep experimental boundaries visible. Avoid describing proposed ZIT behavior as implemented behavior.
