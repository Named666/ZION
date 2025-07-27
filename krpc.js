// krpc.js
// Handles KRPC message processing for DHT nodes



export class KRPC {
    /**
     * @param {DHT} dht - Reference to the parent DHT instance
     */
    constructor(dht) {
        this.dht = dht;
        this._krpcCallbacks = new Map();
    }

    sendKRPC(toNodeId, msg) {
        this.dht.webrtc.sendMessage(toNodeId, msg);
    }

    broadcastKRPC(msg) {
        this.dht.webrtc.broadcastMessage(msg);
    }

    handleKRPC(fromNodeId, msg) {
        // Robust KRPC handler: parse, validate, and handle all edge cases
        if (typeof msg === 'string') {
            try {
                msg = JSON.parse(msg);
            } catch (e) {
                console.error('[KRPC] Failed to parse message:', e, msg);
                return;
            }
        }
        const m = msg;
        if (!m || !m.y) return;
        // Defensive: ignore messages from self
        if (fromNodeId === this.dht.nodeId) return;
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
                case 'offer_request':
                    this._krpcOfferRequest(fromNodeId, m);
                    break;
                case 'relay_offer':
                    this._krpcRelayOffer(fromNodeId, m);
                    break;
                case 'answer_request':
                    this._krpcAnswerRequest(fromNodeId, m);
                    break;
                case 'relay_answer':
                    this._krpcRelayAnswer(fromNodeId, m);
                    break;
                case 'relay_candidate':
                    this._krpcRelayCandidate(fromNodeId, m);
                    break;
                default:
                    console.warn('[KRPC] Unknown query type:', m.q);
            }
        } else if (m.y === 'r' || m.y === 'e') {
            if (m.t && this._krpcCallbacks.has(m.t)) {
                const cb = this._krpcCallbacks.get(m.t);
                this._krpcCallbacks.delete(m.t);
                cb(m);
            }
        }
    }

    // Answer a request to this node for an offer to a third peer
    async _krpcOfferRequest(fromNodeId, msg) {
        // validate input, handle errors, retry if needed
        try {
            console.log('[KRPC] Offer request from:', fromNodeId);
            const { info_hash, target } = msg.a || {};
            if (!target) {
                console.warn('[KRPC] Offer request missing target:', msg);
                return;
            }
            // Prevent duplicate offers to same peer in short time
            if (!this._recentOffers) this._recentOffers = new Map();
            const key = `${fromNodeId}:${target}`;
            const now = Date.now();
            if (this._recentOffers.has(key) && now - this._recentOffers.get(key) < 5000) {
                console.log('[KRPC] Skipping duplicate offer request to', key);
                return;
            }
            this._recentOffers.set(key, now);
            // Create an offer bundle
            const offer = await this.dht.createOfferBundle();
            this.sendKRPC(fromNodeId, {
                t: msg.t,
                y: 'q',
                q: 'relay_offer',
                a: { target, offer }
            });
        } catch (e) {
            console.error('[KRPC] Error in _krpcOfferRequest:', e);
        }
    }

    async _krpcRelayOffer(fromNodeId, msg) {
        // validate, handle missing/duplicate, retry
        try {
            const { target, offer } = msg.a || {};
            if (!target || !offer) {
                console.warn('[KRPC] relay_offer missing target or offer:', msg);
                return;
            }
            // Prevent duplicate relay to same peer in short time
            if (!this._recentRelays) this._recentRelays = new Map();
            const key = `${fromNodeId}:${target}`;
            const now = Date.now();
            if (this._recentRelays.has(key) && now - this._recentRelays.get(key) < 5000) {
                console.log('[KRPC] Skipping duplicate relay_offer to', key);
                return;
            }
            this._recentRelays.set(key, now);
            // Forward to target peer if connected
            await this.sendKRPC(target, {
                t: msg.t,
                y: 'q',
                q: 'answer_request',
                a: { receiver: fromNodeId, offer }
            });
        } catch (e) {
            console.error('[KRPC] Error in _krpcRelayOffer:', e);
        }
    }

    // Answer an offer request from a peer
    async _krpcAnswerRequest(fromNodeId, msg) {
        // validate, handle errors, retry
        try {
            const { receiver, offer } = msg.a || {};
            if (!receiver || !offer) {
                console.warn('[KRPC] answer_request missing receiver or offer:', msg);
                return;
            }
            const target = offer.id;
            if (!target) {
                console.warn('[KRPC] answer_request offer missing id:', offer);
                return;
            }
            // Prevent duplicate answers to same peer in short time
            if (!this._recentAnswers) this._recentAnswers = new Map();
            const key = `${fromNodeId}:${target}`;
            const now = Date.now();
            if (this._recentAnswers.has(key) && now - this._recentAnswers.get(key) < 5000) {
                console.log('[KRPC] Skipping duplicate answer_request to', key);
                return;
            }
            this._recentAnswers.set(key, now);
            // Create an answer bundle
            const answer = await this.dht.webrtc.respondToOffer(offer);
            this.sendKRPC(fromNodeId, {
                t: msg.t,
                y: 'q',
                q: 'relay_answer',
                a: { target, answer }
            });
        } catch (e) {
            console.error('[KRPC] Error in _krpcAnswerRequest:', e);
        }
    }

    // Relay answer to target peer
    _krpcRelayAnswer(fromNodeId, msg) {
        // validate, handle errors, retry
        try {
            const { target, answer } = msg.a || {};
            if (!target || !answer) {
                console.warn('[KRPC] relay_answer missing target or answer:', msg);
                return;
            }
            // Prevent duplicate relay to same peer in short time
            if (!this._recentRelayAnswers) this._recentRelayAnswers = new Map();
            const key = `${fromNodeId}:${target}`;
            const now = Date.now();
            if (this._recentRelayAnswers.has(key) && now - this._recentRelayAnswers.get(key) < 5000) {
                console.log('[KRPC] Skipping duplicate relay_answer to', key);
                return;
            }
            this._recentRelayAnswers.set(key, now);
            this.sendKRPC(target, {
                t: msg.t,
                y: 'q',
                q: 'relay_candidate',
                a: { target: fromNodeId, answer: answer }
            });
        } catch (e) {
            console.error('[KRPC] Error in _krpcRelayAnswer:', e);
        }
    }

    // Receive a relay candidate from a peer
    _krpcRelayCandidate(fromNodeId, msg) {
        // validate, handle errors, retry
        try {
            const { target, answer } = msg.a || {};
            if (!target || !answer) {
                console.warn('[KRPC] relay_candidate missing target or answer:', msg);
                return;
            }
            // Prevent duplicate relay to same peer in short time
            if (!this._recentRelayCandidates) this._recentRelayCandidates = new Map();
            const key = `${fromNodeId}:${target}`;
            const now = Date.now();
            if (this._recentRelayCandidates.has(key) && now - this._recentRelayCandidates.get(key) < 5000) {
                console.log('[KRPC] Skipping duplicate relay_candidate to', key);
                return;
            }
            this._recentRelayCandidates.set(key, now);
            // Begin the connection process
            this.dht.webrtc.receiveAnswer(target, answer)
                .then(() => {
                    console.log('[KRPC] Successfully relayed candidate to:', target);
                })
                .catch(err => {
                    console.error('[KRPC] Failed to relay candidate:', err);
                });
        } catch (e) {
            console.error('[KRPC] Error in _krpcRelayCandidate:', e);
        }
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
        }));
        this.sendKRPC(fromNodeId, {
            t: msg.t,
            y: 'r',
            r: { id: this.dht.nodeId, nodes }
        });
    }

    _krpcGetPeers(fromNodeId, msg) {
        // handle missing info_hash, deduplicate, retry
        try {
            const info_hash = msg.a && msg.a.info_hash;
            if (!info_hash) {
                console.warn('[KRPC] get_peers missing info_hash:', msg);
                return;
            }
            let values = [];
            if (this.dht.infoHashPeers[info_hash]) {
                values = Array.from(this.dht.infoHashPeers[info_hash]).map(id => ({ id }));
                // Exclude fromNodeId to prevent self-announcement
                values = values.filter(v => v.id !== fromNodeId);
            }
            if (values.length > 0) {
                console.log('[KRPC] Returning peers for info_hash:', info_hash);
                // Request offers from peers that share the infoHash
                values.forEach(peer => {
                    // Prevent duplicate offer requests
                    if (!this._recentGetPeersOffers) this._recentGetPeersOffers = new Map();
                    const key = `${fromNodeId}:${peer.id}`;
                    const now = Date.now();
                    if (this._recentGetPeersOffers.has(key) && now - this._recentGetPeersOffers.get(key) < 5000) {
                        return;
                    }
                    this._recentGetPeersOffers.set(key, now);
                    this.sendKRPC(peer.id, {
                        t: msg.t,
                        y: 'q',
                        q: 'offer_request',
                        a: { info_hash, target: fromNodeId }
                    });
                });
                this.sendKRPC(fromNodeId, {
                    t: msg.t,
                    y: 'r',
                    r: { id: this.dht.nodeId, values }
                });
            } else {
                console.log('[KRPC] No peers found for info_hash:', info_hash);
                const nodes = this.dht.getParallelHops(info_hash, 8).map(p => ({
                    id: p.nodeId,
                }));
                this.sendKRPC(fromNodeId, {
                    t: msg.t,
                    y: 'r',
                    r: { id: this.dht.nodeId, nodes }
                });
            }
        } catch (e) {
            console.error('[KRPC] Error in _krpcGetPeers:', e);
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
