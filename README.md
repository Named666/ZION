# Z.I.O.N. - Zero-trust Identity Oriented Network

ZION is a decentralized connectivity project that leverages Bitcoin public keys as Node IDs for secure routing and peer discovery. It's a peer-to-peer network designed for robust and censorship-resistant communication and data sharing.

## Core Concepts

*   **Identity:** Each node in the ZION network is identified by a public key, derived from a private key using the `secp256k1` elliptic curve, the same cryptography that powers Bitcoin. This provides a strong, cryptographic basis for node identity.
*   **Routing:** ZION uses a Chord-like routing table (`routingTable.js`) to maintain a view of the network. This allows for efficient and scalable peer discovery.
*   **Peer Discovery:** Nodes can discover each other through a variety of mechanisms, including:
    *   **Bootstrapping:** Connecting to a known set of initial peers.
    *   **Recursive Search:** Using the `find_node` KRPC message to recursively search for closer nodes to a target ID.
    *   **Peer Exchange (PEX):** Exchanging peer lists with connected peers.
*   **Communication:**
    *   **WebRTC:** Secure, real-time communication between peers is established using WebRTC (`webrtc.js`).
    *   **KRPC:** A lightweight RPC protocol (`krpc.js`) is used for control messages like `ping`, `find_node`, `get_peers`, and `announce_peer`. This is similar to the protocol used in the BitTorrent DHT.
    *   **Peer Wire Protocol (PWP):** For bulk data transfer, such as torrents, ZION uses a protocol similar to BitTorrent's Peer Wire Protocol (`peerWireProtocol.js`).

## Key Components

*   `dhtNode.js`: The core of the ZION node. It manages the node's identity, routing table, peer connections, and the KRPC protocol. It also exposes a WebTorrent-like API for streaming torrents.
*   `routingTable.js`: Implements the Kademlia-like routing table, organizing peers into buckets based on their distance.
*   `webrtc.js`: Handles the creation and management of WebRTC peer connections.
*   `krpc.js`: Implements the KRPC protocol for communication between nodes.
*   `peerWireProtocol.js`: Implements the Peer Wire Protocol for transferring data.
*   `noble-secp256k1.js`: A lightweight and efficient implementation of the `secp256k1` elliptic curve cryptography used for key generation and signing.
*   `torrentStreamer.js` & `torrentStreamUI.js`:  These components provide the functionality to stream torrents directly in the browser, with a UI overlay for progress and peer information.
*   `magnet.js`: A utility for creating magnet links from files.
*   `utils.js`: Contains various utility functions, including `bencode`/`bdecode` for data serialization.

## Getting Started

To run the demo and see ZION in action:

1.  **Serve the files:** You'll need a simple web server to serve the project's static files. Python's built-in HTTP server is a good option.
    ```bash
    python -m http.server 8000
    ```
2.  **Open in your browser:** Navigate to `http://localhost:8000` in your web browser.

## How to Use the Demo

The demo page (`index.html`) provides a simple interface to interact with the ZION network.

### Manual Peer Connection

You can manually connect to another peer using WebRTC signaling.

1.  **Create an Offer:** Click the "Create Offer" button. This will generate a JSON "offer bundle" in the "Your offer/answer will appear here..." text area.
2.  **Share the Offer:** Copy the offer bundle and send it to the peer you want to connect with (e.g., via a messaging app).
3.  **Accept the Offer:** The other peer should paste the offer bundle into their "Paste offer/answer here..." text area and click "Accept Offer". This will generate an "answer bundle".
4.  **Complete the Connection:** The second peer sends the answer bundle back to the first peer. The first peer pastes the answer bundle into their "Paste offer/answer here..." text area and clicks "Submit".

The two peers should now be connected. You will see the peer's ID in the "Peers" list.

### Streaming a Torrent

You can stream a video directly from a magnet link.

1.  **Get a Magnet Link:** Find a magnet link for a video file.
2.  **Paste and Stream:** Paste the magnet link into the "Paste magnet link here..." input field and click "Stream".

The video will start playing in the browser. The `torrentStreamer.js` will fetch the necessary pieces of the torrent from the ZION network.

## Example: Creating a Magnet Link

You can use the `magnet.js` utility to create a magnet link for a file. This is not exposed in the UI, but you can use it programmatically.

```javascript
import { createTorrent } from './magnet.js';

const file = new File(["Hello, world!"], "hello.txt", { type: "text/plain" });

createTorrent([file]).then(result => {
  console.log('Magnet Link:', result.magnet);
});
```

This will output a magnet link that you can then use to share the file on the ZION network.
