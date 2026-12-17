// NIP-46 remote signing helpers and client implementation.
import { SimplePool, finalizeEvent, generateSecretKey, getPublicKey } from 'zion/tools';
import { encrypt as nip04Encrypt, decrypt as nip04Decrypt } from 'zion/nips/04.js';
import { getConversationKey, v2 as nip44 } from 'zion/nips/44.js';
import { verifyEvent } from '../nostr-core.mjs';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

export { getPublicKey };

export const BUNKER_REGEX = /^bunker:\/\/([0-9a-f]{64})(?:\?.*)?$/i;
const PUBKEY_REGEX = /^[0-9a-f]{64}$/i;

function validateRelay(value) {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        if (!['wss:', 'ws:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
        url.hash = '';
        return url.href.replace(/\/$/, '');
    } catch { return null; }
}

function validateRelays(relays) {
    if (!Array.isArray(relays)) return [];
    return [...new Set(relays.map(validateRelay).filter(Boolean))];
}

function randomHex(bytes = 16) {
    return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

export function generateClientSecretKey() { return generateSecretKey(); }
export function generateNostrConnectSecret() { return randomHex(16); }
export function secretKeyToHex(secretKey) {
    if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) throw new TypeError('Expected 32-byte client key');
    return bytesToHex(secretKey);
}
export function toBunkerURL(pointer) {
    const pubkey = pointer?.pubkey || pointer?.remoteSignerPubkey;
    const relays = validateRelays(pointer?.relays);
    if (!PUBKEY_REGEX.test(pubkey || '') || !relays.length) throw new TypeError('Invalid bunker pointer');
    const url = new URL(`bunker://${pubkey.toLowerCase()}`);
    for (const relay of relays) url.searchParams.append('relay', relay);
    if (typeof pointer.secret === 'string' && pointer.secret) url.searchParams.set('secret', pointer.secret);
    return url.href;
}

export function parseBunkerInput(input) {
    if (typeof input !== 'string' || !/^bunker:\/\//i.test(input.trim())) return null;
    try {
        const url = new URL(input.trim());
        if (url.protocol !== 'bunker:') return null;
        const pubkey = (url.hostname || url.pathname.replace(/^\//, '')).toLowerCase();
        const relays = validateRelays(url.searchParams.getAll('relay'));
        const secret = url.searchParams.get('secret') || null;
        if (!PUBKEY_REGEX.test(pubkey) || !relays.length) return null;
        return { pubkey, remoteSignerPubkey: pubkey, relays, secret };
    } catch { return null; }
}

export function parseNostrConnectURI(input) {
    if (typeof input !== 'string') return null;
    try {
        const url = new URL(input.trim());
        if (url.protocol !== 'nostrconnect:') return null;
        const clientPubkey = (url.hostname || url.pathname.replace(/^\//, '')).toLowerCase();
        const relays = validateRelays(url.searchParams.getAll('relay'));
        const secret = url.searchParams.get('secret');
        if (!PUBKEY_REGEX.test(clientPubkey) || !relays.length || !secret) return null;
        const perms = (url.searchParams.get('perms') || '').split(',').map(value => value.trim()).filter(Boolean);
        return {
            clientPubkey, relays, secret, perms,
            name: url.searchParams.get('name') || '',
            url: url.searchParams.get('url') || '',
            image: url.searchParams.get('image') || '',
        };
    } catch { return null; }
}

export function createNostrConnectURI({ clientPubkey, relays, secret, perms = [], name, url, image }) {
    const safeRelays = validateRelays(relays);
    if (!PUBKEY_REGEX.test(clientPubkey || '') || !safeRelays.length || typeof secret !== 'string' || !secret) {
        throw new TypeError('Invalid Nostr Connect parameters');
    }
    const uri = new URL(`nostrconnect://${clientPubkey.toLowerCase()}`);
    for (const relay of safeRelays) uri.searchParams.append('relay', relay);
    uri.searchParams.set('secret', secret);
    const requestedPerms = Array.isArray(perms) ? perms.filter(value => typeof value === 'string' && value.trim()) : [];
    if (requestedPerms.length) uri.searchParams.set('perms', requestedPerms.join(','));
    for (const [key, value] of Object.entries({ name, url, image })) {
        if (typeof value === 'string' && value) uri.searchParams.set(key, value);
    }
    return uri.href;
}

async function decryptMessage(secretKey, remotePubkey, content) {
    try {
        return JSON.parse(nip44.decrypt(content, getConversationKey(secretKey, remotePubkey)));
    } catch (nip44Error) {
        // Accept older signers that still use NIP-04 for NIP-46 responses.
        try { return JSON.parse(nip04Decrypt(secretKey, remotePubkey, content)); }
        catch { throw nip44Error; }
    }
}

function validResponseEvent(event, clientPubkey) {
    return event?.kind === 24133 && PUBKEY_REGEX.test(event.pubkey || '') && verifyEvent(event)
        && (event.tags || []).some(tag => tag[0] === 'p' && tag[1] === clientPubkey);
}

export class BunkerSigner {
    constructor(clientSecretKey, pointer, params = {}) {
        const key = clientSecretKey instanceof Uint8Array
            ? new Uint8Array(clientSecretKey)
            : typeof clientSecretKey === 'string' && PUBKEY_REGEX.test(clientSecretKey)
                ? hexToBytes(clientSecretKey)
                : null;
        if (!key || key.length !== 32) throw new TypeError('Expected 32-byte client key');
        const pubkey = pointer?.pubkey || pointer?.remoteSignerPubkey || '';
        const relays = validateRelays(pointer?.relays);
        if (pubkey && !PUBKEY_REGEX.test(pubkey)) throw new TypeError('Invalid remote-signer public key');
        if (!relays.length) throw new TypeError('At least one valid bunker relay is required');
        this.secretKey = key;
        this.clientPubkey = getPublicKey(this.secretKey);
        this.bp = { pubkey: pubkey.toLowerCase(), relays, secret: pointer?.secret || null };
        this.pool = params.pool || new SimplePool();
        this.ownsPool = !params.pool;
        this.params = params;
        this.timeout = params.timeout ?? 30000;
        this.pending = new Map();
        this.closed = false;
        if (this.bp.pubkey) this._subscribe();
    }

    static fromBunker(clientSecretKey, pointer, params) { return new BunkerSigner(clientSecretKey, pointer, params); }

    get remoteSignerPubkey() { return this.bp.pubkey; }
    get userPubkey() { return this.cachedPubKey || null; }

    static async fromURI(clientSecretKey, connectionURI, params = {}) {
        const connection = parseNostrConnectURI(connectionURI);
        if (!connection) throw new TypeError('Invalid Nostr Connect URI');
        const key = clientSecretKey instanceof Uint8Array
            ? clientSecretKey
            : typeof clientSecretKey === 'string' && PUBKEY_REGEX.test(clientSecretKey)
                ? hexToBytes(clientSecretKey) : null;
        if (!key || key.length !== 32 || getPublicKey(key) !== connection.clientPubkey) {
            throw new TypeError('Nostr Connect URI does not match the client key');
        }
        const pool = params.pool || new SimplePool();
        const ownsPool = !params.pool;
        const timeout = params.timeout ?? 180000;
        const signal = params.signal;
        let timer;
        let abortHandler;
        let subscription;
        try {
            const remotePubkey = await new Promise((resolve, reject) => {
                let settled = false;
                const finish = (error, value) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', abortHandler);
                    subscription?.close?.();
                    if (error) reject(error); else resolve(value);
                };
                abortHandler = () => finish(new Error('Nostr Connect was cancelled'));
                if (signal?.aborted) return abortHandler();
                signal?.addEventListener('abort', abortHandler, { once: true });
                if (timeout > 0) timer = setTimeout(() => finish(new Error('Nostr Connect timed out')), timeout);
                subscription = pool.subscribeMany(connection.relays, [{ kinds: [24133], '#p': [connection.clientPubkey] }], {
                    onevent: async event => {
                        if (!validResponseEvent(event, connection.clientPubkey)) return;
                        try {
                            const response = await decryptMessage(key, event.pubkey, event.content);
                            // The secret in a client-generated URI is the proof that
                            // the first response belongs to the signer the user chose.
                            if (response?.result !== connection.secret) return;
                            finish(null, event.pubkey.toLowerCase());
                        } catch { /* Ignore unrelated or malformed relay events. */ }
                    },
                    onclose: reasons => {
                        if (reasons?.length && reasons.every(reason => reason)) finish(new Error('All Nostr Connect relays closed'));
                    },
                });
            });
            const signer = new BunkerSigner(key, { pubkey: remotePubkey, relays: connection.relays }, { ...params, pool });
            signer.ownsPool = ownsPool;
            return signer;
        } catch (error) {
            if (ownsPool) pool.close();
            throw error;
        }
    }

    _subscribe() {
        const filters = [{ kinds: [24133], '#p': [this.clientPubkey] }];
        this.subscription = this.pool.subscribeMany(this.bp.relays, filters, {
            onevent: event => this._receive(event),
            onclose: reasons => {
                if (!this.closed && reasons?.length && reasons.every(reason => reason)) {
                    this._rejectPending(new Error('Bunker relays closed'));
                }
            },
        });
    }

    async _receive(event) {
        if (this.closed || !validResponseEvent(event, this.clientPubkey)
            || !this.bp.pubkey || event.pubkey !== this.bp.pubkey) return;
        let message;
        try { message = await decryptMessage(this.secretKey, event.pubkey, event.content); }
        catch { return; }
        if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.id !== 'string') return;
        const pending = this.pending.get(message?.id);
        if (!pending) return;
        if (message.result === 'auth_url' && typeof message.error === 'string') {
            try { this.params.onAuthUrl?.(message.error); } catch { /* UI callbacks must not interrupt RPC. */ }
            return;
        }
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(String(message.error)));
        else if (!Object.hasOwn(message, 'result')) pending.reject(new Error('Bunker returned a malformed response'));
        else pending.resolve(message.result);
    }

    _rejectPending(error) {
        for (const [id, item] of this.pending) {
            clearTimeout(item.timer);
            item.reject(error);
            this.pending.delete(id);
        }
    }

    async sendRequest(method, params = []) {
        if (this.closed) throw new Error('Bunker signer is closed');
        if (!this.bp.pubkey) throw new Error('Missing remote-signer public key');
        if (typeof method !== 'string' || !Array.isArray(params) || !params.every(value => typeof value === 'string')) {
            throw new TypeError('NIP-46 requests require a method and string parameters');
        }
        const id = randomHex();
        const payload = JSON.stringify({ id, method, params });
        const content = nip44.encrypt(payload, getConversationKey(this.secretKey, this.bp.pubkey));
        const event = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', this.bp.pubkey]], content }, this.secretKey);
        const response = new Promise((resolve, reject) => {
            const timer = this.timeout > 0 ? setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Bunker request timed out (${method})`));
            }, this.timeout) : undefined;
            this.pending.set(id, { resolve, reject, timer });
        });
        try {
            Promise.allSettled(this.pool.publish(this.bp.relays, event)).then(results => {
                if (results.length && results.every(result => result.status === 'rejected')) {
                    const pending = this.pending.get(id);
                    if (pending) {
                        clearTimeout(pending.timer);
                        this.pending.delete(id);
                        pending.reject(new Error('Failed to publish bunker request'));
                    }
                }
            });
        } catch (error) {
            const pending = this.pending.get(id);
            if (pending) {
                clearTimeout(pending.timer);
                this.pending.delete(id);
                pending.reject(error);
            }
        }
        return response;
    }

    async connect(metadata = {}, requestedPerms = []) {
        const source = metadata && typeof metadata === 'object' ? metadata : {};
        const info = Object.fromEntries(['name', 'url', 'image'].filter(key => typeof source[key] === 'string' && source[key])
            .map(key => [key, source[key]]));
        const permissions = Array.isArray(requestedPerms)
            ? requestedPerms.filter(value => typeof value === 'string' && value.trim()).join(',')
            : typeof requestedPerms === 'string' ? requestedPerms : '';
        // Keep the fourth parameter in place so metadata is sent even when no
        // permissions are requested, as required by the bunker connection flow.
        return this.sendRequest('connect', [this.bp.pubkey, this.bp.secret || '', permissions, JSON.stringify(info)]);
    }

    async ping() {
        const response = await this.sendRequest('ping', []);
        if (response !== 'pong') throw new Error('Bunker did not return pong');
    }

    async logout() {
        try { return await this.sendRequest('logout', []); }
        finally { await this.close(); }
    }

    async getPublicKey() {
        if (!this.cachedPubKey) {
            const pubkey = await this.sendRequest('get_public_key', []);
            if (typeof pubkey !== 'string' || !PUBKEY_REGEX.test(pubkey)) throw new Error('Bunker returned an invalid user public key');
            this.cachedPubKey = pubkey.toLowerCase();
        }
        return this.cachedPubKey;
    }

    async signEvent(event) {
        const pubkey = this.cachedPubKey || await this.getPublicKey();
        const template = {
            kind: event?.kind,
            content: event?.content,
            tags: event?.tags,
            created_at: event?.created_at,
        };
        if (!Number.isSafeInteger(template.kind) || typeof template.content !== 'string'
            || !Array.isArray(template.tags) || !Number.isSafeInteger(template.created_at)) {
            throw new TypeError('Invalid event template');
        }
        const result = await this.sendRequest('sign_event', [JSON.stringify(template)]);
        let signed;
        try { signed = typeof result === 'string' ? JSON.parse(result) : result; }
        catch { throw new Error('Bunker returned malformed signed event JSON'); }
        if (!verifyEvent(signed) || signed.pubkey !== pubkey || signed.kind !== template.kind
            || signed.content !== template.content || signed.created_at !== template.created_at
            || JSON.stringify(signed.tags) !== JSON.stringify(template.tags)) {
            throw new Error('Bunker returned an invalid or modified event');
        }
        return signed;
    }

    async nip04Encrypt(pubkey, plaintext) { return this.sendRequest('nip04_encrypt', [pubkey, plaintext]); }
    async nip04Decrypt(pubkey, ciphertext) { return this.sendRequest('nip04_decrypt', [pubkey, ciphertext]); }
    async nip44Encrypt(pubkey, plaintext) { return this.sendRequest('nip44_encrypt', [pubkey, plaintext]); }
    async nip44Decrypt(pubkey, ciphertext) { return this.sendRequest('nip44_decrypt', [pubkey, ciphertext]); }

    async switchRelays() {
        const updated = await this.sendRequest('switch_relays', []);
        if (updated == null) return false;
        let relays;
        try { relays = validateRelays(Array.isArray(updated) ? updated : JSON.parse(updated)); }
        catch { throw new Error('Bunker returned an invalid relay list'); }
        if (typeof this.params.allowedRelays === 'function') {
            relays = validateRelays(this.params.allowedRelays(relays));
        }
        if (!relays.length) throw new Error('Bunker returned an empty relay list');
        if (JSON.stringify(relays) === JSON.stringify(this.bp.relays)) return false;
        this.subscription?.close?.();
        this.bp.relays = relays;
        this._subscribe();
        return true;
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        this.subscription?.close?.();
        this._rejectPending(new Error('Bunker signer closed'));
        this.secretKey?.fill(0);
        if (this.ownsPool) this.pool.close();
    }
}

export async function fetchBunkerProviders(pool, relays, { timeout = 5000 } = {}) {
    const safeRelays = validateRelays(relays);
    if (!pool || !safeRelays.length) return [];
    const events = await new Promise(resolve => {
        const found = new Map();
        let settled = false;
        let sub;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            sub?.close?.();
            resolve([...found.values()]);
        };
        const timer = setTimeout(finish, timeout);
        sub = pool.subscribeMany(safeRelays, [{ kinds: [31990], '#k': ['24133'] }], {
            onevent: event => {
                if (!verifyEvent(event) || event.kind !== 31990 || !event.tags?.some(tag => tag[0] === 'k' && tag[1] === '24133')) return;
                const bunkerRelays = validateRelays(event.tags.filter(tag => tag[0] === 'relay').map(tag => tag[1]));
                if (!bunkerRelays.length) return;
                found.set(event.pubkey, {
                    bunkerPointer: { pubkey: event.pubkey, relays: bunkerRelays, secret: null },
                    name: event.tags.find(tag => tag[0] === 'name')?.[1] || '',
                    picture: event.tags.find(tag => tag[0] === 'picture')?.[1] || '',
                    website: event.tags.find(tag => tag[0] === 'website')?.[1] || '',
                    nostrconnectURL: event.tags.find(tag => tag[0] === 'nostrconnect_url')?.[1] || '',
                    about: event.content || '',
                });
            },
            oneose: finish,
        });
    });
    return events;
}

