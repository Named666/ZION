import { EventEmitter } from 'events';
import { sha256 } from '@noble/hashes/sha2.js';
import { File } from './file.js';
import { bdecode, devlog, fromHex, toHex } from './utils.js';
import { WIRE_MSG } from './wire.js';

const DEFAULT_PIECE_LENGTH = 16 * 1024;
const MAX_REQUESTS_PER_PEER = 4;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;
const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function encodeUtf8String(value) {
    if (encoder) return encoder.encode(value);
    if (typeof Buffer !== 'undefined') return Uint8Array.from(Buffer.from(value, 'utf8'));
    throw new Error('TextEncoder is not available in this environment');
}

function normalizeToUint8Array(value) {
    if (!value) return new Uint8Array();
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (Array.isArray(value)) {
        return Uint8Array.from(value);
    }
    if (typeof value === 'string') {
        const trimmed = value.startsWith('0x') ? value.slice(2) : value;
        if (HEX_PATTERN.test(trimmed) && trimmed.length % 2 === 0) {
            try {
                return fromHex(trimmed);
            } catch (err) {
                devlog('[Package] normalizeToUint8Array: hex parse failed, falling back to UTF-8', err?.message);
            }
        }
        return encodeUtf8String(value);
    }
    if (typeof value === 'object') {
        if (typeof value.length === 'number') {
            try {
                return Uint8Array.from(value);
            } catch {
                // fall through to encoding below
            }
        }
        if (value.data != null) {
            return normalizeToUint8Array(value.data);
        }
    }
    return encodeUtf8String(String(value));
}

function bufferEquals(a, b) {
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

export class Package extends EventEmitter {
    constructor(eid, client, opts = {}) {
        super();
        this.client = client;
        this.eid = typeof eid === 'string' ? eid : toHex(eid);
        this.infoHash = this.eid; // Alias for WebTorrent compatibility
        this.magnet = opts.magnet || null;
        this.trackers = opts.trackers || [];
        this.mode = opts.mode || (opts.meta?.isLocal ? 'seeding' : 'downloading');

        this.meta = opts.meta || null;
        this.raw = opts.meta?.raw || null;
        this.parsedInfo = opts.meta?.parsed?.info || null;
        this.name = opts.meta?.parsed?.info?.name || this.eid;

        this.pieceLength = opts.meta?.pieceLength || opts.pieceLength || DEFAULT_PIECE_LENGTH;
        this.length = 0;
        this.totalPieces = 0;
        this.lastPieceLength = this.pieceLength;
        this.pieceHashes = [];

        /**
         * Files of the package
         * @type {File[]}
         */
        this.files = [];
        this.fileList = [];
        this.filePieceRange = { start: 0, end: 0 };

        this.ready = false;
        this.destroyed = false;
        this.paused = false;
        this.metadataReady = false;
        this.storageReady = false;
        this.done = false;

        this.peers = new Map();
        this.peerPieceInterest = new Map();
        this.peerAvailability = new Map();

        this.pieceStore = new Map();
        this.pieces = this.pieceStore;
        this.waitingPieces = new Map();
        this.inflightPieces = new Map();
        this.bitfield = [];

        // Selection tracking (similar to WebTorrent)
        this._selections = [];
        this._amInterested = false;

        this.sourceFiles = opts.filesSource || null;
        this._eidBytes = null;

        // Stats
        this.received = 0;
        this.uploaded = 0;

        if (this.meta) {
            this._applyMetadata(this.meta);
        }
    }

    get downloaded() {
        if (!this.bitfield || !this.bitfield.length) return 0;
        let downloaded = 0;
        for (let index = 0; index < this.bitfield.length; index++) {
            if (this.bitfield[index]) {
                downloaded += this._pieceSize(index);
            } else if (this.inflightPieces.has(index)) {
                // Count "in progress" data
                downloaded += this.inflightPieces.get(index).received || 0;
            }
        }
        return downloaded;
    }

    get progress() {
        return this.length ? this.downloaded / this.length : 0;
    }

    get numPeers() {
        return this.peers.size;
    }

    get completed() {
        return this.done;
    }

    set completed(val) {
        this.done = val;
    }

    isComplete() {
        if (!this.metadataReady) return false;
        return this.bitfield.every(Boolean);
    }

    isSeeding() {
        return this.mode === 'seeding' || (this.mode === 'downloading' && this.isComplete());
    }

    isDownloading() {
        return this.mode === 'downloading' && !this.isComplete();
    }

    pause() {
        if (this.destroyed) return;
        this.paused = true;
    }

    resume() {
        if (this.destroyed) return;
        this.paused = false;
        this._pumpRequests();
    }

    _applyMetadata(meta) {
    const rawBytes = normalizeToUint8Array(meta?.raw ?? meta);
    const parsed = meta.parsed || bdecode(rawBytes);
    const info = parsed.info || {};
    this.meta = { raw: rawBytes, parsed };
    this.raw = rawBytes;
        this.parsedInfo = info;
        this.name = info.name || this.eid;
        this.pieceLength = info['piece length'] || this.pieceLength || DEFAULT_PIECE_LENGTH;

        if (Array.isArray(info.files)) {
            this.length = info.files.reduce((sum, f) => sum + (f.length || 0), 0);
        } else {
            this.length = info.length || 0;
        }

        this.totalPieces = Math.max(1, Math.ceil(this.length / this.pieceLength));
        this.lastPieceLength = this.length % this.pieceLength || this.pieceLength;
        this.bitfield = new Array(this.totalPieces).fill(0);
        this.pieceHashes = this._splitPieceHashes(info.pieces);
        this.files = [];
        this.fileList = [];

        if (Array.isArray(info.files)) {
            let offset = 0;
            for (const fileInfo of info.files) {
                const flattened = {
                    path: Array.isArray(fileInfo.path) ? fileInfo.path : [fileInfo.path || fileInfo.name || 'unnamed'],
                    name: Array.isArray(fileInfo.path) ? fileInfo.path[fileInfo.path.length - 1] : (fileInfo.name || 'unnamed'),
                    length: fileInfo.length || 0,
                    offset
                };
                offset += flattened.length;
                const file = new File(this, flattened);
                this.files.push(file);
                this.fileList.push({ name: file.name, path: file.getPath(), length: file.length, offset: file.offset });
            }
        } else if (this.length) {
            const flattened = {
                path: [info.name || this.eid],
                name: info.name || this.eid,
                length: this.length,
                offset: 0
            };
            const file = new File(this, flattened);
            this.files.push(file);
            this.fileList.push({ name: file.name, path: file.getPath(), length: file.length, offset: 0 });
        }

        this.filePieceRange = { start: 0, end: this.totalPieces - 1 };
        this.metadataReady = true;
        this.ready = true;
        this.emit('metadata', this);
        this.emit('ready');
    }

    _splitPieceHashes(buffer) {
        if (!buffer) return [];
        const bytes = normalizeToUint8Array(buffer);
        const hashes = [];
        for (let i = 0; i < bytes.length; i += 32) {
            hashes.push(bytes.slice(i, i + 32));
        }
        return hashes;
    }

    async importFiles(files = [], onProgress) {
        if (!this.metadataReady) throw new Error('Cannot import files without metadata');
        if (!Array.isArray(files) || files.length === 0) throw new Error('importFiles requires a non-empty file list');

        const pieceLength = this.pieceLength;
        let pieceIndex = 0;
        let pieceOffset = 0;
        let current = new Uint8Array(pieceLength);
        let processedBytes = 0;
        const expectedTotal = files.reduce((acc, f) => acc + (f.size || f.length || 0), 0);

        for (const file of files) {
            const chunk = await this._readBlob(file);
            let srcOffset = 0;
            while (srcOffset < chunk.length) {
                const toCopy = Math.min(pieceLength - pieceOffset, chunk.length - srcOffset);
                current.set(chunk.subarray(srcOffset, srcOffset + toCopy), pieceOffset);
                pieceOffset += toCopy;
                srcOffset += toCopy;

                if (pieceOffset === pieceLength) {
                    await this._finalizePiece(pieceIndex, current);
                    current = new Uint8Array(pieceLength);
                    pieceOffset = 0;
                    pieceIndex += 1;
                }
            }
            processedBytes += chunk.length;
            if (typeof onProgress === 'function') {
                onProgress({ type: 'import', processed: processedBytes, total: expectedTotal });
            }
        }

        if (pieceOffset > 0) {
            await this._finalizePiece(pieceIndex, current.slice(0, pieceOffset));
        }

        this.storageReady = true;
        this.mode = 'seeding';
        if (this.isComplete()) {
            this.completed = true;
            this.emit('done', this);
        }
    }

    async _readBlob(blob) {
        if (!blob) return new Uint8Array();
        if (blob instanceof Uint8Array) return blob;
        if (typeof blob.arrayBuffer === 'function') {
            const buf = await blob.arrayBuffer();
            return new Uint8Array(buf);
        }
        if (blob.buffer instanceof ArrayBuffer) {
            return new Uint8Array(blob.buffer);
        }
        return new TextEncoder().encode(String(blob));
    }

    async _finalizePiece(index, buffer) {
        const expectedLength = this._pieceSize(index);
        let data = buffer;
        if (buffer.length !== expectedLength) {
            data = new Uint8Array(expectedLength);
            data.set(buffer.subarray(0, expectedLength));
        }
        const expectedHash = this.pieceHashes[index];
        if (expectedHash) {
            const digest = sha256(data);
            if (!bufferEquals(digest, expectedHash)) {
                throw new Error(`Piece ${index} hash mismatch while importing`);
            }
        }
        this._storePiece(index, data);
    }

    _pieceSize(index) {
        if (index === this.totalPieces - 1) {
            return this.lastPieceLength;
        }
        return this.pieceLength;
    }

    _storePiece(index, buffer) {
        this.pieceStore.set(index, buffer);
        this.bitfield[index] = 1;
        this.waitingPieces.get(index)?.forEach(resolve => resolve(buffer));
        this.waitingPieces.delete(index);
        this.emit('piece', index, buffer);
        this.emit('verified', index);

        // Notify peers that we have this piece
        for (const peer of this.peers.values()) {
            if (peer.wire) {
                try {
                    peer.wire.sendHave(index);
                } catch (err) {
                    devlog('[Package]', 'sendHave error', err?.message);
                }
            }
        }

        this._checkDone();
    }

    /**
     * Check if files/package are done downloading
     */
    _checkDone() {
        if (this.destroyed) return;

        // Check if any files are newly done
        for (const file of this.files) {
            if (file.done) continue;
            let fileDone = true;
            for (let i = file._startPiece; i <= file._endPiece; i++) {
                if (!this.bitfield[i]) {
                    fileDone = false;
                    break;
                }
            }
            if (fileDone) {
                file.done = true;
                file.emit('done');
            }
        }

        // Check if entire package is done
        const allDone = this.files.every(file => file.done);
        if (!this.done && allDone && this.isComplete()) {
            this.done = true;
            this.mode = 'seeding';
            this.emit('done', this);
        }

        this._gcSelections();
    }

    async getPieceData(index) {
        if (this.destroyed) throw new Error('Package is destroyed');
        if (this.pieceStore.has(index)) {
            return this.pieceStore.get(index);
        }
        return new Promise((resolve, reject) => {
            if (this.destroyed) return reject(new Error('Package is destroyed'));
            const waiters = this.waitingPieces.get(index) || [];
            waiters.push(resolve);
            this.waitingPieces.set(index, waiters);
        });
    }

    /**
     * Destroy the package and cleanup resources
     */
    destroy(cb) {
        if (this.destroyed) {
            if (cb) queueMicrotask(cb);
            return;
        }
        this.destroyed = true;

        // Clear selections
        this._selections = [];

        // Detach all peers
        for (const peerId of this.peers.keys()) {
            this.detachPeer(peerId);
        }

        // Destroy all files
        for (const file of this.files) {
            if (file._destroy) file._destroy();
        }

        // Clear waiting pieces (reject pending)
        for (const [index, waiters] of this.waitingPieces) {
            // Resolve with empty to prevent hanging
            waiters.forEach(resolve => resolve(new Uint8Array(0)));
        }
        this.waitingPieces.clear();
        this.inflightPieces.clear();
        this.pieceStore.clear();

        // Clear references
        this.files = [];
        this.peers.clear();
        this.client = null;

        this.emit('close');

        if (cb) queueMicrotask(cb);
    }

    fileStream(name, range) {
        if (this.destroyed) return null;
        const file = this.files.find((f) => f.name === name || f.getPath() === name);
        if (!file) return null;
        return file[Symbol.asyncIterator](range || {});
    }

    /**
     * Select a range of pieces with optional priority
     */
    select(start, end, priority = 0, notify) {
        return this._select(start, end, priority, notify, false);
    }

    /**
     * Internal select method with stream selection support
     * @param {number} start - Start piece index
     * @param {number} end - End piece index
     * @param {number} priority - Priority (higher = more important)
     * @param {Function} notify - Callback when selection completes
     * @param {boolean} isStreamSelection - Whether this is for streaming (affects GC behavior)
     */
    _select(start, end, priority = 0, notify = null, isStreamSelection = false) {
        if (this.destroyed) throw new Error('Package is destroyed');

        start = start ?? 0;
        end = end ?? (this.totalPieces - 1);

        if (start < 0 || end < start || this.totalPieces <= end) {
            throw new Error(`Invalid selection ${start} : ${end}`);
        }

        this._selections.push({
            from: start,
            to: end,
            offset: 0,
            priority,
            notify,
            isStreamSelection: isStreamSelection || false
        });

        // Sort by priority descending
        this._selections.sort((a, b) => b.priority - a.priority);
        this._updateSelections();
    }

    /**
     * Deselect a range of pieces
     */
    deselect(start, end) {
        return this._deselect(start, end, 0, false);
    }

    /**
     * Internal deselect method with stream selection support
     * @param {number} start - Start piece index
     * @param {number} end - End piece index  
     * @param {number} priority - Priority to match (optional)
     * @param {boolean} isStreamSelection - Match stream selection flag
     */
    _deselect(start, end, priority = 0, isStreamSelection = false) {
        if (this.destroyed) throw new Error('Package is destroyed');

        const idx = this._selections.findIndex(s => 
            s.from === start && 
            s.to === end && 
            (priority === 0 || s.priority === priority) &&
            s.isStreamSelection === isStreamSelection
        );
        if (idx !== -1) {
            this._selections.splice(idx, 1);
        }
        this._updateSelections();
    }

    /**
     * Mark a piece as critical (needs priority download for streaming)
     * Similar to WebTorrent's critical() method - prioritizes a piece range for streaming
     */
    _critical(pieceIndex, endPiece) {
        if (this.destroyed) return;
        if (typeof pieceIndex !== 'number' || pieceIndex < 0 || pieceIndex >= this.totalPieces) return;
        
        // Support both single piece and range (like WebTorrent's critical(start, end))
        const end = (typeof endPiece === 'number' && endPiece >= pieceIndex) 
            ? Math.min(endPiece, this.totalPieces - 1) 
            : pieceIndex;
        
        for (let idx = pieceIndex; idx <= end; idx++) {
            // Already have it?
            if (this.bitfield[idx]) continue;
            
            // Already being requested?
            if (this.inflightPieces.has(idx)) {
                // Mark existing request as critical
                const inflight = this.inflightPieces.get(idx);
                if (inflight) inflight.critical = true;
                continue;
            }

            // Request from first available unchoked peer
            for (const peer of this.peers.values()) {
                if (!peer.wire || peer.choked) continue;
                if (peer.pendingPieces.has(idx)) continue;

                peer.pendingPieces.add(idx);
                const length = this._pieceSize(idx);
                peer.wire.sendRequest(idx, 0, length);
                this.inflightPieces.set(idx, { 
                    buffer: new Uint8Array(length), 
                    received: 0, 
                    peerId: peer.peerId,
                    critical: true 
                });
                break; // Move to next piece
            }
        }
        
        // Also trigger pump to ensure download continues
        this._pumpRequests();
    }

    /**
     * WebTorrent-compatible alias for _critical
     */
    critical(start, end) {
        return this._critical(start, end);
    }

    selectRange(start, end, priority = 0) {
        this.select(start, end, priority);
    }

    deselectRange(start, end) {
        this.deselect(start, end);
    }

    /**
     * Update selection state and interest
     */
    _updateSelections() {
        if (!this.ready || this.destroyed) return;
        this._gcSelections();
        this._updateInterest();
        this._pumpRequests();
    }

    /**
     * Garbage collect completed selections
     */
    _gcSelections() {
        for (let i = this._selections.length - 1; i >= 0; i--) {
            const s = this._selections[i];

            // Check for newly downloaded pieces
            while (this.bitfield[s.from + s.offset] && s.from + s.offset < s.to) {
                s.offset += 1;
            }

            // If selection is complete, remove it
            if (s.to === s.from + s.offset && this.bitfield[s.from + s.offset]) {
                this._selections.splice(i, 1);
                if (s.notify) s.notify();
            }
        }

        if (this._selections.length === 0) {
            this.emit('idle');
        }
    }

    /**
     * Update interest status
     */
    _updateInterest() {
        const prev = this._amInterested;
        this._amInterested = this._selections.length > 0;

        if (prev !== this._amInterested) {
            if (this._amInterested) {
                this.emit('interested');
            } else {
                this.emit('uninterested');
            }
        }
    }

    attachPeer(peerId, protocols = {}) {
        if (!peerId || this.destroyed) return;
        devlog('[Package] attachPeer', { peerId, hasWire: !!protocols.wire, hasSxrpc: !!protocols.sxrpc });
        
        const existing = this.peers.get(peerId) || {};
        const record = {
            ...existing,
            peerId,
            sxrpc: protocols.sxrpc || existing.sxrpc || null,
            wire: protocols.wire || existing.wire || null,
            requestedMetadata: existing.requestedMetadata || false,
            sentMetadata: existing.sentMetadata || false,
            choked: existing.choked ?? true,
            announced: existing.announced || false,
            remoteBitfield: existing.remoteBitfield || null,
            pendingPieces: existing.pendingPieces || new Set()
        };
        this.peers.set(peerId, record);
        if (this.client?.peerPackages instanceof Map) {
            this.client.peerPackages.set(peerId, this);
        }

        // Start Wire handshake if we have a wire protocol but haven't announced yet
        if (record.wire && !record.announced) {
            // Kick the Wire handshake via DHT to initiate the protocol
            if (this.client?.dht?.startWireHandshake) {
                const started = this.client.dht.startWireHandshake(peerId);
                devlog('[Package] startWireHandshake', { peerId, started });
            }
        }

        if (record.wire) {
            this._announcePackage(record);
            if (this.meta?.raw && !record.sentMetadata) {
                devlog('[Package] sendMetadataData', { peerId, length: this.meta.raw.length });
                record.wire.sendMetadataData(0, this.meta.raw.length, this.meta.raw);
                record.sentMetadata = true;
            }
            if (!this.metadataReady && !record.requestedMetadata) {
                devlog('[Package] sendMetadataRequest', { peerId });
                record.wire.sendMetadataRequest(0);
                record.requestedMetadata = true;
            }
            if (this.isSeeding()) {
                devlog('[Package] sendUnchoke+Bitfield', { peerId });
                record.wire.sendUnchoke();
                record.wire.sendBitfield(this._bitfieldBytes());
            } else {
                devlog('[Package] sendInterested', { peerId });
                record.wire.sendInterested();
                // Pump requests in case peer is already unchoked from previous session
                this._pumpRequests();
            }
        }
    }

    detachPeer(peerId) {
        this.peers.delete(peerId);
        this.peerPieceInterest.delete(peerId);
        this.peerAvailability.delete(peerId);
        if (this.client?.peerPackages instanceof Map) {
            this.client.peerPackages.delete(peerId);
        }
    }

    _announcePackage(record) {
        if (!record?.wire || record.announced) return;
        if (!this._eidBytes) {
            this._eidBytes = fromHex(this.eid);
        }
        record.wire.eid = this._eidBytes;
        try {
            record.wire.sendFullIdExchange();
        } catch (err) {
            devlog('[Package]', 'failed to announce package via fullId', err?.message);
        }
        record.announced = true;
    }

    handlePeerWireMessage(peerId, message = {}) {
        if (this.destroyed) return;
        const peer = this.peers.get(peerId);
        if (!peer) return;

        if (message.fullInfoHash) {
            const announcedEid = toHex(message.fullInfoHash);
            if (announcedEid === this.eid && !peer.announced) {
                this.attachPeer(peerId, this.client?.dht?.getPeerProtocols?.(peerId));
            }
        }

        if (message.metadataRequest?.piece === 0 && this.meta?.raw && peer.wire) {
            peer.wire.sendMetadataData(0, this.meta.raw.length, this.meta.raw);
            peer.sentMetadata = true;
        }
        if (message.metadataData?.data && !this.metadataReady) {
            this.setMetadataFromBuffer(message.metadataData.data);
        }

        if (typeof message.id === 'number') {
            switch (message.id) {
                case WIRE_MSG.CHOKE:
                    peer.choked = true;
                    break;
                case WIRE_MSG.UNCHOKE:
                    peer.choked = false;
                    this._pumpRequests();
                    break;
                case WIRE_MSG.INTERESTED:
                    if (this.isSeeding() && peer.wire) peer.wire.sendUnchoke();
                    break;
                case WIRE_MSG.BITFIELD:
                    this.peerAvailability.set(peerId, message.bitfield);
                    this._pumpRequests();
                    break;
                case WIRE_MSG.HAVE:
                    this._recordPeerHave(peerId, message.index);
                    this._pumpRequests();
                    break;
                case WIRE_MSG.REQUEST:
                    if (this.isSeeding()) this._sendPiece(peer, message);
                    break;
                case WIRE_MSG.PIECE:
                    this.receiveBlock(peerId, message);
                    break;
                default:
                    break;
            }
        }
    }

    setMetadataFromBuffer(buffer) {
        try {
            const normalized = normalizeToUint8Array(buffer);
            const parsed = bdecode(normalized);
            this._applyMetadata({ raw: normalized, parsed });
            if (this.isDownloading()) {
                this._pumpRequests();
            }
        } catch (err) {
            devlog('[Package]', 'failed to parse metadata buffer', err?.message);
        }
    }

    _recordPeerHave(peerId, index) {
        if (typeof index !== 'number') return;
        const set = this.peerPieceInterest.get(peerId) || new Set();
        set.add(index);
        this.peerPieceInterest.set(peerId, set);
    }

    _sendPiece(peer, message) {
        if (!peer?.wire) return;
        const { index, begin = 0, length } = message;
        const piece = this.pieceStore.get(index);
        if (!piece) return;
        const size = typeof length === 'number' && length > 0 ? length : piece.length - begin;
        const chunk = piece.subarray(begin, begin + size);
        peer.wire.sendPiece(index, begin, chunk);
        this.emit('upload', { peerId: peer.peerId, index, length: chunk.length });
    }

    receiveBlock(peerId, message) {
        if (!message.block || typeof message.index !== 'number') return;
        const index = message.index;
        const begin = message.begin || 0;
        const block = message.block;
        const pieceLength = this._pieceSize(index);
        let state = this.inflightPieces.get(index);
        if (!state) {
            state = { buffer: new Uint8Array(pieceLength), received: 0, peerId };
            this.inflightPieces.set(index, state);
        }
        state.buffer.set(block, begin);
        state.received += block.length;
        
        // Clean up pendingPieces for this peer
        const peer = this.peers.get(peerId);
        if (peer?.pendingPieces) {
            peer.pendingPieces.delete(index);
        }
        
        if (state.received >= pieceLength) {
            this.inflightPieces.delete(index);
            this._verifyAndStorePiece(index, state.buffer).then(() => {
                this._pumpRequests();
            }).catch(err => {
                devlog('[Package]', 'piece verify failed', err?.message);
                this.inflightPieces.delete(index);
                // Retry the piece
                this._pumpRequests();
            });
        }
    }

    async _verifyAndStorePiece(index, buffer) {
        const expected = this.pieceHashes[index];
        if (expected) {
            const digest = sha256(buffer);
            if (!bufferEquals(digest, expected)) {
                throw new Error(`Piece ${index} hash mismatch`);
            }
        }
        this._storePiece(index, buffer);
    }

    _bitfieldBytes() {
        const bytes = new Uint8Array(Math.ceil(this.bitfield.length / 8));
        this.bitfield.forEach((bit, idx) => {
            if (bit) {
                const byteIndex = idx >> 3;
                const bitOffset = 7 - (idx % 8);
                bytes[byteIndex] |= (1 << bitOffset);
            }
        });
        return bytes;
    }

    _pumpRequests() {
        if (this.destroyed || this.paused) return;
        if (!this.metadataReady || !this.isDownloading()) return;
        
        // Keep requesting pieces until we've filled up all peer request queues
        let madeProgress = true;
        while (madeProgress) {
            madeProgress = false;
            const nextPiece = this._nextMissingPiece();
            if (nextPiece === -1) {
                // Check if all pieces are complete
                if (this.isComplete() && !this.done) {
                    this.done = true;
                    this.emit('done');
                }
                return;
            }

            for (const peer of this.peers.values()) {
                if (!peer.wire || peer.choked) continue;
                if (peer.pendingPieces.size >= MAX_REQUESTS_PER_PEER) continue;
                if (this.inflightPieces.has(nextPiece)) break; // Already requested this piece
                
                peer.pendingPieces.add(nextPiece);
                const length = this._pieceSize(nextPiece);
                peer.wire.sendRequest(nextPiece, 0, length);
                this.inflightPieces.set(nextPiece, { buffer: new Uint8Array(length), received: 0, peerId: peer.peerId });
                madeProgress = true;
                break; // Move to next piece
            }
        }
    }

    _nextMissingPiece() {
        // First, check if there are any selections and prioritize those
        // Sort selections by priority (higher first) and check pieces in selection order
        if (this._selections.length > 0) {
            for (const selection of this._selections) {
                for (let i = selection.from + selection.offset; i <= selection.to; i++) {
                    if (this.bitfield[i]) continue;
                    if (this.inflightPieces.has(i)) continue;
                    return i;
                }
            }
        }
        
        // Fall back to linear scan for any missing piece
        for (let i = 0; i < this.bitfield.length; i++) {
            if (this.bitfield[i]) continue;
            if (this.inflightPieces.has(i)) continue;
            return i;
        }
        return -1;
    }
}