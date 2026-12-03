import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const bytes = value => Uint8Array.from(value.match(/../g) || [], pair => parseInt(pair, 16));
export function serializeEvent(event) {
  return JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
}
export function verifyEvent(event) {
  try {
    if (!event || !/^[0-9a-f]{64}$/.test(event.pubkey) || !/^[0-9a-f]{64}$/.test(event.id) ||
        !/^[0-9a-f]{128}$/.test(event.sig) || !Number.isSafeInteger(event.created_at) ||
        !Number.isSafeInteger(event.kind) || event.kind < 0 || !Array.isArray(event.tags) ||
        !event.tags.every(tag => Array.isArray(tag) && tag.every(v => typeof v === 'string')) ||
        typeof event.content !== 'string') return false;
    const id = hex(sha256(new TextEncoder().encode(serializeEvent(event))));
    return id === event.id && schnorr.verify(bytes(event.sig), bytes(event.id), bytes(event.pubkey));
  } catch { return false; }
}
export function matchFilters(filters, event) {
  return filters.some(filter => {
    for (const [key, expected] of Object.entries(filter)) {
      if (key === 'ids' && !expected.some(id => event.id.startsWith(id))) return false;
      if (key === 'authors' && !expected.some(author => event.pubkey.startsWith(author))) return false;
      if (key === 'kinds' && !expected.includes(event.kind)) return false;
      if (key === 'since' && event.created_at < expected) return false;
      if (key === 'until' && event.created_at > expected) return false;
      if (key.startsWith('#') && !event.tags.some(tag => tag[0] === key.slice(1) && expected.includes(tag[1]))) return false;
    }
    return true;
  });
}
