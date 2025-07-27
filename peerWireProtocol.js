
// peerWireProtocol.js
// Minimal Peer Wire Protocol (PWP) implementation for ZION/WebTorrent
// Handles handshake, choke/unchoke, interested, have, bitfield, request, piece, cancel, keep-alive


const PWP_HANDSHAKE_LEN = 68;
const PWP_HEADER_LEN = 4 + 1; // length + id
const EXT_MSG_ID = 20; // Extension protocol message id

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
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata request
    sendMetadataRequest(piece) {
        // extId 2 is arbitrarily chosen for metadata exchange
        const payload = new Uint8Array([2, 0, piece]); // [extId, msgType=0(request), piece]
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
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata reject
    sendMetadataReject(piece) {
        // extId 2, msgType=2 (reject)
        const payload = new Uint8Array([2, 2, piece]);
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
        this.send(buf);
        this.lastSent = Date.now();
    }


    // Send keep-alive
    sendKeepAlive() {
        this.send(new Uint8Array(4));
        this.lastSent = Date.now();
    }


    // Message helpers
    sendChoke() { this.sendMessage(PWP_MSG.CHOKE); this.choked = true; }
    sendUnchoke() { this.sendMessage(PWP_MSG.UNCHOKE); this.choked = false; }
    sendInterested() { this.sendMessage(PWP_MSG.INTERESTED); this.interested = true; }
    sendNotInterested() { this.sendMessage(PWP_MSG.NOT_INTERESTED); this.interested = false; }
    sendHave(index) {
        const payload = new Uint8Array(4);
        new DataView(payload.buffer).setUint32(0, index);
        this.sendMessage(PWP_MSG.HAVE, payload);
    }
    sendBitfield(bitfield) {
        this.sendMessage(PWP_MSG.BITFIELD, bitfield);
    }
    sendRequest(index, begin, length) {
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        view.setUint32(8, length);
        this.sendMessage(PWP_MSG.REQUEST, payload);
    }
    sendPiece(index, begin, block) {
        const payload = new Uint8Array(8 + block.length);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        payload.set(block, 8);
        this.sendMessage(PWP_MSG.PIECE, payload);
    }
    sendCancel(index, begin, length) {
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        view.setUint32(8, length);
        this.sendMessage(PWP_MSG.CANCEL, payload);
    }
    sendPort(port) {
        const payload = new Uint8Array(2);
        new DataView(payload.buffer).setUint16(0, port);
        this.sendMessage(PWP_MSG.PORT, payload);
    }
    // Extension handshake (BEP-10)
    sendExtHandshake(obj) {
        // BEP-10: ext handshake is always extId=0, JSON payload
        const payload = new TextEncoder().encode(JSON.stringify(obj));
        const extPayload = new Uint8Array(1 + payload.length);
        extPayload[0] = 0; // handshake msg id
        extPayload.set(payload, 1);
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
                                } catch {}
                            } else {
                                parsed.extId = extId;
                                parsed.extPayload = payload.slice(1);
                                // Handle custom fullId extension
                                this._handleCustomExt(extId, payload, parsed);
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
            onMessage(parsed);
            offset += 4 + msgLen;
            this.lastReceived = Date.now();
        }
        this.buffer = buf.slice(offset);
    }

    // Optionally, call this periodically to send keep-alive
    maybeKeepAlive() {
        if (Date.now() - this.lastSent > 110000) {
            this.sendKeepAlive();
        }
    }
}
