import { parseURI } from './21.js';

export function* references(text) {
    const pattern = /\bnostr:(?:npub|nprofile|note|nevent|naddr)1[023456789acdefghjklmnpqrstuvwxyz]+\b/gi;
    for (const match of text.matchAll(pattern)) {
        let pointer;
        try { pointer = parseURI(match[0]); } catch { continue; }
        yield { uri: match[0], start: match.index, end: match.index + match[0].length, pointer };
    }
}

export * from "../vendor/nostr-tools/nip27.js";
