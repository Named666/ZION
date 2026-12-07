export function otsEvent(content, targetEventId, targetKind, relay) {
    if (typeof content !== 'string') throw new TypeError('Expected base64 OTS content');
    if (!/^[0-9a-f]{64}$/i.test(targetEventId || '') || !Number.isSafeInteger(targetKind)) {
        throw new TypeError('Expected target event id and kind');
    }
    return { kind: 1040, created_at: Math.floor(Date.now() / 1000),
        tags: [['e', targetEventId.toLowerCase(), relay || ''], ['k', String(targetKind)]], content };
}
export function parseOtsEvent(event) {
    if (event?.kind !== 1040 || !Array.isArray(event.tags)) return null;
    const target = event.tags.find(tag => tag[0] === 'e');
    const kind = event.tags.find(tag => tag[0] === 'k');
    return { content: event.content, targetEventId: target?.[1] || null,
        relay: target?.[2] || null, targetKind: kind?.[1] ? Number(kind[1]) : null };
}
