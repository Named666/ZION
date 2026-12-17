// NIP-44 v2 primitives implemented from the public protocol specification.
import { chacha20 } from '@noble/ciphers/chacha.js';
import { equalBytes } from '@noble/ciphers/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { extract as hkdfExtract, expand as hkdfExpand } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';

const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxPlaintext = 0xffffffff;

function privateBytes(secret) {
    const bytes = secret instanceof Uint8Array ? secret : typeof secret === 'string' && /^[0-9a-f]{64}$/i.test(secret) ? hexToBytes(secret) : null;
    if (!bytes || bytes.length !== 32) throw new TypeError('Expected 32-byte secp256k1 private key');
    return bytes;
}
export function getConversationKey(secretKey, pubkey) {
    const secret = privateBytes(secretKey);
    if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) throw new TypeError('Expected x-only public key');
    const sharedX = secp256k1.getSharedSecret(secret, hexToBytes('02' + pubkey)).subarray(1, 33);
    return hkdfExtract(sha256, sharedX, utf8.encode('nip44-v2'));
}
function messageKeys(key, nonce) {
    if (!(key instanceof Uint8Array) || key.length !== 32 || !(nonce instanceof Uint8Array) || nonce.length !== 32) throw new TypeError('Invalid NIP-44 key or nonce');
    const expanded = hkdfExpand(sha256, key, nonce, 76);
    return { cipherKey: expanded.subarray(0, 32), cipherNonce: expanded.subarray(32, 44), macKey: expanded.subarray(44, 76) };
}
export function calcPaddedLen(length) {
    if (!Number.isSafeInteger(length) || length < 1 || length > maxPlaintext) throw new RangeError('Invalid NIP-44 plaintext length');
    if (length <= 32) return 32;
    const nextPower = 2 ** (Math.floor(Math.log2(length - 1)) + 1);
    const chunk = nextPower <= 256 ? 32 : nextPower / 8;
    return chunk * (Math.floor((length - 1) / chunk) + 1);
}
export function pad(plaintext) {
    const bytes = typeof plaintext === 'string' ? utf8.encode(plaintext) : plaintext;
    const length = bytes.length;
    const paddedLength = calcPaddedLen(length);
    const prefix = new Uint8Array(length >= 65536 ? 6 : 2);
    const view = new DataView(prefix.buffer);
    if (prefix.length === 2) view.setUint16(0, length, false);
    else view.setUint32(2, length, false);
    const output = new Uint8Array(prefix.length + paddedLength);
    output.set(prefix); output.set(bytes, prefix.length);
    return output;
}
export function unpad(padded) {
    if (!(padded instanceof Uint8Array) || padded.length < 34) throw new TypeError('Invalid NIP-44 padded plaintext');
    const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
    const shortLength = view.getUint16(0, false);
    const prefixLength = shortLength === 0 ? 6 : 2;
    const length = shortLength === 0 ? view.getUint32(2, false) : shortLength;
    if (shortLength === 0 && length < 65536) throw new Error('Invalid NIP-44 extended length');
    if (length < 1 || prefixLength + calcPaddedLen(length) !== padded.length) throw new Error('Invalid NIP-44 padding size');
    return text.decode(padded.subarray(prefixLength, prefixLength + length));
}
function decodePayload(payload) {
    if (typeof payload !== 'string' || payload.startsWith('#')) throw new Error('Unknown NIP-44 encryption version');
    if (payload.length < 132) throw new Error('Invalid NIP-44 payload size');
    const bytes = base64.decode(payload);
    if (bytes.length < 99) throw new Error('Invalid NIP-44 payload size');
    if (bytes[0] !== 2) throw new Error(`Unknown NIP-44 encryption version ${bytes[0]}`);
    return { nonce: bytes.subarray(1, 33), ciphertext: bytes.subarray(33, -32), mac: bytes.subarray(-32) };
}
function authTag(macKey, nonce, ciphertext) {
    if (nonce.length !== 32) throw new TypeError('NIP-44 nonce must be 32 bytes');
    return hmac(sha256, macKey, concatBytes(nonce, ciphertext));
}
export function encrypt(plaintext, conversationKey, nonce = randomBytes(32)) {
    const { cipherKey, cipherNonce, macKey } = messageKeys(conversationKey, nonce);
    const ciphertext = chacha20(cipherKey, cipherNonce, pad(plaintext));
    const mac = authTag(macKey, nonce, ciphertext);
    return base64.encode(concatBytes(Uint8Array.of(2), nonce, ciphertext, mac));
}
export function decrypt(payload, conversationKey) {
    const { nonce, ciphertext, mac } = decodePayload(payload);
    const { cipherKey, cipherNonce, macKey } = messageKeys(conversationKey, nonce);
    const expected = authTag(macKey, nonce, ciphertext);
    if (!equalBytes(expected, mac)) throw new Error('Invalid NIP-44 authentication code');
    return unpad(chacha20(cipherKey, cipherNonce, ciphertext));
}

export const v2 = Object.freeze({ encrypt, decrypt, utils: Object.freeze({ getConversationKey, calcPaddedLen, pad, unpad }) });
