export function getPow(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new TypeError('Expected event ID');
    const index = id.search(/[1-9a-f]/);
    return index < 0 ? 256 : index * 4 + Math.clz32(parseInt(id[index], 16)) - 28;
}

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export function minePow(unsigned, difficulty, { keepCreatedAt = false, maxIterations = Infinity } = {}) {
    if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 256) throw new RangeError('Invalid proof-of-work difficulty');
    if (!Array.isArray(unsigned?.tags) || typeof unsigned.pubkey !== 'string') throw new TypeError('Expected unsigned event template');
    let nonce = 0;
    const tag = ['nonce', '0', String(difficulty)];
    unsigned.tags.push(tag);
    for (let i = 0; i < maxIterations; i++) {
        if (!keepCreatedAt) unsigned.created_at = Math.floor(Date.now() / 1000);
        tag[1] = String(++nonce);
        const id = sha256(new TextEncoder().encode(JSON.stringify([0, unsigned.pubkey, unsigned.created_at, unsigned.kind, unsigned.tags, unsigned.content])));
        if (getPow(bytesToHex(id)) >= difficulty) { unsigned.id = bytesToHex(id); return unsigned; }
    }
    unsigned.tags.pop();
    throw new Error('Proof-of-work search limit reached');
}
