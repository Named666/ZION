// index.js

import { EventEmitter } from 'events';
import { createPackage, parseMagnet, createRoom } from "./lib/magnet.js";
import { Package } from './lib/package.js';
import { fromMnemonic, toMnemonic, isMnemonic, toHex } from './lib/utils.js';
import { encryptWithSharedKey, decryptWithSharedKey, deriveSharedKey } from './lib/encryption.js';
import * as secp from '@noble/secp256k1';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { DHT } from './lib/dht.js';
import { createBrowserServer, registerSW } from './lib/browserServer.js';

let DEFAULT_SERVICE_WORKER_URL = null;
function resolveDefaultServiceWorkerURL() {
    if (DEFAULT_SERVICE_WORKER_URL !== null) return DEFAULT_SERVICE_WORKER_URL;
    try {
        DEFAULT_SERVICE_WORKER_URL = new URL('./sw-zion.js', import.meta.url).href;
    } catch (err) {
        DEFAULT_SERVICE_WORKER_URL = null;
        if (typeof console !== 'undefined' && console.warn) {
            console.warn('[ZION] Unable to resolve default ServiceWorker URL from package', err);
        }
    }
    return DEFAULT_SERVICE_WORKER_URL;
}

export function getDefaultServiceWorkerURL() {
    return resolveDefaultServiceWorkerURL();
}

if (!secp.utils || !secp.utils.sha256) {
    // direct sha256 function used by noble
    secp.utils.sha256 = sha256;
    // provide a simple hmac wrapper expected by some noble internals
    secp.utils.hmacSha256Sync = (key, ...msgs) => {
        const msg = msgs.length === 1 ? msgs[0] : Uint8Array.from(msgs.reduce((acc, m) => acc.concat(Array.from(m)), []));
        return hmac(sha256, key)(msg);
    };
}

export class ZION extends EventEmitter {

    /**
     * @param {Uint8Array|string} [opts.privateKey] - Optional 32-byte or mnemonic seed
     * @param {string[]} [opts.gateways] - Optional WebSocket tracker URLs
     */
    constructor (opts = {}) {
        super();

        // ------ Identity ------
        this.privateKey = opts.privateKey || this._generatePrivateKey();
        this.mnemonic = toMnemonic(this.privateKey);
        this.publicKey = this._derivePublicKey(this.privateKey);
        this.id = this._derivepeerId(this.publicKey);
        this.idBuffer = this.publicKey.slice(0, 33);

        // Secure signing function (encapsulates private key)
        // Explicitly hash messages with sha256 and normalize signature/public key formats
        this.signFunction = async (message) => {
            const msgBytes = (message instanceof Uint8Array) ? message : new TextEncoder().encode(String(message));
            const hash = sha256(msgBytes);
            const sig = await secp.signAsync(hash, this.privateKey);
            return sig;
        };

        this.verifyFunction = async (message, signature, publicKey) => {
            const msgBytes = (message instanceof Uint8Array) ? message : new TextEncoder().encode(String(message));
            const hash = sha256(msgBytes);
            const sigArr = (signature instanceof Uint8Array) ? signature : new Uint8Array(signature);
            const sig64 = (sigArr.length > 64) ? sigArr.slice(0, 64) : sigArr;
            const pub = (publicKey instanceof Uint8Array) ? publicKey : new Uint8Array(publicKey);
            return secp.verifyAsync(sig64, hash, pub);
        };

        // ------ Networking ------
        this.dht = new DHT(this.id, null, () => {
            // DHT is ready
        }, {
            gateways: opts.gateways,
            reconnectInterval: opts.reconnectInterval,
            signFunction: this.signFunction,  // Pass signing function (not private key)
            verifyFunction: this.verifyFunction, // Pass verification function
            getSharedSecret: (...args) => this.deriveSharedKey(...args),
            encrypt: (...args) => this.encryptWithPeer(...args),
            decrypt: (...args) => this.decryptFromPeer(...args),
            publicKey: this.publicKey,        // Public key is safe to pass
            wrtcCallbacks: {
                onDataChannel: (id, dc) => {
                    // Handle new data channel
                },
                onStateChange: (id, state) => {
                    // Handle state changes
                }
            }
        });
        if (opts.gateways && opts.gateways.length > 0) {
            this.dht.connectToGateway();
        }

        // ----- Package Management -----
        this.packages = new Map();
        this.peerPackages = new Map();
        this.packagePeers = new Map();
        this.pendingPeerConnections = new Map();

        // Browser streaming / ServiceWorker state
        this.serviceWorker = null;
        this.serviceWorkerRegistration = null;
        this._serviceWorkerReadyPromise = null;
        this.serviceWorkerScriptURL = null;
        this._controllerReadyPromise = null;

        this._bindDhtEventHandlers();

    }

    async seed(files, opts = {}, onProgress) {
        if (!Array.isArray(files) || files.length === 0) {
            throw new Error('seed requires a non-empty array of File/Blob objects');
        }

        const emitProgress = this._wrapProgressCallback(onProgress);
        const hashingProgress = emitProgress ? (processed, total) => emitProgress({ type: 'hash', processed, total }) : undefined;

        try {
            console.log('[ZION] seed: creating package from', files.length, 'files');
            const built = await createPackage(files, opts, hashingProgress);
            console.log('[ZION] seed: package created with eid', built.eid);
            
            const meta = { ...built.meta, isLocal: true };
            const pkg = new Package(built.eid, this, {
                magnet: built.magnet,
                trackers: built.trackers,
                meta,
                filesSource: files
            });

            this._registerPackage(pkg);
            this._wirePackageProgress(pkg, emitProgress);
            this.emit('package', pkg);

            const importProgress = emitProgress ? (evt) => emitProgress({ ...evt, type: evt.type || 'import', eid: pkg.eid }) : undefined;
            await pkg.importFiles(files, importProgress);
            console.log('[ZION] seed: files imported, now announcing');

            try {
                await this.dht.announce(pkg.eid);
                console.log('[ZION] seed: announced eid', pkg.eid);
            } catch (err) {
                console.error('[ZION] Failed to announce seeded package', err);
            }

            emitProgress?.({ type: 'ready', eid: pkg.eid, status: 'seeding' });
            return pkg;
        } catch (err) {
            console.error('[ZION] Failed to create package for seeding', err);
            throw err;
        }
    }

    async fetch(target, onProgress) {
        const emitProgress = this._wrapProgressCallback(onProgress);
        const request = this._normalizeFetchTarget(target);
        console.log('[ZION] fetch', { eid: request.eid, magnet: request.magnet });
        let pkg = this.packages.get(request.eid);

        if (!pkg) {
            pkg = new Package(request.eid, this, {
                magnet: request.magnet,
                trackers: request.trackers,
                meta: request.meta || null,
                mode: 'downloading'
            });
            this._registerPackage(pkg);
            this.emit('package', pkg);
        }

        this._wirePackageProgress(pkg, emitProgress);
        emitProgress?.({ type: 'status', eid: pkg.eid, status: 'discovering' });

        try {
            console.log('[ZION] fetch: requesting peers for', pkg.eid);
            const peers = await this.dht.requestPeers(pkg.eid);
            console.log('[ZION] fetch: got peers', peers);
            this._handleDiscoveredPeers(pkg.eid, peers);
        } catch (err) {
            console.error('[ZION] Failed to request peers for', pkg.eid, err);
        }

        return pkg;
    }

    _bindDhtEventHandlers() {
        if (!this.dht) return;
        this.dht.on('peers', ({ eid, peers }) => this._handleDiscoveredPeers(eid, peers));
        this.dht.on('pwp-handshake', (evt) => this._handlePwpHandshake(evt));
        this.dht.on('pwp-message', (evt) => this._handlePwpMessage(evt));
        this.dht.on('peer-wire-closed', ({ peerId }) => this._handlePeerWireClosed(peerId));
        
        // When a new peer connects, re-query for any pending packages that have no peers yet
        // AND attach the peer to any packages that were waiting for it
        this.dht.on('peer-verified', (peerId) => {
            const protocols = this.dht.getPeerProtocols?.(peerId) || null;
            
            // Check if this peer is in any package's known peers set and attach them
            for (const [eid, knownPeers] of this.packagePeers.entries()) {
                if (knownPeers.has(peerId)) {
                    const pkg = this.packages.get(eid);
                    if (pkg && protocols) {
                        console.log('[ZION] Peer verified, attaching to waiting package:', peerId, eid);
                        pkg.attachPeer(peerId, protocols);
                    }
                }
            }
            
            // Re-query for packages with no attached peers
            for (const [eid, pkg] of this.packages.entries()) {
                // Only re-query if package has no peers attached yet
                if (pkg.peers && pkg.peers.size === 0 && pkg.mode === 'downloading') {
                    console.log('[ZION] New peer connected, re-querying for package:', eid);
                    this.dht.requestPeers(eid).then(peers => {
                        this._handleDiscoveredPeers(eid, peers);
                    }).catch(err => {
                        console.warn('[ZION] Re-query failed for', eid, err?.message);
                    });
                }
            }
        });
    }

    _registerPackage(pkg) {
        if (!pkg || !pkg.eid) return pkg;
        const key = typeof pkg.eid === 'string' ? pkg.eid.toLowerCase() : pkg.eid;
        if (!this.packages.has(key)) {
            this.packages.set(key, pkg);
        }
        if (!this.packagePeers.has(key)) {
            this.packagePeers.set(key, new Set());
        }
        // Auto-attach to server if it exists
        if (this._server) {
            try {
                this._server.attachPackage(pkg);
            } catch (err) {
                console.warn('[ZION] Failed to attach package to server', err);
            }
        }
        return pkg;
    }

    _wrapProgressCallback(onProgress) {
        if (typeof onProgress !== 'function') return null;
        return (payload) => {
            try {
                onProgress(payload);
            } catch (err) {
                console.error('[ZION] progress callback error', err);
            }
        };
    }

    _wirePackageProgress(pkg, emitProgress) {
        if (!pkg || typeof emitProgress !== 'function') return;
        const metadataHandler = () => emitProgress({ type: 'metadata', eid: pkg.eid, files: pkg.fileList, length: pkg.length, pieceLength: pkg.pieceLength });
        const pieceHandler = (index, buffer) => emitProgress({ type: 'piece', eid: pkg.eid, index, length: buffer?.length || 0 });
        const doneHandler = () => emitProgress({ type: 'done', eid: pkg.eid });
        pkg.once('metadata', metadataHandler);
        pkg.on('piece', pieceHandler);
        pkg.once('done', doneHandler);
    }

    _normalizeFetchTarget(target) {
        if (!target) {
            throw new Error('fetch requires a magnet URI or eid');
        }

        let magnet = null;
        let eid = null;
        let trackers = [];
        let meta = null;

        if (typeof target === 'string') {
            if (target.startsWith('magnet:')) {
                magnet = target;
                eid = parseMagnet(target);
                trackers = this._extractTrackersFromMagnet(target);
            } else {
                eid = target;
            }
        } else if (typeof target === 'object') {
            magnet = target.magnet || null;
            eid = target.eid || (magnet ? parseMagnet(magnet) : null);
            if (Array.isArray(target.trackers)) {
                trackers = trackers.concat(target.trackers);
            }
            if (magnet) {
                trackers = trackers.concat(this._extractTrackersFromMagnet(magnet));
            }
            if (target.meta) meta = target.meta;
        }

        if (magnet && !eid) {
            eid = parseMagnet(magnet);
        }

        if (!eid) {
            throw new Error('Unable to determine eid for fetch target');
        }

        eid = eid.toLowerCase();
        trackers = Array.from(new Set(trackers.filter(Boolean)));

        return { eid, magnet, trackers, meta };
    }

    _extractTrackersFromMagnet(magnet) {
        if (!magnet || typeof magnet !== 'string') return [];
        try {
            const url = new URL(magnet);
            const params = url.searchParams;
            return params.getAll('tr');
        } catch {
            const trackers = [];
            const regex = /[&?]tr=([^&]+)/g;
            let match;
            while ((match = regex.exec(magnet)) !== null) {
                try {
                    trackers.push(decodeURIComponent(match[1]));
                } catch {
                    trackers.push(match[1]);
                }
            }
            return trackers;
        }
    }

    _handleDiscoveredPeers(eid, peers) {
        console.log('[ZION] _handleDiscoveredPeers', { eid, peers, peersLength: peers?.length });
        if (!eid || !Array.isArray(peers) || peers.length === 0) return;
        const normalized = typeof eid === 'string' ? eid.toLowerCase() : eid;
        const pkg = this.packages.get(normalized);
        console.log('[ZION] _handleDiscoveredPeers pkg found:', !!pkg);
        if (!pkg) return;
        let known = this.packagePeers.get(normalized);
        if (!known) {
            known = new Set();
            this.packagePeers.set(normalized, known);
        }
        for (const peerId of peers) {
            // Skip self
            if (!peerId || peerId === this.id) continue;
            // Skip already known peers for this package
            if (known.has(peerId)) continue;
            known.add(peerId);
            
            // Check if peer is already connected via DHT
            const alreadyConnected = this.dht?.peerSXRPC?.has(peerId) || this.dht?.peerSessions?.has(peerId);
            if (alreadyConnected) {
                // Peer is already connected - just attach to package directly
                const protocols = this.dht.getPeerProtocols?.(peerId) || null;
                if (protocols) {
                    console.log('[ZION] Attaching already-connected peer to package:', peerId);
                    pkg.attachPeer(peerId, protocols);
                }
                continue;
            }
            
            // Peer not yet connected - initiate connection in background (non-blocking)
            // Don't await - let it connect asynchronously
            console.log('[ZION] Background connecting to peer:', peerId);
            this._connectToPeerBackground(pkg.eid, peerId);
        }
    }

    /**
     * Initiate peer connection in background without blocking
     * When peer connects, it will be attached via peer-verified event handler
     */
    _connectToPeerBackground(eid, peerId) {
        const key = `${eid}:${peerId}`;
        if (this.pendingPeerConnections.has(key)) {
            return; // Already connecting
        }
        
        // Mark as pending to avoid duplicate connection attempts
        const task = this.dht.find_peer(peerId).then(() => {
            const protocols = this.dht.getPeerProtocols?.(peerId) || null;
            const pkg = this.packages.get(eid);
            if (pkg && protocols) {
                console.log('[ZION] Background peer connected, attaching:', peerId);
                pkg.attachPeer(peerId, protocols);
            }
        }).catch((err) => {
            // Timeout or connection failure - peer may connect later via WebRTC offer
            console.log('[ZION] Background peer connection pending:', peerId, err?.message || err);
        }).finally(() => {
            this.pendingPeerConnections.delete(key);
        });
        
        this.pendingPeerConnections.set(key, task);
    }

    _connectToPeer(eid, peerId) {
        // Legacy method - now just calls background version
        this._connectToPeerBackground(eid, peerId);
        return Promise.resolve();
    }

    _handlePwpHandshake(evt) {
        if (!evt?.peerId) return;
        const eid = evt.eid ? (typeof evt.eid === 'string' ? evt.eid.toLowerCase() : evt.eid) : null;
        
        // Try to find the package by eid
        let pkg = eid ? this.packages.get(eid) : null;
        
        // If no eid in handshake, try to find which package this peer belongs to
        if (!pkg) {
            pkg = this.peerPackages.get(evt.peerId);
        }
        
        if (pkg) {
            const protocols = this.dht.getPeerProtocols?.(evt.peerId) || {};
            pkg.attachPeer(evt.peerId, protocols);
            // Track peer -> package mapping for future messages
            this.peerPackages.set(evt.peerId, pkg);
        }
    }

    _handlePwpMessage(evt) {
        if (!evt?.peerId || !evt.message) return;
        
        // First check direct peer mapping
        let pkg = this.peerPackages.get(evt.peerId);
        
        // If message contains fullInfoHash, try to find/attach to that package
        if (!pkg && evt.message.fullInfoHash) {
            const eid = toHex(evt.message.fullInfoHash).toLowerCase();
            pkg = this.packages.get(eid);
            if (pkg) {
                const protocols = this.dht.getPeerProtocols?.(evt.peerId) || {};
                pkg.attachPeer(evt.peerId, protocols);
                this.peerPackages.set(evt.peerId, pkg);
            }
        }
        
        // If still no package, broadcast to all packages (they will filter by peer)
        if (!pkg) {
            for (const p of this.packages.values()) {
                if (p.peers.has(evt.peerId)) {
                    pkg = p;
                    this.peerPackages.set(evt.peerId, pkg);
                    break;
                }
            }
        }
        
        if (pkg) {
            pkg.handlePeerWireMessage(evt.peerId, evt.message);
        }
    }

    _handlePeerWireClosed(peerId) {
        if (!peerId) return;
        const pkg = this.peerPackages.get(peerId);
        if (pkg) {
            pkg.detachPeer(peerId);
        }
        this.peerPackages.delete(peerId);
        for (const set of this.packagePeers.values()) {
            set.delete(peerId);
        }
    }

    peer(peerId) {
        this.dht.find_peer(peerId);
    }

    /**
     * Create a browser server for streaming files via ServiceWorker
     * @param {Object} opts - Options for the server
     * @param {string} opts.pathname - Base pathname for URLs (default: '/zion')
     * @param {string} opts.controller - Path to ServiceWorker script
     * @returns {Object} Server object with attachPackage/detachPackage methods
     */
    async createServer(opts = {}) {
        if (this._server) return this._server;

        if (typeof window === 'undefined' || typeof navigator === 'undefined' || !navigator.serviceWorker) {
            throw new Error('createServer() requires a browser with ServiceWorker support.');
        }

        const pathname = opts.pathname || '/zion';
        const hasController = Boolean(navigator.serviceWorker.controller);
        const controllerURL = opts.controller || resolveDefaultServiceWorkerURL();

        if (!hasController && !controllerURL) {
            throw new Error('No ServiceWorker controller found. Pass opts.controller or rely on the packaged sw-zion.js before streaming.');
        }

        let registration = null;
        if (!hasController && controllerURL) {
            try {
                registration = await registerSW(controllerURL);
                this.serviceWorkerScriptURL = controllerURL;
            } catch (err) {
                console.warn('[ZION] Failed to register ServiceWorker', err);
                throw err;
            }
        } else if (opts.controller && controllerURL) {
            try {
                registration = await registerSW(controllerURL);
                this.serviceWorkerScriptURL = controllerURL;
            } catch (err) {
                console.warn('[ZION] Failed to register provided ServiceWorker', err);
                throw err;
            }
        }

        try {
            await this._ensureServiceWorkerReady(registration);
        } catch (err) {
            console.warn('[ZION] ServiceWorker ready check failed', err);
            throw err;
        }

        // Try to wait for controller, but don't fail completely on first load
        try {
            await this._awaitController();
        } catch (err) {
            console.warn('[ZION] ServiceWorker controller not available yet:', err.message);
            // On first load, the SW might not control the page yet
            // If we have an active SW but no controller, auto-reload to fix it
            if (!navigator.serviceWorker.controller && this.serviceWorkerRegistration?.active) {
                console.log('[ZION] Attempting to claim clients from active ServiceWorker...');
                // The SW should have already called clients.claim() in its activate event
                // Send explicit claim request and wait briefly
                try {
                    this.serviceWorkerRegistration.active.postMessage({ type: 'ZION_CLAIM_CLIENTS' });
                } catch (e) { /* ignore */ }
                
                await new Promise(resolve => setTimeout(resolve, 500));
                
                if (navigator.serviceWorker.controller) {
                    this.serviceWorker = navigator.serviceWorker.controller;
                    console.log('[ZION] ServiceWorker controller now available');
                } else {
                    // Last resort: auto-reload the page
                    // This ensures the app always works, even on first visit
                    console.log('[ZION] ServiceWorker registered but not controlling. Auto-reloading page...');
                    if (typeof window !== 'undefined' && window.location) {
                        // Use replace() to avoid adding to browser history
                        window.location.reload();
                        // Return a never-resolving promise so code doesn't continue while reloading
                        return new Promise(() => {});
                    }
                }
            }
        }

        const activeWorker = navigator.serviceWorker.controller || this.serviceWorker;
        this.serviceWorker = activeWorker;

        this._server = createBrowserServer({ pathname });
        this._server.pathname = pathname;
        this._server.serviceWorker = this.serviceWorker;
        this._server.registration = this.serviceWorkerRegistration;
        this._server.ready = this._serviceWorkerReadyPromise;
        this._server.swScriptURL = this.serviceWorkerScriptURL;
        this._server.hasController = Boolean(navigator.serviceWorker.controller);

        for (const pkg of this.packages.values()) {
            try {
                this._server.attachPackage(pkg);
            } catch (err) {
                console.warn('[ZION] Failed to attach package to server', err);
            }
        }

        return this._server;
    }

    async _ensureServiceWorkerReady(registration) {
        if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
            throw new Error('ServiceWorker unsupported in this environment.');
        }

        if (registration) {
            try {
                await this._awaitWorkerActivation(registration);
            } catch (err) {
                console.warn('[ZION] ServiceWorker activation wait failed', err);
                throw err;
            }
        }

        if (!this._serviceWorkerReadyPromise) {
            this._serviceWorkerReadyPromise = navigator.serviceWorker.ready.then((reg) => {
                this.serviceWorkerRegistration = reg;
                this.serviceWorker = reg?.active || reg?.waiting || reg?.installing || null;
                return this.serviceWorker;
            }).catch((err) => {
                this._serviceWorkerReadyPromise = null;
                throw err;
            });
        }

        return this._serviceWorkerReadyPromise;
    }

    async _awaitWorkerActivation(registration) {
        if (!registration) return null;
        const worker = registration.active || registration.waiting || registration.installing;
        if (!worker) return null;
        if (worker.state === 'activated') {
            // Give a moment for clients.claim() to complete
            await new Promise(resolve => setTimeout(resolve, 100));
            return worker;
        }
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                worker.removeEventListener('statechange', onStateChange);
                reject(new Error('ServiceWorker activation timeout'));
            }, 10000);
            
            const onStateChange = () => {
                if (worker.state === 'activated') {
                    clearTimeout(timeout);
                    worker.removeEventListener('statechange', onStateChange);
                    // Give a moment for clients.claim() to complete
                    setTimeout(() => resolve(worker), 100);
                } else if (worker.state === 'redundant') {
                    clearTimeout(timeout);
                    worker.removeEventListener('statechange', onStateChange);
                    reject(new Error('ServiceWorker became redundant before activation'));
                }
            };
            worker.addEventListener('statechange', onStateChange);
        });
    }

    async _awaitController(timeoutMs = 15000) {
        if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null;
        if (navigator.serviceWorker.controller) {
            this.serviceWorker = navigator.serviceWorker.controller;
            return this.serviceWorker;
        }

        if (this._controllerReadyPromise) return this._controllerReadyPromise;

        this._controllerReadyPromise = new Promise((resolve, reject) => {
            let resolved = false;
            
            const cleanup = () => {
                if (resolved) return;
                resolved = true;
                navigator.serviceWorker.removeEventListener('controllerchange', onChange);
                navigator.serviceWorker.removeEventListener('message', onMessage);
                clearTimeout(timer);
                clearInterval(pollInterval);
                this._controllerReadyPromise = null;
            };
            
            const onChange = () => {
                if (navigator.serviceWorker.controller) {
                    this.serviceWorker = navigator.serviceWorker.controller;
                    cleanup();
                    resolve(this.serviceWorker);
                }
            };
            
            // Listen for claim complete message from SW
            const onMessage = (event) => {
                if (event.data && event.data.type === 'ZION_CLAIM_COMPLETE') {
                    console.log('[ZION] Received claim complete from ServiceWorker');
                    // Give a brief moment for the controller to update
                    setTimeout(() => {
                        if (navigator.serviceWorker.controller) {
                            this.serviceWorker = navigator.serviceWorker.controller;
                            cleanup();
                            resolve(this.serviceWorker);
                        }
                    }, 50);
                }
            };
            navigator.serviceWorker.addEventListener('message', onMessage);
            
            // Poll for controller in case the event was missed
            const pollInterval = setInterval(() => {
                if (navigator.serviceWorker.controller) {
                    this.serviceWorker = navigator.serviceWorker.controller;
                    cleanup();
                    resolve(this.serviceWorker);
                }
            }, 100);
            
            const timer = setTimeout(() => {
                cleanup();
                // On first load, the ServiceWorker may have activated but not claimed yet
                // Suggest reloading - clients.claim() should work on subsequent loads
                reject(new Error('Timed out waiting for ServiceWorker controller. This usually happens on first load - please reload the page.'));
            }, timeoutMs);
            
            navigator.serviceWorker.addEventListener('controllerchange', onChange);
            
            // Also check immediately in case it's already there
            if (navigator.serviceWorker.controller) {
                this.serviceWorker = navigator.serviceWorker.controller;
                cleanup();
                resolve(this.serviceWorker);
            }
            
            // If we have an active SW but no controller, explicitly request claim
            if (this.serviceWorkerRegistration?.active && !navigator.serviceWorker.controller) {
                console.log('[ZION] Requesting explicit claim from ServiceWorker...');
                this.serviceWorkerRegistration.active.postMessage({ type: 'ZION_CLAIM_CLIENTS' });
            }
        });

        return this._controllerReadyPromise;
    }

    /**
     * Get streaming URL for a file in a package
     * @param {Package|string} pkg - Package instance or eid
     * @param {string} filePath - Path to file within package
     * @returns {string} URL for streaming the file
     */
    getStreamURL(pkg, filePath) {
        if (!this._server) {
            throw new Error('Server not created. Call createServer() first.');
        }
        const eid = typeof pkg === 'string' ? pkg : pkg.eid;
        return `${this._server.pathname}/${eid}/${encodeURIComponent(filePath)}`;
    }

    /**
     * Derive a shared AES key from this node's private key and a peer's public key.
     * @param {Uint8Array|string} peerPublicKey - Peer secp256k1 public key (compressed or uncompressed)
     * @returns {{sharedSecret: Uint8Array, key: Uint8Array}}
     */
    deriveSharedKey(peerPublicKey) {
        return deriveSharedKey(this.privateKey, peerPublicKey);
    }

    /**
     * Encrypt a message for a peer using the ECDH shared secret hashed with SHA-256.
     * @param {Uint8Array|string} peerPublicKey
     * @param {Uint8Array|string} message
     * @param {Object} [opts]
     * @param {Uint8Array} [opts.nonce]
     * @param {Uint8Array|string} [opts.additionalData]
     * @param {Uint8Array|string} [opts.sharedKey] - Provide precomputed 32-byte key (skips derivation)
     * @returns {{ciphertext: Uint8Array, nonce: Uint8Array, key: Uint8Array}}
     */
    encryptWithPeer(peerPublicKey, message, opts = {}) {
        return encryptWithSharedKey({
            message,
            peerPublicKey,
            privateKey: opts.privateKey || this.privateKey,
            nonce: opts.nonce,
            additionalData: opts.additionalData,
            sharedKey: opts.sharedKey
        });
    }

    /**
     * Decrypt a peer message using the hashed shared secret AES key.
     * @param {Uint8Array|string} peerPublicKey
     * @param {Uint8Array} ciphertext
     * @param {Object} opts
     * @param {Uint8Array} opts.nonce
     * @param {Uint8Array|string} [opts.additionalData]
     * @param {Uint8Array|string} [opts.sharedKey]
     * @returns {{plaintext: Uint8Array, key: Uint8Array}}
     */
    decryptFromPeer(peerPublicKey, ciphertext, opts = {}) {
        return decryptWithSharedKey({
            ciphertext,
            peerPublicKey,
            privateKey: opts.privateKey || this.privateKey,
            nonce: opts.nonce,
            additionalData: opts.additionalData,
            sharedKey: opts.sharedKey
        });
    }

    _generatePrivateKey() {
        this.privateKey = crypto.getRandomValues(new Uint8Array(32));
        this.mnemonic = toMnemonic(this.privateKey);
        return this.privateKey;
    }

    _derivePublicKey(privateKey) {
        // ensure compressed (33 bytes) public key for consistent transport/verification
        // noble-secp256k1: getPublicKey(privateKey, isCompressed = true)
        try {
            this.publicKey = secp.getPublicKey(privateKey, true);
        } catch (e) {
            // fallback if library signature differs
            this.publicKey = secp.getPublicKey(privateKey);
        }
        return this.publicKey;
    }

    _derivepeerId(publicKey) {
        this.idBuffer = publicKey.slice(0, 33);
        this.id = toHex(this.idBuffer);
        return this.id;
    }

}

// Re-export utilities for convenience
export { createBrowserServer, registerSW } from './lib/browserServer.js';
export { createPackage, parseMagnet, createRoom } from './lib/magnet.js';
export { Package } from './lib/package.js';
export { File } from './lib/file.js';
export { MediaStream, renderMedia, supportsMediaSource } from './lib/mediaStream.js';
export { encryptWithSharedKey, decryptWithSharedKey, deriveSharedKey } from './lib/encryption.js';