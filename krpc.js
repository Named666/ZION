// krpc.js
// Handles KRPC message processing for DHT nodes

import { bencode } from './utils.js';

export class KRPC {
    /**
     * @param {DHT} dht - Reference to the parent DHT instance
     */
    constructor(dht) {
        this.dht = dht;
        this._krpcCallbacks = new Map();
    }

    sendKRPC(toNodeId, msg) {
        const bmsg = bencode(msg);
        const binStr = String.fromCharCode.apply(null, bmsg);
        this.dht.webrtc.sendMessage(toNodeId, binStr);
    }

    broadcastKRPC(msg) {
        const bmsg = bencode(msg);
        const binStr = String.fromCharCode.apply(null, bmsg);
        this.dht.webrtc.broadcastMessage(binStr);
    }

    handleKRPC(fromNodeId, msg) {
        const m = msg;
        if (!m || !m.y) return;
        if (m.y === 'q') {
            switch (m.q) {
                case 'ping':
                    this._krpcPing(fromNodeId, m);
                    break;
                case 'find_node':
                    this._krpcFindNode(fromNodeId, m);
                    break;
                case 'get_peers':
                    this._krpcGetPeers(fromNodeId, m);
                    break;
                case 'announce_peer':
                    this._krpcAnnouncePeer(fromNodeId, m);
                    break;
                case 'relay_offer':
                    this._krpcRelayOffer(fromNodeId, m);
                    break;
                case 'relay_answer':
                    this._krpcRelayAnswer(fromNodeId, m);
                    break;
                case 'relay_candidate':
                    this._krpcRelayCandidate(fromNodeId, m);
                    break;
            }
        } else if (m.y === 'r' || m.y === 'e') {
            if (m.t && this._krpcCallbacks.has(m.t)) {
                const cb = this._krpcCallbacks.get(m.t);
                this._krpcCallbacks.delete(m.t);
                cb(m);
            }
        }
    }

    // Relay offer to target peer
    _krpcRelayOffer(fromNodeId, msg) {
        const { target, offer } = msg.a || {};
        if (!target || !offer) return;
        // Forward to target peer if connected
        this.dht.sendMessage(target, {
            type: 'relay_offer',
            from: fromNodeId,
            offer
        });
        // Optionally, send ack to sender
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId, relayed: true }
        });
    }

    // Relay answer to target peer
    _krpcRelayAnswer(fromNodeId, msg) {
        const { target, answer } = msg.a || {};
        if (!target || !answer) return;
        this.dht.sendMessage(target, {
            type: 'relay_answer',
            from: fromNodeId,
            answer
        });
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId, relayed: true }
        });
    }

    // Relay ICE candidate to target peer
    _krpcRelayCandidate(fromNodeId, msg) {
        const { target, candidate } = msg.a || {};
        if (!target || !candidate) return;
        this.dht.sendMessage(target, {
            type: 'relay_candidate',
            from: fromNodeId,
            candidate
        });
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId, relayed: true }
        });
    }

    _krpcPing(fromNodeId, msg) {
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId }
        });
    }

    _krpcFindNode(fromNodeId, msg) {
        const target = msg.a && msg.a.target;
        const closest = this.dht.getParallelHops(target, 8);
        const nodes = closest.map(p => ({
            id: p.nodeId,
            signaling: p.signalingInfo || null
        }));
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId, nodes }
        });
    }

    _krpcGetPeers(fromNodeId, msg) {
        const info_hash = msg.a && msg.a.info_hash;
        let values = [];
        if (this.dht.infoHashPeers.has(info_hash)) {
            values = Array.from(this.dht.infoHashPeers.get(info_hash)).map(p => ({
                id: p.nodeId,
                signaling: p.signalingInfo || null
            }));
        }
        if (values.length > 0) {
            this.sendKRPC(fromNodeId, {
                t: msg.t,
                y: 'r',
                r: { id: this.dht.nodeId, values }
            });
        } else {
            const nodes = this.dht.getParallelHops(info_hash, 8).map(p => ({
                id: p.nodeId,
                signaling: p.signalingInfo || null
            }));
            this.sendKRPC(fromNodeId, {
                t: msg.t,
                y: 'r',
                r: { id: this.dht.nodeId, nodes }
            });
        }
    }

    _krpcAnnounce(fromNodeId, msg) {
        const info_hash = msg.a && msg.a.info_hash;
        const peer = msg.a && msg.a.peer;
        if (!info_hash || !peer) return;
        if (!this.dht.infoHashPeers.has(info_hash)) this.dht.infoHashPeers.set(info_hash, new Set());
        this.dht.infoHashPeers.get(info_hash).add(peer);
        this.dht.addPeer(peer);
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId }
        });
    }

    krpcQuery(toNodeId, q, args, onResponse, timeoutMs = 10000) {
        const tBytes = window.crypto.getRandomValues(new Uint8Array(2));
        const t = Array.from(tBytes).map(b => String.fromCharCode(b)).join("");
        const msg = { t, y: 'q', q, a: args };
        if (onResponse) {
            // Wrap callback to clear timeout
            let timeoutId = setTimeout(() => {
                if (this._krpcCallbacks.has(t)) {
                    this._krpcCallbacks.delete(t);
                    onResponse({ error: 'KRPC timeout', t });
                }
            }, timeoutMs);
            const wrappedCb = (resp) => {
                clearTimeout(timeoutId);
                onResponse(resp);
            };
            this._krpcCallbacks.set(t, wrappedCb);
        }
        this.sendKRPC(toNodeId, msg);
        return t;
    }
}
