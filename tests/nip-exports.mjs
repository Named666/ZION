import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import * as names from '@named666/zion/nip05';

test('published NIP entry points match upstream runtime export names', async () => {
    const upstream = JSON.parse(await readFile(new URL('../node_modules/nostr-tools/package.json', import.meta.url)));
    const entries = Object.entries(upstream.exports).filter(([name]) => name.startsWith('./nip'));
    assert.equal(entries.length, 33);
    for (const [name, entry] of entries) {
        const actual = await import('@named666/zion' + name.slice(1));
        if (!entry.import) continue;
        const expected = await import('nostr-tools' + name.slice(1));
        for (const key of Object.keys(expected)) assert.equal(typeof actual[key], typeof expected[key], name + '.' + key);
    }
});

test('resolve and verify a NIP-05 identity', async () => {
    const key = 'ab'.repeat(32);
    names.useFetchImplementation(async (url, options) => {
        assert.equal(url, 'https://example.com/.well-known/nostr.json?name=alice');
        assert.equal(options.redirect, 'manual');
        return Response.json({ names: { alice: key }, relays: { [key]: ['wss://relay.example'] } });
    });
    try {
        assert.deepEqual(await names.queryProfile('alice@example.com'), { pubkey: key, relays: ['wss://relay.example'] });
        assert.equal(await names.isValid(key, 'alice@example.com'), true);
        assert.equal(await names.isValid('00'.repeat(32), 'alice@example.com'), false);
    } finally { names.useFetchImplementation(globalThis.fetch); }
});
