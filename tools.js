import { authTemplate } from 'zion/nip42';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import * as nip04 from 'zion/nips/04.js';
export { nip19 } from 'zion/nip19';
import { verifyEvent, serializeEvent, matchFilters } from './nostr-core.mjs';
export { verifyEvent, serializeEvent, matchFilters };
export { matchFilter, mergeFilters, getFilterLimit } from 'zion/filter';
export { parseReferences } from 'zion/references.js';
const hex = bytesToHex;
export function getEventHash(event) {
    return hex(sha256(new TextEncoder().encode(serializeEvent(event))));
}
export const kinds = Object.freeze({
    Metadata: 0, ShortTextNote: 1, RecommendRelay: 2, Contacts: 3,
    EncryptedDirectMessage: 4, EventDeletion: 5, Repost: 6, Reaction: 7,
    Seal: 13, PrivateDirectMessage: 14, GiftWrap: 1059, RelayList: 10002,
    isRegular: kind => kind >= 1000 && kind < 10000 || kind === 1 || kind === 2,
    isReplaceable: kind => kind === 0 || kind === 3 || kind >= 10000 && kind < 20000,
    isEphemeral: kind => kind >= 20000 && kind < 30000,
    isParameterizedReplaceable: kind => kind >= 30000 && kind < 40000
});

export class Relay {
    constructor(url, { websocketImplementation = globalThis.WebSocket, maxSubscriptions = 20 } = {}) {
        this.WebSocket = websocketImplementation;
        this.url = url;
        this.subscriptions = new Map();
        this.openSubs = this.subscriptions;
        this.maxSubscriptions = Math.min(20, Math.max(1, maxSubscriptions));
        this.activeSubscriptionCount = 0;
        this.pending = new Map();
        this.status = 3;
        this.connected = false;
    }
    static async connect(url, options) {
        const relay = new Relay(url);
        await relay.connect(options);
        return relay;
    }
    connect({ timeout = 10000 } = {}) {
        if (this.connected) return Promise.resolve();
        if (this.connecting) return this.connecting;
        this.status = 0;
        this.connecting = new Promise((resolve, reject) => {
            const socket = this.socket = new this.WebSocket(this.url);
            const timer = setTimeout(() => {
                reject(new Error('Relay connection timed out'));
                socket.close();
            }, timeout);
            socket.onopen = () => {
                clearTimeout(timer);
                this.connected = true;
                this.status = 1;
                resolve();
            };
            socket.onerror = () => {
                clearTimeout(timer);
                reject(new Error('Relay connection failed'));
            };
            socket.onclose = () => {
                clearTimeout(timer);
                this.connected = false;
                this.challenge = undefined;
                this.status = 3;
                reject(new Error('Relay closed'));
                for (const finish of [...this.pending.values()]) finish(false, 'Relay closed');
                for (const sub of [...this.subscriptions.values()]) sub.close('Relay closed');
                this.onclose?.();
            };
            socket.onmessage = ({ data }) => this.receive(data);
        }).finally(() => { this.connecting = null; });
        return this.connecting;
    }
    receive(data) {
        let frame;
        try { frame = JSON.parse(data); } catch { return; }
        if (!Array.isArray(frame)) return;
        const [type, id, value, reason] = frame;
        if (type === 'AUTH' && typeof id === 'string') {
            this.challenge = id;
            this.onauth?.(id);
            return;
        }
        if (type === 'OK') {
            if (typeof value === 'boolean') this.pending.get(id)?.(value, reason, true);
            return;
        }
        const sub = this.subscriptions.get(id);
        if (!sub?.sent) return;
        if (type === 'EVENT' && verifyEvent(value) && matchFilters(sub.filters, value) && !sub.seen.has(value.id)) {
            sub.seen.add(value.id);
            sub.handlers.onevent?.(value);
        }
        if (type === 'EOSE') {
            sub.handlers.oneose?.(value);
            if (sub.handlers.closeOnEose) sub.close('EOSE');
        }
        if (type === 'CLOSED') sub.close(value);
    }
    drainSubscriptions() {
        if (!this.connected || this.drainingSubscriptions) return;
        this.drainingSubscriptions = true;
        try {
            const queued = [...this.subscriptions.values()].filter(sub => !sub.sent && !sub.closed)
                .sort((a, b) => (b.handlers.priority || 0) - (a.handlers.priority || 0));
            for (const sub of queued) {
                // Reserve four slots for metadata and the current profile/thread.
                const limit = (sub.handlers.priority || 0) >= 50 ? this.maxSubscriptions : Math.max(1, this.maxSubscriptions - 4);
                if (this.activeSubscriptionCount >= limit) continue;
                sub.sent = true;
                this.activeSubscriptionCount++;
                try { this.socket.send(JSON.stringify(['REQ', sub.id, ...sub.filters])); }
                catch (error) { sub.close(error.message); }
            }
        } finally { this.drainingSubscriptions = false; }
    }
    subscribe(filters, handlers = {}) {
        if (!this.connected) throw new Error('Relay disconnected');
        const id = crypto.randomUUID();
        const sub = {
            id, filters, handlers, seen: new Set(), sent: false, closed: false,
            close: (reason = 'Subscription closed') => {
                if (!this.subscriptions.delete(id)) return;
                sub.closed = true;
                if (sub.sent) {
                    this.activeSubscriptionCount--;
                    if (this.connected) this.socket.send(JSON.stringify(['CLOSE', id]));
                }
                handlers.onclose?.(reason);
                // Coalesce teardown so queued work cancelled by the same
                // navigation is never briefly sent and immediately closed.
                if (!this.subscriptionDrainPending) {
                    this.subscriptionDrainPending = true;
                    queueMicrotask(() => { this.subscriptionDrainPending = false; this.drainSubscriptions(); });
                }
            }
        };
        this.subscriptions.set(id, sub);
        this.drainSubscriptions();
        return sub;
    }
    async authenticate(signer, options) {
        const socket = this.socket;
        const challenge = this.challenge;
        const template = authTemplate(this.url, challenge);
        const key = await signer.getPublicKey();
        const event = await signer.signEvent(structuredClone(template));
        if (this.socket !== socket || this.challenge !== challenge) throw new Error('Challenge expired');
        if (event.pubkey !== key || event.kind !== template.kind || event.content !== '' ||
            event.created_at !== template.created_at || JSON.stringify(event.tags) !== JSON.stringify(template.tags)) {
            throw new Error('Signer modified authentication event');
        }
        return this._sendEvent('AUTH', event, options);
    }

    publish(event, options) {
        return this._sendEvent('EVENT', event, options);
    }

    _sendEvent(verb, event, { timeout = 10000 } = {}) {
        if (!this.connected) return Promise.reject(new Error('Relay disconnected'));
        if (!verifyEvent(event)) return Promise.reject(new Error('Invalid event'));
        if (this.pending.has(event.id)) return Promise.reject(new Error('Publication already pending'));
        return new Promise((resolve, reject) => {
            const finish = (ok, reason, acknowledged = false) => {
                clearTimeout(timer);
                this.pending.delete(event.id);
                if (ok) resolve(reason);
                else {
                    const error = new Error(reason || 'Relay rejected event');
                    if (acknowledged) error.code = 'RELAY_REJECTED';
                    reject(error);
                }
            };
            const timer = setTimeout(() => finish(false, 'Publication timed out'), timeout);
            this.pending.set(event.id, finish);
            try { this.socket.send(JSON.stringify([verb, event])); }
            catch (error) { finish(false, error.message); }
        });
    }
    close() { this.socket?.close(); }
}
export class SimplePool {
    constructor() { this.relays = new Map(); }
    ensureRelay(url) {
        if (!this.relays.has(url)) {
            const promise = Relay.connect(url).catch(error => {
                this.relays.delete(url);
                throw error;
            });
            this.relays.set(url, promise);
        }
        return this.relays.get(url).then(relay => relay.connect().then(() => relay));
    }
    publish(urls, event) {
        return urls.map(url => this.ensureRelay(url).then(relay => relay.publish(event)));
    }
    subscribeMany(urls, filters, handlers = {}) {
        const subs = [];
        const seen = new Set();
        let closed = false;
        const targets = [...new Set(urls)];
        const reasons = new Map();
        let eoseCount = 0;
        if (!targets.length) queueMicrotask(() => {
            if (!closed) handlers.onclose?.([]);
        });
        for (const url of targets) {
            let receivedEose = false;
            const end = reason => {
                if (closed || reasons.has(url)) return;
                reasons.set(url, reason instanceof Error ? reason.message : reason);
                if (reasons.size === targets.length) {
                    handlers.onclose?.(targets.map(target => reasons.get(target)));
                }
            };
            this.ensureRelay(url).then(relay => {
                if (closed) return;
                subs.push(relay.subscribe(filters, {
                    onevent: event => {
                        if (seen.has(event.id)) return;
                        seen.add(event.id);
                        handlers.onevent?.(event);
                    },
                    oneose: () => {
                        if (closed || receivedEose || reasons.has(url)) return;
                        receivedEose = true;
                        if (++eoseCount === targets.length) handlers.oneose?.();
                    },
                    onclose: end
                }));
            }).catch(end);
        }
        return { close() { closed = true; for (const sub of subs) sub.close(); } };
    }
    close(urls = [...this.relays.keys()]) {
        for (const url of urls) {
            const relay = this.relays.get(url);
            this.relays.delete(url);
            relay?.then(value => value.close()).catch(() => {});
        }
    }
}


export function generateSecretKey() { return schnorr.utils.randomSecretKey(); }
export function getPublicKey(secretKey) { return hex(schnorr.getPublicKey(secretKey)); }
export function finalizeEvent(template, secretKey) {
    const event = { ...template, pubkey: getPublicKey(secretKey) };
    event.id = getEventHash(event);
    event.sig = hex(schnorr.sign(Uint8Array.from(event.id.match(/../g), v => parseInt(v, 16)), secretKey));
    return event;
}

export function compareEvents(a, b) {
    if (a.created_at !== b.created_at) return b.created_at - a.created_at;
    return a.id.localeCompare(b.id);
}
export function sortEvents(events) { return events.sort(compareEvents); }
export function validateEvent(event) {
    return !!event && typeof event === 'object' && typeof event.kind === 'number' &&
        typeof event.content === 'string' && typeof event.created_at === 'number' &&
        typeof event.pubkey === 'string' && /^[0-9a-f]{64}$/.test(event.pubkey) &&
        Array.isArray(event.tags) && event.tags.every(tag => Array.isArray(tag) && tag.every(v => typeof v === 'string'));
}
export const verifiedSymbol = Symbol('verified');
export const utils = Object.freeze({ bytesToHex });
export const fj = Object.freeze({});
export { nip04 };
