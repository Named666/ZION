// webrtc.js
import { toBase64Url, fromBase64Url, devlog } from './utils.js';

export class WebRTCManager {
    constructor(nodeId, onDataChannel, onConnectionStateChange) {
        this.nodeId = nodeId;
        this.activeConnections = new Map(); // nodeId => RTCPeerConnection
        this.dataChannels = new Map(); // nodeId => Map<label, RTCDataChannel>
        this.onDataChannel = onDataChannel;
        this.onConnectionStateChange = onConnectionStateChange;
    }

    async createDataChannelForPeer(toNodeId, label = 'zion') {
        const pc = this.activeConnections.get(toNodeId);
        if (!pc) {
            console.error('[WebRTC] No active connection found for peer', toNodeId);
            return null;
        }

        let labelMap = this.dataChannels.get(toNodeId);
        if (!labelMap) {
            labelMap = new Map();
            this.dataChannels.set(toNodeId, labelMap);
        }
        if (labelMap.has(label)) {
            console.warn(`[WebRTC] Data channel with label '${label}' already exists for peer`, toNodeId);
            return labelMap.get(label);
        }

        const dc = pc.createDataChannel(label);
        labelMap.set(label, dc);
        this._setupConnectionEvents(toNodeId, pc, dc, label);
        return dc;
    }

    async createOfferBundle(label = 'zion') {
        const pc = new RTCPeerConnection({
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' },
                { urls: 'stun:stun2.l.google.com:19302' },
                { urls: 'stun:stun3.l.google.com:19302' },
                { urls: 'stun:stun4.l.google.com:19302' }
            ],
            iceCandidatePoolSize: 10
        });
        const dc = pc.createDataChannel(label);
        const tempKey = '__pending_offer__';
        const candidates = [];

        pc.onicecandidate = (event) => {
            if (event.candidate) {
                candidates.push(event.candidate);
            }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this._waitForIce(pc);

        this._storeConnection(tempKey, pc, dc, label);

        return {
            from: this.nodeId,
            signal: toBase64Url(JSON.stringify(pc.localDescription)),
            candidates: candidates.map((c) => c.toJSON()),
            bool: true,
            label
        };
    }

    async receiveAnswer(fromNodeId, answerBundle) {
        let signal;
        let candidates;
        let label;

        if (typeof answerBundle === 'string') {
            signal = answerBundle;
            candidates = [];
            label = 'zion';
        } else {
            signal = answerBundle?.signal;
            candidates = answerBundle?.candidates || [];
            label = answerBundle?.label || 'zion';
        }

        let pc = this.activeConnections.get(fromNodeId);
        if (!pc) {
            pc = this.activeConnections.get('__pending_offer__');
            if (pc) {
                this.activeConnections.delete('__pending_offer__');
                this.activeConnections.set(fromNodeId, pc);
                pc.nodeId = fromNodeId;

                const pendingLabelMap = this.dataChannels.get('__pending_offer__');
                if (pendingLabelMap && pendingLabelMap.has(label)) {
                    const dc = pendingLabelMap.get(label);
                    pendingLabelMap.delete(label);
                    if (pendingLabelMap.size === 0) {
                        this.dataChannels.delete('__pending_offer__');
                    }
                    let labelMap = this.dataChannels.get(fromNodeId);
                    if (!labelMap) {
                        labelMap = new Map();
                        this.dataChannels.set(fromNodeId, labelMap);
                    }
                    labelMap.set(label, dc);
                    dc.nodeId = fromNodeId;
                    dc.onopen = null;
                    if (dc.readyState === 'open' && this.onDataChannel) {
                        this.onDataChannel(fromNodeId, dc, label);
                    } else if (this.onDataChannel) {
                        dc.onopen = () => this.onDataChannel(fromNodeId, dc, label);
                    }
                    this._setupConnectionEvents(fromNodeId, pc, dc, label);
                } else {
                    this._setupConnectionEvents(fromNodeId, pc, null, label);
                }
            }
        }

        if (!pc) {
            console.error('[WebRTC] Connection not found for peer', fromNodeId);
            throw new Error('Connection not found for peer ' + fromNodeId);
        }

        let answerObj;
        try {
            answerObj = JSON.parse(fromBase64Url(signal));
        } catch (e) {
            console.error('[WebRTC] Failed to parse answer signal', signal, e);
            throw e;
        }
        const answer = new RTCSessionDescription(answerObj);

        let candidateBuffer = [];
        let remoteDescSet = false;
        pc._bufferedAddIceCandidate = (candidate) => {
            if (!remoteDescSet) {
                candidateBuffer.push(candidate);
            }
        };
        try {
            await pc.setRemoteDescription(answer);
            remoteDescSet = true;
        } catch (e) {
            throw e;
        }
        for (const c of candidateBuffer) {
            try {
                await pc.addIceCandidate(new RTCIceCandidate(c));
            } catch (e) {
                // Ignore individual candidate failures during buffer flush
            }
        }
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
                devlog('[WebRTC] Connection already connected for', fromNodeId);
                resolve(true);
                return;
            }
            const onStateChange = () => {
                if (pc.connectionState === 'connected') {
                    pc.removeEventListener('connectionstatechange', onStateChange);
                    if (this.onConnectionStateChange) {
                        this.onConnectionStateChange(fromNodeId, pc.connectionState);
                    }
                    resolve(true);
                } else if (["disconnected","failed","closed"].includes(pc.connectionState)) {
                    pc.removeEventListener('connectionstatechange', onStateChange);
                    console.warn('[WebRTC] Connection failed/closed/disconnected for', pc.nodeId || fromNodeId, pc.connectionState);
                    resolve(false);
                }
            };
            pc.addEventListener('connectionstatechange', onStateChange);
        });
    }

    async respondToOffer(offerBundle) {
        const {
            from,
            id,
            signal,
            candidates: offerCandidates = [],
            label = 'zion'
        } = offerBundle || {};
        const fromNodeId = from || id;
        if (!fromNodeId) {
            console.error('[WebRTC] Offer bundle missing peer identifier', offerBundle);
            throw new Error('Offer bundle missing peer identifier');
        }

        const pc = new RTCPeerConnection({
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' },
                { urls: 'stun:stun2.l.google.com:19302' },
                { urls: 'stun:stun3.l.google.com:19302' },
                { urls: 'stun:stun4.l.google.com:19302' }
            ],
            iceCandidatePoolSize: 10
        });
        pc.nodeId = fromNodeId;
        const answerCandidates = [];

        pc.ondatachannel = (event) => {
            const dc = event.channel;
            dc.nodeId = fromNodeId;
            let labelMap = this.dataChannels.get(fromNodeId);
            if (!labelMap) {
                labelMap = new Map();
                this.dataChannels.set(fromNodeId, labelMap);
            }
            labelMap.set(dc.label, dc);
            if (this.onDataChannel) this.onDataChannel(fromNodeId, dc, dc.label);
            this._setupConnectionEvents(fromNodeId, pc, dc, dc.label);
        };
        this._setupConnectionEvents(fromNodeId, pc, null, label);
        pc.onicecandidate = (event) => {
            if (event.candidate) answerCandidates.push(event.candidate);
        };
        const offer = new RTCSessionDescription(JSON.parse(fromBase64Url(signal)));
        await pc.setRemoteDescription(offer);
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
        await this._waitForIce(pc);
        this._storeConnection(fromNodeId, pc, null, label);
        return {
            from: this.nodeId,
            signal: toBase64Url(JSON.stringify(pc.localDescription)),
            candidates: answerCandidates.map(c => c.toJSON()),
            bool: false,
            label
        };
    }

    sendMessage(toNodeId, message, label = 'zion') {
        const labelMap = this.dataChannels.get(toNodeId);
        if (labelMap) {
            const dc = labelMap.get(label);
            if (dc && dc.readyState === 'open') {
                dc.send(JSON.stringify(message));
            }
        }
    }

    broadcast(message, label = null) {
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

    _storeConnection(nodeId, pc, dc = null, label = 'zion') {
        this.activeConnections.set(nodeId, pc);
        if (dc) {
            let labelMap = this.dataChannels.get(nodeId);
            if (!labelMap) {
                labelMap = new Map();
                this.dataChannels.set(nodeId, labelMap);
            }
            labelMap.set(label, dc);
        }
    }

    _setupConnectionEvents(nodeId, pc, dc = null, label = 'zion') {
        pc.onconnectionstatechange = () => {
            if (["disconnected", "failed", "closed"].includes(pc.connectionState)) {
                console.warn('[WebRTC] Connection state change:', pc.nodeId || nodeId, pc.connectionState);
                this.activeConnections.delete(nodeId);
                this.dataChannels.delete(nodeId);
                if (dc) {
                    dc.close();
                }
            } else {
                devlog('[WebRTC] Connection state change:', pc.nodeId || nodeId, pc.connectionState, pc);
            }
            if (this.onConnectionStateChange) {
                this.onConnectionStateChange(nodeId, pc.connectionState);
            }
        };
        if (dc && this.onDataChannel) {
            if (dc.readyState === 'open') {
                this.onDataChannel(nodeId, dc, label);
            } else {
                dc.onopen = () => {
                    if (!dc._onDataChannelCalled) {
                        dc._onDataChannelCalled = true;
                        this.onDataChannel(nodeId, dc, label);
                    }
                };
            }
            dc.onclose = () => {
                devlog('[WebRTC] DataChannel closed for', nodeId, label);
                const labelMap = this.dataChannels.get(nodeId);
                if (labelMap) {
                    labelMap.delete(label);
                    if (labelMap.size === 0) {
                        this.dataChannels.delete(nodeId);
                    }
                }
                if (this.onConnectionStateChange) this.onConnectionStateChange(nodeId, 'disconnected');
            };
            dc.onerror = (error) => {
                console.error('[WebRTC] DataChannel error for', nodeId, label, error);
                const labelMap = this.dataChannels.get(nodeId);
                if (labelMap) {
                    labelMap.delete(label);
                    if (labelMap.size === 0) {
                        this.dataChannels.delete(nodeId);
                    }
                }
                if (this.onConnectionStateChange) this.onConnectionStateChange(nodeId, 'failed');
            };
        }
    }

    /**
     * Add a trickle ICE candidate for a peer
     * @param {string} nodeId - The peer ID
     * @param {RTCIceCandidateInit} candidate - The ICE candidate to add
     * @returns {Promise<boolean>} - Whether the candidate was added successfully
     */
    async addCandidate(nodeId, candidate) {
        const pc = this.activeConnections.get(nodeId);
        if (!pc) {
            devlog('[WebRTC] addCandidate: No connection found for', nodeId);
            return false;
        }
        if (!candidate || !candidate.candidate) {
            devlog('[WebRTC] addCandidate: Invalid candidate', candidate);
            return false;
        }
        try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
            devlog('[WebRTC] addCandidate: Added candidate for', nodeId);
            return true;
        } catch (err) {
            console.warn('[WebRTC] addCandidate failed for', nodeId, err);
            return false;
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
