# ZION — Zero-trust Identity On Nostr

ZION is a frontend Nostr library. The `nostr` branch introduces a browser ES module for reading verified events and publishing through a signer. Its package-sharing design places Nostr identities and SHA-256 package IDs on the same 256-bit Chord ring.

## Independent client roadmap

ZION aims to replace nostr-tools in frontend applications. The production library will own its Nostr APIs and use lower-level cryptographic primitives. The [coverage roadmap](docs/nostr-rpc.html#client-roadmap) defines the pinned compatibility baseline, proposed release gates and optional P2P capabilities.

## Run the existing prototype

The prototype still imports event verification and filter matching from nostr-tools. To run this revision, install `nostr-tools@2` in the consuming app and import the module from this checkout with your bundler. Pass the URL of a relay your app uses.

```js
import { connect } from './client.mjs';

const client = await connect(relayURL);
const unsubscribe = client.subscribe([{ kinds: [1], limit: 20 }], {
  onEvent: event => console.log(event.content),
  onClose: reason => console.log(reason)
});

// Publishing uses the browser's Nostr signer or a signer passed to connect().
await client.publish({
  kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'Hello from ZION'
});

// When the view closes
unsubscribe();
client.close();
```

## Package sharing

The [draft protocol](docs/nostr-rpc.html) defines package identity, signed metadata and provider announcements, relay filters, WebRTC signaling and interoperability gates. The new client entry point runs independently of the older package engine in `index.js`. The engine migration and end-to-end discovery tests are pending.
