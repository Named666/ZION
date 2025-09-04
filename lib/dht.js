// dht.js

import { EventEmitter } from 'events';
import { XRPC } from '../lib/xrpc.js';
import { WebRTCManager } from "../webrtc.js";

export class DHT extends EventEmitter {
    constructor(id, store, onReady, opts = {}) {
        super();
        this.id = id;
        this.store = store;
        this.onReady = onReady;
        this.signFunction = opts.signFunction;  // Store the secure signing function
        this.publicKey = opts.publicKey;        // Store public key
        this.verifyFunction = opts.verifyFunction; // Store verification function if provided

        // Networking variables moved from ZION
        this.gateway = opts.gateway || ['ws://localhost:8001'];
        this.webSockets = new Map();
        this.socketReconnectInterval = opts.reconnectInterval || 6000;
        this.wrtc = new WebRTCManager(
            this.id,
            opts.wrtcCallbacks?.onDataChannel || ((id, dc) => {}),
            opts.wrtcCallbacks?.onStateChange || ((id, state) => {})
        );
        this.infoHashes = new Map();

        // Track gateway connection statuses
        // Map<url, { state: 'connecting'|'open'|'closed'|'error', lastError?: Error, openTimeMs?: number }>
        this.gatewayStatuses = new Map();
    }

    connectToGateway() {
        // Connect to the WebSocket gateway
        if (!Array.isArray(this.gateway) || this.gateway.length === 0) return;

        const maxOpen = 3;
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

                    const xrpc = new XRPC((msg) => {
                        try {
                            ws.send(JSON.stringify(msg));
                        } catch (err) {
                            console.error('[DHT] Error sending WebSocket message:', err);
                        }
                    }, this, () => ws.close());  // Pass DHT instance and close function

                    clearTimeout(timeoutId);

                    // Self announce to initiate session verification
                    xrpc.announce({ id: this.id, infoHash: this.id });

                    // Listen for verification
                    xrpc.on('verified', (peerId) => {
                        console.log('[DHT] Peer verified:', peerId);
                        this.infoHashes.set(peerId, new Map());
                        this.infoHashes.get(peerId).set(peerId, xrpc);
                    });

                    this.webSockets.set(url, ws);
                    ws._xrpc = xrpc;
                    this.gatewayStatuses.set(url, { state: 'open', openTimeMs: openTime });
                    this.emit('gateway-status', url, this.gatewayStatuses.get(url));
                    resolve(ws);
                };

                ws.onmessage = (event) => {
                    try {
                        const data = JSON.parse(event.data);
                        if (ws._xrpc) {
                            ws._xrpc._handleMessage(data);
                        }
                    } catch (err) {
                        console.error('[DHT] Error parsing WebSocket message:', err);
                    }
                };

                ws.onclose = () => {
                    clearTimeout(timeoutId);
                    this.webSockets.delete(url);
                    if (ws._xrpc && ws._xrpc.peerId) {
                        const peerId = ws._xrpc.peerId;
                        this.infoHashes.get(peerId).delete(peerId);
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

        for (let url of this.gateway) {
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

    // DHT methods go here
    find_peer(peerId) {
        const offer = this.wrtc.createOfferBundle();
        for (const [id, xrpc] of this.infoHashes.entries()) {
            if (id === peerId) {
                console.log("[DHT] Already connected to peer:", peerId);
                return xrpc;
            }

            xrpc.find_peer({ id: this.id, peerId, offer });
        }
    }


}