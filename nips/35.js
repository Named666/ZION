// NIP-35 torrent index events (kind 2003) and comments (kind 2004).
const KIND = 2003;
const V1_INFOHASH = /^[0-9a-f]{40}$/i;

function values(event, name) {
    return event.tags.filter(tag => Array.isArray(tag) && tag[0] === name);
}

function single(event, name, required = false) {
    const found = values(event, name);
    if (found.length > 1 || required && found.length !== 1) {
        throw new TypeError(`Invalid or missing NIP-35 ${name} tag`);
    }
    return found[0]?.[1];
}

function text(value, label, required = false) {
    if (typeof value !== 'string' || required && !value.trim()) {
        throw new TypeError(`Expected ${required ? 'non-empty ' : ''}${label}`);
    }
    return value;
}

function infohash(value) {
    const hash = text(value, '40-character BitTorrent v1 infohash', true);
    if (!V1_INFOHASH.test(hash)) throw new TypeError('Expected a 40-character BitTorrent v1 infohash');
    return hash.toLowerCase();
}

function fileEntry(file) {
    if (!Array.isArray(file) || file.length < 1 || file.length > 2) throw new TypeError('Expected file as [path, size]');
    const path = text(file[0], 'file path', true);
    if (file[1] === undefined) return [path];
    const size = String(file[1]);
    if (!/^\d+$/.test(size)) throw new TypeError('Expected file size in bytes');
    return [path, size];
}

function stringList(input, label) {
    if (input === undefined) return [];
    if (!Array.isArray(input)) throw new TypeError(`Expected ${label} array`);
    return input.map(value => text(value, label, true));
}

/** Build an unsigned NIP-35 kind-2003 event template for the caller to sign and publish. */
export function generateEventTemplate(torrent) {
    if (!torrent || typeof torrent !== 'object') throw new TypeError('Expected torrent metadata');
    const title = text(torrent.title, 'torrent title', true);
    const hash = infohash(torrent.infoHash ?? torrent.info_hash ?? torrent.btih);
    const tags = [['title', title], ['x', hash]];
    for (const file of torrent.files || []) tags.push(['file', ...fileEntry(file)]);
    for (const tracker of stringList(torrent.trackers, 'tracker')) tags.push(['tracker', tracker]);
    for (const id of stringList(torrent.identifiers, 'external identifier')) tags.push(['i', id]);
    for (const category of stringList(torrent.categories ?? torrent.hashtags, 'category')) tags.push(['t', category]);
    return { kind: KIND, created_at: Math.floor(Date.now() / 1000), content: torrent.description || '', tags };
}

/** Parse a NIP-35 kind-2003 event into normalized torrent index metadata. */
export function parseEvent(event) {
    if (event?.kind !== KIND || !Array.isArray(event.tags)) throw new TypeError('Expected NIP-35 kind-2003 event');
    const title = text(single(event, 'title', true), 'torrent title', true);
    const hash = infohash(single(event, 'x', true));
    const files = values(event, 'file').map(tag => {
        if (tag.length < 2 || tag.length > 3) throw new TypeError('Invalid NIP-35 file tag');
        return fileEntry(tag.slice(1));
    });
    return {
        title, infoHash: hash, description: typeof event.content === 'string' ? event.content : '',
        files, trackers: values(event, 'tracker').map(tag => text(tag[1], 'tracker URL', true)),
        identifiers: values(event, 'i').map(tag => text(tag[1], 'external identifier', true)),
        categories: values(event, 't').map(tag => text(tag[1], 'category', true))
    };
}

export function validateEvent(event) {
    try { parseEvent(event); return true; } catch { return false; }
}

/** Build the NIP-01 filter for NIP-35 torrent events, optionally narrowed by v1 hash. */
export function createFilter({ infoHash, info_hash, btih, limit } = {}) {
    const filter = { kinds: [KIND] };
    const hash = infoHash ?? info_hash ?? btih;
    if (hash !== undefined) filter['#x'] = [infohash(hash)];
    if (limit !== undefined) {
        if (!Number.isInteger(limit) || limit < 1) throw new TypeError('Expected positive integer limit');
        filter.limit = limit;
    }
    return filter;
}

export const NIP_35_KIND = KIND;
