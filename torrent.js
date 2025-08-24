// Remove duplicated header/import and class definition (cleanup)
// torrent.js
// Modular torrent streaming for any media element (video, img, audio, etc.)

import { DHT } from './dhtNode.js';
import { devlog } from './utils.js';
import { parseMagnet } from './magnet.js';

export class Torrent {
    /**
     * @param {Object} opts
     * @param {string} opts.magnet - Magnet link
     * @param {HTMLElement} [opts.element] - Target element (video, img, audio, etc.)
     * @param {string} [opts.filename] - Optional preferred filename inside the torrent
     * @param {DHT} [opts.node] - Optional existing DHT instance to use
     */
    constructor({ magnet, element, filename, node }) {
        if (!magnet || typeof magnet !== 'string') throw new Error('magnet is required');
        this.magnet = magnet;
        this.element = element || null;
        this.filename = filename || null;
        this.mimeType = null;
    this._chosenMime = null;
        this.node = node || null;

        const tag = this.element && this.element.tagName ? this.element.tagName.toLowerCase() : '';
        this.isVideo = tag === 'video';
        this.isImage = tag === 'img' || tag === 'image';
        this.isAudio = tag === 'audio';

        this.infoHash = null;
        this.pieces = new Map();
        this.totalPieces = 0;
        this.pieceLength = 1 << 20;
        this.fileList = [];
        this.fileInfo = null;
        this.filePieceRange = null;
        this.metadataReady = false;
        this._downloadUrl = null;
        this._downloadReady = false;
        this._nextToAppend = 0;
        this._shouldEndStream = false;

        this.mediaSource = null;
        // Use a single SourceBuffer attached to the MediaSource.
        this.sourceBuffer = null;

        this._pieceWaiters = new Map();
        // Do not buffer pieces before metadata: ignore early pieces and let
        // the missing-piece requester fetch them once metadata is available.
        this._mediaReadyPromise = null;
        this._mediaReadyResolve = null;

        // If we have a media element, proactively create the MediaSource so its
        // 'sourceopen' lifecycle happens before pieces arrive. This prevents a
        // race where data arrives before the SourceBuffer is created.
        if ((this.isVideo || this.isAudio) && this.element) {
            try { this._setupMediaSource(); } catch (e) {}
        }

        this._init();
    }

    async _init() {
        this.infoHash = parseMagnet(this.magnet);
        if (!this.node) {
            this.node = new DHT();
        }

        const handleMetadata = async (infoHash, meta) => {
            if (!infoHash || infoHash.toLowerCase() !== this.infoHash) return;
            if (!meta.hashAlgo) return;
            console.log('Handling metadata for:', infoHash, meta);
            try {
                const normalized = this._normalizeMetadata(meta);
                if (!normalized) return;
                this.fileList = normalized.fileList;
                let fileInfo = this._selectFileInfo(normalized.parsed, this.filename);
                if (!fileInfo && normalized.fileList.length > 0) {
                    if (this.isVideo) {
                        const prefer = ['.mp4', '.webm', '.m4v', '.mov'];
                        const hit = normalized.fileList.find(f => typeof f.name === 'string' && prefer.some(ext => f.name.toLowerCase().endsWith(ext)));
                        if (hit) {
                            const parsed = normalized.parsed;
                            if (parsed.info.files && parsed.info.files.length) {
                                let running = 0;
                                for (let i = 0; i < parsed.info.files.length; i++) {
                                    const f = parsed.info.files[i];
                                    const path = Array.isArray(f.path) ? f.path.join('/') : f.path;
                                    if (path === hit.name) { fileInfo = { index: i, length: f.length >>> 0, path, offset: running }; break; }
                                    running += f.length >>> 0;
                                }
                            } else if (parsed.info.name === hit.name) {
                                fileInfo = { index: 0, length: parsed.info.length >>> 0, path: parsed.info.name, offset: 0 };
                            }
                        }
                    }
                    if (!fileInfo) {
                        const first = normalized.fileList[0];
                        fileInfo = { index: 0, length: first.length, path: first.name, offset: 0 };
                    }
                }
                this.fileInfo = fileInfo || null;

                if (normalized.parsed && normalized.parsed.info && normalized.parsed.info['piece length']) {
                    this.pieceLength = normalized.parsed.info['piece length'];
                }
                if (this.fileInfo) {
                    const start = Math.floor(this.fileInfo.offset / this.pieceLength);
                    const end = Math.ceil((this.fileInfo.offset + this.fileInfo.length) / this.pieceLength);
                    this.filePieceRange = { start, end };
                    this.totalPieces = Math.max(0, end - start);
                    // Do not request pieces until media source / sourceBuffer is ready.
                    this.metadataReady = true;
                    // Initialize playback position and trigger piece requests so swarm begins downloading
                    try { this.node.setPlaybackPosition(this.infoHash, 0); } catch (e) {}
                    if (typeof this.node._requestMissingPiecesAsync === 'function') {
                        try { this.node._requestMissingPiecesAsync(this.infoHash); } catch (e) {}
                    }
                    const totalLength = this._totalTorrentLength(normalized.parsed);
                    if (totalLength && this.pieceLength) {
                        const torrentTotalPieces = Math.ceil(totalLength / this.pieceLength);
                        if (typeof this.node.startSwarm === 'function') {
                            try { this.node.startSwarm(this.infoHash, torrentTotalPieces, this.pieceLength); } catch {}
                        }
                    }
                }
            } catch (e) {
                console.error('metadata handling error:', e);
            }
        };

        this.node.on('metadata', handleMetadata);
        try {
            if (typeof this.node.getMetadata === 'function') {
                const cached = this.node.getMetadata(this.infoHash);
                if (cached) handleMetadata(this.infoHash, { parsed: { info: cached } });
            }
        } catch {}

        // Accept multiple 'download' emit signatures from the DHT and be resilient to order.
        // Possible signatures seen in the wild:
        //  - (pieceIndex, data, totalPieces)
        //  - (pieceIndex, data, totalPieces, infoHash)
        //  - (infoHash, pieceIndex, data, totalPieces)
        // The handler below normalizes these variants and then processes pieces that belong
        // to this Torrent's filePieceRange.
        const _downloadHandler = (pieceIndex, data, totalPieces, infoHash) => {

            //try { console.debug && console.debug('[Torrent] _downloadHandler', { pieceIndex, totalPieces, infoHash, data }); } catch (e) {}

            if (infoHash && this.infoHash && String(infoHash).toLowerCase() !== this.infoHash) {
                console.error('[Torrent] _downloadHandler: infoHash mismatch', { infoHash, thisInfoHash: this.infoHash });
                return;
            }
            if (!this.filePieceRange) {
                // Metadata hasn't arrived yet; ignore early pieces. The missing-piece
                // requester will fetch required pieces once metadata is available.
                try { console.debug && console.debug('[Torrent] _downloadHandler: metadata not ready, ignoring early piece', { pieceIndex, len: data && data.length }); } catch (e) {}
                return;
            }
            if (!Number.isFinite(pieceIndex)) {
                console.error('[Torrent] _downloadHandler: invalid pieceIndex', { pieceIndex, totalPieces, infoHash, data });
                return;
            }
            // pieceIndex is absolute across the torrent; ensure it maps into this file's piece range
            if (pieceIndex < this.filePieceRange.start || pieceIndex >= this.filePieceRange.end) {
                console.error('[Torrent] _downloadHandler: pieceIndex out of range', { pieceIndex, totalPieces, infoHash, data });
                return;
            }
            const relIndex = pieceIndex - this.filePieceRange.start;
            if (!this.pieces.has(relIndex)) {
                this.pieces.set(relIndex, data);
                //try { console.debug && console.debug('[Torrent] stored piece', { relIndex, absIndex: pieceIndex, len: data && data.length }); } catch (e {}
                // Ensure the media element is pointed at THIS MediaSource's blob URL.
                // Always set/reuse a single blob URL per MediaSource instance so we
                // can reliably append into the SourceBuffer associated with the element.
                // try {
                //     // Best-effort autoplay nudge when a small buffer exists.
                //     try {
                //         const el = this.element;
                //         const have = this.pieces.size;
                //         const total = this.totalPieces || 0;
                //         const threshold = Math.min(3, Math.max(1, total));
                //         if ((this.isVideo || this.isAudio) && el && have >= threshold && el.paused) {
                //             try { this._tryPlay(el); } catch (e) {}
                //         }
                //     } catch (e) {}
                // } catch (e) {}
                // If playback hasn't started or we're not appending yet, consider jumping to a contiguous
                // run that includes this piece so playback can begin even if earlier pieces are missing.
                try {
                    // Only auto-jump when a media element is present and likely paused/not yet playing
                    const el = this.element;
                    const shouldConsiderJump = !!el && (el.paused || (typeof el.readyState === 'number' && el.readyState < 3));
                    if (shouldConsiderJump) {
                        // Find the smallest index of a contiguous run ending at relIndex
                        let start = relIndex;
                        while (start > 0 && this.pieces.has(start - 1)) start--;
                        // Only jump forward (don't move backwards past current _nextToAppend unless nothing appended)
                        if (typeof this._nextToAppend !== 'number' || start > this._nextToAppend || !this.pieces.has(this._nextToAppend)) {
                            this._nextToAppend = start;
                            try { console.debug && console.debug('[Torrent] auto-jump _nextToAppend to', this._nextToAppend); } catch (e) {}
                            this._appendAvailablePieces();
                        }
                    }
                } catch (e) {}
                this._onPieceReceived(relIndex);
            } else {
                try { console.debug && console.debug('[Torrent] duplicate piece ignored', { relIndex }); } catch (e) {}
            }
        };


        this.node.on('download', _downloadHandler);

        this.node.on('done', (infoHash) => {
            if (!infoHash || infoHash.toLowerCase() !== this.infoHash) return;
            this._onAllPiecesDownloaded();
        });

        if (typeof this.node.requestMetadata === 'function') {
            this.node.requestMetadata(this.infoHash);
        }
        if (typeof this.node.getTrackerPeers === 'function') {
            try { this.node.getTrackerPeers(this.magnet); } catch {}
        }
    }

    _setupMediaSource() {
        if (typeof window === 'undefined' || typeof document === 'undefined' || !this.element) return Promise.resolve();
        if (this._mediaReadyPromise) return this._mediaReadyPromise;
        // clear any previous single sourceBuffer reference so _setupMediaSource always starts fresh
        this.sourceBuffer = null;
        //this.mediaSource = new MediaSource();
        //this._mediaReadyPromise = new Promise((resolve) => { this._mediaReadyResolve = resolve; });
        // Track if the SourceBuffer is still usable. When a SourceBuffer is removed
        // from its MediaSource (browser internals), appends will throw InvalidStateError.
        // Use this flag to prevent appending into a dead SourceBuffer and to trigger
        // a controlled recreation of the MediaSource.
        // this._sourceBufferValid = true;
        // Create an object URL for the MediaSource and attach it to the element.
        // Many embeders expect the Torrent implementation to attach the MediaSource so
        // that the 'sourceopen' event will fire and a SourceBuffer can be created.
    try {
        if (typeof URL !== 'undefined') {
            if (this._mediaBlobUrl) {
                try { URL.revokeObjectURL(this._mediaBlobUrl); } catch (e) {}
            }
            this._mediaBlobUrl = URL.createObjectURL(this.mediaSource);
            try { if (this.element && 'src' in this.element) this.element.src = this._mediaBlobUrl; } catch (e) {}
        }
    } catch (e) {}
    this.mediaSource.addEventListener('sourceopen', () => {
        try {
            const ms = this.mediaSource;
            if (!ms || ms.readyState !== 'open') {
                console.error('MediaSource not open in sourceopen handler; current readyState=', ms && ms.readyState);
                //setTimeout(() => { try { this._recreateMediaSource(); } catch (e) { console.error('recreate failed', e); } }, 100);
                return;
            }

            // Per-request: create a single SourceBuffer with the specific codec.
            const mime = 'video/mp4';
            let sb = null;
                try {
                    sb = ms.addSourceBuffer('video/mp4');
                } catch (err1) {
                    try {
                        sb = ms.addSourceBuffer(mime);
                    } catch (err2) {
                        try { sb = ms.addSourceBuffer('video/mp4'); } catch (e) { sb = null; }
                    }
                }

            if (!sb) {
                console.error('Failed to create a SourceBuffer for MediaSource, recreating later');
                //setTimeout(() => { try { this._recreateMediaSource(); } catch (e) { console.error('recreate failed', e); } }, 100);
                return;
            }

            this.sourceBuffer = sb;
            this._sourceBufferValid = true;
            this._chosenMime = mime;
            try { if (this._mediaReadyResolve) this._mediaReadyResolve(); } catch (e) {}

            // Register handlers for the single SourceBuffer
            try { this._registerSourceBuffer(sb); } catch (e) {}

            // this._appendAvailablePieces();
        } catch (e) {
            console.error('Failed to create SourceBuffer:', e);
            return;
        }
    });
        this.mediaSource.addEventListener('error', (e) => {
            console.error('MediaSource error:', e);
        });
        // Seeking handler: update playback position when user seeks on the element.
        if ((this.isVideo || this.isAudio) && this.element) {
            this.element.addEventListener('seeking', () => {
                if (!this.metadataReady || !this.fileInfo || !this.filePieceRange) return;
                const duration = this.element.duration;
                if (!isFinite(duration) || duration <= 0) return;
                const seekTime = this.element.currentTime;
                const fileLength = this.fileInfo.length;
                const fileOffset = this.fileInfo.offset;
                const pieceLength = this.pieceLength;
                const byteOffset = Math.floor((seekTime / duration) * fileLength) + fileOffset;
                const absPieceIndex = Math.floor(byteOffset / pieceLength);
                const relPieceIndex = absPieceIndex - this.filePieceRange.start;
                if (relPieceIndex < 0 || relPieceIndex >= this.totalPieces) return;
                try { this.node.setPlaybackPosition(this.infoHash, relPieceIndex); } catch (e) {}
                this._nextToAppend = relPieceIndex;
                if (typeof this.node._requestMissingPiecesAsync === 'function') {
                    try { this.node._requestMissingPiecesAsync(this.infoHash); } catch {}
                }
                // this._appendAvailablePieces();
            });
        }

        return this._mediaReadyPromise;
    }

    _registerSourceBuffer(sb) {
        try {
            sb.addEventListener('error', (e) => {
                console.error('SourceBuffer error:', e);
                // If the buffer appears removed, mark invalid and recreate
                try {
                    try { void sb.buffered; } catch (inner) {
                        this._sourceBufferValid = false;
                        //setTimeout(() => { try { this._recreateMediaSource(); } catch (err) { console.error('recreateMediaSource failed', err); } }, 200);
                        return;
                    }
                } catch (e2) {}
                this._sourceBufferValid = false;
                //setTimeout(() => { try { this._recreateMediaSource(); } catch (err) { console.error('recreateMediaSource failed', err); } }, 200);
            });
        } catch (e) {}

        try {
            sb.addEventListener('updateend', () => {
                try {
                    const sbLocal = sb;
                    const el = this.element;
                    // reading buffered/updating can throw if buffer was removed -> prune
                    try {
                        for (let i = 0; i < sbLocal.buffered.length; i++) { /* no-op */ }
                    } catch (inner) {
                        this._sourceBufferValid = false;
                        //setTimeout(() => { try { this._recreateMediaSource(); } catch (err) { console.error('recreateMediaSource failed', err); } }, 200);
                        return;
                    }
                    // if (el && el.paused) {
                    //     try { this._tryPlay(el); } catch (e) {}
                    // }
                } catch (e) { console.debug && console.debug('[Torrent] updateend handler error', e); }
                try {
                    let updating = false;
                    try { updating = !!sb.updating; } catch (inner) { updating = false; }
                    if (this._shouldEndStream && this.mediaSource && this.mediaSource.readyState === 'open' && !updating) {
                        try { this.mediaSource.endOfStream(); } catch (e) { console.debug && console.debug('[Torrent] endOfStream error', e); }
                        this._shouldEndStream = false;
                    }
                } catch (e) { console.debug && console.debug('[Torrent] endOfStream check failed', e); }

                // this._appendAvailablePieces();
            });
        } catch (e) {}
    }

    // Try to cleanly recreate the MediaSource and SourceBuffer if the current
    // one becomes unusable (removed by the browser, ended state, etc.). This
    // revokes the previous blob URL and re-runs _setupMediaSource to create
    // a fresh MediaSource attached to the element.
    _recreateMediaSource() {
        try {
            // If we previously created a blob URL specifically for this MediaSource, revoke it.
            // Otherwise do not touch the element.src as embedding code may manage it.
            if (this._mediaBlobUrl && typeof URL !== 'undefined') {
                try { URL.revokeObjectURL(this._mediaBlobUrl); } catch (e) {}
            }
            this._mediaBlobUrl = null;
        } catch (e) {}

        try {
            // clear references so _setupMediaSource will create new ones
            // Abort existing source buffer if present
            try {
                if (this.sourceBuffer) {
                    try { this.sourceBuffer.abort && this.sourceBuffer.abort(); } catch (e) {}
                }
            } catch (e) {}
        } catch (e) {}

        this.sourceBuffer = null;
        this.mediaSource = null;
        this._mediaBlobUrl = null;
        this._mediaReadyPromise = null;
        this._mediaReadyResolve = null;
        this._sourceBufferValid = false;

        // re-attach a fresh media source
        try { this._setupMediaSource(); } catch (e) { console.error('failed to re-setup media source', e); }
    }

    _appendAvailablePieces() {
        // Ensure media environment and buffers are usable before attempting appends
        if (!this.pieces) return;
        // If source buffers were previously marked invalid, try recreate but still allow
        // attempting to create new buffers on the open MediaSource.
        if (!this._sourceBufferValid) {
            try { console.debug && console.debug('[Torrent] sourceBuffer marked invalid, will attempt recreate'); } catch (e) {}
            //setTimeout(() => { try { this._recreateMediaSource(); } catch (e) {} }, 200);
        }

        // MediaSource must be open for appendBuffer to work
        if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
            try { console.debug && console.debug('[Torrent] mediaSource not open, postponing append'); } catch (e) {}
            return;
        }

        // Ensure our single sourceBuffer exists and isn't updating before appending.
        let playbackRelIndex = 0;
        if (this.node && this.node._playbackPositions && this.node._playbackPositions.has(this.infoHash)) {
            playbackRelIndex = this.node._playbackPositions.get(this.infoHash);
        }
        if (typeof this._nextToAppend !== 'number' || this._nextToAppend < playbackRelIndex) {
            this._nextToAppend = playbackRelIndex;
        }
        // Diagnostic: print loop pre-state
        //try { console.debug && console.debug('[Torrent] _appendAvailablePieces start', { _nextToAppend: this._nextToAppend, totalPieces: this.totalPieces, playbackRelIndex, sourceUpdating: this.sourceBuffer.updating }); } catch (e) {}
        // Batch contiguous pieces into a single append to improve MSE parsing and efficiency.
        const MAX_BATCH_BYTES = 256 * 1024; // 256KB
        // const anyUpdating = () => {
        //     try { return !!(this.sourceBuffer && this.sourceBuffer.updating); } catch (e) { return false; }
        // };
        while (this._nextToAppend < this.totalPieces) {
            if (!this.pieces.has(this._nextToAppend)) break;
            // Previously we required the immediate previous piece to exist before appending.
            // That prevents starting playback when a later contiguous run is available but
            // earlier pieces are missing. Allow appending any contiguous run starting at
            // _nextToAppend so playback can begin from the first available run.
            // (Trimming logic for the file's first piece is still handled below.)
            // collect contiguous pieces up to MAX_BATCH_BYTES
            const parts = [];
            let bytesCollected = 0;
            let idx = this._nextToAppend;
            while (idx < this.totalPieces && this.pieces.has(idx) && bytesCollected < MAX_BATCH_BYTES) {
                parts.push(this.pieces.get(idx));
                bytesCollected += (this.pieces.get(idx) && this.pieces.get(idx).length) || 0;
                idx++;
            }
            if (parts.length === 0) break;
            // Concatenate into one Uint8Array
            let combined = new Uint8Array(bytesCollected);
            let offset = 0;
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                combined.set(p, offset);
                offset += p.length;
            }
            // Now trim combined for first/last file boundaries if necessary
            let toAppend = combined;
            try {
                if (this.fileInfo) {
                    const firstAbs = this.filePieceRange.start + this._nextToAppend;
                    // If we are including the first piece of the file, trim the leading bytes
                    if (this._nextToAppend === 0) {
                        const start = this.fileInfo.offset % this.pieceLength;
                        if (start && toAppend.length > start) {
                            toAppend = toAppend.subarray(start);
                            try { console.debug && console.debug('[Torrent] trimmed first chunk', { start, newLen: toAppend.length }); } catch (e) {}
                        }
                    }
                    // If the batch includes the last piece, trim trailing bytes
                    const lastRel = this._nextToAppend + parts.length - 1;
                    if (lastRel === this.totalPieces - 1) {
                        const pieceAbsIndex = this.filePieceRange.start + lastRel;
                        const pieceEnd = (pieceAbsIndex + 1) * this.pieceLength;
                        const fileEnd = this.fileInfo.offset + this.fileInfo.length;
                        const extra = pieceEnd - fileEnd;
                        if (extra > 0 && toAppend.length > extra) {
                            toAppend = toAppend.subarray(0, Math.max(0, toAppend.length - extra));
                            try { console.debug && console.debug('[Torrent] trimmed last chunk', { extra, newLen: toAppend.length }); } catch (e) {}
                        }
                    }
                }
            } catch (e) { console.debug && console.debug('[Torrent] trim error', e); }

            // If this batch includes the last piece, request endOfStream after updateend
            const lastRel = this._nextToAppend + parts.length - 1;
            if (lastRel === this.totalPieces - 1) {
                this._shouldEndStream = true;
            }

                try {
                    try { console.debug && console.debug('[Torrent] attempting append batch', { relIndex: this._nextToAppend, parts: parts.length, len: toAppend && toAppend.length }); } catch (e) {}
                    // Final defensive checks right before append
                    if (!this.sourceBuffer || !this._sourceBufferValid) {
                        throw new Error('SourceBuffer not valid at append time');
                    }
                    if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
                        throw new Error('MediaSource not open at append time');
                    }

                    // append into the existing single SourceBuffer
                    // console.log(toAppend);
                    // this.sourceBuffer.appendBuffer(toAppend);
                } catch (e) {
                // Handle quota first
                if (e && e.name === 'QuotaExceededError') {
                    try { console.debug && console.debug('[Torrent] appendBuffer quota exceeded, scheduling retry', { relIndex: this._nextToAppend }); } catch (e2) {}
                    setTimeout(() => this._appendAvailablePieces(), 250);
                    break;
                }

                // If the SourceBuffer was removed from the MediaSource the browser will throw InvalidStateError
                const msg = (e && e.message) ? e.message : '';
                if ((e && e.name === 'InvalidStateError') || /removed from the parent media source/.test(msg) || /SourceBuffer/.test(msg)) {
                    try { console.error('[Torrent] appendBuffer InvalidStateError - SourceBuffer appears removed, recreating media source', e); } catch (err) {}
                    this._sourceBufferValid = false;
                    // Recreate media source and schedule a retry of appends
                    //try { this._recreateMediaSource(); } catch (err) { console.error('recreate failed', err); }
                    setTimeout(() => { try { this._appendAvailablePieces(); } catch (err) {} }, 300);
                    break;
                }

                console.error('appendBuffer error:', e);
                try { console.debug && console.debug('[Torrent] appendBuffer error details', e); } catch (e2) {}
                break;
            }
            // advance nextToAppend by number of parts appended
            this._nextToAppend += parts.length;
        }
        //try { console.debug && console.debug('[Torrent] _appendAvailablePieces end', { _nextToAppend: this._nextToAppend }); } catch (e) {}
    }

    _onPieceReceived(pieceIndex) {
        if (this.isVideo || this.isAudio) {
            this._appendAvailablePieces();
            if (typeof this.onBufferUpdate === 'function') {
                this.onBufferUpdate(this.pieces.size, this.totalPieces);
            }
            // Ask the DHT to request any missing pieces near playback position
            try {
                if (typeof this.node._requestMissingPiecesAsync === 'function') {
                    try { this.node._requestMissingPiecesAsync(this.infoHash); } catch (e) {}
                }
            } catch (e) {}
        }
        const waiters = this._pieceWaiters.get(pieceIndex);
        if (waiters && waiters.length) {
            this._pieceWaiters.delete(pieceIndex);
            for (const fn of waiters) {
                try { fn(); } catch {}
            }
        }
    }

    _onAllPiecesDownloaded() {
        const buffers = [];
        for (let i = 0; i < this.totalPieces; i++) {
            let chunk = this.pieces.get(i);
            if (!chunk) continue;
            if (i === 0 && this.fileInfo && (this.fileInfo.offset % this.pieceLength) !== 0) {
                const start = this.fileInfo.offset % this.pieceLength;
                chunk = chunk.subarray(start);
            }
            if (i === this.totalPieces - 1 && this.fileInfo) {
                const pieceAbsIndex = this.filePieceRange.start + i;
                const pieceEnd = (pieceAbsIndex + 1) * this.pieceLength;
                const fileEnd = this.fileInfo.offset + this.fileInfo.length;
                const extra = pieceEnd - fileEnd;
                if (extra > 0) chunk = chunk.subarray(0, Math.max(0, chunk.length - extra));
            }
            buffers.push(chunk);
        }
        const blob = new Blob(buffers, { type: this.mimeType || 'application/octet-stream' });
        if (typeof URL !== 'undefined') {
            if (this._downloadUrl) URL.revokeObjectURL(this._downloadUrl);
            this._downloadUrl = URL.createObjectURL(blob);
        }

        this._downloadReady = true;
        if (this.isImage || this.isAudio) {
            if (this.element) this.element.src = this._downloadUrl;
        }
        if (!this.isVideo && !this.isImage && !this.isAudio) {
            this.download();
            if (this.element && 'src' in this.element) this.element.src = this._downloadUrl;
        }
    }

    _normalizeMetadata(meta) {
        if (!meta) return null;
        const parsed = meta.parsed || (meta.info ? { info: meta.info } : null);
        if (!parsed || !parsed.info) return null;
        const fileList = [];
        if (Array.isArray(parsed.info.files)) {
            for (const f of parsed.info.files) {
                const name = Array.isArray(f.path) ? f.path.join('/') : (f.path || parsed.info.name || '');
                fileList.push({ name, length: f.length >>> 0 });
            }
        } else if (parsed.info.name && parsed.info.length != null) {
            fileList.push({ name: parsed.info.name, length: parsed.info.length >>> 0 });
        }
        return { parsed, fileList };
    }

    _selectFileInfo(parsed, filename) {
        if (!parsed || !parsed.info) return null;
        if (!filename) {
            if (parsed.info.files && parsed.info.files.length) {
                let maxLen = -1, idx = 0, offset = 0, running = 0;
                for (let i = 0; i < parsed.info.files.length; i++) {
                    const f = parsed.info.files[i];
                    const len = f.length >>> 0;
                    if (len > maxLen) { maxLen = len; idx = i; offset = running; }
                    running += len;
                }
                const f = parsed.info.files[idx];
                const path = Array.isArray(f.path) ? f.path.join('/') : f.path;
                return { index: idx, length: f.length >>> 0, path, offset };
            } else if (parsed.info.name) {
                return { index: 0, length: parsed.info.length >>> 0, path: parsed.info.name, offset: 0 };
            }
            return null;
        }
        if (parsed.info.files && parsed.info.files.length) {
            let running = 0;
            for (let i = 0; i < parsed.info.files.length; i++) {
                const f = parsed.info.files[i];
                const path = Array.isArray(f.path) ? f.path.join('/') : f.path;
                if (path === filename) return { index: i, length: f.length >>> 0, path, offset: running };
                running += f.length >>> 0;
            }
        } else if (parsed.info.name && parsed.info.name === filename) {
            return { index: 0, length: parsed.info.length >>> 0, path: parsed.info.name, offset: 0 };
        }
        return null;
    }

    _totalTorrentLength(parsed) {
        if (!parsed || !parsed.info) return 0;
        if (Array.isArray(parsed.info.files) && parsed.info.files.length) {
            return parsed.info.files.reduce((sum, f) => sum + (f.length >>> 0), 0);
        }
        if (parsed.info.length != null) return parsed.info.length >>> 0;
        return 0;
    }

    download() {
        if (!this._downloadReady || !this._downloadUrl) {
            console.warn('File not ready for download yet.');
            return;
        }
        if (typeof document === 'undefined') return;
        const a = document.createElement('a');
        a.href = this._downloadUrl;
        a.download = this.filename || 'download';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => document.body.removeChild(a), 1000);
    }

    // Create an async iterator over the requested file's bytes.
    // Usage: for await (const chunk of torrent.fileStream(filePath)) { ... }
    async *fileStream(filePath, range = null) {
        // filePath should match entry in this.fileList by name
        if (!this.fileList || !this.pieces) return
        const file = this.fileList.find(f => f.name === filePath) || this.fileInfo || null
        if (!file) return

        // compute piece indices relative to this.filePieceRange
        const pieceLen = this.pieceLength || 1
        const fileOffset = file.offset || 0
        const startByte = (range && range.start != null) ? range.start : 0
        const endByte = (range && range.end != null) ? range.end : (file.length - 1)

        const absStart = Math.floor((fileOffset + startByte) / pieceLen)
        const absEnd = Math.floor((fileOffset + endByte) / pieceLen)
        const relStart = Math.max(0, absStart - (this.filePieceRange ? this.filePieceRange.start : 0))
        const relEnd = Math.min(this.totalPieces - 1, absEnd - (this.filePieceRange ? this.filePieceRange.start : 0))

        for (let rel = relStart; rel <= relEnd; rel++) {
            // wait for piece to be present
            if (!this.pieces.has(rel)) {
                await new Promise((resolve) => {
                    let waiters = this._pieceWaiters.get(rel)
                    if (!waiters) { waiters = []; this._pieceWaiters.set(rel, waiters) }
                    waiters.push(() => { resolve() })
                    // also resolve if torrent completes
                    const doneChecker = () => { if (this._downloadReady) resolve() }
                    // simple timeout fallback
                    setTimeout(() => resolve(), 30000)
                })
            }
            const chunk = this.pieces.get(rel)
            if (!chunk) continue

            // Trim first and last pieces to respect file boundaries
            let out = chunk
            const absPieceIndex = (this.filePieceRange ? this.filePieceRange.start : 0) + rel
            if (rel === relStart) {
                const innerStart = (fileOffset + startByte) - (absPieceIndex * pieceLen)
                if (innerStart > 0) out = out.subarray(innerStart)
            }
            if (rel === relEnd) {
                const pieceEnd = (absPieceIndex + 1) * pieceLen
                const fileEnd = fileOffset + endByte + 1
                const extra = pieceEnd - fileEnd
                if (extra > 0) out = out.subarray(0, out.length - extra)
            }
            yield out
        }
    }
}
