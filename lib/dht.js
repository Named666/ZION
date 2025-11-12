// dht.js

import { EventEmitter } from 'events';
import { SXRPC } from './sxrpc.js';
import { WebRTCManager } from "./webrtc.js";
import { RoutingTable } from './routingTable.js';
import { devlog } from '../utils.js';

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
        this.socketReconnectInterval = opts.reconnectInterval || 6000;
        this.sentCandidateCache = new Map(); // Map<peerId, Set<string>> to dedupe ICE dispatches

        this.wrtc = new WebRTCManager(
            this.id,
            (id, dc, label) => {
                const sxrpc = new SXRPC((msg) => dc.send(JSON.stringify(msg)), this, () => dc.close());
                this._registerSXRPCHandlers(sxrpc);

                const handleDataChannelMessage = (event) => {
                    let payload = event.data;
                    try {
                        if (payload instanceof ArrayBuffer) {
                            payload = new TextDecoder().decode(payload);
                        }
                        if (typeof payload === 'string') {
                            payload = JSON.parse(payload);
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
                this._reannounceToPeer(sxrpc);
                this.emit('peer-verified', id);
                if (opts.wrtcCallbacks && opts.wrtcCallbacks.onDataChannel) {
                    opts.wrtcCallbacks.onDataChannel(id, dc, label);
                }
            },
            (id, state) => {
                if (state === 'disconnected' || state === 'failed' || state === 'closed') {
                    this.peerSXRPC.delete(id);
                    this.sentCandidateCache.delete(id);
                }
                if (opts.wrtcCallbacks && opts.wrtcCallbacks.onStateChange) {
                    opts.wrtcCallbacks.onStateChange(id, state);
                }
            },
            {
                onIceCandidate: (toNodeId, candidate) => this._dispatchIceCandidate(toNodeId, candidate)
            }
    );
    this.activeEids = new Map();

        // Track gateway connection statuses
        // Map<url, { state: 'connecting'|'open'|'closed'|'error', lastError?: Error, openTimeMs?: number }>
        this.gatewayStatuses = new Map();
        // Track peer SXRPC connections
        // Map<peerId, SXRPC>
        this.peerSXRPC = new Map();
        this.pendingOffers = new Map();
    }

    _getOrCreateEidRecord(eid) {
        if (!eid) {
            return null;
        }
        if (!this.activeEids.has(eid)) {
            this.activeEids.set(eid, {
                peers: new Set(),
                local: false,
                lastAnnounced: 0
            });
        }
        const record = this.activeEids.get(eid);
        if (!(record.peers instanceof Set)) {
            record.peers = new Set(record.peers || []);
        }
        return record;
    }

    _registerSXRPCHandlers(sxrpc) {
        if (!sxrpc || sxrpc.__dhtHandlersAttached) return;
        sxrpc.__dhtHandlersAttached = true;

        sxrpc.on('offer', async ({ from, offer }) => {
            devlog('[DHT] offer:received', {
                from,
                local: this.id,
                hasOffer: offer,
                label: offer?.label,
                candidateCount: Array.isArray(offer?.candidates) ? offer.candidates.length : 0
            });
            if (!offer) return;
            try {
                const normalizedOffer = { ...offer };
                if (!normalizedOffer.id && from) normalizedOffer.id = from;
                if (!normalizedOffer.from && from) normalizedOffer.from = from;
                if (!normalizedOffer.to) normalizedOffer.to = this.id;
                const originId = normalizedOffer.from || from;
                if (originId === this.id) {
                    devlog('[DHT] offer:ignoredSelf', { from });
                    return;
                }
                if (normalizedOffer.to && normalizedOffer.to !== this.id) {
                    devlog('[DHT] offer:skippedWrongTarget', { expected: this.id, actual: normalizedOffer.to, from });
                    return;
                }
                const answer = await this.respondToOffer(normalizedOffer);
                if (answer) {
                    try {
                        await sxrpc.answer({ to: from, answer });
                        devlog('[DHT] offer:answerDispatched', {
                            to: from,
                            from: this.id,
                            candidateCount: Array.isArray(answer?.candidates) ? answer.candidates.length : 0,
                            label: answer?.label
                        });
                    } catch (err) {
                        console.error('[DHT] Failed to send answer back to peer', from, err);
                        devlog('[DHT] offer:answerDispatchError', { to: from, error: err?.message });
                    }
                }
            } catch (err) {
                console.error('[DHT] Failed to respond to offer from', from, err);
                devlog('[DHT] offer:handlerError', { from, error: err?.message });
            }
        });

        sxrpc.on('answer', async ({ from, answer }) => {
            const responderId = from || answer?.from;
            devlog('[DHT] answer:received', {
                from,
                responderId,
                local: this.id,
                candidateCount: Array.isArray(answer?.candidates) ? answer.candidates.length : 0,
                label: answer?.label,
                pendingOffers: this.pendingOffers.size
            });
            if (!responderId) {
                return;
            }
            if (responderId === this.id) {
                devlog('[DHT] answer:ignoredSelf', { responderId });
                return;
            }

            const pending = this.pendingOffers.get(responderId);
            if (pending) {
                if (pending.timeout) clearTimeout(pending.timeout);
                this.pendingOffers.delete(responderId);
            }

            try {
                await this.receiveAnswer(responderId, answer);
                devlog('[DHT] answer:processed', { responderId });
            } catch (err) {
                if (err?.name === 'InvalidStateError' && /Called in wrong state: stable/.test(err?.message || '')) {
                    console.debug('[DHT] Ignoring duplicate answer from', responderId);
                    devlog('[DHT] answer:duplicate', { responderId });
                } else {
                    console.error('[DHT] Failed to process answer from', responderId, err);
                    devlog('[DHT] answer:handlerError', { responderId, error: err?.message });
                }
            }
        });

        sxrpc.on('candidate', async ({ from, candidate }) => {
            devlog('[DHT] candidate:received', {
                from,
                local: this.id,
                hasCandidate: !!candidate,
                type: candidate?.type,
                via: sxrpc.peerId
            });
            if (!candidate || !this.wrtc || typeof this.wrtc.addCandidate !== 'function') return;
            if (from === this.id) return;
            try {
                const applied = await this.wrtc.addCandidate(from, candidate);
                devlog('[DHT] candidate:forwarded', { from, applied });
            } catch (err) {
                console.error('[DHT] Failed to add ICE candidate from', from, err);
                devlog('[DHT] candidate:handlerError', { from, error: err?.message });
            }
        });

        sxrpc.on('offer-relay-missing', ({ from, to }) => {
            console.warn('[DHT] Offer relay target missing', { from, to });
            devlog('[DHT] offer:relayMissing', { from, to });
        });
    }

    _announceToPeer(sxrpc, eid, callback) {
        if (!sxrpc || !eid) return;
        try {
            sxrpc.announce({ from: this.id, eid }, (err, res) => {
                if (callback) callback(err, res);
            });
        } catch (err) {
            if (callback) callback(err);
            else console.error('[DHT] Failed to announce eid', eid, 'to peer', err);
        }
    }

    _reannounceToPeer(sxrpc) {
        if (!sxrpc) return;
        for (const [eid, record] of this.activeEids.entries()) {
            if (record?.local) {
                this._announceToPeer(sxrpc, eid);
            }
        }
    }

    _dispatchIceCandidate(targetId, candidate) {
        if (!targetId || !candidate) return;
        if (targetId === this.id) return;

        const fingerprint = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
        if (!fingerprint) return;

        devlog('[DHT] dispatchIceCandidate:start', {
            from: this.id,
            targetId,
            type: candidate?.type,
            fingerprintPreview: fingerprint.slice(0, 48)
        });

        if (!this.sentCandidateCache.has(targetId)) {
            this.sentCandidateCache.set(targetId, new Set());
        }
        let cache = this.sentCandidateCache.get(targetId);
        if (cache.has(fingerprint)) {
            devlog('[DHT] dispatchIceCandidate:deduped', { targetId, cacheSize: cache.size });
            return;
        }
        cache.add(fingerprint);
        if (cache.size > 256) {
            // Prevent unbounded growth by trimming oldest entries
            const trimmed = new Set(Array.from(cache).slice(-128));
            this.sentCandidateCache.set(targetId, trimmed);
            cache = trimmed;
            devlog('[DHT] dispatchIceCandidate:cacheTrimmed', { targetId, cacheSize: cache.size });
        }

        let dispatched = false;
        const direct = this.peerSXRPC.get(targetId);
        if (direct) {
            try {
                direct.candidate({ to: targetId, candidate });
                dispatched = true;
                devlog('[DHT] dispatchIceCandidate:direct', { targetId });
            } catch (err) {
                console.error('[DHT] Failed to send ICE candidate directly to', targetId, err);
                devlog('[DHT] dispatchIceCandidate:directError', { targetId, error: err?.message });
            }
        }

        if (dispatched) {
            return;
        }

        for (const [peerId, sxrpc] of this.peerSXRPC.entries()) {
            if (!sxrpc) continue;
            if (peerId === targetId && dispatched) continue;
            try {
                sxrpc.candidate({ to: targetId, candidate });
                dispatched = true;
                devlog('[DHT] dispatchIceCandidate:relayed', { targetId, via: peerId });
            } catch (err) {
                console.error('[DHT] Failed to relay ICE candidate via', peerId, err);
                devlog('[DHT] dispatchIceCandidate:relayError', { targetId, via: peerId, error: err?.message });
            }
        }

        if (!dispatched) {
            console.warn('[DHT] No route available to relay ICE candidate for', targetId);
            devlog('[DHT] dispatchIceCandidate:noRoute', { targetId });
            cache.delete(fingerprint);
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

                    this._registerSXRPCHandlers(sxrpc);

                    clearTimeout(timeoutId);

                    // Self announce to initiate session verification
                    sxrpc.announce({ eid: this.id });

                    // Listen for verification
                    sxrpc.on('verified', (peerId) => {
                        console.log('[DHT] Peer verified:', peerId);
                        sxrpc.peerId = peerId;
                        this.peerSXRPC.set(peerId, sxrpc);
                        this._reannounceToPeer(sxrpc);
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
                            ws._sxrpc._handleMessage(data);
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
                        this.sentCandidateCache.delete(peerId);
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
            if (!eid) {
                throw new Error('announce requires { eid }');
            }
            const record = this._getOrCreateEidRecord(eid);
            record.local = true;
            record.lastAnnounced = Date.now();
            record.peers.add(this.id);

            let delivered = false;
            for (const [, sxrpc] of this.peerSXRPC.entries()) {
                if (!sxrpc) continue;
                delivered = true;
                this._announceToPeer(sxrpc, eid, callback);
            }

            this.emit('announce', { eid, from: this.id });

            if (!delivered && callback) {
                callback(null, { ok: true, pending: true });
            }

            return true;
        } catch (e) {
            if (callback) callback(e);
            return false;
        }
    }

    // DHT methods go here
    async createOfferBundle() {
        // Wrapper to expose WebRTCManager.createOfferBundle to callers
        // infoHash is currently unused by WebRTCManager but kept for compatibility
        return await this.wrtc.createOfferBundle();
    }

    async respondToOffer(offerBundle) {
        return await this.wrtc.respondToOffer(offerBundle);
    }

    async receiveAnswer(fromNodeId, answerBundle) {
        return await this.wrtc.receiveAnswer(fromNodeId, answerBundle);
    }

    async requestPeers(eid) {
        if (!eid) {
            throw new Error('requestPeers requires eid');
        }

        if (this.peerSXRPC.size === 0) {
            return [];
        }

        const discoveryPromises = [];
        for (const [remoteId, sxrpc] of this.peerSXRPC.entries()) {
            discoveryPromises.push(new Promise((resolve) => {
                sxrpc.get_peers({ eid }, (err, res) => {
                    if (err) {
                        console.warn('[DHT] get_peers error from', remoteId, err);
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
        const record = this._getOrCreateEidRecord(eid);
        aggregate.forEach((peerId) => record.peers.add(peerId));
        record.lastSeen = Date.now();

        const peersArray = Array.from(aggregate);
        this.emit('peers', { eid, peers: peersArray });
        return peersArray;
    }

    async find_peer(peerId) {
        if (!peerId) {
            return null;
        }

        if (this.peerSXRPC.has(peerId)) {
            console.log('[DHT] Already connected to peer:', peerId);
            return this.peerSXRPC.get(peerId);
        }

        const existingPending = this.pendingOffers.get(peerId);
        if (existingPending) {
            if (Date.now() - existingPending.createdAt < this.socketReconnectInterval) {
                return null;
            }
            if (existingPending.timeout) clearTimeout(existingPending.timeout);
            this.pendingOffers.delete(peerId);
        }

        const pendingRecord = {
            createdAt: Date.now(),
            timeout: setTimeout(() => {
                this.pendingOffers.delete(peerId);
            }, this.socketReconnectInterval * 3)
        };
        this.pendingOffers.set(peerId, pendingRecord);

        let dispatched = false;
        for (const [id, sxrpc] of this.peerSXRPC.entries()) {
            if (!sxrpc) continue;
            if (id === peerId) {
                console.log('[DHT] Already connected to peer:', peerId);
                if (pendingRecord.timeout) clearTimeout(pendingRecord.timeout);
                this.pendingOffers.delete(peerId);
                return sxrpc;
            }
            try {
                dispatched = true;
                devlog('[DHT] find_peer:relayRequest', { target: peerId, via: id });
                sxrpc.find_peer({ to: peerId }, (err, res) => {
                    if (err) {
                        if (err?.message !== 'Timeout waiting for response') {
                            console.warn('[DHT] find_peer callback error', err);
                        }
                        devlog('[DHT] find_peer:relayCallbackError', { target: peerId, via: id, error: err?.message });
                        return;
                    }
                    if (res?.a?.peers?.length) {
                        const payloadEid = res.a.eid || peerId;
                        this.emit('peers', { eid: payloadEid, peers: res.a.peers });
                        devlog('[DHT] find_peer:relayCallbackPeers', { target: peerId, via: id, peerCount: res.a.peers.length });
                    }
                });
            } catch (e) {
                console.error('[DHT] Error invoking find_peer on sxrpc for', id, e);
                devlog('[DHT] find_peer:relayError', { target: peerId, via: id, error: e?.message });
            }
        }

        if (!dispatched) {
            const pending = this.pendingOffers.get(peerId);
            if (pending?.timeout) clearTimeout(pending.timeout);
            this.pendingOffers.delete(peerId);
            devlog('[DHT] find_peer:noRelayAvailable', { target: peerId });
        }

        return null;    
    }
}