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
import { devlog } from '../utils.js';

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
        this.close = close;                // Store close function
        this.eidRegistry = dht.activeEids;     // Reference shared eid map
        this.routingTable = dht.routingTable;  // Store routing table
        this._callbacks = new Map();
        this._relays = new Map();
        this.peerId = null;
        this.verificationTimeout = setTimeout(() => {
            if (!this.close) {
                console.log('[SXRPC] Verification timeout, closing connection');
                this.close();
            }
        }, 10000); // 10 seconds timeout
        devlog('[SXRPC] init', { local: this.id, hasSend: typeof send === 'function' });
    }

    _ensureEidRecord(eid) {
        if (!eid) {
            return null;
        }
        if (this.dht && typeof this.dht._getOrCreateEidRecord === 'function') {
            return this.dht._getOrCreateEidRecord(eid);
        }
        if (!this.eidRegistry) {
            this.eidRegistry = new Map();
        }
        if (!this.eidRegistry.has(eid)) {
            this.eidRegistry.set(eid, {
                peers: new Set(),
                local: false,
                lastAnnounced: 0
            });
        }
        const record = this.eidRegistry.get(eid);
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

        devlog('[SXRPC] message:received', {
            type: data.y,
            t: data.t,
            from: data?.a?.from,
            to: data?.a?.to,
            hasOffer: data?.a?.offer,
            hasAnswer: !!data?.a?.answer,
            hasCandidate: !!data?.a?.candidate
        });

        if (data.t && this._callbacks.has(data.t)) {
            const callback = this._callbacks.get(data.t);
            this._callbacks.delete(data.t);
            callback(null, data);
            return;
        }

        // Check for relay forwarding
        if (data.t && this._relays.has(data.t)) {
            const relay = this._relays.get(data.t);
            this._relays.delete(data.t);
            relay.send(data);
            return;
        }

        switch (data.y) {
            // WebRTC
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
            // DHT2
            case 'ping':
                this.sendSXRPC({ t: data.t, a: { from: this.id, to: data.a.from }, y: 'pong' });
                break;
            case 'find_peer':
                this._handleFindPeer(data);
                break;
            case 'get_peers':
                // Respond with known peers for the requested eid
                this._handle_GetPeers(data);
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

    get_peers(args, callback) {
        if (!args || !args.eid) throw new Error('get_peers requires {eid}');
        this.query('get_peers', { from: this.id, eid: args.eid }, callback);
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

        devlog('[SXRPC] announce:handle', { from, eid });

        if (from === eid) {
            const random = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => ('0' + b.toString(16)).slice(-2)).join('');
            const challenge = new TextEncoder().encode(random);
            try { console.log('[SXRPC DEBUG] _handleAnnounce - challenge sent (hex):', Buffer.from(challenge).toString('hex')); } catch (e) {}
            this.challenge({ to: from, challenge: Array.from(challenge) });
            return;
        }

        const record = this._ensureEidRecord(eid);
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
        const { from, to, offer, eid } = data.a;
        if (!from || !to) {
            console.error('[SXRPC] Invalid find_peer message:', data);
            return;
        }

        devlog('[SXRPC] find_peer:handle', {
            from,
            to,
            hasOffer: !!offer,
            hasEid: !!eid
        });

        if (offer) {
            // Relay the offer
            if (to === this.id) {
                devlog('[SXRPC] find_peer:offerToLocal', { from });
                this.emit('offer', { from, offer, t: data.t });
            } else {
                const targetSXRPC = this.dht.peerSXRPC.get(to);
                if (targetSXRPC) {
                    targetSXRPC.send({ t: data.t, a: { from, to, offer }, y: 'offer' });
                    this._relays.set(data.t, this);
                    devlog('[SXRPC] find_peer:offerRelayed', { from, to });
                } else {
                    this.emit('offer-relay-missing', { from, to, offer });
                    devlog('[SXRPC] find_peer:offerRelayMissing', { from, to });
                }
            }
        } else if (eid) {
            const record = this._ensureEidRecord(eid);
            const peers = record ? Array.from(record.peers).filter(pid => pid !== from) : [];
            this.send({ t: data.t, a: { from: this.id, to: from, peers, eid }, y: 'get_peers' });
            devlog('[SXRPC] find_peer:respondPeers', { eid, peerCount: peers.length, to: from });
        } else {
            // Find peer
            if (to === this.id) {
                // Send my offer back
                this.dht.wrtc.createOfferBundle().then(offerBundle => {
                    this.send({ t: data.t, a: { from: this.id, to: from, offer: offerBundle }, y: 'offer' });
                    devlog('[SXRPC] find_peer:selfOfferGenerated', {
                        to: from,
                        candidateCount: Array.isArray(offerBundle?.candidates) ? offerBundle.candidates.length : 0
                    });
                }).catch(e => {
                    console.error('[SXRPC] Failed to create offer bundle', e);
                    devlog('[SXRPC] find_peer:selfOfferError', { error: e?.message });
                });
            } else {
                // Relay find_peer
                const targetSXRPC = this.dht.peerSXRPC.get(to);
                if (targetSXRPC) {
                    targetSXRPC.send(data);
                    this._relays.set(data.t, this);
                    devlog('[SXRPC] find_peer:relayQuery', { to });
                } else {
                    // Return closest peers
                    const closestPeers = this.routingTable.findNextHop(to);
                    const peers = closestPeers.map(p => p.nodeId);
                    this.send({ t: data.t, a: { from: this.id, to: from, peers }, y: 'get_peers' });
                    devlog('[SXRPC] find_peer:closestPeers', { to, peerCount: peers.length });
                }
            }
        }
    }

    _handle_GetPeers(data) {
        const { from, eid } = data.a || {};
        if (!from || !eid) {
            console.error('[SXRPC] Invalid get_peers message:', data);
            return;
        }
        const record = this._ensureEidRecord(eid);
        const peers = record ? Array.from(record.peers).filter(pid => pid !== from) : [];
        this.send({ t: data.t, a: { from: this.id, to: from, peers }, y: 'get_peers' });
    }

    // Handlers for incoming offer/answer/candidate messages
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
        // If we have a registered peer for the originating id, relay to it, otherwise emit event
        if (to === this.id) {
            this.emit('offer', { t: data.t, from, offer });
        } else {
            const targetSXRPC = this.dht.peerSXRPC.get(to);
            if (targetSXRPC) {
                targetSXRPC.send({ t: data.t, a: { from, to, offer }, y: 'offer' });
                this._relays.set(data.t, this);
            } else {
                this.emit('offer-relay-missing', { from, to, offer });
            }
        }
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
        // Try to find a peer to deliver the answer to
        if (to === this.id) {
            this.emit('answer', { from, answer, t: data.t });
        } else {
            const targetSXRPC = this.dht.peerSXRPC.get(to);
            if (targetSXRPC) {
                targetSXRPC.send({ t: data.t, a: { from, to, answer }, y: 'answer' });
                this._relays.set(data.t, this);
            } else {
                this.emit('answer-relay-missing', { from, to, answer });
            }
        }
    }

    _handleCandidate(data) {
        const { from, to, candidate } = data.a || {};
        if (!from || !to || !candidate) {
            console.error('[SXRPC] Invalid candidate message:', data);
            return;
        }
        devlog('[SXRPC] candidate:handle', { from, to, type: candidate?.type });
        if (to === this.id) {
            this.emit('candidate', { from, candidate, t: data.t });
        } else {
            const targetSXRPC = this.dht.peerSXRPC.get(to);
            if (targetSXRPC) {
                targetSXRPC.send({ t: data.t, a: { from, to, candidate }, y: 'candidate' });
                this._relays.set(data.t, this);
            } else {
                this.emit('candidate-relay-missing', { from, to, candidate });
            }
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
        devlog('[SXRPC] message:send', {
            type: msg.y,
            t: msg.t,
            from: msg?.a?.from,
            to: msg?.a?.to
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