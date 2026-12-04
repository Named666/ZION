export function fileMetadata({ url, mimeType, sha256, description = '' }) {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Expected HTTP file URL');
    if (typeof mimeType !== 'string' || !mimeType.includes('/') || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new TypeError('Expected MIME type and lowercase file digest');
    }
    return { kind: 1063, created_at: Math.floor(Date.now() / 1000), content: description,
        tags: [['url', url], ['m', mimeType.toLowerCase()], ['x', sha256]] };
}

export * from "../vendor/nostr-tools/nip94.js";
