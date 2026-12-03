# ZION

The application imports torrent operations from `index.js` and Nostr utilities from `tools.js`. The Vite alias `ZION/tools` resolves to the same utility entry point.

```js
import { NostrDHT } from './index.js';

const npub = await window.nostr.getPublicKey();
const dht = new NostrDHT(npub, {
  signer: window.nostr,
  relays: ['wss://your-relay.example']
});
const torrent = await dht.seed([file]);
await dht.remove(torrent.info_hash);
dht.destroy();
```

Torrent manifests use SHA-256 piece digests and a 32-byte info_hash. Magnets currently use urn:btih with 64 hex digits. Wire uses WIRE Protocol with 32-byte content and peer slots. Announcements use kind 30600 with d and x tags. Signaling uses kind 21600 with signed op tags. Kind 5 requests announcement retraction.

## Source ownership

- index.js, dht.js, torrent.js, file.js, magnet.js, wire.js, webrtc.js, routing.js and mediastream.js implement the active torrent path.
- tools.js and nostr-core.mjs implement relay, pool, encoding, event verification and signing utilities.
- client.mjs is an additional single-relay client with its own connect/subscribe/publish API.
- browserServer.js and sw-zion.js serve torrent file streams under /info_hash. encryption.js provides optional piece encryption helpers.

The older docs describe design proposals and historical implementations. The agreed merge target is in ../../../../specs/nostr-torrent-zion-merge-review.html.

Run npm test and npm run build from frontend/keksas. Automated checks cover the active utility and format paths. Live browser transfer, simultaneous torrents and service-worker playback still require verification.
