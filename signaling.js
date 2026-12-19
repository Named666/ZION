// NIP-AC: NostrRPC for WebRTC Signaling
// WebRTC signaling via Nostr relays using kind 21600 and signed operation tags.

import { toBase64Url, fromBase64Url } from 'zion/utils.js';
import { createNipAcEventTemplate } from 'zion/nips/ac.js';
import { typedObjectTag } from './typed-object.js';
export { createDeletionRequest } from 'zion/nip09';

/**
 * Kind 21600 carries ping, pong, connect, offer, answer and candidate operations
 * in signed op tags. Kind 30600 announces content; kind 5 requests retraction.
 */

/**
 * Create an announcement event (kind 30600) to advertise content or service
 * @param {string} announcingPubkey - The announcing peer's public key
 * @param {string} identifier - The identifier (content hash, topic, service name, or pubkey)
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed announcement event
 */
export function createAnnouncement(announcingPubkey, identifier, createdAt = Math.floor(Date.now() / 1000), metadata = {}) {
    const tags = [['d', identifier], ['x', identifier, 'sha256']];
    if (metadata.host) tags[1].push(metadata.host);
    for (const key of ['m', 'name', 'size', 'plen']) {
        if (metadata[key] !== undefined) tags.push([key, String(metadata[key])]);
    }
    if (metadata.object) tags.push(typedObjectTag(metadata.object.category, metadata.object.handle));
    return {
        kind: 30600,
        pubkey: announcingPubkey,
        tags,
        content: metadata.description || '',
        created_at: createdAt
    };
}

/**
 * Decode a base64-encoded SDP offer/answer/candidate
 * @param {string} b64 - Base64 URL encoded SDP
 * @returns {object} Parsed SDP session description
 */
export function decodeSDP(b64) {
    try {
        const json = JSON.parse(fromBase64Url(b64));
        return new RTCSessionDescription(json);
    } catch (e) {
        console.error('Failed to decode SDP:', e);
        return null;
    }
}

/**
 * Encode an SDP offer/answer/candidate to base64 URL
 * @param {object|string} sdp - SDP session description or JSON string
 * @returns {string} Base64 URL encoded SDP
 */
export function encodeSDP(sdp) {
    if (typeof sdp === 'string') {
        return toBase64Url(sdp);
    }
    return toBase64Url(JSON.stringify(sdp));
}
export function createPing(requesterPubkey, responderPubkey, createdAt) {
    return createNipAcEventTemplate({
        pubkey: requesterPubkey,
        tags: [['p', responderPubkey]],
        createdAt,
        op: 'ping'
    });
}

export function createPong(responderPubkey, requesterPubkey, pingEventId, createdAt) {
    return createNipAcEventTemplate({
        pubkey: responderPubkey,
        tags: [['p', requesterPubkey], ['e', pingEventId]],
        createdAt,
        op: 'pong'
    });
}

export function createConnectRequest(requesterPubkey, responderPubkey, topic = '', createdAt) {
    const tags = [['p', responderPubkey]];
    if (topic) tags.push(['d', topic]);
    return createNipAcEventTemplate({
        pubkey: requesterPubkey,
        tags,
        createdAt,
        op: 'connect'
    });
}

export function createOffer(senderPubkey, recipientPubkey, sdpOffer, sessionId, createdAt) {
    return createNipAcEventTemplate({
        pubkey: senderPubkey,
        tags: [['p', recipientPubkey], ['e', sessionId]],
        content: JSON.stringify(sdpOffer),
        createdAt,
        op: 'offer'
    });
}

export function createAnswer(senderPubkey, recipientPubkey, sdpAnswer, sessionId, createdAt) {
    return createNipAcEventTemplate({
        pubkey: senderPubkey,
        tags: [['p', recipientPubkey], ['e', sessionId]],
        content: JSON.stringify(sdpAnswer),
        createdAt,
        op: 'answer'
    });
}

export function createCandidate(senderPubkey, recipientPubkey, candidate, sessionId, createdAt) {
    const content = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
    return createNipAcEventTemplate({
        pubkey: senderPubkey,
        tags: [['p', recipientPubkey], ['e', sessionId]],
        content,
        createdAt,
        op: 'candidate'
    });
}
