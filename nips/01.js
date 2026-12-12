export { serializeEvent, verifyEvent, matchFilters } from '../nostr-core.mjs';

// Kind 0 carries an object encoded as JSON. Treat malformed metadata as absent.
export function parseMetadata(event) {
    if (event?.kind !== 0 || typeof event.content !== 'string') return {};
    try {
        const metadata = JSON.parse(event.content);
        return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    } catch { return {}; }
}
