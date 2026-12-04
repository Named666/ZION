import test from 'node:test';
import assert from 'node:assert/strict';
import * as filters from '@named666/zion/filter';
import { SimplePool } from '../tools.js';

test('filter helpers match NIP-01 full keys, prefixes and tag semantics', () => {
    const event = { id: 'a'.repeat(64), pubkey: 'b'.repeat(64), kind: 1, created_at: 1, tags: [['t', 'zion']] };
    for (const filter of [{ ids: [event.id] }, { ids: ['a'] }, { authors: ['b'] },
        { authors: [event.pubkey], '#t': ['zion'] }, { kinds: [] }, { since: 1, until: 1 },
        { since: 0 }, { until: 0 }, { limit: 0 }, { '#t': [] }]) {
        assert.equal(filters.matchFilters([filter], event), filters.matchFilter(filter, event));
        assert.equal(filters.getFilterLimit(filter), filter.limit ?? (filter.ids?.length === 0 || filter.authors?.length === 0 || filter.kinds?.length === 0 || Object.entries(filter).some(([key, values]) => key.startsWith('#') && Array.isArray(values) && values.length === 0) ? 0 : (filter.ids?.length ?? Infinity)));
    }
    assert.deepEqual(filters.mergeFilters({ kinds: [1] }, { kinds: [2] }), { kinds: [1, 2] });
    assert.equal(filters.matchFilter({ until: 0 }, event), true);
    assert.equal(filters.matchFilter({ since: 0 }, event), true);
    assert.equal(filters.matchFilter({ limit: 0 }, event), true);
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
    const latest = await client.get(filter);
    assert.equal(latest.event.id, 'a');
    assert.equal(latest.complete, true);
    assert.equal(filter.limit, undefined);
    assert.equal(stopped, true);
    assert.equal(client.pendingQueries.size, 0);
    client.subscribe = () => () => {};
    const timedOut = await client.get(filter, { maxWait: 1 });
    assert.equal(timedOut.event, null);
    assert.equal(timedOut.timedOut, true);
});

test('querySync distinguishes timeout, relay closure and abort from empty EOSE', async () => {
    const { NostrDHT } = await import('../index.js');
    const client = Object.create(NostrDHT.prototype);
    client.pendingQueries = new Set();
    client.subscribe = (filters, handlers) => {
        queueMicrotask(() => handlers.onEose());
        return () => {};
    };
    assert.deepEqual(await client.querySync({ kinds: [1] }), {
        events: [], complete: true, timedOut: false, relayErrors: []
    });
    client.subscribe = (filters, handlers) => {
        queueMicrotask(() => handlers.onClose('relay unavailable'));
        return () => {};
    };
    const closed = await client.querySync({ kinds: [1] });
    assert.equal(closed.complete, false);
    assert.deepEqual(closed.relayErrors, ['relay unavailable']);
    client.subscribe = () => () => {};
    const timeout = await client.querySync({ kinds: [1] }, { maxWait: 1 });
    assert.equal(timeout.timedOut, true);
    const controller = new AbortController();
    const aborted = client.querySync({ kinds: [1] }, { signal: controller.signal });
    controller.abort(new Error('cancelled'));
    await assert.rejects(aborted, /cancelled/);
});

test('countMany returns one completeness-bearing result per filter', async () => {
    const { NostrDHT } = await import('../index.js');
    const client = Object.create(NostrDHT.prototype);
    client.pendingQueries = new Set();
    client.subscribe = (filters, handlers) => {
        queueMicrotask(() => {
            handlers.onEvent({ id: 'a' });
            handlers.onEose();
        });
        return () => {};
    };
    const results = await client.countMany([{ kinds: [1] }, { kinds: [7] }]);
    assert.deepEqual(results.map(result => result.count), [1, 1]);
    assert.ok(results.every(result => result.complete));
});
