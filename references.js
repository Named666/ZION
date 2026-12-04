// NIP-27 references and NIP-19 pointers, following nostr-tools public behavior.
import { nip19 } from './nips/19.js';

const mentionRegex = /\bnostr:((note|npub|naddr|nevent|nprofile)1\w+)\b|#\[(\d+)\]/g;

export function parseReferences(event) {
    if (!event || typeof event.content !== 'string' || !Array.isArray(event.tags)) {
        throw new TypeError('Expected a Nostr event');
    }
    const references = [];
    for (const match of event.content.matchAll(mentionRegex)) {
        if (match[2]) {
            try {
                const { type, data } = nip19.decode(match[1]);
                if (type === 'npub') references.push({ text: match[0], profile: { pubkey: data, relays: [] } });
                else if (type === 'nprofile') references.push({ text: match[0], profile: data });
                else if (type === 'note') references.push({ text: match[0], event: { id: data, relays: [] } });
                else if (type === 'nevent') references.push({ text: match[0], event: data });
                else if (type === 'naddr') references.push({ text: match[0], address: data });
            } catch { /* Ignore malformed inline references. */ }
            continue;
        }
        const tag = event.tags[Number.parseInt(match[3], 10)];
        if (!tag) continue;
        if (tag[0] === 'p') references.push({ text: match[0], profile: { pubkey: tag[1], relays: tag[2] ? [tag[2]] : [] } });
        else if (tag[0] === 'e') references.push({ text: match[0], event: { id: tag[1], relays: tag[2] ? [tag[2]] : [] } });
        else if (tag[0] === 'a') {
            const [kind, pubkey, ...identifier] = (tag[1] || '').split(':');
            const parsedKind = Number.parseInt(kind, 10);
            if (Number.isInteger(parsedKind) && pubkey) references.push({ text: match[0], address: {
                identifier: identifier.join(':'), pubkey, kind: parsedKind, relays: tag[2] ? [tag[2]] : []
            } });
        }
    }
    return references;
}
