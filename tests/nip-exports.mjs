import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

test('published NIP entry points match upstream runtime export names', async () => {
    const upstream = JSON.parse(await readFile(new URL('../node_modules/nostr-tools/package.json', import.meta.url)));
    const entries = Object.entries(upstream.exports).filter(([name]) => name.startsWith('./nip'));
    const compatible = entries.filter(([name]) => name !== './nip05');
    assert.equal(compatible.length, 32);
    for (const [name, entry] of compatible) {
        const actual = await import('@named666/zion' + name.slice(1));
        if (!entry.import) continue;
        const expected = await import('nostr-tools' + name.slice(1));
        for (const key of Object.keys(expected)) assert.equal(typeof actual[key], typeof expected[key], name + '.' + key);
    }
});

