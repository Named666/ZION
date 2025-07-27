// torrentStreamUI.js
// UI overlay for TorrentStreamer video feedback

export class TorrentStreamUI {
    /**
     * @param {HTMLVideoElement} videoEl - The video element to overlay
     * @param {TorrentStreamer} streamer - The TorrentStreamer instance
     * @param {Object} [opts]
     */
    constructor(videoEl, streamer, opts = {}) {
        this.videoEl = videoEl;
        this.streamer = streamer;
        this.opts = opts;
        this.overlay = null;
        this.progressBar = null;
        this.peerCountEl = null;
        this.speedEl = null;
        this.lastPieceCount = 0;
        this.lastTime = Date.now();
        this.lastBytes = 0;

        this._initUI();
        this._bindEvents();
    }

    // _bindSeek removed: seek logic is handled in TorrentStreamer only
    _initUI() {
        // Create overlay
        this.overlay = document.createElement('div');
        this.overlay.className = 'torrent-stream-overlay';
        Object.assign(this.overlay.style, {
            position: 'absolute',
            left: 0,
            top: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'flex-end',
            zIndex: 10,
        });
        // Progress bar
        this.progressBar = document.createElement('div');
        this.progressBar.className = 'torrent-stream-progress';
        Object.assign(this.progressBar.style, {
            height: '6px',
            width: '100%',
            background: 'rgba(0,0,0,0.3)',
            marginBottom: '8px',
            borderRadius: '3px',
            overflow: 'hidden',
        });
        this.progressFill = document.createElement('div');
        Object.assign(this.progressFill.style, {
            height: '100%',
            width: '0%',
            background: 'linear-gradient(90deg, #4caf50, #2196f3)',
            transition: 'width 0.2s',
        });
        this.progressBar.appendChild(this.progressFill);
        // Info row
        this.infoRow = document.createElement('div');
        Object.assign(this.infoRow.style, {
            color: '#fff',
            fontSize: '13px',
            textShadow: '0 1px 2px #000',
            marginBottom: '10px',
            display: 'flex',
            gap: '16px',
            alignItems: 'center',
            paddingLeft: '8px',
        });
        this.peerCountEl = document.createElement('span');
        this.speedEl = document.createElement('span');
        this.infoRow.appendChild(this.peerCountEl);
        this.infoRow.appendChild(this.speedEl);
        // Add to overlay
        this.overlay.appendChild(this.progressBar);
        this.overlay.appendChild(this.infoRow);
        // Attach overlay to video parent
        const parent = this.videoEl.parentElement;
        parent.style.position = 'relative';
        parent.appendChild(this.overlay);
    }

    _bindEvents() {
        // Buffer update
        this.streamer.onBufferUpdate = (have, total) => {
            const percent = total ? (have / total) * 100 : 0;
            this.progressFill.style.width = percent + '%';
            // Download speed (estimate)
            const now = Date.now();
            const bytes = have * this.streamer.pieceLength;
            const dt = (now - this.lastTime) / 1000;
            if (dt > 0.5) {
                const speed = (bytes - this.lastBytes) / dt;
                this.speedEl.textContent = `Speed: ${this._formatSpeed(speed)}`;
                this.lastTime = now;
                this.lastBytes = bytes;
            }
        };
        // Peer count update (poll every 2s)
        this._peerInterval = setInterval(() => {
            const peers = this.streamer.node && this.streamer.node.webrtc && this.streamer.node.webrtc.dataChannels ? this.streamer.node.webrtc.dataChannels.size : 0;
            this.peerCountEl.textContent = `Peers: ${peers}`;
        }, 2000);
    }

    _formatSpeed(bytesPerSec) {
        if (bytesPerSec > 1e6) return (bytesPerSec / 1e6).toFixed(1) + ' MB/s';
        if (bytesPerSec > 1e3) return (bytesPerSec / 1e3).toFixed(1) + ' KB/s';
        return bytesPerSec.toFixed(0) + ' B/s';
    }

    destroy() {
        if (this.overlay && this.overlay.parentElement) {
            this.overlay.parentElement.removeChild(this.overlay);
        }
        clearInterval(this._peerInterval);
    }
}

// Usage:
// import { TorrentStreamUI } from './torrentStreamUI.js';
// const streamer = new TorrentStreamer({ magnet, element: videoEl, node });
// const ui = new TorrentStreamUI(videoEl, streamer);
