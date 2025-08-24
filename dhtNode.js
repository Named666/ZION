// dhtNode.js

import { RoutingTable } from './routingTable.js';
import { WebRTCManager } from './webrtc.js';
import { bdecode, bencode, EventEmitter, devlog, toHex, toMnemonic } from './utils.js';
import { KRPC } from './krpc.js';
import { PeerWireProtocol, PWP_MSG } from './peerWireProtocol.js';
import * as secp from './noble-secp256k1.js';
import { parseMagnet } from './magnet.js';


// DHT class: Custom EventEmitter-based, WebTorrent-style API
export class DHT extends EventEmitter {

    /**
     * @param {Uint8Array|null} privateKey
     * @param {string|null} trackerUrl - Optional WebSocket tracker URL
     * @param {function(string, string):void} onConnectionStateChange - Callback for connection state changes
     */
    constructor(privateKey = null, trackerUrl = null, onConnectionStateChange = null) {
        super();
        // --- Identity ---
        this.privateKey = privateKey || this._generatePrivateKey();
        this.mnemonic = toMnemonic(this.privateKey);
        this.publicKey = this._derivePublicKey(this.privateKey);
        this.nodeId = this._deriveNodeId(this.privateKey);

        // --- Routing Table ---
        this.routingTable = new RoutingTable();

        // --- PeerWireProtocol management ---
        this._peerPWP = new Map(); // nodeId -> PeerWireProtocol
        // upload/download stats for choking algorithm
        this._peerReceivedWindows = new Map(); // peerId -> [{ts, bytes}, ...]
        this._peerUploadedWindows = new Map(); // peerId -> [{ts, bytes}, ...]
        this._optimisticUnchoke = null;
        this._lastUnchoked = new Set();
        this.maxUploads = 4; // number of unchoke slots (not counting optimistic)

        // --- WebRTC ---
        // Allow passing a callback for connection state changes
        this.webrtc = new WebRTCManager(
            this.nodeId,
            (nodeId, dc) => this._setupPeerConnection(nodeId, dc),
            onConnectionStateChange || ((nodeId, state) => {})
        );

        // --- Tracker (optional) ---
        this.trackerUrl = trackerUrl;
        this.trackerSocket = null;
        this.trackerReconnectInterval = null;

        if (this.trackerUrl) {
            this._connectToTracker();
        }

        // --- Torrent InfoHash Peers ---
        this.infoHashPeers = new Map();

        // --- Piece State ---
        this.torrents = new Map();
        this.peerPieceMaps = new Map();
        this.torrentMetadata = new Map();
        this.maxConcurrentRequests = 5;
        this.requestTimeoutMs = 3000; // drop/reassign peers that don't respond fast enough
        // BITFIELDs received before metadata/torrent exist
        this._pendingBitfields = new Map(); // infoHash -> Map(peerId -> Uint8Array)
        // Track which peers we've sent INTERESTED to (avoid spamming)
        this._interestedPeers = new Set();
        // Per-peer in-flight assignment to balance requests; key `${infoHash}:${peerId}` -> { pieceIndex, ts }
        this._peerInflight = new Map();

        // --- WebTorrent-style events ---
        // 'peer', 'metadata', 'download', 'done', 'error'

        // --- KRPC Handler ---
        this.krpc = new KRPC(this);
        // Expose KRPC query methods for direct use
        this.handleKRPC = (fromNodeId, msg) => this.krpc.handleKRPC(fromNodeId, msg);
        this.krpcQuery = (toNodeId, q, args, onResponse) => this.krpc.krpcQuery(toNodeId, q, args, onResponse);
        this.ping = (toNodeId, args = {}, onResponse) => this.krpc.krpcQuery(toNodeId, 'ping', args, onResponse);
        this.findNode = (toNodeId, args = {}, onResponse) => this.krpc.krpcQuery(toNodeId, 'find_node', args, onResponse);
        this.getPeers = (toNodeId, args = {}, onResponse) => this.krpc.krpcQuery(toNodeId, 'announce', args, onResponse);
        this.announcePeer = (toNodeId, args = {}, onResponse) => this.krpc.krpcQuery(toNodeId, 'announce_peer', args, onResponse);

        // Relay signaling helpers
        this.relayOffer = (targetNodeId, offer, cb) => this.krpc.krpcQuery(targetNodeId, 'relay_offer', { target: targetNodeId, offer }, cb);
        this.relayAnswer = (targetNodeId, answer, cb) => this.krpc.krpcQuery(targetNodeId, 'relay_answer', { target: targetNodeId, answer }, cb);
        this.relayCandidate = (targetNodeId, candidate, cb) => this.krpc.krpcQuery(targetNodeId, 'candidate', { target: targetNodeId, candidate }, cb);

        // Listen for incoming relay messages (from KRPC)
        if (this.webrtc && this.webrtc.onDataChannel) {
            const origOnDataChannel = this.webrtc.onDataChannel;
            this.webrtc.onDataChannel = (nodeId, dc) => {
                if (origOnDataChannel) origOnDataChannel(nodeId, dc, dc && dc.label);
                if (dc) {
                    const label = dc.label || null;
                    if (label) {
                        if (!this.infoHashPeers.has(label)) {
                            this.infoHashPeers.set(label, new Set());
                        }
                        const set = this.infoHashPeers.get(label);
                        if (!set.has(nodeId)) {
                            set.add(nodeId);
                            devlog('[DHT] Added peer:', nodeId, 'for:', label);
                        }
                    }
                    dc.addEventListener('message', (event) => {
                        // message handling delegated to _setupPeerConnection
                    });
                }
            };
        }
        // Start choking/unchoke scheduler
        try {
            this._chokeInterval = setInterval(() => this._evaluateChoking(), 10000);
            this._optimisticInterval = setInterval(() => this._rotateOptimisticUnchoke(), 30000);
        } catch (e) {
            // environments without timers will skip
        }
    }
    
    // --- Peer Management ---
    addPeer(peerInfo) {
        this.routingTable.addPeer(peerInfo);
        this.emit('peer', peerInfo);
    }
    removePeer(nodeId) {
        this.routingTable.removePeer(nodeId);
        this.emit('peerLost', nodeId);
    }
    updateClusters() {
        this.routingTable.updateClusters();
    }
    findNextHop(targetId) {
        return this.routingTable.findNextHop(targetId);
    }
    getParallelHops(targetId, p = 3) {
        return this.routingTable.getParallelHops(targetId, p);
    }
    evictStaleEntries(maxAgeMs = 60000) {
        this.routingTable.evictStaleEntries(maxAgeMs);
    }
    reactiveCacheUpdate(peerInfo) {
        peerInfo.lastSeen = Date.now();
        this.addPeer(peerInfo);
    }
    

    /**
     * Retrieve the current peer list for a topic/content from the WebSocket tracker,
     * falling back to DHT KRPC announce if the tracker is unavailable or times out.
     * @param {string} infoHash
     * @returns {Promise<Array<{id: string}>>}
     */
    getTrackerPeers(info) {
        let infoHash = ''
        // Check if it's a magnet link or an infoHash using regex (infoHash is 66 hex chars, magnet link always has 'magnet' in the string)
        if (info.startsWith('magnet:')) {
            infoHash = parseMagnet(info);
            if (!infoHash) return Promise.reject(new Error('Invalid magnet link'));
        } else if (/^[a-fA-F0-9]{66}$/.test(info)) {
            infoHash = info;
        } else {
            return Promise.reject(new Error('Invalid infoHash or metadata identifier'));
        }
        const tryTracker = () => {
            return new Promise((resolve, reject) => {
                if (!this.trackerSocket || this.trackerSocket.readyState !== 1) {
                    return reject(new Error('WebSocket tracker not connected'));
                }
                const handler = (event) => {
                    try {
                        const msg = JSON.parse(event.data);
                        if (msg.q === 'announce' && msg.a && msg.a.infoHash === infoHash) {
                            this.trackerSocket.removeEventListener('message', handler);
                            resolve(msg.a.peers);
                        } else if (msg.error) {
                            this.trackerSocket.removeEventListener('message', handler);
                            reject(new Error(msg.error));
                        }
                    } catch (e) {
                        console.error('[DHT] Error parsing tracker message:', e);
                    }
                };
                this.trackerSocket.addEventListener('message', handler);
                devlog('[DHT] Requesting peers from tracker for infoHash:', infoHash);
                this.announceToTracker(infoHash);
            });
        };

        // Fallback to DHT announce
        const tryDHT = () => {
            return new Promise((resolve, reject) => {
                // Use our own nodeId as the target for announce
                this.krpcQuery(this.nodeId, 'announce', { id: this.nodeId, infoHash: infoHash }, (resp) => {
                    if (resp && resp.r && Array.isArray(resp.r.values)) {
                        resolve(resp.r.values);
                    } else {
                        resolve([]);
                    }
                });
                // Optionally add a timeout for DHT as well
                setTimeout(() => resolve([]), 7000);
            });
        };

        return tryTracker().catch((e) => {
            try {
                this._connectToTracker();
            } catch (trackerError) {
                console.error('[DHT] Tracker connection failed:', trackerError);
            }
            return tryDHT();
        });
    }
    
    _handleTrackerMessage(msg) {
        devlog('[DHT] Tracker message:', msg);
        if (msg.a && msg.a.id) {
            this.handleKRPC(msg.a.id, msg);
        } else if (msg.r && msg.r.id) {
            this.handleKRPC(msg.r.id, msg);
        }
    }
    
    announceToTracker(infoHash) {
        if (!this.trackerSocket || this.trackerSocket.readyState !== WebSocket.OPEN) {
            return false;
        }
        this.krpcQuery(this.nodeId, 'announce', { id: this.nodeId, infoHash: infoHash });
        return true;
    }

    /**
     * Setup PeerWireProtocol and data channel handlers for a peer connection.
     * @private
     */
    _setupPeerConnection(nodeId, dc) {
        devlog('[WebRTC] Setting up PeerWireProtocol for peer', nodeId, dc);
        // Derive infoHash from the datachannel label when available
        const infoHash = dc && dc.label ? dc.label : null;
        // Always use PeerWireProtocol for binary messages
        const peerPWP = new PeerWireProtocol(
            infoHash, // infoHash set per torrent
            nodeId, // peerId
            (buf) => {
                if (dc.readyState === 'open') {
                    dc.send(buf);
                } else {
                    // Optionally, queue or drop if not open
                    console.warn('Tried to send on closed datachannel');
                }
            }
        );
        // Key by nodeId so sendPieceMessage and lookups are consistent
        this._peerPWP.set(nodeId, peerPWP);

        dc.onmessage = async (event) => {
            const data = event.data;
            // Binary path: ArrayBuffer or Blob
            try {
                if (data instanceof ArrayBuffer) {
                    peerPWP.receiveData(new Uint8Array(data), (msg) => this._onPWPMessage(nodeId, msg, peerPWP));
                    return;
                }
                // Some browsers deliver binary as Blob; convert to ArrayBuffer
                if (data && typeof data.arrayBuffer === 'function') {
                    const ab = await data.arrayBuffer();
                    peerPWP.receiveData(new Uint8Array(ab), (msg) => this._onPWPMessage(nodeId, msg, peerPWP));
                    return;
                }
            } catch (e) {
                console.error('[WebRTC] Failed to handle binary message:', e);
                return;
            }
            // Fallback: treat as KRPC or JSON text
            let isKRPC = false;
            let msg = null;
            try {
                if (typeof data === 'string' || data instanceof String) {
                    try {
                        const bin = new Uint8Array([...data].map(c => c.charCodeAt(0)));
                        msg = bdecode(bin);
                        isKRPC = (msg && msg.y);
                    } catch (e) {
                        isKRPC = false;
                    }
                }
                if (!isKRPC) {
                    msg = JSON.parse(data);
                }
            } catch (e) {
                console.error('[WebRTC] Failed to parse message:', data, e);
                return;
            }
            if (isKRPC) {
                devlog('[WebRTC] Received KRPC message:', msg);
                this.handleKRPC(nodeId, msg);
            } else {
                console.warn('[WebRTC] Received non-PWP message:', data);
            }
        };
        // Only send handshake when channel is open
        if (dc.readyState === 'open') {
            peerPWP.sendHandshake();
        } else {
            const current_open = dc.onopen;
            dc.onopen = () => {
                if (current_open) current_open();
                peerPWP.sendHandshake();
            };
        }
    }

    /**
     * Register a callback for when a piece is received for a given infoHash.
     * @param {string} infoHash
     * @param {function(pieceIndex: number, data: Uint8Array, totalPieces: number):void} cb
     */
    // WebTorrent-style event registration is handled by EventEmitter
    /**
     * Helper: Stream a torrent file to a DOM element (video, audio, img, etc.)
     * @param {string} magnet - Magnet link
     * @param {HTMLElement} element - Target DOM element
     * @param {object} [opts]
     * @param {string|null} [opts.filename=null] - Optional file name within the torrent
     * @returns {import('./torrent').Torrent}
     */
    stream(magnet, element, opts = {}) {
        // Use global Torrent if present; otherwise instruct caller to use streamFile (async) or ensure bundler imports torrent.js
        const TorrentCtor = (typeof window !== 'undefined' && window.Torrent) ? window.Torrent : null;
        if (!TorrentCtor) {
            throw new Error('Torrent class not found. Use streamFile() or ensure ./torrent.js is imported so Torrent is available.');
        }
        if (!element || !(element instanceof HTMLElement)) {
            throw new Error('Invalid target element for streaming.');
        }
        const torrent = new TorrentCtor({
            magnet,
            element,
            filename: opts.filename || null,
            node: this
        });
        // Forward Torrent events to DHT (for global listeners)
        torrent.onMetadata = (...args) => this.emit('metadata', ...args);
        torrent.onBufferUpdate = (...args) => this.emit('download', ...args);
        torrent.onDone = (...args) => this.emit('done', ...args);
        torrent.onError = (...args) => this.emit('error', ...args);
        return torrent;
    }

    /**
     * Stream a specific file from a torrent into a media/image element.
     * @param {HTMLElement} element - Target element (video, audio, img, etc.)
     * @param {string} filename - File path/name inside the torrent
     * @param {string} magnet - Magnet link
     * @returns {import('./torrent').Torrent}
     */
    async streamFile(element, filename, magnet) {
        const { Torrent } = await import('./torrent.js');
        if (!element || !(element instanceof HTMLElement)) {
            throw new Error('Invalid target element for streaming.');
        }
        return new Torrent({ magnet, element, filename, node: this });
    }

    /**
     * Download a specific file from a torrent as a browser ReadableStream of Uint8Array chunks.
     * Chunks are emitted in-order and trimmed to the exact file boundaries.
     * @param {string} filename - File path/name inside the torrent
     * @param {string} magnet - Magnet link
     * @returns {ReadableStream<Uint8Array>}
     */
    async downloadFile(filename, magnet) {
        const { Torrent } = await import('./torrent.js');
        // Use a lightweight, detached element to avoid MediaSource or DOM side-effects
        const placeholder = (typeof document !== 'undefined') ? document.createElement('div') : null;
        const t = new Torrent({ magnet, element: placeholder, filename, node: this });
        // Expose a ReadableStream that yields file bytes in order as pieces arrive
        if (typeof t.createReadableStream !== 'function') {
            throw new Error('Torrent.createReadableStream is not available in this build.');
        }
        return t.createReadableStream();
    }

    /**
     * Set the current playback position (relative piece index) for a given infoHash.
     * Used to prioritize piece requests near playback.
     * @param {string} infoHash
     * @param {number} relIndex
     */
    setPlaybackPosition(infoHash, relIndex) {
        if (!this._playbackPositions) this._playbackPositions = new Map();
        this._playbackPositions.set(infoHash, relIndex);
    }

    /**
     * @param {Uint8Array|null} privateKey
     * @param {string|null} trackerUrl - Optional WebSocket tracker URL
     * @param {function(string, string):void} onConnectionStateChange - Callback for connection state changes
     */


    // --- Piece Protocol Messaging (PWP) ---
    sendPieceMessage(toNodeId, type, infoHash, payload = {}) {
        devlog('[DHT] Sending PWP message:', type, 'to', toNodeId, 'for infoHash', infoHash);
        if (!toNodeId) {
            devlog('[DHT] Cannot send PWP message: toNodeId is undefined', { type, infoHash });
            return;
        }
        const pwp = this._peerPWP.get(toNodeId);
        if (!pwp) {
            devlog('[DHT] Cannot send PWP message: no PWP instance for peer', { toNodeId, type, infoHash });
            return;
        }
        switch (type) {
            case 'bitfield':
                {
                    const bfArr = payload.bitfield instanceof Uint8Array ? Array.from(payload.bitfield) : payload.bitfield;
                    const packed = this._packBitfield(bfArr);
                    devlog('[DHT] TX BITFIELD', { to: toNodeId, infoHash, bitfieldArray: bfArr, packedBytes: Array.from(packed) });
                    pwp.sendBitfield(packed);
                }
                break;
            case 'have':
                pwp.sendHave(payload.pieceIndex);
                break;
            case 'request':
                {
                    const t = this.torrents.get(infoHash);
                    const begin = (payload.offset != null) ? payload.offset : 0;
                    
                    // Calculate actual piece size considering file boundaries
                    const actualPieceLen = this._getActualPieceSize(infoHash, payload.pieceIndex);
                    
                    // For our protocol, request the full remaining piece by default (aligns with RX PIECE storing whole piece)
                    const length = (payload.length != null) ? payload.length : Math.max(0, actualPieceLen - begin);
                    devlog('[DHT] TX REQUEST', { piece: payload.pieceIndex, begin, length, actualPieceLen, to: toNodeId });
                    pwp.sendRequest(payload.pieceIndex, begin, length);
                }
                break;
            case 'piece':
                pwp.sendPiece(payload.pieceIndex, payload.offset || 0, new Uint8Array(payload.data));
                break;
            case 'cancel':
                pwp.sendCancel(payload.pieceIndex, payload.offset || 0, payload.length || 0);
                break;
            case 'metadata_request':
                if (typeof payload.pieceIndex === 'number') pwp.sendMetadataRequest(payload.pieceIndex);
                break;
            case 'metadata_data':
                if (typeof payload.pieceIndex === 'number' && payload.data && typeof payload.totalSize === 'number') {
                    pwp.sendMetadataData(payload.pieceIndex, payload.totalSize, new Uint8Array(payload.data));
                }
                break;
            case 'metadata_reject':
                if (typeof payload.pieceIndex === 'number') pwp.sendMetadataReject(payload.pieceIndex);
                break;
        }
    }

    /**
     * Handle incoming PeerWireProtocol messages in a modular way.
     * @private
     */
    _onPWPMessage(fromNodeId, msg, pwp) {
        if (msg.type === 'handshake') {
            // Optionally respond with handshake or process infoHash/peerId
            // pwp.sendHandshake();
            // Send extension handshake (BEP-10)
            // Advertise ut_metadata mapping and metadata_size if known
            let ih = null;
            try {
                ih = (msg.infoHash instanceof Uint8Array) ? Array.from(msg.infoHash).map(b=>b.toString(16).padStart(2,'0')).join('') : (typeof msg.infoHash === 'string' ? msg.infoHash : null);
                pwp.infoHash = msg.infoHash instanceof Uint8Array ? msg.infoHash : (typeof msg.infoHash === 'string' ? new Uint8Array(msg.infoHash.match(/.{1,2}/g).map(h=>parseInt(h,16))) : pwp.infoHash);
            } catch {}
            const knownMeta = ih ? this.torrentMetadata.get(ih) : null;
            let metadata_size = 0;
            if (knownMeta) {
                if (knownMeta.raw && typeof knownMeta.raw.length === 'number') {
                    metadata_size = knownMeta.raw.length;
                } else if (knownMeta.info) {
                    try { metadata_size = bencode(knownMeta.info).length; } catch {}
                }
            }
            pwp.sendExtHandshake({ m: { ut_metadata: 2 }, metadata_size });
            // If we don't have metadata, immediately request it
            if (!knownMeta) {
                // Request first piece; subsequent requests will follow once size is known
                //pwp.sendMetadataRequest(0);
            }
            // If we are already tracking this torrent (seeding or resumed), send our bitfield now
            if (ih && this.torrents.has(ih)) {
                const torrent = this.torrents.get(ih);
                if (!this.peerPieceMaps.has(ih)) this.peerPieceMaps.set(ih, new Map());
                // Mark remote peer entry with unknown bitfield until we receive theirs
                this.peerPieceMaps.get(ih).set(fromNodeId, this.peerPieceMaps.get(ih).get(fromNodeId) || null);
                // Send our current availability
                this.sendPieceMessage(fromNodeId, 'bitfield', ih, { bitfield: Array.from(torrent.bitfield) });
            }
            return;
        }
        if (msg.type === 'message') {
            this._handlePWPMessage(fromNodeId, msg, pwp);
        }
    }

    // Handle incoming PWP messages (modular, uses PeerWireProtocol)
    _handlePWPMessage(fromNodeId, msg, pwp) {
        // Map PWP message ids to piece protocol logic
        // See peerWireProtocol.js for message structure
        // This handler is called for every PWP message
        // You may want to map infoHash from handshake or extension handshake
        // Normalize infoHash to hex string for map lookups
        let ihHex = null;
        if (pwp.infoHash) {
            if (pwp.infoHash instanceof Uint8Array) {
                ihHex = toHex(pwp.infoHash);
            } else if (typeof pwp.infoHash === 'string') {
                ihHex = pwp.infoHash;
            }
        }
        let torrent = ihHex ? this.torrents.get(ihHex) : null;
        if (msg.id === undefined) return;
        switch (msg.id) {
            case PWP_MSG.CHOKE:
                // Optionally handle
                break;
            case PWP_MSG.UNCHOKE:
                // Remote unchoked us: start requesting pieces
                devlog('[DHT] RX UNCHOKE', { from: fromNodeId, infoHash: ihHex });
                        if (ihHex) this._requestMissingPiecesAsync(ihHex);
                break;
            case PWP_MSG.INTERESTED:
                // Peer wants to download from us: consider unchoking immediately
                devlog('[DHT] RX INTERESTED', { from: fromNodeId, infoHash: ihHex });
                try {
                    // If we have free slots, unchoke right away for responsiveness
                    const currentUnchoked = this._lastUnchoked.size;
                    if (currentUnchoked < this.maxUploads) {
                        try { pwp.sendUnchoke(); } catch {}
                        this._lastUnchoked.add(fromNodeId);
                    } else {
                        // Fall back to scheduler decision
                        this._evaluateChoking();
                    }
                } catch {}
                break;
            case PWP_MSG.NOT_INTERESTED:
                // Peer no longer wants data: choke and free the slot
                devlog('[DHT] RX NOT_INTERESTED', { from: fromNodeId, infoHash: ihHex });
                // try {
                //     if (this._lastUnchoked.has(fromNodeId)) {
                //         try { pwp.sendChoke(); } catch {}
                //         this._lastUnchoked.delete(fromNodeId);
                //     }
                // } catch {}
                break;
            case PWP_MSG.HAVE:
                if (!torrent || !ihHex) return;
                if (!this.peerPieceMaps.has(ihHex)) this.peerPieceMaps.set(ihHex, new Map());
                {
                    let peerMap = this.peerPieceMaps.get(ihHex);
                    let bf = peerMap.get(fromNodeId) || new Uint8Array(torrent.totalPieces);
                    bf[msg.index] = 1;
                    peerMap.set(fromNodeId, bf);
                }
                devlog('[DHT] RX HAVE', { from: fromNodeId, piece: msg.index, infoHash: ihHex });
                // Update interest since availability changed
                this._updateInterestForPeer(fromNodeId, ihHex);
                this._requestMissingPiecesAsync(ihHex);
                break;
            case PWP_MSG.BITFIELD:
                if (!ihHex) return;
                if (!torrent) {
                    // Cache until startSwarm is called for this infoHash
                    if (!this._pendingBitfields.has(ihHex)) this._pendingBitfields.set(ihHex, new Map());
                    this._pendingBitfields.get(ihHex).set(fromNodeId, msg.bitfield);
                    return;
                }
                if (!this.peerPieceMaps.has(ihHex)) this.peerPieceMaps.set(ihHex, new Map());
                {
                    // Normalize raw bitfield bytes into per-piece availability array
                    const normalized = this._normalizeBitfield(msg.bitfield, torrent.totalPieces);
                    this.peerPieceMaps.get(ihHex).set(fromNodeId, normalized);
                    const avail = normalized.reduce((s, v) => s + (v ? 1 : 0), 0);
                    devlog('[DHT] RX BITFIELD', { from: fromNodeId, infoHash: ihHex, availablePieces: avail, total: torrent.totalPieces, rawBitfield: Array.from(msg.bitfield), normalizedBitfield: Array.from(normalized) });
                }
                // Let the peer know we're interested only if they have something we need
                this._updateInterestForPeer(fromNodeId, ihHex);
                this._requestMissingPiecesAsync(ihHex);
                break;
            case PWP_MSG.REQUEST:
                // devlog('[DHT] RX REQUEST', { from: fromNodeId, infoHash: ihHex, piece: msg.index, begin: msg.begin, length: msg.length });
                if (!torrent) {
                    devlog('[DHT] REQUEST rejected: no torrent', { infoHash: ihHex });
                    return;
                }
                if (!torrent.pieces || !torrent.pieces.has(msg.index)) {
                    devlog('[DHT] REQUEST rejected: piece not available', { piece: msg.index, availablePieces: torrent.pieces ? Array.from(torrent.pieces.keys()).slice(0, 10) : [] });
                    return;
            }
            
                // Clamp begin and length against actual piece size derived from metadata/files
                const expectedPieceLen = this._getActualPieceSize(ihHex, msg.index);
                const begin = Math.max(0, Math.min(msg.begin >>> 0, expectedPieceLen));
                // If peer sent 0 or invalid length, default to 16 KiB (or remaining)
                const reqLen = (msg.length && msg.length > 0) ? msg.length >>> 0 : Math.min(16384, Math.max(0, expectedPieceLen - begin));
                const end = Math.min(begin + reqLen, expectedPieceLen);
                if (end <= begin) {
                    devlog('[DHT] REQUEST rejected: invalid range', { piece: msg.index, begin, reqLen, expectedPieceLen });
                    return;
                }
                const pieceData = torrent.pieces.get(msg.index);
                try {
                    //devlog('[DHT] TX PIECE', { to: fromNodeId, piece: msg.index, begin, requestedLength: msg.length, sentLength: pieceData.length, pieceSize: pieceData.length, expectedPieceLen, pieceData });
                    pwp.sendPiece(msg.index, begin, pieceData);
                    // Track upload bytes to peer for choke decisions when seeding
                    if (pieceData && pieceData.length) this._recordPeerUploaded(fromNodeId, pieceData.length);
                } catch (e) { devlog('[DHT] sendPiece error', e); }
                
                break;
            case PWP_MSG.PIECE:
                {   
                    const payloadLen = msg && msg.payload ? msg.payload.length : 0;
                    // devlog('[DHT] RX PIECE', { from: fromNodeId, infoHash: ihHex, piece: msg.index, begin: msg.begin, payloadLength: payloadLen });
                    if (!torrent || !ihHex) {
                        devlog('[DHT] PIECE rejected: no torrent or infoHash', { torrent: !!torrent, ihHex });
                        return;
                    }
                    if (!msg.payload || !(msg.payload instanceof Uint8Array) || msg.payload.length === 0) {
                        devlog('[DHT] PIECE rejected: invalid payload', { piece: msg.index });
                        return;
                    }
                    const expectedPieceLength = this._getActualPieceSize(ihHex, msg.index);
                    let pieceData = msg.payload;
                    // If payload includes 8-byte header (index+begin), strip it when lengths match
                    if (pieceData.length === expectedPieceLength + 8) {
                        try {
                            const dv = new DataView(pieceData.buffer, pieceData.byteOffset, 8);
                            const idx = dv.getUint32(0); const beg = dv.getUint32(4);
                            if (idx === (msg.index >>> 0) && beg === (msg.begin >>> 0)) {
                                pieceData = pieceData.slice(8);
                            }
                        } catch {
                            devlog('[DHT] PIECE header strip error', { piece: msg.index });
                            // If header strip fails, keep original payload
                        }
                    }
                    // If still not exact, clamp to expected size when possible
                    if (expectedPieceLength > 0) {
                        if (pieceData.length > expectedPieceLength) pieceData = pieceData.slice(0, expectedPieceLength);
                        // Accept shorter-than-expected but log
                        if (pieceData.length !== expectedPieceLength) {
                            devlog('[DHT] PIECE size differs from expected', { piece: msg.index, got: pieceData.length, expectedPieceLength });
                        }
                    }
                    // Record received bytes for choking algorithm
                    this._recordPeerReceived(fromNodeId, pieceData.length);
                    // Store piece and update bitfield
                    if (!torrent.pieces) torrent.pieces = new Map();
                    torrent.pieces.set(msg.index, pieceData);
                    if (torrent.bitfield && msg.index >= 0 && msg.index < torrent.bitfield.length) {
                        torrent.bitfield[msg.index] = 1;
                    }
                    // Clear in-flight bookkeeping
                    if (torrent.requestedPieces) torrent.requestedPieces.delete(msg.index);
                    if (torrent.requestedTimestamps) torrent.requestedTimestamps.delete(msg.index);
                    // Clear per-peer in-flight
                    if (ihHex) {
                        const inflightKey = `${ihHex}:${fromNodeId}`;
                        if (this._peerInflight.has(inflightKey)) this._peerInflight.delete(inflightKey);
                    }
                    // Cancel any outstanding timer for this piece
                    if (torrent._requestTimers && torrent._requestTimers.has(msg.index)) {
                        try { clearTimeout(torrent._requestTimers.get(msg.index)); } catch {}
                        torrent._requestTimers.delete(msg.index);
                    }
                    if (torrent.blockRequests) {
                        for (const key of [...torrent.blockRequests.keys()]) {
                            if (key.startsWith(`${msg.index}:`)) torrent.blockRequests.delete(key);
                        }
                    }
                    // Notify others and UI
                    for (const [peerId] of this.webrtc.dataChannels) {
                        if (peerId !== fromNodeId) this.sendPieceMessage(peerId, 'have', ihHex, { pieceIndex: msg.index });
                    }
                    // Emit download with infoHash so consumers (e.g., Torrent.js) can filter correctly
                    this.emit('download', msg.index, pieceData, torrent.totalPieces, ihHex);
                    if (torrent.pieces.size === torrent.totalPieces) {
                        this.emit('done', ihHex);
                    } else {
                        this._requestMissingPiecesAsync(ihHex);
                    }
                }
                break;
            case PWP_MSG.CANCEL:
                if (torrent && torrent.blockRequests) {
                    const key = `${msg.index}:${msg.begin}`;
                    torrent.blockRequests.delete(key);
                }
                break;
            case PWP_MSG.EXT:
                // Handle extension messages (BEP-10/BEP-9)
                // Metadata extension handshake
                if (msg.extHandshake) {
                    // Save remote extension mapping if needed
                    pwp.extMapping = msg.extHandshake.m || {};
                    pwp.metadataSize = msg.extHandshake.metadata_size;
                    // If we don't have metadata yet for this torrent, request it now
                    if (ihHex && !this.torrentMetadata.has(ihHex)) {
                        this.requestMetadata(ihHex);
                    }
                }
                // Metadata request
                if (msg.extId === 2 && msg.metadataRequest) {
                    // Respond with metadata piece if available
                    const meta = ihHex ? this.torrentMetadata.get(ihHex) : null;
                    // Ensure we have raw bytes for metadata; if not, bencode the parsed form
                    let raw = null;
                    if (meta && meta.raw) {
                        raw = meta.raw;
                    } else if (meta && meta.info) {
                        try { raw = bencode(meta.info); } catch {}
                    }
                    if (raw && raw.length) {
                        // BEP-9: metadata exchange uses fixed 16KB chunks, not the torrent's content "piece length"
                        const pieceLength = 16384; // 16KB fixed for ut_metadata
                        const totalSize = raw.length;
                        const numPieces = Math.ceil(totalSize / pieceLength);
                        const piece = msg.metadataRequest.piece;
                        if (piece < numPieces) {
                            const start = piece * pieceLength;
                            const end = Math.min(start + pieceLength, totalSize);
                            const data = raw.slice(start, end);
                            this.sendPieceMessage(fromNodeId, 'metadata_data', ihHex, { pieceIndex: piece, totalSize, data });
                        } else {
                            this.sendPieceMessage(fromNodeId, 'metadata_reject', ihHex, { pieceIndex: piece });
                        }
                    } else {
                        this.sendPieceMessage(fromNodeId, 'metadata_reject', ihHex, { pieceIndex: msg.metadataRequest.piece });
                    }
                }
                // Metadata data
                if (msg.extId === 2 && msg.metadataData) {
                    devlog('RX EXT metadataData', { msg: msg, piece: msg.metadataData.piece, totalSize: msg.metadataData.totalSize, data: `${msg.metadataData.data.length}B` });
                    // Store received metadata piece; create minimal torrent holder if needed
                    if (!ihHex) return;
                    if (!torrent) {
                        this.torrents.set(ihHex, { metadataPieces: {}, bitfield: new Uint8Array(0), pieces: new Map(), totalPieces: 0, pieceLength: 0 });
                        torrent = this.torrents.get(ihHex);
                    }
                    if (!torrent.metadataPieces) torrent.metadataPieces = {};
                    torrent.metadataPieces[msg.metadataData.piece] = msg.metadataData.data;
                    // Check if all pieces received (prefer size from ext handshake)
                    const totalSize = (pwp && pwp.metadataSize) || msg.metadataData.totalSize;
                    const pieceLength = 16384; // 16KB default for BEP-9
                    const numPieces = Math.ceil(totalSize / pieceLength);
                    let haveAll = true;
                    for (let i = 0; i < numPieces; i++) {
                        if (!torrent.metadataPieces[i]) { haveAll = false; break; }
                    }
                    // If not all pieces, request the missing ones now
                    if (!haveAll) {
                        return;
                    }
                    if (haveAll) {
                        // Concatenate all pieces
                        let full = new Uint8Array(totalSize);
                        let offset = 0;
                        for (let i = 0; i < numPieces; i++) {
                            full.set(torrent.metadataPieces[i], offset);
                            offset += torrent.metadataPieces[i].length;
                        }
                        // Parse and store metadata
                        try {
                            const meta = bdecode(full);
                            // Determine piece hash length and algo (default SHA-256)
                            let hashLen = 32; 
                            let hashAlgo = 'SHA-256';

                            const wrapped = { parsed: meta, info: meta, hashLen, hashAlgo };
                            this.torrentMetadata.set(ihHex, wrapped);
                            // Emit in wrapped form so UI can use meta
                            this.emit('metadata', ihHex, wrapped);
                            // Initialize torrent state and start swarm
                            try {
                                devlog('[DHT] Raw metadata structure:', { 
                                    meta,
                                });
                                
                                const pieceLen = (meta && meta.info && meta.info['piece length']) || 16384;
                                const piecesBuf = (meta && meta.info && meta.info.pieces) || new Uint8Array(0);
                                let totalPieces = Math.floor((piecesBuf.length || 0) / (hashLen || 32)) || 0;
                                
                                // Also derive from total content size and prefer the larger (metadata may be truncated)
                                let sizeBasedPieces = 0;
                                if (meta && meta.info) {
                                    const info = meta.info;
                                    let totalSize = 0;
                                    if (Array.isArray(info.files)) totalSize = info.files.reduce((sum, file) => sum + (file.length || 0), 0);
                                    else totalSize = info.length || 0;
                                    if (totalSize > 0) sizeBasedPieces = Math.ceil(totalSize / pieceLen);
                                }
                                if (sizeBasedPieces > totalPieces) totalPieces = sizeBasedPieces;
                                
                                devlog('[DHT] Parsed metadata for swarm', { pieceLen, piecesBufLen: piecesBuf.length, hashLen, totalPieces });
                                
                                // Validate piece length makes sense for the content
                                if (meta && meta.info) {
                                    const info = meta.info;
                                    let totalSize = 0;
                                    
                                    if (Array.isArray(info.files)) {
                                        totalSize = info.files.reduce((sum, file) => sum + (file.length || 0), 0);
                                    } else {
                                        totalSize = info.length || 0;
                                    }
                                    
                                    devlog('[DHT] Content size validation', { totalSize, pieceLen, calculatedPieces: Math.ceil(totalSize / pieceLen), hashBasedPieces: totalPieces });
                                }
                                
                                if (totalPieces > 0) {
                                    //this.startSwarm(ihHex, totalPieces, pieceLen);
                                    // After we know availability, proactively mark interest
                                    //this._ensureInterested(fromNodeId);
                                    // Kick off initial requests now that we know piece count
                                    //this._requestMissingPiecesAsync(ihHex);
                                    // If the peer had already unchoked us, we may have missed the event; request again
                                    //if (pwp && pwp.remoteChoked === false) this._requestMissingPiecesAsync(ihHex);
                                } else {
                                    devlog('[DHT] ERROR: totalPieces is 0, cannot start swarm', { meta, pieceLen, piecesBufLen: piecesBuf.length, hashLen });
                                }
                            } catch (e) {
                                devlog('[DHT] ERROR in startSwarm setup:', e);
                            }
                        } catch (e) {
                            this.emit('error', 'Invalid metadata', e);
                        }
                    }
                }
                // Metadata reject
                if (msg.extId === 2 && msg.metadataReject) {
                    // Optionally handle reject
                }
                break;
        }
    }
    // Convert raw bitfield bytes to a per-piece availability array (Uint8Array of 0/1)
    _normalizeBitfield(raw, totalPieces) {
        if (!raw || !totalPieces) return new Uint8Array(0);
        const out = new Uint8Array(totalPieces);
        for (let i = 0; i < totalPieces; i++) {
            const byteIndex = (i / 8) | 0;
            const bitIndex = 7 - (i % 8);
            const byte = raw[byteIndex] || 0;
            out[i] = (byte >> bitIndex) & 1;
        }
        return out;
    }
    
    // Calculate actual piece size for a given piece index (last piece may be smaller)
    _getActualPieceSize(infoHash, pieceIndex) {
        const torrent = this.torrents.get(infoHash);
        if (!torrent) return 16384; // default
        
        let expectedPieceLength = torrent.pieceLength;
        
        if (this.torrentMetadata.has(infoHash)) {
            const meta = this.torrentMetadata.get(infoHash);
            if (meta && meta.parsed && meta.parsed.info) {
                const info = meta.parsed.info;
                let totalSize = 0;
                
                // Calculate total size from files array or single file length
                if (Array.isArray(info.files)) {
                    totalSize = info.files.reduce((sum, file) => sum + (file.length || 0), 0);
                } else {
                    totalSize = info.length || 0;
                }
                
                // For the last piece, it might be smaller than pieceLength
                if (pieceIndex === torrent.totalPieces - 1 && totalSize > 0) {
                    const lastPieceSize = totalSize % torrent.pieceLength;
                    if (lastPieceSize > 0) {
                        expectedPieceLength = lastPieceSize;
                    }
                }
            }
        }
        
        return expectedPieceLength;
    }
    // Pack per-piece array (0/1) into bitfield bytes (MSB-first per byte)
    _packBitfield(pieces01) {
        if (!pieces01 || !pieces01.length) return new Uint8Array(0);
        const n = pieces01.length;
        const out = new Uint8Array(Math.ceil(n / 8));
        for (let i = 0; i < n; i++) {
            if (pieces01[i]) {
                const byteIndex = (i / 8) | 0;
                const bitIndex = 7 - (i % 8);
                out[byteIndex] |= (1 << bitIndex);
            }
        }
        return out;
    }
    // Ensure we've indicated interest to a peer to trigger unchoke
    _ensureInterested(peerId) {
        if (this._interestedPeers.has(peerId)) return;
        const p = this._peerPWP.get(peerId);
        if (p) {
            devlog('[DHT] TX INTERESTED to', peerId);
            try { p.sendInterested(); } catch {}
            this._interestedPeers.add(peerId);
        } else {
            devlog('[DHT] Cannot send INTERESTED: no PWP for', peerId);
        }
    }

    // Update interest state for a peer based on current availability and our needs
    _updateInterestForPeer(peerId, infoHash) {
        try {
            const pwp = this._peerPWP.get(peerId);
            const torrent = this.torrents.get(infoHash);
            const peerMap = this.peerPieceMaps.get(infoHash);
            if (!pwp || !torrent || !peerMap) return;
            const bf = peerMap.get(peerId);
            let interested = false;
            if (bf && bf.length === torrent.totalPieces) {
                for (let i = 0; i < torrent.totalPieces; i++) {
                    if (bf[i] && !torrent.bitfield[i] && !(torrent.requestedPieces && torrent.requestedPieces.has(i))) {
                        interested = true;
                        break;
                    }
                }
            }
            const isMarked = this._interestedPeers.has(peerId);
            if (interested && !isMarked) {
                try { pwp.sendInterested(); } catch {}
                this._interestedPeers.add(peerId);
            } else if (!interested && isMarked) {
                // try { pwp.sendNotInterested(); } catch {}
                // this._interestedPeers.delete(peerId);
            }
        } catch (e) {}
    }

    // Record bytes received from a peer to compute upload rates for choking decisions
    _recordPeerReceived(peerId, bytes) {
        try {
            const now = Date.now();
            if (!this._peerReceivedWindows.has(peerId)) this._peerReceivedWindows.set(peerId, []);
            const win = this._peerReceivedWindows.get(peerId);
            win.push({ ts: now, bytes });
            // keep window to last 30s
            const cutoff = now - 30000;
            while (win.length && win[0].ts < cutoff) win.shift();
        } catch (e) {}
    }

    // Record bytes uploaded to a peer (we are seeding)
    _recordPeerUploaded(peerId, bytes) {
        try {
            const now = Date.now();
            if (!this._peerUploadedWindows.has(peerId)) this._peerUploadedWindows.set(peerId, []);
            const win = this._peerUploadedWindows.get(peerId);
            win.push({ ts: now, bytes });
            const cutoff = now - 30000;
            while (win.length && win[0].ts < cutoff) win.shift();
        } catch (e) {}
    }

    // Evaluate choking/unchoking every 10s: prefer peers that are interested in us; rank by our recent upload bytes
    _evaluateChoking() {
        try {
            // Build candidate list
            const candidates = [];
            for (const [peerId, pwp] of this._peerPWP.entries()) {
                const interested = !!(pwp && pwp.remoteInterested);
                const win = this._peerUploadedWindows.get(peerId) || [];
                const bytes = (win || []).reduce((s, x) => s + (x.bytes || 0), 0);
                candidates.push({ peerId, bytes, interested });
            }
            // Prefer remote-interested peers with highest upload served by us
            candidates.sort((a, b) => {
                if (a.interested !== b.interested) return (b.interested ? 1 : 0) - (a.interested ? 1 : 0);
                return b.bytes - a.bytes;
            });
            const toUnchoke = new Set();
            let added = 0;
            for (const c of candidates) {
                if (added < this.maxUploads) { toUnchoke.add(c.peerId); added++; }
            }
            // Always include optimistic unchoke if set and interested
            if (this._optimisticUnchoke) toUnchoke.add(this._optimisticUnchoke);

            // Apply choke/unchoke
            for (const [peerId, pwp] of this._peerPWP.entries()) {
                const shouldUnchoke = toUnchoke.has(peerId);
                const wasUnchoked = this._lastUnchoked.has(peerId);
                if (shouldUnchoke && !wasUnchoked) {
                    try { pwp.sendUnchoke(); } catch (e) {}
                    this._lastUnchoked.add(peerId);
                } else if (!shouldUnchoke && wasUnchoked) {
                    try { pwp.sendChoke(); } catch (e) {}
                    this._lastUnchoked.delete(peerId);
                }
            }
        } catch (e) { console.warn('[DHT] _evaluateChoking error', e); }
    }

    // Rotate optimistic unchoke every 30s
    _rotateOptimisticUnchoke() {
        try {
            // Choose random candidate among peers that are not already unchoked
            const allPeers = Array.from(this._peerPWP.keys());
            if (!allPeers.length) return;
            // Prefer peers that are not in _lastUnchoked
            const candidates = allPeers.filter(p => !this._lastUnchoked.has(p));
            const pool = candidates.length ? candidates : allPeers;
            const pick = pool[Math.floor(Math.random() * pool.length)];
            this._optimisticUnchoke = pick;
            // Immediately re-evaluate choking to apply
            this._evaluateChoking();
        } catch (e) { console.warn('[DHT] _rotateOptimisticUnchoke error', e); }
    }
    // Request metadata from all known peers for an infoHash (BEP-9)
    requestMetadata(infoHash) {
        devlog('[DHT] Requesting metadata for infoHash:', infoHash);
        // Use extension handshake to find extId for ut_metadata (default 2)
        for (const [peerId, pwp] of this._peerPWP.entries()) {
            // Default extId 2 for ut_metadata
            const extId = (pwp.extMapping && pwp.extMapping.ut_metadata) || 2;
            // Assume pieceLength 16KB, request all pieces
            const size = pwp.metadataSize || 0;
            const pieceLength = 16384;
            const numPieces = size ? Math.ceil(size / pieceLength) : 1;
            for (let i = 0; i < numPieces; i++) {
                this.sendPieceMessage(peerId, 'metadata_request', infoHash, { pieceIndex: i });
            }
        }
    }

    // Get parsed metadata for an infoHash (if available)
    getMetadata(infoHash) {
        const meta = this.torrentMetadata.get(infoHash);
        return meta ? meta.info : null;
    }

    // Get file list for an infoHash (if available)
    getFileList(infoHash) {
        const meta = this.torrentMetadata.get(infoHash);
        return meta ? meta.fileList : [];
    }

    // Get mime types for an infoHash (if available)
    getMimeTypes(infoHash) {
        const meta = this.torrentMetadata.get(infoHash);
        return meta ? meta.mimeTypes : [];
    }
    // --- Swarm Coordination ---
    // Call this when starting a download or after connecting to a peer
    startSwarm(infoHash, totalPieces, pieceLength) {
        devlog('[DHT] startSwarm', { infoHash, totalPieces, pieceLength });
        // If we already created a placeholder torrent during metadata fetch,
        // update it with the real piece count/length and ensure bitfield size matches.
        if (!this.torrents.has(infoHash)) {
            this.torrents.set(infoHash, {
                bitfield: new Uint8Array(totalPieces),
                pieces: new Map(),
                totalPieces,
                pieceLength
            });
        } else {
            const t = this.torrents.get(infoHash);
            // Ensure maps/sets exist
            if (!t.pieces) t.pieces = new Map();
            if (!t.requestedPieces) t.requestedPieces = new Set();
            if (!t.requestedTimestamps) t.requestedTimestamps = new Map();
            // Update pieceLength
            t.pieceLength = pieceLength;
            // Resize bitfield if needed and preserve any known bits
            if (!t.bitfield || t.bitfield.length !== totalPieces) {
                const newBF = new Uint8Array(totalPieces);
                if (t.bitfield && t.bitfield.length) {
                    newBF.set(t.bitfield.subarray(0, Math.min(t.bitfield.length, totalPieces)));
                }
                t.bitfield = newBF;
            }
            t.totalPieces = totalPieces;
        }
        if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());

        // Ensure all known peers for this infoHash are in peerPieceMaps and routing table
        const allPeers = this.infoHashPeers.has(infoHash)
            ? Array.from(this.infoHashPeers.get(infoHash))
            : [];
        const peerMap = this.peerPieceMaps.get(infoHash);
        for (const peerEntry of allPeers) {
            // support both nodeId strings and peerInfo objects
            const peerId = (typeof peerEntry === 'string') ? peerEntry : (peerEntry && peerEntry.nodeId);
            if (!peerId) continue;
            if (!peerMap.has(peerId)) {
                peerMap.set(peerId, null); // bitfield unknown
            }
            // add a minimal peerInfo object to the routing table if necessary
            this.addPeer({ nodeId: peerId, lastSeen: Date.now() });
        }

    // Send our bitfield to all connected peers
        for (const [peerId] of this.webrtc.dataChannels) {
            const torrent = this.torrents.get(infoHash);
            const bfArr = Array.from(torrent.bitfield);
            const packedLen = Math.ceil(bfArr.length / 8);
            const haveCount = bfArr.reduce((sum, bit) => sum + (bit ? 1 : 0), 0);
            devlog('[DHT] TX BITFIELD to', peerId, { infoHash, pieces: bfArr.length, bytes: packedLen, haveCount, piecesInMap: torrent.pieces.size, bitfieldArray: bfArr });
            this.sendPieceMessage(peerId, 'bitfield', infoHash, { bitfield: bfArr });
            // Evaluate and signal interest after advertising our state
            this._updateInterestForPeer(peerId, infoHash);
        }

        // Apply any pending bitfields we received before torrent init
        if (this._pendingBitfields.has(infoHash)) {
            const pending = this._pendingBitfields.get(infoHash);
            const peerMap2 = this.peerPieceMaps.get(infoHash);
            for (const [pid, bfRaw] of pending.entries()) {
                const normalized = this._normalizeBitfield(bfRaw, totalPieces);
                peerMap2.set(pid, normalized);
                this._ensureInterested(pid);
            }
            this._pendingBitfields.delete(infoHash);
            this._requestMissingPiecesAsync(infoHash);
        }
    }

    /**
     * Seed a torrent: register torrent state, populate pieces map and bitfield, store metadata, and start the swarm.
     * @param {string} infoHash
     * @param {object} meta - metadata object (should include info and optionally raw bytes)
     * @param {Map<number,Uint8Array>|Object|null} piecesMap - optional map of pieceIndex -> Uint8Array
     */
    seedTorrent(infoHash, meta, piecesMap = null) {
        // Normalize metadata object to a canonical shape for later use
        const metaParsed = (meta && meta.parsed) ? meta.parsed : meta;
        const metaInfo = (meta && meta.info) ? meta.info : (metaParsed && metaParsed.info) ? metaParsed.info : metaParsed;
        const metaRaw = (meta && meta.raw) ? meta.raw : null; // may be null for locally created torrents

        // Derive pieceLength and totalPieces from metadata/pieces when possible
        let pieceLength = 16384;
        try {
            if (metaInfo && typeof metaInfo['piece length'] === 'number') pieceLength = metaInfo['piece length'];
            else if (meta && typeof meta.pieceLength === 'number') pieceLength = meta.pieceLength;
        } catch {}

        // Prefer deriving totalPieces from the provided piecesMap (authoritative for seeding)
        let totalPieces = 0;
        if (piecesMap) {
            try {
                const indices = piecesMap instanceof Map ? Array.from(piecesMap.keys()) : Object.keys(piecesMap).map(Number);
                if (indices.length) totalPieces = Math.max(...indices) + 1;
            } catch {}
        }
        // Fallback to metadata's pieces hash buffer length
        if (!totalPieces && metaInfo && metaInfo.pieces && metaInfo.pieces.length) {
            // hashes are 32 bytes (SHA-256)
            const len = metaInfo.pieces.length;
            const hashLen = 32;
            totalPieces = Math.floor(len / hashLen);
        }
        // As a last resort, use total file size
        if (!totalPieces && metaInfo) {
            try {
                const totalSize = Array.isArray(metaInfo.files)
                    ? metaInfo.files.reduce((s, f) => s + (f.length || 0), 0)
                    : (metaInfo.length || 0);
                if (totalSize > 0) totalPieces = Math.ceil(totalSize / pieceLength);
            } catch {}
        }
        if (!totalPieces || totalPieces <= 0) {
            console.warn('[DHT] seedTorrent: unknown totalPieces after derivation; using piecesMap size or 1');
            totalPieces = (piecesMap ? (piecesMap instanceof Map ? piecesMap.size : Object.keys(piecesMap).length) : 1) || 1;
        }

        // Create torrent record with correct sizes
        const torrent = {
            bitfield: new Uint8Array(totalPieces),
            pieces: new Map(),
            totalPieces,
            pieceLength
        };

        // Populate pieces from provided piecesMap (Map or plain object)
        if (piecesMap) {
            if (piecesMap instanceof Map) {
                for (const [idx, buf] of piecesMap.entries()) {
                    torrent.pieces.set(idx, new Uint8Array(buf));
                    if (idx >= 0 && idx < torrent.bitfield.length) torrent.bitfield[idx] = 1;
                }
            } else {
                for (const k of Object.keys(piecesMap)) {
                    const idx = Number(k);
                    const buf = piecesMap[k];
                    torrent.pieces.set(idx, new Uint8Array(buf));
                    if (idx >= 0 && idx < torrent.bitfield.length) torrent.bitfield[idx] = 1;
                }
            }
        }

        // Store torrent and normalized metadata (do NOT treat metadata raw as file content)
        this.torrents.set(infoHash, torrent);
        if (meta) {
            // Attach hash length/algo hints for verification
            let hashLen = 32; 
            let hashAlgo = 'SHA-256';

            this.torrentMetadata.set(infoHash, { raw: metaRaw, parsed: metaParsed, info: metaInfo, hashLen, hashAlgo });
        }

        // Ensure peer maps exist and start swarm (will broadcast bitfield)
        if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());
        this.startSwarm(infoHash, totalPieces, pieceLength);

        devlog('[DHT] Seeding torrent', infoHash, { totalPieces, pieceLength }, torrent);
        return torrent;
    }

    // Improved: Request missing pieces asynchronously, track in-flight requests, and limit concurrency, with priority queue
    _requestMissingPiecesAsync(infoHash) {
        const torrent = this.torrents.get(infoHash);
        if (!torrent) return;
        if (!torrent.requestedPieces) torrent.requestedPieces = new Set();
        if (!torrent.requestedTimestamps) torrent.requestedTimestamps = new Map();
        if (!torrent._requestTimers) torrent._requestTimers = new Map();
        if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());
        const peerMap = this.peerPieceMaps.get(infoHash);
        // Ensure all known peers are in peerPieceMaps and routing table
        const allPeers = this.infoHashPeers.has(infoHash)
            ? Array.from(this.infoHashPeers.get(infoHash))
            : [];
        for (const peer of allPeers) {
            const peerId = (typeof peer === 'string') ? peer : (peer && peer.nodeId);
            if (peerId && peerId !== 'undefined') {
                if (!peerMap.has(peerId)) {
                    peerMap.set(peerId, null);
                }
                this.addPeer(typeof peer === 'string' ? { nodeId: peerId, lastSeen: Date.now() } : peer);
            }
        }
        
        // Clean up any undefined/invalid entries from peerMap
        for (const [peerId] of [...peerMap.entries()]) {
            if (!peerId || peerId === 'undefined') {
                devlog('[DHT] Removing invalid peerId from peerMap', { peerId });
                peerMap.delete(peerId);
            }
        }
        // Build list of eligible peers (with bitfields and low latency)
        const eligiblePeers = [];
        const unknownPeers = [];
        for (const [peerId, bfStored] of peerMap) {
            // Skip invalid peer IDs
            if (!peerId || peerId === 'undefined') {
                devlog('[DHT] Skipping invalid peerId', { peerId, bfStored });
                continue;
            }
            // Try to find peer info, but don't require it
            let peerInfo = undefined;
            try { peerInfo = (this.routingTable && this.routingTable.groups) ? (this.routingTable.groups.group1.get(peerId) || this.routingTable.groups.group2.get(peerId)) : undefined; } catch {}
            // Normalize if needed (e.g., raw bytes stored somehow)
            let bf = bfStored;
            if (bf && bf.length !== torrent.totalPieces) {
                bf = this._normalizeBitfield(bf, torrent.totalPieces);
                peerMap.set(peerId, bf);
            }
            if (bf && bf.length === torrent.totalPieces) {
                eligiblePeers.push({ peerId, bf, latency: (peerInfo && peerInfo.latency) || 0 });
            } else if (!bf) {
                unknownPeers.push({ peerId, latency: (peerInfo && peerInfo.latency) || 0 });
            }
        }
        eligiblePeers.sort((a, b) => a.latency - b.latency);
        unknownPeers.sort((a, b) => a.latency - b.latency);

        // --- Priority queue: sort missing pieces by distance to playback position ---
        let playbackRelIndex = 0;
        if (this._playbackPositions && this._playbackPositions.has(infoHash)) {
            playbackRelIndex = this._playbackPositions.get(infoHash);
        }
        // Build missing piece list
        const missing = [];
        for (let i = 0; i < torrent.totalPieces; i++) {
            if (torrent.bitfield[i] || torrent.requestedPieces.has(i) || torrent.pieces.has(i)) continue;
            missing.push(i);
        }
        // Sort by distance to playback position
        missing.sort((a, b) => Math.abs(a - playbackRelIndex) - Math.abs(b - playbackRelIndex));
        devlog('[DHT] _requestMissingPiecesAsync', { infoHash, missing: missing.length, inFlight: torrent.requestedPieces.size, peersWithBitfields: eligiblePeers.length, peersUnknown: unknownPeers.length });
        if (missing.length === 0) {
            // Extra diagnostics to detect why we think there's nothing to get
            const haveCount = (this.torrents.get(infoHash).bitfield || []).reduce ? Array.from(this.torrents.get(infoHash).bitfield).reduce((s,v)=>s+(v?1:0),0) : 0;
            devlog('[DHT] no-missing detail', { totalPieces: torrent.totalPieces, haveCount, piecesMapSize: torrent.pieces ? torrent.pieces.size : 0 });
            // Still ensure we're marked interested if any peer advertises anything
            for (const peer of eligiblePeers) this._ensureInterested(peer.peerId);
        }

        // --- Re-request pieces that have timed out quickly (3s) and free inflight ---
        const now = Date.now();
        const timeoutMs = this.requestTimeoutMs || 3000;
        for (const i of torrent.requestedPieces) {
            const ts = torrent.requestedTimestamps.get(i);
            if (ts && now - ts > timeoutMs) {
                // find inflight peer and clear it
                for (const [key, infl] of this._peerInflight.entries()) {
                    if (infl && infl.pieceIndex === i && key.startsWith(infoHash + ':')) {
                        this._peerInflight.delete(key);
                        break;
                    }
                }
                if (torrent._requestTimers.has(i)) {
                    try { clearTimeout(torrent._requestTimers.get(i)); } catch {}
                    torrent._requestTimers.delete(i);
                }
                torrent.requestedPieces.delete(i);
                torrent.requestedTimestamps.delete(i);
            }
        }

        // Track in-flight requests and avoid duplicate requests
        let inFlight = torrent.requestedPieces.size;
        const maxRequests = eligiblePeers.length || this.maxConcurrentRequests || 8;
        devlog('[DHT] Piece request loop starting', { missing: missing.length, inFlight, maxRequests, eligiblePeers: eligiblePeers.length, unknownPeers: unknownPeers.length });
        // Helper to assign a piece to the first available peer (balanced: one per peer)
        const tryAssign = (pieceIndex, candidates) => {
            for (const peer of candidates) {
                const inflKey = `${infoHash}:${peer.peerId}`;
                if (this._peerInflight.has(inflKey)) continue; // peer busy
                this._ensureInterested(peer.peerId);
                devlog('[DHT] Requesting piece', { piece: pieceIndex, to: peer.peerId, infoHash });
                this.sendPieceMessage(peer.peerId, 'request', infoHash, { pieceIndex });
                torrent.requestedPieces.add(pieceIndex);
                torrent.requestedTimestamps.set(pieceIndex, Date.now());
                this._peerInflight.set(inflKey, { pieceIndex, ts: Date.now() });
                try {
                    const tid = setTimeout(() => {
                        const cur = this._peerInflight.get(inflKey);
                        if (cur && cur.pieceIndex === pieceIndex) {
                            this._peerInflight.delete(inflKey);
                            torrent.requestedPieces.delete(pieceIndex);
                            torrent.requestedTimestamps.delete(pieceIndex);
                            this._requestMissingPiecesAsync(infoHash);
                        }
                    }, this.requestTimeoutMs || 3000);
                    if (torrent._requestTimers) torrent._requestTimers.set(pieceIndex, tid);
                } catch {}
                return true;
            }
            return false;
        };

        for (let idx = 0; idx < missing.length && inFlight < maxRequests; idx++) {
            const i = missing[idx];
            // First, peers that advertise having this piece
            const candidates = eligiblePeers.filter(p => p.bf && p.bf[i]);
            let assigned = tryAssign(i, candidates);
            // Fallback to unknown peers
            if (!assigned && unknownPeers.length) assigned = tryAssign(i, [unknownPeers.shift()]);
            if (assigned) inFlight++;
            else if (inFlight < maxRequests) devlog('[DHT] Could not request piece - no available peers', { piece: i, eligiblePeers: eligiblePeers.length, unknownPeers: unknownPeers.length });
        }
    }


    /**
     * Handle incoming DHT messages for torrent peer exchange.
     * @param {string} fromNodeId
     * @param {object} message
     */
    // handleDHTMessage is now redundant with KRPC, so removed.

    // --- WebRTC Bootstrapping ---
    async createOfferBundle(label) {
        return this.webrtc.createOfferBundle(label);
    }
    async receiveAnswer(fromNodeId, base64Answer) {
        return this.webrtc.receiveAnswer(fromNodeId, base64Answer);
    }
    async respondToOffer(offerBundle) {
        return this.webrtc.respondToOffer(offerBundle);
    }

    // --- Key Management ---
    _generatePrivateKey() {
        self.privateKey = window.crypto.getRandomValues(new Uint8Array(32));
        self.mnemonic = toMnemonic(self.privateKey);
        console.log(self.mnemonic);
        return self.privateKey;
    }

    _derivePublicKey(privateKey) {
        // Use secp to derive the public key
        if (typeof privateKey === 'string') {
            // Check if it's a hex or a mnemonic
            if (privateKey.split(' ').length === 24) {
                privateKey = fromMnemonic(privateKey);
            } else {
                privateKey = secp.utils.hexToBytes(privateKey);
            }
            self.privateKey = privateKey;
        } else {
            self.privateKey = privateKey;
        }

        if (!(self.privateKey instanceof Uint8Array) || self.privateKey.length !== 32) {
            throw new Error('Invalid private key format. Must be a 32-byte Uint8Array or hex string.');
        }
        self.publicKey = secp.getPublicKey(self.privateKey);
        return self.publicKey;
    }
    _deriveNodeId(privateKey) {
        const publicKey = this._derivePublicKey(privateKey);
        devlog("Derived Public Key:", publicKey);
        this.nodeId = toHex(publicKey.slice(0, 33));
        // Ensure nodeId is a Uint8Array (33 bytes)
        return this.nodeId;
    }

    // --- Tracker Connection ---
    _connectToTracker() {
        if (this.trackerSocket) {
            // Check if already connected
            if (this.trackerSocket.readyState === WebSocket.OPEN) {
                devlog('[DHT] Already connected to tracker');
                return;
            }
        }
        
        this.trackerSocket = new WebSocket(this.trackerUrl);
        
        this.trackerSocket.onopen = () => {
            devlog('[DHT] Connected to tracker');
            this.emit('trackerConnected');
            this.getTrackerPeers(this.nodeId);
        };
        
        this.trackerSocket.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                this._handleTrackerMessage(msg);
            } catch (e) {
                console.error('[DHT] Error parsing tracker message:', e);
            }
        };
        
        this.trackerSocket.onclose = () => {
            devlog('[DHT] Disconnected from tracker');
            this.emit('trackerDisconnected');
            this._scheduleTrackerReconnect();
        };
        
        this.trackerSocket.onerror = (error) => {
            console.error('[DHT] Tracker error:', error);
            this.emit('trackerError', error);
        };
    }
    
    _scheduleTrackerReconnect() {
        if (this.trackerReconnectInterval) return;
        
        this.trackerReconnectInterval = setInterval(() => {
            if (!this.trackerSocket || this.trackerSocket.readyState === WebSocket.CLOSED) {
                devlog('[DHT] Attempting to reconnect to tracker...');
                this._connectToTracker();
            } else {
                this.trackerReconnectInterval = null;
            }
        }, 1000);
    }
}