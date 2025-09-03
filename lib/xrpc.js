// xrpc.js

// An XRPC message is a single dictionary with two keys common to every message and additional keys depending on the type of message
// t: transaction ID (a unique identifier for the request)
// a: arguments {id: <peerId>, q: <query>, r: <response>}
// y: yield (what the caller expects to receive in response (i.e. ping, find_peer, announce, ...)

// Data can be sent over 
// WebSocket
// WebRTC
// TCP/UDP/IP


export class XRPC {
    /**
     * @param {function} send - The function to send messages over the connection
     */
    constructor(send) {
        this.send = send;
        this._callbacks = new Map();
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
            console.warn('[XRPC] No callback found for message:', data);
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
            default:
                console.warn('[XRPC] Unknown message type:', data);
        }
    }

    _handleAnnounce(data) {
        // Handle announce messages
        const { id, infoHash } = data.a;
        if (!id || !infoHash) {
            console.error('[XRPC] Invalid announce message:', data);
            return;
        }
        console.log(`[XRPC] Announce from ${id}: ${infoHash}`, data);
    }

    _handleFindPeer(data) {
        const { id } = data.a;
        if (!id) {
            console.error('[XRPC] Invalid find_peer message:', data);
            return;
        }
        console.log(`[XRPC] Find peer request from ${id}`);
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
        const msg = { a: args, y: yld };
        this.sendXRPC(msg, callback);
    }

    find_peer(args, callback) {
        if (!args.id) {
            throw new Error('Peer ID is required');
        }
        if (!args.peerId) {
            throw new Error('Peer ID is required');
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

}