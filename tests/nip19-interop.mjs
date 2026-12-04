import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as reference from 'nostr-tools/nip19';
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
    test(type + ' ' + JSON.stringify(input), () => {
        const encode = type + 'Encode';
        const upstream = reference[encode](input);
        const local = zion[encode](input);
        const expected = { type, data: { relays: [], ...input } };
        // Optional absent fields may be omitted or explicitly undefined.
        for (const decoded of [zion.decode(upstream), reference.decode(local)]) {
            assert.deepEqual(JSON.parse(JSON.stringify(decoded)), expected);
        }
    });
}
