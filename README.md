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

Torrent manifests use SHA-256 piece digests and a 32-byte info_hash. Magnets currently use urn:btih with 64 hex digits. Wire uses WIRE Protocol with 32-byte content and peer slots. Announcements use kind 30600 with d and x tags. Signaling uses kind 21600 with signed op tags. Kind 5 requests announcement retraction.

## Source ownership

- index.js, dht.js, torrent.js, file.js, magnet.js, wire.js, webrtc.js, routing.js and mediastream.js implement the active torrent path.
- tools.js and nostr-core.mjs implement relay, pool, encoding, event verification and signing utilities.
- client.mjs forwards legacy connect() calls to the same client.
- browserServer.js and sw-zion.js serve torrent file streams under /info_hash. encryption.js provides optional piece encryption helpers.

The older docs describe design proposals and historical implementations. The agreed merge target is in ../../../../specs/nostr-torrent-zion-merge-review.html.

Run npm test and npm run build from frontend/keksas. Automated checks cover the active utility and format paths. Live browser transfer, simultaneous torrents and service-worker playback still require verification.
