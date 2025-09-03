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
        this.xrpcs = new Map();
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
                } catch (err) {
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
                    }, this.id, this.publicKey, this.signFunction, this.verifyFunction);  // Pass signing function and public key and verifyFunction

                    clearTimeout(timeoutId);
                    xrpc.announce({ id: this.id, infoHash: this.id });

                    this.webSockets.set(url, ws);
                    this.xrpcs.set(url, xrpc);
                    ws._xrpc = xrpc;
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
                    this.xrpcs.delete(url);
                };

                ws.onerror = (err) => {
                    clearTimeout(timeoutId);
                    reject(err);
                };

                const timeoutId = setTimeout(() => {
                    ws.close();
                    reject(new Error('Connection timed out'));
                }, timeout);
            });
        }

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
                this.xrpcs.delete(url);
            }

            connect(url, timeout).then(ws => {
                console.log('[DHT] Connected to tracker:', url);
            }).catch(err => {
                console.error('[DHT] Failed to connect to tracker:', url, err);
            });
        }
    }

    // DHT methods go here
}