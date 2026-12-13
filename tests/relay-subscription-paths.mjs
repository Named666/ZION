import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DHT, NostrDSHT, ZION, generateSecretKey, getPublicKey } from '../index.js';
import { Relay } from '../tools.js';

const relayUrls = ['wss://relay-one.example', 'wss://relay-two.example'];

function createSubscription() {
    return {
        closeCount: 0,
        close() { this.closeCount++; }
    };
}

function createPool() {
    const calls = [];
    return {
        calls,
        subscribeMany(relays, filters, handlers) {
            const sub = createSubscription();
            calls.push({ relays, filters, handlers, sub });
            return sub;
        }
    };
}

function createRelay(url = relayUrls[0], status = 1) {
    const calls = [];
    return {
        url,
        status,
        calls,
        subscribe(filters, handlers) {
            const sub = createSubscription();
            calls.push({ filters, handlers, sub });
            return sub;
        }
    };
}

function createClient(options = {}) {
    const secret = generateSecretKey();
    const npub = getPublicKey(secret);
    const client = NostrDSHT({
        npub,
        relays: [],
        ...options
    });
    return { client, npub };
}

function assertSubscriptionFilters(calls, npub) {
    assert.deepEqual(calls.map(call => call.filters), [
        [{ kinds: [21600], '#p': [npub] }],
        [{ kinds: [30600], authors: [npub] }]
    ]);
}

test('single relay setup subscribes to signaling and own announcements', async () => {
    const relay = createRelay();
    const { client, npub } = createClient({ relays: [relay] });

    assert.equal(relay.calls.length, 2);
    assertSubscriptionFilters(relay.calls, npub);
    assert.equal(client._signalingSub, relay.calls[0].sub);
    assert.equal(client._ownAnnouncementSub, relay.calls[1].sub);
    await client.destroy();
});

test('pool setup subscribes to signaling and own announcements', async () => {
    const pool = createPool();
    const { client, npub } = createClient({ relays: relayUrls, pool });

    assert.equal(pool.calls.length, 2);
    assert.deepEqual(pool.calls.map(call => call.relays), [relayUrls, relayUrls]);
    assertSubscriptionFilters(pool.calls, npub);
    assert.equal(client._signalingSub, pool.calls[0].sub);
    assert.equal(client._ownAnnouncementSub, pool.calls[1].sub);
    await client.destroy();
});

test('delayed identity starts subscriptions after the key resolves', async () => {
    const pool = createPool();
    const secret = generateSecretKey();
    const npub = getPublicKey(secret);
    let resolveKey;
    const keyPromise = new Promise(resolve => { resolveKey = resolve; });
    const signer = { getPublicKey: () => keyPromise };
    const client = NostrDSHT({ relays: relayUrls, pool, signer });

    assert.equal(pool.calls.length, 0);
    const identityReady = client._ensureIdentity();
    resolveKey(npub);
    await identityReady;

    assert.equal(pool.calls.length, 2);
    assertSubscriptionFilters(pool.calls, npub);
    await client.destroy();
});

test('autoSubscribe false suppresses initialization and delayed-identity subscriptions', async () => {
    const pool = createPool();
    const secret = generateSecretKey();
    const npub = getPublicKey(secret);
    const signer = { getPublicKey: async () => npub };
    const client = NostrDSHT({ relays: relayUrls, pool, signer, autoSubscribe: false });

    assert.equal(pool.calls.length, 0);
    await client._ensureIdentity();
    assert.equal(pool.calls.length, 0);
    assert.equal(client.npub, npub);
    await client.destroy();
});

test('explicit relay changes subscribe when autoSubscribe is false', async () => {
    const relayPool = createPool();
    const first = createClient({
        relays: relayUrls,
        pool: relayPool,
        autoSubscribe: false
    });
    const relay = createRelay();
    await first.client.setRelay(relay);

    assert.equal(relayPool.calls.length, 0);
    assert.equal(relay.calls.length, 2);
    assertSubscriptionFilters(relay.calls, first.npub);
    await first.client.destroy();

    const pool = createPool();
    const second = createClient({ relays: relayUrls, pool, autoSubscribe: false });
    await second.client.setRelays(relayUrls);

    assert.equal(pool.calls.length, 2);
    assert.deepEqual(pool.calls.map(call => call.relays), [relayUrls, relayUrls]);
    assertSubscriptionFilters(pool.calls, second.npub);
    await second.client.destroy();
});

test('setRelay replaces the signaling subscription while retaining own announcements', async () => {
    const pool = createPool();
    const { client, npub } = createClient({ relays: relayUrls, pool });
    const previousSignaling = client._signalingSub;
    const previousOwnAnnouncement = client._ownAnnouncementSub;
    const replacementRelay = createRelay(relayUrls[1]);

    try {
        await client.setRelay(replacementRelay);

        assert.equal(previousSignaling.closeCount, 1);
        assert.equal(client._subscriptions.includes(previousSignaling), false);
        assert.equal(previousOwnAnnouncement.closeCount, 0);
        assert.equal(client._subscriptions.includes(previousOwnAnnouncement), true);
        assert.equal(client._subscriptions.filter(sub => sub === previousOwnAnnouncement).length, 1);
        assert.equal(pool.calls.length, 2);

        assert.equal(replacementRelay.calls.length, 1);
        assert.deepEqual(replacementRelay.calls[0].filters, [{ kinds: [21600], '#p': [npub] }]);
        assert.equal(client._signalingSub, replacementRelay.calls[0].sub);
        assert.equal(client._ownAnnouncementSub, previousOwnAnnouncement);
        assert.equal(client._subscriptions.includes(client._signalingSub), true);
    } finally {
        await client.destroy();
    }
});

test('subscription replacement closes the prior signaling sub and own subscription is idempotent', async () => {
    const pool = createPool();
    const { client } = createClient({ relays: relayUrls, pool, autoSubscribe: false });

    const firstSignaling = client.subscribeSignaling();
    const secondSignaling = client.subscribeSignaling();
    const ownSubscription = client._subscribeOwnAnnouncements();
    const repeatedOwnSubscription = client._subscribeOwnAnnouncements();

    assert.equal(pool.calls.length, 3);
    assert.equal(firstSignaling.closeCount, 1);
    assert.equal(client._subscriptions.includes(firstSignaling), false);
    assert.notEqual(client._signalingSub, firstSignaling);
    assert.equal(client._signalingSub, secondSignaling);
    assert.equal(client._subscriptions.includes(secondSignaling), true);
    assert.equal(ownSubscription, repeatedOwnSubscription);
    assert.equal(pool.calls[2].sub, ownSubscription);
    await client.destroy();
});

test('identity setup waits for relay readiness before subscribing', async () => {
    const relay = createRelay(relayUrls[0], 0);
    const secret = generateSecretKey();
    const npub = getPublicKey(secret);
    let resolveKey;
    let resolveRelayReady;
    const keyPromise = new Promise(resolve => { resolveKey = resolve; });
    const signer = { getPublicKey: () => keyPromise };
    const client = NostrDSHT({ relays: [], signer });
    client.relay = relay;
    client.relays = [relay.url];
    client._relayReadyPromise = new Promise(resolve => { resolveRelayReady = resolve; });

    const identityReady = client._ensureIdentity();
    resolveKey(npub);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(relay.calls.length, 0);
    assert.equal(client._signalingSub, null);
    assert.equal(client._ownAnnouncementSub, null);

    relay.status = 1;
    resolveRelayReady(relay);
    await identityReady;
    assert.equal(relay.calls.length, 2);
    assertSubscriptionFilters(relay.calls, npub);
    await client.destroy();
});

test('relay readiness does not subscribe without a valid public key', async () => {
    const relay = createRelay(relayUrls[0], 0);
    const missingIdentity = NostrDSHT({ relays: [], signer: {} });
    missingIdentity.relay = relay;
    missingIdentity.relays = [relay.url];
    missingIdentity._relayReadyPromise = Promise.resolve(relay);

    await assert.rejects(missingIdentity._ensureIdentity(), /Nostr signer is required/);
    assert.equal(missingIdentity.subscribeSignaling(), null);
    assert.equal(missingIdentity._subscribeOwnAnnouncements(), null);
    assert.equal(relay.calls.length, 0);
    await missingIdentity.destroy();

    const invalidIdentity = NostrDSHT({
        relays: [],
        signer: { getPublicKey: async () => 'not-a-public-key' }
    });
    invalidIdentity.relay = relay;
    invalidIdentity.relays = [relay.url];
    invalidIdentity._relayReadyPromise = Promise.resolve(relay);

    await assert.rejects(invalidIdentity._ensureIdentity(), /Invalid signer public key/);
    assert.equal(invalidIdentity.subscribeSignaling(), null);
    assert.equal(invalidIdentity._subscribeOwnAnnouncements(), null);
    assert.equal(relay.calls.length, 0);
    await invalidIdentity.destroy();
});

test('destroying during delayed identity prevents subscriptions and remains idempotent', async () => {
    const pool = createPool();
    let resolveKey;
    const keyPromise = new Promise(resolve => { resolveKey = resolve; });
    const signer = { getPublicKey: () => keyPromise };
    const client = NostrDSHT({ relays: relayUrls, pool, signer });
    const identityReady = client._ensureIdentity();

    await client.destroy();
    resolveKey(getPublicKey(generateSecretKey()));
    await assert.rejects(identityReady, /Client closed/);

    assert.equal(client._destroyed, true);
    assert.equal(pool.calls.length, 0);
    assert.equal(client._signalingSub, null);
    assert.equal(client._ownAnnouncementSub, null);
    assert.equal(await client.destroy(), true);
});

test('destruction during pending relay readiness prevents subscriptions', async () => {
    const originalConnect = Relay.connect;
    let resolveRelay;
    const relayReady = new Promise(resolve => { resolveRelay = resolve; });
    const relay = createRelay(relayUrls[0]);
    Relay.connect = () => relayReady;
    let client;

    try {
        const npub = getPublicKey(generateSecretKey());
        client = new DHT(npub, { relays: [relay.url] });
        await client.destroy();

        resolveRelay(relay);
        await client._relayReadyPromise;

        assert.equal(relay.calls.length, 0);
        assert.equal(client._signalingSub, null);
        assert.equal(client._ownAnnouncementSub, null);
        assert.equal(client._subscriptions.length, 0);
    } finally {
        if (client) await client.destroy();
        Relay.connect = originalConnect;
    }
});

test('destroy closes tracked subscriptions, clears active handles, and is idempotent', async () => {
    const pool = createPool();
    const { client } = createClient({ relays: relayUrls, pool });
    const subscriptions = [...client._subscriptions];

    await client.destroy();

    assert.equal(client._destroyed, true);
    assert.equal(client._subscriptions.length, 0);
    assert.equal(client._signalingSub, null);
    assert.equal(client._ownAnnouncementSub, null);
    assert.ok(subscriptions.every(sub => sub.closeCount > 0));
    assert.equal(await client.destroy(), true);
    assert.ok(subscriptions.every(sub => sub.closeCount > 0));
});

test('DHT exports and relay subscription method signatures remain unchanged', async () => {
    assert.equal(typeof DHT, 'function');
    assert.equal(typeof NostrDSHT, 'function');
    assert.equal(typeof ZION, 'function');
    assert.equal(DHT.length, 1);
    assert.equal(NostrDSHT.length, 2);
    assert.equal(DHT.prototype.setRelay.length, 1);
    assert.equal(DHT.prototype.setRelays.length, 1);
    assert.equal(DHT.prototype.subscribeSignaling.length, 0);
    assert.equal(DHT.prototype._subscribeOwnAnnouncements.length, 0);

    assert.doesNotMatch(ZION.toString(), /\bconstructor\s*\(/);
    assert.equal(Object.getPrototypeOf(ZION.prototype), NostrDSHT.prototype);

    const npub = getPublicKey(generateSecretKey());
    const positionalClient = new ZION(npub, { relays: [], autoSubscribe: false });
    const optionsClient = new ZION({ npub, relays: [], autoSubscribe: false });
    assert.equal(positionalClient.npub, npub);
    assert.equal(optionsClient.npub, npub);
    await positionalClient.destroy();
    await optionsClient.destroy();
});
