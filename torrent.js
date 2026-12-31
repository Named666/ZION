import { File } from 'zion/file.js';
import { bdecode, devlog, fromHex, toHex } from 'zion/utils.js';
import { EventEmitter } from 'zion/event-emitter.js';
import { WIRE_MSG } from 'zion/wire.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { computeTorrentInfoHash, sha256 } from 'zion/magnet.js';

const DEFAULT_PIECE_LENGTH = 16 * 1024;
const MAX_REQUESTS_PER_PEER = 6;          // Conservative limit per peer to avoid overwhelming datachannel
const HEX_PATTERN = /^[0-9a-fA-F]+$/;
const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

// Swarm download constants
const REQUEST_TIMEOUT_MS = 5000;          // 5 seconds - balance between retry speed and not being too aggressive
const MAX_PARALLEL_REQUESTS = 16;         // Lower global limit - datachannels are slower than TCP
const ENDGAME_THRESHOLD = 10;             // When <= this many pieces remain, enter endgame mode
const TIMEOUT_CHECK_INTERVAL = 1000;      // Check for timeouts every second
const RARITY_WEIGHT = 0.36;               // Weight for piece rarity in selection (0-1)
const PLAYBACK_WEIGHT = 0.72;             // Weight for distance to playback position (0-1)
const PUMP_INTERVAL_MS = 100;             // Minimum time between pump cycles to prevent flooding
const DATACHANNEL_BUFFER_THRESHOLD = 64 * 1024; // 64KB - don't send if bufferedAmount exceeds this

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
                devlog('[Torrent] normalizeToUint8Array: hex parse failed, falling back to UTF-8', err?.message);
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

export class Torrent extends EventEmitter {
    constructor(info_hash, client, opts = {}) {
        super();
        this.client = client;
        this.info_hash = (typeof info_hash === 'string' ? info_hash : toHex(info_hash)).toLowerCase();
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(this.info_hash)) throw new Error('Expected a 20-byte or 32-byte info_hash');
        this.pieceHashLength = this.info_hash.length / 2;
        this.infoHash = this.info_hash; // Alias for WebTorrent compatibility
        this.magnet = opts.magnet || null;
        this.trackers = opts.trackers || [];
        this.mode = opts.mode || (opts.meta?.isLocal ? 'seeding' : 'downloading');

        this.meta = opts.meta || null;
        this.raw = opts.meta?.raw || null;
        this.parsedInfo = opts.meta?.parsed?.info || null;
        this.name = opts.meta?.parsed?.info?.name || this.info_hash;

        this.pieceLength = opts.meta?.pieceLength || opts.pieceLength || DEFAULT_PIECE_LENGTH;
        this.length = 0;
        this.totalPieces = 0;
        this.lastPieceLength = this.pieceLength;
        this.pieceHashes = [];

        /**
         * Files of the torrent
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

        // Swarm download state
        this._pendingBitfields = new Map();       // Map<peerId, Uint8Array> - bitfields received before init
        this._inflightRequests = new Map();       // Map<pieceIndex, {peerId, requestedAt, begin, length}>
        this._peerLatency = new Map();            // Map<peerId, latencyMs> - estimated peer latency
        this._pieceRarity = [];                   // Array<count> - how many peers have each piece
        this._playbackPosition = 0;              // Current playback piece index for streaming
        this._endgameMode = false;               // True when in endgame mode
        this._timeoutCheckTimer = null;          // Interval timer for checking request timeouts
        this._swarmInitialized = false;          // Track if swarm has been initialized
        this._pumpScheduled = false;             // Debounce flag for pump requests
        this._lastPumpTime = 0;                  // Timestamp of last pump for rate limiting
        this._pumpTimer = null;                  // Timer for scheduled pump

        this.sourceFiles = opts.filesSource || null;
        this._info_hashBytes = null;

        // Stats
        this.received = 0;
        this.uploaded = 0;

        // Allow unlimited listeners for streaming scenarios
        this.setMaxListeners(0);

        // Listen for peer disconnection from DHT
        this._onPeerLost = (peerId) => {
            if (this.peers.has(peerId)) {
                devlog('[Torrent] Peer lost from DHT:', peerId.slice(0, 8));
                this.detachPeer(peerId);
            }
        };
        if (this.client?.dht) {
            this.client.dht.on('peerLost', this._onPeerLost);
        }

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
        this.name = info.name || this.info_hash;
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
        if (this.pieceHashLength === 20 && this.pieceHashes.length !== Math.ceil(this.length / this.pieceLength)) throw new Error('Invalid BitTorrent piece hash count');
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
                path: [info.name || this.info_hash],
                name: info.name || this.info_hash,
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

        // Initialize piece rarity array
        this._pieceRarity = new Array(this.totalPieces).fill(0);

        // Auto-select all files for download by default (per-file pause/deselect
        // will remove them from the selection set via setFileSelected)
        for (const file of this.files) file.selected = true;
        this._recomputeSelections();

        this.emit('metadata', this);
        this.emit('ready');
        
        // Initialize swarm if we're downloading and have peers
        if (this.isDownloading() && this.peers.size > 0) {
            this._initSwarm();
        }
    }

    _splitPieceHashes(buffer) {
        if (!buffer) return [];
        const bytes = normalizeToUint8Array(buffer);
        const width = this.pieceHashLength;
        if (bytes.length % width !== 0) throw new Error('Invalid piece hash table length');
        const hashes = [];
        for (let i = 0; i < bytes.length; i += width) {
            hashes.push(bytes.slice(i, i + width));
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

    async _digestPiece(buffer) {
        return this.pieceHashLength === 20 ? sha1(buffer) : sha256(buffer);
    }

    async _finalizePiece(index, buffer) {
        const expectedLength = this._pieceSize(index);
        let data = buffer;
        if (buffer.length !== expectedLength) {
            data = new Uint8Array(expectedLength);
            data.set(buffer.subarray(0, expectedLength));
        }
        const expectedHash = this.pieceHashes[index];
        if (this.pieceHashLength === 20 && (!expectedHash || buffer.length !== expectedLength)) throw new Error('Invalid BitTorrent piece');
        if (expectedHash) {
            const digest = await this._digestPiece(data);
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
                    devlog('[Torrent]', 'sendHave error', err?.message);
                }
            }
        }

        this._checkDone();
    }

    /**
     * Check if files/torrent are done downloading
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

        // Check if entire torrent is done
        // Only selected files block completion (deselected files are skipped)
        const activeFiles = this.files.filter(f => f.selected !== false);
        const allDone = activeFiles.length > 0 && activeFiles.every(file => file.done);
        if (!this.done && allDone) {
            this.done = true;
            this.mode = 'seeding';
            this.emit('done', this);
        }

        this._gcSelections();
    }

    async getPieceData(index) {
        if (this.destroyed) throw new Error('Torrent is destroyed');
        if (this.pieceStore.has(index)) {
            return this.pieceStore.get(index);
        }
        return new Promise((resolve, reject) => {
            if (this.destroyed) return reject(new Error('Torrent is destroyed'));
            const waiters = this.waitingPieces.get(index) || [];
            waiters.push(resolve);
            this.waitingPieces.set(index, waiters);
        });
    }

    /**
     * Destroy the torrent and cleanup resources
     */
    destroy(cb) {
        if (this.destroyed) {
            if (cb) queueMicrotask(cb);
            return;
        }
        this.destroyed = true;

        // Stop timeout checker
        this._stopTimeoutChecker();

        // Remove peerLost listener
        if (this._onPeerLost && this.client?.dht) {
            this.client.dht.off('peerLost', this._onPeerLost);
            this._onPeerLost = null;
        }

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
        this._inflightRequests.clear();
        this.pieceStore.clear();

        // Clear swarm state
        this._pendingBitfields.clear();
        this._peerLatency.clear();
        this._pieceRarity = [];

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
        if (this.destroyed) throw new Error('Torrent is destroyed');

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
        if (this.destroyed) throw new Error('Torrent is destroyed');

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

    // --- Per-file download control ---

    /**
     * Rebuild the plain (non-stream) selections from the selected files.
     * Stream selections (from FileIterator) are preserved untouched.
     * Adjacent file piece ranges are merged to reduce selection count.
     */
    _recomputeSelections() {
        if (!this.ready || this.destroyed) return;

        // Keep only stream selections
        this._selections = this._selections.filter(s => s.isStreamSelection);

        // Merge selected files' piece ranges (sorted, coalesced)
        const ranges = [];
        for (const file of this.files) {
            if (!file.selected || file.length === 0) continue;
            const from = file._startPiece;
            const to = file._endPiece;
            const last = ranges[ranges.length - 1];
            if (last && from <= last.to + 1) {
                last.to = Math.max(last.to, to);
            } else {
                ranges.push({ from, to });
            }
        }
        for (const r of ranges) {
            this._selections.push({ from: r.from, to: r.to, offset: 0, priority: 0, notify: null, isStreamSelection: false });
        }

        // Sort by priority descending (consistent with _select)
        this._selections.sort((a, b) => b.priority - a.priority);
        this._updateSelections();
    }

    /**
     * Set of piece indices we are allowed to request, derived from selections.
     * Returns null when ALL pieces are selected (fast path: no filtering).
     * Returns an empty set only when the user deselected everything.
     */
    _allowedPieceSet() {
        if (!this._selections || this._selections.length === 0) return new Set();
        // Fast path: one selection covering every piece
        if (this._selections.length === 1 &&
            this._selections[0].from === 0 &&
            this._selections[0].to >= this.totalPieces - 1) {
            return null;
        }
        const allowed = new Set();
        for (const s of this._selections) {
            for (let i = s.from; i <= s.to; i++) allowed.add(i);
        }
        return allowed;
    }

    /**
     * Select or deselect an individual file for download.
     * Deselecting cancels that file's in-flight piece requests.
     * @param {File|string} fileOrName - File instance, file name, or full path
     * @param {boolean} selected
     */
    setFileSelected(fileOrName, selected) {
        const file = typeof fileOrName === 'string'
            ? this.files.find(f => f.name === fileOrName || f.getPath() === fileOrName)
            : fileOrName;
        if (!file || this.destroyed) return;

        const wasSelected = file.selected !== false;
        file.selected = !!selected;
        if (wasSelected === file.selected) return;

        if (!file.selected) {
            this._cancelFileRequests(file);
        } else if (this.done && !this.isComplete()) {
            // Torrent was marked done while some files were deselected and their
            // pieces are still missing - un-complete and resume downloading.
            this.done = false;
            this.mode = 'downloading';
            this._startTimeoutChecker();
        }

        this._recomputeSelections();
        this.emit('fileSelectionChanged', { file, selected: file.selected });
    }

    /**
     * Cancel all in-flight piece requests for a file's piece range.
     */
    _cancelFileRequests(file) {
        for (let i = file._startPiece; i <= file._endPiece; i++) {
            // Cancel in-flight wire requests (best-effort CANCEL message)
            const inflight = this._inflightRequests.get(i);
            if (inflight) {
                const peer = this.peers.get(inflight.peerId);
                if (peer?.wire) {
                    try {
                        peer.wire.sendCancel(i, inflight.begin || 0, inflight.length || this._pieceSize(i));
                    } catch {}
                }
                this._inflightRequests.delete(i);
            }
            this.inflightPieces.delete(i);
            for (const peer of this.peers.values()) {
                peer.pendingPieces?.delete(i);
            }
        }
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
        devlog('[Torrent] attachPeer', { peerId, hasWire: !!protocols.wire, hasSxrpc: !!protocols.sxrpc });
        
        const existing = this.peers.get(peerId) || {};
        const record = {
            ...existing,
            peerId,
            sxrpc: protocols.sxrpc || existing.sxrpc || null,
            wire: protocols.wire || existing.wire || null,
            requestedMetadata: existing.requestedMetadata || false,
            sentMetadata: existing.sentMetadata || false,
            sentInterested: existing.sentInterested || false,
            choked: existing.choked ?? true,
            announced: existing.announced || false,
            remoteBitfield: existing.remoteBitfield || null,
            pendingPieces: existing.pendingPieces || new Set()
        };
        this.peers.set(peerId, record);
        if (this.client?.peerTorrents instanceof Map) {
            this.client.peerTorrents.set(peerId, this);
        }
        this.emit('peerAttached', peerId);
        this.emit('peersChanged', this.numPeers);

        // Initialize latency estimate for new peer
        if (!this._peerLatency.has(peerId)) {
            // Small images can finish before a first piece RTT is available.
            const rtt = this.client?.dht?.peers?.get(peerId)?.latency;
            this._peerLatency.set(peerId, Number.isFinite(rtt) ? Math.max(1, rtt) : 500);
        }

        // Start Wire handshake if we have a wire protocol but haven't announced yet
        if (record.wire && !record.announced) {
            // Kick the Wire handshake via DHT to initiate the protocol
            if (this.client?.dht?.startWireHandshake) {
                const started = this.client.dht.startWireHandshake(peerId);
                devlog('[Torrent] startWireHandshake', { peerId, started });
            }
        }

        if (record.wire) {
            this._announceTorrent(record);
            if (this.meta?.raw && !record.sentMetadata) {
                devlog('[Torrent] sendMetadataData', { peerId, length: this.meta.raw.length });
                record.wire.sendMetadataData(0, this.meta.raw.length, this.meta.raw);
                record.sentMetadata = true;
            }
            if (!this.metadataReady && !record.requestedMetadata) {
                devlog('[Torrent] sendMetadataRequest', { peerId });
                record.wire.sendMetadataRequest(0);
                record.requestedMetadata = true;
            }
            if (this.isSeeding()) {
                devlog('[Torrent] sendUnchoke+Bitfield', { peerId });
                record.wire.sendUnchoke();
                record.wire.sendBitfield(this._bitfieldBytes());
            } else {
                // Send our bitfield to the peer (so they know what we have)
                if (this.metadataReady) {
                    record.wire.sendBitfield(this._bitfieldBytes());
                }
                // Send interested and wait for unchoke
                devlog('[Torrent] sendInterested', { peerId });
                record.wire.sendInterested();
                record.sentInterested = true;
                
                // Initialize swarm if we have metadata
                if (this.metadataReady && !this._swarmInitialized) {
                    this._initSwarm();
                }
                
                // Pump requests in case peer is already unchoked
                this._pumpRequests();
            }
        }
    }

    detachPeer(peerId) {
        // Clean up any inflight requests from this peer
        for (const [index, request] of this._inflightRequests.entries()) {
            if (request.peerId === peerId) {
                this._inflightRequests.delete(index);
                this.inflightPieces.delete(index);
            }
        }
        
        this.peers.delete(peerId);
        this.peerPieceInterest.delete(peerId);
        this.peerAvailability.delete(peerId);
        this._peerLatency.delete(peerId);
        this._pendingBitfields.delete(peerId);
        
        if (this.client?.peerTorrents instanceof Map) {
            this.client.peerTorrents.delete(peerId);
        }
        
        // Update rarity without this peer
        this._updatePieceRarity();
        
        // Re-pump to redistribute requests to other peers
        this._pumpRequests();
        this.emit('peerDetached', peerId);
        this.emit('peersChanged', this.numPeers);
    }

    _announceTorrent(record) {
        if (!record?.wire || record.announced) return;
        if (!this._info_hashBytes) {
            this._info_hashBytes = fromHex(this.info_hash);
        }
        record.wire.info_hash = this._info_hashBytes;
        try {
            record.wire.sendFullIdExchange();
        } catch (err) {
            devlog('[Torrent]', 'failed to announce torrent via fullId', err?.message);
        }
        record.announced = true;
    }

    handlePeerWireMessage(peerId, message = {}) {
        if (this.destroyed) return;
        let peer = this.peers.get(peerId);
        if (!peer) return;

        if (message.fullInfoHash) {
            const announcedinfo_hash = toHex(message.fullInfoHash);
            if (announcedinfo_hash === this.info_hash && !peer.announced) {
                this.attachPeer(peerId, this.client?.dht?.getPeerProtocols?.(peerId));
                // Re-fetch the (possibly recreated) peer record after attach
                peer = this.peers.get(peerId) || peer;
            }
        }

        if (message.metadataRequest?.piece === 0 && this.meta?.raw && peer.wire) {
            peer.wire.sendMetadataData(0, this.meta.raw.length, this.meta.raw);
            peer.sentMetadata = true;
        }
        if (message.metadataData?.data && !this.metadataReady) {
            this.setMetadataFromBuffer(message.metadataData.data);
            // Initialize swarm after metadata is ready
            if (this.metadataReady) {
                this._initSwarm();
            }
        }

        if (typeof message.id === 'number') {
            switch (message.id) {
                case WIRE_MSG.CHOKE:
                    peer.choked = true;
                    // Don't clear pending - peer may unchoke and resume
                    break;
                case WIRE_MSG.UNCHOKE:
                    peer.choked = false;
                    devlog('[Torrent] Peer unchoked:', peerId.slice(0, 8));
                    this._pumpRequests();
                    break;
                case WIRE_MSG.INTERESTED:
                    // Unchoke if we can serve anything (seeding, or have any pieces)
                    if ((this.isSeeding() || this.bitfield?.some(Boolean)) && peer.wire) {
                        peer.wire.sendUnchoke();
                        if (this.metadataReady) {
                            peer.wire.sendBitfield(this._bitfieldBytes());
                        }
                    }
                    break;
                case WIRE_MSG.NOT_INTERESTED:
                    // Peer is not interested in our pieces
                    break;
                case WIRE_MSG.BITFIELD:
                    // Record the bitfield and update rarity
                    this._recordPeerBitfield(peerId, message.bitfield);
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
                case WIRE_MSG.CANCEL:
                    // Handle cancel requests (endgame mode cleanup)
                    if (peer.pendingPieces) {
                        peer.pendingPieces.delete(message.index);
                    }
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
            const infoDigest = computeTorrentInfoHash(parsed.info);
            if (infoDigest !== this.info_hash) throw new Error('Metadata info_hash mismatch');
            this._applyMetadata({ raw: normalized, parsed });
            if (this.isDownloading()) {
                this._pumpRequests();
            }
        } catch (err) {
            devlog('[Torrent]', 'failed to parse metadata buffer', err?.message);
        }
    }

    _recordPeerHave(peerId, index) {
        if (typeof index !== 'number') return;
        
        // Update peer's known pieces
        let bitfield = this.peerAvailability.get(peerId);
        if (!bitfield) {
            bitfield = new Array(this.totalPieces).fill(false);
        }
        if (index < bitfield.length) {
            bitfield[index] = true;
            this.peerAvailability.set(peerId, bitfield);
        }
        
        // Also track in the old interest set for compatibility
        const set = this.peerPieceInterest.get(peerId) || new Set();
        set.add(index);
        this.peerPieceInterest.set(peerId, set);
        
        // Update rarity
        this._updatePieceRarity();
    }

    _sendPiece(peer, message) {
        if (this.paused || !peer?.wire) return;
        const { index, begin = 0, length } = message;
        const piece = this.pieceStore.get(index);
        if (!piece) return;
        const size = typeof length === 'number' && length > 0 ? length : piece.length - begin;
        const chunk = piece.subarray(begin, begin + size);
        peer.wire.sendPiece(index, begin, chunk);
        this.uploaded += chunk.length;
        this.emit('upload', { peerId: peer.peerId, index, length: chunk.length });
    }

    receiveBlock(peerId, message) {
        if (!message.block || typeof message.index !== 'number') return;
        const index = message.index;
        const begin = message.begin || 0;
        const block = message.block;
        const pieceLength = this._pieceSize(index);
        
        // Update stats
        this.received += block.length;
        this.emit('download', { peerId, index, begin, length: block.length });
        
        // Calculate latency if we tracked this request
        const request = this._inflightRequests.get(index);
        if (request && request.peerId === peerId) {
            const latency = Date.now() - request.requestedAt;
            // Exponential moving average for latency
            const currentLatency = this._peerLatency.get(peerId) || 500;
            this._peerLatency.set(peerId, Math.round(currentLatency * 0.7 + latency * 0.3));
        }
        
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
        
        // Clear from inflight tracking immediately so slot is available
        this._inflightRequests.delete(index);
        
        // Schedule pump request - use setTimeout for better reliability than queueMicrotask
        // This ensures the event loop processes datachannel events between pumps
        if (!this._pumpScheduled) {
            this._pumpScheduled = true;
            setTimeout(() => {
                this._pumpScheduled = false;
                this._pumpRequests();
            }, 0);
        }
        
        if (state.received >= pieceLength) {
            // Clear from tracking
            this.inflightPieces.delete(index);
            
            // In endgame mode, cancel the request from other peers
            if (this._endgameMode) {
                this._cancelEndgamePiece(index, peerId);
            }
            
            this._verifyAndStorePiece(index, state.buffer).catch(err => {
                devlog('[Torrent]', 'piece verify failed', err?.message);
            });
        }
    }

    /**
     * Cancel endgame piece requests from all peers except the one who delivered it
     * @param {number} index - Piece index
     * @param {string} exceptPeerId - Peer who delivered the piece (don't cancel from them)
     */
    _cancelEndgamePiece(index, exceptPeerId) {
        for (const [peerId, peer] of this.peers.entries()) {
            if (peerId === exceptPeerId) continue;
            if (peer.pendingPieces?.has(index) && peer.wire) {
                try {
                    peer.wire.sendCancel?.(index, 0, this._pieceSize(index));
                } catch (err) {
                    // Ignore cancel errors
                }
                peer.pendingPieces.delete(index);
            }
        }
    }

    async _verifyAndStorePiece(index, buffer) {
        const expected = this.pieceHashes[index];
        if (this.pieceHashLength === 20 && (!expected || buffer.length !== this._pieceSize(index))) throw new Error('Invalid BitTorrent piece');
        if (expected) {
            const digest = await this._digestPiece(buffer);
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

    /**
     * Parse a bitfield byte array into a boolean array
     * @param {Uint8Array} bytes - Bitfield bytes from peer
     * @returns {boolean[]} Array of booleans indicating piece availability
     */
    _parseBitfieldBytes(bytes) {
        if (!bytes || !this.totalPieces) return [];
        const result = new Array(this.totalPieces).fill(false);
        for (let i = 0; i < this.totalPieces; i++) {
            const byteIndex = i >> 3;
            const bitOffset = 7 - (i % 8);
            if (byteIndex < bytes.length) {
                result[i] = Boolean(bytes[byteIndex] & (1 << bitOffset));
            }
        }
        return result;
    }

    /**
     * Send our bitfield to all connected peers
     */
    _sendBitfieldToAllPeers() {
        if (!this.metadataReady || this.destroyed) return;
        const bitfieldBytes = this._bitfieldBytes();
        for (const peer of this.peers.values()) {
            if (peer.wire && !peer.choked) {
                try {
                    peer.wire.sendBitfield(bitfieldBytes);
                } catch (err) {
                    devlog('[Torrent] Failed to send bitfield to peer', peer.peerId, err?.message);
                }
            }
        }
    }

    /**
     * Apply any pending bitfields received before metadata was ready
     */
    _applyPendingBitfields() {
        if (!this.metadataReady) return;
        for (const [peerId, bytes] of this._pendingBitfields.entries()) {
            const bitfield = this._parseBitfieldBytes(bytes);
            this.peerAvailability.set(peerId, bitfield);
            this._updatePieceRarity();
        }
        this._pendingBitfields.clear();
    }

    /**
     * Update piece rarity counts based on peer availability
     * Used for rarest-first piece selection
     */
    _updatePieceRarity() {
        if (!this.totalPieces) return;
        this._pieceRarity = new Array(this.totalPieces).fill(0);
        for (const bitfield of this.peerAvailability.values()) {
            if (Array.isArray(bitfield)) {
                for (let i = 0; i < bitfield.length && i < this.totalPieces; i++) {
                    if (bitfield[i]) this._pieceRarity[i]++;
                }
            }
        }
    }

    /**
     * Record a peer's bitfield and update rarity
     * @param {string} peerId 
     * @param {Uint8Array|boolean[]} bitfield 
     */
    _recordPeerBitfield(peerId, bitfield) {
        if (!peerId) return;
        
        // If bitfield is bytes, parse it
        let parsedBitfield;
        if (bitfield instanceof Uint8Array) {
            if (!this.metadataReady) {
                // Store for later processing
                this._pendingBitfields.set(peerId, bitfield);
                return;
            }
            parsedBitfield = this._parseBitfieldBytes(bitfield);
        } else if (Array.isArray(bitfield)) {
            parsedBitfield = bitfield;
        } else {
            return;
        }
        
        this.peerAvailability.set(peerId, parsedBitfield);
        this._updatePieceRarity();
        
        // Update interest based on new bitfield
        this._evaluateAndSignalInterest(peerId);
    }

    /**
     * Evaluate if we're interested in a peer and signal appropriately
     * @param {string} peerId 
     */
    _evaluateAndSignalInterest(peerId) {
        const peer = this.peers.get(peerId);
        if (!peer?.wire || !this.metadataReady) return;
        
        const peerBitfield = this.peerAvailability.get(peerId);
        
        // Check if peer has any *selected* piece we need
        // If we don't have their bitfield, assume they have everything (optimistic)
        const allowed = this._allowedPieceSet();
        let interested = false;
        if (allowed && allowed.size === 0) {
            // Nothing selected - not interested in anything
            interested = false;
        } else if (!peerBitfield || peerBitfield.length === 0) {
            // No bitfield - assume peer might have what we need
            interested = !this.isComplete();
        } else {
            for (let i = 0; i < this.totalPieces; i++) {
                if (!this.bitfield[i] && peerBitfield[i]) {
                    interested = true;
                    break;
                }
            }
        }
        
        // Re-send INTERESTED whenever we're interested but still choked: the
        // initial INTERESTED (sent in attachPeer, possibly before the peer's
        // torrent existed) may have been dropped. INTERESTED is idempotent on
        // the wire, so re-sending is safe and unblocks a stuck choke.
        if (interested && (!peer.sentInterested || peer.choked)) {
            devlog('[Torrent] Sending INTERESTED to', peerId.slice(0, 8), peer.sentInterested ? '(re-send, choked)' : '');
            peer.wire.sendInterested();
            peer.sentInterested = true;
        } else if (!interested && peer.sentInterested) {
            peer.wire.sendNotInterested?.();
            peer.sentInterested = false;
        }
    }

    /**
     * Initialize swarm download - called when metadata is ready
     */
    _initSwarm() {
        if (this._swarmInitialized || this.destroyed) return;
        this._swarmInitialized = true;
        
        devlog('[Torrent] Initializing swarm download', { 
            info_hash: this.info_hash, 
            totalPieces: this.totalPieces,
            peers: this.peers.size 
        });
        
        // Apply any pending bitfields
        this._applyPendingBitfields();
        
        // Send our bitfield to all peers
        this._sendBitfieldToAllPeers();
        
        // Evaluate and signal interest to all peers
        for (const peerId of this.peers.keys()) {
            this._evaluateAndSignalInterest(peerId);
        }
        
        // Start timeout checking
        this._startTimeoutChecker();
        
        // Kick off piece requests
        this._pumpRequests();
    }

    /**
     * Start the interval timer for checking request timeouts
     */
    _startTimeoutChecker() {
        if (this._timeoutCheckTimer) return;
        this._timeoutCheckTimer = setInterval(() => {
            this._checkRequestTimeouts();
        }, TIMEOUT_CHECK_INTERVAL);
    }

    /**
     * Stop the timeout checker
     */
    _stopTimeoutChecker() {
        if (this._timeoutCheckTimer) {
            clearInterval(this._timeoutCheckTimer);
            this._timeoutCheckTimer = null;
        }
    }

    /**
     * Set the current playback position for streaming priority
     * @param {number} pieceIndex - The piece index currently being played
     */
    setPlaybackPosition(pieceIndex) {
        if (typeof pieceIndex !== 'number' || pieceIndex < 0) return;
        this._playbackPosition = Math.min(pieceIndex, this.totalPieces - 1);
        // Re-pump requests to prioritize around new playback position
        this._pumpRequests();
    }

    /**
     * Check for timed-out requests and re-request from different peers
     */
    _checkRequestTimeouts() {
        if (this.destroyed || this.paused) return;
        const now = Date.now();
        const timedOut = [];
        
        for (const [index, request] of this._inflightRequests.entries()) {
            if (now - request.requestedAt > REQUEST_TIMEOUT_MS) {
                timedOut.push({ index, peerId: request.peerId });
            }
        }
        
        // Diagnostic: log state periodically even if no timeouts
        const missing = this.bitfield.filter(b => !b).length;
        if (missing > 0) {
            const peerStates = [];
            for (const [peerId, peer] of this.peers.entries()) {
                peerStates.push({
                    id: peerId.slice(0, 8),
                    choked: peer.choked,
                    hasWire: !!peer.wire,
                    pending: peer.pendingPieces?.size || 0
                });
            }
            devlog('[Torrent] Status:', {
                inflight: this._inflightRequests.size,
                missing,
                done: this.done,
                peers: peerStates
            });
        }
        
        if (timedOut.length > 0) {
            devlog('[Torrent] Request timeouts:', timedOut.length);
            
            for (const { index, peerId } of timedOut) {
                // Remove from inflight tracking
                this._inflightRequests.delete(index);
                this.inflightPieces.delete(index);
                
                // Remove from peer's pending set
                const peer = this.peers.get(peerId);
                if (peer?.pendingPieces) {
                    peer.pendingPieces.delete(index);
                }
                
                // Track timeout for peer latency estimation
                const currentLatency = this._peerLatency.get(peerId) || 1000;
                this._peerLatency.set(peerId, Math.min(currentLatency * 1.5, 10000));
            }
            
            // Re-pump to request from other peers
            this._pumpRequests();
        }
        
        // If we have missing pieces but no inflight requests, try to pump again
        // This handles the case where all peers got choked or disconnected
        if (missing > 0 && this._inflightRequests.size === 0 && !this.done) {
            devlog('[Torrent] No inflight requests but missing pieces - re-evaluating peers');
            // Try to re-establish interest with all peers
            for (const peerId of this.peers.keys()) {
                this._evaluateAndSignalInterest(peerId);
            }
            this._pumpRequests();
        }
    }

    /**
     * Get list of eligible peers sorted by preference (latency, availability)
     * @returns {Array<{peerId: string, peer: Object, bitfield: boolean[]}>}
     */
    _getEligiblePeers() {
        const eligible = [];
        const peersToRemove = [];
        
        for (const [peerId, peer] of this.peers.entries()) {
            if (!peer.wire || peer.choked) continue;
            
            // Check if the underlying datachannel is still open
            const dc = this.client?.dht?.peerSessions?.get(peerId)?.dc;
            if (!dc || dc.readyState !== 'open') {
                // Datachannel is gone or not open, mark for removal
                peersToRemove.push(peerId);
                continue;
            }
            
            // Don't filter by per-peer limit here - let _pumpRequests handle it
            // This allows us to still try peers even if some are at capacity
            
            const bitfield = this.peerAvailability.get(peerId);
            const latency = this._peerLatency.get(peerId) || 500;
            
            eligible.push({ 
                peerId, 
                peer, 
                bitfield: bitfield || [],
                latency,
                pendingCount: peer.pendingPieces?.size || 0
            });
        }
        
        // Clean up stale peers
        for (const peerId of peersToRemove) {
            devlog('[Torrent] Removing stale peer (dc not open):', peerId.slice(0, 8));
            this.detachPeer(peerId);
        }
        
        // Sort by latency (lower is better) then pending count (fewer is better)
        eligible.sort((a, b) => {
            if (a.latency !== b.latency) return a.latency - b.latency;
            return a.pendingCount - b.pendingCount;
        });
        
        return eligible;
    }

    /**
     * Calculate piece priority score (higher = more urgent)
     * @param {number} index - Piece index
     * @returns {number} Priority score
     */
    _calculatePiecePriority(index) {
        let score = 0;
        
        // Distance to playback position (closer = higher priority for streaming)
        const distanceToPlayback = Math.abs(index - this._playbackPosition);
        const playbackScore = Math.max(0, 1000 - distanceToPlayback * 10);
        score += playbackScore * PLAYBACK_WEIGHT;
        
        // Rarity score (rarer pieces get slight priority to avoid bottlenecks)
        const rarity = this._pieceRarity[index] || 0;
        const maxRarity = Math.max(...this._pieceRarity, 1);
        const rarityScore = rarity === 0 ? 0 : (1 - rarity / maxRarity) * 100;
        score += rarityScore * RARITY_WEIGHT;
        
        // Selection priority boost
        for (const selection of this._selections) {
            if (index >= selection.from && index <= selection.to) {
                score += (selection.priority + 1) * 200;
                break;
            }
        }
        
        // Pieces ahead of playback get priority over pieces behind
        if (index >= this._playbackPosition) {
            score += 500;
        }
        
        return score;
    }

    /**
     * Get the next pieces to request, considering priority, availability, and rarity
     * @param {number} count - Maximum number of pieces to return
     * @returns {Array<{index: number, priority: number}>}
     */
    _getNextPieces(count = MAX_PARALLEL_REQUESTS) {
        if (!this.metadataReady || this.destroyed) return [];
        
        const missing = [];
        
        // Build list of missing pieces with priority scores
        for (let i = 0; i < this.totalPieces; i++) {
            // Skip pieces we already have
            if (this.bitfield[i]) continue;
            
            // In normal mode, skip pieces already in-flight (unless endgame)
            if (!this._endgameMode && this._inflightRequests.has(i)) continue;
            
            const priority = this._calculatePiecePriority(i);
            missing.push({ index: i, priority });
        }
        
        // Sort by priority (highest first)
        missing.sort((a, b) => b.priority - a.priority);
        
        // Return top N pieces
        return missing.slice(0, count);
    }

    /**
     * Check if peer has a specific piece
     * @param {string} peerId 
     * @param {number} pieceIndex 
     * @returns {boolean}
     */
    _peerHasPiece(peerId, pieceIndex) {
        const bitfield = this.peerAvailability.get(peerId);
        if (!bitfield) return true; // Assume they have it if we don't know
        return Boolean(bitfield[pieceIndex]);
    }

    /**
     * Check and potentially enter endgame mode
     */
    _checkEndgameMode() {
        if (this._endgameMode) return;
        
        const allowed = this._allowedPieceSet();
        if (allowed && allowed.size === 0) return;
        
        let missingCount = 0;
        for (let i = 0; i < this.totalPieces; i++) {
            if (allowed && !allowed.has(i)) continue;
            if (!this.bitfield[i]) missingCount++;
        }
        
        if (missingCount <= ENDGAME_THRESHOLD && missingCount > 0) {
            this._endgameMode = true;
            devlog('[Torrent] Entering endgame mode with', missingCount, 'pieces remaining');
        }
    }

    /**
     * Main pump function - request missing pieces from multiple peers in parallel
     * Optimized for high throughput with balanced per-peer request distribution
     * Includes rate limiting and datachannel back-pressure handling
     */
    _pumpRequests() {
        if (this.destroyed || this.paused) return;
        if (!this.metadataReady || !this.isDownloading()) return;
        
        // Rate limiting - don't pump too frequently
        const now = Date.now();
        if (now - this._lastPumpTime < PUMP_INTERVAL_MS) {
            // Schedule a pump for later if not already scheduled
            if (!this._pumpTimer) {
                this._pumpTimer = setTimeout(() => {
                    this._pumpTimer = null;
                    this._pumpRequests();
                }, PUMP_INTERVAL_MS - (now - this._lastPumpTime));
            }
            return;
        }
        this._lastPumpTime = now;
        
        // Check if we should enter endgame mode
        this._checkEndgameMode();
        
        // Get eligible peers (sorted by latency, then pending count)
        const eligiblePeers = this._getEligiblePeers();
        if (eligiblePeers.length === 0) {
            // Check why no peers are eligible
            let chokedCount = 0, noWireCount = 0, totalPeers = this.peers.size;
            for (const [peerId, peer] of this.peers.entries()) {
                if (!peer.wire) noWireCount++;
                else if (peer.choked) chokedCount++;
            }
            devlog('[Torrent] No eligible peers:', { total: totalPeers, choked: chokedCount, noWire: noWireCount });
            
            // If we have peers but all are choked, keep trying to signal interest
            if (totalPeers > 0 && chokedCount > 0) {
                for (const peerId of this.peers.keys()) {
                    this._evaluateAndSignalInterest(peerId);
                }
            }
            return;
        }
        
        // Also track peers with unknown bitfields (for fallback)
        const unknownPeers = eligiblePeers.filter(p => !p.bitfield || p.bitfield.length === 0);
        const knownPeers = eligiblePeers.filter(p => p.bitfield && p.bitfield.length > 0);

        // Per-file selection filtering: only request pieces within the allowed set
        const allowed = this._allowedPieceSet();
        if (allowed && allowed.size === 0) {
            devlog('[Torrent] No files selected - nothing to request');
            return;
        }
        
        // Calculate how many requests we can make globally
        const currentInflight = this._inflightRequests.size;
        const maxNew = MAX_PARALLEL_REQUESTS - currentInflight;
        if (maxNew <= 0 && !this._endgameMode) return;
        
        // Build priority-sorted list of missing pieces (by distance to playback position)
        const missing = [];
        for (let i = 0; i < this.totalPieces; i++) {
            // Skip pieces we already have
            if (this.bitfield[i]) continue;
            // Skip pieces already in-flight (unless endgame)
            if (!this._endgameMode && this._inflightRequests.has(i)) continue;
            // Skip if we already have it in pieceStore
            if (this.pieceStore.has(i)) continue;
            // Skip pieces outside the selected file set (per-file pause)
            if (allowed && !allowed.has(i)) continue;
            
            missing.push(i);
        }
        
        // Sort by distance to playback position first, then by priority score
        const playbackPos = this._playbackPosition || 0;
        missing.sort((a, b) => {
            // Pieces ahead of playback position come first
            const aAhead = a >= playbackPos;
            const bAhead = b >= playbackPos;
            if (aAhead !== bAhead) return aAhead ? -1 : 1;
            
            // Then by distance to playback position
            const distA = Math.abs(a - playbackPos);
            const distB = Math.abs(b - playbackPos);
            return distA - distB;
        });
        
        if (missing.length === 0) {
            // Check if all pieces are complete
            if (this.isComplete() && !this.done) {
                this.done = true;
                this._stopTimeoutChecker();
                this.emit('done');
            }
            return;
        }
        
        // Track which peers are busy (have pending requests)
        const peerBusy = new Map(); // peerId -> count of pending requests
        for (const { peerId, peer } of eligiblePeers) {
            peerBusy.set(peerId, peer.pendingPieces?.size || 0);
        }
        
        // Helper to check if a peer's datachannel can accept more data
        const canPeerAcceptRequest = (peer) => {
            // Check if the underlying datachannel has too much buffered data
            try {
                const dc = this.client?.dht?.peerSessions?.get(peer.peerId)?.dc;
                if (dc && dc.bufferedAmount > DATACHANNEL_BUFFER_THRESHOLD) {
                    devlog('[Torrent] Peer datachannel backpressure', peer.peerId.slice(0, 8), 'buffered:', dc.bufferedAmount);
                    return false;
                }
            } catch {}
            return true;
        };
        
        // Helper to assign a piece to the best available peer
        const tryAssign = (pieceIndex) => {
            // First try peers that advertise having this piece
            const candidates = knownPeers.filter(p => {
                if (p.bitfield[pieceIndex] !== true) return false;
                if (p.peer.pendingPieces?.has(pieceIndex)) return false;
                // Per-peer limit to balance load
                const pending = peerBusy.get(p.peerId) || 0;
                if (pending >= MAX_REQUESTS_PER_PEER) return false;
                // Check datachannel back-pressure
                if (!canPeerAcceptRequest(p.peer)) return false;
                return true;
            });
            
            // Sort candidates by pending count (prefer less busy peers)
            candidates.sort((a, b) => {
                const pendingA = peerBusy.get(a.peerId) || 0;
                const pendingB = peerBusy.get(b.peerId) || 0;
                if (pendingA !== pendingB) return pendingA - pendingB;
                return (a.latency || 500) - (b.latency || 500);
            });
            
            // Try each candidate
            for (const { peerId, peer } of candidates) {
                if (this._requestPieceFromPeer(pieceIndex, peerId, peer)) {
                    peerBusy.set(peerId, (peerBusy.get(peerId) || 0) + 1);
                    return true;
                }
            }
            
            // Fallback to unknown peers (they might have it)
            for (let i = 0; i < unknownPeers.length; i++) {
                const { peerId, peer } = unknownPeers[i];
                if (peer.pendingPieces?.has(pieceIndex)) continue;
                const pending = peerBusy.get(peerId) || 0;
                if (pending >= MAX_REQUESTS_PER_PEER) continue;
                if (!canPeerAcceptRequest(peer)) continue;
                
                if (this._requestPieceFromPeer(pieceIndex, peerId, peer)) {
                    peerBusy.set(peerId, pending + 1);
                    return true;
                }
            }
            
            return false;
        };
        
        let requestsMade = 0;
        const maxRequests = this._endgameMode ? (maxNew + ENDGAME_THRESHOLD) : maxNew;
        
        // Request pieces in priority order, distributing across peers
        for (let idx = 0; idx < missing.length && requestsMade < maxRequests; idx++) {
            const pieceIndex = missing[idx];
            
            // In endgame mode, request from multiple peers
            if (this._endgameMode) {
                let endgameRequests = 0;
                for (const { peerId, peer, bitfield } of eligiblePeers) {
                    if (peer.pendingPieces?.has(pieceIndex)) continue;
                    if (bitfield.length > 0 && !bitfield[pieceIndex]) continue;
                    if (!canPeerAcceptRequest(peer)) continue;
                    
                    if (this._requestPieceFromPeer(pieceIndex, peerId, peer)) {
                        endgameRequests++;
                        if (endgameRequests >= 2) break; // Max 2 peers for same piece in endgame (reduced for datachannel)
                    }
                }
                if (endgameRequests > 0) requestsMade++;
            } else {
                if (tryAssign(pieceIndex)) {
                    requestsMade++;
                }
            }
        }
        
        if (requestsMade > 0) {
            devlog('[Torrent] Made', requestsMade, 'piece requests, total inflight:', this._inflightRequests.size, 
                   'peers:', eligiblePeers.length, 'missing:', missing.length);
        }
        
        // If we have more missing pieces and didn't hit our limit, schedule another pump
        // This handles the case where datachannels were back-pressured
        if (missing.length > requestsMade && requestsMade < maxRequests) {
            if (!this._pumpTimer) {
                this._pumpTimer = setTimeout(() => {
                    this._pumpTimer = null;
                    this._pumpRequests();
                }, PUMP_INTERVAL_MS * 2); // Longer delay when back-pressured
            }
        }
    }

    /**
     * Request a specific piece from a specific peer
     * @param {number} pieceIndex - Piece to request
     * @param {string} peerId - Peer ID
     * @param {Object} peer - Peer record
     * @returns {boolean} True if request was made successfully
     */
    _requestPieceFromPeer(pieceIndex, peerId, peer) {
        if (!peer?.wire) return false;
        
        const length = this._pieceSize(pieceIndex);
        try {
            peer.wire.sendRequest(pieceIndex, 0, length);
            if (peer.pendingPieces) peer.pendingPieces.add(pieceIndex);
            
            // Track the request if not already tracked
            if (!this._inflightRequests.has(pieceIndex)) {
                this._inflightRequests.set(pieceIndex, {
                    peerId,
                    requestedAt: Date.now(),
                    begin: 0,
                    length
                });
                this.inflightPieces.set(pieceIndex, { 
                    buffer: new Uint8Array(length), 
                    received: 0, 
                    peerId 
                });
            }
            
            //devlog('[Torrent] Requested piece', pieceIndex, 'from', peerId.slice(0, 8));
            return true;
        } catch (err) {
            devlog('[Torrent] Failed to request piece', pieceIndex, 'from', peerId.slice(0, 8), err?.message);
            return false;
        }
    }

    /**
     * Legacy method - kept for compatibility, now just calls _getNextPieces
     */
    _nextMissingPiece() {
        const pieces = this._getNextPieces(1);
        return pieces.length > 0 ? pieces[0].index : -1;
    }
}
