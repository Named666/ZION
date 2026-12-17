import { parseURI } from 'zion/nip21';

export function* references(text) {
    const pattern = /\bnostr:(?:npub|nprofile|note|nevent|naddr)1[023456789acdefghjklmnpqrstuvwxyz]+\b/gi;
    for (const match of text.matchAll(pattern)) {
        let pointer;
        try { pointer = parseURI(match[0]); } catch { continue; }
        yield { uri: match[0], start: match.index, end: match.index + match[0].length, pointer };
    }
}

const wordBoundary = /[\p{L}\p{N}_]/u;
export function* parse(input) {
    const event = typeof input === 'string' ? { content: input, tags: [] } : input;
    if (!event || typeof event.content !== 'string' || !Array.isArray(event.tags)) throw new TypeError('Expected text or event');
    const emojis = event.tags.filter(tag => tag[0] === 'emoji' && tag.length >= 3).map(tag => ({ shortcode: tag[1], url: tag[2] }));
    const pattern = /nostr:(?:npub|nprofile|note|nevent|naddr)1[023456789acdefghjklmnpqrstuvwxyz]+|#[\p{L}\p{N}_]+|:[\w-]+:/giu;
    let cursor = 0;
    for (const match of event.content.matchAll(pattern)) {
        const start = match.index, end = start + match[0].length;
        if (start > cursor) yield { type: 'text', text: event.content.slice(cursor, start), start: cursor, end: start };
        if (match[0].startsWith('nostr:')) {
            try {
                const { type, data } = parseURI(match[0]);
                const pointer = type === 'npub' ? { pubkey: data } : type === 'note' ? { id: data } : data;
                yield { type: 'reference', pointer, start, end };
            } catch { yield { type: 'text', text: match[0], start, end }; }
        } else if (match[0][0] === '#') {
            const before = event.content[start - 1];
            if (before && wordBoundary.test(before)) yield { type: 'text', text: match[0], start, end };
            else yield { type: 'hashtag', value: match[0].slice(1), start, end };
        } else {
            const shortcode = match[0].slice(1, -1);
            const emoji = emojis.find(item => item.shortcode === shortcode);
            yield emoji ? { type: 'emoji', ...emoji, start, end } : { type: 'text', text: match[0], start, end };
        }
        cursor = end;
    }
    if (cursor < event.content.length) yield { type: 'text', text: event.content.slice(cursor), start: cursor, end: event.content.length };
}
