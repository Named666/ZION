// dht.js

import { EventEmitter } from 'events';
import { SXRPC } from './sxrpc.js';
import { WebRTCManager } from "./webrtc.js";
import { RoutingTable } from './routingTable.js';
import { Wire, WIRE_MSG } from './wire.js';
import { devlog, toHex } from './utils.js';

export class DHT extends EventEmitter {
    constructor(id, store, onReady, opts = {}) {
        super();
        this.id = id;
        this.store = store;
        this.onReady = onReady;
        this.signFunction = opts.signFunction;  // Store the secure signing function
        this.publicKey = opts.publicKey;        // Store public key
        this.verifyFunction = opts.verifyFunction; // Store verification function if provided
        this.getSharedSecret = opts.getSharedSecret; // Store shared secret function
        this.encrypt = opts.encrypt; // Store encryption function
        this.decrypt = opts.decrypt; // Store decryption function

        // Initialize routing table
        this.routingTable = new RoutingTable();

        // Networking variables moved from ZION
        this.gateways = opts.gateways || ['ws://localhost:8001'];
        this.webSockets = new Map();
        this.socketReconnectInterval = opts.reconnectInterval || 18000;

        this.activeEids = new Map();
        // Track gateway connection statuses
        // Map<url, { state: 'connecting'|'open'|'closed'|'error', lastError?: Error, openTimeMs?: number }>
        this.gatewayStatuses = new Map();
        // Track peer SXRPC connections
        // Map<peerId, SXRPC>
        this.peerSXRPC = new Map(); // SXRPC connections for each peer
        // Unified per-peer session info (SXRPC, WIRE, DC, metadata)
        this.peerSessions = new Map(); // Map<peerId, { peerId, createdAt, lastWireActivity, lastSxrpcActivity, dc, sxrpc, wire, protocols }>
        this.peerWires = new Map(); // WIRE instances for each peer
        this._wireKeepAliveTimer = setInterval(() => this._tickPeerWireKeepAlive(), 45000);
        if (typeof window !== 'undefined' && window.addEventListener) {
            window.addEventListener('beforeunload', () => clearInterval(this._wireKeepAliveTimer));
        }

        this.wrtc = new WebRTCManager(
            this.id,
            (id, dc, label) => this._setupPeerConnection(id, dc, label, opts),
            (id, state) => {
                if (state === 'disconnected' || state === 'failed' || state === 'closed') {
                    this._destroyPeerSession(id, `rtc:${state}`);
                }
                if (opts.wrtcCallbacks && opts.wrtcCallbacks.onStateChange) {
                    opts.wrtcCallbacks.onStateChange(id, state);
                }
            }
        );

        this.on('peer-verified', (peerId) => {
            console.log('[DHT] peer-verified event for peerId:', peerId);
            const sxrpc = this.peerSXRPC.get(peerId);
            if (!sxrpc) {
                console.warn('[DHT] No sxrpc found for verified peer', peerId);
                return;
            }

            // Announce local eids to new peer
            console.log('[DHT] Re-announcing local eids to peer', peerId, '- activeEids count:', this.activeEids.size);
            for (const [eid, record] of this.activeEids.entries()) {
                if (!record?.local) continue;
                console.log('[DHT] Re-announcing local eid', eid, 'to peer', peerId);
                this._announceToPeer(sxrpc, eid);
            }

            // Ping peer to measure latency and add to routing table
            sxrpc.ping((err, latency) => {
                if (err) {
                    // Add to group3 with unknown latency
                    this.routingTable.addPeer({ nodeId: peerId, lastSeen: Date.now() });
                    return;
                }
                // Latency-based routing table placement handled by sxrpc._updatePeerInRoutingTable
            });
        });
    }

    _normalizeEid(eid) {
        if (!eid) {
            return null;
        }
        if (typeof eid === 'string') {
            return eid;
        }
        if (typeof eid === 'object') {
            if (typeof eid.eid === 'string') {
                return eid.eid;
            }
            if (typeof eid.id === 'string') {
                return eid.id;
            }
            if (typeof eid.toString === 'function') {
                const str = eid.toString();
                if (typeof str === 'string' && str.length) {
                    return str;
                }
            }
        }
        return String(eid);
    }

    _setupPeerConnection(id, dc, label, opts = {}) {
        if (!dc) return;
        // try { dc.binaryType = 'arraybuffer'; } catch {}
        const session = this._getOrCreatePeerSession(id) || {};
        session.dc = dc;

        const sxrpc = new SXRPC((msg) => {
            try {
                dc.send(JSON.stringify(msg));
                session.lastSxrpcActivity = Date.now();
            } catch (err) {
                devlog('[DHT] dataChannel:sendJsonError', { peer: id, error: err?.message });
            }
        }, this, () => dc.close());
        this._registerPeerProtocol(id, 'sxrpc', sxrpc);

        const sendWire = (bytes) => {
            if (!bytes) return;
            let out = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            if (out.byteOffset !== 0 || out.byteLength !== out.buffer.byteLength) {
                out = out.slice();
            }
            try {
                dc.send(out);
            } catch (err) {
                devlog('[DHT] dataChannel:sendBinaryError', { peer: id, error: err?.message });
            }
        };
        const wire = new Wire(this.id, id, sendWire, undefined, this.encrypt, this.decrypt);
        this._registerPeerProtocol(id, 'wire', wire);
        this.peerSessions.set(id, session);

        const deliverWire = (chunk) => {
            if (!chunk) return;
            const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            try {
                wire.receiveData(data, (evt) => this._handlePeerWireEvent(id, evt));
            } catch (err) {
                console.error('[DHT] WIRE parse error', err);
                devlog('[DHT] wire:parseError', { peer: id, error: err?.message });
            }
        };

        const handleDataChannelMessage = (event) => {
            const payload = event?.data;
            try {
                if (payload instanceof ArrayBuffer) {
                    deliverWire(new Uint8Array(payload));
                    return;
                }
                if (payload instanceof Blob) {
                    payload.arrayBuffer().then(buf => deliverWire(new Uint8Array(buf))).catch(err => {
                        console.error('[DHT] Failed to read Blob payload', err);
                    });
                    return;
                }
                if (payload instanceof Uint8Array) {
                    deliverWire(payload);
                    return;
                }
                if (typeof payload === 'string') {
                    const text = payload.trim();
                    if (!text) return;
                    try {
                        const json = JSON.parse(text);
                        if (json && typeof json === 'object' && json.y) {
                            session.lastSxrpcActivity = Date.now();
                            sxrpc._handleMessage(json);
                        } else {
                            deliverWire(new TextEncoder().encode(payload));
                        }
                    } catch (err) {
                        // Not JSON; treat as binary text
                        deliverWire(new TextEncoder().encode(payload));
                    }
                    return;
                }
                if (payload && payload.buffer instanceof ArrayBuffer) {
                    deliverWire(new Uint8Array(payload.buffer));
                    return;
                }
                devlog('[DHT] dataChannel:unknownPayload', { peer: id, type: typeof payload });
            } catch (err) {
                console.error('[DHT] Error processing DataChannel message', err);
                devlog('[DHT] dataChannel:messageError', { peer: id, error: err?.message });
            }
        };

        const teardown = (reason) => this._destroyPeerSession(id, reason);
        if (typeof dc.addEventListener === 'function') {
            dc.addEventListener('message', handleDataChannelMessage);
            dc.addEventListener('close', () => teardown('dc:closed'));
            dc.addEventListener('error', (evt) => teardown(evt?.message || 'dc:error'));
        } else {
            dc.onmessage = handleDataChannelMessage;
            dc.onclose = () => teardown('dc:closed');
            dc.onerror = (evt) => teardown(evt?.message || 'dc:error');
        }

        // Wire handshake is deferred until Package explicitly requests it via startWireHandshake()
        // to avoid interfering with basic SXRPC peer discovery and WebRTC connection setup.
        // Store wire kickHandshake function on session for later use.
        // Note: sendFullIdExchange is NOT called here - Package._announcePackage handles it
        // with the proper package eid after attachPeer is called.
        session._kickWireHandshake = () => {
            try {
                wire.sendHandshake();
                // sendFullIdExchange is called by Package._announcePackage with proper eid
                wire.sendExtHandshake({ m: { 1: 'full_id', ut_metadata: 2 }, v: 'zion-preview' });
            } catch (err) {
                console.error('[DHT] Failed to send WIRE handshake', err);
            }
        };

        sxrpc.peerId = id;
        this.emit('peer-verified', id);
        if (opts.wrtcCallbacks && opts.wrtcCallbacks.onDataChannel) {
            opts.wrtcCallbacks.onDataChannel(id, dc, label);
        }
    }

    _getOrCreateEidRecord(eid) {
        const normalizedEid = this._normalizeEid(eid);
        if (!normalizedEid) {
            return null;
        }
        if (!this.activeEids.has(normalizedEid)) {
            this.activeEids.set(normalizedEid, {
                peers: new Set(),
                local: false,
                lastAnnounced: 0
            });
        }
        const record = this.activeEids.get(normalizedEid);
        if (!(record.peers instanceof Set)) {
            record.peers = new Set(record.peers || []);
        }
        return record;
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

    _getOrCreatePeerSession(peerId) {
        if (!peerId) return null;
        if (!this.peerSessions.has(peerId)) {
            this.peerSessions.set(peerId, {
                peerId,
                createdAt: Date.now(),
                lastWireActivity: 0,
                lastSxrpcActivity: 0,
                dc: null,
                sxrpc: null,
                wire: null,
                protocols: { sxrpc: null, wire: null }
            });
            this.peerWires.set(peerId, this.peerSessions.get(peerId).protocols);
        }
        return this.peerSessions.get(peerId);
    }

    _getPeerProtocolBundle(peerId) {
        const session = this._getOrCreatePeerSession(peerId);
        if (!session) return null;
        if (!session.protocols) {
            session.protocols = { sxrpc: session.sxrpc || null, wire: session.wire || null };
            this.peerWires.set(peerId, session.protocols);
        }
        return session.protocols;
    }

    _registerPeerProtocol(peerId, kind, instance) {
        if (!peerId) return instance;
        const bundle = this._getPeerProtocolBundle(peerId);
        if (!bundle) return instance;
        bundle[kind] = instance;
        // Also update direct reference on session for convenience
        const session = this._getOrCreatePeerSession(peerId);
        if (session) {
            session[kind] = instance;
        }
        // Track SXRPC in the dedicated map
        if (kind === 'sxrpc') {
            this.peerSXRPC.set(peerId, instance);
        }
        return instance;
    }

    _handlePeerWireEvent(peerId, evt) {
        const session = this._getOrCreatePeerSession(peerId);
        if (!session) return;
        session.lastWireActivity = Date.now();
        
        if (evt.type === 'handshake') {
            // Extract eid from handshake and emit for ZION to connect Package
            const eid = evt.infoHash ? toHex(evt.infoHash) : null;
            this.emit('pwp-handshake', { peerId, eid, message: evt });
        } else if (evt.type === 'full_id' || evt.fullInfoHash) {
            // fullId extension message - extract eid and emit
            const eid = evt.fullInfoHash ? toHex(evt.fullInfoHash) : null;
            this.emit('pwp-handshake', { peerId, eid, message: evt });
            this.emit('pwp-message', { peerId, message: evt });
        } else if (evt.type === 'ext_handshake') {
            this.emit('peer-ext_handshake', peerId, evt);
        } else if (typeof evt.id === 'number') {
            // Standard BitTorrent wire protocol message (choke, unchoke, have, piece, etc.)
            this.emit('pwp-message', { peerId, message: evt });
        } else if (evt.metadataRequest || evt.metadataData) {
            // BEP-9 metadata extension messages
            this.emit('pwp-message', { peerId, message: evt });
        } else if (evt.type === 'ping' || evt.type === 'keepalive') {
            // Ignore keepalive/ping events
        } else {
            // Forward unknown events as pwp-message for Package to handle
            this.emit('pwp-message', { peerId, message: evt });
            devlog('[DHT] Forwarding unknown WIRE event', { peer: peerId, event: evt });
        }
    }

    _tickPeerWireKeepAlive() {
        const now = Date.now();
        // for (const [peerId, session] of this.peerSessions) {
        //     if (!session.dc || session.dc.readyState !== 'open') {
        //         this._destroyPeerSession(peerId, 'dc:closed');
        //         continue;
        //     }
        //     // Send a ping message to keep the connection alive
        //     try {
        //         session.dc.send(JSON.stringify({ type: 'ping' }));
        //     } catch (err) {
        //         devlog('[DHT] dataChannel:sendPingError', { peer: peerId, error: err?.message });
        //     }
        // }
    }

    _destroyPeerSession(peerId, reason) {
        const session = this.peerSessions.get(peerId);
        if (session) {
            if (session.dc) {
                try {
                    session.dc.close();
                } catch (err) {
                    devlog('[DHT] dataChannel:closeError', { peer: peerId, error: err?.message });
                }
            }
            this.peerSessions.delete(peerId);
            this.peerWires.delete(peerId);
            this.peerSXRPC.delete(peerId);
            this.removePeer(peerId);  // Use removePeer to emit 'peerLost' event
            devlog('[DHT] Peer session destroyed', { peerId, reason });
        }
    }

    _announceToPeer(sxrpc, eid, callback) {
        const normalizedEid = this._normalizeEid(eid);
        if (!sxrpc || !normalizedEid) return;
        try {
            sxrpc.announce({ from: this.id, eid: normalizedEid }, (err, res) => {
                if (callback) callback(err, res);
            });
        } catch (err) {
            if (callback) callback(err);
            else console.error('[DHT] Failed to announce eid', eid, 'to peer', err);
        }
    }

    _onEidAnnounce(sxrpc, eid, ttl) {
        const record = this._getOrCreateEidRecord(eid);
        if (!record) return;
        record.peers.add(sxrpc.peerId);
        record.lastAnnounced = Date.now();
        // Update routing table with new peer info
        this.routingTable.addPeer({ nodeId: sxrpc.peerId, lastSeen: Date.now() });
    }

    _onPing(sxrpc, payload) {
        // Ignore pings from peers
    }

    _onPong(sxrpc, payload) {
        // Ignore pongs from peers
    }

    _onSxrpcMessage(sxrpc, msg) {
        // Handle incoming SXRPC messages
        if (msg.type === 'announce') {
            this._onEidAnnounce(sxrpc, msg.eid, msg.ttl);
        } else if (msg.type === 'ping') {
            this._onPing(sxrpc, msg.payload);
        } else if (msg.type === 'pong') {
            this._onPong(sxrpc, msg.payload);
        } else {
            devlog('[DHT] Unknown SXRPC message', { peer: sxrpc.peerId, message: msg });
        }
    }

    announce(eid, callback) {
        try {
            const normalizedEid = this._normalizeEid(eid);
            if (!normalizedEid) {
                throw new Error('announce requires { eid }');
            }
            console.log('[DHT] announce: normalizedEid =', normalizedEid);
            const record = this._getOrCreateEidRecord(normalizedEid);
            record.local = true;
            record.lastAnnounced = Date.now();
            record.peers.add(this.id);

            let delivered = false;
            console.log('[DHT] announce: peerSXRPC count =', this.peerSXRPC.size);
            for (const [peerId, sxrpc] of this.peerSXRPC.entries()) {
                if (!sxrpc) continue;
                delivered = true;
                console.log('[DHT] announce: sending to peer', peerId);
                this._announceToPeer(sxrpc, normalizedEid, callback);
            }

            this.emit('announce', { eid: normalizedEid, from: this.id });

            if (!delivered && callback) {
                console.log('[DHT] announce: no peers to deliver to, pending');
                callback(null, { ok: true, pending: true });
            }

            return true;
        } catch (e) {
            if (callback) callback(e);
            return false;
        }
    }

    ping() {
        for (const [peerId, session] of this.peerSessions) {
            if (session.sxrpc) {
                session.sxrpc.ping();
            }
        }
    }

    close() {
        for (const [peerId, session] of this.peerSessions) {
            this._destroyPeerSession(peerId, 'closed');
        }
        clearInterval(this._wireKeepAliveTimer);
    }

    /**
     * Get protocols (sxrpc, wire) for a given peer
     * Used by Package to attach peer wire protocols
     */
    getPeerProtocols(peerId) {
        const session = this.peerSessions.get(peerId);
        if (!session) return null;
        return {
            sxrpc: session.sxrpc || session.protocols?.sxrpc || null,
            wire: session.wire || session.protocols?.wire || null
        };
    }

    /**
     * Start Wire protocol handshake for a specific peer
     * Called by Package when it needs to initiate piece transfer with a peer
     * @param {string} peerId - The peer ID to start Wire handshake with
     * @returns {boolean} - Whether the handshake was initiated
     */
    startWireHandshake(peerId) {
        const session = this.peerSessions.get(peerId);
        if (!session) {
            devlog('[DHT] startWireHandshake:noSession', { peerId });
            return false;
        }
        if (!session.dc || session.dc.readyState !== 'open') {
            devlog('[DHT] startWireHandshake:dcNotOpen', { peerId, readyState: session.dc?.readyState });
            return false;
        }
        if (typeof session._kickWireHandshake === 'function') {
            session._kickWireHandshake();
            devlog('[DHT] startWireHandshake:kicked', { peerId });
            return true;
        }
        devlog('[DHT] startWireHandshake:noKickFunction', { peerId });
        return false;
    }

    /**
     * Find peers for a given eid via SXRPC
     */
    find_peers(eid) {
        if (!eid) return;
        for (const [peerId, sxrpc] of this.peerSXRPC) {
            sxrpc.find_peers({ eid });
        }
    }

    /**
     * Request peers for a given eid and return a promise with the results
     * Used by ZION.fetch() to discover peers for a package
     */
    async requestPeers(eid) {
        const normalizedEid = this._normalizeEid(eid);
        if (!normalizedEid) {
            throw new Error('requestPeers requires eid');
        }

        console.log('[DHT] requestPeers', { eid: normalizedEid, connectedPeers: this.peerSXRPC.size });

        if (this.peerSXRPC.size === 0) {
            console.log('[DHT] requestPeers: no connected peers to query');
            return [];
        }

        const discoveryPromises = [];
        for (const [remoteId, sxrpc] of this.peerSXRPC.entries()) {
            console.log('[DHT] requestPeers: querying peer', remoteId);
            discoveryPromises.push(new Promise((resolve) => {
                sxrpc.find_peers({ eid: normalizedEid }, (err, res) => {
                    if (err) {
                        console.warn('[DHT] find_peers error from', remoteId, err);
                        resolve({ remoteId, peers: [], hasEid: false });
                        return;
                    }
                    const peers = res?.a?.peers || [];
                    // Check if the responding peer itself has the eid
                    const hasEid = res?.a?.hasEid === true || peers.includes(remoteId);
                    console.log('[DHT] find_peers response from', remoteId, { peers, hasEid });
                    resolve({ remoteId, peers, hasEid });
                });
            }));
        }

        const results = await Promise.all(discoveryPromises);
        const aggregate = new Set();
        for (const { remoteId, peers, hasEid } of results) {
            // If the responding peer has the eid (or responded with peers), include them
            // since they're already connected and can serve the content
            if (hasEid || peers.length > 0) {
                aggregate.add(remoteId);
            }
            for (const peerId of peers) {
                if (peerId && peerId !== this.id) {
                    aggregate.add(peerId);
                }
            }
        }
        const record = this._getOrCreateEidRecord(normalizedEid);
        aggregate.forEach((peerId) => record.peers.add(peerId));
        record.lastSeen = Date.now();

        const peersArray = Array.from(aggregate);
        console.log('[DHT] requestPeers result:', { eid: normalizedEid, totalPeers: peersArray.length });
        this.emit('peers', { eid: normalizedEid, peers: peersArray });
        return peersArray;
    }

    /**
     * Find a specific peer by ID
     */
    async find_peer(peerId) {
        if (!peerId) {
            return null;
        }

        if (this.peerSXRPC.has(peerId)) {
            devlog('[DHT] find_peer:alreadyConnected', { peerId });
            return this.peerSXRPC.get(peerId);
        }

        const timeoutMs = this.socketReconnectInterval * 3;
        let cleanupListeners = () => {};
        const waitForPeer = new Promise((resolve, reject) => {
            let settled = false;
            const onVerified = (verifiedId) => {
                if (verifiedId !== peerId) return;
                cleanup();
                resolve(this.peerSXRPC.get(peerId) || null);
            };
            const onLost = (lostId) => {
                if (lostId !== peerId) return;
                cleanup();
                reject(new Error(`Peer ${peerId} disconnected before verification`));
            };
            const timeoutId = setTimeout(() => {
                cleanup();
                reject(new Error(`Timed out waiting for peer ${peerId}`));
            }, timeoutMs);

            const cleanup = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                this.off('peer-verified', onVerified);
                this.off('peerLost', onLost);
            };

            cleanupListeners = cleanup;
            this.on('peer-verified', onVerified);
            this.on('peerLost', onLost);
        });

        let dispatched = false;
        for (const [id, sxrpc] of this.peerSXRPC.entries()) {
            if (!sxrpc || id === peerId) continue;

            try {
                sxrpc.find_peer({ to: peerId }, (err, res) => {
                    if (err) {
                        if (err?.message !== 'Timeout waiting for response') {
                            console.warn('[DHT] find_peer callback error', err);
                        }
                        devlog('[DHT] find_peer:relayCallbackError', { target: peerId, via: id, error: err?.message });
                        return false;
                    }
                    if (!res) {
                        return false;
                    }
                    if (res?.y && (res.y === 'offer' || res.y === 'answer' || res.y === 'candidate')) {
                        return true;
                    }
                    if (res?.a?.peers?.length) {
                        const payloadEid = res.a.eid || peerId;
                        this.emit('peers', { eid: payloadEid, peers: res.a.peers });
                        devlog('[DHT] find_peer:relayCallbackPeers', { target: peerId, via: id, peerCount: res.a.peers.length });
                    }
                    return false;
                });
                dispatched = true;
                devlog('[DHT] find_peer:relayRequest', { target: peerId, via: id });
            } catch (e) {
                console.error('[DHT] Error invoking find_peer on sxrpc for', id, e);
                devlog('[DHT] find_peer:relayError', { target: peerId, via: id, error: e?.message });
            }
        }

        if (!dispatched) {
            cleanupListeners();
            devlog('[DHT] find_peer:noRelayAvailable', { target: peerId });
            throw new Error(`No relay available for ${peerId}`);
        }

        return waitForPeer.finally(() => {
            cleanupListeners();
            cleanupListeners = () => {};
        });
    }

    /**
     * Connect to configured gateway WebSocket servers
     */
    connectToGateway() {
        // Connect to the WebSocket gateway
        if (!Array.isArray(this.gateways) || this.gateways.length === 0) return;

        const maxOpen = 18;
        const timeout = 2160;

        const connect = (url, timeout) => {
            return new Promise((resolve, reject) => {
                let ws;
                let start = Date.now();

                try {
                    ws = new WebSocket(url);
                    this.gatewayStatuses.set(url, { state: 'connecting' });
                    this.emit('gateway-status', url, this.gatewayStatuses.get(url));
                } catch (err) {
                    this.gatewayStatuses.set(url, { state: 'error', lastError: err });
                    this.emit('gateway-status', url, this.gatewayStatuses.get(url));
                    reject(err);
                }

                ws.onopen = () => {
                    const openTime = Date.now() - start;

                    const sxrpc = new SXRPC((msg) => {
                        try {
                            ws.send(JSON.stringify(msg));
                        } catch (err) {
                            console.error('[DHT] Error sending WebSocket message:', err);
                        }
                    }, this, () => ws.close());  // Pass DHT instance and close function

                    clearTimeout(timeoutId);

                    // Self announce to initiate session verification
                    sxrpc.announce({ eid: this.id });

                    // Listen for verification
                    sxrpc.on('verified', (peerId) => {
                        console.log('[DHT] Peer verified:', peerId);
                        sxrpc.peerId = peerId;
                        this.peerSXRPC.set(peerId, sxrpc);
                        this.emit('peer-verified', peerId);
                    });

                    this.webSockets.set(url, ws);
                    ws._sxrpc = sxrpc;
                    this.gatewayStatuses.set(url, { state: 'open', openTimeMs: openTime });
                    this.emit('gateway-status', url, this.gatewayStatuses.get(url));
                    resolve(ws);
                };

                ws.onmessage = (event) => {
                    try {
                        const data = JSON.parse(event.data);
                        if (ws._sxrpc) {
                            // check if data is a valid sxrpc message
                            if (data && typeof data === 'object' && data.y) {
                                ws._sxrpc._handleMessage(data);
                            } else {
                                console.warn('[DHT] Received non-SXRPC message on WebSocket:', data);
                            }
                        }
                    } catch (err) {
                        console.error('[DHT] Error parsing WebSocket message:', err);
                    }
                };

                ws.onclose = () => {
                    clearTimeout(timeoutId);
                    this.webSockets.delete(url);
                    if (ws._sxrpc && ws._sxrpc.peerId) {
                        const peerId = ws._sxrpc.peerId;
                        this.peerSXRPC.delete(peerId);
                        this.routingTable.removePeer(peerId);
                    }
                    this.gatewayStatuses.set(url, { state: 'closed' });
                    this.emit('gateway-status', url, this.gatewayStatuses.get(url));
                };

                ws.onerror = (err) => {
                    clearTimeout(timeoutId);
                    this.gatewayStatuses.set(url, { state: 'error', lastError: err });
                    this.emit('gateway-status', url, this.gatewayStatuses.get(url));
                    reject(err);
                };

                const timeoutId = setTimeout(() => {
                    ws.close();
                    reject(new Error('Connection timed out'));
                }, timeout);
            });
        }

        // Small helper to retrieve gateway statuses snapshot
        // (kept as instance method for convenience)
        // Note: this returns a plain array snapshot, not reactive.
        this.getGatewayStatuses = () => {
            const out = [];
            for (const [url, status] of this.gatewayStatuses.entries()) {
                out.push({ url, ...status });
            }
            return out;
        };

        for (let url of this.gateways) {
            if (this.webSockets.size >= maxOpen) break;

            // Skip if we already have an active or connecting socket to this tracker
            if (this.webSockets.has(url)) {
                const s = this.webSockets.get(url);
                if (s && (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING)) {
                    continue;
                }
                // Clean up stale/closed socket entry so we can reconnect
                this.webSockets.delete(url);
            }

            connect(url, timeout).then(ws => {
                console.log('[DHT] Connected to tracker:', url);
            }).catch(err => {
                console.error('[DHT] Failed to connect to tracker:', url, err);
            });
        }
    }
}