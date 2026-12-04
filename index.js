// Public ZION torrent and Nostr entry point.
import { fetchRelayInformation } from './nips/11.js';
import { DHT } from './dht.js';
export { Torrent } from './torrent.js';
export { DHT } from './dht.js';
export { WebRTCManager } from './webrtc.js';
export { File } from './file.js';
export { createTorrent, parseMagnet, createRoom } from './magnet.js';
export { Wire, WIRE_MSG } from './wire.js';
export { RoutingTable } from './routing.js';
export { toBase64Url, fromBase64Url, toBuffer, fromHex, toHex, devlog, bencode, bdecode } from './utils.js';

// Export Nostr-related modules for integration
export { Relay } from './tools.js';
export { SimplePool } from './tools.js';
export { nip19 } from './tools.js';
export { kinds } from './tools.js';

// Export NIP-AC WebRTC signaling helpers
export {
  createPing, createPong, createConnectRequest, createOffer, createAnswer,
  createCandidate, createAnnouncement, createDeletionRequest,
  decodeSDP, encodeSDP
} from './signaling.js';
class NostrClient extends DHT {
    constructor(input, options = {}) {
        const relayInput = Array.isArray(input) || (typeof input === 'string' && /^wss?:\/\//i.test(input));
        if (relayInput) options = { ...options, relays: input };
        else if (input && typeof input === 'object') options = input;
        const key = typeof input === 'string' && !relayInput ? input : options.npub;
        super(key || '', options);
        this.feedSubscriptions = new Set();
        this.pendingQueries = new Set();
    }

    async authenticate(url = this.relays[0], options) {
        if (this._destroyed || !this.signer) throw new Error('An active client and signer are required');
        if (!this.relays.includes(url)) throw new Error('Unknown relay');
        await this._ensureRelayReady();
        const relay = this.pool ? await this.pool.ensureRelay(url) : this.relay;
        return relay.authenticate(this.signer, options);
    }

    getRelayInformation(url = this.relays[0], options) {
        return fetchRelayInformation(url, options);
    }

    subscribe(filters, { onEvent, onEose, onClose } = {}) {
        if (this._destroyed) throw new Error('Client closed');
        let active = true;
        let sub;
        const stop = () => {
            active = false;
            this.feedSubscriptions.delete(stop);
            sub?.close();
        };
        this.feedSubscriptions.add(stop);
        const handlers = {
            onevent: onEvent, oneose: onEose,
            onclose: reason => {
                this.feedSubscriptions.delete(stop);
                if (active) onClose?.(reason);
                active = false;
            }
        };
        this._ensureRelayReady().then(ready => {
            if (!active) return;
            if (!ready) throw new Error('Relay unavailable');
            sub = this.pool ? this.pool.subscribeMany(this.relays, filters, handlers)
                            : this.relay.subscribe(filters, handlers);
        }).catch(error => handlers.onclose(error.message));
        return stop;
    }

    async querySync(filter, { maxWait = 10000 } = {}) {
        if (this._destroyed) throw new Error('Client closed');
        if (!Number.isSafeInteger(maxWait) || maxWait < 0 || maxWait > 2147483647) {
            throw new RangeError('maxWait must be a nonnegative timeout in milliseconds');
        }
        const events = [];
        return new Promise((resolve, reject) => {
            let stop;
            const finish = () => {
                clearTimeout(timer);
                this.pendingQueries.delete(finish);
                stop?.();
                resolve(events);
            };
            const timer = setTimeout(finish, maxWait);
            this.pendingQueries.add(finish);
            try {
                stop = this.subscribe([filter], {
                    onEvent: event => events.push(event),
                    onEose: finish,
                    onClose: finish
                });
            } catch (error) {
                clearTimeout(timer);
                this.pendingQueries.delete(finish);
                reject(error);
            }
        });
    }

    async get(filter, options) {
        const events = await this.querySync({ ...filter, limit: 1 }, options);
        events.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
        return events[0] ?? null;
    }

    async publish(template) {
        if (this._destroyed) throw new Error('Client closed');
        await this._ensureIdentity();
        return this._signAndPublish(template, true);
    }

    destroy() {
        for (const finish of this.pendingQueries) finish();
        for (const stop of this.feedSubscriptions) stop();
        super.destroy();
        if (!this.opts.pool) this.pool?.close();
        if (typeof (this.opts.relays ?? this.opts.relay ?? '') === 'string' ||
            !this.opts.relay && !this.opts.relays || Array.isArray(this.opts.relays) && typeof this.opts.relays[0] === 'string') {
            this._relayReadyPromise?.then(() => this.relay?.close()).catch(() => {});
        }
    }

    close() { this.destroy(); }
}

export function NostrDHT(input, options) {
    return new NostrClient(input, options);
}
NostrDHT.prototype = NostrClient.prototype;
export class ZION extends NostrClient {}

export { createBrowserServer, registerSW } from './browserServer.js';
export { deriveSharedKey, encryptWithSharedKey, decryptWithSharedKey } from './encryption.js';
export function getDefaultServiceWorkerURL() {
    return new URL('./sw-zion.js', import.meta.url).href;
}
