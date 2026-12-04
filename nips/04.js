import { secp256k1 } from '@noble/curves/secp256k1.js';
import { cbc } from '@noble/ciphers/aes.js';
import { base64 } from '@scure/base';
import { hexToBytes, randomBytes } from '@noble/hashes/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fromKey = value => {
    const bytes = value instanceof Uint8Array ? value : typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? hexToBytes(value) : null;
    if (!bytes || bytes.length !== 32) throw new TypeError('Expected a 32-byte secret key');
    return bytes;
};
const sharedKey = (secretKey, pubkey) => {
    if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) throw new TypeError('Expected a 32-byte public key');
    return secp256k1.getSharedSecret(fromKey(secretKey), hexToBytes('02' + pubkey)).subarray(1, 33);
};

export function encrypt(secretKey, pubkey, plaintext) {
    if (typeof plaintext !== 'string') throw new TypeError('Expected plaintext string');
    const iv = randomBytes(16);
    const ciphertext = cbc(sharedKey(secretKey, pubkey), iv).encrypt(encoder.encode(plaintext));
    return `${base64.encode(ciphertext)}?iv=${base64.encode(iv)}`;
}

export function decrypt(secretKey, pubkey, payload) {
    if (typeof payload !== 'string') throw new TypeError('Expected NIP-04 payload');
    const match = /^([A-Za-z0-9+/]+={0,2})\?iv=([A-Za-z0-9+/]+={0,2})$/.exec(payload);
    if (!match) throw new TypeError('Malformed NIP-04 payload');
    const iv = base64.decode(match[2]);
    const ciphertext = base64.decode(match[1]);
    if (iv.length !== 16 || !ciphertext.length || ciphertext.length % 16) throw new TypeError('Malformed NIP-04 ciphertext');
    return decoder.decode(cbc(sharedKey(secretKey, pubkey), iv).decrypt(ciphertext));
}
