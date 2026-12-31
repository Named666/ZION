# ZION — Zero-trust Identity On Nostr

ZION is a modular JavaScript toolkit for Nostr relay clients and browser peer-to-peer content transfer. The same package supports read-only relay use, signed event publishing, and an optional torrent-style WebRTC stack.

```js
import { NostrDSHT } from './index.js';

const client = NostrDSHT(relayURL); // or an array of relay URLs
const stop = client.subscribe([{ kinds: [1], limit: 20 }], {
  onEvent: renderNote,
  onClose: console.warn
});

// When the view is removed:
stop();
client.close();
```

Reading does not require a signer. Supply `{ signer }` as the second argument for publishing and peer announcements; the signer exposes `getPublicKey()` and `signEvent(template)`. In a browser, a NIP-07 extension commonly provides this interface as `window.nostr`.

## Documentation

- [Documentation home](docs/index.html)
- [Developer walkthrough](docs/walkthrough.html)
- [API reference](docs/api.html)
- [NIP module guide](docs/nips.html)
- [Architecture](docs/architecture.html)
- [Protocol overview](docs/protocol.html)
- [ZIT coverage and source map](DOCS.md)

The ZION Interoperability Texts are in [`docs/`](docs/). ZIT-01 through ZIT-07 and ZIT-13 through ZIT-15 are drafts; ZIT-08 is experimental and optional. They define a custom content-transfer profile. They should not be read as proof that every specified behavior is implemented or interoperable—check the implementation notes and source.

## Content transfer profile

Use `client.seed(files)` to hash/import local files and publish an announcement, or `client.add(magnet)` to start a download. `await client.publish(template)` returns the signed event after relay acceptance. Files can be read progressively through their async iterator or Web `ReadableStream`.

The current profile uses SHA-256 piece digests, a 32-byte SHA-256 content identifier, kind-30600 announcements, kind-21600 signaling events, and ZION's WIRE protocol over WebRTC. Its 64-hex `urn:256ih` magnet form is ZION-specific; it is not a standard BitTorrent v1 info hash. The optional shared-key encryption helpers are not automatically used by signaling or WIRE.

## Relay Chord DSHT

ZION is intended to work with the Nostr Chord DSHT implemented by compatible
Nostr relays. The relay DSHT locates directory records; ZION then validates
those records and uses its Nostr and WebRTC flows. Both layers must agree on
one ring coordinate: the relay's NIP-11 `self` public key is its Chord node ID,
and a public key or SHA-256 content hash is a 32-byte key in the same unsigned
256-bit ring. Relay selection widens through nested RTT tiers `<36 ms`, `<72
ms`, `<216 ms`, then global fallback. See [ZIT-07 §8](docs/ZIT-07.md#8-nostr-chord-dsht-integration).

This is the intended contract, not the current code behavior. `NostrDSHT` is
presently a thin wrapper over `DHT`; `routing.js` still uses the secp256k1
curve order and three local groups, with no relay DSHT lookup or global
fallback. The companion [relay DSHT design](../../backend/nostrogotho/docs/CHORD-DSHT.html)
described a federation-scoped node token. The relay implementation
(zion-relay `main`) now uses the raw 32-byte NIP-11 `self` key, and the
relay-side storage contract is [ZIT-13](docs/ZIT-13.md).

## Source ownership

- `index.js` defines the package root API and re-exports NIP modules.
- `dht.js`, `signaling.js`, and `webrtc.js` implement relay discovery, session setup, and peer lifecycle.
- `magnet.js`, `torrent.js`, `file.js`, `wire.js`, and `routing.js` implement metadata, transfer, and local piece access.
- `tools.js`, `nostr-core.mjs`, `filter.js`, and `nips/` provide relay, event, filter, encoding, and NIP helpers.
- `browserServer.js` and `sw-zion.js` provide optional same-origin browser serving; `mediastream.js` provides browser media helpers; `encryption.js` provides standalone optional encryption helpers.

Run `npm test` in this directory for the checked-in Node regression suite. It does not replace live relay, browser service-worker, or two-peer WebRTC validation.
