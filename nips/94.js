export function fileMetadata({ url, mimeType, sha256, description = '' }) {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Expected HTTP file URL');
    if (typeof mimeType !== 'string' || !mimeType.includes('/') || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new TypeError('Expected MIME type and lowercase file digest');
    }
    return { kind: 1063, created_at: Math.floor(Date.now() / 1000), content: description,
        tags: [['url', url], ['m', mimeType.toLowerCase()], ['x', sha256]] };
}

const one = (event, name, required = false) => {
    const tags = event.tags.filter(tag => tag[0] === name);
    if (tags.length > 1 || required && !tags.length) throw new Error(`Invalid or missing NIP-94 ${name} tag`);
    return tags[0]?.[1];
};
export function generateEventTemplate(metadata) {
    if (!metadata || typeof metadata !== 'object') throw new TypeError('Expected file metadata');
    const tags = [['url', metadata.url], ['m', metadata.m], ['x', metadata.x]];
    for (const key of ['ox', 'size', 'dim', 'magnet', 'i', 'blurhash', 'thumb', 'image', 'summary', 'alt']) if (metadata[key]) tags.push([key, metadata[key]]);
    for (const fallback of metadata.fallback || []) tags.push(['fallback', fallback]);
    return { kind: 1063, created_at: Math.floor(Date.now() / 1000), content: metadata.content || '', tags };
}
export function validateEvent(event) {
    try { parseEvent(event); return true; } catch { return false; }
}
export function parseEvent(event) {
    if (event?.kind !== 1063 || !Array.isArray(event.tags)) throw new TypeError('Expected NIP-94 file event');
    const url = one(event, 'url', true), m = one(event, 'm', true), x = one(event, 'x', true);
    if (!/^[0-9a-f]{64}$/i.test(x) || typeof m !== 'string' || !m.includes('/')) throw new Error('Invalid file digest or media type');
    const metadata = { content: event.content, url, m, x };
    for (const key of ['ox', 'size', 'dim', 'magnet', 'i', 'blurhash', 'thumb', 'image', 'summary', 'alt']) {
        const value = one(event, key); if (value !== undefined) metadata[key] = value;
    }
    metadata.fallback = event.tags.filter(tag => tag[0] === 'fallback').map(tag => tag[1]);
    return metadata;
}
