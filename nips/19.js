import { bech32 } from '@scure/base';

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
function encode(prefix, value) {
    const bytes = value instanceof Uint8Array ? value : typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
        ? Uint8Array.from(value.match(/../g), v => parseInt(v, 16)) : null;
    if (!bytes || bytes.length !== 32) throw new Error('Expected a 32-byte identifier');
    return bech32.encode(prefix, bech32.toWords(bytes));
}

const utf8 = new TextEncoder();
const reader = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function keyBytes(value) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
        throw new TypeError('Expected a 32-byte hex identifier');
    }
    return Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
}

function textBytes(value) {
    if (typeof value !== 'string') throw new TypeError('Expected text');
    return utf8.encode(value);
}

function pointer(prefix, special, relays = [], author, kind) {
    const bytes = [];
    function append(type, field) {
        if (field.length > 255) throw new RangeError('NIP-19 field exceeds 255 bytes');
        if (bytes.length + field.length + 2 > 3120) throw new RangeError('Pointer too long');
        bytes.push(type, field.length, ...field);
    }
    if (kind !== undefined) {
        if (!Number.isInteger(kind) || kind < 0 || kind > 0xffffffff) throw new RangeError('Invalid kind');
        const field = new Uint8Array(4);
        new DataView(field.buffer).setUint32(0, kind);
        append(3, field);
    }
    if (author !== undefined) append(2, keyBytes(author));
    if (!Array.isArray(relays)) throw new TypeError('Expected relay hints array');
    for (const relay of relays) append(1, textBytes(relay));
    append(0, special);
    return bech32.encode(prefix, bech32.toWords(Uint8Array.from(bytes)), 5000);
}

export function nprofileEncode({ pubkey, relays }) {
    return pointer('nprofile', keyBytes(pubkey), relays);
}

export function neventEncode({ id, relays, author, kind }) {
    return pointer('nevent', keyBytes(id), relays, author, kind);
}

export function naddrEncode({ identifier, pubkey, relays, kind }) {
    if (pubkey === undefined || kind === undefined) throw new TypeError('Missing address fields');
    return pointer('naddr', textBytes(identifier), relays, pubkey, kind);
}

function readPointer(type, bytes) {
    const fields = new Map();
    for (let offset = 0; offset < bytes.length;) {
        const tag = bytes[offset++];
        const length = bytes[offset++];
        if (length === undefined || offset + length > bytes.length) throw new Error('Truncated NIP-19 field');
        if (!fields.has(tag)) fields.set(tag, []);
        fields.get(tag).push(bytes.subarray(offset, offset + length));
        offset += length;
    }
    function first(tag, size) {
        const field = fields.get(tag)?.[0];
        if (!field || (size !== undefined && field.length !== size)) throw new Error('Invalid pointer field ' + tag);
        return field;
    }
    if (type === 'nrelay') return reader.decode(first(0));
    const relays = (fields.get(1) || []).map(field => reader.decode(field));
    if (type === 'nprofile') return { pubkey: hex(first(0, 32)), relays };
    const data = type === 'nevent'
        ? { id: hex(first(0, 32)), relays }
        : { identifier: reader.decode(first(0)), relays };
    if (type === 'naddr' || fields.has(2)) {
        data[type === 'naddr' ? 'pubkey' : 'author'] = hex(first(2, 32));
    }
    if (type === 'naddr' || fields.has(3)) {
        const field = first(3, 4);
        data.kind = new DataView(field.buffer, field.byteOffset, 4).getUint32(0);
    }
    return data;
}

export const nip19 = {
    nprofileEncode, neventEncode, naddrEncode,
    npubEncode: value => encode('npub', value),
    nsecEncode: value => encode('nsec', value),
    noteEncode: value => encode('note', value),
    decode(value) {
        const { prefix, words } = bech32.decode(value, 5000);
        if (['nprofile', 'nevent', 'naddr', 'nrelay'].includes(prefix)) {
            return { type: prefix, data: readPointer(prefix, Uint8Array.from(bech32.fromWords(words))) };
        }
        if (!['npub', 'nsec', 'note'].includes(prefix)) throw new Error('Unsupported NIP-19 type');
        const bytes = Uint8Array.from(bech32.fromWords(words));
        if (bytes.length !== 32) throw new Error('Expected a 32-byte identifier');
        return { type: prefix, data: prefix === 'nsec' ? bytes : hex(bytes) };
    }
};

export const BECH32_REGEX = /[\x21-\x7E]{1,83}1[023456789acdefghjklmnpqrstuvwxyz]{6,}/;
export const Bech32MaxSize = 5000;
export const NostrTypeGuard = Object.freeze({
    isNProfile: value => typeof value === 'string' && value.startsWith('nprofile1'),
    isNEvent: value => typeof value === 'string' && value.startsWith('nevent1'),
    isNAddr: value => typeof value === 'string' && value.startsWith('naddr1'),
    isNSec: value => typeof value === 'string' && value.startsWith('nsec1'),
    isNPub: value => typeof value === 'string' && value.startsWith('npub1'),
    isNote: value => typeof value === 'string' && value.startsWith('note1'),
    isNcryptsec: value => typeof value === 'string' && value.startsWith('ncryptsec1')
});
export const decode = nip19.decode;
export const npubEncode = nip19.npubEncode;
export const nsecEncode = nip19.nsecEncode;
export const noteEncode = nip19.noteEncode;
export const noteDecode = value => {
    const decoded = nip19.decode(value);
    if (decoded.type !== 'note') throw new TypeError('Expected a note identifier');
    return decoded.data;
};
export const npubDecode = value => {
    const decoded = nip19.decode(value);
    if (decoded.type !== 'npub') throw new TypeError('Expected a public key identifier');
    return decoded.data;
};
export const profileDecode = value => {
    const decoded = nip19.decode(value);
    if (decoded.type === 'npub') return { pubkey: decoded.data, relays: [] };
    if (decoded.type === 'nprofile') return decoded.data;
    throw new TypeError('Expected an npub or nprofile identifier');
};
export function encodeBytes(prefix, bytes) {
    if (typeof prefix !== 'string' || !(bytes instanceof Uint8Array)) throw new TypeError('Expected bech32 prefix and bytes');
    return bech32.encode(prefix, bech32.toWords(bytes), Bech32MaxSize);
}
export function decodeNostrURI(value) {
    if (typeof value !== 'string') return { type: 'invalid', data: null };
    const match = /^nostr:((?:npub|nprofile|note|nevent|naddr)1[023456789acdefghjklmnpqrstuvwxyz]+)$/i.exec(value);
    if (!match) return { type: 'invalid', data: null };
    try { return nip19.decode(match[1].toLowerCase()); }
    catch { return { type: 'invalid', data: null }; }
}
