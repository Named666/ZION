// NIP-98 HTTP authorization events and payload binding.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { verifyEvent } from '../nostr-core.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const prefix = 'Nostr ';
export function hashPayload(payload) { return bytesToHex(sha256(encoder.encode(JSON.stringify(payload)))); }
export async function getToken(loginUrl, httpMethod, sign, includeAuthorizationScheme = false, payload) {
    if (typeof sign !== 'function' || typeof loginUrl !== 'string' || typeof httpMethod !== 'string') throw new TypeError('Invalid NIP-98 token arguments');
    const event = { kind: 27235, created_at: Math.round(Date.now() / 1000), tags: [['u', loginUrl], ['method', httpMethod.toUpperCase()]], content: '' };
    if (payload) event.tags.push(['payload', hashPayload(payload)]);
    const signed = await sign(event);
    if (!verifyEvent(signed) || signed.kind !== event.kind) throw new Error('Signer returned an invalid NIP-98 event');
    return (includeAuthorizationScheme ? prefix : '') + base64.encode(encoder.encode(JSON.stringify(signed)));
}
export async function unpackEventFromToken(token) {
    if (typeof token !== 'string' || !token.trim()) throw new Error('Missing token');
    const value = token.startsWith(prefix) ? token.slice(prefix.length) : token;
    let event;
    try { event = JSON.parse(decoder.decode(base64.decode(value))); } catch { throw new Error('Invalid NIP-98 token'); }
    if (!event || typeof event !== 'object') throw new Error('Invalid NIP-98 token');
    return event;
}
export function validateEventTimestamp(event) { return Number.isSafeInteger(event?.created_at) && Math.abs(Math.floor(Date.now() / 1000) - event.created_at) < 60; }
export function validateEventKind(event) { return event?.kind === 27235; }
export function validateEventUrlTag(event, url) { return event.tags?.some(tag => tag[0] === 'u' && tag[1] === url) || false; }
export function validateEventMethodTag(event, method) { return event.tags?.some(tag => tag[0] === 'method' && tag[1]?.toLowerCase() === method.toLowerCase()) || false; }
export function validateEventPayloadTag(event, payload) { return event.tags?.some(tag => tag[0] === 'payload' && tag[1] === hashPayload(payload)) || false; }
export async function validateEvent(event, url, method, body) {
    if (!verifyEvent(event)) throw new Error('Invalid NIP-98 event signature');
    if (!validateEventKind(event)) throw new Error('Invalid NIP-98 event kind');
    if (!validateEventTimestamp(event)) throw new Error('Invalid NIP-98 timestamp');
    if (!validateEventUrlTag(event, url)) throw new Error('Invalid NIP-98 URL tag');
    if (!validateEventMethodTag(event, method)) throw new Error('Invalid NIP-98 method tag');
    if (body && typeof body === 'object' && Object.keys(body).length && !validateEventPayloadTag(event, body)) throw new Error('Invalid NIP-98 payload tag');
    return true;
}
export async function validateToken(token, url, method) {
    const event = await unpackEventFromToken(token);
    return validateEvent(event, url, method);
}
