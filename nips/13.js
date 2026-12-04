export function getPow(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new TypeError('Expected event ID');
    const index = id.search(/[1-9a-f]/);
    return index < 0 ? 256 : index * 4 + Math.clz32(parseInt(id[index], 16)) - 28;
}

export * from "../vendor/nostr-tools/nip13.js";
