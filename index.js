// Public ZION torrent and Nostr entry point.
import { DHT } from './dht.js';
export { Torrent } from './torrent.js';
export { DHT } from './dht.js';
export { WebRTCManager } from './webrtc.js';
export { File } from './file.js';
export { createTorrent, parseMagnet, createRoom } from './magnet.js';
export { Wire, WIRE_MSG } from './wire.js';
export { RoutingTable } from './routing.js';
export { toBase64Url, fromBase64Url, toBuffer, fromHex, toHex, devlog, bencode, bdecode } from './utils.js';

// Export Nostr-related modules for integration
export { Relay } from './tools.js';
export { SimplePool } from './tools.js';
export { nip19 } from './tools.js';
export { kinds } from './tools.js';

// Export NIP-AC WebRTC signaling helpers
export {
  createPing, createPong, createConnectRequest, createOffer, createAnswer,
  createCandidate, createAnnouncement, createDeletionRequest,
  decodeSDP, encodeSDP
} from './signaling.js';
/**
 * NostrDHT is a thin ergonomic wrapper around DHT that accepts either a
 * pubkey string or an options object as its first argument. All torrent
 * lifecycle methods (add / seed / remove) are inherited from DHT — do NOT
 * re-implement them here or the base-class behavior (discover-only for
 * downloaders, announce-on-seed only) will silently drift out of sync.
 * In particular, an add() override that calls this.announce() makes
 * DOWNLOADERS publish kind-30600 "I have this content" adverts, which
 * then go stale on abrupt session end and cause erroneous dials.
 */
export class NostrDHT extends DHT {
  constructor(npubOrOpts, opts = {}) {
    let npub = '';
    let options = {};
    if (typeof npubOrOpts === 'string') {
      npub = npubOrOpts;
      options = opts || {};
    } else if (typeof npubOrOpts === 'object' && npubOrOpts !== null) {
      options = npubOrOpts;
      npub = options.npub || '';
    }
    super(npub, options);
    this.peerTorrents = new Map(); // peerId => Torrent

    // Note: wireMessage / connection routing (wire RTT probes + torrent fanout)
    // is already wired in the DHT base class — do not re-register here, or
    // every message would be handled twice.
  }
}
export class ZION extends DHT {}

export { createBrowserServer, registerSW } from './browserServer.js';
export { deriveSharedKey, encryptWithSharedKey, decryptWithSharedKey } from './encryption.js';
export function getDefaultServiceWorkerURL() {
    return new URL('./sw-zion.js', import.meta.url).href;
}
