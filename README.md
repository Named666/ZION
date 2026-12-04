# ZION · Zero-trust Identity On Nostr

Use one client for relay subscriptions, signed publishing and WebRTC content transfers.

```js
import { NostrDHT } from './index.js';

const client = NostrDHT(relayURL); // or [relayA, relayB]
const stop = client.subscribe([{ kinds: [1], limit: 20 }], { onEvent: renderNote });
// On unmount:
stop();
client.close();
```

Read without a signer. Pass `{ signer }` as the second argument or use the browser extension. `await client.publish(template)` returns the signed event after a relay accepts it. Use `client.seed(files)` and `client.add(magnet)` on the same instance.

## Nostr toolkit

ZION is a modular JavaScript toolkit for Nostr clients and browser peer-to-peer applications. Relay reading and event utilities can be used without starting file transfer. NIP-05 lookup is outside the current scope. NIP-07 signing is supplied by a browser extension or an application signer.

NIP entry points live in separate ZION modules. Use the [API reference](https://named666.github.io/ZION/api.html), the [developer walkthrough](https://named666.github.io/ZION/walkthrough.html), and the [NIP module guide](https://named666.github.io/ZION/nips.html). Each module links to its official NIP; the guides distinguish implemented helpers from larger flows that need application integration.

Package entry points include `@named666/zion/nip77`, `@named666/zion/nip47`, and `@named666/zion/references`.

The data path uses SHA-256 piece digests, 32-byte content identifiers, kind-30600 announcements, signed kind-21600 signaling events, and the WIRE protocol over WebRTC. The 64-hex `urn:btih` magnet form is ZION-specific; it is not a standard BitTorrent v1 info hash.

## Source ownership

- index.js, dht.js, torrent.js, file.js, magnet.js, wire.js, webrtc.js, routing.js and mediastream.js implement the active torrent path.
- tools.js and nostr-core.mjs implement relay, pool, encoding, event verification and signing utilities.
- client.mjs forwards legacy connect() calls to the same client.
- browserServer.js and sw-zion.js serve torrent file streams under /info_hash. encryption.js provides optional piece encryption helpers.

See the [architecture guide](https://named666.github.io/ZION/architecture.html) and [protocol guide](https://named666.github.io/ZION/protocol.html) for current implementation boundaries. Run `npm test` from this repository to run the checked-in regression suite. Live relay behavior depends on the selected relay, while browser-to-browser transfer requires a separate two-client run.
