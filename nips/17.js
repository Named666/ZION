// NIP-17 private messages are kind-14 rumors carried inside NIP-59 gift wraps.
import * as nip59 from 'zion/nips/59.js';

export function wrapEvent(senderPrivateKey, recipient, message, conversationTitle, replyTo, createdAt = Math.floor(Date.now() / 1000)) {
    if (!recipient || typeof recipient.publicKey !== 'string' || !/^[0-9a-f]{64}$/.test(recipient.publicKey)) throw new TypeError('Expected NIP-17 recipient public key');
    if (typeof message !== 'string' || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new TypeError('Invalid private message');
    const tags = [['p', recipient.publicKey]];
    if (recipient.relayUrl) tags[0].push(recipient.relayUrl);
    if (conversationTitle) tags.push(['subject', conversationTitle]);
    if (replyTo) {
        if (typeof replyTo.eventId !== 'string' || !/^[0-9a-f]{64}$/.test(replyTo.eventId)) throw new TypeError('Invalid reply event ID');
        const tag = ['e', replyTo.eventId];
        if (replyTo.relayUrl) tag.push(replyTo.relayUrl);
        tags.push(tag);
    }
    return nip59.wrapEvent({ kind: 14, created_at: createdAt, tags, content: message }, senderPrivateKey, recipient.publicKey);
}

export function wrapManyEvents(senderPrivateKey, recipients, message, conversationTitle, replyTo, createdAt) {
    if (!Array.isArray(recipients)) throw new TypeError('Expected recipients');
    return recipients.map(recipient => wrapEvent(senderPrivateKey, recipient, message, conversationTitle, replyTo, createdAt));
}

export const unwrapEvent = nip59.unwrapEvent;
export const unwrapManyEvents = nip59.unwrapManyEvents;
