// Public ZION torrent and Nostr entry point.
import { fetchRelayInformation } from 'zion/nip11';
export { Torrent } from 'zion/torrent.js';
import { DHT } from 'zion/dht.js';
export { DHT };
export { WebRTCManager } from 'zion/webrtc.js';
export { File } from 'zion/file.js';
export { createTorrent, parseMagnet, parseTorrentMagnet, torrentMagnet, createRoom } from 'zion/magnet.js';
export { createFolderBlob } from 'zion/folder-blob.js';
export { Wire, WIRE_MSG } from 'zion/wire.js';
export { RoutingTable } from 'zion/routing.js';
export { toBase64Url, fromBase64Url, toBuffer, fromHex, toHex, devlog, bencode, bdecode } from 'zion/utils.js';

// Export Nostr-related modules for integration
export { Relay } from 'zion/tools';
export { SimplePool } from 'zion/tools';
export { kinds } from 'zion/tools';
export {
  compareEvents, sortEvents, validateEvent, verifiedSymbol, utils, fj,
  getEventHash, getPublicKey, generateSecretKey, finalizeEvent
} from 'zion/tools';
export { matchFilters, serializeEvent, verifyEvent } from './nostr-core.mjs';
export { matchFilter, mergeFilters, getFilterLimit } from 'zion/filter';
export { parseReferences } from 'zion/references.js';
export * as nip01 from 'zion/nip01';
export * as nip02 from 'zion/nip02';
export * as nip03 from 'zion/nip03';
export * as nip04 from 'zion/nips/04.js';
export * as nip05 from 'zion/nip05';
export * as nip06 from 'zion/nips/06.js';
export * as nip07 from 'zion/nips/07.js';
export * as nip08 from 'zion/nip08';
export * as nip09 from 'zion/nip09';
export * as nip10 from 'zion/nip10';
export * as nip11 from 'zion/nip11';
export * as nip12 from 'zion/nip12';
export * as nip13 from 'zion/nip13';
export * as nip14 from 'zion/nip14';
export * as nip16 from 'zion/nip16';
export * as nip17 from 'zion/nips/17.js';
export * as nip18 from 'zion/nip18';
export * as nip19 from 'zion/nip19';
export * as nip20 from 'zion/nip20';
export * as nip21 from 'zion/nip21';
export * as nip22 from 'zion/nips/22.js';
export * as nip23 from 'zion/nip23';
export * as nip24 from 'zion/nip24';
export * as nip25 from 'zion/nip25';
export * as nip27 from 'zion/nip27';
export * as nip28 from 'zion/nips/28.js';
export * as nip29 from 'zion/nips/29.js';
export * as nip30 from 'zion/nip30';
export * as nip31 from 'zion/nip31';
export * as nip33 from 'zion/nip33';
export * as nip34 from 'zion/nip34';
export * as nip36 from 'zion/nip36';
export * as nip37 from 'zion/nip37';
export * as nip38 from 'zion/nip38';
export * as nip39 from 'zion/nips/39.js';
export * as nip42 from 'zion/nip42';
export * as nip44 from 'zion/nips/44.js';
export * as nip45 from 'zion/nips/45.js';
export * as nip46 from 'zion/nips/46.js';
export * as nip47 from 'zion/nips/47.js';
export * as nip49 from 'zion/nips/49.js';
export * as nip50 from 'zion/nip50';
export * as nip51 from 'zion/nip51';
export * as nip53 from 'zion/nip53';
export * as nip54 from 'zion/nips/54.js';
export * as nip55 from 'zion/nip55';
export * as nip56 from 'zion/nip56';
export * as nip57 from 'zion/nips/57.js';
export * as nip58 from 'zion/nips/58.js';
export * as nip59 from 'zion/nips/59.js';
export * as nip65 from 'zion/nip65';
export * as nip69 from 'zion/nip69';
export * as nip70 from 'zion/nip70';
export * as nip71 from 'zion/nip71';
export * as nip72 from 'zion/nip72';
export * as nip75 from 'zion/nips/75.js';
export * as nip77 from 'zion/nips/77.js';
export * as nip84 from 'zion/nip84';
export * as nip88 from 'zion/nip88';
export * as nip89 from 'zion/nip89';
export * as nip90 from 'zion/nip90';
export * as nip92 from 'zion/nip92';
export * as nip94 from 'zion/nip94';
export * as nip95 from 'zion/nip95';
export * as nip96 from 'zion/nip96';
export * as nip98 from 'zion/nips/98.js';
export * as nipad from 'zion/nips/ad.js';
export * as nip99 from 'zion/nips/99.js';
export * as nipb7 from 'zion/nips/b7.js';

// Export NIP-AC WebRTC signaling helpers
export {
  createPing, createPong, createConnectRequest, createOffer, createAnswer,
  createCandidate, createAnnouncement, createDeletionRequest,
  decodeSDP, encodeSDP
} from 'zion/signaling.js';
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

export { createBrowserServer, registerSW } from 'zion/browserServer.js';
export { deriveSharedKey, encryptWithSharedKey, decryptWithSharedKey } from 'zion/encryption.js';
export function getDefaultServiceWorkerURL() {
    return new URL('./sw-zion.js', import.meta.url).href;
}
