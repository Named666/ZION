// NIP-59 seal and gift-wrap construction, independent of client SDK code.
import { getConversationKey, v2 as nip44 } from 'zion/nips/44.js';
import { finalizeEvent, getEventHash, getPublicKey, generateSecretKey } from 'zion/tools';
import { verifyEvent } from '../nostr-core.mjs';

const now = () => Math.floor(Date.now() / 1000);
const randomTimestamp = () => now() - Math.floor(Math.random() * 172800);
const validKey = key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
const encrypt = (secret, recipient, payload) => nip44.encrypt(payload, getConversationKey(secret, recipient));
const decrypt = (secret, sender, payload) => nip44.decrypt(payload, getConversationKey(secret, sender));

export function createRumor(template, privateKey) {
    const rumor = { kind: template.kind, created_at: template.created_at ?? now(), tags: (template.tags || []).map(tag => [...tag]), content: template.content ?? '', pubkey: getPublicKey(privateKey) };
    rumor.id = getEventHash(rumor);
    return rumor;
}

export function createSeal(rumor, privateKey, recipientPublicKey) {
    if (!validKey(recipientPublicKey) || rumor.id !== getEventHash(rumor)) throw new TypeError('Invalid NIP-59 rumor or recipient');
    return finalizeEvent({ kind: 13, created_at: randomTimestamp(), tags: [], content: encrypt(privateKey, recipientPublicKey, JSON.stringify(rumor)) }, privateKey);
}

export function createWrap(seal, recipientPublicKey) {
    if (!validKey(recipientPublicKey) || seal.kind !== 13 || !verifyEvent(seal)) throw new TypeError('Invalid NIP-59 seal or recipient');
    const ephemeral = generateSecretKey();
    return finalizeEvent({ kind: 1059, created_at: randomTimestamp(), tags: [['p', recipientPublicKey]], content: encrypt(ephemeral, recipientPublicKey, JSON.stringify(seal)) }, ephemeral);
}

export function wrapEvent(template, senderPrivateKey, recipientPublicKey) {
    return createWrap(createSeal(createRumor(template, senderPrivateKey), senderPrivateKey, recipientPublicKey), recipientPublicKey);
}

export function wrapManyEvents(template, senderPrivateKey, recipientPublicKeys) {
    if (!Array.isArray(recipientPublicKeys)) throw new TypeError('Expected recipient public key list');
    return recipientPublicKeys.map(key => wrapEvent(template, senderPrivateKey, key));
}

export function unwrapEvent(wrap, recipientPrivateKey) {
    if (wrap?.kind !== 1059 || !verifyEvent(wrap)) throw new TypeError('Invalid NIP-59 gift wrap');
    const seal = JSON.parse(decrypt(recipientPrivateKey, wrap.pubkey, wrap.content));
    if (seal.kind !== 13 || !verifyEvent(seal)) throw new Error('Invalid NIP-59 seal');
    const rumor = JSON.parse(decrypt(recipientPrivateKey, seal.pubkey, seal.content));
    if (!rumor || rumor.id !== getEventHash(rumor) || rumor.pubkey !== seal.pubkey || !Array.isArray(rumor.tags)) throw new Error('Invalid NIP-59 rumor');
    return rumor;
}

export function unwrapManyEvents(wrappedEvents, recipientPrivateKey) {
    if (!Array.isArray(wrappedEvents)) throw new TypeError('Expected gift-wrap event list');
    return wrappedEvents.map(event => unwrapEvent(event, recipientPrivateKey));
}
