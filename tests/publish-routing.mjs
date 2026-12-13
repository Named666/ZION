import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NostrDSHT, finalizeEvent, generateSecretKey, getPublicKey, nip11 } from '../index.js';

test('publish uses the latest author writes and tagged recipient reads, copying the signed list', async () => {
    const key = generateSecretKey();
    const recipient = generateSecretKey();
    const list = (secret, time, tags) => finalizeEvent({ kind: 10002, created_at: time, tags, content: '' }, secret);
    const current = list(key, 2, [['r', 'wss://write', 'write'], ['r', 'wss://read', 'read']]);
    const events = [current, list(key, 1, [['r', 'wss://old']]),
        list(recipient, 1, [['r', 'wss://inbox'], ['r', 'wss://outbox', 'write']])];
    const sent = [];
    const pool = {
        subscribeMany(urls, filters, handlers) {
            events.forEach(handlers.onevent);
            handlers.oneose();
            return { close() {} };
        },
        publish(urls, event) {
            for (const url of urls) sent.push([url, event.id]);
            return [Promise.resolve()];
        }
    };
    const client = NostrDSHT({ relays: ['wss://bootstrap'], npub: getPublicKey(key),
        signer: { signEvent: template => finalizeEvent(template, key) }, pool, autoSubscribe: false });
    const event = await client.publish({ kind: 1, created_at: 3, content: 'hello',
        tags: [['p', getPublicKey(recipient)]] });
    assert.deepEqual(sent.sort(), [
        ['wss://write', event.id], ['wss://inbox', event.id],
        ['wss://write', current.id], ['wss://inbox', current.id]
    ].sort());
    client.close();
});

test('Chord fallback prefers NIP-11 identities and uses configured relays when none qualify', async () => {
    const client = Object.create(NostrDSHT.prototype);
    const info = [{ self: '1'.repeat(64), pubkey: 'e'.repeat(64) }, {}, { self: 'bad', pubkey: '3'.repeat(64) },
        { self: '5'.repeat(64) }, { pubkey: '7'.repeat(64) }];
    client.relays = info.map((_, index) => 'wss://relay.example/' + index);
    nip11.useFetchImplementation(async url => ({ ok: true, json: async () => info[new URL(url).pathname.slice(1)] }));
    try {
        assert.deepEqual(await client._chordRelays('f'.repeat(64)), [client.relays[0]]);
        const sent = [];
        client.pool = {
            subscribeMany(urls, filters, handlers) { handlers.oneose(); return { close() {} }; },
            publish(urls) { sent.push(...urls); return [Promise.resolve()]; }
        };
        for (const id of ['0'.repeat(64), '6'.repeat(64)]) {
            await client._publishRouted({ id, pubkey: '4'.repeat(64), tags: [], kind: 1 });
        }
        assert.deepEqual(sent, [client.relays[3], client.relays[3]]);
        const noIdentityRelay = client.relays[1];
        client.relays = [noIdentityRelay];
        await client._publishRouted({ id: '0'.repeat(64), pubkey: 'a'.repeat(64), tags: [], kind: 1 });
        assert.deepEqual(sent, ['wss://relay.example/3', 'wss://relay.example/3', noIdentityRelay]);
    } finally { nip11.useFetchImplementation(undefined); }
});
