// peerWireProtocol.js
// Minimal Peer Wire Protocol (PWP) implementation for ZION-Torrent
// Handles handshake, choke/unchoke, interested, have, bitfield, request, piece, cancel, keep-alive

// Custom ZION-Torrent handshake layout: 1 + pstrlen(19) + 8 + 33 + 33 bytes
// We’ll compute the total length dynamically from pstrlen for robustness.
const ZION_PROTOCOL_STR = 'ZION protocol'; // 13 chars; we still use pstrlen=19 with NUL padding
const PWP_HEADER_LEN = 4 + 1; // length + id
const EXT_MSG_ID = 20; // Extension protocol message id

// --- Debug logging helpers ---
const PWP_TAG = '[PWP]';
import { bencode, bdecodePrefix } from './lib/utils.js';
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


// --- Helpers: hex <-> bytes, normalization ---
const hexToBytes = (hex) => {
    if (hex instanceof Uint8Array) return hex;
    if (typeof hex !== 'string') return new Uint8Array();
    let s = hex.startsWith('0x') ? hex.slice(2) : hex;
    if (s.length % 2 !== 0) s = '0' + s;
    const out = new Uint8Array(s.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(s.substr(i * 2, 2), 16);
    }
    return out;
};

const toBytes = (v) => {
    if (v instanceof Uint8Array) return v;
    if (v && v.buffer instanceof ArrayBuffer && typeof v.byteLength === 'number') return new Uint8Array(v);
    if (typeof v === 'string') return hexToBytes(v);
    return new Uint8Array();
};

const bytesToHex = (u8) => Array.from(u8 || []).map(b => b.toString(16).padStart(2, '0')).join('');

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
    logPWP('TX EXT fullIdExchange', { infoHash: this.infoHash, peerId: this.peerId });
    this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata request (bencoded dict, no payload)
    sendMetadataRequest(piece) {
        const dict = { msg_type: 0, piece };
        const be = bencode(dict);
        const payload = new Uint8Array(1 + be.length);
        payload[0] = 2; // ut_metadata
        payload.set(be, 1);
        logPWP('TX EXT metadataRequest', { piece });
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata data (bencoded dict + appended data)
    sendMetadataData(piece, totalSize, data) {
        const dict = { msg_type: 1, piece, total_size: totalSize };
        const be = bencode(dict);
        const payload = new Uint8Array(1 + be.length + data.length);
        payload[0] = 2; // ut_metadata
        payload.set(be, 1);
        payload.set(data, 1 + be.length);
        logPWP('TX EXT metadataData', { piece, totalSize, data: `${data.length}B` });
        this.sendMessage(PWP_MSG.EXT, payload);
    }

    // BEP-9: Send metadata reject (bencoded dict, no payload)
    sendMetadataReject(piece) {
        const dict = { msg_type: 2, piece };
        const be = bencode(dict);
        const payload = new Uint8Array(1 + be.length);
        payload[0] = 2; // ut_metadata
        payload.set(be, 1);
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
     * @param {Uint8Array|string} infoHash - 33 bytes or hex string
     * @param {Uint8Array|string} peerId - 33 bytes or hex string
     * @param {function(Uint8Array):void} sendFunc
     * @param {Uint8Array} [reserved] - 8 bytes for extension support
     */
    constructor(infoHash, peerId, sendFunc, reserved) {
        // Always use full 33-byte infoHash/peerId
        // Normalize and enforce fixed lengths used by the protocol (33 bytes)
        const _ih = toBytes(infoHash);
        const _pid = toBytes(peerId);
        this.infoHash = new Uint8Array(33);
        this.infoHash.set(_ih.subarray(0, Math.min(_ih.length, 33)));
        this.peerId = new Uint8Array(33);
        this.peerId.set(_pid.subarray(0, Math.min(_pid.length, 33)));
        this.send = sendFunc;
        this.buffer = new Uint8Array(0);
        this.choked = true;
        this.interested = false;
        this.remoteChoked = true;
        this.remoteInterested = false;
        // Ensure reserved is exactly 8 bytes
        const _r = toBytes(reserved || new Uint8Array(8));
        this.reserved = new Uint8Array(8);
        this.reserved.set(_r.subarray(0, Math.min(_r.length, 8)));
        // Advertise support for the Extension Protocol (BEP-10) in reserved bits
        // Common clients check this bit to decide whether to send/accept EXT messages.
        // Using byte index 5, bit 4 (0x10) as widely used by BEP-10 implementations.
        try { this.reserved[5] = (this.reserved[5] | 0x10) >>> 0; } catch {}
        this.extMapping = {};
        this.extHandshake = null;
        this.lastSent = Date.now();
        this.lastReceived = Date.now();
    // Track whether we've already parsed an incoming handshake to avoid
    // accidentally interpreting regular message bytes as a handshake later
    // in the stream (which can happen if the first byte of a message
    // looks like a valid pstrlen and the buffer contains enough bytes).
    this.handshakeParsed = false;
    logPWP('init', { infoHash: bytesToHex(this.infoHash), peerId: this.peerId });
    }


    // Send handshake (with reserved bytes, always 33 bytes for infoHash/peerId)
    sendHandshake() {
        // Custom handshake: 1 + pstrlen + reserved(8) + 33-byte infoHash + 33-byte peerId
        const pstrlen = 19; // Keep 19 for wire-compat; string will be NUL-padded
        const protoBytes = new TextEncoder().encode(ZION_PROTOCOL_STR);
        const handshakeLen = 1 + pstrlen + 8 + 33 + 33;
        const buf = new Uint8Array(handshakeLen);
        buf[0] = pstrlen;
        // Write protocol string and leave remaining bytes (if any) as 0x00 padding
        buf.set(protoBytes.slice(0, Math.min(protoBytes.length, pstrlen)), 1);
        // Compute dynamic offsets from pstrlen
        const reservedOff = 1 + pstrlen;
        const infoHashOff = reservedOff + 8;
        const peerIdOff = infoHashOff + 33;
        buf.set(this.reserved, reservedOff);
        buf.set(this.infoHash, infoHashOff);
        buf.set(this.peerId, peerIdOff);
    logPWP('TX handshake', { infoHash: bytesToHex(this.infoHash), peerId: this.peerId });
        this.send(buf);
        this.lastSent = Date.now();
    }


    // Parse handshake (always 33 bytes for infoHash/peerId)
    static parseHandshake(buf) {
        if (buf.length < 1) return null;
        const pstrlen = buf[0];
        // basic sanity check for pstrlen
        if (pstrlen <= 0 || pstrlen > 255) return null;
        const totalLen = 1 + pstrlen + 8 + 33 + 33;
        if (buf.length < totalLen) return null;
        const rawProto = buf.slice(1, 1 + pstrlen);
        let protocol = new TextDecoder().decode(rawProto);
        // Accept NUL-padded protocol string, compare after trimming trailing NULs
        protocol = protocol.replace(/\x00+$/g, '');
        if (protocol !== ZION_PROTOCOL_STR) return null;
        const reservedOff = 1 + pstrlen;
        const infoHashOff = reservedOff + 8;
        const peerIdOff = infoHashOff + 33;
        const reserved = buf.slice(reservedOff, reservedOff + 8);
        const infoHash = buf.slice(infoHashOff, infoHashOff + 33);
        const peerId = buf.slice(peerIdOff, peerIdOff + 33);
        return { protocol, infoHash, peerId, reserved };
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
        // logPWP('TX HAVE', { index });
        this.sendMessage(PWP_MSG.HAVE, payload);
    }
    sendBitfield(bitfield) {
        // logPWP('TX BITFIELD', `${bitfield.length}B`);
        this.sendMessage(PWP_MSG.BITFIELD, bitfield);
    }
    sendRequest(index, begin, length) {
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        view.setUint32(8, length);
        // logPWP('TX REQUEST', { index, begin, length });
        this.sendMessage(PWP_MSG.REQUEST, payload);
    }
    sendPiece(index, begin, block) {
        const payload = new Uint8Array(8 + block.length);
        const view = new DataView(payload.buffer);
        view.setUint32(0, index);
        view.setUint32(4, begin);
        payload.set(block, 8);
        //logPWP('TX PIECE', { index, begin, size: `${block.length}B` });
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
        // logPWP('TX PORT', { port });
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
            console.assert(buf instanceof Uint8Array, 'Buffer must be Uint8Array');
            // Handshake
            // Only attempt to parse a handshake if we haven't already parsed one
            // for this PWP instance. This avoids false-positive handshake parsing
            // when later message bytes coincidentally look like a valid handshake.
            if (!this.handshakeParsed && buf.length - offset >= 1) {
                const pstrlen = buf[offset];
                const totalLen = 1 + pstrlen + 8 + 33 + 33;
                if (buf.length - offset >= totalLen) {
                    const hs = PeerWireProtocol.parseHandshake(buf.slice(offset, offset + totalLen));
                    if (hs) {
                        logPWP('RX handshake', { infoHash: bytesToHex(hs.infoHash), peerId: hs.peerId });
                        onMessage({ type: 'handshake', ...hs });
                        offset += totalLen;
                        this.lastReceived = Date.now();
                        this.handshakeParsed = true;
                        // Continue to next message in buffer after handshake
                        continue;
                    }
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
                            } else if (extId === 2) {
                                // ut_metadata (BEP-9): bencoded dict followed by optional data
                                parsed.extId = 2;
                                try {
                                    const { value, lengthConsumed } = bdecodePrefix(payload, 1);
                                    if (value && typeof value === 'object') {
                                        const msgType = value.msg_type;
                                        const piece = value.piece;
                                        if (msgType === 0) parsed.metadataRequest = { piece };
                                        else if (msgType === 1) {
                                            const totalSize = value.total_size || 0;
                                            const data = payload.slice(1 + lengthConsumed);
                                            parsed.metadataData = { piece, totalSize, data };
                                        } else if (msgType === 2) parsed.metadataReject = { piece };
                                    }
                                } catch {}
                                const type = parsed.metadataRequest ? 'request' : parsed.metadataData ? 'data' : parsed.metadataReject ? 'reject' : 'unknown';
                                logPWP('RX EXT ut_metadata', { type, size: `${payload.length}B` });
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
            //logPWP('RX', name, info ?? (payload ? `${payload.length}B` : ''));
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
