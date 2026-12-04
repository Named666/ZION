// NIP-46 remote signer client focused on the connect, key lookup and signing flow.
import { SimplePool, finalizeEvent, generateSecretKey, getPublicKey } from '../tools.js';
import { encrypt as nip04Encrypt, decrypt as nip04Decrypt } from './04.js';
import { getConversationKey, v2 as nip44 } from './44.js';
import { verifyEvent } from '../nostr-core.mjs';

export const BUNKER_REGEX = /^bunker:\/\/([0-9a-f]{64})(?:\?.*)?$/i;
let requestFetch = globalThis.fetch?.bind(globalThis);
export function useFetchImplementation(fetchImplementation) {
    if (typeof fetchImplementation !== 'function') throw new TypeError('Expected fetch implementation');
    requestFetch = fetchImplementation;
}
export function toBunkerURL(pointer) {
    if (!pointer || !pointer.pubkey || !Array.isArray(pointer.relays) || !pointer.relays.length) throw new TypeError('Invalid bunker pointer');
    const url = new URL('bunker://' + pointer.pubkey);
    for (const relay of pointer.relays) url.searchParams.append('relay', relay);
    if (pointer.secret) url.searchParams.set('secret', pointer.secret);
    return url.href;
}
export async function parseBunkerInput(input) {
    if (typeof input !== 'string' || !input.startsWith('bunker://')) return null;
    try {
        const url = new URL(input);
        const pubkey = url.hostname || url.pathname.replace(/^\//, '');
        const relays = url.searchParams.getAll('relay');
        const secret = url.searchParams.get('secret');
        if (!/^[0-9a-f]{64}$/i.test(pubkey) || !relays.length) return null;
        return { pubkey: pubkey.toLowerCase(), relays, secret };
    } catch { return null; }
}
export async function queryBunkerProfile() { return null; }
export function createNostrConnectURI({ clientPubkey, relays, secret, perms, name, url, image }) {
    if (!/^[0-9a-f]{64}$/i.test(clientPubkey) || !Array.isArray(relays) || !relays.length || typeof secret !== 'string') throw new TypeError('Invalid Nostr Connect parameters');
    const uri = new URL('nostrconnect://' + clientPubkey);
    for (const relay of relays) uri.searchParams.append('relay', relay);
    uri.searchParams.set('secret', secret);
    if (perms?.length) uri.searchParams.set('perms', perms.join(','));
    for (const [key, value] of Object.entries({ name, url, image })) if (value) uri.searchParams.set(key, value);
    return uri.href;
}

export class BunkerSigner {
    constructor(clientSecretKey, pointer, params = {}) {
        this.secretKey = clientSecretKey instanceof Uint8Array ? clientSecretKey : null;
        if (!this.secretKey || this.secretKey.length !== 32) throw new TypeError('Expected 32-byte client key');
        this.bp = pointer;
        this.pool = params.pool || new SimplePool();
        this.params = params;
        this.timeout = params.timeout ?? 30000;
        this.pending = new Map();
        this.clientPubkey = getPublicKey(this.secretKey);
        this.closed = false;
        this._subscribe();
    }
    static fromBunker(clientSecretKey, pointer, params) { return new BunkerSigner(clientSecretKey, pointer, params); }
    static async fromURI(clientSecretKey, connectionURI, params = {}) {
        const url = new URL(connectionURI);
        if (url.protocol !== 'nostrconnect:') throw new TypeError('Expected nostrconnect URI');
        const pointer = { pubkey: url.searchParams.get('pubkey') || url.searchParams.get('bunker'), relays: url.searchParams.getAll('relay'), secret: url.searchParams.get('secret') };
        if (!pointer.pubkey) throw new Error('Bunker public key is learned after Nostr Connect; use fromBunker after connection');
        return new BunkerSigner(clientSecretKey, pointer, params);
    }
    _subscribe() {
        const filters = [{ kinds: [24133], '#p': [this.clientPubkey] }];
        this.subscription = this.pool.subscribeMany(this.bp.relays, filters, {
            onevent: event => this._receive(event),
            onclose: reason => { if (!this.closed) this._rejectPending(new Error('Bunker relay closed: ' + reason)); }
        });
    }
    _receive(event) {
        if (!verifyEvent(event) || event.kind !== 24133 || !this.bp.pubkey || event.pubkey !== this.bp.pubkey) return;
        let message;
        try {
            const key = getConversationKey(this.secretKey, event.pubkey);
            message = JSON.parse(nip44.decrypt(event.content, key));
        } catch {
            try { message = JSON.parse(nip04Decrypt(this.secretKey, event.pubkey, event.content)); } catch { return; }
        }
        const pending = this.pending.get(message?.id);
        if (!pending) return;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(String(message.error)));
        else pending.resolve(message.result);
    }
    _rejectPending(error) { for (const [id, item] of this.pending) { clearTimeout(item.timer); item.reject(error); this.pending.delete(id); } }
    async sendRequest(method, params = []) {
        if (this.closed) throw new Error('Bunker signer is closed');
        if (!this.bp.pubkey) throw new Error('Missing bunker public key');
        const id = [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        const payload = JSON.stringify({ id, method, params });
        const conversationKey = getConversationKey(this.secretKey, this.bp.pubkey);
        const content = nip44.encrypt(payload, conversationKey);
        const event = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', this.bp.pubkey]], content }, this.secretKey);
        const response = new Promise((resolve, reject) => {
            const timer = this.timeout > 0 ? setTimeout(() => { this.pending.delete(id); reject(new Error('Bunker request timed out')); }, this.timeout) : undefined;
            this.pending.set(id, { resolve, reject, timer });
        });
        const publication = this.pool.publish(this.bp.relays, event);
        const results = await Promise.allSettled(publication);
        if (results.every(result => result.status === 'rejected')) {
            const pending = this.pending.get(id);
            if (pending) { clearTimeout(pending.timer); this.pending.delete(id); pending.reject(new Error('Failed to publish bunker request')); }
        }
        return response;
    }
    async ping() { const response = await this.sendRequest('connect', [this.clientPubkey, this.bp.secret || '', '']); if (response !== 'pong') throw new Error('Bunker did not return pong'); }
    async connect(metadata = {}) { await this.sendRequest('connect', [this.clientPubkey, this.bp.secret || '', Object.entries(metadata).map(([k,v]) => `${k}=${v}`).join('&')]); }
    async logout() { try { await this.sendRequest('disconnect', []); } finally { await this.close(); } }
    async getPublicKey() { return this.cachedPubKey ??= await this.sendRequest('get_public_key', []); }
    async signEvent(event) {
        const result = await this.sendRequest('sign_event', [JSON.stringify(event)]);
        const signed = typeof result === 'string' ? JSON.parse(result) : result;
        if (!verifyEvent(signed)) throw new Error('Bunker returned an invalid event');
        return signed;
    }
    async nip04Encrypt(pubkey, plaintext) { return this.sendRequest('nip04_encrypt', [pubkey, plaintext]); }
    async nip04Decrypt(pubkey, ciphertext) { return this.sendRequest('nip04_decrypt', [pubkey, ciphertext]); }
    async nip44Encrypt(pubkey, plaintext) { return this.sendRequest('nip44_encrypt', [pubkey, plaintext]); }
    async nip44Decrypt(pubkey, ciphertext) { return this.sendRequest('nip44_decrypt', [pubkey, ciphertext]); }
    async switchRelays() { this.subscription?.close?.(); this._subscribe(); return true; }
    async close() { this.closed = true; this.subscription?.close?.(); this._rejectPending(new Error('Bunker signer closed')); }
}

export async function createAccount(bunker, params, username, domain, email, localSecretKey = generateSecretKey()) {
    const signer = BunkerSigner.fromBunker(localSecretKey, bunker.bunkerPointer, params);
    await signer.sendRequest('create_account', [username, domain, email || '']);
    return signer;
}
export async function fetchBunkerProviders(pool, relays) {
    const events = await new Promise(resolve => {
        const found = [];
        const sub = pool.subscribeMany(relays, [{ kinds: [31990], '#k': ['24133'] }], { onevent: event => found.push(event), oneose: () => { sub.close(); resolve(found); } });
        setTimeout(() => { sub.close(); resolve(found); }, 5000);
    });
    return events.map(event => ({ bunkerPointer: { pubkey: event.pubkey, relays: event.tags.filter(tag => tag[0] === 'relay').map(tag => tag[1]), secret: null }, domain: '', nip05: '', name: event.tags.find(tag => tag[0] === 'name')?.[1] || '', picture: event.tags.find(tag => tag[0] === 'picture')?.[1] || '', about: '', website: '', local: false }));
}
