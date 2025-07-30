// dhtNode.js

import { RoutingTable } from './routingTable.js';
import { WebRTCManager } from './webrtc.js';
import { bdecode, bencode, EventEmitter } from './utils.js';
import { KRPC } from './krpc.js';
import { PeerWireProtocol, PWP_MSG } from './peerWireProtocol.js';
import * as secp from './noble-secp256k1.js';


// DHT class: Custom EventEmitter-based, WebTorrent-style API
export class DHT extends EventEmitter {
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
    constructor(privateKey = null, trackerUrl = null, onConnectionStateChange = null) {
        super();
        // --- Identity ---
        this.privateKey = privateKey || this._generatePrivateKey();
        this.publicKey = this._derivePublicKey(this.privateKey);
        this.nodeId = this._deriveNodeId(this.privateKey);

        // --- Routing Table ---
        this.routingTable = new RoutingTable();

        // --- PeerWireProtocol management ---
        this._peerPWP = new Map(); // nodeId -> PeerWireProtocol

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
                if (origOnDataChannel) origOnDataChannel(nodeId, dc, dc.label);
                if (dc) {
                    if (!this.infoHashPeers[dc.label]) {
                        this.infoHashPeers[dc.label] = new Set();
                    }
                    if (!this.infoHashPeers[dc.label].has(nodeId)) {
                        this.infoHashPeers[dc.label].add(nodeId);
                        console.log('[DHT] Added peer:', nodeId, 'for room:', dc.label);
                    }
                    dc.addEventListener('message', (event) => {
                        try {
                            const msg = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
                            if (msg && msg.type === 'relay_offer') {
                                this._onRelayOffer(msg.from, msg.offer);
                            } else if (msg && msg.type === 'relay_answer') {
                                this._onRelayAnswer(msg.from, msg.answer);
                            } else if (msg && msg.type === 'candidate') {
                                this._onRelayCandidate(msg.from, msg.candidate);
                            }
                        } catch (e) {}
                    });
                }
            };
        }
    }


    _connectToTracker() {
        if (this.trackerSocket) {
            // Check if already connected
            if (this.trackerSocket.readyState === WebSocket.OPEN) {
                console.log('[DHT] Already connected to tracker');
                return;
            }
        }
        
        this.trackerSocket = new WebSocket(this.trackerUrl);
        
        this.trackerSocket.onopen = () => {
            console.log('[DHT] Connected to tracker');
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
            console.log('[DHT] Disconnected from tracker');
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
                console.log('[DHT] Attempting to reconnect to tracker...');
                this._connectToTracker();
            } else {
                this.trackerReconnectInterval = null;
            }
        }, 1000);
    }

    
    /**
     * Retrieve the current peer list for a topic/content from the WebSocket tracker.
     * @param {string} infoHash
     * @returns {Promise<Array<{id: string}>>}
     */
    /**
     * Retrieve the current peer list for a topic/content from the WebSocket tracker,
     * falling back to DHT KRPC announce if the tracker is unavailable or times out.
     * @param {string} infoHash
     * @returns {Promise<Array<{id: string}>>}
     */
    getTrackerPeers(infoHash, peersCallback) {
        // Try tracker first
        const tryTracker = () => {
            return new Promise((resolve, reject) => {
                if (!this.trackerSocket || this.trackerSocket.readyState !== 1) {
                    return reject(new Error('WebSocket tracker not connected'));
                }
                const handler = (event) => {
                    try {
                        const msg = JSON.parse(event.data);
                        if (msg.q === 'answer_request') {
                            this.trackerSocket.removeEventListener('message', handler);
                            resolve(msg.a.nodes || []);
                            peersCallback();
                        } else if (msg.q === 'offer_request') {
                            this.trackerSocket.removeEventListener('message', handler);
                            resolve(msg.a.peers || []);
                            peersCallback();
                        } else if (msg.error) {
                            this.trackerSocket.removeEventListener('message', handler);
                            reject(new Error(msg.error));
                        }
                    } catch (e) {
                        console.error('[DHT] Error parsing tracker message:', e);
                    }
                };
                this.trackerSocket.addEventListener('message', handler);
                console.log('[DHT] Requesting peers from tracker for infoHash:', infoHash);
                this.announceToTracker(infoHash);
            });
        };

        // Fallback to DHT announce
        const tryDHT = () => {
            return new Promise((resolve, reject) => {
                // Use our own nodeId as the target for announce
                this.krpcQuery(this.nodeId, 'announce', { id: this.nodeId, info_hash: infoHash }, (resp) => {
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
            console.error('[DHT] Tracker request failed:', e);
            return tryDHT();
        });
    }
    
    _handleTrackerMessage(msg) {
        console.log('[DHT] Tracker message:', msg);
        if (msg.a && msg.a.id) {
            this.handleKRPC(msg.a.id, msg);
        } else if (msg.r && msg.r.id) {
            this.handleKRPC(msg.r.id, msg);
        }
    }
    
    _handleTrackerPeers(infoHash, peers) {
        // Add peers to routing table and infoHashPeers map
        if (!this.infoHashPeers.has(infoHash)) {
            this.infoHashPeers.set(infoHash, new Set());
        }
        
        peers.forEach(peer => {
            const peerInfo = {
                nodeId: peer.id,
                lastSeen: Date.now(),
                // Add other peer info as needed
            };
            
            this.infoHashPeers.get(infoHash).add(peerInfo);
            this.addPeer(peerInfo);
        });
    }
    
    _handleTrackerSignal(fromNodeId, infoHash, signal) {
        // Handle WebRTC signaling via tracker
        if (signal.type === 'offer') {
            this.webrtc.receiveAnswer(fromNodeId, signal)
                .then(() => console.log('[DHT] WebRTC connection established via tracker'))
                .catch(err => console.error('[DHT] WebRTC connection failed:', err));
        } else if (signal.type === 'answer') {
            this.webrtc.receiveAnswer(fromNodeId, signal);
        } else if (signal.type === 'candidate') {
            // Handle ICE candidate
        }
    }
    
    announceToTracker(infoHash) {
        if (!this.trackerSocket || this.trackerSocket.readyState !== WebSocket.OPEN) {
            return false;
        }
        this.krpcQuery(this.nodeId, 'announce', { id: this.nodeId, info_hash: infoHash });
        return true;
    }
    
    sendSignalViaTracker(toNodeId, infoHash, signal) {
        if (!this.trackerSocket || this.trackerSocket.readyState !== WebSocket.OPEN) {
            return false;
        }
        
        this.trackerSocket.send(JSON.stringify({
            action: 'signal',
            to: toNodeId,
            from: this.nodeId,
            infoHash,
            data: signal
        }));
        
        return true;
    }

    // --- Relay signaling message handlers ---
    _onRelayOffer(fromNodeId, offer) {
        // Application should handle this: e.g., call receiveOffer(offer) or show in UI
        if (this.onRelayOffer) {
            this.onRelayOffer(fromNodeId, offer);
        } else {
            // Default: log
            console.log('[DHT] Received relay_offer from', fromNodeId, offer);
        }
    }

    _onRelayAnswer(fromNodeId, answer) {
        if (this.onRelayAnswer) {
            this.onRelayAnswer(fromNodeId, answer);
        } else {
            console.log('[DHT] Received relay_answer from', fromNodeId, answer);
        }
    }

    _onRelayCandidate(fromNodeId, candidate) {
        if (this.onRelayCandidate) {
            this.onRelayCandidate(fromNodeId, candidate);
        } else {
            console.log('[DHT] Received relay_candidate from', fromNodeId, candidate);
        }
    }
    // --- Peer Discovery and Offer Forwarding ---
    // Call this after connecting to a new peer to discover and connect to more peers
    discoverAndRelayOffers(infoHash) {
        // For each peer discovered via announce, relay an offer
        for (const [peerId, peerInfo] of (this.routingTable.groups.group1.entries())) {
            if (peerId !== this.nodeId) {
                // Example: send offer (application should generate offer and call relayOffer)
                // this.relayOffer(peerId, offer, cb);
            }
        }
        // Repeat for group2 and group3 if desired
    }


    /**
     * Setup PeerWireProtocol and data channel handlers for a peer connection.
     * @private
     */
    _setupPeerConnection(nodeId, dc) {
        console.log('[WebRTC] Setting up PeerWireProtocol for peer', nodeId);
        // Always use PeerWireProtocol for binary messages
        const peerPWP = new PeerWireProtocol(
            this.nodeId, // infoHash placeholder, will be set per torrent
            nodeId, // peerId
            (buf) => {
                if (dc.readyState === 'open') {
                    dc.send(buf);
                } else {
                    // Optionally, queue or drop if not open
                    // console.warn('Tried to send on closed datachannel');
                }
            }
        );
        this._peerPWP.set(nodeId, peerPWP);

        dc.onmessage = (event) => {
            let data = event.data;
            if (data instanceof ArrayBuffer) {
                peerPWP.receiveData(new Uint8Array(data), (msg) => this._onPWPMessage(nodeId, msg, peerPWP));
                return;
            }
            // Fallback: treat as KRPC or JSON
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
                return;
            }
            if (isKRPC) {
                console.log('[WebRTC] Received KRPC message:', msg);
                this.handleKRPC(nodeId, msg);
            } else {
                console.warn('[WebRTC] Received non-PWP message:', data);
                this.handleKRPC(nodeId, data);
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
     * Helper: Stream a torrent to a DOM element (video, audio, img, etc.)
     * @param {string} magnet - Magnet link
     * @param {HTMLElement} element - Target DOM element
     * @param {string|null} [filename=null] - Optional filename for the stream
     * @returns {TorrentStreamer}
     */
    stream(magnet, element, opts = {}) {
        // WebTorrent-style: returns a Torrent instance (or similar)
        if (!window.TorrentStreamer) {
            throw new Error('TorrentStreamer class not found. Make sure it is loaded globally or import it.');
        }
        const torrent = new window.TorrentStreamer({
            magnet,
            element,
            filename: opts.filename,
            node: this
        });
        // Forward TorrentStreamer events to DHT (for global listeners)
        torrent.onMetadata = (...args) => this.emit('metadata', ...args);
        torrent.onBufferUpdate = (...args) => this.emit('download', ...args);
        torrent.onDone = (...args) => this.emit('done', ...args);
        torrent.onError = (...args) => this.emit('error', ...args);
        return torrent;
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


    // --- Messaging ---
    sendMessage(toNodeId, message) {
        this.webrtc.sendMessage(toNodeId, message);
    }
    broadcast(message) {
        this.webrtc.broadcast(message);
    }


    // --- Piece Protocol Messaging (PWP) ---
    sendPieceMessage(toNodeId, type, infoHash, payload = {}) {
        const pwp = this._peerPWP.get(toNodeId);
        if (!pwp) return;
        switch (type) {
            case 'bitfield':
                pwp.sendBitfield(new Uint8Array(payload.bitfield));
                break;
            case 'have':
                pwp.sendHave(payload.pieceIndex);
                break;
            case 'request':
                pwp.sendRequest(payload.pieceIndex, payload.offset || 0, payload.length || (this.torrents.get(infoHash)?.pieceLength || 0));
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
            pwp.sendExtHandshake({
                m: { ut_metadata: 2 }, // extId 2 for metadata
                metadata_size: this.torrentMetadata.size || 0
            });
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
        let infoHash = (pwp.infoHash && pwp.infoHash.length) ? pwp.infoHash : null;
        let torrent = infoHash ? this.torrents.get(infoHash) : null;
        if (msg.id === undefined) return;
        switch (msg.id) {
            case PWP_MSG.CHOKE:
                // Optionally handle
                break;
            case PWP_MSG.UNCHOKE:
                // Optionally handle
                break;
            case PWP_MSG.INTERESTED:
                // Optionally handle
                break;
            case PWP_MSG.NOT_INTERESTED:
                // Optionally handle
                break;
            case PWP_MSG.HAVE:
                if (!torrent) return;
                if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());
                {
                    let peerMap = this.peerPieceMaps.get(infoHash);
                    let bf = peerMap.get(fromNodeId) || new Uint8Array(torrent.totalPieces);
                    bf[msg.index] = 1;
                    peerMap.set(fromNodeId, bf);
                }
                this._requestMissingPiecesAsync(infoHash);
                break;
            case PWP_MSG.BITFIELD:
                if (!torrent) return;
                if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());
                this.peerPieceMaps.get(infoHash).set(fromNodeId, msg.bitfield);
                this._requestMissingPiecesAsync(infoHash);
                break;
            case PWP_MSG.REQUEST:
                if (!torrent) return;
                if (torrent.pieces.has(msg.index)) {
                    const pieceData = torrent.pieces.get(msg.index);
                    const block = pieceData.slice(msg.begin, msg.begin + msg.length);
                    pwp.sendPiece(msg.index, msg.begin, block);
                }
                break;
            case PWP_MSG.PIECE:
                if (!torrent) return;
                if (!torrent.blocks) torrent.blocks = new Map();
                if (!torrent.blocks.has(msg.index)) {
                    torrent.blocks.set(msg.index, { blocks: new Map(), total: 0 });
                }
                {
                    const blockBuf = msg.block;
                    const blockInfo = torrent.blocks.get(msg.index);
                    blockInfo.blocks.set(msg.begin, blockBuf);
                    blockInfo.total += blockBuf.length;
                    // Assume piece length is known (e.g. from metadata)
                    const pieceLength = torrent.pieceLength || (torrent.bitfield ? torrent.bitfield.length : 0);
                    let received = 0;
                    for (const b of blockInfo.blocks.values()) received += b.length;
                    if (received >= pieceLength) {
                        const pieceData = new Uint8Array(pieceLength);
                        let written = 0;
                        Array.from(blockInfo.blocks.entries()).sort((a, b) => a[0] - b[0]).forEach(([off, buf]) => {
                            pieceData.set(buf, off);
                            written += buf.length;
                        });
                        // Verify hash if available
                        if (this.torrentMetadata.has(infoHash)) {
                            const meta = this.torrentMetadata.get(infoHash);
                            if (meta && meta.parsed && meta.parsed.info && meta.parsed.info.pieces) {
                                const expectedHash = meta.parsed.info.pieces.slice(msg.index * 20, (msg.index + 1) * 20);
                                window.crypto.subtle.digest('SHA-1', pieceData).then(hashBuf => {
                                    const hashArr = Array.from(new Uint8Array(hashBuf));
                                    const match = expectedHash.every((v, i) => v === hashArr[i]);
                                    if (match) {
                                        torrent.pieces.set(msg.index, pieceData);
                                        torrent.bitfield[msg.index] = 1;
                                        if (torrent.requestedPieces) torrent.requestedPieces.delete(msg.index);
                                        for (const [peerId] of this.webrtc.dataChannels) {
                                            if (peerId !== fromNodeId) this.sendPieceMessage(peerId, 'have', infoHash, { pieceIndex: msg.index });
                                        }
                                        this.emit('download', msg.index, pieceData, torrent.totalPieces);
                                        if (torrent.pieces.size === torrent.totalPieces) {
                                            this.emit('done', infoHash);
                                        } else {
                                            this._requestMissingPiecesAsync(infoHash);
                                        }
                                    } else {
                                        blockInfo.blocks.clear();
                                    }
                                });
                            }
                        } else {
                            torrent.pieces.set(msg.index, pieceData);
                            torrent.bitfield[msg.index] = 1;
                            if (torrent.requestedPieces) torrent.requestedPieces.delete(msg.index);
                            for (const [peerId] of this.webrtc.dataChannels) {
                                if (peerId !== fromNodeId) this.sendPieceMessage(peerId, 'have', infoHash, { pieceIndex: msg.index });
                            }
                            this.emit('download', msg.index, pieceData, torrent.totalPieces);
                            if (torrent.pieces.size === torrent.totalPieces) {
                                this.emit('done', infoHash);
                            } else {
                                this._requestMissingPiecesAsync(infoHash);
                            }
                        }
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
                }
                // Metadata request
                if (msg.extId === 2 && msg.metadataRequest) {
                    // Respond with metadata piece if available
                    const meta = this.torrentMetadata.get(infoHash);
                    if (meta && meta.raw && typeof meta.pieceLength === 'number') {
                        const { raw, pieceLength } = meta;
                        const totalSize = raw.length;
                        const numPieces = Math.ceil(totalSize / pieceLength);
                        const piece = msg.metadataRequest.piece;
                        if (piece < numPieces) {
                            const start = piece * pieceLength;
                            const end = Math.min(start + pieceLength, totalSize);
                            const data = raw.slice(start, end);
                            this.sendPieceMessage(fromNodeId, 'metadata_data', infoHash, { pieceIndex: piece, totalSize, data });
                        } else {
                            this.sendPieceMessage(fromNodeId, 'metadata_reject', infoHash, { pieceIndex: piece });
                        }
                    } else {
                        this.sendPieceMessage(fromNodeId, 'metadata_reject', infoHash, { pieceIndex: msg.metadataRequest.piece });
                    }
                }
                // Metadata data
                if (msg.extId === 2 && msg.metadataData) {
                    // Store received metadata piece
                    if (!torrent) return;
                    if (!torrent.metadataPieces) torrent.metadataPieces = {};
                    torrent.metadataPieces[msg.metadataData.piece] = msg.metadataData.data;
                    // Check if all pieces received
                    const totalSize = msg.metadataData.totalSize;
                    const pieceLength = 16384; // 16KB default
                    const numPieces = Math.ceil(totalSize / pieceLength);
                    let haveAll = true;
                    for (let i = 0; i < numPieces; i++) {
                        if (!torrent.metadataPieces[i]) { haveAll = false; break; }
                    }
                    if (haveAll) {
                        // Concatenate all pieces
                        let full = new Uint8Array(totalSize);
                        let offset = 0;
                        for (let i = 0; i < numPieces; i++) {
                            full.set(torrent.metadataPieces[i], offset);
                            offset += torrent.metadataPieces[i].length;
                        }
                        // Parse metadata (bdecode)
                        try {
                            const meta = bdecode(full);
                            this.torrentMetadata.set(infoHash, { raw: full, parsed: meta });
                            this.emit('metadata', infoHash, meta);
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
    // Request metadata from all known peers for an infoHash (BEP-9)
    requestMetadata(infoHash) {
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
        return meta ? meta.parsed : null;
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
    startSwarm(infoHash, totalPieces) {
        if (!this.torrents.has(infoHash)) {
            this.torrents.set(infoHash, {
                bitfield: new Uint8Array(totalPieces),
                pieces: new Map(),
                totalPieces
            });
        }
        if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());

        // Ensure all known peers for this infoHash are in peerPieceMaps and routing table
        const allPeers = this.infoHashPeers.has(infoHash)
            ? Array.from(this.infoHashPeers.get(infoHash))
            : [];
        const peerMap = this.peerPieceMaps.get(infoHash);
        for (const peer of allPeers) {
            if (!peerMap.has(peer.nodeId)) {
                peerMap.set(peer.nodeId, null); // bitfield unknown
            }
            this.addPeer(peer);
        }

        // Send our bitfield to all connected peers
        for (const [peerId] of this.webrtc.dataChannels) {
            this.sendPieceMessage(peerId, 'bitfield', infoHash, {
                bitfield: Array.from(this.torrents.get(infoHash).bitfield)
            });
        }
                    if (torrent.requestedPieces) torrent.requestedPieces.delete(pieceIndex);
    }

    // Improved: Request missing pieces asynchronously, track in-flight requests, and limit concurrency, with priority queue
    _requestMissingPiecesAsync(infoHash) {
        const torrent = this.torrents.get(infoHash);
        if (!torrent) return;
        if (!torrent.requestedPieces) torrent.requestedPieces = new Set();
        if (!torrent.requestedTimestamps) torrent.requestedTimestamps = new Map();
        if (!this.peerPieceMaps.has(infoHash)) this.peerPieceMaps.set(infoHash, new Map());
        const peerMap = this.peerPieceMaps.get(infoHash);
        // Ensure all known peers are in peerPieceMaps and routing table
        const allPeers = this.infoHashPeers.has(infoHash)
            ? Array.from(this.infoHashPeers.get(infoHash))
            : [];
        for (const peer of allPeers) {
            if (!peerMap.has(peer.nodeId)) {
                peerMap.set(peer.nodeId, null);
            }
            this.addPeer(peer);
        }
        // Build list of eligible peers (with bitfields and low latency)
        const eligiblePeers = [];
        for (const [peerId, bf] of peerMap) {
            let peerInfo = this.routingTable.groups.group1.get(peerId) || this.routingTable.groups.group2.get(peerId);
            const isKnown = allPeers.some(p => p.nodeId === peerId);
            if (isKnown && peerInfo && bf) {
                eligiblePeers.push({ peerId, bf, latency: peerInfo.latency || 0 });
            }
        }
        eligiblePeers.sort((a, b) => a.latency - b.latency);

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

        // --- Re-request pieces that have timed out (e.g., 10s) ---
        const now = Date.now();
        const timeoutMs = 10000;
        for (const i of torrent.requestedPieces) {
            const ts = torrent.requestedTimestamps.get(i);
            if (ts && now - ts > timeoutMs) {
                torrent.requestedPieces.delete(i);
                torrent.requestedTimestamps.delete(i);
            }
        }

        // Track in-flight requests and avoid duplicate requests
        let inFlight = torrent.requestedPieces.size;
        const maxRequests = this.maxConcurrentRequests || 18;
        for (let idx = 0; idx < missing.length && inFlight < maxRequests; idx++) {
            const i = missing[idx];
            // Find a peer that has this piece
            for (const peer of eligiblePeers) {
                if (peer.bf && peer.bf[i]) {
                    this.sendPieceMessage(peer.peerId, 'request', infoHash, { pieceIndex: i });
                    torrent.requestedPieces.add(i);
                    torrent.requestedTimestamps.set(i, Date.now());
                    inFlight++;
                    break;
                }
            }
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
        return window.crypto.getRandomValues(new Uint8Array(32));
    }
    _derivePublicKey(privateKey) {
        // Use secp to derive the public key
        if (typeof privateKey === 'string') {
            privateKey = secp.utils.hexToBytes(privateKey);
        }
        if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) {
            throw new Error('Invalid private key format. Must be a 32-byte Uint8Array or hex string.');
        }
        return secp.getPublicKey(privateKey, true);
    }
    _deriveNodeId(privateKey) {
        const publicKey = this._derivePublicKey(privateKey);
        console.log("Derived Public Key:", publicKey);
        // Ensure nodeId is a Uint8Array (33 bytes)
        return toHex(publicKey.slice(0, 33));
    }
}