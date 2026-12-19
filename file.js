import { EventEmitter } from 'zion/event-emitter.js';
import { MediaStream, supportsMediaSource, renderMedia } from 'zion/mediastream.js';

/**
 * FileIterator - WebTorrent-compatible async iterator for streaming file data
 * Implements critical piece selection and verified event handling
 */
class FileIterator {
    constructor(file, opts = {}) {
        this._file = file;
        this._torrent = file._torrent;
        this._destroyed = false;
        this._notifying = false;
        this._criticalLength = 0;
        this._criticalInterval = null; // Track interval for cleanup

        // Calculate byte range
        const start = clamp(opts.start ?? 0, 0, file.length);
        const end = clamp((opts.end ?? (file.length - 1)), start, file.length - 1);

        this._startOffset = start;
        this._endOffset = end;

        // Calculate piece range for this file slice
        this._offset = file.offset + start;
        this._length = end - start + 1;
        this._cursor = 0; // Bytes yielded so far

        // Calculate piece indices
        this._startPiece = Math.floor(this._offset / this._torrent.pieceLength);
        const endOffset = this._offset + Math.max(0, this._length - 1);
        this._endPiece = Math.floor(endOffset / this._torrent.pieceLength);

        // Track pending resolve/reject for verified event
        this._pending = null;
        this._verifiedHandler = null;
        this._closeHandler = null;

        // Critical length: prioritize pieces needed soon for streaming
        // Similar to WebTorrent: Math.min((1024 * 1024 / pieceLength) | 0, 2)
        this._criticalLength = Math.min(
            Math.floor(1024 * 1024 / this._torrent.pieceLength),
            2
        );

        // Register selection with high priority for stream
        this._selectPieces();

        // Track this iterator in the file
        file._iterators.add(this);
    }

    _selectPieces() {
        if (this._destroyed || !this._torrent) return;

        // Select pieces for this file range
        // Use priority 2 for streaming selections (higher than normal downloads)
        this._torrent._select?.(
            this._startPiece,
            this._endPiece,
            2, // priority
            () => this._notify(), // notify callback when done
            true // isStreamSelection
        );
    }

    _deselectPieces() {
        if (!this._torrent) return;
        this._torrent._deselect?.(this._startPiece, this._endPiece, 2, true);
    }

    _notify() {
        if (this._destroyed || this._notifying) return;
        this._notifying = true;
        queueMicrotask(() => {
            this._notifying = false;
            if (this._pending) {
                const { resolve } = this._pending;
                this._pending = null;
                // Let the iterator continue
                resolve();
            }
        });
    }

    /**
     * Get the next chunk of data, waiting for pieces to be verified if necessary
     */
    async next() {
        if (this._destroyed || this._cursor >= this._length) {
            return { done: true, value: undefined };
        }

        // Calculate which piece we need
        const bytePos = this._offset + this._cursor;
        const pieceIndex = Math.floor(bytePos / this._torrent.pieceLength);

        // Check if piece is available
        if (!this._torrent.bitfield[pieceIndex]) {
            // Mark pieces as critical BEFORE waiting - this triggers the download
            this._updateCritical(pieceIndex);
            
            // Wait for piece to be verified
            await this._waitForPiece(pieceIndex);

            // Check if destroyed while waiting
            if (this._destroyed) {
                return { done: true, value: undefined };
            }
        }

        // Get piece data
        let pieceData;
        try {
            pieceData = await this._torrent.getPieceData(pieceIndex);
        } catch (err) {
            // Torrent destroyed or error
            this.destroy();
            return { done: true, value: undefined };
        }

        if (this._destroyed || !pieceData) {
            return { done: true, value: undefined };
        }

        // Calculate slice within the piece
        const pieceOffset = pieceIndex * this._torrent.pieceLength;
        const pieceStart = Math.max(0, bytePos - pieceOffset);
        const remaining = this._length - this._cursor;
        const pieceAvailable = pieceData.length - pieceStart;
        const take = Math.min(pieceAvailable, remaining);

        const chunk = pieceData.subarray(pieceStart, pieceStart + take);
        this._cursor += take;

        return { done: false, value: chunk };
    }

    /**
     * Update critical piece selection for streaming priority
     * Similar to WebTorrent's behavior in _notify where it calls critical()
     */
    _updateCritical(pieceIndex) {
        if (this._destroyed || !this._torrent) return;

        // Update playback position for swarm download prioritization
        if (this._torrent.setPlaybackPosition) {
            this._torrent.setPlaybackPosition(pieceIndex);
        }

        // Mark pieces as critical that are needed soon for smooth playback
        // Use range-based critical call like WebTorrent
        const criticalEnd = Math.min(pieceIndex + this._criticalLength, this._endPiece);
        
        // Use the range-based critical method (like WebTorrent's critical(piece, piece + criticalLength))
        if (this._torrent._critical) {
            this._torrent._critical(pieceIndex, criticalEnd);
        }
    }

    /**
     * Wait for a specific piece to be verified
     */
    async _waitForPiece(pieceIndex) {
        if (this._destroyed) return;

        // Already have it?
        if (this._torrent.bitfield[pieceIndex]) return;

        return new Promise((resolve, reject) => {
            if (this._destroyed) {
                resolve();
                return;
            }

            this._pending = { resolve, reject, pieceIndex };

            // Listen for verified event
            const onVerified = (index) => {
                if (index === pieceIndex) {
                    cleanup();
                    resolve();
                }
            };

            const onDestroy = () => {
                cleanup();
                resolve();
            };

            const cleanup = () => {
                if (this._criticalInterval) {
                    clearInterval(this._criticalInterval);
                    this._criticalInterval = null;
                }
                this._torrent?.removeListener?.('verified', onVerified);
                this._torrent?.removeListener?.('close', onDestroy);
                this._verifiedHandler = null;
                this._closeHandler = null;
                this._pending = null;
            };

            this._verifiedHandler = onVerified;
            this._closeHandler = onDestroy;
            this._torrent.on('verified', onVerified);
            this._torrent.on('close', onDestroy);

            // Periodically re-trigger critical piece requests in case peers become available
            // Similar to WebTorrent's continuous critical calling in _notify
            this._criticalInterval = setInterval(() => {
                if (this._destroyed || this._torrent?.bitfield?.[pieceIndex]) {
                    cleanup();
                    resolve();
                    return;
                }
                // Re-mark as critical to trigger requests from newly available peers
                this._torrent?._critical?.(pieceIndex);
            }, 1000);

            // Double check - piece might have arrived while setting up listener
            if (this._torrent.bitfield[pieceIndex]) {
                cleanup();
                resolve();
            }
        });
    }

    /**
     * Cleanup iterator resources
     */
    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;

        // Clear the critical interval if running
        if (this._criticalInterval) {
            clearInterval(this._criticalInterval);
            this._criticalInterval = null;
        }

        // Remove from file's iterator tracking
        this._file?._iterators?.delete(this);

        // Deselect pieces
        this._deselectPieces();

        // Cleanup event listeners
        if (this._verifiedHandler && this._torrent) {
            this._torrent.removeListener('verified', this._verifiedHandler);
        }
        if (this._closeHandler && this._torrent) {
            this._torrent.removeListener('close', this._closeHandler);
        }

        // Resolve pending promise if any
        if (this._pending) {
            this._pending.resolve();
            this._pending = null;
        }

        this._file?.emit?.('return');
        this._file = null;
        this._torrent = null;
    }

    /**
     * Return method for for-await-of cleanup
     */
    return() {
        this.destroy();
        return { done: true, value: undefined };
    }

    /**
     * Throw method for iterator protocol
     */
    throw(err) {
        this.destroy();
        return { done: true, value: undefined };
    }

    /**
     * Make this object an async iterator
     */
    [Symbol.asyncIterator]() {
        return this;
    }
}

// Mime type detection (simplified, similar to WebTorrent's mime/lite usage)
const MIME_TYPES = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.ogg': 'video/ogg',
    '.ogv': 'video/ogg',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.wav': 'audio/wav',
    '.flac': 'audio/flac',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.zip': 'application/zip',
    '.rar': 'application/vnd.rar'
};

function getMimeType(filename) {
    if (!filename) return 'application/octet-stream';
    const ext = '.' + filename.split('.').pop().toLowerCase();
    return MIME_TYPES[ext] || 'application/octet-stream';
}

export class File extends EventEmitter {
    constructor(pkg, fileInfo) {
        super();
        this._torrent = pkg;
        this._destroyed = false;
        this._fileStreams = new Set();
        this._iterators = new Set();

        this.path = Array.isArray(fileInfo.path) ? fileInfo.path : [fileInfo.path || fileInfo.name || 'unnamed'];
        this.name = this.path[this.path.length - 1];
        this.length = fileInfo.length || 0;
        this.size = this.length; // Alias for WebTorrent compatibility
        this.offset = fileInfo.offset || 0;
        this.type = fileInfo.type || getMimeType(this.name);
        this.done = false;

        this._startPiece = Math.floor(this.offset / pkg.pieceLength);
        const endOffset = this.offset + Math.max(0, this.length - 1);
        this._endPiece = Math.floor(endOffset / pkg.pieceLength);

        // Handle zero-length files
        if (this.length === 0) {
            this.done = true;
            this.emit('done');
        }
    }

    // Keep backward-compatible getter for torrent
    get torrent() {
        return this._torrent;
    }

    getPath() {
        return this.path.join('/');
    }

    get downloaded() {
        if (this._destroyed || !this._torrent.bitfield) return 0;

        let downloaded = 0;
        for (let index = this._startPiece; index <= this._endPiece; index++) {
            const pieceLength = this._torrent._pieceSize(index);
            const pieceDownloaded = this._torrent.bitfield[index]
                ? pieceLength
                : (this._torrent.pieces?.get?.(index)?.received || 0);

            if (index === this._startPiece) {
                // First piece may have an offset from previous file
                const irrelevantFirstPieceBytes = this.offset % this._torrent.pieceLength;
                downloaded += Math.max(0, pieceDownloaded - Math.min(irrelevantFirstPieceBytes, pieceDownloaded));
            } else if (index === this._endPiece) {
                // Last piece may have irrelevant bytes from next file
                const irrelevantLastPieceBytes = pieceLength - ((this.offset + this.length) % this._torrent.pieceLength || pieceLength);
                downloaded += Math.max(0, pieceDownloaded - Math.min(irrelevantLastPieceBytes, pieceDownloaded));
            } else {
                downloaded += pieceDownloaded;
            }
        }
        return clamp(downloaded, 0, this.length);
    }

    get progress() {
        return this.length ? this.downloaded / this.length : 0;
    }

    includes(pieceIndex) {
        return pieceIndex >= this._startPiece && pieceIndex <= this._endPiece;
    }

    select(priority = 0) {
        if (this.length === 0) return;
        this.selected = true;
        this._torrent.selectRange(this._startPiece, this._endPiece, priority);
    }

    deselect() {
        if (this.length === 0) return;
        this.selected = false;
        this._torrent.deselectRange(this._startPiece, this._endPiece);
    }

    /**
     * Pause (deselect) this file's download. Pieces already downloaded are kept.
     * @returns {boolean} the new selected state
     */
    pause() {
        if (this._torrent && !this._torrent.destroyed) {
            this._torrent.setFileSelected(this, false);
        }
        this.selected = false;
        return this.selected;
    }

    /**
     * Resume (re-select) this file's download.
     * @returns {boolean} the new selected state
     */
    resume() {
        if (this._torrent && !this._torrent.destroyed) {
            this._torrent.setFileSelected(this, true);
        }
        this.selected = true;
        return this.selected;
    }

    /**
     * Toggle this file between paused and downloading.
     * @returns {boolean} the new selected state
     */
    toggle() {
        return this.selected !== false ? this.pause() : this.resume();
    }

    async *[Symbol.asyncIterator](opts = {}) {
        opts.signal?.throwIfAborted();
        // Use the new FileIterator for proper critical selection and verified event handling
        const iterator = new FileIterator(this, opts);
        const abort = () => iterator.destroy();
        opts.signal?.addEventListener('abort', abort, { once: true });
        try {
            while (true) {
                const result = await iterator.next();
                if (result.done) break;
                yield result.value;
            }
        } finally {
            opts.signal?.removeEventListener('abort', abort);
            iterator.destroy();
        }
    }

    /**
     * Create a FileIterator instance directly (for advanced usage)
     */
    createIterator(opts = {}) {
        if (this._destroyed) throw new Error('File is destroyed');
        return new FileIterator(this, opts);
    }

    createReadStream(opts) {
        if (this._destroyed) throw new Error('File is destroyed');
        return this[Symbol.asyncIterator](opts || {});
    }

    /**
     * Returns a W3C ReadableStream for browser streaming
     * Compatible with fetch Response, video/audio elements, etc.
     */
    stream(opts) {
        if (this._destroyed) throw new Error('File is destroyed');
        let iterator;
        const self = this;
        return new ReadableStream({
            start() {
                iterator = self[Symbol.asyncIterator](opts);
            },
            async pull(controller) {
                const { value, done } = await iterator.next();
                if (done) {
                    controller.close();
                } else {
                    // Copy the chunk to ensure we have a standalone buffer
                    // (value may be a subarray view of a larger piece buffer)
                    controller.enqueue(value.slice());
                }
            },
            cancel() {
                if (iterator.return) iterator.return();
            }
        });
    }

    /**
     * Get the streaming URL for this file via the BrowserServer
     */
    get streamURL() {
        if (!this._torrent.client?._server) {
            throw new Error('No server created');
        }
        return `${this._torrent.client._server.pathname}/${this._torrent.info_hash}/${encodeURIComponent(this.getPath())}`;
    }

    /**
     * Check if this file supports MediaSource streaming
     */
    get supportsMediaSource() {
        return supportsMediaSource(this.name);
    }

    /**
     * Opt in to the MediaRenderer path for this file.
     * Native browser playback through streamTo() is preferred when the
     * ServiceWorker bridge is available.
     * 
     * @param {HTMLVideoElement|HTMLAudioElement} elem - The media element to render to
     * @param {Object} opts - Options
     * @param {Function} cb - Callback (err, elem)
     * @returns {MediaStream} The media stream instance (for cleanup)
     */
    renderTo(elem, opts = {}, cb = () => {}) {
        if (typeof window === 'undefined') {
            throw new Error('browser-only method');
        }
        if (typeof opts === 'function') {
            cb = opts;
            opts = {};
        }
        if (typeof cb !== 'function') cb = () => {};

        // Create and return the media stream
        const mediaStream = new MediaStream(this, elem, opts);
        
        let callbackCalled = false;
        
        mediaStream.once('error', (err) => {
            if (!callbackCalled) {
                callbackCalled = true;
                cb(err);
            }
        });

        // Call back once we have some data buffered
        mediaStream.once('progress', () => {
            if (!callbackCalled) {
                callbackCalled = true;
                cb(null, elem);
            }
        });

        // Store reference for cleanup
        this._fileStreams.add(mediaStream);
        mediaStream.once('close', () => {
            this._fileStreams.delete(mediaStream);
        });

        return mediaStream;
    }

    /**
     * Stream file to a media element (video/audio/img).
     * Native media playback uses the ServiceWorker URL when available.
     * 
     * Use renderTo() to explicitly opt in to the MediaRenderer/MSE path.
     */
    streamTo(elem, cb = () => {}) {
        if (typeof window === 'undefined') {
            throw new Error('browser-only method');
        }
        if (typeof cb !== 'function') cb = () => {};

        const mediaType = this.type || '';
        const isNativeMedia = mediaType.startsWith('audio/') || mediaType.startsWith('video/');

        // Let the browser handle demuxing, codecs, ranges, and seeking.
        // MSE remains available through the explicit renderTo() method.
        const client = this._torrent?.client;
        if (isNativeMedia && client?._server) {
            const worker = client.serviceWorker || globalThis.navigator?.serviceWorker?.controller;
            if (worker && (!worker.state || worker.state === 'activated')) {
                elem.src = this.streamURL;
                cb(null, elem);
                return elem;
            }
        }

        // For images or unsupported formats, use Blob URL approach
        if (this.type?.startsWith('image/')) {
            this.blob().then(blob => {
                elem.src = URL.createObjectURL(blob);
                cb(null, elem);
            }).catch(err => {
                cb(err);
            });
            return null;
        }

        // Other files may still use the ServiceWorker URL when available.
        if (client?._server) {
            const worker = client.serviceWorker || globalThis.navigator?.serviceWorker?.controller;
            if (worker && (!worker.state || worker.state === 'activated')) {
                elem.src = this.streamURL;
                cb(null, elem);
                return elem;
            }
        }

        // Last resort: create Blob URL from full file
        this.blob().then(blob => {
            elem.src = URL.createObjectURL(blob);
            cb(null, elem);
        }).catch(err => {
            cb(err);
        });
        
        return null;
    }

    async arrayBuffer(opts = {}) {
        if (this._destroyed) throw new Error('File is destroyed');
        const { start = 0 } = opts;
        const end = (opts?.end && opts.end < this.length)
            ? opts.end
            : this.length - 1;

        const data = new Uint8Array(end - start + 1);
        let offset = 0;
        for await (const chunk of this[Symbol.asyncIterator]({ start, end })) {
            data.set(chunk, offset);
            offset += chunk.length;
        }
        return data.buffer;
    }

    async blob(opts = {}) {
        if (this._destroyed) throw new Error('File is destroyed');
        const buffer = await this.arrayBuffer(opts);
        if (typeof Blob === 'undefined') {
            return buffer;
        }
        return new Blob([buffer], { type: this.type });
    }

    /**
     * Internal: update done state when pieces complete
     */
    _checkDone() {
        if (this._destroyed || this.done) return;
        for (let i = this._startPiece; i <= this._endPiece; i++) {
            if (!this._torrent.bitfield[i]) return;
        }
        this.done = true;
        this.emit('done');
    }

    /**
     * Cleanup resources
     */
    _destroy() {
        this._destroyed = true;
        this._torrent = null;

        // Cancel all file streams
        for (const stream of this._fileStreams) {
            if (stream.destroy) stream.destroy();
        }
        this._fileStreams.clear();

        // Mark all iterators as inactive
        for (const iterator of this._iterators) {
            iterator.active = false;
        }
        this._iterators.clear();
    }
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}
