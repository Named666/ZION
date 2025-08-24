// Remove duplicated header/import and class definition (cleanup)
// torrent.js
// Modular torrent streaming for any media element (video, img, audio, etc.)

import { DHT } from './dhtNode.js';
import { devlog } from './utils.js';
import { parseMagnet } from './magnet.js';

import { registerSW, createBrowserServer } from './browserServer.js'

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
        // Promise resolved when metadata is processed. Consumers can await this to
        // ensure fileList/fileInfo/filePieceRange are populated before streaming.
        this._metadataPromise = new Promise((resolve) => { this._resolveMetadata = resolve; });
        this._downloadUrl = null;
        this._downloadReady = false;

        // Map of piece waiters: used by fileStream to await pieces as they arrive
        this._pieceWaiters = new Map();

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
                    // Do not request pieces until metadata is ready
                    this.metadataReady = true;
                    // Resolve metadata promise so callers waiting for metadata can proceed.
                    try { if (this._resolveMetadata) { this._resolveMetadata(); this._resolveMetadata = null } } catch (e) {}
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
            // Normalize and validate signature
            if (infoHash && this.infoHash && String(infoHash).toLowerCase() !== this.infoHash) return;
            if (!Number.isFinite(pieceIndex)) return;
            // If we don't yet know the file piece range, just store piece by absolute
            // index in a simple map keyed by absolute index. fileStream will map as needed.
            if (!this.filePieceRange) {
                // store under absolute index using a prefixed key
                this.pieces.set(pieceIndex, data);
                // notify any waiters for absolute index
                const waiters = this._pieceWaiters.get(pieceIndex);
                if (waiters && waiters.length) {
                    this._pieceWaiters.delete(pieceIndex);
                    for (const fn of waiters) try { fn(); } catch (e) {}
                }
                return;
            }
            // Map absolute piece index into file-relative index
            if (pieceIndex < this.filePieceRange.start || pieceIndex >= this.filePieceRange.end) return;
            const relIndex = pieceIndex - this.filePieceRange.start;
            if (!this.pieces.has(relIndex)) {
                this.pieces.set(relIndex, data);
                this._onPieceReceived(relIndex);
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

    _onPieceReceived(pieceIndex) {
        // Notify any observers about buffer updates
        if (typeof this.onBufferUpdate === 'function') {
            try { this.onBufferUpdate(this.pieces.size, this.totalPieces); } catch (e) {}
        }
        // Ask the DHT to request any missing pieces near playback position
        try { if (typeof this.node._requestMissingPiecesAsync === 'function') { this.node._requestMissingPiecesAsync(this.infoHash) } } catch (e) {}
        const waiters = this._pieceWaiters.get(pieceIndex);
        if (waiters && waiters.length) {
            this._pieceWaiters.delete(pieceIndex);
            for (const fn of waiters) try { fn(); } catch (e) {}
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

// High-level helper: given a DHT instance, a media element and a magnet link,
// wait for metadata, pick a suitable file (video/audio/image) and start streaming.
// Returns the Torrent instance produced by dht.streamFile(...).
export async function streamMagnetToElement(dht, element, magnet, opts = {}) {
    const prefer = opts.prefer || ['.mp4', '.webm', '.m4v', '.mp3', '.ogg', '.wav', '.jpg', '.jpeg', '.png', '.gif', '.webp']
    const timeoutMs = opts.timeoutMs || 30000

    function parseInfoHashFromMagnet(uri) {
        try {
            const q = uri.split('?')[1] || ''
            const params = new URLSearchParams(q)
            let xt = params.get('xt') || ''
            if (xt && xt.toLowerCase().startsWith('urn:btih:')) xt = xt.slice(9)
            if (!xt) return null
            const s = xt.trim()
            if (/^[a-fA-F0-9]{40}$/.test(s)) return s.toLowerCase()
            // base32 -> hex
            const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
            let bits = ''
            let out = ''
            const b32 = s.replace(/=+$/g, '').toUpperCase()
            for (let i = 0; i < b32.length; i++) {
                const val = alphabet.indexOf(b32[i])
                if (val < 0) continue
                bits += val.toString(2).padStart(5, '0')
            }
            for (let i = 0; i + 8 <= bits.length; i += 8) {
                out += parseInt(bits.slice(i, i + 8), 2).toString(16).padStart(2, '0')
            }
            return out.slice(0, 40).toLowerCase()
        } catch { return null }
    }

    return new Promise(async (resolve, reject) => {
        let timer = null
        let started = false

        const cleanup = () => {
            try { if (typeof dht.off === 'function') dht.off('metadata', onMetadata) } catch (e) {}
            try { if (typeof dht.removeListener === 'function') dht.removeListener('metadata', onMetadata) } catch (e) {}
            if (timer) { clearTimeout(timer); timer = null }
        }

        const chooseFile = (parsed) => {
            if (!parsed || !parsed.info) return null
            const info = parsed.info
            const files = Array.isArray(info.files) ? info.files.map(f => ({
                name: Array.isArray(f.path) ? f.path.join('/') : (f.path || ''),
                length: f.length >>> 0
            })) : (info.name ? [{ name: info.name, length: info.length != null ? info.length >>> 0 : 0 }] : [])

            if (!files.length) return null
            // Try preferred extensions in order
            for (const ext of prefer) {
                for (const f of files) {
                    if (typeof f.name === 'string' && f.name.toLowerCase().endsWith(ext)) return f.name
                }
            }
            // fallback: largest file
            let best = files[0]
            for (const f of files) if ((f.length || 0) > (best.length || 0)) best = f
            return best.name
        }

        const onMetadata = async (hash, meta) => {
            try {
                if (started) return
                const parsed = meta?.parsed || meta
                const selected = chooseFile(parsed)
                if (!selected) {
                    // nothing suitable found
                    return
                }
                started = true
                cleanup()

                // start streaming the selected file
                let t = null
                try {
                    t = await dht.streamFile(element, selected, magnet)
                } catch (e) {
                    // propagate error
                    reject(e); return
                }

                // register service worker and attach torrent to BrowserServer
                try {
                    if (typeof registerSW === 'function' && typeof createBrowserServer === 'function') {
                        try { await registerSW('/sw-webtorrent.js') } catch (e) { /* best-effort */ }
                        try { await navigator.serviceWorker.ready } catch (e) {}
                        const browserServer = createBrowserServer({ pathname: '/webtorrent' })
                        try { browserServer.attachTorrent(t) } catch (e) {}
                        // point element at BrowserServer url when available
                        try {
                            if (browserServer && element) {
                                const url = `${browserServer.pathname}/${t.infoHash}/${encodeURIComponent(selected)}`
                                element.src = url
                                if ((element.tagName || '').toLowerCase() === 'video' || (element.tagName || '').toLowerCase() === 'audio') {
                                    try { element.play().catch && element.play().catch(() => {}) } catch (e) {}
                                }
                            }
                        } catch (e) { console.debug && console.debug('attach/server URL failed', e) }
                    }
                } catch (e) { console.debug && console.debug('SW/register/createBrowserServer failed', e) }

                resolve(t)
            } catch (e) {
                cleanup()
                reject(e)
            }
        }

        // register listener
        try { if (typeof dht.on === 'function') dht.on('metadata', onMetadata) } catch (e) { /* ignore */ }

        // nudge discovery and request metadata if possible
        try { if (typeof dht.getTrackerPeers === 'function') await dht.getTrackerPeers(magnet) } catch (e) {}
        const ih = parseInfoHashFromMagnet(magnet)
        if (ih && typeof dht.requestMetadata === 'function') {
            try { dht.requestMetadata(ih) } catch (e) {}
        }

        // timeout
        timer = setTimeout(() => {
            cleanup()
            reject(new Error('Timed out waiting for metadata'))
        }, timeoutMs)
    })
}
