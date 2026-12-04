import test from 'node:test';
import assert from 'node:assert/strict';
import * as filters from '@named666/zion/filter';
import * as upstream from 'nostr-tools/filter';
import { SimplePool } from '../tools.js';

test('filter helpers agree with nostr-tools for full keys, prefixes and tags', () => {
    const event = { id: 'a'.repeat(64), pubkey: 'b'.repeat(64), kind: 1, created_at: 1, tags: [['t', 'zion']] };
    for (const filter of [{ ids: [event.id] }, { ids: ['a'] }, { authors: ['b'] },
        { authors: [event.pubkey], '#t': ['zion'] }, { kinds: [] }, { since: 1, until: 1 }]) {
        assert.equal(filters.matchFilter(filter, event), upstream.matchFilter(filter, event));
        assert.equal(filters.matchFilters([filter], event), upstream.matchFilters([filter], event));
        assert.equal(filters.getFilterLimit(filter), upstream.getFilterLimit(filter));
    }
    assert.deepEqual(filters.mergeFilters({ kinds: [1] }, { kinds: [2] }), { kinds: [1, 2] });
    assert.equal(filters.matchFilter({ until: 0 }, event), false);
});

test('partial relay failure preserves live feed and reports ordered terminal reasons', async () => {
    const pool = new SimplePool();
    let live;
    pool.ensureRelay = async url => {
        if (url === 'offline') throw new Error('unavailable');
        return { subscribe(_, handlers) { live = handlers; return { close() {} }; } };
    };
    let endCount = 0;
    let reasons;
    pool.subscribeMany(['live', 'offline'], [{}], {
        oneose() { endCount++; }, onclose(value) { reasons = value; }
    });
    await new Promise(resolve => setImmediate(resolve));
    live.oneose();
    assert.equal(endCount, 0);
    assert.equal(reasons, undefined);
    live.onclose('disconnected');
    assert.deepEqual(reasons, ['disconnected', 'unavailable']);
});

test('get returns latest event across relays and releases subscription', async () => {
    const { NostrDHT } = await import('../index.js');
    const client = Object.create(NostrDHT.prototype);
    client.pendingQueries = new Set();
    let stopped = false;
    client.subscribe = ([filter], handlers) => {
        assert.equal(filter.limit, 1);
        queueMicrotask(() => {
            handlers.onEvent({ created_at: 5, id: 'b' });
            handlers.onEvent({ created_at: 8, id: 'a' });
            handlers.onEose();
        });
        return () => { stopped = true; };
    };
    const filter = { kinds: [1] };
    assert.equal((await client.get(filter)).id, 'a');
    assert.equal(filter.limit, undefined);
    assert.equal(stopped, true);
    assert.equal(client.pendingQueries.size, 0);
    client.subscribe = () => () => {};
    assert.equal(await client.get(filter, { maxWait: 1 }), null);
});
