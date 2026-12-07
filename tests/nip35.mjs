import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFilter, generateEventTemplate, parseEvent, validateEvent } from '../nips/35.js';

const hash = 'A'.repeat(40);

test('NIP-35 builds and parses a kind-2003 torrent event', () => {
    const event = generateEventTemplate({
        title: 'Example', infoHash: hash, description: 'Description',
        files: [['dir/file.bin', 42]], trackers: ['udp://tracker.example:1337'],
        identifiers: ['imdb:tt123'], categories: ['movie']
    });
    assert.equal(event.kind, 2003);
    assert.deepEqual(event.tags, [
        ['title', 'Example'], ['x', hash.toLowerCase()], ['file', 'dir/file.bin', '42'],
        ['tracker', 'udp://tracker.example:1337'], ['i', 'imdb:tt123'], ['t', 'movie']
    ]);
    assert.deepEqual(parseEvent(event), {
        title: 'Example', infoHash: hash.toLowerCase(), description: 'Description',
        files: [['dir/file.bin', '42']], trackers: ['udp://tracker.example:1337'],
        identifiers: ['imdb:tt123'], categories: ['movie']
    });
    assert.equal(validateEvent(event), true);
});

test('NIP-35 accepts the btih alias and optional file size', () => {
    const event = generateEventTemplate({ title: 'No size', btih: hash, files: [['a.txt']] });
    assert.deepEqual(event.tags.find(tag => tag[0] === 'file'), ['file', 'a.txt']);
    assert.deepEqual(parseEvent(event).files, [['a.txt']]);
});

test('NIP-35 rejects malformed events, hashes, files and filters', () => {
    assert.throws(() => generateEventTemplate({ title: 'bad', infoHash: 'f'.repeat(64) }));
    assert.equal(validateEvent({ kind: 2003, tags: [['title', 'bad'], ['x', 'f'.repeat(64)]] }), false);
    assert.throws(() => generateEventTemplate({ title: 'bad', btih: hash, files: [['a', '-1']] }));
    assert.deepEqual(createFilter({ info_hash: hash, limit: 5 }), { kinds: [2003], '#x': [hash.toLowerCase()], limit: 5 });
    assert.throws(() => createFilter({ btih: 'nope' }));
});
