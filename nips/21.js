import { nip19, decode, BECH32_REGEX } from 'zion/nip19';

export function parseURI(uri) {
    if (typeof uri !== 'string' || !/^nostr:/i.test(uri)) throw new TypeError('Expected nostr URI');
    const result = nip19.decode(uri.slice(6));
    if (result.type === 'nsec') throw new Error('Secret keys cannot be shared as nostr URIs');
    return result;
}

export const NOSTR_URI_REGEX = new RegExp(`nostr:(${BECH32_REGEX.source})`);
export function test(value) {
    if (typeof value !== 'string' || !value.startsWith('nostr:')) return false;
    try { parse(value); return true; } catch { return false; }
}
export function parse(uri) {
    if (typeof uri !== 'string' || !uri.startsWith('nostr:')) throw new TypeError('Invalid Nostr URI');
    const value = uri.slice(6);
    return { uri, value, decoded: decode(value) };
}
