// NIP-AC: NostrRPC for WebRTC Signaling
// WebRTC signaling via Nostr relays using kind 21600 and signed operation tags.

import { toBase64Url, fromBase64Url } from './utils.js';

/**
 * Kind 21600 carries ping, pong, connect, offer, answer and candidate operations
 * in signed op tags. Kind 30600 announces content; kind 5 requests retraction.
 */

/**
 * Create a ping event to check peer reachability
 * @param {string} requesterPubkey - The requester's public key
 * @param {string} responderPubkey - The responder's public key
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed ping event
 */
function createPingTemplate(requesterPubkey, responderPubkey, createdAt = Math.floor(Date.now() / 1000)) {
    return {
        kind: 21600,
        pubkey: requesterPubkey,
        tags: [['p', responderPubkey]],
        content: '',
        created_at: createdAt
    };
}

/**
 * Create a pong event in response to a ping
 * @param {string} responderPubkey - The responder's public key
 * @param {string} requesterPubkey - The requester's public key
 * @param {string} pingEventId - The id of the ping event
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed pong event
 */
function createPongTemplate(responderPubkey, requesterPubkey, pingEventId, createdAt = Math.floor(Date.now() / 1000)) {
    return {
        kind: 21600,
        pubkey: responderPubkey,
        tags: [
            ['p', requesterPubkey],
            ['e', pingEventId]
        ],
        content: '',
        created_at: createdAt
    };
}

/**
 * Create a connect-request event to initiate WebRTC handshake.
 *
 * When `topic` is supplied (typically the torrent info_hash the requester
 * discovered the responder under), it is included as a `d` tag so the
 * responder can reject blind dials for content it no longer holds — this
 * is what makes reload-after-download robust against stale kind-30600
 * adverts on the relay.
 *
 * @param {string} requesterPubkey - The requester's public key
 * @param {string} responderPubkey - The responder's public key
 * @param {string} [topic] - Optional info_hash / topic the dial is about
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed connect-request event
 */
function createConnectRequestTemplate(requesterPubkey, responderPubkey, topic = '', createdAt = Math.floor(Date.now() / 1000)) {
    const tags = [['p', responderPubkey]];
    if (topic) tags.push(['d', topic]);
    return {
        kind: 21600,
        pubkey: requesterPubkey,
        tags,
        content: '',
        created_at: createdAt
    };
}

/**
 * Create an offer event with SDP for WebRTC handshake
 * @param {string} senderPubkey - The sender's public key
 * @param {string} recipientPubkey - The recipient's public key
 * @param {string} sdpOffer - JSON-encoded SDP offer
 * @param {string} sessionId - The session id (event id of connect-request or offer)
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed offer event
 */
function createOfferTemplate(senderPubkey, recipientPubkey, sdpOffer, sessionId, createdAt = Math.floor(Date.now() / 1000)) {
    return {
        kind: 21600,
        pubkey: senderPubkey,
        tags: [
            ['p', recipientPubkey],
            ['e', sessionId]
        ],
        content: JSON.stringify(sdpOffer),
        created_at: createdAt
    };
}

/**
 * Create an answer event with SDP for WebRTC handshake
 * @param {string} senderPubkey - The sender's public key
 * @param {string} recipientPubkey - The recipient's public key
 * @param {string} sdpAnswer - JSON-encoded SDP answer
 * @param {string} sessionId - The session id
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed answer event
 */
function createAnswerTemplate(senderPubkey, recipientPubkey, sdpAnswer, sessionId, createdAt = Math.floor(Date.now() / 1000)) {
    return {
        kind: 21600,
        pubkey: senderPubkey,
        tags: [
            ['p', recipientPubkey],
            ['e', sessionId]
        ],
        content: JSON.stringify(sdpAnswer),
        created_at: createdAt
    };
}

/**
 * Create a candidate event with ICE candidate for WebRTC handshake
 * @param {string} senderPubkey - The sender's public key
 * @param {string} recipientPubkey - The recipient's public key
 * @param {object|string} candidate - ICE candidate object or JSON string
 * @param {string} sessionId - The session id
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Signed candidate event
 */
function createCandidateTemplate(senderPubkey, recipientPubkey, candidate, sessionId, createdAt = Math.floor(Date.now() / 1000)) {
    let candidateJson;
    if (typeof candidate === 'string') {
        candidateJson = candidate;
    } else {
        candidateJson = JSON.stringify(candidate);
    }
    
    return {
        kind: 21600,
        pubkey: senderPubkey,
        tags: [
            ['p', recipientPubkey],
            ['e', sessionId]
        ],
        content: candidateJson,
        created_at: createdAt
    };
}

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
    return {
        kind: 30600,
        pubkey: announcingPubkey,
        tags,
        content: metadata.description || '',
        created_at: createdAt
    };
}

/**
 * Create a deletion request event (kind 5) per NIP-09 to delete announcements / events
 * @param {string} authorPubkey - The author's public key
 * @param {object} opts - { eventIds?: string[], addressableTags?: string[], kinds?: number[], reason?: string, identifier?: string }
 * @param {number} createdAt - Unix timestamp
 * @returns {object} Unsigned kind 5 deletion event template
 */
export function createDeletionRequest(authorPubkey, opts = {}, createdAt = Math.floor(Date.now() / 1000)) {
    const tags = [];
    if (Array.isArray(opts.eventIds)) {
        for (const id of opts.eventIds) {
            tags.push(['e', id]);
        }
    }
    if (Array.isArray(opts.addressableTags)) {
        for (const a of opts.addressableTags) {
            tags.push(['a', a]);
        }
    }
    if (Array.isArray(opts.kinds)) {
        for (const k of opts.kinds) {
            tags.push(['k', String(k)]);
        }
    }
    // Optional `d` tag carrying the retracted identifier (torrent info_hash).
    // Peers keep their discovery subscription open for kind-5 events tagged
    // with the identifier, so they see the retraction and stop dialing us
    // for content we no longer hold.
    if (opts.identifier) {
        tags.push(['d', opts.identifier]);
    }
    return {
        kind: 5,
        pubkey: authorPubkey,
        tags,
        content: opts.reason || '',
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
export function createPing(...args) {
    const event = createPingTemplate(...args);
    event.tags.push(["op", "ping"]);
    return event;
}

export function createPong(...args) {
    const event = createPongTemplate(...args);
    event.tags.push(["op", "pong"]);
    return event;
}

export function createConnectRequest(...args) {
    const event = createConnectRequestTemplate(...args);
    event.tags.push(["op", "connect"]);
    return event;
}

export function createOffer(...args) {
    const event = createOfferTemplate(...args);
    event.tags.push(["op", "offer"]);
    return event;
}

export function createAnswer(...args) {
    const event = createAnswerTemplate(...args);
    event.tags.push(["op", "answer"]);
    return event;
}

export function createCandidate(...args) {
    const event = createCandidateTemplate(...args);
    event.tags.push(["op", "candidate"]);
    return event;
}
