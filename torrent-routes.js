import { compareEvents, SimplePool, verifyEvent } from './tools.js';
import { readRelayList } from './nips/65.js';
import { relayHints, torrentMagnet } from './magnet.js';

const keyPattern = /^[0-9a-f]{64}$/;
const unique = values => [...new Set(values)];
const tag = (event, name) => event.tags.find(t => t[0] === name)?.[1];

// One signaling REQ and one batched discovery REQ per relay, regardless of the
// number of transfers. Hinted routes are leased only while a topic needs them.
export class TorrentRoutes {
    constructor(dht) {
        this.dht = dht;
        this.topics = new Map();
        this.signals = new Map();
        this.discovery = new Map();
        this.seen = new Set();
        this.incoming = new Map();
    }

    allowed(urls) {
        return this.dht.opts.allowedRelays?.(urls) ?? unique(urls);
    }

    pool() {
        return this.dht.pool ?? (this.dht._publicationPool ??= new SimplePool());
    }

    subscribe(url, filter, onevent) {
        const handlers = { onevent: event => onevent(event, url) };
        const filters = Array.isArray(filter) ? filter : [filter];
        if (this.dht.relay?.url === url) return this.dht.relay.subscribe(filters, handlers);
        return this.pool().subscribeMany([url], filters, handlers);
    }

    async send(url, event) {
        if (!this.allowed([url]).length || this.dht._destroyed) throw new Error('Relay unavailable');
        if (this.dht.relay?.url === url) return this.dht.relay.publish(event);
        return Promise.any(this.pool().publish([url], event));
    }

    track(hash, { relays = [], author, autoConnect = true } = {}) {
        let topic = this.topics.get(hash);
        if (!topic) {
            topic = {
                hash, autoConnect, hints: [], authors: new Map(), latest: new Map(),
                sources: new Map(), waiting: new Set(), active: new Set(), accepted: new Set(), published: new Set(),
                close: () => this.drop(hash)
            };
            this.topics.set(hash, topic);
        }
        topic.hints = relayHints([...relays, ...topic.hints]);
        if (author && keyPattern.test(author)) topic.author = author;
        this.sync();
        if (topic.author) this.watch(topic, topic.author);
        return topic;
    }

    watch(topic, author) {
        if (topic.authors.has(author) || topic.authors.size >= 8) return;
        const observed = relayHints(this.dht.opts.relaysForAuthor?.(author) || []).slice(0, 2);
        const entry = { read: [], write: [], observed };
        topic.authors.set(author, entry);
        const hints = this.allowed(unique([...topic.hints, ...topic.sources.get(author) || [], ...observed]));
        const update = event => {
            if (this.topics.get(topic.hash) !== topic || event?.kind !== 10002 ||
                event.pubkey !== author || (entry.event && compareEvents(event, entry.event) >= 0) || !verifyEvent(event)) return;
            entry.event = event;
            const { read, write } = readRelayList(event);
            entry.read = relayHints(read).slice(0, 2);
            entry.write = relayHints(write).slice(0, 3);
            this.sync();
            if (author === this.dht._getPubkeyHex()) this.extendAnnouncement(topic);
            else this.extendDial(author);
        };
        if (observed.length) this.sync();
        if (this.dht.opts.watchRelayList) {
            entry.stop = this.dht.opts.watchRelayList(author, update, hints);
        } else {
            // Standalone ZION clients do not have the app's batched author directory.
            const subs = this.allowed([...this.dht.relays, ...hints]).map(url =>
                this.subscribe(url, { kinds: [10002], authors: [author], limit: 1 }, update));
            entry.stop = () => subs.forEach(sub => sub?.close());
        }
    }

    sync() {
        const me = this.dht._getPubkeyHex();
        if (!me || this.dht._destroyed) return;
        const targets = new Map();
        const signaling = new Set(this.allowed(this.dht.relays));
        for (const topic of this.topics.values()) {
            const extra = [...topic.hints];
            for (const entry of topic.authors.values()) {
                extra.push(...entry.write, ...entry.observed);
                for (const url of this.allowed(entry.read)) signaling.add(url);
            }
            for (const url of this.allowed([...this.dht.relays, ...unique(extra).slice(0, 8)])) {
                signaling.add(url);
                if (!targets.has(url)) targets.set(url, []);
                targets.get(url).push(topic.hash);
            }
        }

        // Register the return path first. A relay can replay a stored advert
        // immediately and ephemeral answers are never replayed after EOSE.
        for (const [url, sub] of this.signals) {
            if (signaling.has(url) && sub.me === me) continue;
            sub.handle?.close();
            this.signals.delete(url);
        }
        for (const url of signaling) {
            if (this.signals.has(url)) continue;
            const handle = this.subscribe(url, { kinds: [21600], '#p': [me] },
                (event, source) => this.dht.handleSignalingEvent(event, source));
            this.signals.set(url, { me, handle });
        }
        for (const [url, sub] of this.discovery) {
            if (targets.get(url)?.join(',') === sub.key) continue;
            sub.handle?.close();
            this.discovery.delete(url);
        }
        for (const [url, hashes] of targets) {
            if (this.discovery.has(url)) continue;
            const sub = { key: hashes.join(',') };
            this.discovery.set(url, sub);
            sub.handle = this.subscribe(url, [{ kinds: [30600], '#x': hashes }, { kinds: [5], '#d': hashes }], event => {
                if (this.discovery.get(url) === sub) this.receive(event, url, hashes);
            });
        }
    }

    receive(event, url, hashes) {
        if (!verifyEvent(event) || event.pubkey === this.dht._getPubkeyHex()) return;
        const identifier = tag(event, 'd');
        const hash = event.kind === 30600 ? event.tags.find(t => t[0] === 'x' && t[2] === 'sha256')?.[1] : identifier;
        const topic = this.topics.get(hash);
        if (!topic || !hashes.includes(hash)) return;
        const peer = event.pubkey;
        const prev = topic.latest.get(peer);
        if (prev && event.created_at < prev.created_at) return;
        if (event.kind === 5) {
            if (!event.tags.some(t => t[0] === 'a' && t[1] === '30600:' + peer + ':' + hash) &&
                !(prev?.kind === 30600 && event.tags.some(t => t[0] === 'e' && t[1] === prev.id))) return;
            topic.latest.set(peer, event);
            topic.sources.delete(peer);
            topic.waiting.delete(peer);
            topic.active.delete(peer);
            this.dht._handleDeletionRequest(event, hash);
            this.pump(topic);
            return;
        }
        if (event.kind !== 30600 || !identifier || (keyPattern.test(identifier) && identifier !== hash)) return;
        if (prev?.kind === 5 && prev.created_at >= event.created_at) return;
        if (prev?.kind === 30600 && compareEvents(event, prev) > 0) return;
        if (!topic.sources.has(peer)) topic.sources.set(peer, new Set());
        topic.sources.get(peer).add(url);
        if (prev?.id === event.id) {
            this.extendDial(peer);
            return;
        }
        topic.latest.set(peer, event);
        this.dht._retractedPeers.get(peer)?.delete(hash);
        if (topic.autoConnect) this.watch(topic, peer);
        this.dht.reactiveCacheUpdate({ npub: peer, identifier: hash, latency: null });
        this.dht.emit('discoveredPeer', { peer, identifier: hash, event, relay: url });
        if (!topic.autoConnect) return;
        if (this.dht.peers.get(peer)?.connectionState === 'connected') {
            this.dht.torrents.get(hash)?.attachPeer(peer, this.dht.getPeerProtocols(peer));
        } else {
            this.enqueue(topic, peer);
        }
    }

    enqueue(topic, peer) {
        if (!topic.sources.has(peer) || topic.active.has(peer)) return;
        topic.waiting.add(peer);
        this.pump(topic);
    }

    // Bound WebRTC and signer work when a relay replays a large swarm. On
    // timeout, try the next peer before recycling the failed one via backoff.
    pump(topic) {
        if (this.topics.get(topic.hash) !== topic || this.dht._destroyed) return;
        while (topic.waiting.size && topic.active.size < 4) {
            const peer = topic.waiting.values().next().value;
            topic.waiting.delete(peer);
            topic.active.add(peer);
            this.dht.connectPeer(peer, topic.hash).then(ok => {
                if (!ok && !this.dht._connectTimers?.has(peer)) this.release(peer);
            }).catch(() => this.release(peer));
        }
    }

    release(peer) {
        for (const topic of this.topics.values()) {
            if (topic.active.delete(peer)) this.pump(topic);
        }
    }

    magnet(hash) {
        const topic = this.topics.get(hash);
        const torrent = this.dht.torrents.get(hash);
        if (!topic) return torrentMagnet(hash, { name: torrent?.name });
        const author = topic.advert?.pubkey || topic.sources.keys().next().value || topic.author;
        const relays = this.allowed([
            ...topic.accepted, ...topic.sources.get(author) || [], ...topic.hints,
            ...topic.authors.get(author)?.write || [], ...this.dht.relays
        ]);
        const name = torrent?.name === hash && torrent.magnet
            ? new URL(torrent.magnet).searchParams.get('dn') : torrent?.name;
        return torrentMagnet(hash, { name, author, relays });
    }

    // Never delay a connect or an ICE candidate on a directory query. New
    // inboxes can receive the original signed connect while it is outstanding.
    destinations(peer) {
        const topic = this.topics.get(this.dht._dialTopics.get(peer));
        const urls = this.allowed([
            this.incoming.get(peer), ...topic?.sources.get(peer) || [],
            ...(topic?.authors.get(peer)?.read || [])
        ].filter(Boolean));
        const live = urls.filter(url => this.signals.has(url));
        return live.length ? live.slice(0, 4) : this.allowed(this.dht.relays);
    }

    extendDial(peer) {
        const session = this.dht.sessions.get(this.dht.sessionByPeer.get(peer));
        if (!session?.request || session.state !== 'connecting' || session.answered) return;
        for (const url of this.destinations(peer)) {
            if (session.sent.has(url)) continue;
            session.sent.add(url);
            this.send(url, session.request).catch(() => {});
        }
    }

    extendAnnouncement(topic) {
        if (!topic.advert) return [];
        const writes = topic.authors.get(topic.advert.pubkey)?.write || [];
        const targets = this.allowed([...this.dht.relays, ...writes]).filter(url => !topic.published.has(url));
        return targets.map(url => {
            topic.published.add(url);
            const sent = this.send(url, topic.advert).then(() => {
                topic.accepted.add(url);
                const torrent = this.dht.torrents.get(topic.hash);
                if (torrent && this.topics.get(topic.hash) === topic) torrent.magnet = this.magnet(topic.hash);
            });
            sent.catch(() => {
                topic.published.delete(url);
                if (this.topics.get(topic.hash) !== topic || topic.retry) return;
                topic.retry = setTimeout(() => {
                    topic.retry = null;
                    this.extendAnnouncement(topic);
                }, topic.retryDelay || 2000);
                topic.retryDelay = Math.min(60000, (topic.retryDelay || 2000) * 2);
            });
            return sent;
        });
    }

    publish(event, published = []) {
        const hash = tag(event, 'd');
        const topic = this.topics.get(hash);
        if (event.kind === 30600 && topic) {
            topic.advert = event;
            topic.published.clear();
            return Promise.any(this.extendAnnouncement(topic));
        }
        const peer = tag(event, 'p');
        if (event.kind === 21600) {
            const urls = this.destinations(peer);
            const session = this.dht.sessions.get(event.id);
            if (session) session.sent = new Set(urls);
            return Promise.any(urls.map(url => this.send(url, event)));
        }
        if (event.kind === 5 && event.tags.some(t => t[0] === 'k' && t[1] === '30600')) {
            const urls = this.allowed([...this.dht.relays, ...published, ...topic?.published || [], this.incoming.get(peer)].filter(Boolean));
            return Promise.any(urls.map(url => this.send(url, event)));
        }
        return null;
    }

    drop(hash) {
        const topic = this.topics.get(hash);
        if (!topic) return;
        this.topics.delete(hash);
        clearTimeout(topic.retry);
        for (const peer of topic.latest.keys()) {
            const retracted = this.dht._retractedPeers.get(peer);
            retracted?.delete(hash);
            if (retracted?.size === 0) this.dht._retractedPeers.delete(peer);
        }
        for (const entry of topic.authors.values()) entry.stop?.();
        for (const [peer, key] of this.dht._dialTopics) {
            if (key !== hash) continue;
            this.dht._cancelDial(peer);
            this.dht._dialTopics.delete(peer);
            this.incoming.delete(peer);
        }
        this.sync();
    }

    close() {
        for (const hash of this.topics.keys()) this.drop(hash);
        for (const sub of [...this.signals.values(), ...this.discovery.values()]) sub.handle?.close();
        this.signals.clear();
        this.discovery.clear();
        this.incoming.clear();
        this.seen.clear();
    }
}
