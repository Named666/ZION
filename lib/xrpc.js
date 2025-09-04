// xrpc.js

// An XRPC message is a single dictionary with two keys common to every message and additional keys depending on the type of message
// t: transaction ID (a unique identifier for the request)
// a: arguments {id: <peerId>, q: <query>, r: <response>}
// y: yield (what the caller expects to receive in response (i.e. ping, find_peer, announce, ...)

// Data can be sent over 
// WebSocket
// WebRTC
// TCP/UDP/IP

import { EventEmitter } from 'events';

export class XRPC extends EventEmitter {
    /**
     * @param {function} send - The function to send messages over the connection
     * @param {DHT} dht - The DHT instance containing id, publicKey, signFunction, verifyFunction, infoHashes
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
        this.infoHashes = dht.infoHashes;      // Store infoHashes map
        this._callbacks = new Map();
        this.verificationTimeout = setTimeout(() => {
            if (!this.close) {
                console.log('[XRPC] Verification timeout, closing connection');
                this.close();
            }
        }, 10000); // 10 seconds timeout
    }

    _handleMessage(data) {
        // Handle incoming XRPC messages
        if (typeof data === 'string') {
            data = JSON.parse(data);
        }
        if (!data || typeof data !== 'object' || !data.y) {
            console.error('[XRPC] Invalid message format:', data);
            return;
        }

        if (data.t && this._callbacks.has(data.t)) {
            const callback = this._callbacks.get(data.t);
            callback(null, data);
            this._callbacks.delete(data.t);
            return;
        } else {
            console.warn('[XRPC] No callback found for message:', data.t, data.y);
        }

        switch (data.y) {
            case 'ping':
                this.sendXRPC({ t: data.t, a: { }, y: 'pong' });
                break;
            case 'find_peer':
                this._handleFindPeer(data);
                break;
            case 'announce':
                this._handleAnnounce(data);
                break;
            case 'challenge':
                this._handleChallenge(data);
                break;
            default:
                console.warn('[XRPC] Unknown message type:', data);
        }
    }

    _handleChallenge(data) {
        const { id, challenge: challengeArray } = data.a;
        if (!id || !challengeArray) {
            console.error('[XRPC] Invalid challenge message:', data);
            return;
        }
        const challenge = this._toUint8Array(challengeArray);

        this.signFunction(challenge).then(sig => {
            // send signature and pubkey as plain arrays for JSON serialization
            this.sendXRPC({ t: data.t, a: { id, sig: Array.from(sig), pubkey: Array.from(this.publicKey) }, y: 'signed' });
        });
    }

    async _handleAnnounce(data) {
        // Handle announce messages
        const { id, infoHash } = data.a;
        if (!id || !infoHash) {
            console.error('[XRPC] Invalid announce message:', data);
            return;
        }
        
        // If id and infoHash are the same, it's a self-announce.
        if (id === infoHash) {
            // We need to send a challenge to this peer
            const random = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => ('0' + b.toString(16)).slice(-2)).join('');
            // Create a Uint8Array challenge and send it as a plain number array for JSON transport
            const challenge = new TextEncoder().encode(random);
            // Debug
            try { console.log('[XRPC DEBUG] _handleAnnounce - challenge sent (hex):', Buffer.from(challenge).toString('hex')); } catch (e) {}
            // send challenge as Array so JSON.stringify keeps it as numbers
            this.challenge({ id, challenge: Array.from(challenge) });
        } else {
            // It's an announce for a torrent, add to infoHashes
            if (!this.infoHashes.has(infoHash)) {
                this.infoHashes.set(infoHash, new Set());
            }
            this.infoHashes.get(infoHash).add(id);
            console.log(`[XRPC] Peer ${id} announced for infoHash ${infoHash}`);
        }
    }

    _handleFindPeer(data) {
        const { id } = data.a;
        if (!id) {
            console.error('[XRPC] Invalid find_peer message:', data);
            return;
        }
        console.log(`[XRPC] Find peer request from ${id}`);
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

    sendXRPC(msg, callback) {
        // Add a unique transaction ID to the message
        if (!msg.t) {
            msg.t = this._generateTransactionId();
        }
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
        this.sendXRPC(msg, callback);
    }

    find_peer(args, callback) {
        if (!args.id) {
            throw new Error('Requesting ID is required');
        }
        if (!args.peerId) {
            throw new Error('Target ID is required');
        }
        if (!args.offer) {
            throw new Error('Offer is required');
        }
        this.query('find_peer', args, callback);
    }

    announce(args, callback) {
        if (!args.id) {
            throw new Error('Peer ID is required');
        }
        if (!args.infoHash) {
            throw new Error('Info hash is required');
        }
        this.query('announce', args, callback);
    }

    challenge(args) {
        if (!args.id) {
            throw new Error('Peer ID is required');
        }
        if (!args.challenge) {
            throw new Error('Challenge is required');
        }

        const callback = async (err, res) => {
            if (err) {
                console.error('[XRPC] Challenge error:', err);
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
                    console.error('[XRPC] Verification error:', e);
                }
            }
            if (isValid) {
                console.log('[XRPC] Challenge verified successfully for peer:', res.a.id);
                clearTimeout(this.verificationTimeout);
                this.emit('verified', res.a.id);
            } else {
                console.error('[XRPC] Challenge verification failed');
            }
        };

        this.query('challenge', args, callback);
    }

}