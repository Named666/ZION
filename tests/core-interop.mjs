import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as zion from '@named666/zion/pure';

test('ZION event hashes and Schnorr signatures round-trip independently', () => {
    const key = zion.generateSecretKey();
    const template = { kind: 1, created_at: 1700000000, tags: [['t', '雪']], content: 'Hello 🌍' };
    const event = JSON.parse(JSON.stringify(zion.finalizeEvent({ ...template }, key)));
    assert.equal(event.pubkey, zion.getPublicKey(key));
    assert.equal(event.id, zion.getEventHash(event));
    assert.equal(zion.verifyEvent(event), true);
    assert.equal(zion.verifyEvent({ ...event, content: 'changed' }), false);
});
