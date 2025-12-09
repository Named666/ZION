/**
 * Media streaming utilities for ZION
 * 
 * For video playback in browsers, we support two modes:
 * 1. Blob URL mode - For fully downloaded files, creates a blob URL
 * 2. ServiceWorker streaming - For progressive streaming via fetch interception
 * 
 * MediaSource Extensions (MSE) require specific codec initialization and
 * proper media segments, which is complex for arbitrary torrent data.
 * The ServiceWorker approach lets the browser handle media parsing natively.
 */

import { EventEmitter } from 'events';

// File extensions that are streamable media
const VIDEO_EXTS = ['.mp4', '.m4v', '.webm', '.mkv', '.avi', '.mov', '.ogv', '.ogg'];
const AUDIO_EXTS = ['.mp3', '.m4a', '.m4b', '.aac', '.wav', '.flac', '.ogg', '.oga'];
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp'];

/**
 * Check if a file is a video
 */
export function isVideo(file) {
    if (!file) return false;
    if (file.type?.startsWith('video/')) return true;
    const ext = '.' + (file.name || '').split('.').pop().toLowerCase();
    return VIDEO_EXTS.includes(ext);
}

/**
 * Check if a file is audio
 */
export function isAudio(file) {
    if (!file) return false;
    if (file.type?.startsWith('audio/')) return true;
    const ext = '.' + (file.name || '').split('.').pop().toLowerCase();
    return AUDIO_EXTS.includes(ext);
}

/**
 * Check if a file is an image
 */
export function isImage(file) {
    if (!file) return false;
    if (file.type?.startsWith('image/')) return true;
    const ext = '.' + (file.name || '').split('.').pop().toLowerCase();
    return IMAGE_EXTS.includes(ext);
}

/**
 * Check if MediaSource streaming is supported for a file
 */
export function supportsMediaSource(filename) {
    if (typeof window === 'undefined' || !window.MediaSource) return false;
    if (!filename) return false;
    const ext = '.' + filename.split('.').pop().toLowerCase();
    // Only MP4 and WebM have reliable MSE support
    return ['.mp4', '.m4v', '.webm'].includes(ext);
}

/**
 * Get mime type from filename
 */
export function getMediaMimeType(filename) {
    if (!filename) return 'application/octet-stream';
    const ext = '.' + filename.split('.').pop().toLowerCase();
    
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
        '.oga': 'audio/ogg',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp',
    };
    
    return MIME_TYPES[ext] || 'application/octet-stream';
}

/**
 * MediaRenderer - Handles rendering a file to a media element
 * 
 * Uses ServiceWorker streaming when available (for progressive playback).
 * Falls back to blob URL only for complete files or images.
 * 
 * Note: MediaSource Extensions (MSE) is NOT used because it requires properly
 * fragmented media (fMP4) or initialization segments. Regular MP4 files often
 * have their moov atom at the end, making MSE streaming impossible without
 * transmuxing. The ServiceWorker approach lets the browser handle seeking
 * and buffering natively.
 */
export class MediaRenderer extends EventEmitter {
    constructor(file, elem, opts = {}) {
        super();
        
        if (typeof window === 'undefined') {
            throw new Error('MediaRenderer is browser-only');
        }
        
        this._file = file;
        this._package = file._package;
        this._elem = elem;
        this._opts = opts;
        
        this._destroyed = false;
        this._blobURL = null;
        this._ready = false;
        this._error = null;
        
        // Determine render mode
        this._mode = this._determineMode();
        
        // Bind event handlers
        this._onPieceVerified = this._onPieceVerified.bind(this);
        this._onMediaError = this._onMediaError.bind(this);
        
        this._setup();
    }
    
    _determineMode() {
        const client = this._package?.client;
        
        // If file is complete, use blob URL directly
        if (this._file.progress >= 1) {
            return 'blob';
        }
        
        // For images, always wait for complete blob (can't stream images progressively)
        if (isImage(this._file)) {
            return 'blob';
        }
        
        // If ServiceWorker server is available, use streaming URL
        // ServiceWorker streaming allows progressive playback as pieces download
        // The browser handles buffering, seeking (via Range requests), and media parsing natively
        if (client?._server) {
            return 'stream';
        }
        
        // For small files (< 5MB), wait for blob
        if (this._file.length < 5 * 1024 * 1024) {
            return 'blob';
        }
        
        // No ServiceWorker available - must wait for blob
        // This is unfortunate but MSE can't handle arbitrary MP4 files
        return 'blob';
    }
    
    async _setup() {
        try {
            if (this._mode === 'stream') {
                await this._setupStreamMode();
            } else {
                await this._setupBlobMode();
            }
        } catch (err) {
            this._handleError(err);
        }
    }
    
    async _setupStreamMode() {
        const client = this._package?.client;
        if (!client?._server) {
            console.warn('[MediaRenderer] No server available, falling back to blob mode');
            this._mode = 'blob';
            return this._setupBlobMode();
        }
        
        // Wait for ServiceWorker controller if not ready yet
        // This is critical for progressive streaming to work
        if (!navigator?.serviceWorker?.controller) {
            console.log('[MediaRenderer] Waiting for ServiceWorker controller...');
            try {
                await this._waitForServiceWorkerController(10000);
            } catch (e) {
                console.warn('[MediaRenderer] ServiceWorker controller not available, falling back to blob:', e.message);
                this._mode = 'blob';
                return this._setupBlobMode();
            }
        }
        
        // Select file with high priority
        this._file.select(2);
        
        // Use the stream URL from the file
        let streamURL;
        try {
            streamURL = this._file.streamURL;
        } catch (e) {
            // Fallback: construct URL manually
            const pathname = client._server.pathname || '/eid';
            const filePath = this._file.getPath?.() || this._file.name;
            streamURL = `${pathname}/${this._package.eid}/${encodeURIComponent(filePath)}`;
        }
        
        console.log('[MediaRenderer] Using stream URL:', streamURL);
        
        this._elem.src = streamURL;
        
        // Set up progress tracking
        this._package.on('verified', this._onPieceVerified);
        this._elem.addEventListener('error', this._onMediaError);
        
        // Wait for loadedmetadata to confirm it's working
        const metadataPromise = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error('Timeout waiting for media metadata'));
            }, 30000);
            
            const cleanup = () => {
                clearTimeout(timeout);
                this._elem.removeEventListener('loadedmetadata', onLoaded);
                this._elem.removeEventListener('error', onError);
            };
            
            const onLoaded = () => {
                cleanup();
                resolve();
            };
            
            const onError = (e) => {
                cleanup();
                const mediaError = this._elem?.error;
                let msg = 'Failed to load media';
                if (mediaError) {
                    switch (mediaError.code) {
                        case MediaError.MEDIA_ERR_ABORTED: msg = 'Media loading aborted'; break;
                        case MediaError.MEDIA_ERR_NETWORK: msg = 'Network error'; break;
                        case MediaError.MEDIA_ERR_DECODE: msg = 'Decode error'; break;
                        case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED: msg = 'Format not supported'; break;
                    }
                }
                reject(new Error(msg));
            };
            
            this._elem.addEventListener('loadedmetadata', onLoaded);
            this._elem.addEventListener('error', onError);
        });
        
        try {
            this._elem.load();
            await metadataPromise;
            this._ready = true;
            this.emit('ready', this._elem);
        } catch (err) {
            console.warn('[MediaRenderer] Stream mode failed, falling back to blob:', err.message);
            this._mode = 'blob';
            return this._setupBlobMode();
        }
    }
    
    /**
     * Wait for ServiceWorker controller to become available
     */
    async _waitForServiceWorkerController(timeoutMs = 10000) {
        if (navigator?.serviceWorker?.controller) {
            return navigator.serviceWorker.controller;
        }
        
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error('Timeout waiting for ServiceWorker controller'));
            }, timeoutMs);
            
            const cleanup = () => {
                clearTimeout(timeout);
                navigator.serviceWorker.removeEventListener('controllerchange', onController);
            };
            
            const onController = () => {
                if (navigator.serviceWorker.controller) {
                    cleanup();
                    resolve(navigator.serviceWorker.controller);
                }
            };
            
            navigator.serviceWorker.addEventListener('controllerchange', onController);
            
            // Also check immediately in case it became available
            if (navigator.serviceWorker.controller) {
                cleanup();
                resolve(navigator.serviceWorker.controller);
            }
        });
    }
    
    async _setupBlobMode() {
        console.log('[MediaRenderer] Using blob mode for:', this._file.name);
        
        // Select file with high priority
        this._file.select(2);
        
        // Set up progress tracking
        this._package.on('verified', this._onPieceVerified);
        
        // If file is already complete, create blob immediately
        if (this._file.progress >= 1) {
            await this._createBlobURL();
            return;
        }
        
        // Wait for file to complete
        this._file.once('done', async () => {
            if (!this._destroyed) {
                await this._createBlobURL();
            }
        });
        
        // Update progress
        this._updateProgress();
    }
    
    async _createBlobURL() {
        if (this._destroyed) return;
        
        try {
            console.log('[MediaRenderer] Creating blob for:', this._file.name);
            const blob = await this._file.blob();
            
            if (this._destroyed) return;
            
            if (this._blobURL) {
                URL.revokeObjectURL(this._blobURL);
            }
            
            this._blobURL = URL.createObjectURL(blob);
            this._elem.src = this._blobURL;
            this._elem.load();
            
            this._ready = true;
            this.emit('ready', this._elem);
        } catch (err) {
            this._handleError(err);
        }
    }
    
    _onPieceVerified(pieceIndex) {
        if (this._destroyed) return;
        
        // Check if this piece is relevant to our file
        if (pieceIndex < this._file._startPiece || pieceIndex > this._file._endPiece) {
            return;
        }
        
        this._updateProgress();
        
        // In blob mode, check if file is complete
        if (this._mode === 'blob' && this._file.progress >= 1 && !this._blobURL) {
            this._createBlobURL();
        }
    }
    
    _updateProgress() {
        const progress = this._file.progress;
        const downloaded = this._file.downloaded;
        const total = this._file.length;
        
        this.emit('progress', {
            progress,
            downloaded,
            total,
            mode: this._mode
        });
    }
    
    _onMediaError(event) {
        if (this._destroyed) return;
        
        const mediaError = this._elem?.error;
        let message = 'Media error';
        
        if (mediaError) {
            switch (mediaError.code) {
                case MediaError.MEDIA_ERR_ABORTED:
                    message = 'Media loading aborted';
                    break;
                case MediaError.MEDIA_ERR_NETWORK:
                    message = 'Network error while loading media';
                    break;
                case MediaError.MEDIA_ERR_DECODE:
                    message = 'Media decoding error';
                    break;
                case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
                    message = 'Media format not supported';
                    break;
            }
        }
        
        console.error('[MediaRenderer] Media error:', message, mediaError);
        
        // If streaming failed, try blob mode as fallback
        if (this._mode === 'stream' && !this._blobURL) {
            console.log('[MediaRenderer] Streaming failed, trying blob mode');
            this._mode = 'blob';
            this._setupBlobMode();
        } else {
            this._handleError(new Error(message));
        }
    }
    
    _handleError(err) {
        if (this._destroyed) return;
        this._error = err;
        this.emit('error', err);
    }
    
    get ready() {
        return this._ready;
    }
    
    get mode() {
        return this._mode;
    }
    
    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        
        // Remove event listeners
        if (this._package) {
            this._package.removeListener('verified', this._onPieceVerified);
        }
        
        if (this._elem) {
            this._elem.removeEventListener('error', this._onMediaError);
        }
        
        // Revoke blob URL
        if (this._blobURL) {
            URL.revokeObjectURL(this._blobURL);
            this._blobURL = null;
        }
        
        this._file = null;
        this._package = null;
        this._elem = null;
        
        this.emit('close');
    }
}

// Keep MediaStream as alias for backwards compatibility
export const MediaStream = MediaRenderer;

/**
 * Render a file to a media element
 * 
 * @param {File} file - The File instance to render
 * @param {HTMLElement} elem - The media element (video/audio/img)
 * @param {Object} opts - Options
 * @param {Function} cb - Callback (err, elem)
 * @returns {MediaRenderer} The renderer instance
 */
export function renderMedia(file, elem, opts = {}, cb = () => {}) {
    if (typeof opts === 'function') {
        cb = opts;
        opts = {};
    }
    
    const renderer = new MediaRenderer(file, elem, opts);
    
    renderer.once('ready', () => {
        cb(null, elem);
    });
    
    renderer.once('error', (err) => {
        cb(err);
    });
    
    return renderer;
}

export default {
    MediaRenderer,
    MediaStream,
    renderMedia,
    supportsMediaSource,
    isVideo,
    isAudio,
    isImage,
    getMediaMimeType
};
