// Independent WebTorrent WebSocket tracker signaling. No Nostr dependencies.
import { EventEmitter } from './event-emitter.js';
const binary = bytes => String.fromCharCode(...bytes);
const randomId = () => binary(crypto.getRandomValues(new Uint8Array(20)));
const validId = value => typeof value === 'string' && value.length === 20 && [...value].every(c => c.charCodeAt(0) <= 255);

export class WebTorrentTracker extends EventEmitter {
    constructor(url, hash, { peerId = randomId(), WebSocket: Socket = globalThis.WebSocket } = {}) {
        super();
        const endpoint = new URL(url);
        if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Expected WebSocket tracker');
        if (!/^[0-9a-f]{40}$/i.test(hash) || !validId(peerId)) throw new Error('Expected 20-byte tracker identities');
        this.url = endpoint.href;
        this.infoHash = binary(Uint8Array.from(hash.match(/../g), x => parseInt(x, 16)));
        this.peerId = peerId;
        this.Socket = Socket;
        this.socket = null;
        this.timer = null;
        this.interval = 120;
        this.stats = { uploaded: 0, downloaded: 0, left: 0 };
    }

    connect() {
        if (this.socket) throw new Error('Tracker already connected');
        const socket = this.socket = new this.Socket(this.url);
        socket.onopen = () => this.emit('ready');
        socket.onmessage = ({data}) => {
            if (this.socket !== socket || typeof data !== 'string') return;
            let message;
            try { message = JSON.parse(data); } catch { return; }
            if (!message || message.action !== 'announce') return;
            if (message['failure reason']) { this.emit('warning', message['failure reason']); return; }
            if (message.info_hash !== this.infoHash) return;
            if (Number.isFinite(message.interval)) this.interval = Math.max(15, Math.min(3600, message.interval));
            if (message.offer && validId(message.peer_id) && validId(message.offer_id) && message.peer_id !== this.peerId)
                this.emit('offer', { peerId: message.peer_id, offerId: message.offer_id, offer: message.offer });
            if (message.answer && validId(message.peer_id) && validId(message.offer_id) && message.peer_id !== this.peerId)
                this.emit('answer', { peerId: message.peer_id, offerId: message.offer_id, answer: message.answer });
            this.emit('update', message);
            clearTimeout(this.timer);
            this.timer = setTimeout(() => this.emit('refresh'), this.interval * 1000);
        };
        socket.onerror = () => this.emit('warning', 'Tracker WebSocket error');
        socket.onclose = () => {
            if (this.socket !== socket) return;
            clearTimeout(this.timer);
            this.socket = null;
            this.emit('close');
        };
    }

    send(fields) {
        if (this.socket?.readyState !== 1) throw new Error('Tracker not connected');
        this.socket.send(JSON.stringify({ ...fields, action: 'announce', info_hash: this.infoHash, peer_id: this.peerId }));
    }

    announce({ event, offers = [], uploaded = this.stats.uploaded, downloaded = this.stats.downloaded, left = this.stats.left } = {}) {
        if (![uploaded, downloaded, left].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid tracker counters');
        if (offers.length > 10 || offers.some(o => !validId(o.offer_id) || o.offer?.type !== 'offer')) throw new Error('Invalid tracker offers');
        this.stats = { uploaded, downloaded, left };
        this.send({ ...this.stats, ...(event ? {event} : {}), offers, numwant: offers.length });
    }

    answer({ peerId, offerId, answer }) {
        if (!validId(peerId) || !validId(offerId) || answer?.type !== 'answer') throw new Error('Invalid tracker answer');
        this.send({ to_peer_id: peerId, offer_id: offerId, answer });
    }

    close() {
        clearTimeout(this.timer);
        const socket = this.socket;
        if (!socket) return;
        try { if (socket.readyState === 1) this.announce({event:'stopped'}); }
        finally { this.socket = null; socket.close(); }
    }
}
export { randomId as createTrackerId };
