// NIP-47 connection URIs and encrypted payment request events.
import * as nip04 from 'zion/nips/04.js';
import { getConversationKey, v2 as nip44v2 } from 'zion/nips/44.js';
import { finalizeEvent } from 'zion/tools';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

const PUBKEY = /^[0-9a-f]{64}$/i;
const SECRET = /^[0-9a-f]{64}$/i;

export function parseConnectionString(connectionString) {
    if (typeof connectionString !== 'string') throw new TypeError('Expected NWC connection URI');
    let uri;
    try { uri = new URL(connectionString); } catch { throw new TypeError('Invalid NWC connection URI'); }
    if (uri.protocol !== 'nostr+walletconnect:') throw new TypeError('Expected nostr+walletconnect URI');
    const pubkey = decodeURIComponent(uri.hostname || uri.pathname.replace(/^\//, ''));
    const relays = uri.searchParams.getAll('relay');
    const secret = uri.searchParams.get('secret');
    if (!PUBKEY.test(pubkey) || !relays.length || !secret || !SECRET.test(secret)) throw new TypeError('Invalid NWC connection URI fields');
    for (const relay of relays) {
        let endpoint;
        try { endpoint = new URL(relay); } catch { throw new TypeError('Invalid relay URL in NWC URI'); }
        if (endpoint.protocol !== 'ws:' && endpoint.protocol !== 'wss:') throw new TypeError('NWC relay must use ws or wss');
    }
    return { pubkey: pubkey.toLowerCase(), relay: relays[0], relays, secret: secret.toLowerCase() };
}

export async function makeNwcRequestEvent(pubkey, secretKey, invoice, { encryption = 'nip44_v2', created_at = Math.floor(Date.now() / 1000), expiration } = {}) {
    if (typeof pubkey !== 'string' || !PUBKEY.test(pubkey)) throw new TypeError('Expected wallet service public key');
    if (typeof invoice !== 'string' || !invoice.trim()) throw new TypeError('Expected payment invoice');
    const secret = secretKey instanceof Uint8Array ? secretKey : typeof secretKey === 'string' && SECRET.test(secretKey) ? hexToBytes(secretKey) : null;
    if (!secret || secret.length !== 32) throw new TypeError('Expected a 32-byte NWC secret key');
    if (!Number.isSafeInteger(created_at) || created_at < 0) throw new TypeError('Invalid event timestamp');
    if (encryption !== 'nip44_v2' && encryption !== 'nip04') throw new TypeError('Unsupported NWC encryption mode');
    const plaintext = JSON.stringify({ method: 'pay_invoice', params: { invoice } });
    const content = encryption === 'nip44_v2'
        ? nip44v2.encrypt(plaintext, getConversationKey(secret, pubkey))
        : nip04.encrypt(bytesToHex(secret), pubkey, plaintext);
    const tags = [['p', pubkey.toLowerCase()], ['encryption', encryption]];
    if (expiration !== undefined) {
        if (!Number.isSafeInteger(expiration) || expiration < 0) throw new TypeError('Invalid NWC expiration');
        tags.push(['expiration', String(expiration)]);
    }
    return finalizeEvent({ kind: 23194, created_at, content, tags }, secret);
}
