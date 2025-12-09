// sxrpc.js

// An SXRPC message is a single dictionary with two keys common to every message and additional keys depending on the type of message
// t: transaction ID (a unique identifier for the request)
// a: arguments {id: <peerId>, q: <query>, r: <response>}
// y: yield (what the caller expects to receive in response (i.e. ping, find_peer, announce, ...)

// Data can be sent over 
// WebSocket
// WebRTC
// TCP/UDP/IP

import { EventEmitter } from 'events';
import { devlog } from './utils.js';

export class SXRPC extends EventEmitter {
    /**
     * @param {function} send - The function to send messages over the connection
     * @param {DHT} dht - The DHT instance containing id, publicKey, signFunction, verifyFunction, activeEids, routingTable
     * @param {function} close - Function to close the connection if verification fails
     */
    constructor(send, dht, close) {
        super();
        this.send = send;
        this.dht = dht;
        this.id = dht.id;
        this.signFunction = dht.signFunction;  // Store the signing function
        this.verifyFunction = dht.verifyFunction; // Store the verification function
        this.publicKey = dht.publicKey;        // Store public key
        this.getSharedSecret = dht.getSharedSecret; // Store shared secret function
        this.encrypt = dht.encrypt; // Store encryption function
        this.decrypt = dht.decrypt; // Store decryption function
        this.close = close;                // Store close function
        this.eidRegistry = dht.activeEids;     // Reference shared eid map
        this.routingTable = dht.routingTable;  // Store routing table
        this._callbacks = new Map();
        this._relays = new Map();
        this._pingTimestamps = new Map(); // Track ping send times for latency calculation
        this.peerId = null;
        this.latency = null; // Measured latency to this peer
        this.verificationTimeout = setTimeout(() => {
            if (!this.peerId && this.close) {
                console.log('[SXRPC] Verification timeout, closing connection');
                this.close();
            }
        }, 10000); // 10 seconds timeout
        devlog('[SXRPC] init', { local: this.id, hasSend: typeof send === 'function' });
    }

    _normalizeEid(eid) {
        if (this.dht && typeof this.dht._normalizeEid === 'function') {
            return this.dht._normalizeEid(eid);
        }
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

    _ensureEidRecord(eid) {
        const normalizedEid = this._normalizeEid(eid);
        if (!normalizedEid) {
            return null;
        }
        if (this.dht && typeof this.dht._getOrCreateEidRecord === 'function') {
            return this.dht._getOrCreateEidRecord(normalizedEid);
        }
        if (!this.eidRegistry) {
            this.eidRegistry = new Map();
        }
        if (!this.eidRegistry.has(normalizedEid)) {
            this.eidRegistry.set(normalizedEid, {
                peers: new Set(),
                local: false,
                lastAnnounced: 0
            });
        }
        const record = this.eidRegistry.get(normalizedEid);
        if (!(record.peers instanceof Set)) {
            record.peers = new Set(record.peers || []);
        }
        return record;
    }

    _handleMessage(data) {
        // Handle incoming SXRPC messages
        if (typeof data === 'string') {
            data = JSON.parse(data);
        }
        if (!data || typeof data !== 'object' || !data.y) {
            console.error('[SXRPC] Invalid message format:', data);
            return;
        }

        // Decrypt args if encrypted
        if (data.a && data.a.encrypted && typeof this.decrypt === 'function') {
            try {
                const ciphertext = this._toUint8Array(data.a.ciphertext);
                const nonce = this._toUint8Array(data.a.nonce);
                // Sender's ID is preserved in cleartext so we can derive shared secret
                const senderPublicKey = this._toUint8Array(data.a.from);
                const decrypted = this.decrypt(senderPublicKey, ciphertext, { nonce });
                data.a = JSON.parse(new TextDecoder().decode(decrypted.plaintext));
            } catch (err) {
                console.error('[SXRPC] Decryption failed:', err);
                return; // Ignore invalid messages
            }
        }

        devlog('[SXRPC] message:received', {
            type: data.y,
            t: data.t,
            from: data?.a?.from,
            to: data?.a?.to,
            hasOffer: data?.a?.offer,
            hasAnswer: !!data?.a?.answer,
            hasCandidate: !!data?.a?.candidate,
            wasEncrypted: data.encrypted
        });

        if (data.t && this._callbacks.has(data.t)) {
            const callback = this._callbacks.get(data.t);
            this._callbacks.delete(data.t);
            let shouldContinue = false;
            try {
                shouldContinue = callback(null, data) === true;
            } catch (err) {
                console.error('[SXRPC] Callback error:', err);
            }
            if (!shouldContinue) {
                return;
            }
        }

        // Check for relay forwarding
        if (data.t && this._relays.has(data.t)) {
            const relay = this._relays.get(data.t);
            this._relays.delete(data.t);
            relay.send(data);
            return;
        }

        switch (data.y) {
            case 'announce':
                this._handleAnnounce(data);
                break;
            case 'challenge':
                this._handleChallenge(data);
                break;
            case 'offer':
                this._handleOffer(data);
                break;
            case 'answer':
                this._handleAnswer(data);
                break;
            case 'candidate':
                this._handleCandidate(data);
                break;
            case 'ping':
                this._handlePing(data);
                break;
            case 'pong':
                this._handlePong(data);
                break;
            case 'find_peer':
                this._handleFindPeer(data);
                break;
            case 'find_peers':
                this._handleFindPeers(data);
                break;
            case 'relay':
                this._handleRelay(data);
                break;
            default:
                console.warn('[SXRPC] Unknown message type:', data);
        }
    }

    // Convenience helpers for sending signaling messages
    offer(args, callback) {
        if (!args || !args.to || !args.offer) throw new Error('offer requires {to, offer}');
        // devlog('[SXRPC] message:sendOffer', {
        //     to: args.to,
        //     from: this.id,
        //     candidateCount: Array.isArray(args.offer?.candidates) ? args.offer.candidates.length : 0,
        //     label: args.offer?.label
        // });
        this.query('offer', { from: this.id, to: args.to, offer: args.offer }, callback);
    }

    answer(args, callback) {
        if (!args || !args.to || !args.answer) throw new Error('answer requires {to, answer}');
        // devlog('[SXRPC] message:sendAnswer', {
        //     to: args.to,
        //     from: this.id,
        //     candidateCount: Array.isArray(args.answer?.candidates) ? args.answer.candidates.length : 0,
        //     label: args.answer?.label
        // });
        this.query('answer', { from: this.id, to: args.to, answer: args.answer }, callback);
    }

    candidate(args, callback) {
        if (!args || !args.to || !args.candidate) throw new Error('candidate requires {to, candidate}');
        // devlog('[SXRPC] message:sendCandidate', {
        //     to: args.to,
        //     from: this.id,
        //     type: args.candidate?.type
        // });
        this.query('candidate', { from: this.id, to: args.to, candidate: args.candidate }, callback);
    }

    find_peers(args, callback) {
        if (!args || !args.eid) throw new Error('find_peers requires {eid}');
        this.query('find_peers', { from: this.id, eid: args.eid }, callback);
    }

    /**
     * Send a ping to measure latency. If peerId is set, pings this peer.
     * @param {function} callback - Optional callback(err, latencyMs)
     */
    ping(callback) {
        const pingId = this._generateTransactionId();
        this._pingTimestamps.set(pingId, Date.now());
        this.query('ping', { from: this.id, to: this.peerId }, (err, res) => {
            const sendTime = this._pingTimestamps.get(pingId);
            this._pingTimestamps.delete(pingId);
            if (err) {
                if (callback) callback(err);
                return;
            }
            const latency = sendTime ? Date.now() - sendTime : null;
            if (latency !== null) {
                this.latency = latency;
                this._updatePeerInRoutingTable(latency);
            }
            if (callback) callback(null, latency);
        });
    }

    _handlePing(data) {
        const { from } = data.a || {};
        this.sendSXRPC({ t: data.t, a: { from: this.id, to: from }, y: 'pong' });
    }

    _handlePong(data) {
        // Pong responses are handled by callbacks, but if we receive an unsolicited pong
        // just update the peer's lastSeen
        if (this.peerId && this.dht?.routingTable) {
            const peerInfo = this.dht.routingTable.findNextHop(this.peerId);
            if (peerInfo) {
                peerInfo.lastSeen = Date.now();
            }
        }
    }

    /**
     * Update this peer in the routing table with measured latency
     */
    _updatePeerInRoutingTable(latency) {        
        const peerInfo = {
            nodeId: this.peerId,
            latency,
            lastSeen: Date.now()
        };
        this.dht.routingTable.addPeer(peerInfo);
        devlog('[SXRPC] peer:routingTableUpdated', { peerId: this.peerId, latency });
    }

    _handleChallenge(data) {
        const { from, to, challenge: challengeArray } = data.a;
        if (!from || !to || !challengeArray) {
            console.error('[SXRPC] Invalid challenge message:', data);
            return;
        }
        const challenge = this._toUint8Array(challengeArray);

        devlog('[SXRPC] challenge:handle', { from, to });

        this.signFunction(challenge).then(sig => {
            // send signature and pubkey as plain arrays for JSON serialization
            this.sendSXRPC({ t: data.t, a: { from: this.id, to: from, sig: Array.from(sig), pubkey: Array.from(this.publicKey) }, y: 'signed' });
            devlog('[SXRPC] challenge:signed', { to: from });
        });
    }

    async _handleAnnounce(data) {
        const { from, eid } = data.a || {};
        if (!from || !eid) {
            console.error('[SXRPC] Invalid announce message:', data);
            return;
        }

        const normalizedEid = this._normalizeEid(eid);
        if (!normalizedEid) {
            console.error('[SXRPC] Unable to normalize eid in announce message:', eid);
            return;
        }

        devlog('[SXRPC] announce:handle', { from, eid: normalizedEid });

        if (from === normalizedEid) {
            const random = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => ('0' + b.toString(16)).slice(-2)).join('');
            const challenge = new TextEncoder().encode(random);
            this.challenge({ to: from, challenge: Array.from(challenge) });
            return;
        }

        const record = this._ensureEidRecord(normalizedEid);
        if (record && !record.peers.has(from)) {
            record.peers.add(from);
        }
        if (record) {
            record.lastSeen = Date.now();
        }

        if (this.dht?.peerSXRPC && !this.dht.peerSXRPC.has(from)) {
            // TODO: Establish connection with the announcing peer if not already connected
        }
    }

    _handleFindPeer(data) {
        const payload = data.a || {};
        const { from, to, eid } = payload;
        if (!from || !to) {
            console.error('[SXRPC] Invalid find_peer message:', data);
            return;
        }

        const normalizedEid = this._normalizeEid(eid);

        devlog('[SXRPC] find_peer:handle', {
            from,
            to,
            hasOffer: !!payload.offer,
            hasEid: !!normalizedEid
        });

        // If we're the target, create and send offer
        if (to === this.id) {
            if (!this.dht?.wrtc || typeof this.dht.wrtc.createOfferBundle !== 'function') {
                console.warn('[SXRPC] Cannot create WebRTC offer: wrtc manager unavailable');
                return;
            }
            this.dht.wrtc.createOfferBundle().then(offerBundle => {
                this.offer({ to: from, offer: offerBundle });
                devlog('[SXRPC] find_peer:selfOfferGenerated', {
                    to: from,
                    candidateCount: Array.isArray(offerBundle?.candidates) ? offerBundle.candidates.length : 0
                });
            }).catch(e => {
                console.error('[SXRPC] Failed to create offer bundle', e);
                devlog('[SXRPC] find_peer:selfOfferError', { error: e?.message });
            });
            return;
        }

        // Track eid if provided
        if (normalizedEid) {
            const record = this._ensureEidRecord(normalizedEid);
            if (record) {
                record.lastSeen = Date.now();
                if (!record.peers.has(from)) {
                    record.peers.add(from);
                }
            }
        }

        // Try to relay the message
        const relayed = this._relayMessage(to, from, data, 'find_peer');

        // If relay failed, respond with peer suggestions
        if (!relayed) {
            const peerSuggestions = new Set();
            
            // Add peers from eid record
            if (normalizedEid) {
                const record = this._ensureEidRecord(normalizedEid);
                if (record) {
                    for (const peerId of record.peers) {
                        if (peerId && peerId !== from && peerId !== this.id) {
                            peerSuggestions.add(peerId);
                        }
                    }
                }
            }
            
            // Add suggestions from routing table
            if (this.routingTable && typeof this.routingTable.findNextHop === 'function') {
                const nextHop = this.routingTable.findNextHop(to);
                if (nextHop) {
                    const hopId = nextHop?.nodeId || nextHop?.id || nextHop;
                    if (hopId && hopId !== from && hopId !== this.id) {
                        peerSuggestions.add(hopId);
                    }
                }
            }
            
            const peers = Array.from(peerSuggestions);
            const response = { from: this.id, to: from, peers };
            if (normalizedEid) {
                response.eid = normalizedEid;
            }
            this.sendSXRPC({ t: data.t, a: response, y: 'find_peers' });
            devlog('[SXRPC] find_peer:respondWithSuggestions', { to, peerCount: peers.length });
        }
    }

    _handleFindPeers(data) {
        const { from, eid, peers } = data.a || {};
        
        // If this message contains a peers array, it's a RESPONSE not a request.
        // Responses should be handled by the callback mechanism (via transaction id).
        // If we reach here with a peers array, it means the callback was not found
        // (e.g., timed out). In that case, do NOT treat it as a new request.
        if (Array.isArray(peers)) {
            devlog('[SXRPC] find_peers:ignoringOrphanedResponse', { from, peersCount: peers.length });
            return;
        }
        
        if (!from || !eid) {
            console.error('[SXRPC] Invalid find_peers message:', data);
            return;
        }
        const normalizedEid = this._normalizeEid(eid);
        const record = this._ensureEidRecord(normalizedEid);
        const peersResult = record ? Array.from(record.peers).filter(pid => pid !== from) : [];
        const response = { from: this.id, to: from, peers: peersResult };
        if (normalizedEid) {
            response.eid = normalizedEid;
        }
        this.sendSXRPC({ t: data.t, a: response, y: 'find_peers' });
    }

    _handleRelay(data) {
        const { finalTo, ciphertext, nonce } = data.a || {};
        if (!finalTo || !ciphertext || !nonce) {
            console.error('[SXRPC] Invalid relay message:', data);
            return;
        }
        if (typeof this.decrypt !== 'function') {
            console.error('[SXRPC] Cannot decrypt relay payload: decrypt() not available');
            return;
        }
        try {
            const cipher = this._toUint8Array(ciphertext);
            const n = this._toUint8Array(nonce);
            const senderPublicKey = this._toUint8Array(data.a.from || finalTo); // from is the sender
            const decrypted = this.decrypt(senderPublicKey, cipher, { nonce });
            const innerData = JSON.parse(new TextDecoder().decode(decrypted.plaintext));
            // Then, if innerData.a.to === this.id, process, else relay again.
            this._handleMessage(innerData);
        } catch (err) {
            console.error('[SXRPC] Relay decryption failed:', err);
        }
    }

    // Handlers for incoming offer/answer/candidate messages

    /**
     * Unified relay helper - routes message to target via direct connection or routing table
     * @param {string} to - Target peer ID
     * @param {string} from - Source peer ID (to avoid loops)
     * @param {object} data - Full message to relay
     * @param {string} msgType - Message type for logging
     * @returns {boolean} - Whether message was successfully relayed
     */
    _relayMessage(to, from, data, msgType) {
        // Try direct connection first
        const directSXRPC = this.dht?.peerSXRPC?.get(to);
        if (directSXRPC) {
            try {
                directSXRPC.send(data);
                this._relays.set(data.t, this);
                devlog(`[SXRPC] ${msgType}:relayDirect`, { to });
                return true;
            } catch (err) {
                console.error(`[SXRPC] Failed to relay ${msgType} directly to`, to, err);
                devlog(`[SXRPC] ${msgType}:relayDirectError`, { to, error: err?.message });
            }
        }

        // Fall back to routing table for next hop
        if (this.routingTable && typeof this.routingTable.findNextHop === 'function') {
            const nextHop = this.routingTable.findNextHop(to);
            if (nextHop) {
                const hopId = nextHop?.nodeId || nextHop?.id || nextHop;
                if (hopId && hopId !== from && hopId !== this.id) {
                    const hopSXRPC = this.dht?.peerSXRPC?.get(hopId);
                    if (hopSXRPC) {
                        try {
                            // For onion routing, encrypt the message for the next hop
                            if (typeof this.encrypt === 'function') {
                                const hopPublicKey = this._toUint8Array(hopId);
                                const encrypted = this.encrypt(hopPublicKey, JSON.stringify(data));
                                const relayMsg = {
                                    y: 'relay',
                                    a: {
                                        from: this.id,
                                        finalTo: to,
                                        ciphertext: Array.from(encrypted.ciphertext),
                                        nonce: Array.from(encrypted.nonce)
                                    }
                                };
                                hopSXRPC.send(relayMsg);
                            } else {
                                hopSXRPC.send(data);
                            }
                            this._relays.set(data.t, this);
                            devlog(`[SXRPC] ${msgType}:relayHop`, { to, via: hopId, encrypted: typeof this.encrypt === 'function' });
                            return true;
                        } catch (err) {
                            console.error(`[SXRPC] Failed to relay ${msgType} via`, hopId, err);
                            devlog(`[SXRPC] ${msgType}:relayHopError`, { to, via: hopId, error: err?.message });
                        }
                    }
                }
            }
        }

        devlog(`[SXRPC] ${msgType}:noRoute`, { from, to });
        return false;
    }

    _handleOffer(data) {
        const { from, to, offer } = data.a || {};
        if (!from || !to || !offer) {
            console.error('[SXRPC] Invalid offer message:', data);
            return;
        }
        devlog('[SXRPC] offer:handle', {
            from,
            to,
            candidateCount: Array.isArray(offer?.candidates) ? offer.candidates.length : 0,
            label: offer?.label
        });

        if (to === this.id) {
            this._processLocalOffer(from, offer, data.t).catch((err) => {
                console.error('[SXRPC] Failed to handle local offer', err);
                devlog('[SXRPC] offer:localError', { from, error: err?.message });
            });
            return;
        }

        this._relayMessage(to, from, data, 'offer');
    }

    _handleAnswer(data) {
        const { from, to, answer } = data.a || {};
        if (!from || !to || !answer) {
            console.error('[SXRPC] Invalid answer message:', data);
            return;
        }
        devlog('[SXRPC] answer:handle', {
            from,
            to,
            candidateCount: Array.isArray(answer?.candidates) ? answer.candidates.length : 0,
            label: answer?.label
        });

        if (to === this.id) {
            this._processLocalAnswer(from, answer).catch((err) => {
                console.error('[SXRPC] Failed to handle local answer', err);
                devlog('[SXRPC] answer:localError', { from, error: err?.message });
            });
            return;
        }

        this._relayMessage(to, from, data, 'answer');
    }

    _handleCandidate(data) {
        const { from, to, candidate } = data.a || {};
        if (!from || !to || !candidate) {
            console.error('[SXRPC] Invalid candidate message:', data);
            return;
        }
        devlog('[SXRPC] candidate:handle', { from, to, type: candidate?.type });

        if (to === this.id) {
            this._processLocalCandidate(from, candidate).catch((err) => {
                console.error('[SXRPC] Failed to handle local candidate', err);
                devlog('[SXRPC] candidate:localError', { from, error: err?.message });
            });
            return;
        }

        this._relayMessage(to, from, data, 'candidate');
    }

    async _processLocalOffer(from, offer, transactionId) {
        if (!this.dht || typeof this.dht.wrtc.respondToOffer !== 'function') {
            devlog('[SXRPC] offer:noDHTHandler', { from });
            return;
        }

        const normalizedOffer = { ...offer };
        if (!normalizedOffer.id && from) normalizedOffer.id = from;
        if (!normalizedOffer.from && from) normalizedOffer.from = from;
        if (!normalizedOffer.to) normalizedOffer.to = this.id;

        const originId = normalizedOffer.from || from;
        if (originId === this.id) {
            devlog('[SXRPC] offer:ignoredSelf', { from });
            return;
        }

        if (normalizedOffer.to && normalizedOffer.to !== this.id) {
            devlog('[SXRPC] offer:skippedWrongTarget', { expected: this.id, actual: normalizedOffer.to, from });
            return;
        }

        try {
            const answer = await this.dht.wrtc.respondToOffer(normalizedOffer);
            if (!answer) {
                devlog('[SXRPC] offer:noAnswerGenerated', { from });
                return;
            }

            const responsePayload = { from: this.id, to: from, answer };
            if (transactionId) {
                this.sendSXRPC({ t: transactionId, a: responsePayload, y: 'answer' });
                devlog('[SXRPC] offer:answerResponded', {
                    to: from,
                    candidateCount: Array.isArray(answer?.candidates) ? answer.candidates.length : 0,
                    label: answer?.label,
                    reusedTransaction: true
                });
            } else {
                this.answer({ to: from, answer });
                devlog('[SXRPC] offer:answerDispatched', {
                    to: from,
                    candidateCount: Array.isArray(answer?.candidates) ? answer.candidates.length : 0,
                    label: answer?.label,
                    reusedTransaction: false
                });
            }
        } catch (err) {
            console.error('[SXRPC] Failed to respond to offer from', from, err);
            devlog('[SXRPC] offer:handlerError', { from, error: err?.message });
        }
    }

    async _processLocalAnswer(from, answer) {
        if (!this.dht || typeof this.dht.wrtc.receiveAnswer !== 'function') {
            devlog('[SXRPC] answer:noDHTHandler', { from });
            return;
        }

        const responderId = from || answer?.from;
        if (!responderId) {
            devlog('[SXRPC] answer:noResponder', { from });
            return;
        }

        if (responderId === this.id) {
            devlog('[SXRPC] answer:ignoredSelf', { responderId });
            return;
        }

        try {
            await this.dht.wrtc.receiveAnswer(responderId, answer);
            devlog('[SXRPC] answer:processed', { responderId });
        } catch (err) {
            if (err?.name === 'InvalidStateError' && /Called in wrong state: stable/.test(err?.message || '')) {
                console.debug('[SXRPC] Ignoring duplicate answer from', responderId);
                devlog('[SXRPC] answer:duplicate', { responderId });
                return;
            }
            console.error('[SXRPC] Failed to process answer from', responderId, err);
            devlog('[SXRPC] answer:handlerError', { responderId, error: err?.message });
        }
    }

    async _processLocalCandidate(from, candidate) {
        if (!this.dht?.wrtc || typeof this.dht.wrtc.addCandidate !== 'function') {
            devlog('[SXRPC] candidate:noWRTC', { from });
            return;
        }
        if (from === this.id) {
            devlog('[SXRPC] candidate:ignoredSelf', { from });
            return;
        }

        try {
            const applied = await this.dht.wrtc.addCandidate(from, candidate);
            devlog('[SXRPC] candidate:forwarded', { from, applied, via: this.peerId });
        } catch (err) {
            console.error('[SXRPC] Failed to add ICE candidate from', from, err);
            devlog('[SXRPC] candidate:handlerError', { from, error: err?.message });
        }
    }

    // Helper: normalize various representations (Array, Uint8Array, Buffer) to Uint8Array
    _toUint8Array(input) {
        if (!input) return new Uint8Array();
        if (input instanceof Uint8Array) return input;
        if (typeof Buffer !== 'undefined' && Buffer.isBuffer(input)) return new Uint8Array(input);
        if (Array.isArray(input)) return new Uint8Array(input);
        if (typeof input === 'string') {
            // assume hex string
            if (/^[0-9a-fA-F]+$/.test(input) && input.length % 2 === 0) {
                const out = new Uint8Array(input.length / 2);
                for (let i = 0; i < out.length; i++) out[i] = parseInt(input.substr(i * 2, 2), 16);
                return out;
            }
            // fallback: utf-8
            return new TextEncoder().encode(input);
        }
        // fall back to trying to construct from iterable
        try {
            return new Uint8Array(input);
        } catch (e) {
            return new Uint8Array();
        }
    }

    sendSXRPC(msg, callback) {
        // Add a unique transaction ID to the message
        if (!msg.t) {
            msg.t = this._generateTransactionId();
        }

        // Encrypt args for the verified peer
        if (this.peerId && msg.a && !msg.encrypted && typeof this.encrypt === 'function') {
            // Encrypt the args for the peer, preserving sender ID outside encrypted payload
            const peerPublicKey = this._toUint8Array(this.peerId);
            const encrypted = this.encrypt(peerPublicKey, JSON.stringify(msg.a));
            msg.a = { 
                encrypted: true, 
                from: this.id, // Keep sender's ID in cleartext so receiver can decrypt
                ciphertext: Array.from(encrypted.ciphertext), 
                nonce: Array.from(encrypted.nonce) 
            };
            msg.encrypted = true;
        } else if (this.peerId && msg.a && !msg.encrypted && typeof this.encrypt !== 'function') {
            console.warn('[SXRPC] Encryption requested but no encrypt() implementation is available');
        }

        devlog('[SXRPC] message:send', 'Encrypted=', msg.encrypted, {
            type: msg.y,
            t: msg.t,
            from: msg?.a?.from,
            to: msg?.a?.to,
            encrypted: msg.encrypted
        });
        if (callback) {
            let timeout = setTimeout(() => {
                if (this._callbacks.has(msg.t)) {
                    this._callbacks.delete(msg.t);
                    callback(new Error('Timeout waiting for response'));
                }
            }, 5000); // 5 seconds timeout
            const wrappedCallback = (err, res) => {
                clearTimeout(timeout);
                callback(err, res);
            };
            this._callbacks.set(msg.t, wrappedCallback);
        }
        this.send(msg);
    }

    _generateTransactionId() {
        const tBytes = crypto.getRandomValues(new Uint8Array(2));
        return Array.from(tBytes).map(b => String.fromCharCode(b)).join('');
    }

    query(yld, args, callback) {
        if (!yld) {
            throw new Error('YLD is required');
        }
        const msg = { a: args, y: yld };
        devlog('[SXRPC] query', { y: yld, from: args?.from, to: args?.to });
        this.sendSXRPC(msg, callback);
    }

    find_peer(args, callback) {
        if (!args.to) throw new Error('Target ID is required');
        // devlog('[SXRPC] message:sendFindPeer', { to: args.to, hasOffer: !!args.offer });
        this.query('find_peer', { from: this.id, to: args.to, offer: args.offer }, callback);
    }

    announce(args, callback) {
        if (!args.eid) throw new Error('EID is required');
        // devlog('[SXRPC] message:sendAnnounce', { eid: args.eid });
        this.query('announce', { from: this.id, eid: args.eid }, callback);
    }

    challenge(args) {
        if (!args.to) throw new Error('Peer ID is required');
        if (!args.challenge) throw new Error('Challenge is required');

        const callback = async (err, res) => {
            if (err) {
                console.error('[SXRPC] Challenge error:', err);
                devlog('[SXRPC] challenge:responseError', { to: args.to, error: err?.message });
                return;
            }
            var isValid = false;
            // Verify challenge response 
            if (res && res.a && res.a.sig) {
                try {
                    const sigArr = this._toUint8Array(res.a.sig);
                    const pubArr = this._toUint8Array(res.a.pubkey);
                    // verifyFunction returns a Promise<boolean> — await it
                    // Make sure we pass the original challenge bytes (not the array wrapper)
                    const originalChallenge = this._toUint8Array(args.challenge);
                    isValid = await this.verifyFunction(originalChallenge, sigArr, pubArr);
                } catch (e) {
                    console.error('[SXRPC] Verification error:', e);
                    devlog('[SXRPC] challenge:verifyError', { to: args.to, error: e?.message });
                }
            }
            if (isValid) {
                console.log('[SXRPC] Challenge verified successfully for peer:', res.a.from);
                clearTimeout(this.verificationTimeout);
                this.peerId = res.a.from;
                if (this.dht?.peerSXRPC) {
                    this.dht.peerSXRPC.set(res.a.from, this);
                }
                this.emit('verified', res.a.from);
                devlog('[SXRPC] challenge:verified', { peer: res.a.from });
            } else {
                console.error('[SXRPC] Challenge verification failed');
                // disconnect from peer
                if (this.close) this.close();
                devlog('[SXRPC] challenge:failed', { to: args.to });
            }
        };

        // devlog('[SXRPC] challenge:sent', { to: args.to });
        this.query('challenge', { from: this.id, to: args.to, challenge: args.challenge }, callback);
    }

}