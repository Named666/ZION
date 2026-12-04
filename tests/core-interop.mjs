import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as zion from '@named666/zion/pure';
import * as reference from 'nostr-tools/pure';

test('both libraries verify events signed by the other', () => {
    const key = zion.generateSecretKey();
    const template = { kind: 1, created_at: 1700000000, tags: [['t', '雪']], content: 'Hello 🌍' };
    for (const [writer, reader] of [[zion, reference], [reference, zion]]) {
        const event = JSON.parse(JSON.stringify(writer.finalizeEvent({ ...template }, key)));
        assert.equal(reader.getPublicKey(key), event.pubkey);
        assert.equal(reader.getEventHash(event), event.id);
        assert.equal(reader.verifyEvent(event), true);
        assert.equal(reader.verifyEvent({ ...JSON.parse(JSON.stringify(event)), content: 'changed' }), false);
    }
});
