// zion.js

import { EventEmitter } from 'events';
import { XRPC } from './lib/xrpc.js';
import { WebRTCManager } from "./webrtc.js";
import { createTorrent, parseMagnet } from "./magnet.js";
import { fromMnemonic, toMnemonic, isMnemonic } from './utils.js';
import * as secp from './noble-secp256k1.js';

export class ZION extends EventEmitter {

    /**
     * @param {Uint8Array|string} [opts.privateKey] - Optional 32-byte or mnemonic seed
     * @param {string} [opts.gateway] - Optional WebSocket tracker URL
     */
    constructor (opts = {}) {
        super();

        // ------ Identity ------
        this.privateKey = opts.privateKey || this._generatePrivateKey();
        this.mnemonic = toMnemonic(this.privateKey);
        this.publicKey = this._derivePublicKey(this.privateKey);
        this.id = this._derivepeerId(this.publicKey);
        this.idBuffer = this.publicKey.slice(0, 33);

        // ------ Networking ------
        this.gateway = opts.gateway || ['ws://localhost:8001'];
        this.webSockets = null;
        this.socketReconnectInterval = opts.reconnectInterval || 6000; // 6 seconds
        this._connectToGateway();

        this.wrtc = new WebRTCManager(
            this.id,
            (id, dc) => {
                // Handle new data channel
            },
            (id, state) => {
                // Handle state changes
            }
        );

        this.xrpcs = new Map();

        // ----- Package Management -----
        this.packages = new Map();

    }

    seed(files, opts = {}, onProgress) {
        // Create the torrent
        createTorrent(files, opts, onProgress).then(torrent => {
            // Announce the new torrent to the DHT via xrpc
            this.xrpcs.forEach(xrpc => {
                xrpc.announce({ id: this.id, infoHash: torrent.infoHash });
            });
        });
    }

    peer(peerId) {
        const offer = this.wrtc.createOfferBundle();
        const msg = {
            id: this.id,
            peerId,
            offer
        };
        this.xrpcs.forEach(xrpc => {
            xrpc.peer(peerId);
        });
    }

    _connectToGateway() {
        // Connect to the WebSocket gateway
        if (!Array.isArray(this.gateway) || this.gateway.length === 0) return;

        // Map to hold persistent sockets: url -> WebSocket
        if (!this.webSockets) this.webSockets = new Map();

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
                            console.error('[ZION] Error sending WebSocket message:', err);
                        }
                    }, this.id);

                    clearTimeout(timeoutId);
                    this.webSockets.set(url, ws);
                    ws._xrpc = xrpc;
                    resolve(ws);
                };

                ws.onmessage = (event) => {
                // TODO: handle peerwire relay messages too ???
                    try {
                        const data = JSON.parse(event.data);
                        if (ws._xrpc) {
                            ws._xrpc._handleMessage(data);
                        }
                    } catch (err) {
                        console.error('[ZION] Error parsing WebSocket message:', err);
                    }
                };

                ws.onclose = () => {
                    clearTimeout(timeoutId);
                    this.webSockets.delete(url);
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
            }

            connect(url, timeout).then(ws => {
                console.log('[ZION] Connected to tracker:', url);
            }).catch(err => {
                console.error('[ZION] Failed to connect to tracker:', url, err);
            });
        }
    }

    _generatePrivateKey() {
        self.privateKey = window.crypto.getRandomValues(new Uint8Array(32));
        self.mnemonic = toMnemonic(self.privateKey);
        return self.privateKey;
    }

    _derivePublicKey(privateKey) {
        this.publicKey = secp.getPublicKey(privateKey);
        return this.publicKey;
    }

    _derivepeerId(publicKey) {
        this.idBuffer = publicKey.slice(0, 33);
        this.id = toHex(this.idBuffer);
        return this.id;
    }

}