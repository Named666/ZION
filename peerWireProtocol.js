// peerWireProtocol.js
// Minimal Peer Wire Protocol (PWP) implementation for ZION-Torrent
// Handles handshake, choke/unchoke, interested, have, bitfield, request, piece, cancel, keep-alive

// Custom ZION-Torrent handshake is 1 + 19 + 8 + 33 + 33 = 94 bytes
const PWP_HANDSHAKE_LEN = 94;
const PWP_HEADER_LEN = 4 + 1; // length + id
const EXT_MSG_ID = 20; // Extension protocol message id

// --- Debug logging helpers ---
const PWP_TAG = '[PWP]';
const safeConsole = (method, ...args) => {
    try {
        if (typeof console !== 'undefined' && typeof console[method] === 'function') console[method](...args);
    } catch {}
};
const devlogEnabled = () => {
    try { return typeof window !== 'undefined' ? !!window.devlogEnabled : true; } catch { return true; }
};
const logPWP = (...args) => {
    if (!devlogEnabled()) return;
    try {
        if (typeof window !== 'undefined' && typeof window.devlog === 'function') {
            window.devlog(PWP_TAG, ...args);
            return;
        }
    } catch {}
    safeConsole('debug', PWP_TAG, ...args);
};
const toHexPreview = (u8, maxBytes = 8) => {
    if (!u8 || !u8.length) return '∅';
    const bytes = Array.from(u8.slice(0, maxBytes));
    const hex = bytes.map(b => b.toString(16).padStart(2, '0')).join('');
    return u8.length > maxBytes ? hex + '…' : hex;
};
const PWP_MSG_NAME = {
    0: 'CHOKE',
    1: 'UNCHOKE',
    2: 'INTERESTED',
    3: 'NOT_INTERESTED',
    4: 'HAVE',
    5: 'BITFIELD',
    6: 'REQUEST',
    7: 'PIECE',
    8: 'CANCEL',
    9: 'PORT',
    20: 'EXT'
};

export const PWP_MSG = {
    CHOKE: 0,
    UNCHOKE: 1,
    INTERESTED: 2,
    NOT_INTERESTED: 3,
    HAVE: 4,
    BITFIELD: 5,
    REQUEST: 6,
    PIECE: 7,
    CANCEL: 8,
    PORT: 9,
    EXT: 20
};


export class PeerWireProtocol {
    // Send custom extension message to exchange full 33-byte infoHash/peerId
    sendFullIdExchange() {
        // extId 1 is arbitrarily chosen for fullId exchange
        if (!this.infoHash || !this.peerId) return;
        const payload = new Uint8Array(2 + this.infoHash.length + this.peerId.length);
        payload[0] = 1; // extId = 1 (custom)
        payload[1] = this.infoHash.length; // length of infoHash (should be 33)
        payload.set(this.infoHash, 2);
        payload.set(this.peerId, 2 + this.infoHash.length);
    logPWP('TX EXT fullIdExchange', { infoHash: toHexPreview(this.infoHash, 16), peerId: toHexPreview(this.peerId, 16) });
    this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata request
    sendMetadataRequest(piece) {
        // extId 2 is arbitrarily chosen for metadata exchange
        const payload = new Uint8Array([2, 0, piece]); // [extId, msgType=0(request), piece]
    logPWP('TX EXT metadataRequest', { piece });
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata data
    sendMetadataData(piece, totalSize, data) {
        // extId 2, msgType=1 (data)
        const header = new Uint8Array([2, 1, piece]);
        const sizeBuf = new Uint8Array(4);
        new DataView(sizeBuf.buffer).setUint32(0, totalSize);
        const payload = new Uint8Array(header.length + sizeBuf.length + data.length);
        payload.set(header, 0);
        payload.set(sizeBuf, header.length);
        payload.set(data, header.length + sizeBuf.length);
    logPWP('TX EXT metadataData', { piece, totalSize, data: `${data.length}B` });
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata reject
    sendMetadataReject(piece) {
        // extId 2, msgType=2 (reject)
        const payload = new Uint8Array([2, 2, piece]);
    logPWP('TX EXT metadataReject', { piece });
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // Call this from receiveData to handle custom fullId extension
    _handleCustomExt(id, payload, parsed) {
        // Custom fullId extension
        if (id === 1 && payload.length >= 2) {
            const infoHashLen = payload[1];
            if (payload.length >= 2 + infoHashLen) {
                parsed.fullInfoHash = payload.slice(2, 2 + infoHashLen);
                parsed.fullPeerId = payload.slice(2 + infoHashLen);
            }
        }
        // BEP-9 metadata extension (id 2)
        if (id === 2 && payload.length >= 3) {
            const msgType = payload[1];
            const piece = payload[2];
            if (msgType === 0) {
                parsed.metadataRequest = { piece };
            } else if (msgType === 1 && payload.length >= 7) {
                const totalSize = new DataView(payload.buffer, payload.byteOffset + 3, 4).getUint32(0);
                const data = payload.slice(7);
                parsed.metadataData = { piece, totalSize, data };
            } else if (msgType === 2) {
                parsed.metadataReject = { piece };
            }
        }
    }
    /**
     * @param {Uint8Array} infoHash - 33 bytes
     * @param {Uint8Array} peerId - 33 bytes
     * @param {function(Uint8Array):void} sendFunc
     * @param {Uint8Array} [reserved] - 8 bytes for extension support
     */
    constructor(infoHash, peerId, sendFunc, reserved) {
        // Always use full 33-byte infoHash/peerId
        this.infoHash = infoHash;
        this.peerId = fromHex(peerId);
        this.send = sendFunc;
        this.buffer = new Uint8Array(0);
        this.choked = true;
        this.interested = false;
        this.remoteChoked = true;
        this.remoteInterested = false;
        this.reserved = reserved || new Uint8Array(8);
        this.extMapping = {};
        this.extHandshake = null;
        this.lastSent = Date.now();
        this.lastReceived = Date.now();
    logPWP('init', { infoHash: toHexPreview(this.infoHash, 16), peerId: toHexPreview(this.peerId, 16) });
    }


    // Send handshake (with reserved bytes, always 33 bytes for infoHash/peerId)
    sendHandshake() {
        // Custom handshake: 19 + protocol + reserved + 33-byte infoHash + 33-byte peerId
        const handshakeLen = 1 + 19 + 8 + 33 + 33;
        const buf = new Uint8Array(handshakeLen);
        buf[0] = 19;
        buf.set(new TextEncoder().encode('ZION protocol'), 1);
        buf.set(this.reserved, 20);
        buf.set(this.infoHash, 28);
        buf.set(this.peerId, 61);
    logPWP('TX handshake', { infoHash: toHexPreview(this.infoHash, 16), peerId: toHexPreview(this.peerId, 16) });
        this.send(buf);
        this.lastSent = Date.now();
    }


    // Parse handshake (always 33 bytes for infoHash/peerId)
    static parseHandshake(buf) {
        // Custom handshake: 19 + protocol + reserved + 33-byte infoHash + 33-byte peerId
        if (buf.length < 1 + 19 + 8 + 33 + 33) return null;
        const pstrlen = buf[0];
        const protocol = new TextDecoder().decode(buf.slice(1, 1 + pstrlen));
        if (protocol !== 'ZION protocol') return null;
        const reserved = buf.slice(20, 28);
        const infoHash = buf.slice(28, 61); // 33 bytes
        const peerId = buf.slice(61, 94);   // 33 bytes
        return { infoHash, peerId, reserved };
    }


    // Send a PWP message
    sendMessage(id, payload) {
        let len = 1;
        if (payload) len += payload.length;
        const buf = new Uint8Array(4 + len);
        const view = new DataView(buf.buffer);
        view.setUint32(0, len);
        buf[4] = id;
        if (payload) buf.set(payload, 5);
    logPWP('TX', PWP_MSG_NAME[id] || id, payload ? `${payload.length}B` : '0B');
        this.send(buf);
        this.lastSent = Date.now();
    }


    // Send keep-alive
    sendKeepAlive() {
    logPWP('TX keep-alive');
        this.send(new Uint8Array(4));
        this.lastSent = Date.now();
    }


    // Message helpers
    sendChoke() { logPWP('TX CHOKE'); this.sendMessage(PWP_MSG.CHOKE); this.choked = true; }
    sendUnchoke() { logPWP('TX UNCHOKE'); this.sendMessage(PWP_MSG.UNCHOKE); this.choked = false; }
    sendInterested() { logPWP('TX INTERESTED'); this.sendMessage(PWP_MSG.INTERESTED); this.interested = true; }
    sendNotInterested() { logPWP('TX NOT_INTERESTED'); this.sendMessage(PWP_MSG.NOT_INTERESTED); this.interested = false; }
    sendHave(index) {
        const payload = new Uint8Array(4);
        new DataView(payload.buffer).setUint32(0, index);
        logPWP('TX HAVE', { index });
        this.sendMessage(PWP_MSG.HAVE, payload);
    }
    sendBitfield(bitfield) {
        logPWP('TX BITFIELD', `${bitfield.length}B`);
        this.sendMessage(PWP_MSG.BITFIELD, bitfield);
    }
    sendRequest(index, begin, length) {
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        view.setUint32(8, length);
        logPWP('TX REQUEST', { index, begin, length });
        this.sendMessage(PWP_MSG.REQUEST, payload);
    }
    sendPiece(index, begin, block) {
        const payload = new Uint8Array(8 + block.length);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        payload.set(block, 8);
        logPWP('TX PIECE', { index, begin, size: `${block.length}B` });
        this.sendMessage(PWP_MSG.PIECE, payload);
    }
    sendCancel(index, begin, length) {
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        view.setUint32(8, length);
        logPWP('TX CANCEL', { index, begin, length });
        this.sendMessage(PWP_MSG.CANCEL, payload);
    }
    sendPort(port) {
        const payload = new Uint8Array(2);
        new DataView(payload.buffer).setUint16(0, port);
        logPWP('TX PORT', { port });
        this.sendMessage(PWP_MSG.PORT, payload);
    }
    // Extension handshake (BEP-10)
    sendExtHandshake(obj) {
        // BEP-10: ext handshake is always extId=0, JSON payload
        const payload = new TextEncoder().encode(JSON.stringify(obj));
        const extPayload = new Uint8Array(1 + payload.length);
        extPayload[0] = 0; // handshake msg id
        extPayload.set(payload, 1);
    logPWP('TX EXT handshake', obj);
        this.sendMessage(PWP_MSG.EXT, extPayload);
    }

    // Handle incoming data (append to buffer, parse messages)
    receiveData(data, onMessage) {
        // Concatenate buffer
        let buf = new Uint8Array(this.buffer.length + data.length);
        buf.set(this.buffer, 0);
        buf.set(data, this.buffer.length);
        let offset = 0;
        while (offset < buf.length) {
            // Handshake
            if (buf.length - offset >= PWP_HANDSHAKE_LEN && buf[offset] === 19) {
                const hs = PeerWireProtocol.parseHandshake(buf.slice(offset, offset + PWP_HANDSHAKE_LEN));
                if (hs) {
                    logPWP('RX handshake', { infoHash: toHexPreview(hs.infoHash, 16), peerId: toHexPreview(hs.peerId, 16) });
                    onMessage({ type: 'handshake', ...hs });
                    offset += PWP_HANDSHAKE_LEN;
                    this.lastReceived = Date.now();
                    continue;
                }
            }
            // Keep-alive or message
            if (buf.length - offset < 4) break;
            const msgLen = new DataView(buf.buffer, offset, 4).getUint32(0);
            if (msgLen === 0) {
                logPWP('RX keep-alive');
                onMessage({ type: 'keep-alive' });
                offset += 4;
                this.lastReceived = Date.now();
                continue;
            }
            if (buf.length - offset < 4 + msgLen) break;
            const id = buf[offset + 4];
            const payload = buf.slice(offset + 5, offset + 4 + msgLen);
            let parsed = { type: 'message', id, payload };
            try {
                switch (id) {
                    case PWP_MSG.CHOKE:
                        this.remoteChoked = true;
                        break;
                    case PWP_MSG.UNCHOKE:
                        this.remoteChoked = false;
                        break;
                    case PWP_MSG.INTERESTED:
                        this.remoteInterested = true;
                        break;
                    case PWP_MSG.NOT_INTERESTED:
                        this.remoteInterested = false;
                        break;
                    case PWP_MSG.HAVE:
                        if (payload.length === 4) parsed.index = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0);
                        break;
                    case PWP_MSG.BITFIELD:
                        parsed.bitfield = payload;
                        break;
                    case PWP_MSG.REQUEST:
                        if (payload.length === 12) {
                            const v = new DataView(payload.buffer, payload.byteOffset, 12);
                            parsed.index = v.getUint32(0);
                            parsed.begin = v.getUint32(4);
                            parsed.length = v.getUint32(8);
                        }
                        break;
                    case PWP_MSG.PIECE:
                        if (payload.length >= 8) {
                            const v = new DataView(payload.buffer, payload.byteOffset, 8);
                            parsed.index = v.getUint32(0);
                            parsed.begin = v.getUint32(4);
                            parsed.block = payload.slice(8);
                        }
                        break;
                    case PWP_MSG.CANCEL:
                        if (payload.length === 12) {
                            const v = new DataView(payload.buffer, payload.byteOffset, 12);
                            parsed.index = v.getUint32(0);
                            parsed.begin = v.getUint32(4);
                            parsed.length = v.getUint32(8);
                        }
                        break;
                    case PWP_MSG.PORT:
                        if (payload.length === 2) parsed.port = new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0);
                        break;
                    case PWP_MSG.EXT:
                        // Extension protocol (BEP-10)
                        if (payload.length > 0) {
                            const extId = payload[0];
                            if (extId === 0) {
                                // handshake
                                try {
                                    const extObj = JSON.parse(new TextDecoder().decode(payload.slice(1)));
                                    this.extHandshake = extObj;
                                    parsed.extHandshake = extObj;
                                    logPWP('RX EXT handshake', extObj);
                                } catch {}
                            } else {
                                parsed.extId = extId;
                                parsed.extPayload = payload.slice(1);
                                // Handle custom fullId extension
                                this._handleCustomExt(extId, payload, parsed);
                                logPWP('RX EXT', { extId, size: `${parsed.extPayload.length}B` });
                            }
                        }
                        break;
                    default:
                        // Unknown message id, ignore
                        break;
                }
            } catch (e) {
                parsed.error = e;
            }
            const name = PWP_MSG_NAME[id] || `#${id}`;
            const info = (() => {
                switch (id) {
                    case PWP_MSG.HAVE: return { index: parsed.index };
                    case PWP_MSG.REQUEST: return { index: parsed.index, begin: parsed.begin, length: parsed.length };
                    case PWP_MSG.PIECE: return { index: parsed.index, begin: parsed.begin, size: parsed.block ? `${parsed.block.length}B` : 0 };
                    case PWP_MSG.CANCEL: return { index: parsed.index, begin: parsed.begin, length: parsed.length };
                    case PWP_MSG.PORT: return { port: parsed.port };
                    case PWP_MSG.BITFIELD: return `${payload.length}B`;
                    default: return undefined;
                }
            })();
            logPWP('RX', name, info ?? (payload ? `${payload.length}B` : ''));
            onMessage(parsed);
            offset += 4 + msgLen;
            this.lastReceived = Date.now();
        }
        this.buffer = buf.slice(offset);
    }

    // Optionally, call this periodically to send keep-alive
    maybeKeepAlive() {
        if (Date.now() - this.lastSent > 110000) {
            logPWP('TX keep-alive (timer)');
            this.sendKeepAlive();
        }
    }
}
