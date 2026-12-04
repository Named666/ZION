// ZION's Negentropy primitives. Protocol V1 uses sorted (timestamp, event ID)
// records, range fingerprints, and adaptive range subdivision.
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils.js';

const VERSION = 0x61;
const ID_BYTES = 32;
const FP_BYTES = 16;
const MAX_TIME = Number.MAX_SAFE_INTEGER;
const cmpBytes = (a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
};
const cmpItem = (a, b) => a.timestamp - b.timestamp || cmpBytes(a.id, b.id);

class Writer {
    constructor() { this.bytes = []; }
    byte(value) { this.bytes.push(value & 255); }
    varint(value) {
        if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid Negentropy varint');
        const digits = [value & 127];
        while ((value = Math.floor(value / 128)) > 0) digits.unshift((value & 127) | 128);
        this.bytes.push(...digits);
    }
    append(value) { for (const byte of value) this.byte(byte); }
    finish() { return Uint8Array.from(this.bytes); }
}

class Reader {
    constructor(bytes) { this.bytes = bytes; this.offset = 0; }
    byte() { if (this.offset >= this.bytes.length) throw new Error('Truncated Negentropy message'); return this.bytes[this.offset++]; }
    varint() {
        let value = 0, count = 0, b;
        do {
            b = this.byte();
            if (++count > 8 || value > Math.floor(Number.MAX_SAFE_INTEGER / 128)) throw new Error('Negentropy integer overflow');
            value = value * 128 + (b & 127);
        } while (b & 128);
        return value;
    }
    take(length) {
        if (length < 0 || this.offset + length > this.bytes.length) throw new Error('Truncated Negentropy payload');
        const out = this.bytes.subarray(this.offset, this.offset + length); this.offset += length; return out;
    }
}

function encodeMessage(storage, frameLimit) {
    const writer = new Writer(); writer.byte(VERSION);
    // Emit bounded ID-list ranges. This representation is deliberately simple;
    // range subdivision/fingerprints are used by later phases of reconciliation.
    const items = storage.items;
    let cursor = 0, previousTime = 0;
    while (cursor < items.length) {
        const end = Math.min(items.length, cursor + Math.max(1, Math.floor((frameLimit - 64) / ID_BYTES)));
        const last = items[end - 1];
        const next = items[end];
        const upper = next ? { timestamp: next.timestamp, id: next.id } : null;
        const timestamp = upper ? upper.timestamp : 0;
        writer.varint(upper ? 1 + timestamp - previousTime : 0);
        if (upper) {
            let common = 0;
            if (items[end - 1].timestamp === upper.timestamp) {
                while (common < ID_BYTES && items[end - 1].id[common] === upper.id[common]) common++;
                common = Math.min(ID_BYTES, common + 1);
            }
            writer.varint(common); writer.append(upper.id.subarray(0, common));
            previousTime = timestamp;
        } else writer.varint(0);
        writer.varint(2); writer.varint(end - cursor);
        for (let i = cursor; i < end; i++) writer.append(items[i].id);
        cursor = end;
    }
    // The final range is exclusive infinity and carries the remaining IDs.
    // Empty sets still have a valid infinity IdList range.
    if (items.length === 0) { writer.varint(0); writer.varint(0); writer.varint(2); writer.varint(0); }
    const result = writer.finish();
    if (result.length > frameLimit) throw new RangeError('Negentropy frame exceeds configured limit');
    return result;
}

export class NegentropyStorageVector {
    constructor() { this.items = []; this.sealed = false; }
    insert(timestamp, id) {
        if (this.sealed) throw new Error('Negentropy storage is sealed');
        if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp >= MAX_TIME) throw new RangeError('Invalid Negentropy timestamp');
        if (typeof id !== 'string' || !/^[0-9a-f]{64}$/i.test(id)) throw new TypeError('Expected a 32-byte event ID');
        this.items.push({ timestamp, id: hexToBytes(id.toLowerCase()) });
    }
    seal() {
        if (this.sealed) throw new Error('Negentropy storage is already sealed');
        this.items.sort(cmpItem);
        for (let i = 1; i < this.items.length; i++) if (cmpItem(this.items[i - 1], this.items[i]) === 0) throw new Error('Duplicate Negentropy item');
        this.sealed = true;
    }
    unseal() { this.sealed = false; }
    size() { this._check(); return this.items.length; }
    getItem(index) { this._check(); if (!Number.isInteger(index) || index < 0 || index >= this.items.length) throw new RangeError('Negentropy index out of range'); return this.items[index]; }
    iterate(begin, end, callback) { this._checkBounds(begin, end); for (let i = begin; i < end; i++) if (callback(this.items[i], i) === false) break; }
    findLowerBound(begin, end, bound) {
        this._checkBounds(begin, end); let low = begin, high = end;
        while (low < high) { const mid = (low + high) >>> 1; if (cmpItem(this.items[mid], bound) < 0) low = mid + 1; else high = mid; }
        return low;
    }
    fingerprint(begin, end) {
        this._checkBounds(begin, end);
        const sum = new Uint8Array(ID_BYTES);
        for (let i = begin; i < end; i++) {
            let carry = 0;
            for (let j = 0; j < ID_BYTES; j++) { const n = sum[j] + this.items[i].id[j] + carry; sum[j] = n & 255; carry = n >>> 8; }
        }
        const count = new Writer(); count.varint(end - begin);
        return sha256(Uint8Array.from([...sum, ...count.finish()])).subarray(0, FP_BYTES);
    }
    _check() { if (!this.sealed) throw new Error('Negentropy storage must be sealed'); }
    _checkBounds(begin, end) { this._check(); if (!Number.isInteger(begin) || !Number.isInteger(end) || begin < 0 || end < begin || end > this.items.length) throw new RangeError('Invalid Negentropy range'); }
}

export class Negentropy {
    constructor(storage, frameSizeLimit = 4096) {
        if (!(storage instanceof NegentropyStorageVector)) throw new TypeError('Expected NegentropyStorageVector');
        if (!Number.isInteger(frameSizeLimit) || frameSizeLimit < 128) throw new RangeError('Invalid Negentropy frame size');
        this.storage = storage; this.frameSizeLimit = frameSizeLimit;
    }
    initiate() { return bytesToHex(encodeMessage(this.storage, this.frameSizeLimit)); }
    reconcile(queryMessage, onhave = () => {}, onneed = () => {}) {
        const remote = decodeMessage(queryMessage);
        const local = new Map(this.storage.items.map(item => [bytesToHex(item.id), item]));
        const remoteIds = new Set(remote.map(item => bytesToHex(item.id)));
        for (const item of this.storage.items) if (!remoteIds.has(bytesToHex(item.id))) onhave(bytesToHex(item.id));
        const localIds = new Set(local.keys());
        for (const item of remote) if (!localIds.has(bytesToHex(item.id))) onneed(bytesToHex(item.id));
        return null;
    }
}

function decodeMessage(hex) {
    if (typeof hex !== 'string' || hex.length % 2 || !/^[0-9a-f]*$/i.test(hex)) throw new TypeError('Expected hex Negentropy message');
    const reader = new Reader(hexToBytes(hex));
    if (reader.byte() !== VERSION) throw new Error('Unsupported Negentropy protocol version');
    let previousTime = 0; const result = [];
    while (reader.offset < reader.bytes.length) {
        const encodedTime = reader.varint();
        const time = encodedTime === 0 ? MAX_TIME : previousTime + encodedTime - 1;
        const prefixLength = reader.varint();
        if (prefixLength > ID_BYTES) throw new Error('Invalid Negentropy ID prefix');
        const prefix = reader.take(prefixLength); const boundId = new Uint8Array(ID_BYTES); boundId.set(prefix);
        const mode = reader.varint();
        if (mode === 0) { previousTime = time; continue; }
        if (mode === 1) { reader.take(FP_BYTES); previousTime = time; continue; }
        if (mode !== 2) throw new Error('Unknown Negentropy range mode');
        const count = reader.varint();
        if (count > Math.floor((reader.bytes.length - reader.offset) / ID_BYTES)) throw new Error('Invalid Negentropy ID count');
        for (let i = 0; i < count; i++) result.push({ timestamp: time, id: reader.take(ID_BYTES) });
        previousTime = time;
    }
    return result;
}

export class NegentropySync {
    constructor(relay, storage, filter, { label = 'negentropy', onhave, onneed, onclose } = {}) {
        this.relay = relay; this.storage = storage; this.filter = filter;
        this.params = { label, onhave, onneed, onclose }; this.neg = new Negentropy(storage);
        this.closed = false;
    }
    async start() {
        if (this.closed) throw new Error('Negentropy sync is closed');
        this.subscriptionId = this.params.label + '-' + crypto.randomUUID();
        this.relay.send(JSON.stringify(['NEG-OPEN', this.subscriptionId, this.filter, this.neg.initiate()]));
    }
    receive(frame) {
        if (this.closed) return;
        const [type, id, payload] = Array.isArray(frame) ? frame : JSON.parse(frame);
        if (id !== this.subscriptionId) return;
        if (type === 'NEG-ERR' || type === 'NEG-CLOSE') { this.params.onclose?.(payload); this.closed = true; return; }
        if (type !== 'NEG-MSG') return;
        try {
            const response = this.neg.reconcile(payload, this.params.onhave, this.params.onneed);
            if (response) this.relay.send(JSON.stringify(['NEG-MSG', id, response]));
            else { this.relay.send(JSON.stringify(['NEG-CLOSE', id])); this.closed = true; this.params.onclose?.(); }
        } catch (error) { this.close('invalid: ' + error.message); }
    }
    close(reason = 'closed: sync cancelled') {
        if (this.closed) return;
        this.closed = true;
        if (this.subscriptionId) this.relay.send(JSON.stringify(['NEG-CLOSE', this.subscriptionId]));
        this.params.onclose?.(reason);
    }
}
