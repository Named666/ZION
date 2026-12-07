import { EventEmitter } from './event-emitter.js';
import { WebRTCManager } from "./webrtc.js";
import { fetchRelayInformation, relayIdentity } from './nips/11.js';
import { readRelayList } from './nips/65.js';
import { createDeletionRequest } from './nips/09.js';
import { createNipAcEventTemplate } from './nips/ac.js';
import { RoutingTable } from './routing.js';
import { Wire } from './wire.js';
import { devlog, toHex } from './utils.js';
import { Torrent } from './torrent.js';
import { createTorrent, parseMagnet } from './magnet.js';
import { Relay, SimplePool, compareEvents, verifyEvent, nip19 } from './tools.js';
import {
    createPing,
    createPong,
    createOffer,
    createAnswer,
    createCandidate,
    createAnnouncement
} from './signaling.js';

// Distributed Hash Table (DHT) implementation for the torrent network
export class DHT extends EventEmitter {
    constructor(npub, opts = {}) {
        super();
        this.npub = npub;
        this.opts = opts;

        // Extract signer and relay options
        this.signer = opts.signer || (typeof window !== 'undefined' ? window.nostr : null);
        this.label = opts.label || 'nostr';

        // Initialize routing table
        this.routingTable = new RoutingTable();

        // Peers tracking: npub => { peerInfo, createdAt, lastWireActivity, dc, wire, protocols, connectionState, latency }
        this.peers = new Map();
        // Active sessions for NIP-AC correlation: sessionId (or npub) => { sessionId, peerNpub, role: 'requester'|'responder', state: 'connecting'|'connected'|'disconnected' }
        this.sessions = new Map();
        this.sessionByPeer = new Map(); // peerNpub => sessionId

        // Active announced torrents / identifiers: identifier => { eventId, identifier, createdAt, signedEvent }
        this.myAnnouncements = new Map();
        this._retractedStaleAnnouncements = new Set();
        this._destroyCleanupPromise = null;
        this._destroyCleanupSucceeded = false;
        // Torrents tracked by this DHT instance: identifier => Torrent instance
        this.torrents = new Map();
        this.peerTorrents = new Map(); // peerId => Torrent
        // Peers that told us (via a rejected dial or an observed kind-5
        // retraction) they no longer hold a given identifier. Do not re-dial
        // them for it: peerHex => Set<identifier>
        this._retractedPeers = new Map();
        // Last topic (info_hash) we used when dialing a peer, so reconnect
        // backoff re-dials carry the same topic and the responder's
        // info_hash gate can keep rejecting stale adverts.
        this._dialTopics = new Map(); // peerHex => identifier

        // Auto-wire peer events to active torrents
        this.on('wireMessage', ({ peer, msg }) => {
            // RTT probes over the data channel: reply to pings, absorb pongs
            if (msg?.wirePing) {
                const peerHex = this._normalizePubkeyHex(peer) || peer;
                const p = this.peers.get(peerHex);
                try { p?.wire?.sendWirePing(Date.now()); } catch {}
                return;
            }
            if (msg?.wirePong) {
                const peerHex = this._normalizePubkeyHex(peer) || peer;
                this._handleWirePong(peerHex, msg.wirePong);
                return;
            }
            for (const torrent of this.torrents.values()) {
                torrent.handlePeerWireMessage(peer, msg);
            }
        });

        this.on('connection', ({ peer }) => {
            const protocols = this.getPeerProtocols(peer);
            for (const torrent of this.torrents.values()) {
                torrent.attachPeer(peer, protocols);
            }
        });

        // WebRTC Manager
        this.wrtc = new WebRTCManager(
            this.npub,
            (peerNpub, dc, label) => this._handleDataChannel(peerNpub, dc, label),
            (peerNpub, state) => this._handleConnectionStateChange(peerNpub, state),
            { iceServers: opts.iceServers, iceCandidatePoolSize: opts.iceCandidatePoolSize }
        );

        // Subscriptions & network state
        this._subscriptions = [];
        this._announcementSubs = new Map(); // identifier => subscription
        this._signalingSub = null;
        this._ownAnnouncementSub = null; // subscription to our own kind-30600 announcements
        this.relay = null; // Single Relay instance if applicable
        this.pool = null;  // SimplePool instance if using pool / multiple relays
        this.relays = [];  // Array of string URLs or Relay instances
        this._relayReadyPromise = null;

        // Setup relays (accepts array of URLs, single URL, single Relay instance, or custom pool)
        const initialRelays = opts.relays || opts.relay || ['ws://localhost:7447'];
        this._initRelays(initialRelays, opts);
    }

    /**
     * Internal helper to normalize and initialize relay(s) or pool
     */
    _initRelays(relayInput, opts = {}) {
        let relayList = Array.isArray(relayInput) ? relayInput : [relayInput];
        relayList = relayList.filter(Boolean);
        devlog('[DHT] _initRelays input:', relayList, 'opts.pool:', !!opts.pool, 'autoSubscribe:', opts.autoSubscribe !== false);

        if (opts.pool) {
            this.pool = opts.pool;
            this.relays = relayList.map(r => (typeof r === 'string' ? r : r.url)).filter(Boolean);
            this._relayReadyPromise = Promise.resolve();
            devlog('[DHT] Using provided pool, relays:', this.relays);
        } else if (relayList.length > 1) {
            // Multiple relays provided: initialize SimplePool
            this.pool = new SimplePool();
            this.relays = relayList.map(r => (typeof r === 'string' ? r : r.url)).filter(Boolean);
            this._relayReadyPromise = Promise.resolve();
            devlog('[DHT] Multiple relays -> SimplePool with', this.relays);
        } else if (relayList.length === 1) {
            const single = relayList[0];
            if (typeof single === 'string') {
                this.relays = [single];
                devlog('[DHT] Connecting to single relay URL:', single);
                // Connect asynchronously and store ready promise
                this._relayReadyPromise = Relay.connect(single).then(r => {
                    this.relay = r;
                    devlog('[DHT] Single relay connected:', single, 'status:', r.status);
                    if (opts.autoSubscribe !== false) {
                        this._subscribeToRelayEvents();
                    }
                    return r;
                }).catch(err => {
                    console.error('[DHT] Failed to connect to single relay:', single, err);
                    throw err;
                });
                return;
            } else if (single && typeof single.subscribe === 'function') {
                // Relay instance already passed
                this.relay = single;
                this.relays = [single.url || single];
                this._relayReadyPromise = Promise.resolve(single);
                devlog('[DHT] Using provided Relay instance:', this.relays[0], 'status:', single.status);
            }
        }

        if (opts.autoSubscribe !== false && (this.pool || this.relay)) {
            this._subscribeToRelayEvents();
        } else {
            devlog('[DHT] _initRelays: no auto-subscribe (pool:', !!this.pool, 'relay:', !!this.relay, ')');
        }
    }

    _subscribeToRelayEvents() {
        if (this._destroyed) return;
        this.subscribeSignaling();
        this._subscribeOwnAnnouncements();
    }

    async _ensureIdentity() {
        if (this.npub) return;
        if (!this.signer?.getPublicKey) throw new Error('A Nostr signer is required');
        this._identityPromise ??= Promise.resolve().then(async () => {
            const key = await this.signer.getPublicKey();
            if (this._destroyed) throw new Error('Client closed');
            if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid signer public key');
            this.npub = this.wrtc.npub = key;
            if (this.opts.autoSubscribe !== false && await this._ensureRelayReady() && !this._destroyed) {
                this._subscribeToRelayEvents();
            }
        }).finally(() => { this._identityPromise = null; });
        await this._identityPromise;
    }

    async _ensureRelayReady() {
        if (this.pool || (this.relay && this.relay.status === 1)) return true;
        if (this._relayReadyPromise) {
            try {
                await this._relayReadyPromise;
                return true;
            } catch {
                return false;
            }
        }
        return false;
    }

    /**
     * Set active relay(s) for DHT signaling.
     * Accepts a URL string, Relay instance, array of URLs/Relays, or a SimplePool instance.
     * @param {Relay|SimplePool|string|Array<string|Relay>} relayInput
     */
    async setRelays(relayInput) {
        if (!relayInput) return;

        if (relayInput instanceof SimplePool || (relayInput && typeof relayInput.subscribeMany === 'function')) {
            this.pool = relayInput;
            this.relay = null;
            this._relayReadyPromise = Promise.resolve();
        } else if (Array.isArray(relayInput)) {
            if (relayInput.length > 1) {
                if (!this.pool) this.pool = new SimplePool();
                this.relays = relayInput.map(r => (typeof r === 'string' ? r : r.url)).filter(Boolean);
                this.relay = null;
                this._relayReadyPromise = Promise.resolve();
            } else if (relayInput.length === 1) {
                await this.setRelay(relayInput[0]);
                return;
            }
        } else {
            await this.setRelay(relayInput);
            return;
        }

        this._subscribeToRelayEvents();
    }

    /**
     * Set a single active relay for DHT signaling.
     * Accepts either a connected `Relay` instance or a websocket URL string.
     * @param {Relay|string} relay
     */
    async setRelay(relay) {
        if (typeof relay === 'string') {
            try {
                this._relayReadyPromise = Relay.connect(relay).then(r => {
                    this.relay = r;
                    this.relays = [relay];
                    this.pool = null;
                    this._subscribeToRelayEvents();
                    return r;
                });
                await this._relayReadyPromise;
            } catch (err) {
                console.error('[DHT] Failed to connect to relay URL:', relay, err);
                return;
            }
        } else if (relay && typeof relay.subscribe === 'function') {
            this.relay = relay;
            this.relays = [relay.url || relay];
            this.pool = null;
            this._relayReadyPromise = Promise.resolve(relay);
            this._subscribeToRelayEvents();
        }
    }

    /**
     * Connect and subscribe to a relay URL using `Relay.connect`
     * @param {string} relayUrl
     * @returns {Promise<Relay>}
     */
    async connectRelay(relayUrl) {
        const relay = await Relay.connect(relayUrl);
        await this.setRelay(relay);
        return relay;
    }

    /**
     * Subscribe to NIP-AC signaling events across relays (using SimplePool or Relay primitive)
     * Kinds: 21600 (ping), 21601 (pong), 21602 (connect-request), 21603 (offer), 21604 (answer), 21605 (candidate)
     */
    subscribeSignaling() {
        const pubkey = this._getPubkeyHex();
        if (!pubkey) {
            devlog('[DHT] Cannot subscribe to signaling: missing pubkey');
            return null;
        }

        // Close any prior signaling subscriptions before creating a new one
        if (this._signalingSub) {
            try {
                if (typeof this._signalingSub.close === 'function') this._signalingSub.close();
                else if (typeof this._signalingSub.unsub === 'function') this._signalingSub.unsub();
            } catch (e) {}
            const idx = this._subscriptions.indexOf(this._signalingSub);
            if (idx !== -1) this._subscriptions.splice(idx, 1);
            this._signalingSub = null;
        }

        const filter = {
            kinds: [21600],
            '#p': [pubkey]
        };

        devlog('[DHT] subscribeSignaling pubkey:', pubkey.slice(0, 8), 'via', this.pool ? 'pool' : 'relay', this.relays, 'filter:', JSON.stringify(filter));

        const eventHandler = (event) => this.handleSignalingEvent(event);
        const eoseHandler = () => devlog('[DHT] Signaling subscription EOSE');

        try {
            if (this.pool && typeof this.pool.subscribeMany === 'function' && this.relays.length > 0) {
                const sub = this.pool.subscribeMany(this.relays, [filter], {
                    onevent: eventHandler,
                    oneose: eoseHandler
                });
                this._signalingSub = sub;
                this._subscriptions.push(sub);
                return sub;
            } else if (this.relay && typeof this.relay.subscribe === 'function') {
                const sub = this.relay.subscribe([filter], {
                    onevent: eventHandler,
                    oneose: eoseHandler
                });
                this._signalingSub = sub;
                this._subscriptions.push(sub);
                return sub;
            }
        } catch (err) {
            console.error('[DHT] Failed to subscribe to signaling:', err);
            return null;
        }
        return null;
    }

    /**
     * Handle incoming NIP-AC signaling events
     * @param {object} event - Nostr event
     */
    async handleSignalingEvent(event) {
        if (!event || !event.kind) {
            devlog('[DHT] handleSignalingEvent: null/unknown event', event);
            return;
        }
        const senderPubkey = event.pubkey;
        if (senderPubkey === this._getPubkeyHex()) {
            devlog('[DHT] Ignoring own event kind', event.kind, 'id', event.id?.slice(0, 8));
            return;
        }

        devlog('[DHT] Received NIP-AC event kind', event.kind, 'from', senderPubkey.slice(0, 8), 'id', event.id?.slice(0, 8), 'tags', JSON.stringify(event.tags), 'contentLen', event.content?.length);

        try {
            switch (event.kind === 21600 ? event.tags?.find(tag => tag[0] === "op")?.[1] : event.kind) {
                case 5: // NIP-09 deletion request (retraction of an announcement)
                    this._handleDeletionRequest(event);
                    break;
                case "ping": // ping
                    await this._handlePing(event);
                    break;
                case "pong": // pong
                    this._handlePong(event);
                    break;
                case "connect": // connect-request
                    await this._handleConnectRequest(event);
                    break;
                case "offer": // offer
                    await this._handleOffer(event);
                    break;
                case "answer": // answer
                    await this._handleAnswer(event);
                    break;
                case "candidate": // candidate
                    await this._handleCandidate(event);
                    break;
                default:
                    break;
            }
        } catch (err) {
            console.error('[DHT] Error handling signaling event kind', event.kind, err);
        }
    }

    /**
     * Connect to a peer via NIP-AC signaling
     * @param {string} peerPubkey - Hex pubkey or npub of peer
     * @param {string} [topic] - Optional info_hash / topic to include as
     *     a `d` tag on the connect-request so the responder can reject
     *     stale adverts for content it no longer holds.
     * @returns {Promise<boolean>}
     */
    async connectPeer(peerPubkey, topic = '') {
        await this._ensureIdentity();
        const peerHex = this._normalizePubkeyHex(peerPubkey);
        if (!peerHex || peerHex === this._getPubkeyHex()) {
            devlog('[DHT] connectPeer: skipped (empty or self):', peerPubkey);
            return false;
        }

        // This peer already told us it no longer holds this identifier
        // (rejected a topic-gated dial, or we saw its kind-5 retraction).
        // Never re-dial it for the same content — the announcement on the
        // relay is stale and the connection would be established erroneously.
        if (topic && this._retractedPeers.get(peerHex)?.has(topic)) {
            devlog('[DHT] connectPeer: skipping', peerHex.slice(0, 8), '- retracted identifier', topic.slice(0, 12));
            return false;
        }

        const existingPeer = this.peers.get(peerHex);
        if (existingPeer?.connectionState === 'connected') {
            devlog('[DHT] connectPeer: already connected to', peerHex.slice(0, 8));
            return true;
        }
        if (existingPeer?.connectionState === 'connecting') {
            devlog('[DHT] connectPeer: already connecting to', peerHex.slice(0, 8), '- skipping duplicate dial');
            return true;
        }

        // If a previous session with this peer is stuck in 'connecting' or was
        // torn down after a failure, recycle it so the glare tie-break (which
        // compares session roles) sees a clean state for the re-dial.
        const prevSessionId = this.sessionByPeer.get(peerHex);
        if (prevSessionId) {
            const prev = this.sessions.get(prevSessionId);
            if (prev && prev.role === 'requester' && prev.state !== 'connected') {
                this.sessions.delete(prevSessionId);
                this.sessionByPeer.delete(peerHex);
                devlog('[DHT] connectPeer: recycling stale session', prevSessionId.slice(0, 8));
            }
        }

        this._setPeerConnectionState(peerHex, 'connecting');

        // Remember the topic so reconnect backoff re-dials carry it too —
        // without it the responder's info_hash gate cannot apply and it would
        // accept a connection for content it no longer holds.
        if (topic) this._dialTopics.set(peerHex, topic);

        // Step 1: Create connect-request event (with optional info_hash topic)
        const tags = [['p', peerHex]];
        if (topic) tags.push(['d', topic]);
        const connectReqTemplate = createNipAcEventTemplate({
            pubkey: this._getPubkeyHex(),
            tags,
            op: 'connect'
        });
        const signedReq = await this._signAndPublish(connectReqTemplate);
        if (!signedReq) {
            devlog('[DHT] connectPeer: sign/publish of connect-request FAILED to', peerHex.slice(0, 8));
            this._setPeerConnectionState(peerHex, 'disconnected');
            return false;
        }

        const sessionId = signedReq.id;
        this.sessions.set(sessionId, {
            sessionId,
            peerNpub: peerHex,
            role: 'requester',
            state: 'connecting',
            createdAt: Date.now()
        });
        this.sessionByPeer.set(peerHex, sessionId);

        devlog('[DHT] Sent connect-request session', sessionId, 'to', peerHex.slice(0, 8));
        // Arm a connection-timeout: if no data channel opens within 6s,
        // mark the attempt failed so the reconnect backoff can re-dial.
        if (!this._connectTimers) this._connectTimers = new Map();
        const oldTimer = this._connectTimers.get(peerHex);
        if (oldTimer) clearTimeout(oldTimer);
        this._connectTimers.set(peerHex, setTimeout(() => {
            this._connectTimers.delete(peerHex);
            const peer = this.peers.get(peerHex);
            if (peer?.connectionState !== 'connected' && !this._destroyed) {
                devlog('[DHT] connectPeer: timed out waiting for connection to', peerHex.slice(0, 8));
                this._setPeerConnectionState(peerHex, 'failed');
                this._scheduleReconnect(peerHex);
            }
        }, 6000));
        return true;
    }

    /**
     * Announce an identifier (topic, content hash, or own pubkey) via kind 30600
     * and subscribe to discover other peers announcing the same identifier.
     * @param {string} identifier - Content hash, topic, or infoHash
     * @param {object} [opts] - Options: { autoConnect: true, discoverOnly: false }
     */
    async announce(identifier, opts = {}) {
        const id = identifier || this._getPubkeyHex();
        const autoConnect = opts.autoConnect !== false;

        // Start listening for other peers announcing this identifier
        this.discoverPeers(id, { autoConnect });

        if (opts.discoverOnly) {
            return null;
        }

        const myPubkey = this._getPubkeyHex();
        if (!myPubkey) return null;

        const torrent = this.torrents.get(id);
        const metadata = { name: torrent?.name, size: torrent?.length, plen: torrent?.pieceLength, ...opts };
        const eventTemplate = createAnnouncement(myPubkey, id, Math.floor(Date.now() / 1000), metadata);
        const signed = await this._signAndPublish(eventTemplate);
        if (signed && signed.id) {
            this.myAnnouncements.set(id, {
                eventId: signed.id,
                identifier: id,
                createdAt: signed.created_at,
                signedEvent: signed
            });
        }
        return signed;
    }

    /**
     * Unannounce a torrent identifier by removing its discovery subscription
     * and publishing a NIP-09 deletion request (kind 5) to remove the announcement.
     * @param {string} identifier - Content hash, topic, or infoHash to remove
     * @param {string} [reason] - Optional reason text for deletion
     * @param {object} [snapshot] - Captured announcement record for exact-ID cleanup
     * @returns {Promise<object|null>} The published kind 5 deletion event
     */
    async unannounce(identifier, reason = 'Stopped seeding torrent', snapshot = null) {
        if (typeof identifier !== 'string' || !identifier) return null;
        if (!this._retractedStaleAnnouncements) this._retractedStaleAnnouncements = new Set();
        const snapshotSpecific = snapshot !== null;
        const currentAtStart = this.myAnnouncements.get(identifier);
        const announcement = snapshotSpecific ? snapshot : currentAtStart;
        const targetEventId = announcement?.eventId;
        const targetRecord = snapshotSpecific
            ? snapshot?.record || (targetEventId && currentAtStart?.eventId === targetEventId ? currentAtStart : null)
            : currentAtStart;

        // 1. Close and remove the announcement discovery subscription
        this.unsubscribeAnnouncements(identifier);

        // 2. Remove from active tracked torrents
        this.torrents.delete(identifier);

        const myPubkey = this._getPubkeyHex();
        if (typeof myPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(myPubkey)) return null;

        // Snapshot cleanup retains the captured event ID and addresses the
        // replaceable coordinate; normal removal uses the same cleanup tags.
        const coordinate = `30600:${myPubkey}:${identifier}`;
        const addressableTag = coordinate;
        const eventIds = targetEventId ? [targetEventId] : [];

        const delTemplate = createDeletionRequest(myPubkey, {
            eventIds,
            addressableTags: [addressableTag],
            kinds: [30600],
            identifier,
            reason
        });

        devlog('[DHT] Publishing NIP-09 deletion request for identifier', identifier, delTemplate);
        const signed = await this._signAndPublish(delTemplate);
        if (signed) {
            const currentAnnouncement = this.myAnnouncements.get(identifier);
            const targetStillCurrent = targetRecord
                ? currentAnnouncement === targetRecord ||
                    (targetEventId && currentAnnouncement?.eventId === targetEventId)
                : targetEventId
                    ? currentAnnouncement?.eventId === targetEventId
                    : !currentAnnouncement;
            if (targetStillCurrent) {
                if (currentAnnouncement) this.myAnnouncements.delete(identifier);
                this._retractedStaleAnnouncements.add(coordinate);
            }
        }
        return signed;
    }

    /**
     * Add a torrent via magnet link (or info_hash) to download
     * @param {string} magnetUri - Magnet URI or info_hash
     * @param {object} opts - Additional Torrent options
     * @returns {Promise<Torrent>} The created Torrent instance
     */
    async add(magnetUri, opts = {}) {
        await this._ensureIdentity();
        let info_hash = magnetUri;
        let magnet = null;

        if (typeof magnetUri === 'string' && magnetUri.startsWith('magnet:')) {
            magnet = magnetUri;
            info_hash = parseMagnet(magnetUri);
            if (!info_hash) {
                throw new Error('Invalid magnet link: xt=urn:btih:... is required');
            }
        }

        // Re-attach to an already-tracked live torrent instead of replacing it.
        // Re-adding the same magnet (e.g. navigating away from the Torrents page
        // and back, then retrying) used to construct a fresh Torrent with an
        // empty bitfield/piece store, orphaning the in-flight download and
        // making progress appear stuck at 0%.
        const existing = this.torrents.get(info_hash);
        if (existing && !existing.destroyed) {
            devlog('[DHT] add: torrent already tracked, re-attaching:', info_hash.slice(0, 12));
            this._attachExistingPeers(existing);
            return existing;
        }

        const client = opts.client || { dht: this, peerTorrents: this.peerTorrents };
        const torrent = new Torrent(info_hash, client, {
            magnet,
            mode: 'downloading',
            ...opts
        });

        this.torrents.set(info_hash, torrent);

        // Discover peers on Nostr DHT who announced this info_hash
        devlog('[DHT] add torrent: discovering peers for info_hash:', info_hash);
        this.discoverPeers(info_hash, { autoConnect: true });

        // If we already have live peers (e.g. a stale advert dialed us before
        // the user pasted the magnet), attach them now so the download starts
        // immediately instead of waiting for a reconnect cycle.
        this._attachExistingPeers(torrent);

        return torrent;
    }

    /**
     * Attach a newly-added torrent to any peers that already have an open
     * data channel. Without this, torrents added after a peer connected
     * (common after page reload where a stale 30600 causes an early dial)
     * would silently miss those peers until the connection cycles.
     * @param {Torrent} torrent
     */
    _attachExistingPeers(torrent) {
        if (!torrent) return;
        for (const [peerHex, peer] of this.peers) {
            if (peer.connectionState !== 'connected') continue;
            try {
                torrent.attachPeer(peerHex, this.getPeerProtocols(peerHex));
            } catch (err) {
                devlog('[DHT] _attachExistingPeers error for', peerHex.slice(0, 8), err?.message);
            }
        }
    }

    /**
     * Seed file(s) as a torrent and announce on Nostr DHT
     * @param {File[]|FileList|File|Blob[]|Blob} inputFiles - Files to create torrent and seed
     * @param {object} opts - Options for createTorrent and Torrent
     * @returns {Promise<Torrent>} The created and seeding Torrent instance
     */
    async seed(inputFiles, opts = {}) {
        await this._ensureIdentity();
        const files = Array.isArray(inputFiles)
            ? inputFiles
            : (typeof FileList !== 'undefined' && inputFiles instanceof FileList) || (inputFiles && typeof inputFiles[Symbol.iterator] === 'function')
                ? Array.from(inputFiles)
                : (inputFiles ? [inputFiles] : []);

        if (files.length === 0) {
            throw new Error('Seed requires at least one file');
        }

        const result = await createTorrent(files, {
            name: opts.name || (files[0] && files[0].name),
            ...opts
        });

        const { info_hash, meta, magnet, torrent: rawTorrentBytes } = result;

        // Re-seeding the same content: reuse the live instance (its piece
        // storage is already imported) instead of replacing it.
        const existingSeed = this.torrents.get(info_hash);
        if (existingSeed && !existingSeed.destroyed) {
            devlog('[DHT] seed: torrent already tracked, re-attaching:', info_hash.slice(0, 12));
            this._attachExistingPeers(existingSeed);
            return existingSeed;
        }

        const client = opts.client || { dht: this, peerTorrents: this.peerTorrents };

        const torrent = new Torrent(info_hash, client, {
            meta,
            magnet,
            mode: 'seeding',
            ...opts
        });

        // Import file bytes into torrent piece storage
        await torrent.importFiles(files);

        this.torrents.set(info_hash, torrent);

        // Announce on Nostr DHT (kind 30600)
        await this.announce(info_hash);

        // Attach any already-connected peers (e.g. from a previous session)
        this._attachExistingPeers(torrent);

        torrent.rawTorrent = rawTorrentBytes;
        return torrent;
    }

    /**
     * Remove a torrent: destroy the instance, remove from tracked torrents,
     * and publish a NIP-09 deletion request (kind 5) for our announcement.
     * @param {Torrent|string} torrentOrInfoHash - Torrent instance or info_hash
     * @param {string} [reason] - Optional deletion reason
     * @returns {Promise<object|null>} The published kind 5 deletion event
     */
    async remove(torrentOrInfoHash, reason = 'Removed torrent') {
        const info_hash = typeof torrentOrInfoHash === 'string'
            ? torrentOrInfoHash
            : torrentOrInfoHash?.info_hash;

        if (typeof info_hash !== 'string' || !info_hash) return null;

        const torrent = this.torrents.get(info_hash) ||
            (torrentOrInfoHash instanceof Torrent ? torrentOrInfoHash : null);

        if (torrent && typeof torrent.destroy === 'function') {
            try { torrent.destroy(); } catch (err) { devlog('[DHT] torrent destroy error', err?.message); }
        }

        try {
            const result = await this.unannounce(info_hash, reason);
            devlog('[DHT] Unannounced and published NIP-09 deletion request for:', info_hash);
            return result;
        } catch (err) {
            devlog('[DHT] Failed to unannounce torrent:', err?.message);
            return null;
        }
    }

    /**
     * Tear down this DHT instance: publish NIP-09 deletions for every
     * outstanding kind-30600 announcement, close all subscriptions and
     * WebRTC connections, and cancel all reconnect / ping timers.
     *
     * Safe to call from a `pagehide` / `beforeunload` handler. It snapshots
     * outstanding announcements and awaits each best-effort kind-5 attempt
     * before closing relay and subscription resources.
     */
    destroy() {
        if (this._destroyCleanupPromise) return this._destroyCleanupPromise;
        if (this._destroyCleanupSucceeded && (!this.myAnnouncements || this.myAnnouncements.size === 0)) {
            return Promise.resolve(true);
        }

        const snapshot = Array.from(this.myAnnouncements?.entries?.() || [])
            .map(([identifier, record]) => ({ identifier, eventId: record?.eventId, record }));

        const cleanup = (async () => {
            let success = true;
            for (const entry of snapshot) {
                try {
                    const signed = await this.unannounce(entry.identifier, 'session ended', entry);
                    if (!signed) success = false;
                } catch {
                    success = false;
                }
            }

            this._destroyed = true;
            try { this._stopPingLoop?.(); } catch {}
            if (this._reconnectTimers) {
                for (const timer of this._reconnectTimers.values()) clearTimeout(timer);
                this._reconnectTimers.clear();
            }
            if (this._connectTimers) {
                for (const timer of this._connectTimers.values()) clearTimeout(timer);
                this._connectTimers.clear();
            }

            for (const sub of (this._subscriptions?.splice(0) || [])) {
                try {
                    if (typeof sub.close === 'function') sub.close();
                    else if (typeof sub.unsub === 'function') sub.unsub();
                } catch {}
            }
            this._announcementSubs?.clear?.();
            this._signalingSub = null;
            if (this._ownAnnouncementSub) {
                try {
                    if (typeof this._ownAnnouncementSub.close === 'function') this._ownAnnouncementSub.close();
                    else if (typeof this._ownAnnouncementSub.unsub === 'function') this._ownAnnouncementSub.unsub();
                } catch {}
                this._ownAnnouncementSub = null;
            }

            if (this.wrtc?.activeConnections) {
                for (const pc of this.wrtc.activeConnections.values()) {
                    try { pc.close(); } catch {}
                }
                this.wrtc.activeConnections.clear();
                this.wrtc.dataChannels?.clear?.();
            }
            if (this.torrents) {
                for (const torrent of this.torrents.values()) {
                    try { torrent.destroy?.(); } catch {}
                }
                this.torrents.clear();
            }
            this.peers?.clear?.();
            this.sessions?.clear?.();
            this.sessionByPeer?.clear?.();
            try { this._publicationPool?.close?.(); } catch {}

            this._destroyCleanupSucceeded = success;
            return success;
        })();

        this._destroyCleanupPromise = cleanup;
        cleanup.finally(() => {
            if (this._destroyCleanupPromise === cleanup) this._destroyCleanupPromise = null;
        });
        return cleanup;
    }

    close() {
        return this.destroy();
    }

    /**
     * Stop discovery subscription for a specific identifier
     * @param {string} identifier
     */
    unsubscribeAnnouncements(identifier) {
        if (!identifier) return;
        const sub = this._announcementSubs.get(identifier);
        if (sub) {
            try {
                if (typeof sub.close === 'function') sub.close();
                else if (typeof sub.unsub === 'function') sub.unsub();
            } catch (err) {
                devlog('[DHT] Error closing announcement subscription:', err?.message);
            }
            this._announcementSubs.delete(identifier);
            const idx = this._subscriptions.indexOf(sub);
            if (idx !== -1) {
                this._subscriptions.splice(idx, 1);
            }
        }
    }

    /**
     * Subscribe to discover peers who announce a specific identifier (kind 30600, #d tag)
     * @param {string} identifier - Content hash / topic to listen for
     * @param {object} [opts] - Options: { autoConnect: true }
     */
    discoverPeers(identifier, opts = {}) {
        if (!identifier) return null;
        if (this._announcementSubs.has(identifier)) {
            return this._announcementSubs.get(identifier);
        }

        const autoConnect = opts.autoConnect !== false;
        const filter = {
            kinds: [30600, 5],
            '#d': [identifier]
        };

        const handleAnnouncement = (event) => {
            const peerPubkey = event.pubkey;
            if (!peerPubkey || peerPubkey === this._getPubkeyHex()) return; // Ignore own announcements

            // A kind-5 deletion request for this identifier means the peer no
            // longer holds it — record that and stop dialing them for it.
            if (event.kind === 5) {
                this._handleDeletionRequest(event);
                return;
            }

            devlog('[DHT] Discovered peer', peerPubkey.slice(0, 8), 'for identifier', identifier);

            // Record peer in DHT / cache
            this.reactiveCacheUpdate({
                npub: peerPubkey,
                identifier,
                lastSeen: Date.now(),
                latency: null
            });

            this.emit('discoveredPeer', { peer: peerPubkey, identifier, event });

            // Automatically attempt WebRTC handshake if configured and not already connected/connecting.
            // Pass the identifier so the responder can info_hash-gate the dial
            // and reject stale adverts for content we no longer hold.
            if (autoConnect) {
                const peer = this.peers.get(peerPubkey);
                if (!peer || peer.connectionState === 'disconnected') {
                    this.connectPeer(peerPubkey, identifier).catch(err => {
                        devlog('[DHT] Auto-connect to discovered peer failed:', peerPubkey.slice(0, 8), err);
                    });
                } else if (peer.connectionState === 'connected') {
                    // Already connected — attach the torrent (if any) so the
                    // wire protocol can start requesting pieces from this peer.
                    const torrent = this.torrents.get(identifier);
                    if (torrent) {
                        try { torrent.attachPeer(peerPubkey, this.getPeerProtocols(peerPubkey)); } catch {}
                    }
                }
            }
        };

        const executeSub = () => {
            if (this._announcementSubs.has(identifier)) return this._announcementSubs.get(identifier);
            try {
                let sub = null;
                if (this.pool && typeof this.pool.subscribeMany === 'function' && this.relays.length > 0) {
                    sub = this.pool.subscribeMany(this.relays, [filter], {
                        onevent: handleAnnouncement,
                        oneose: () => devlog('[DHT] Announcement discovery EOSE for', identifier)
                    });
                } else if (this.relay && typeof this.relay.subscribe === 'function') {
                    sub = this.relay.subscribe([filter], {
                        onevent: handleAnnouncement,
                        oneose: () => devlog('[DHT] Announcement discovery EOSE for', identifier)
                    });
                }

                if (sub) {
                    this._announcementSubs.set(identifier, sub);
                    this._subscriptions.push(sub);
                }
                return sub;
            } catch (err) {
                console.error('[DHT] Failed to subscribe to announcements for identifier:', identifier, err);
                return null;
            }
        };

        if (this.pool || (this.relay && this.relay.status === 1)) {
            return executeSub();
        } else if (this._relayReadyPromise) {
            this._relayReadyPromise.then(() => {
                executeSub();
            }).catch(() => {});
            return null;
        }

        return executeSub();
    }

    /**
     * Measure latency to a connected peer.
     * Preferred path: RTT probe over the WebRTC data channel (custom Wire EXT
     * ping/pong) — no relay round-trip, no signature cost.
     * Fallback: NIP-AC ping (kind 21600) / pong (kind 21601) over Nostr, used
     * when the peer is known but no data channel is open yet.
     * @param {string} peerPubkey - Hex pubkey or npub of peer
     * @returns {Promise<{latency: number|null, via: string}|null>}
     */
    async ping(peerPubkey) {
        const peerHex = this._normalizePubkeyHex(peerPubkey);
        const myPubkey = this._getPubkeyHex();
        if (!peerHex || !myPubkey) return null;

        // Prefer the live data channel: instant RTT, zero relay traffic.
        // RTT is delivered asynchronously via the 'pong' event (via: 'webrtc').
        const peer = this.peers.get(peerHex);
        if (peer?.wire && peer.dc?.readyState === 'open') {
            this._sendWirePing(peerHex);
            return { latency: null, via: 'webrtc' };
        }

        // Fallback: legacy Nostr ping/pong (when no data channel is open).
        const pingTemplate = createPing(myPubkey, peerHex);
        const signed = await this._signAndPublish(pingTemplate);
        if (!signed?.id) return { latency: null, via: 'nostr' };

        // Record the ping so the matching pong can compute a real RTT
        if (!this._pendingPings) this._pendingPings = new Map();
        this._pendingPings.set(signed.id, { sentAt: Date.now(), peer: peerHex });
        return { latency: null, via: 'nostr' };
    }

    /**
     * Wire-level RTT probe: send a ping over the peer's data channel and record
     * the sent timestamp. The pong handler computes the RTT and EMA-smooths it.
     * @param {string} peerHex - Hex pubkey of the connected peer
     */
    _sendWirePing(peerHex) {
        const peer = this.peers.get(peerHex);
        if (!peer?.wire || !peer.dc || peer.dc.readyState !== 'open') return;
        try {
            peer.wire.sendWirePing();
            if (!this._pendingWirePings) this._pendingWirePings = new Map();
            const sentAt = Date.now();
            const firstSentAt = this._pendingWirePings.get(peerHex)?.firstSentAt ?? sentAt;
            this._pendingWirePings.set(peerHex, { sentAt, firstSentAt });
        } catch (err) {
            devlog('[DHT] wire ping failed for', peerHex.slice(0, 8), err?.message);
        }
    }

    /**
     * Start the periodic ping loop that keeps peer latency measurements fresh.
     * Pings all connected peers every PING_INTERVAL_MS. Uses the WebRTC data
     * channel (wire ping/pong) when open, falling back to Nostr ping/pong
     * events only for peers known but not yet connected via data channel.
     */
    _startPingLoop() {
        if (this._pingTimer) return;
        const PING_INTERVAL_MS = 5000;
        const PING_TIMEOUT_MS = 15000;

        this._pingTimer = setInterval(() => {
            // Wire probes retain the first unanswered timestamp for the watchdog.
            if (this._pendingPings) {
                const now = Date.now();
                for (const [id, p] of this._pendingPings) {
                    if (now - p.sentAt > PING_TIMEOUT_MS) this._pendingPings.delete(id);
                }
            }
            const myHex = this._getPubkeyHex();
            for (const [peerHex, peer] of this.peers) {
                if (peerHex === myHex) continue;
                if (peer.connectionState !== 'connected') continue;
                // Data channel open → cheap wire-level RTT probe.
                // Only peers without an open channel fall back to Nostr events.
                if (peer.dc?.readyState === 'open' && peer.wire) {
                    this._sendWirePing(peerHex);
                } else {
                    this.ping(peerHex).catch(err => {
                        devlog('[DHT] nostr ping failed for', peerHex.slice(0, 8), err?.message);
                    });
                }
            }
        }, PING_INTERVAL_MS);

        // ICE black-hole watchdog: dc.readyState stays 'open' even when the
        // underlying path is dead (asymmetric ICE failure). If we've sent wire
        // pings for > 2 intervals with no pong AND no wire activity, the channel
        // is a black hole — declare it dead so the reconnect machinery fires,
        // instead of torrent requests timing out forever into a dead socket.
        const BLACKHOLE_SILENCE_MS = PING_TIMEOUT_MS; // no pong AND no wire activity
        this._blackholeTimer = setInterval(() => {
            if (this._destroyed) return;
            const now = Date.now();
            for (const [peerHex, peer] of this.peers) {
                if (peer.connectionState !== 'connected') continue;
                if (!peer.dc || peer.dc.readyState !== 'open') continue;
                const pending = this._pendingWirePings?.get(peerHex);
                if (!pending) continue; // not currently probing this peer
                const silentFor = now - Math.max(pending.firstSentAt, peer.lastWireActivity || 0);
                if (silentFor >= BLACKHOLE_SILENCE_MS) {
                    console.warn('[DHT] Data channel black-holed for', peerHex.slice(0, 8),
                        '- silent for', Math.round(silentFor / 1000) + 's, forcing reconnect');
                    try { peer.dc.close(); } catch {}
                    this._handleConnectionStateChange(peerHex, 'failed');
                }
            }
        }, PING_INTERVAL_MS);
    }

    /**
     * Stop the periodic ping loop.
     */
    _stopPingLoop() {
        if (this._pingTimer) {
            clearInterval(this._pingTimer);
            this._pingTimer = null;
        }
        if (this._blackholeTimer) {
            clearInterval(this._blackholeTimer);
            this._blackholeTimer = null;
        }
    }

    /**
     * Schedule an automatic re-dial to a peer whose connection failed.
     * Backs off exponentially from 500ms to 10s so repeated
     * failures do not hammer the relay with connect-requests, and resets once
     * the connection is re-established.
     * @param {string} peerHex
     */
    _scheduleReconnect(peerHex) {
        if (this._destroyed || !peerHex) return;
        if (peerHex === this._getPubkeyHex()) return;
        if (this._reconnectTimers?.has(peerHex)) return;
        const prevDelay = this._reconnectAttempts?.get(peerHex) || 0;
        const delay = Math.min(prevDelay ? prevDelay * 2 : 500, 10000);
        if (!this._reconnectAttempts) this._reconnectAttempts = new Map();
        this._reconnectAttempts.set(peerHex, delay);
        devlog('[DHT] Scheduling reconnect to', peerHex.slice(0, 8), 'in', delay / 1000 + 's');
        const timer = setTimeout(() => {
            this._reconnectTimers?.delete(peerHex);
            if (this._destroyed) return;
            const peer = this.peers.get(peerHex);
            if (peer?.connectionState === 'connected' || peer?.connectionState === 'connecting') return;
            // Re-dial with the same topic (info_hash) we originally used, so
            // the responder's info_hash gate can keep rejecting stale adverts.
            const topic = this._dialTopics.get(peerHex) || '';
            this.connectPeer(peerHex, topic).catch(err => {
                devlog('[DHT] Reconnect to', peerHex.slice(0, 8), 'failed:', err?.message);
            });
        }, delay);
        if (!this._reconnectTimers) this._reconnectTimers = new Map();
        this._reconnectTimers.set(peerHex, timer);
    }

    /**
     * Cancel any pending reconnect timer for a peer (called on successful
     * connection) and reset its backoff.
     * @param {string} peerHex
     */
    _clearReconnect(peerHex) {
        const timer = this._reconnectTimers?.get(peerHex);
        if (timer) {
            clearTimeout(timer);
            this._reconnectTimers.delete(peerHex);
        }
        this._reconnectAttempts?.delete(peerHex);
    }

    // --- Private Signaling Handlers ---

    async _handlePing(event) {
        const senderPubkey = event.pubkey;
        const myPubkey = this._getPubkeyHex();
        const pongTemplate = createPong(myPubkey, senderPubkey, event.id);
        await this._signAndPublish(pongTemplate);
    }

    /**
     * Handle an incoming wire pong (RTT reply over the data channel) and
     * record the smoothed RTT for the peer. No relay traffic involved.
     * @param {string} peerHex
     * @param {{timestamp: number}} pong
     */
    _handleWirePong(peerHex, pong) {
        const pending = this._pendingWirePings?.get(peerHex);
        if (!pending) {
            devlog('[DHT] wire pong without pending ping from', peerHex?.slice?.(0, 8));
            return;
        }
        this._pendingWirePings.delete(peerHex);
        const latency = Math.max(0, Date.now() - pending.sentAt);
        this._recordLatency(peerHex, latency);
        this.emit('pong', { peer: peerHex, latency, via: 'webrtc' });
    }

    /**
     * Store an RTT on the peer record (EMA-smoothed) and notify listeners.
     */
    _recordLatency(peerHex, latency) {
        const peer = this.peers.get(peerHex);
        if (peer) {
            // Exponential moving average smooths jitter
            peer.latency = peer.latency ? Math.round(peer.latency * 0.5 + latency * 0.5) : latency;
            peer.peerInfo.latency = peer.latency;
            this.routingTable.addPeer(peer.peerInfo);
        }
        this.emit('pong', { peer: peerHex, latency });
    }

    _handlePong(event) {
        const senderPubkey = event.pubkey;
        const eTag = event.tags.find(t => t[0] === 'e');
        const now = Date.now();

        // Prefer real RTT measured from when we sent the ping
        let latency = null;
        const pending = this._pendingPings?.get(eTag?.[1]);
        if (pending) {
            latency = Math.max(0, now - pending.sentAt);
            this._pendingPings.delete(eTag[1]);
        } else {
            // Fallback: relay timestamp heuristic
            latency = event.created_at
                ? Math.max(0, (Math.floor(now / 1000) - event.created_at) * 1000)
                : 50;
        }

        this._recordLatency(senderPubkey, latency);
        this.emit('pong', { peer: senderPubkey, latency, pingEventId: eTag?.[1], via: 'nostr' });
    }

    /**
     * Tell a peer to stop dialing us for a given identifier. We publish a
     * NIP-09 deletion request (kind 5) addressed to that peer (`p` tag) that
     * references the stale announcement coordinate (`a` tag) and carries the
     * identifier as a `d` tag. The requester's discovery subscription watches
     * for kind-5 events tagged with the identifier, so it sees the retraction
     * and stops re-dialing us for content we no longer hold.
     * @param {string} peerPubkey - Hex pubkey of the peer to notify
     * @param {string} identifier - The torrent info_hash / topic to retract
     */
    async _sendRejection(peerPubkey, identifier) {
        const myPubkey = this._getPubkeyHex();
        if (typeof myPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(myPubkey) ||
            typeof peerPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(peerPubkey) ||
            typeof identifier !== 'string' || !identifier) return null;
        const addressableTag = `30600:${myPubkey}:${identifier}`;
        const delTemplate = createDeletionRequest(myPubkey, {
            addressableTags: [addressableTag],
            kinds: [30600],
            identifier,
            reason: 'No longer hold this torrent',
            peerPubkey
        });
        devlog('[DHT] Sending rejection to', peerPubkey.slice(0, 8), 'for identifier', identifier.slice(0, 12));
        try {
            return await this._signAndPublish(delTemplate);
        } catch {
            return null;
        }
    }

    /**
     * Subscribe to our OWN kind-30600 announcements so `myAnnouncements` is
     * populated from the relay on startup. This lets us detect and retract
     * stale adverts left behind by an abrupt session end: when a peer dials
     * us for an identifier we no longer hold, we know the announcement exists
     * (because we saw it here) and can publish a NIP-09 deletion for it.
     */
    _subscribeOwnAnnouncements() {
        const pubkey = this._getPubkeyHex();
        if (!pubkey) {
            devlog('[DHT] Cannot subscribe to own announcements: missing pubkey');
            return null;
        }
        if (this._ownAnnouncementSub) return this._ownAnnouncementSub;

        const filter = {
            kinds: [30600],
            authors: [pubkey]
        };

        let reconciliationStarted = false;
        const reconcileStaleAnnouncements = async () => {
            if (reconciliationStarted) return;
            reconciliationStarted = true;
            // Wait until the relay has replayed its stored events so this
            // snapshot includes every announcement known at startup.
            await Promise.resolve();
            for (const [identifier, record] of [...this.myAnnouncements]) {
                if (this._destroyed) return;
                if (this.torrents?.has(identifier)) continue;
                const coordinate = `30600:${pubkey}:${identifier}`;
                if (this._retractedStaleAnnouncements?.has(coordinate)) continue;
                devlog('[DHT] Retracting stale announcement for', identifier.slice(0, 12));
                try {
                    await this.unannounce(identifier, 'No longer hold this torrent', {
                        identifier,
                        eventId: record?.eventId,
                        record
                    });
                } catch (err) {
                    devlog('[DHT] Failed to retract stale announcement for', identifier.slice(0, 12), err?.message);
                }
            }
        };

        const handleOwnAnnouncement = (event) => {
            if (event?.kind !== 30600 || event.pubkey !== pubkey) return;
            const dTag = Array.isArray(event.tags)
                ? event.tags.find(t => Array.isArray(t) && t[0] === 'd')
                : null;
            const identifier = dTag?.[1];
            if (typeof identifier !== 'string' || !identifier) return;
            const existing = this.myAnnouncements.get(identifier);
            const replace = !existing ||
                event.created_at > existing.createdAt ||
                (event.created_at === existing.createdAt &&
                    typeof event.id === 'string' &&
                    typeof existing.eventId === 'string' &&
                    event.id.localeCompare(existing.eventId) > 0);
            if (!replace) return;
            // Record the live announcement so we can retract it later if it
            // goes stale (we no longer hold the torrent but the advert lives on).
            this.myAnnouncements.set(identifier, {
                eventId: event.id,
                identifier,
                createdAt: event.created_at,
                signedEvent: event
            });
            if (!this._retractedStaleAnnouncements) this._retractedStaleAnnouncements = new Set();
            this._retractedStaleAnnouncements.delete(`30600:${pubkey}:${identifier}`);
            devlog('[DHT] Tracked own announcement for', identifier.slice(0, 12), 'id', event.id?.slice(0, 8));
        };

        const executeSub = () => {
            if (this._ownAnnouncementSub) return this._ownAnnouncementSub;
            try {
                let sub = null;
                if (this.pool && typeof this.pool.subscribeMany === 'function' && this.relays.length > 0) {
                    sub = this.pool.subscribeMany(this.relays, [filter], {
                        onevent: handleOwnAnnouncement,
                        oneose: () => {
                            devlog('[DHT] Own-announcement subscription EOSE');
                            reconcileStaleAnnouncements();
                        }
                    });
                } else if (this.relay && typeof this.relay.subscribe === 'function') {
                    sub = this.relay.subscribe([filter], {
                        onevent: handleOwnAnnouncement,
                        oneose: () => {
                            devlog('[DHT] Own-announcement subscription EOSE');
                            reconcileStaleAnnouncements();
                        }
                    });
                }
                if (sub) {
                    this._ownAnnouncementSub = sub;
                    this._subscriptions.push(sub);
                }
                return sub;
            } catch (err) {
                console.error('[DHT] Failed to subscribe to own announcements:', err);
                return null;
            }
        };

        if (this.pool || (this.relay && this.relay.status === 1)) {
            return executeSub();
        } else if (this._relayReadyPromise) {
            this._relayReadyPromise.then(() => executeSub()).catch(() => {});
            return null;
        }
        return executeSub();
    }

    async _handleConnectRequest(event) {
        const requesterPubkey = event?.pubkey;
        if (typeof requesterPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(requesterPubkey)) {
            devlog('[DHT] Ignoring connect-request with invalid requester pubkey');
            return;
        }
        const sessionId = event.id;

        // Info_hash / topic gating: if the connect-request carries a `d` tag
        // (torrent info_hash the requester discovered us under), reject it
        // when we don't actually hold that torrent. Without this check a
        // reload leaves a stale kind-30600 advert on the relay so other
        // peers dial us for content we no longer have and we blindly answer,
        // wasting a WebRTC negotiation and blocking the real handshake.
        const topicTag = Array.isArray(event.tags)
            ? event.tags.find(tag => Array.isArray(tag) && tag[0] === 'd')
            : null;
        const topic = topicTag?.[1];
        if (typeof topic === 'string' && topic && !this.torrents.has(topic)) {
            devlog('[DHT] Rejecting connect-request from', requesterPubkey.slice(0, 8), '- no torrent for topic', topic.slice(0, 12));
            // Tell the requester to stop dialing us for this identifier and
            // to drop any other queued dials for it. Without this the
            // requester's 6s connect-timeout + reconnect backoff loops
            // forever against a peer that will never answer.
            try { await this._sendRejection(requesterPubkey, topic); } catch {}
            // We hold a stale announcement for content we no longer have —
            // retract it (NIP-09 kind 5) so other peers stop discovering us
            // under this identifier. This is the "abrupt session end left the
            // advert on the relay" case: clean it up lazily on first proof
            // that it is stale.
            const myPubkey = this._getPubkeyHex();
            const coordinate = myPubkey ? `30600:${myPubkey}:${topic}` : '';
            if (coordinate && !this._retractedStaleAnnouncements?.has(coordinate)) {
                devlog('[DHT] Stale announcement for', topic.slice(0, 12), '- publishing retraction');
                try {
                    await this.unannounce(topic, 'No longer hold this torrent');
                } catch {}
            }
            return;
        }

        // Already-connected guard: relay replays / re-announcements can trigger
        // a SECOND handshake while the first connection is healthy. The second
        // pc replaces the live one in _storeConnection and the competing ICE
        // agent goes 'failed' mid-transfer (exactly the seeder log: candidates
        // published + pong on live channel, then 'Connection failed').
        const connectedPeer = this.peers.get(requesterPubkey);
        if (connectedPeer?.connectionState === 'connected' &&
            connectedPeer?.dc?.readyState === 'open' &&
            connectedPeer?.wire) {
            devlog('[DHT] Ignoring connect-request from', requesterPubkey.slice(0, 8), '- already connected');
            // If they discovered us under a specific torrent, make sure that
            // torrent is attached to the existing peer so downloads resume.
            if (topic) {
                const torrent = this.torrents.get(topic);
                if (torrent) {
                    try { torrent.attachPeer(requesterPubkey, this.getPeerProtocols(requesterPubkey)); } catch {}
                }
            }
            return;
        }

        // --- Glare protection: both sides dialled simultaneously ---
        // NostrDHT.add() used to announce (publish 30600) even for downloaders,
        // so seeder + downloader discover each other and both send 21602.
        // That creates two PCs per peer and the second overwrites the first.
        // Deterministic tie-break: smaller hex pubkey keeps its outgoing
        // request and ignores the incoming one; larger pubkey accepts it.
        const myHex = this._getPubkeyHex();
        const existingSessionId = this.sessionByPeer.get(requesterPubkey);
        const existingSession = existingSessionId ? this.sessions.get(existingSessionId) : null;
        if (existingSession && existingSession.role === 'requester' && existingSession.state === 'connecting') {
            if (myHex && requesterPubkey && myHex < requesterPubkey) {
                devlog('[DHT] Glare: ignoring incoming connect-request from', requesterPubkey.slice(0, 8), 'keeping our outgoing session', existingSessionId?.slice?.(0, 8));
                return;
            }
            // We lose the tie-break: abandon our outgoing session, accept theirs.
            devlog('[DHT] Glare: abandoning our outgoing session', existingSessionId?.slice?.(0, 8), 'accepting incoming from', requesterPubkey.slice(0, 8));
            try {
                this.sessions.delete(existingSessionId);
                // Drop our orphaned offer-side pc if it exists so the
                // responder pc below doesn't collide on the same peer key.
                const orphanPc = this.wrtc?.activeConnections?.get(requesterPubkey);
                if (orphanPc && orphanPc.__glareOrphan !== false) {
                    try { orphanPc.close(); } catch {}
                    this.wrtc.activeConnections.delete(requesterPubkey);
                    this.wrtc.dataChannels.delete(requesterPubkey);
                }
            } catch {}
        }

        devlog('[DHT] Responding to connect-request from', requesterPubkey.slice(0, 8), 'session', sessionId);

        // If content already contains an SDP offer, respond directly with answer
        if (event.content && event.content.trim().length > 0) {
            devlog('[DHT] connect-request carries inline SDP offer, answering directly');
            this._setPeerConnectionState(requesterPubkey, 'connecting');
            this.sessions.set(sessionId, {
                sessionId,
                peerNpub: requesterPubkey,
                role: 'responder',
                state: 'connecting',
                createdAt: Date.now()
            });
            this.sessionByPeer.set(requesterPubkey, sessionId);
            try {
                const offerData = JSON.parse(event.content);
                await this._processOfferAndSendAnswer(requesterPubkey, sessionId, offerData);
                return;
            } catch (e) {
                devlog('[DHT] connect-request content is not JSON SDP, falling back to offer flow');
            }
        }

        this._setPeerConnectionState(requesterPubkey, 'connecting');

        this.sessions.set(sessionId, {
            sessionId,
            peerNpub: requesterPubkey,
            role: 'responder',
            state: 'connecting',
            createdAt: Date.now()
        });
        this.sessionByPeer.set(requesterPubkey, sessionId);

        // Otherwise, responder creates and publishes offer (kind 21603).
        // NOTE: do NOT pre-register the pending pc under requesterPubkey here.
        // receiveAnswer() relocates the '__pending_offer__' pc + datachannel to the
        // requester's key when the answer arrives; pre-registering broke that remap
        // (the data channel stayed keyed under '__pending_offer__' and onDataChannel
        // fired with the wrong peer id).
        devlog('[DHT] Creating responder-side offer bundle for', requesterPubkey.slice(0, 8));
        const offerBundle = await this.wrtc.createOfferBundle(this.label, cand =>
            this._publishCandidate(requesterPubkey, sessionId, cand));

        // Sign and publish offer (payload should only serialize serializable properties)
        // NOTE: `from` must be hex (not npub1) so the requester keys its
        // answer-side pc under the same hex id used for trickle candidates
        // (which are keyed by event.pubkey hex in _handleCandidate).
        const offerPayload = {
            from: this._getPubkeyHex(),
            signal: offerBundle.signal,
            candidates: offerBundle.candidates || [],
            bool: true,
            label: offerBundle.label || this.label
        };

        const offerTemplate = createOffer(
            this._getPubkeyHex(),
            requesterPubkey,
            offerPayload,
            sessionId
        );
        const signedOffer = await this._signAndPublish(offerTemplate);
        devlog('[DHT] Published offer (kind 21603) to', requesterPubkey.slice(0, 8), 'session', sessionId, 'signed:', !!signedOffer);

    }

    _publishCandidate(peerPubkey, sessionId, candidate) {
        return this._signAndPublish(createCandidate(
            this._getPubkeyHex(), peerPubkey, candidate, sessionId
        ));
    }

    async _handleOffer(event) {
        const senderPubkey = event.pubkey;
        const sessionId = this._getSessionId(event) || event.id;

        // Dedup: same offer retransmitted / relay replay — answer once.
        if (!this._processedOffers) this._processedOffers = new Set();
        const offerKey = `${senderPubkey}:${sessionId}`;
        if (this._processedOffers.has(offerKey)) {
            devlog('[DHT] Duplicate offer ignored from', senderPubkey.slice(0, 8), 'session', sessionId);
            return;
        }
        this._processedOffers.add(offerKey);

        devlog('[DHT] Received offer from', senderPubkey.slice(0, 8), 'session', sessionId);
        this._setPeerConnectionState(senderPubkey, 'connecting');

        let offerBundle;
        try {
            offerBundle = JSON.parse(event.content);
        } catch (err) {
            console.error('[DHT] Failed to parse offer content:', err);
            return;
        }

        await this._processOfferAndSendAnswer(senderPubkey, sessionId, offerBundle);
    }

    async _processOfferAndSendAnswer(peerPubkey, sessionId, offerBundle) {
        const answerBundle = await this.wrtc.respondToOffer({
            from: peerPubkey,
            signal: offerBundle.signal || offerBundle,
            candidates: offerBundle.candidates || [],
            label: offerBundle.label || this.label
        }, cand => this._publishCandidate(peerPubkey, sessionId, cand));

        // Publish answer (kind 21604)
        const answerTemplate = createAnswer(
            this._getPubkeyHex(),
            peerPubkey,
            answerBundle,
            sessionId
        );
        await this._signAndPublish(answerTemplate);

    }

    async _handleAnswer(event) {
        const senderPubkey = event.pubkey;
        const sessionId = this._getSessionId(event);

        devlog('[DHT] Received answer from', senderPubkey.slice(0, 8), 'session', sessionId);

        let answerBundle;
        try {
            answerBundle = JSON.parse(event.content);
        } catch (err) {
            answerBundle = event.content;
        }

        try {
            await this.wrtc.receiveAnswer(senderPubkey, answerBundle);
        } catch (err) {
            console.error('[DHT] Failed to apply answer from', senderPubkey.slice(0, 8), err);
        }
    }

    async _handleCandidate(event) {
        const senderPubkey = event.pubkey;
        let candidate;
        try {
            candidate = JSON.parse(event.content);
        } catch (err) {
            candidate = event.content;
        }

        if (candidate) {
            await this.wrtc.addCandidate(senderPubkey, candidate);
        }
    }

    /**
     * Handle an incoming NIP-09 deletion request (kind 5). When a peer
     * retracts an announcement for an identifier we were dialing them for,
     * record that they no longer hold it so we stop re-dialing them for it.
     * @param {object} event - The kind-5 deletion event
     */
    _handleDeletionRequest(event) {
        const senderPubkey = event.pubkey;
        if (!senderPubkey || senderPubkey === this._getPubkeyHex()) return;

        // The retracted identifier is carried as a `d` tag (added by our
        // createDeletionRequest). Fall back to parsing the `a` tag coordinate
        // `<kind>:<pubkey>:<d-identifier>` if no `d` tag is present.
        let identifier = event.tags?.find(t => t[0] === 'd')?.[1];
        if (!identifier) {
            const aTag = event.tags?.find(t => t[0] === 'a');
            if (aTag) {
                const parts = aTag[1]?.split(':');
                if (parts && parts.length >= 3) identifier = parts[2];
            }
        }
        if (!identifier) return;

        devlog('[DHT] Peer', senderPubkey.slice(0, 8), 'retracted announcement for', identifier.slice(0, 12));
        let set = this._retractedPeers.get(senderPubkey);
        if (!set) {
            set = new Set();
            this._retractedPeers.set(senderPubkey, set);
        }
        set.add(identifier);

        // If we were mid-dial to this peer for this identifier, tear down the
        // attempt so we don't keep a useless 'connecting' peer around.
        const peer = this.peers.get(senderPubkey);
        if (peer && peer.connectionState === 'connecting') {
            const sessionId = this.sessionByPeer.get(senderPubkey);
            if (sessionId) {
                this.sessions.delete(sessionId);
                this.sessionByPeer.delete(senderPubkey);
            }
            const ct = this._connectTimers?.get(senderPubkey);
            if (ct) { clearTimeout(ct); this._connectTimers.delete(senderPubkey); }
            this._clearReconnect(senderPubkey);
            this._setPeerConnectionState(senderPubkey, 'disconnected');
        }
    }

    // --- WebRTC Event Callbacks ---

    _handleDataChannel(peerNpub, dc, label) {
        peerNpub = this._normalizePubkeyHex(peerNpub) || peerNpub;
        // Idempotent: the same dc open can fire twice (dc.onopen + pc
        // onconnectionstatechange paths). Guard so attachPeer/wire setup
        // runs once per peer+label.
        const peer0 = this.peers.get(peerNpub);
        if (peer0 && peer0.connectionState === 'connected' && peer0.dc === dc && peer0.wire) {
            return;
        }
        // Connection established: cancel reconnect backoff + connect timeout.
        this._pendingWirePings?.delete(peerNpub);
        this._clearReconnect(peerNpub);
        const ct = this._connectTimers?.get(peerNpub);
        if (ct) {
            clearTimeout(ct);
            this._connectTimers.delete(peerNpub);
        }
        devlog('[DHT] DataChannel opened with peer', peerNpub.slice(0, 8), 'label:', label);
        
        let peer = this.peers.get(peerNpub);
        if (!peer) {
            const peerInfo = { npub: peerNpub, lastSeen: Date.now(), latency: null };
            peer = {
                peerInfo,
                createdAt: Date.now(),
                lastWireActivity: Date.now(),
                dc,
                wire: null,
                protocols: [label],
                connectionState: 'connected'
            };
            this.peers.set(peerNpub, peer);
        } else {
            peer.dc = dc;
            peer.connectionState = 'connected';
            peer.lastSeen = Date.now();
        }

        // Add peer to routing table and notify DHT listeners
        this.addPeer(peer.peerInfo);

        // Setup Wire protocol wrapper on this data channel
        this._setupWire(peerNpub, dc);

        // Kick the Wire handshake (fullIdExchange) so the peer wire
        // protocol (bitfield / request / piece exchange) starts immediately.
        this.startWireHandshake(peerNpub);

        this.emit('connection', { peer: peerNpub, dc, label });
    }

    _handleConnectionStateChange(peerNpub, state) {
        peerNpub = this._normalizePubkeyHex(peerNpub) || peerNpub;
        devlog('[DHT] Peer', peerNpub.slice(0, 8), 'connection state:', state);
        this._setPeerConnectionState(peerNpub, state);

        if (state === 'connected') {
            const peer = this.peers.get(peerNpub);
            if (peer) {
                this.addPeer(peer.peerInfo);
            }
            this.emit('peerConnected', peerNpub);
            // Keep latency measurements fresh while any peer is connected
            this._startPingLoop();
        } else if (["disconnected", "failed", "closed"].includes(state)) {
            this._pendingWirePings?.delete(peerNpub);
            const session = this.sessionByPeer.get(peerNpub);
            if (session) {
                this.sessions.delete(session);
                this.sessionByPeer.delete(peerNpub);
            }
            this.removePeer(peerNpub);
            // Keep the peer entry (marked disconnected) so the PeerList can
            // render a red dot instead of silently dropping the row.
            const peer = this.peers.get(peerNpub);
            if (peer) {
                peer.connectionState = 'disconnected';
                peer.dc = null;
                peer.wire = null;
            }
            this.emit('peerDisconnected', peerNpub);
            // Stop the ping loop when no peers remain connected
            const anyConnected = [...this.peers.values()].some(p => p.connectionState === 'connected');
            if (!anyConnected) this._stopPingLoop();
            // Schedule a re-dial so we recover from transient ICE failures
            // (e.g. 'failed' right after a successful transfer) instead of
            // staying disconnected forever. Skips for destroyed instances.
            if (!this._destroyed) this._scheduleReconnect(peerNpub);
        }
    }

    _setupWire(peerNpub, dc) {
        const sendFunc = (buf) => {
            if (dc.readyState === 'open') {
                dc.send(buf);
            }
        };

        const wire = new Wire(new Uint8Array(32), peerNpub, sendFunc);
        const peer = this.peers.get(peerNpub);
        if (peer) {
            peer.wire = wire;
        }

        dc.binaryType = 'arraybuffer';
        dc.onmessage = (event) => {
            const peer = this.peers.get(peerNpub);
            if (peer) peer.lastWireActivity = Date.now();
            const data = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : event.data;
            if (data instanceof Uint8Array) {
                wire.receiveData(data, (msg) => {
                    this.emit('wireMessage', { peer: peerNpub, msg });
                });
            } else if (typeof data === 'string') {
                try {
                    const parsed = JSON.parse(data);
                    this.emit('dataMessage', { peer: peerNpub, data: parsed });
                } catch {
                    this.emit('rawMessage', { peer: peerNpub, data });
                }
            }
        };
    }

    // --- Helper methods for Torrent / Protocol interoperability ---

    get peerSessions() {
        return this.peers;
    }

    getPeerProtocols(peerId) {
        const peer = this.peers.get(peerId);
        return peer ? { wire: peer.wire, dc: peer.dc, protocols: peer.protocols } : {};
    }

    startWireHandshake(peerId) {
        const peer = this.peers.get(peerId);
        if (!peer || !peer.wire) return false;
        try {
            peer.wire.sendFullIdExchange();
            return true;
        } catch (err) {
            devlog('[DHT] startWireHandshake error:', err);
            return false;
        }
    }

    _setPeerConnectionState(peerPubkey, state) {
        peerPubkey = this._normalizePubkeyHex(peerPubkey) || peerPubkey;
        let peer = this.peers.get(peerPubkey);
        if (!peer) {
            const peerInfo = { npub: peerPubkey, lastSeen: Date.now(), latency: null };
            peer = {
                peerInfo,
                createdAt: Date.now(),
                lastWireActivity: Date.now(),
                dc: null,
                wire: null,
                protocols: [],
                connectionState: state
            };
            this.peers.set(peerPubkey, peer);
        } else {
            peer.connectionState = state;
        }
        // Dedicated status events (alongside legacy 'connectionStateChange')
        const statusEvent =
            state === 'connected' ? 'peer:connected' :
            state === 'connecting' ? 'peer:connecting' :
            'peer:disconnected';
        this.emit(statusEvent, { peer: peerPubkey, state });
        this.emit('connectionStateChange', { peer: peerPubkey, state });
    }

    _getSessionId(event) {
        const eTag = event.tags?.find(t => t[0] === 'e');
        return eTag ? eTag[1] : null;
    }

    _getPubkeyHex() {
        if (!this.npub) return '';
        if (this.npub.startsWith('npub1')) {
            try {
                return nip19.decode(this.npub).data;
            } catch {
                return this.npub;
            }
        }
        return this.npub;
    }

    _normalizePubkeyHex(key) {
        if (!key) return '';
        if (typeof key === 'string' && key.startsWith('npub1')) {
            try {
                return nip19.decode(key).data;
            } catch {
                return key;
            }
        }
        return key;
    }

    async _relayLists(authors) {
        const lists = new Map();
        if (!authors.size) return lists;
        let sub;
        const filter = { kinds: [10002], authors: [...authors] };
        await new Promise(resolve => {
            const finish = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, 3000);
            const handlers = {
                onevent(event) {
                    if (event.kind !== 10002 || !authors.has(event.pubkey) || !verifyEvent(event)) return;
                    const previous = lists.get(event.pubkey);
                    if (!previous || compareEvents(event, previous) < 0) lists.set(event.pubkey, event);
                },
                oneose: finish, onclose: finish
            };
            try {
                sub = this.pool ? this.pool.subscribeMany(this.relays, [filter], handlers)
                                : this.relay.subscribe([filter], handlers);
            } catch { finish(); }
        });
        sub?.close();
        return lists;
    }

    async _chordRelays(authorPubkey) {
        const ring = new RoutingTable();
        const members = await Promise.all(this.relays.map(async url => {
            try {
                const info = await fetchRelayInformation(url, { signal: AbortSignal.timeout(3000) });
                const npub = relayIdentity(info);
                if (npub) return { npub, url };
            } catch { /* Missing relay information excludes this endpoint from the ring. */ }
        }));
        for (const member of members) {
            if (member) ring.addPeer(member);
        }
        const chordRelays = ring.getParallelHops(authorPubkey, 1).map(member => member.url);
        // Keep publishing available when none of the connected relays advertises
        // a Chord identity yet. These relays cannot participate in ring routing,
        // but remain valid Nostr publication targets.
        return chordRelays.length ? chordRelays : [...this.relays];
    }

    async _publishRouted(event) {
        const authors = new Set(event.tags.filter(([name, key]) =>
            name === 'p' && /^[0-9a-f]{64}$/.test(key)).map(tag => tag[1]));
        if (event.kind !== 10002) authors.add(event.pubkey);
        const lists = await this._relayLists(authors);
        const authorList = event.kind === 10002 ? event : lists.get(event.pubkey);
        const writes = authorList ? readRelayList(authorList).write : [];
        const targets = new Set(writes);
        if (event.kind === 10002) {
            for (const url of this.relays) targets.add(url);
        } else if (!writes.length) {
            for (const url of await this._chordRelays(event.pubkey)) targets.add(url);
        }
        for (const [name, key] of event.tags) {
            if (name !== 'p') continue;
            const list = key === event.pubkey ? authorList : lists.get(key);
            if (list) for (const url of readRelayList(list).read) targets.add(url);
        }
        if (!targets.size) throw new Error('No eligible relay for publication');
        const send = (url, value) => {
            if (this.relay?.url === url) return this.relay.publish(value);
            const pool = this.pool ?? (this._publicationPool ??= new SimplePool());
            return Promise.any(pool.publish([url], value));
        };
        await Promise.any([...targets].map(async url => {
            await send(url, event);
            if (authorList && authorList !== event) {
                try { await send(url, authorList); }
                catch (error) { devlog('[DHT] Relay list publication failed', url, error); }
            }
        }));
    }

    async _signAndPublish(eventTemplate, propagate = false) {
        try {
            await this._ensureRelayReady();
            const activePubkey = this._getPubkeyHex();
            if (typeof activePubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(activePubkey)) {
                throw new Error('The active DHT public key is invalid');
            }

            // NIP-07 signers supply the author. Pass only the unsigned event fields.
            const template = {
                kind: eventTemplate.kind,
                created_at: eventTemplate.created_at,
                tags: eventTemplate.tags.map(tag => [...tag]),
                content: eventTemplate.content
            };
            let signedEvent;
            if (this.signer && typeof this.signer.signEvent === 'function') {
                signedEvent = await this.signer.signEvent(template);
            } else if (typeof window !== 'undefined' && window.nostr && typeof window.nostr.signEvent === 'function') {
                signedEvent = await window.nostr.signEvent(template);
            }

            if (!signedEvent) throw new Error('A Nostr signer is required');
            if (signedEvent.pubkey !== activePubkey) {
                throw new Error('Signer account differs from the active DHT account. Sign in with the current extension account.');
            }
            if (!verifyEvent(signedEvent) ||
                signedEvent.kind !== eventTemplate.kind ||
                signedEvent.content !== eventTemplate.content ||
                signedEvent.created_at !== eventTemplate.created_at ||
                JSON.stringify(signedEvent.tags) !== JSON.stringify(eventTemplate.tags)) {
                throw new Error('Signer returned an invalid or modified event');
            }
            await this._publishRouted(signedEvent);
            return signedEvent;
        } catch (err) {
            if (propagate) throw err;
            console.error('[DHT] Failed to sign or publish event:', err);
            return null;
        }
    }

    // --- Peer Management ---
    addPeer(peerInfo) {
        this.routingTable.addPeer(peerInfo);
        this.emit('peer', peerInfo);
    }
    removePeer(npub) {
        this.routingTable.removePeer(npub);
        this.emit('peerLost', npub);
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
}
