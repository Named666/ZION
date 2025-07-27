// torrentStreamer.js
// Modular torrent streaming for any media element (video, img, etc.)
import { DHT } from './dhtNode.js';


export class TorrentStreamer {
    /**
     * @param {Object} opts
     * @param {string} opts.magnet - Magnet link
     * @param {HTMLElement} opts.element - Target element (video, img, etc.)
     * @param {DHT} [opts.node] - Optional existing DHT instance to use
     */
    constructor({ magnet, element, filename, node }) {
        this.magnet = magnet;
        this.element = element;
        this.filename = filename || null;
        this.mimeType = null;
        this.node = node || null;
        this.infoHash = null;
        this.pieces = new Map(); // relIndex -> Uint8Array
        this.totalPieces = 0;
        this.pieceLength = 1 << 20;
        this.mediaSource = null;
        this.sourceBuffer = null;
        this.isVideo = element.tagName.toLowerCase() === 'video';
        this.isImage = element.tagName.toLowerCase() === 'img';
        this.isAudio = element.tagName.toLowerCase() === 'audio';
        this.fileList = [];
        this.fileInfo = null;
        this.metadataReady = false;
        this._downloadUrl = null;
        this._downloadReady = false;
        this.filePieceRange = null;
        this._init();
    }

    async _init() {
        // Parse infoHash and filename from magnet link
        const match = this.magnet.match(/^magnet:\/\/([a-f0-9]+)&dn=([^&]+)/i);
        if (!match) throw new Error('Invalid magnet link');
        this.infoHash = match[1];
        if (!this.filename) this.filename = decodeURIComponent(match[2]);

        // Use provided dhtNode or create a new one
        if (!this.node) {
            this.node = new DHT();
        }

        // Helper to select file info from metadata
        const selectFileInfo = (parsed, filename) => {
            if (!parsed || !parsed.info) return null;
            let fileInfo = null;
            if (parsed.info.files) {
                let offset = 0;
                for (let i = 0; i < parsed.info.files.length; i++) {
                    const f = parsed.info.files[i];
                    const path = Array.isArray(f.path) ? f.path.join('/') : f.path;
                    if (path === filename) {
                        fileInfo = { index: i, length: f.length, path, offset };
                        break;
                    }
                    offset += f.length;
                }
                if (!fileInfo && parsed.info.files.length > 0) {
                    const f = parsed.info.files[0];
                    fileInfo = { index: 0, length: f.length, path: Array.isArray(f.path) ? f.path.join('/') : f.path, offset: 0 };
                }
            } else if (parsed.info.name) {
                fileInfo = { index: 0, length: parsed.info.length, path: parsed.info.name, offset: 0 };
            }
            return fileInfo;
        };

        // Listen for DHT events using EventEmitter
        this.node.on('metadata', (infoHash, parsed, fileList, mimeTypes) => {
            if (infoHash !== this.infoHash) return;
            this.fileList = fileList;
            let fileInfo = selectFileInfo(parsed, this.filename);
            if (fileInfo) {
                this.filename = fileInfo.path;
            }
            this.fileInfo = fileInfo;
            if (!this.mimeType && this.filename) {
                this.mimeType = this._guessMimeType(this.filename, this.element);
            }
            if (parsed && parsed.info && parsed.info['piece length']) {
                this.pieceLength = parsed.info['piece length'];
                if (fileInfo) {
                    const start = Math.floor(fileInfo.offset / this.pieceLength);
                    const end = Math.ceil((fileInfo.offset + fileInfo.length) / this.pieceLength);
                    this.filePieceRange = { start, end };
                    this.totalPieces = end - start;
                }
            }
            this.metadataReady = true;
            // Setup streaming/display logic
            if (this.isVideo) {
                this._setupMediaSource();
            }
            // Buffer for pieces
            this.pieces = new Map();
            // Set initial playback position to 0
            this.node.setPlaybackPosition(this.infoHash, 0);
        });

        // Listen for piece downloads (buffer pieces as they arrive)
        this.node.on('download', (pieceIndex, data, totalPieces, infoHash) => {
            if (infoHash !== this.infoHash) return;
            if (!this.filePieceRange) return;
            if (pieceIndex < this.filePieceRange.start || pieceIndex >= this.filePieceRange.end) return;
            const relIndex = pieceIndex - this.filePieceRange.start;
            if (!this.pieces.has(relIndex)) {
                this.pieces.set(relIndex, data);
                this._onPieceReceived(relIndex);
            }
        });

        // Listen for download completion
        this.node.on('done', (infoHash) => {
            if (infoHash !== this.infoHash) return;
            this._onAllPiecesDownloaded();
        });

        // Discover peers
        this.node.getPeers(this.infoHash, () => {});

        // Request bitfields from peers
        setTimeout(() => {
            for (const [peerId] of this.node.webrtc.dataChannels) {
                this.node.sendPieceMessage(peerId, 'bitfield', this.infoHash);
            }
        }, 1000);
    }

    // No longer needed: all async piece requesting is handled by dhtNode

    _setupMediaSource() {
        this.mediaSource = new MediaSource();
        this.element.src = URL.createObjectURL(this.mediaSource);
        this.mediaSource.addEventListener('sourceopen', () => {
            try {
                this.sourceBuffer = this.mediaSource.addSourceBuffer(this.mimeType);
            } catch (e) {
                // fallback to generic type
                this.sourceBuffer = this.mediaSource.addSourceBuffer('video/mp4; codecs="avc1.42E01E, mp4a.40.2"');
            }
            this.sourceBuffer.addEventListener('error', (e) => {
                console.error('SourceBuffer error:', e);
            });
            this.sourceBuffer.addEventListener('updateend', () => {
                this._appendAvailablePieces();
            });
            this._appendAvailablePieces();
        });
        this.mediaSource.addEventListener('error', (e) => {
            console.error('MediaSource error:', e);
        });

        // --- Add seek handling to ensure correct piece download on seek ---
        if ((this.isVideo || this.isAudio) && this.element) {
            this.element.addEventListener('seeking', () => {
                if (!this.metadataReady || !this.fileInfo || !this.filePieceRange) return;
                const duration = this.element.duration;
                if (!isFinite(duration)) return;
                const seekTime = this.element.currentTime;
                const fileLength = this.fileInfo.length;
                const fileOffset = this.fileInfo.offset;
                const pieceLength = this.pieceLength;
                // Estimate byte offset in file
                const byteOffset = Math.floor((seekTime / duration) * fileLength) + fileOffset;
                // Find the absolute piece index
                const absPieceIndex = Math.floor(byteOffset / pieceLength);
                // Find the relative piece index for this file
                const relPieceIndex = absPieceIndex - this.filePieceRange.start;
                if (relPieceIndex < 0 || relPieceIndex >= this.totalPieces) return;
                // Set playback position in dhtNode
                this.node.setPlaybackPosition(this.infoHash, relPieceIndex);
                // Reset nextToAppend pointer to new playback position
                this._nextToAppend = relPieceIndex;
                // Aggressively re-request missing pieces from the new position
                if (this.node && typeof this.node._requestMissingPiecesAsync === 'function') {
                    this.node._requestMissingPiecesAsync(this.infoHash);
                }
                // Try to append from new position
                this._appendAvailablePieces();
            });
        }
    }

    _appendAvailablePieces() {
        if (!this.sourceBuffer || !this.pieces) return;
        // Use playback position from dhtNode as the single source of truth
        let playbackRelIndex = 0;
        if (this.node && this.node._playbackPositions && this.node._playbackPositions.has(this.infoHash)) {
            playbackRelIndex = this.node._playbackPositions.get(this.infoHash);
        }
        // Maintain a pointer to the next piece to append
        if (typeof this._nextToAppend !== 'number' || this._nextToAppend < playbackRelIndex) {
            this._nextToAppend = playbackRelIndex;
        }
        // Only append pieces in strict order, starting from _nextToAppend
        while (
            this._nextToAppend < this.totalPieces &&
            this.pieces.has(this._nextToAppend) &&
            !this.sourceBuffer.updating
        ) {
            // Defensive: ensure all previous pieces are present
            if (this._nextToAppend > 0 && !this.pieces.has(this._nextToAppend - 1)) {
                break;
            }
            try {
                this.sourceBuffer.appendBuffer(this.pieces.get(this._nextToAppend));
            } catch (e) {
                if (e.name === 'QuotaExceededError') {
                    setTimeout(() => this._appendAvailablePieces(), 250);
                    break;
                } else {
                    console.error('appendBuffer error:', e);
                    break;
                }
            }
            this._nextToAppend++;
        }
    }

    _onPieceReceived(pieceIndex) {
        // Called when a new piece is received (relIndex)
        if (this.isVideo || this.isAudio) {
            this._appendAvailablePieces();
            if (typeof this.onBufferUpdate === 'function') {
                this.onBufferUpdate(this.pieces.size, this.totalPieces);
            }
        } else if (this.isImage) {
            if (this.pieces.size === this.totalPieces) {
                this._onAllPiecesDownloaded();
            }
        } else {
            if (this.pieces.size === this.totalPieces) {
                this._onAllPiecesDownloaded();
            }
        }
    }

    _onAllPiecesDownloaded() {
        // Concatenate all pieces for the selected file
        const buffers = [];
        for (let i = 0; i < this.totalPieces; i++) {
            let chunk = this.pieces.get(i);
            if (!chunk) {
                // Defensive: skip missing
                continue;
            }
            // For first piece, trim start if file doesn't start at piece boundary
            if (i === 0 && this.fileInfo && this.fileInfo.offset % this.pieceLength !== 0) {
                const start = this.fileInfo.offset % this.pieceLength;
                chunk = chunk.subarray(start);
            }
            // For last piece, trim end if file doesn't end at piece boundary
            if (i === this.totalPieces - 1 && this.fileInfo) {
                const fileEnd = this.fileInfo.offset + this.fileInfo.length;
                const pieceEnd = (this.filePieceRange.start + i + 1) * this.pieceLength;
                const extra = pieceEnd - fileEnd;
                if (extra > 0) chunk = chunk.subarray(0, chunk.length - extra);
            }
            buffers.push(chunk);
        }
        const blob = new Blob(buffers, { type: this.mimeType || 'application/octet-stream' });
        if (this._downloadUrl) {
            URL.revokeObjectURL(this._downloadUrl);
        }
        this._downloadUrl = URL.createObjectURL(blob);
        this._downloadReady = true;
        if (this.isImage || this.isAudio) {
            this.element.src = this._downloadUrl;
        }
        if (!this.isVideo && !this.isImage && !this.isAudio) {
            this.download();
            if ('src' in this.element) {
                this.element.src = this._downloadUrl;
            }
        }
    }

    _guessMimeType(filename, element) {
        // MIME type guessing
        const ext = filename.split('.').pop().toLowerCase();
        const typeMaps = {
            video: { mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime' },
            image: { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' },
            audio: { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac' }
        };
        for (const type of Object.keys(typeMaps)) {
            if (typeMaps[type][ext]) return typeMaps[type][ext];
        }
        if (element && element.tagName) {
            const tag = element.tagName.toLowerCase();
            if (tag === 'video') return 'video/mp4';
            if (tag === 'img' || tag === 'image') return 'image/jpeg';
            if (tag === 'audio') return 'audio/mpeg';
        }
        return 'application/octet-stream';
    }

    /**
     * Download the file as soon as all pieces are available.
     * Can be called by user after streaming is complete.
     */
    download() {
        if (!this._downloadReady || !this._downloadUrl) {
            console.warn('File not ready for download yet.');
            return;
        }
        const a = document.createElement('a');
        a.href = this._downloadUrl;
        a.download = this.filename || 'download';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => document.body.removeChild(a), 1000);
    }
}

// Usage example (in your app):
// new TorrentStreamer({ magnet: 'magnet://...', element: document.getElementById('torrent'), node: existingNodeInstance });
