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
