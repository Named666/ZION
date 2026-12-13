// Public ZION torrent and Nostr entry point.
import { fetchRelayInformation } from './nips/11.js';
export { Torrent } from './torrent.js';
import { DHT } from './dht.js';
export { DHT };
export { WebRTCManager } from './webrtc.js';
export { File } from './file.js';
export { createTorrent, parseMagnet, parseTorrentMagnet, torrentMagnet, createRoom } from './magnet.js';
export { Wire, WIRE_MSG } from './wire.js';
export { RoutingTable } from './routing.js';
export { toBase64Url, fromBase64Url, toBuffer, fromHex, toHex, devlog, bencode, bdecode } from './utils.js';

// Export Nostr-related modules for integration
export { Relay } from './tools.js';
export { SimplePool } from './tools.js';
export { kinds } from './tools.js';
export {
  compareEvents, sortEvents, validateEvent, verifiedSymbol, utils, fj,
  getEventHash, getPublicKey, generateSecretKey, finalizeEvent
} from './tools.js';
export { matchFilters, serializeEvent, verifyEvent } from './nostr-core.mjs';
export { matchFilter, mergeFilters, getFilterLimit } from './filter.js';
export { parseReferences } from './references.js';
export * as nip01 from './nips/01.js';
export * as nip02 from './nips/02.js';
export * as nip03 from './nips/03.js';
export * as nip04 from './nips/04.js';
export * as nip05 from './nips/05.js';
export * as nip06 from './nips/06.js';
export * as nip07 from './nips/07.js';
export * as nip08 from './nips/08.js';
export * as nip09 from './nips/09.js';
export * as nip10 from './nips/10.js';
export * as nip11 from './nips/11.js';
export * as nip12 from './nips/12.js';
export * as nip13 from './nips/13.js';
export * as nip14 from './nips/14.js';
export * as nip16 from './nips/16.js';
export * as nip17 from './nips/17.js';
export * as nip18 from './nips/18.js';
export * as nip19 from './nips/19.js';
export * as nip20 from './nips/20.js';
export * as nip21 from './nips/21.js';
export * as nip22 from './nips/22.js';
export * as nip23 from './nips/23.js';
export * as nip24 from './nips/24.js';
export * as nip25 from './nips/25.js';
export * as nip27 from './nips/27.js';
export * as nip28 from './nips/28.js';
export * as nip29 from './nips/29.js';
export * as nip30 from './nips/30.js';
export * as nip31 from './nips/31.js';
export * as nip33 from './nips/33.js';
export * as nip34 from './nips/34.js';
export * as nip36 from './nips/36.js';
export * as nip37 from './nips/37.js';
export * as nip38 from './nips/38.js';
export * as nip39 from './nips/39.js';
export * as nip42 from './nips/42.js';
export * as nip44 from './nips/44.js';
export * as nip45 from './nips/45.js';
export * as nip46 from './nips/46.js';
export * as nip47 from './nips/47.js';
export * as nip49 from './nips/49.js';
export * as nip50 from './nips/50.js';
export * as nip51 from './nips/51.js';
export * as nip53 from './nips/53.js';
export * as nip54 from './nips/54.js';
export * as nip55 from './nips/55.js';
export * as nip56 from './nips/56.js';
export * as nip57 from './nips/57.js';
export * as nip58 from './nips/58.js';
export * as nip59 from './nips/59.js';
export * as nip65 from './nips/65.js';
export * as nip69 from './nips/69.js';
export * as nip70 from './nips/70.js';
export * as nip71 from './nips/71.js';
export * as nip72 from './nips/72.js';
export * as nip75 from './nips/75.js';
export * as nip77 from './nips/77.js';
export * as nip84 from './nips/84.js';
export * as nip88 from './nips/88.js';
export * as nip89 from './nips/89.js';
export * as nip90 from './nips/90.js';
export * as nip92 from './nips/92.js';
export * as nip94 from './nips/94.js';
export * as nip95 from './nips/95.js';
export * as nip96 from './nips/96.js';
export * as nip98 from './nips/98.js';
export * as nipad from './nips/ad.js';
export * as nip99 from './nips/99.js';
export * as nipb7 from './nips/b7.js';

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
        this._clientDestroyPromise = null;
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

    async querySync(filter, { maxWait = 10000, signal } = {}) {
        if (this._destroyed) throw new Error('Client closed');
        if (!Number.isSafeInteger(maxWait) || maxWait < 0 || maxWait > 2147483647) {
            throw new RangeError('maxWait must be a nonnegative timeout in milliseconds');
        }
        if (signal?.aborted) throw signal.reason || new DOMException('Query aborted', 'AbortError');
        const events = [];
        return new Promise((resolve, reject) => {
            let stop;
            let settled = false;
            const cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                this.pendingQueries.delete(finish);
                stop?.();
            };
            const finish = (isComplete, error) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error);
                else resolve({ events, complete: isComplete, timedOut: !isComplete && !signal?.aborted,
                    relayErrors: relayErrors.slice() });
            };
            const relayErrors = [];
            const onAbort = () => finish(false, signal.reason || new DOMException('Query aborted', 'AbortError'));
            const timer = setTimeout(() => finish(false), maxWait);
            this.pendingQueries.add(finish);
            signal?.addEventListener('abort', onAbort, { once: true });
            try {
                stop = this.subscribe([filter], {
                    onEvent: event => events.push(event),
                    onEose: () => finish(true),
                    onClose: reason => {
                        if (reason) relayErrors.push(reason);
                        finish(false);
                    }
                });
            } catch (error) {
                finish(false, error);
            }
        });
    }

    async get(filter, options) {
        const result = await this.querySync({ ...filter, limit: 1 }, options);
        result.events.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
        return { event: result.events[0] ?? null, ...result };
    }

    async countMany(filters, { signal, maxWait = 10000 } = {}) {
        const queries = filters.map(filter => this.querySync(filter, { signal, maxWait }));
        const results = await Promise.all(queries);
        return results.map((result, index) => ({ filter: filters[index], count: result.events.length,
            complete: result.complete, timedOut: result.timedOut, relayErrors: result.relayErrors }));
    }

    async publish(template) {
        if (this._destroyed) throw new Error('Client closed');
        await this._ensureIdentity();
        return this._signAndPublish(template, true);
    }

    destroy() {
        if (this._clientDestroyPromise) return this._clientDestroyPromise;

        const cleanup = (async () => {
            let result = false;
            try { result = await super.destroy(); } catch { result = false; }
            for (const finish of this.pendingQueries) {
                try { finish(); } catch {}
            }
            for (const stop of this.feedSubscriptions) {
                try { stop(); } catch {}
            }
            try { if (!this.opts.pool) await this.pool?.close?.(); } catch {}
            try {
                if (typeof (this.opts.relays ?? this.opts.relay ?? '') === 'string' ||
                    !this.opts.relay && !this.opts.relays ||
                    Array.isArray(this.opts.relays) && typeof this.opts.relays[0] === 'string') {
                    if (this._relayReadyPromise) await this._relayReadyPromise;
                    await this.relay?.close?.();
                }
            } catch {}
            return result;
        })();

        this._clientDestroyPromise = cleanup;
        const clearCleanup = () => {
            if (this._clientDestroyPromise === cleanup) this._clientDestroyPromise = null;
        };
        cleanup.then(clearCleanup, clearCleanup);
        return cleanup;
    }

    close() { return this.destroy(); }
}

export function NostrDSHT(input, options) {
    return new NostrClient(input, options);
}
NostrDSHT.prototype = NostrClient.prototype;
export class ZION extends NostrClient {}

export { createBrowserServer, registerSW } from './browserServer.js';
export { deriveSharedKey, encryptWithSharedKey, decryptWithSharedKey } from './encryption.js';
export function getDefaultServiceWorkerURL() {
    return new URL('./sw-zion.js', import.meta.url).href;
}
