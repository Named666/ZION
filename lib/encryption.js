import { gcm } from '@noble/ciphers/aes.js';
import { randomBytes } from '@noble/ciphers/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import * as secp from '@noble/secp256k1';
import { fromHex, toHex } from './utils.js';

const TEXT_ENCODER = new TextEncoder();
const NONCE_LENGTH = 12;

const VALID_NONCE_LENGTHS = new Set([12]);
const CURVE_ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

function cloneBytes(source) {
	if (source instanceof Uint8Array) {
		return new Uint8Array(source);
	}
	if (typeof ArrayBuffer !== 'undefined') {
		if (source instanceof ArrayBuffer) {
			return new Uint8Array(source);
		}
		if (ArrayBuffer.isView && ArrayBuffer.isView(source)) {
			return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
		}
	}
	if (Array.isArray(source)) {
		return Uint8Array.from(source);
	}
	throw new TypeError('Expected Uint8Array, ArrayBuffer, or number[]');
}

function normalizePayload(payload, label = 'payload') {
	if (payload == null) {
		throw new Error(`${label} is required`);
	}
	if (payload instanceof Uint8Array) {
		return new Uint8Array(payload);
	}
	if (typeof payload === 'string') {
		return TEXT_ENCODER.encode(payload);
	}
	if (Array.isArray(payload)) {
		return Uint8Array.from(payload);
	}
	if (typeof ArrayBuffer !== 'undefined') {
		if (payload instanceof ArrayBuffer) {
			return new Uint8Array(payload);
		}
		if (ArrayBuffer.isView && ArrayBuffer.isView(payload)) {
			return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
		}
	}
	throw new TypeError(`${label} must be a string, Uint8Array, ArrayBuffer, or array-like bytes`);
}

function normalizePrivateKey(privateKey) {
	if (!privateKey) {
		throw new Error('privateKey is required');
	}
	let bytes;
	if (typeof privateKey === 'string') {
		const hex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
		bytes = fromHex(hex);
	} else if (typeof ArrayBuffer !== 'undefined' && (privateKey instanceof ArrayBuffer || (ArrayBuffer.isView && ArrayBuffer.isView(privateKey)))) {
		bytes = cloneBytes(privateKey);
	} else if (Array.isArray(privateKey)) {
		bytes = Uint8Array.from(privateKey);
	} else if (privateKey instanceof Uint8Array) {
		bytes = new Uint8Array(privateKey);
	} else {
		throw new TypeError('privateKey must be a 32-byte hex string or Uint8Array');
	}
	if (bytes.length !== 32) {
		throw new Error('privateKey must be 32 bytes');
	}
	validatePrivateKey(bytes);
	return bytes;
}

function normalizePublicKey(publicKey) {
	if (!publicKey) {
		throw new Error('peerPublicKey is required');
	}
	let bytes;
	if (typeof publicKey === 'string') {
		const hex = publicKey.startsWith('0x') ? publicKey.slice(2) : publicKey;
		bytes = fromHex(hex);
	} else {
		bytes = cloneBytes(publicKey);
	}
	if (bytes.length !== 33 && bytes.length !== 65) {
		throw new Error('peerPublicKey must be a compressed (33-byte) or uncompressed (65-byte) secp256k1 key');
	}
	// Validate that the key is on the curve
	pointFromBytes(bytes);
	return bytes;
}

function normalizeSharedKey(sharedKey) {
	if (!sharedKey) {
		throw new Error('sharedKey is required');
	}
	let bytes;
	if (typeof sharedKey === 'string') {
		const hex = sharedKey.startsWith('0x') ? sharedKey.slice(2) : sharedKey;
		bytes = fromHex(hex);
	} else {
		bytes = cloneBytes(sharedKey);
	}
	if (bytes.length !== 32) {
		throw new Error('sharedKey must be 32 bytes (already hashed via SHA-256)');
	}
	return bytes;
}

function normalizeNonce(nonce) {
	if (!nonce) {
		throw new Error('nonce is required');
	}
	const bytes = normalizePayload(nonce, 'nonce');
	if (!VALID_NONCE_LENGTHS.has(bytes.length)) {
		throw new Error(`nonce must be ${Array.from(VALID_NONCE_LENGTHS).join(', ')} bytes`);
	}
	return bytes;
}

function bytesToNumberBE(bytes) {
	let value = 0n;
	for (const byte of bytes) {
		value = (value << 8n) + BigInt(byte);
	}
	return value;
}

function validatePrivateKey(bytes) {
	const scalar = bytesToNumberBE(bytes);
	if (scalar <= 0n || scalar >= CURVE_ORDER) {
		throw new Error('Invalid secp256k1 private key');
	}
	return scalar;
}

function pointFromBytes(bytes) {
	return secp.Point.fromHex(toHex(bytes));
}

function deriveKeyMaterial(privateKeyBytes, peerPublicKeyBytes) {
	const scalar = validatePrivateKey(privateKeyBytes);
	const peerPoint = pointFromBytes(peerPublicKeyBytes);
	const sharedPoint = peerPoint.multiply(scalar).assertValidity();
	if (sharedPoint.is0()) {
		throw new Error('Invalid shared point derived from inputs');
	}
	const sharedEncoded = sharedPoint.toBytes(true);
	const sharedSecret = sharedEncoded.slice(1);
	const key = sha256(sharedSecret);
	return { sharedSecret, key };
}

export function deriveSharedKey(privateKey, peerPublicKey) {
	const privBytes = normalizePrivateKey(privateKey);
	const pubBytes = normalizePublicKey(peerPublicKey);
	return deriveKeyMaterial(privBytes, pubBytes);
}

export function encryptWithSharedKey({
	message,
	privateKey,
	peerPublicKey,
	sharedKey,
	nonce,
	additionalData
} = {}) {
	if (message == null) {
		throw new Error('message is required');
	}
	if (!sharedKey && (!privateKey || !peerPublicKey)) {
		throw new Error('Provide sharedKey or both privateKey and peerPublicKey');
	}
	const payload = normalizePayload(message, 'message');
	const keyMaterial = sharedKey ? normalizeSharedKey(sharedKey) : deriveSharedKey(privateKey, peerPublicKey).key;
	const nonceBytes = nonce ? normalizeNonce(nonce) : randomBytes(NONCE_LENGTH);
	const aad = additionalData != null ? normalizePayload(additionalData, 'additionalData') : undefined;
	const aes = gcm(keyMaterial, nonceBytes, aad);
	const ciphertext = aes.encrypt(payload);
	return {
		ciphertext,
		nonce: nonceBytes,
		key: keyMaterial,
		additionalData: aad
	};
}

export function decryptWithSharedKey({
	ciphertext,
	privateKey,
	peerPublicKey,
	sharedKey,
	nonce,
	additionalData
} = {}) {
	if (!ciphertext) {
		throw new Error('ciphertext is required');
	}
	if (!sharedKey && (!privateKey || !peerPublicKey)) {
		throw new Error('Provide sharedKey or both privateKey and peerPublicKey');
	}
	if (!nonce) {
		throw new Error('nonce is required for decryption');
	}
	const cipherBytes = normalizePayload(ciphertext, 'ciphertext');
	const nonceBytes = normalizeNonce(nonce);
	const aad = additionalData != null ? normalizePayload(additionalData, 'additionalData') : undefined;
	const keyMaterial = sharedKey ? normalizeSharedKey(sharedKey) : deriveSharedKey(privateKey, peerPublicKey).key;
	const aes = gcm(keyMaterial, nonceBytes, aad);
	const plaintext = aes.decrypt(cipherBytes);
	return {
		plaintext,
		key: keyMaterial,
		additionalData: aad
	};
}
