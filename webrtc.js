// webrtc.js
import { toBase64Url, fromBase64Url, devlog } from './utils.js';
import { nip19 } from './tools.js';

function normKey(k) {
    if (!k || typeof k !== 'string') return k;
    if (k.startsWith('npub1')) {
        try { return nip19.decode(k).data; } catch { return k; }
    }
    return k;
}

export class WebRTCManager {
    constructor(npub, onDataChannel, onConnectionStateChange, opts = {}) {
        this.npub = npub;
        // ICE configuration: STUN by default, TURN optional (recommended for
        // NAT-rebinding resilience — without TURN a lost direct path is
        // terminal because ICE has no relay candidate to fall back on).
        this.iceServers = (opts.iceServers && opts.iceServers.length)
            ? opts.iceServers
            : [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' },
                { urls: 'stun:stun2.l.google.com:19302' },
                { urls: 'stun:stun3.l.google.com:19302' },
                { urls: 'stun:stun4.l.google.com:19302' }
            ];
        this.iceCandidatePoolSize = opts.iceCandidatePoolSize ?? 10;
        this.activeConnections = new Map(); // hex pubkey => RTCPeerConnection
        this.dataChannels = new Map(); // hex pubkey => Map<label, RTCDataChannel>
        this.pendingCandidates = new Map(); // hex pubkey => RTCIceCandidateInit[] (buffered before pc exists)
        if (typeof onDataChannel === 'function') {
            this.onDataChannel = onDataChannel;
        } else if (onDataChannel && typeof onDataChannel === 'object') {
            this.onDataChannel = onDataChannel.onDataChannel;
            this.onConnectionStateChange = onDataChannel.onConnectionStateChange;
        }
        if (onConnectionStateChange) {
            this.onConnectionStateChange = onConnectionStateChange;
        }
    }

    async createDataChannelForPeer(to_npub, label = 'nostr') {
        to_npub = normKey(to_npub);
        const pc = this.activeConnections.get(to_npub);
        if (!pc) {
            console.error('[WebRTC] No active connection found for peer', to_npub);
            return null;
        }

        let labelMap = this.dataChannels.get(to_npub);
        if (!labelMap) {
            labelMap = new Map();
            this.dataChannels.set(to_npub, labelMap);
        }
        if (labelMap.has(label)) {
            console.warn(`[WebRTC] Data channel with label '${label}' already exists for peer`, to_npub);
            return labelMap.get(label);
        }

        const dc = pc.createDataChannel(label);
        labelMap.set(label, dc);
        this._setupConnectionEvents(to_npub, pc, dc, label);
        return dc;
    }

    async createOfferBundle(label = 'nostr', onCandidate) {
        const pc = new RTCPeerConnection({
            iceServers: this.iceServers,
            iceCandidatePoolSize: this.iceCandidatePoolSize
        });
        const dc = pc.createDataChannel(label);
        const tempKey = '__pending_offer__';
        const candidates = [];
        devlog('[WebRTC] createOfferBundle: created pc', pc.__id = 'pc-' + Math.random().toString(36).slice(2, 8), 'label:', label);

        pc.onicecandidate = (event) => {
            if (event.candidate) {
                if (onCandidate) onCandidate(event.candidate.toJSON());
                else candidates.push(event.candidate);
                devlog('[WebRTC] ICE candidate gathered (offer side):', event.candidate.candidate?.slice(0, 60));
            }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (!onCandidate) await this._waitForIce(pc);

        this._storeConnection(tempKey, pc, dc, label);

        return {
            from: this.npub,
            signal: toBase64Url(JSON.stringify(pc.localDescription)),
            candidates: candidates.map((c) => c.toJSON()),
            bool: true,
            label,
            pc,
            dc
        };
    }

    async receiveAnswer(from_npub, answerBundle) {
        from_npub = normKey(from_npub);

        // Redundant-handshake guard: if this peer is ALREADY connected on an
        // open channel, applying a second answer would clobber the live pc
        // (setRemoteDescription on a connected transport) and can push the
        // competing ICE agent to 'failed'. Ignore redundant answers.
        const existingPc = this.activeConnections.get(from_npub);
        if (existingPc && existingPc.connectionState === 'connected' && !existingPc.__stale) {
            const lm = this.dataChannels.get(from_npub);
            let hasOpenDc = false;
            if (lm) for (const d of lm.values()) if (d.readyState === 'open') { hasOpenDc = true; break; }
            if (hasOpenDc) {
                devlog('[WebRTC] receiveAnswer: ignoring redundant answer from', from_npub?.slice?.(0, 8), '- already connected');
                return true;
            }
        }

        let signal;
        let candidates;
        let label;

        if (typeof answerBundle === 'string') {
            signal = answerBundle;
            candidates = [];
            label = 'nostr';
        } else {
            signal = answerBundle?.signal;
            candidates = answerBundle?.candidates || [];
            label = answerBundle?.label || 'nostr';
        }

        let pc = this.activeConnections.get(from_npub);
        if (!pc) {
            pc = this.activeConnections.get('__pending_offer__');
            if (pc) {
                devlog('[WebRTC] receiveAnswer: relocating __pending_offer__ pc to', from_npub);
                this.activeConnections.delete('__pending_offer__');
                this.activeConnections.set(from_npub, pc);
                pc.npub = from_npub;

                const pendingLabelMap = this.dataChannels.get('__pending_offer__');
                if (pendingLabelMap && pendingLabelMap.has(label)) {
                    const dc = pendingLabelMap.get(label);
                    pendingLabelMap.delete(label);
                    if (pendingLabelMap.size === 0) {
                        this.dataChannels.delete('__pending_offer__');
                    }
                    let labelMap = this.dataChannels.get(from_npub);
                    if (!labelMap) {
                        labelMap = new Map();
                        this.dataChannels.set(from_npub, labelMap);
                    }
                    labelMap.set(label, dc);
                    dc.npub = from_npub;
                    dc.onopen = null;
                    if (dc.readyState === 'open' && this.onDataChannel) {
                        this.onDataChannel(from_npub, dc, label);
                    } else if (this.onDataChannel) {
                        dc.onopen = () => this.onDataChannel(from_npub, dc, label);
                    }
                    this._setupConnectionEvents(from_npub, pc, dc, label);
                } else {
                    this._setupConnectionEvents(from_npub, pc, null, label);
                }
            }
        } else {
            // pc already registered under this peer (responder pre-registered its
            // offer-side pc/dc under the requester key). Make sure datachannel
            // events are armed so onDataChannel fires when the dc opens.
            const labelMap = this.dataChannels.get(from_npub);
            const dc = labelMap ? labelMap.get(label) : null;
            devlog('[WebRTC] receiveAnswer: found existing pc for', from_npub, 'dc:', dc ? dc.readyState : 'none');
            if (dc && this.onDataChannel) {
                if (dc.readyState === 'open') {
                    if (!dc._onDataChannelCalled) {
                        dc._onDataChannelCalled = true;
                        this.onDataChannel(from_npub, dc, label);
                    }
                } else if (!dc.onopen) {
                    dc.onopen = () => {
                        if (!dc._onDataChannelCalled) {
                            dc._onDataChannelCalled = true;
                            this.onDataChannel(from_npub, dc, label);
                        }
                    };
                }
            }
            this._setupConnectionEvents(from_npub, pc, dc, label);
        }

        if (!pc) {
            console.error('[WebRTC] Connection not found for peer', from_npub);
            throw new Error('Connection not found for peer ' + from_npub);
        }

        let answerObj;
        try {
            answerObj = typeof signal === 'object' ? signal : JSON.parse(fromBase64Url(signal));
        } catch (e) {
            try {
                answerObj = JSON.parse(signal);
            } catch (e2) {
                console.error('[WebRTC] Failed to parse answer signal', signal, e);
                throw e;
            }
        }
        const answer = new RTCSessionDescription(answerObj);

        await pc.setRemoteDescription(answer);
        await this._flushPendingCandidates(from_npub);
        for (const c of candidates) {
            if (c && c.candidate) {
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(c));
                } catch (e) {
                    console.warn('[WebRTC] addIceCandidate failed', c, e);
                }
            }
        }
        return new Promise((resolve) => {
            if (pc.connectionState === 'connected') {
                devlog('[WebRTC] Connection already connected for', from_npub);
                resolve(true);
                return;
            }
            const onStateChange = () => {
                if (pc.connectionState === 'connected') {
                    pc.removeEventListener('connectionstatechange', onStateChange);
                    if (this.onConnectionStateChange) {
                        this.onConnectionStateChange(from_npub, pc.connectionState);
                    }
                    resolve(true);
                } else if (["disconnected","failed","closed"].includes(pc.connectionState)) {
                    pc.removeEventListener('connectionstatechange', onStateChange);
                    console.warn('[WebRTC] Connection failed/closed/disconnected for', pc.npub || from_npub, pc.connectionState);
                    resolve(false);
                }
            };
            pc.addEventListener('connectionstatechange', onStateChange);
        });
    }

    async respondToOffer(offerBundle, onCandidate) {
        const {
            from,
            id,
            signal,
            candidates: offerCandidates = [],
            label = 'nostr'
        } = offerBundle || {};
        const from_npub = normKey(from || id);
        if (!from_npub) {
            console.error('[WebRTC] Offer bundle missing peer identifier', offerBundle);
            throw new Error('Offer bundle missing peer identifier');
        }

        const pc = new RTCPeerConnection({
            iceServers: this.iceServers,
            iceCandidatePoolSize: this.iceCandidatePoolSize
        });
        pc.npub = from_npub;
        const answerCandidates = [];

        pc.ondatachannel = (event) => {
            const dc = event.channel;
            dc.npub = from_npub;
            let labelMap = this.dataChannels.get(from_npub);
            if (!labelMap) {
                labelMap = new Map();
                this.dataChannels.set(from_npub, labelMap);
            }
            labelMap.set(dc.label, dc);
            if (this.onDataChannel) this.onDataChannel(from_npub, dc, dc.label);
            this._setupConnectionEvents(from_npub, pc, dc, dc.label);
        };
        this._setupConnectionEvents(from_npub, pc, null, label);
        // Store the pc immediately so trickle 21605 candidates arriving while
        // we await setRemoteDescription/createAnswer are buffered against the
        // right key instead of being dropped.
        this._storeConnection(from_npub, pc, null, label);
        pc.onicecandidate = (event) => {
            if (!event.candidate) return;
            if (onCandidate) onCandidate(event.candidate.toJSON());
            else answerCandidates.push(event.candidate);
        };
        let offerObj;
        try {
            offerObj = typeof signal === 'object' ? signal : JSON.parse(fromBase64Url(signal));
        } catch (e) {
            try {
                offerObj = JSON.parse(signal);
            } catch (e2) {
                console.error('[WebRTC] Failed to parse offer signal', signal, e);
                throw e;
            }
        }
        const offer = new RTCSessionDescription(offerObj);
        await pc.setRemoteDescription(offer);
        await this._flushPendingCandidates(from_npub);
        for (const c of offerCandidates) {
            if (c && c.candidate) {
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(c));   
                } catch (e) {
                    console.error('[WebRTC] addIceCandidate failed', c, e);
                }
            }
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (!onCandidate) await this._waitForIce(pc);
        // pc already stored above (pre-remote-description) so early trickle
        // candidates are not lost; re-store to flush anything buffered since.
        this._storeConnection(from_npub, pc, null, label);
        return {
            from: this.npub,
            signal: toBase64Url(JSON.stringify(pc.localDescription)),
            candidates: answerCandidates.map(c => c.toJSON()),
            bool: false,
            label
        };
    }

    sendMessage(to_npub, message, label = 'nostr') {
        to_npub = normKey(to_npub);
        const labelMap = this.dataChannels.get(to_npub);
        if (labelMap) {
            const dc = labelMap.get(label);
            if (dc && dc.readyState === 'open') {
                dc.send(JSON.stringify(message));
            }
        }
    }

    broadcast(message, label = 'nostr') {
        for (const [id, labelMap] of this.dataChannels.entries()) {
            if (labelMap instanceof Map) {
                if (label) {
                    const dc = labelMap.get(label);
                    if (dc && dc.readyState === 'open') {
                        dc.send(JSON.stringify(message));
                    }
                } else {
                    for (const dc of labelMap.values()) {
                        if (dc.readyState === 'open') {
                            dc.send(JSON.stringify(message));
                        }
                    }
                }
            }
        }
    }

    _storeConnection(npub, pc, dc = null, label = 'nostr') {
        npub = normKey(npub);
        // If a different (stale) pc already occupies this key, close it so it
        // cannot later fire onconnectionstatechange('failed'/'disconnected')
        // and tear down the fresh connection that just replaced it.
        const prevPc = this.activeConnections.get(npub);
        if (prevPc && prevPc !== pc && !prevPc.__stale) {
            prevPc.__stale = true;
            devlog('[WebRTC] _storeConnection: closing stale pc for', npub?.slice?.(0, 8));
            try { prevPc.close(); } catch {}
        }
        this.activeConnections.set(npub, pc);
        if (dc) {
            let labelMap = this.dataChannels.get(npub);
            if (!labelMap) {
                labelMap = new Map();
                this.dataChannels.set(npub, labelMap);
            }
            labelMap.set(label, dc);
        }
        // Flush any trickle candidates that arrived before the pc existed.
        this._flushPendingCandidates(npub).catch(() => {});
    }

    _setupConnectionEvents(npub, pc, dc = null, label = 'nostr') {
        npub = normKey(npub);
        pc.onconnectionstatechange = () => {
            // Stale (replaced) connections must never tear down the shared
            // peer state - a newer pc may already be active under this key.
            if (pc.__stale) return;
            if (["disconnected", "failed", "closed"].includes(pc.connectionState)) {
                // ICE 'disconnected' is frequently transient (network blip,
                // NAT rebinding) and recovers on its own. Give it a grace
                // period before tearing the transport down; only an explicit
                // 'failed' or 'closed' (or a timeout) is terminal here.
                if (pc.connectionState === 'disconnected') {
                    if (pc.__disconnectTimer) return; // already counting down
                    devlog('[WebRTC] disconnected (grace period started) for', pc.npub || npub);
                    pc.__disconnectTimer = setTimeout(() => {
                        pc.__disconnectTimer = null;
                        if (pc.__stale) return;
                        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
                            this._teardownConnection(npub, pc, dc, label, pc.connectionState);
                            this.onConnectionStateChange?.(npub, pc.connectionState);
                        }
                    }, 2000);
                    return;
                }
                if (pc.__disconnectTimer) {
                    clearTimeout(pc.__disconnectTimer);
                    pc.__disconnectTimer = null;
                }
                this._teardownConnection(npub, pc, dc, label, pc.connectionState);
            } else {
                // Recovered from a transient disconnect - cancel the teardown.
                if (pc.__disconnectTimer) {
                    clearTimeout(pc.__disconnectTimer);
                    pc.__disconnectTimer = null;
                    devlog('[WebRTC] recovered from disconnected state for', pc.npub || npub);
                }
                devlog('[WebRTC] Connection state change:', pc.npub || npub, pc.connectionState, pc);
            }
            if (this.onConnectionStateChange) {
                this.onConnectionStateChange(npub, pc.connectionState);
            }
        };
        if (dc && this.onDataChannel) {
            if (dc.readyState === 'open') {
                this.onDataChannel(npub, dc, label);
            } else {
                dc.onopen = () => {
                    if (!dc._onDataChannelCalled) {
                        dc._onDataChannelCalled = true;
                        this.onDataChannel(npub, dc, label);
                    }
                };
            }
            dc.onclose = () => {
                if (pc.__stale || this.dataChannels.get(npub)?.get(label) !== dc) return;
                devlog('[WebRTC] DataChannel closed for', npub, label);
                const labelMap = this.dataChannels.get(npub);
                if (labelMap) {
                    labelMap.delete(label);
                    if (labelMap.size === 0) {
                        this.dataChannels.delete(npub);
                    }
                }
                if (this.onConnectionStateChange) this.onConnectionStateChange(npub, 'disconnected');
            };
            dc.onerror = (error) => {
                if (pc.__stale || this.dataChannels.get(npub)?.get(label) !== dc) return;
                console.error('[WebRTC] DataChannel error for', npub, label, error);
                const labelMap = this.dataChannels.get(npub);
                if (labelMap) {
                    labelMap.delete(label);
                    if (labelMap.size === 0) {
                        this.dataChannels.delete(npub);
                    }
                }
                if (this.onConnectionStateChange) this.onConnectionStateChange(npub, 'failed');
            };
        }
    }

    /**
     * Centralized teardown for a connection. Only runs when `pc` is still the
     * registered pc for `npub` (stale pcs never reach this).
     */
    _teardownConnection(npub, pc, dc = null, label = 'nostr', state = 'closed') {
        npub = normKey(npub);
        console.warn('[WebRTC] Connection', state, 'for', pc.npub || npub);
        // Only remove shared maps if this pc is still the registered one.
        if (this.activeConnections.get(npub) === pc) {
            this.activeConnections.delete(npub);
        }
        const labelMap = this.dataChannels.get(npub);
        if (labelMap) {
            if (dc) labelMap.delete(label);
            else labelMap.clear();
            if (labelMap.size === 0) this.dataChannels.delete(npub);
        }
        if (dc && dc.readyState !== 'closed') {
            try { dc.close(); } catch {}
        }
    }

    /**
     * Add a trickle ICE candidate for a peer. Candidates arriving before the
     * RTCPeerConnection exists (glare / out-of-order 21605 vs 21603) are
     * buffered and flushed once the pc is stored.
     * @param {string} npub - The peer ID
     * @param {RTCIceCandidateInit} candidate - The ICE candidate to add
     * @returns {Promise<boolean>} - Whether the candidate was added successfully
     */
    async addCandidate(npub, candidate) {
        npub = normKey(npub);
        if (!candidate || !candidate.candidate) {
            devlog('[WebRTC] addCandidate: Invalid candidate', candidate);
            return false;
        }
        const pc = this.activeConnections.get(npub);
        if (!pc?.remoteDescription) {
            let buf = this.pendingCandidates.get(npub);
            if (!buf) { buf = []; this.pendingCandidates.set(npub, buf); }
            if (buf.length < 50) buf.push(candidate);
            devlog('[WebRTC] addCandidate: No connection yet for', npub?.slice?.(0, 8), '- buffered (', buf.length, ')');
            return true;
        }
        try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
            devlog('[WebRTC] addCandidate: Added candidate for', npub?.slice?.(0, 8));
            return true;
        } catch (err) {
            console.warn('[WebRTC] addCandidate failed for', npub?.slice?.(0, 8), err);
            return false;
        }
    }

    /** Flush candidates buffered before the pc existed. Called after _storeConnection. */
    async _flushPendingCandidates(npub) {
        npub = normKey(npub);
        const buf = this.pendingCandidates.get(npub);
        if (!buf || !buf.length) return;
        this.pendingCandidates.delete(npub);
        const pc = this.activeConnections.get(npub);
        if (!pc?.remoteDescription) {
            // Signaling can deliver candidates before the remote description.
            this.pendingCandidates.set(npub, buf);
            return;
        }
        devlog('[WebRTC] Flushing', buf.length, 'buffered candidates for', npub?.slice?.(0, 8));
        for (const c of buf) {
            try { await pc.addIceCandidate(new RTCIceCandidate(c)); }
            catch (e) { /* ignore individual failures */ }
        }
    }


    async _waitForIce(pc, timeoutMs = 5000) {
        return new Promise(resolve => {
            if (pc.iceGatheringState === 'complete') return resolve();
            
            const timeoutId = setTimeout(() => {
                devlog('[WebRTC] ICE gathering timeout, proceeding with available candidates');
                resolve();
            }, timeoutMs);
            
            const onGatheringStateChange = () => {
                if (pc.iceGatheringState === 'complete') {
                    clearTimeout(timeoutId);
                    pc.removeEventListener('icegatheringstatechange', onGatheringStateChange);
                    resolve();
                }
            };
            pc.addEventListener('icegatheringstatechange', onGatheringStateChange);
        });
    }
}
