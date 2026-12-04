// NIP-49 ncryptsec private-key encryption using scrypt and XChaCha20-Poly1305.
import { bech32 } from '@scure/base';
import { scrypt } from '@noble/hashes/scrypt.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { concatBytes, randomBytes } from '@noble/hashes/utils.js';

const maxWords = 5000;
export function encrypt(secretKey, password, logn = 16, keySecurityByte = 2) {
    if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) throw new TypeError('Expected 32-byte secret key');
    if (typeof password !== 'string' || !password.length) throw new TypeError('Expected non-empty password');
    if (!Number.isInteger(logn) || logn < 1 || logn > 22 || ![0, 1, 2].includes(keySecurityByte)) throw new RangeError('Invalid NIP-49 parameters');
    const salt = randomBytes(16), nonce = randomBytes(24), aad = Uint8Array.of(keySecurityByte);
    const key = scrypt(password.normalize('NFKC'), salt, { N: 2 ** logn, r: 8, p: 1, dkLen: 32 });
    try {
        const ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(secretKey);
        return bech32.encode('ncryptsec', bech32.toWords(concatBytes(Uint8Array.of(2, logn), salt, nonce, aad, ciphertext)), maxWords);
    } finally { key.fill(0); }
}
export function decrypt(ncryptsec, password) {
    if (typeof ncryptsec !== 'string' || typeof password !== 'string') throw new TypeError('Expected encrypted key and password');
    const decoded = bech32.decode(ncryptsec, maxWords);
    if (decoded.prefix !== 'ncryptsec') throw new TypeError('Expected ncryptsec bech32 value');
    const bytes = Uint8Array.from(bech32.fromWords(decoded.words));
    if (bytes.length !== 91 || bytes[0] !== 2) throw new Error('Invalid NIP-49 ciphertext');
    const logn = bytes[1];
    if (logn < 1 || logn > 22) throw new Error('Unsupported NIP-49 work factor');
    const salt = bytes.subarray(2, 18), nonce = bytes.subarray(18, 42), aad = bytes.subarray(42, 43), ciphertext = bytes.subarray(43);
    if (![0, 1, 2].includes(aad[0])) throw new Error('Invalid NIP-49 key security byte');
    const key = scrypt(password.normalize('NFKC'), salt, { N: 2 ** logn, r: 8, p: 1, dkLen: 32 });
    try { return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext); }
    finally { key.fill(0); }
}
