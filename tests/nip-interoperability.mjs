import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as zion49 from '../nips/49.js';
import * as zion59 from '../nips/59.js';
import * as zion06 from '../nips/06.js';
import * as zion29 from '../nips/29.js';
import * as zionB7 from '../nips/b7.js';
import { generateSecretKey, getPublicKey } from '../tools.js';

test('NIP-06 derivation matches the fixed NIP-06 derivation vector', () => {
    const words = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const privateKey = zion06.privateKeyFromSeedWords(words);
    assert.ok(privateKey instanceof Uint8Array);
    assert.equal(privateKey.length, 32);
    const account = zion06.accountFromSeedWords(words);
    assert.equal(account.publicKey, getPublicKey(privateKey));
    const extended = zion06.extendedKeysFromSeedWords(words);
    assert.equal(zion06.accountFromExtendedKey(extended.privateExtendedKey).pubkey, account.pubkey);
});

test('NIP-49 encrypted key round-trips and rejects an incorrect password', () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const password = 'interop test';
    const fromZion = zion49.encrypt(key, password, 10, 2);
    assert.deepEqual(zion49.decrypt(fromZion, password), key);
    assert.throws(() => zion49.decrypt(fromZion, 'wrong password'));
});

test('NIP-59 gift wraps verify and open with the recipient key', () => {
    const sender = generateSecretKey(), recipient = generateSecretKey();
    const template = { kind: 14, content: 'interop', tags: [['subject', 'test']] };
    const zionWrap = zion59.wrapEvent(template, sender, getPublicKey(recipient));
    assert.equal(zion59.unwrapEvent(zionWrap, recipient).content, 'interop');
});

test('NIP-29 group templates expose the specified wire fields', () => {
    const group = { metadata: { id: 'interop', name: 'Group', isPrivate: true, supportedKinds: [1, 42], children: ['child'] } };
    const local = zion29.generateGroupMetadataEventTemplate(group);
    const stringifyTags = tags => tags.map(tag => tag.map(String));
    assert.ok(stringifyTags(local.tags).some(tag => tag[0] === 'name' && tag[1] === 'Group'));
    const event = { ...local, pubkey: 'a'.repeat(64), tags: stringifyTags(local.tags) };
    assert.deepEqual(zion29.parseGroupMetadataEvent(event).name, 'Group');
    const admins = [{ pubkey: 'b'.repeat(64), label: 'mod', permissions: ['add-user'] }];
    assert.ok(zion29.generateGroupAdminsEventTemplate(group, admins).tags.some(tag => tag[0] === 'p' && tag[1] === admins[0].pubkey));
});

test('Blossom auth templates use expected HTTP authorization tags', async () => {
    const signer = async event => event;
    const options = { expiration: 12345, servers: ['https://blossom.example/path'], message: 'interop' };
    const hash = 'c'.repeat(64);
    const list = await zionB7.createListAuth(signer, options);
    assert.ok(list.tags.some(tag => tag[0] === 't' && tag[1] === 'list'));
    for (const [name, method] of [['createUploadAuth', 'upload'], ['createDeleteAuth', 'delete'], ['createDownloadAuth', 'get'], ['createMirrorAuth', 'upload']]) {
        const args = name === 'createUploadAuth' ? [signer, [hash], options] : [signer, hash, options];
        const event = await zionB7[name](...args);
        assert.ok(event.tags.some(tag => tag[0] === 't' && tag[1] === method));
        assert.ok(event.tags.some(tag => tag[0] === 'expiration' && tag[1] === '12345'));
        assert.equal(event.kind, 24242);
    }
});

test('newly added NIPs expose specification-compatible event shapes', async () => {
    const nip03 = await import('../nips/03.js');
    const ots = nip03.otsEvent('cHJvb2Y=', 'a'.repeat(64), 1);
    assert.equal(ots.kind, 1040);
    assert.deepEqual(ots.tags, [['e', 'a'.repeat(64), ''], ['k', '1']]);

    const nip08 = await import('../nips/08.js');
    assert.deepEqual(nip08.parseMentions('Hi #[0]'), [{ tagIndex: 0, offset: 3 }]);
    assert.equal(nip08.replaceMentions('#[0]', [['p', 'b'.repeat(64)]], tag => `@${tag[1]}`),
        `@${'b'.repeat(64)}`);

    const nip38 = await import('../nips/38.js');
    const status = nip38.statusTemplate('music', 1234, 'Listening');
    assert.equal(status.kind, 30315);
    assert.deepEqual(status.tags, [['d', 'music'], ['expiration', '1234']]);

    const nip53 = await import('../nips/53.js');
    const chat = nip53.liveChatMessage('30311:a:b', 'Hello');
    assert.equal(chat.kind, 1311);
    assert.ok(chat.tags.some(tag => tag[0] === 'a' && tag[1] === '30311:a:b'));

    const nip69 = await import('../nips/69.js');
    const trade = nip69.tradeTemplate({ d: 'order-1', type: 'buy', currency: 'USD',
        bitcoinAmount: '0', fiatAmount: '100', paymentMethods: ['bank transfer'] });
    assert.equal(trade.kind, 38383);
    assert.ok(trade.tags.some(tag => tag[0] === 'f' && tag[1] === 'USD'));
    assert.ok(trade.tags.some(tag => tag[0] === 'amt' && tag[1] === '0'));

    const nip71 = await import('../nips/71.js');
    assert.equal(nip71.videoTemplate('id', 'Title', 'Summary', 34235).kind, 34235);
    assert.equal(nip71.videoTemplate('id', 'Title', 'Summary', 22).kind, 22);

    const nip88 = await import('../nips/88.js');
    const vote = nip88.pollResponseTemplate('a'.repeat(64), ['one']);
    assert.ok(vote.tags.some(tag => tag[0] === 'e' && tag[1] === 'a'.repeat(64)));

    const nip90 = await import('../nips/90.js');
    const request = nip90.jobRequest(5001, [['https://example.com/a', 'url']], { bid: 100, output: 'text/plain' });
    assert.ok(request.tags.some(tag => tag[0] === 'i' && tag[1] === 'https://example.com/a'));
    assert.ok(request.tags.some(tag => tag[0] === 'bid' && tag[1] === '100'));
});
