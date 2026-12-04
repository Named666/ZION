import { nip19 } from './19.js';

export function parseURI(uri) {
    if (typeof uri !== 'string' || !/^nostr:/i.test(uri)) throw new TypeError('Expected nostr URI');
    const result = nip19.decode(uri.slice(6));
    if (result.type === 'nsec') throw new Error('Secret keys cannot be shared as nostr URIs');
    return result;
}

export * from "../vendor/nostr-tools/nip21.js";
