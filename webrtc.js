// webrtc.js
import { toBase64Url, fromBase64Url } from './utils.js';

export class WebRTCManager {
    constructor(nodeId, onDataChannel, onConnectionStateChange, tracker = null) {
        this.nodeId = nodeId;
        this.activeConnections = new Map(); // nodeId => RTCPeerConnection
        // Map: nodeId => Map<label, RTCDataChannel>
        this.dataChannels = new Map();
        this.onDataChannel = onDataChannel;
        this.onConnectionStateChange = onConnectionStateChange;
        this.tracker = tracker; // Optional tracker for peer discovery
    }

    async createDataChannelForPeer(toNodeId, label = "chat") {
        const pc = this.activeConnections.get(toNodeId);
        if (!pc) {
            console.error('[WebRTC] No active connection found for peer', toNodeId);
            return;
        }
        // Support multiple data channels per peer, keyed by label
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
        this._setupDataChannelEvents(toNodeId, dc, label);
        return dc;
    }

    async createOfferBundle(label = "chat") {
        const pc = new RTCPeerConnection({ iceServers: [
            { urls: 'stun:stun1.l.google.com:19302' },
        ] });
        const dc = pc.createDataChannel(label);
        // The offer is for a remote peer, but we don't know their nodeId yet. Use a temp key until answer is received.
        // We'll store under a special key and re-map later if needed.
        const tempKey = '__pending_offer__';
        this._setupConnectionEvents(tempKey, pc, dc, label);
        const candidates = [];
        pc.onicecandidate = (event) => {
            console.log(event.candidate);
            if (event.candidate) candidates.push(event.candidate);
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this._waitForIce(pc);
        this._storeConnection(tempKey, pc, dc, label);
        console.log(pc.localDescription)
        return {
            id: this.nodeId,
            signal: toBase64Url(JSON.stringify(pc.localDescription)),
            candidates: candidates.map(c => c.toJSON()),
            bool: true, // True indicates this is an offer
            label
        };
    }

    async receiveAnswer(fromNodeId, answerBundle) {
        console.log('[WebRTC] receiveAnswer called for peer', fromNodeId, answerBundle);
        let signal, candidates, label;
        if (typeof answerBundle === 'string') {
            // Backward compatibility: just the signal
            signal = answerBundle;
            candidates = [];
            label = "chat";
        } else {
            signal = answerBundle.signal;
            candidates = answerBundle.candidates || [];
            label = answerBundle.label || "chat";
        }
        let pc = this.activeConnections.get(fromNodeId);
        if (!pc) {
            pc = this.activeConnections.get('__pending_offer__');
            pc.nodeId = fromNodeId;
            if (pc) {
                console.log('[WebRTC] Remapping __pending_offer__ to', fromNodeId);
                this.activeConnections.delete('__pending_offer__');
                this.activeConnections.set(fromNodeId, pc);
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
                }
            }
        }
        if (!pc) {
            console.error('[WebRTC] Connection not found for peer', fromNodeId);
            throw new Error("Connection not found for peer " + fromNodeId);
        }
        let answerObj;
        try {
            answerObj = JSON.parse(fromBase64Url(signal));
        } catch (e) {
            console.error('[WebRTC] Failed to parse answer signal', signal, e);
            throw e;
        }
        const answer = new RTCSessionDescription(answerObj);
        // Buffer ICE candidates until remote description is set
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
            console.log('[WebRTC] setRemoteDescription(answer) success for', fromNodeId, pc.remoteDescription);
        } catch (e) {
            console.error('[WebRTC] setRemoteDescription(answer) failed for', fromNodeId, e);
            throw e;
        }
        // Add buffered candidates
        for (const c of candidateBuffer) {
            try {
                await pc.addIceCandidate(new RTCIceCandidate(c));
                console.log('[WebRTC] addIceCandidate success (from buffer)', c);
            } catch (e) {
                console.warn('[WebRTC] addIceCandidate failed (from buffer)', c, e);
            }
        }
        // Add ICE candidates after remote description
        for (const c of candidates) {
            if (c && c.candidate) {
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(c));
                    console.log('[WebRTC] addIceCandidate success', c);
                } catch (e) {
                    console.warn('[WebRTC] addIceCandidate failed', c, e);
                }
            }
        }
        // Wait for connection state to become 'connected' or a failure state
        return new Promise((resolve) => {
            if (pc.connectionState === 'connected') {
                console.log('[WebRTC] Connection already connected for', fromNodeId);
                resolve(true);
                return;
            }
            const onStateChange = () => {
                console.log('[WebRTC] connectionStateChange', fromNodeId, pc.connectionState);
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
        const { id: fromNodeId, pubkey, signal, candidates: offerCandidates = [], label = "chat" } = offerBundle;
        const pc = new RTCPeerConnection({ iceServers: [
            { urls: 'stun:stun1.l.google.com:19302' },
        ] });
        pc.ondatachannel = (event) => {
            const dc = event.channel;
            // Patch: set nodeId property on dataChannel for UI
            dc.nodeId = fromNodeId;
            let labelMap = this.dataChannels.get(fromNodeId);
            if (!labelMap) {
                labelMap = new Map();
                this.dataChannels.set(fromNodeId, labelMap);
            }
            labelMap.set(dc.label, dc);
            if (this.onDataChannel) this.onDataChannel(fromNodeId, dc, dc.label);
        };
        this._setupConnectionEvents(fromNodeId, pc, null, label);
        const answerCandidates = [];
        pc.onicecandidate = (event) => {
            console.log(event.candidate);
            if (event.candidate) answerCandidates.push(event.candidate);
        };
        const offer = new RTCSessionDescription(JSON.parse(fromBase64Url(signal)));
        await pc.setRemoteDescription(offer);
        console.log('[WebRTC] setRemoteDescription(offer) success for', fromNodeId, pc.remoteDescription);
        // Add offerer's ICE candidates after remote description
        for (const c of offerCandidates) {
            if (c && c.candidate) {
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(c));   
                } catch (e) {
                    // Ignore errors for end-of-candidates
                }
            }
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await this._waitForIce(pc);
        this._storeConnection(fromNodeId, pc, null, label);
        return {
            id: this.nodeId,
            signal: toBase64Url(JSON.stringify(pc.localDescription)),
            candidates: answerCandidates.map(c => c.toJSON()),
            bool: false, // False indicates this is an answer
            label
        };
    }

    sendMessage(toNodeId, message, label = "chat") {
        const labelMap = this.dataChannels.get(toNodeId);
        if (labelMap) {
            const dc = labelMap.get(label);
            if (dc && dc.readyState === "open") {
                dc.send(JSON.stringify(message));
            }
        }
    }

    broadcast(message, label = null) {
        for (const [id, labelMap] of this.dataChannels.entries()) {
            if (labelMap instanceof Map) {
                if (label) {
                    const dc = labelMap.get(label);
                    if (dc && dc.readyState === "open") {
                        dc.send(JSON.stringify(message));
                    }
                } else {
                    for (const dc of labelMap.values()) {
                        if (dc.readyState === "open") {
                            dc.send(JSON.stringify(message));
                        }
                    }
                }
            }
        }
    }

    _storeConnection(nodeId, pc, dc = null, label = "chat") {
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

    _setupConnectionEvents(nodeId, pc, dc = null, label = "chat") {
        pc.onconnectionstatechange = () => {
            if (["disconnected", "failed", "closed"].includes(pc.connectionState)) {
                console.warn('[WebRTC] Connection state change:', pc.nodeId || nodeId, pc.connectionState);
                this.activeConnections.delete(nodeId);
                // Remove all data channels for this nodeId
                this.dataChannels.delete(nodeId);
                if (dc) {
                    dc.close();
                }
            } else {
                console.log('[WebRTC] Connection state change:', pc.nodeId || nodeId, pc.connectionState);
                console.log('[WebRTC] Connection:', pc);
            }
            if (this.onConnectionStateChange) {
                this.onConnectionStateChange(nodeId, pc.connectionState);
            }
        };
        if (dc && this.onDataChannel) {
            if (dc.readyState === 'open') {
                // If already open, call immediately
                this.onDataChannel(nodeId, dc, label);
            } else {
                // Only set onopen handler if not already open
                dc.onopen = () => {
                    // Prevent double-calling
                    if (!dc._onDataChannelCalled) {
                        dc._onDataChannelCalled = true;
                        this.onDataChannel(nodeId, dc, label);
                    }
                };
            }
            dc.onclose = () => {
                console.log('[WebRTC] DataChannel closed for', nodeId, label);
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
        pc.oniceconnectionstatechange = () => {
            console.log('[WebRTC] ICE connection state change:', pc.nodeId || nodeId, pc.iceConnectionState);
        };
        pc.onsignalingstatechange = () => {
            console.log('[WebRTC] Signaling state change:', pc.nodeId || nodeId, pc.signalingState);
        };
        pc.onicecandidateerror = (event) => {
            console.error('[WebRTC] ICE candidate error:', event);
        };
    }

    

    async _waitForIce(pc) {
        return new Promise(resolve => {
            if (pc.iceGatheringState === "complete") return resolve();
            pc.onicegatheringstatechange = () => {
                if (pc.iceGatheringState === "complete") resolve();
            };
        });
    }
}
