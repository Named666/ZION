// dht.js

import { EventEmitter } from 'events';
import { SXRPC } from './sxrpc.js';
import { WebRTCManager } from "./webrtc.js";
import { RoutingTable } from './routingTable.js';
import { devlog } from './utils.js';

export class DHT extends EventEmitter {
    constructor(id, store, onReady, opts = {}) {
        super();
        this.id = id;
        this.store = store;
        this.onReady = onReady;
        this.signFunction = opts.signFunction;  // Store the secure signing function
        this.publicKey = opts.publicKey;        // Store public key
        this.verifyFunction = opts.verifyFunction; // Store verification function if provided

        // Initialize routing table
        this.routingTable = new RoutingTable();

        // Networking variables moved from ZION
        this.gateways = opts.gateways || ['ws://localhost:8001'];
        this.webSockets = new Map();
        this.socketReconnectInterval = opts.reconnectInterval || 18000;

        this.wrtc = new WebRTCManager(
            this.id,
            (id, dc, label) => {
                const sxrpc = new SXRPC((msg) => dc.send(JSON.stringify(msg)), this, () => dc.close());

                const handleDataChannelMessage = (event) => {
                    let payload = event.data;
                    try {
                        if (payload instanceof ArrayBuffer) {
                            payload = new TextDecoder().decode(payload);
                        }
                        if (typeof payload === 'string') {
                            payload = JSON.parse(payload);
                        }
                        if (!payload || typeof payload !== 'object' || !payload.y) {
                            // Not a valid sxrpc message, ignore.
                            return;
                        }
                        sxrpc._handleMessage(payload);
                    } catch (err) {
                        console.error('[DHT] Error processing DataChannel message', err);
                        devlog('[DHT] dataChannel:messageError', { peer: id, error: err?.message });
                    }
                };

                if (typeof dc.addEventListener === 'function') {
                    dc.addEventListener('message', handleDataChannelMessage);
                } else {
                    dc.onmessage = handleDataChannelMessage;
                }

                sxrpc.peerId = id;
                this.peerSXRPC.set(id, sxrpc);
                this.emit('peer-verified', id);
                if (opts.wrtcCallbacks && opts.wrtcCallbacks.onDataChannel) {
                    opts.wrtcCallbacks.onDataChannel(id, dc, label);
                }
            },
            (id, state) => {
                if (state === 'disconnected' || state === 'failed' || state === 'closed') {
                    this.peerSXRPC.delete(id);
                    this.routingTable.removePeer(id);
                }
                if (opts.wrtcCallbacks && opts.wrtcCallbacks.onStateChange) {
                    opts.wrtcCallbacks.onStateChange(id, state);
                }
            }
        );
        this.activeEids = new Map();
        // Track gateway connection statuses
        // Map<url, { state: 'connecting'|'open'|'closed'|'error', lastError?: Error, openTimeMs?: number }>
        this.gatewayStatuses = new Map();
        // Track peer SXRPC connections
        // Map<peerId, SXRPC>
        this.peerSXRPC = new Map();

        this.on('peer-verified', (peerId) => {
            const sxrpc = this.peerSXRPC.get(peerId);
            if (!sxrpc) return;

            // Announce local eids to new peer
            for (const [eid, record] of this.activeEids.entries()) {
                if (!record?.local) continue;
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
    
    // --- Gateway Management ---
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

    announce(eid, callback) {
        try {
            const normalizedEid = this._normalizeEid(eid);
            if (!normalizedEid) {
                throw new Error('announce requires { eid }');
            }
            const record = this._getOrCreateEidRecord(normalizedEid);
            record.local = true;
            record.lastAnnounced = Date.now();
            record.peers.add(this.id);

            let delivered = false;
            for (const [, sxrpc] of this.peerSXRPC.entries()) {
                if (!sxrpc) continue;
                delivered = true;
                this._announceToPeer(sxrpc, normalizedEid, callback);
            }

            this.emit('announce', { eid: normalizedEid, from: this.id });

            if (!delivered && callback) {
                callback(null, { ok: true, pending: true });
            }

            return true;
        } catch (e) {
            if (callback) callback(e);
            return false;
        }
    }

    // Request peers interested in the given eid
    async requestPeers(eid) {
        const normalizedEid = this._normalizeEid(eid);
        if (!normalizedEid) {
            throw new Error('requestPeers requires eid');
        }

        if (this.peerSXRPC.size === 0) {
            return [];
        }

        const discoveryPromises = [];
        for (const [remoteId, sxrpc] of this.peerSXRPC.entries()) {
            discoveryPromises.push(new Promise((resolve) => {
                sxrpc.find_peers({ eid: normalizedEid }, (err, res) => {
                    if (err) {
                        console.warn('[DHT] find_peers error from', remoteId, err);
                        resolve([]);
                        return;
                    }
                    const peers = res?.a?.peers || [];
                    resolve(peers);
                });
            }));
        }

        const results = await Promise.all(discoveryPromises);
        const aggregate = new Set();
        for (const list of results) {
            for (const peerId of list) {
                if (peerId && peerId !== this.id) {
                    aggregate.add(peerId);
                }
            }
        }
        const record = this._getOrCreateEidRecord(normalizedEid);
        aggregate.forEach((peerId) => record.peers.add(peerId));
        record.lastSeen = Date.now();

        const peersArray = Array.from(aggregate);
        this.emit('peers', { eid: normalizedEid, peers: peersArray });
        return peersArray;
    }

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
}