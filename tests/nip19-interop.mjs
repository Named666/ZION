import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nip19 as zion } from '../nips/19.js';

const pubkey = 'ab'.repeat(32);
const id = 'cd'.repeat(32);
const relays = ['wss://first.example', 'wss://second.example'];

for (const [type, input] of [
    ['nprofile', { pubkey, relays }],
    ['nevent', { id }],
    ['nevent', { id, author: pubkey, relays, kind: 0 }],
    ['naddr', { pubkey, kind: 10002, identifier: '' }],
    ['naddr', { pubkey, kind: 30023, identifier: 'café', relays }]
]) {
    test(type + ' encodes and decodes canonical pointer fields', () => {
        const encoded = zion[type + 'Encode'](input);
        const decoded = zion.decode(encoded);
        const expected = { type, data: { relays: [], ...input } };
        assert.deepEqual(JSON.parse(JSON.stringify(decoded)), expected);
        assert.equal(zion[type + 'Encode'](decoded.data), encoded);
    });
}
