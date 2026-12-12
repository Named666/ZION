const PUBKEY = /^[0-9a-f]{64}$/i;

function parseIdentifier(identifier) {
  if (typeof identifier !== 'string' || !identifier.trim()) throw new TypeError('Expected a NIP-05 identifier');
  const value = identifier.trim();
  const at = value.lastIndexOf('@');
  const local = at < 0 ? '_' : value.slice(0, at);
  const domain = at < 0 ? value : value.slice(at + 1);
  if (!local || !domain || /[\s/@?#]/.test(local) || /[\s/@?#]/.test(domain)) {
    throw new TypeError('Invalid NIP-05 identifier');
  }
  return { local, domain: domain.toLowerCase() };
}

export function normalizeIdentifier(identifier) {
  const { local, domain } = parseIdentifier(identifier);
  return `${local.toLowerCase()}@${domain}`;
}

export function isValidIdentifier(identifier) {
  try { parseIdentifier(identifier); return true; } catch { return false; }
}

export async function queryProfile(identifier, { fetch: fetcher = globalThis.fetch, signal } = {}) {
  if (typeof fetcher !== 'function') throw new Error('Fetch is unavailable');
  const { local, domain } = parseIdentifier(identifier);
  const response = await fetcher(`https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(local)}`, {
    headers: { Accept: 'application/nostr+json, application/json' }, redirect: 'error', signal,
  });
  if (!response.ok) throw new Error(`NIP-05 lookup failed (${response.status})`);
  const data = await response.json();
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.names || typeof data.names !== 'object') {
    throw new Error('Invalid NIP-05 response');
  }
  const pubkey = data.names[local];
  if (typeof pubkey !== 'string' || !PUBKEY.test(pubkey)) throw new Error('NIP-05 name was not found');
  return { pubkey: pubkey.toLowerCase(), relays: data.relays?.[pubkey.toLowerCase()] || data.relays?.[pubkey] || [] };
}

export async function verifyNip05(identifier, pubkey, options) {
  if (typeof pubkey !== 'string' || !PUBKEY.test(pubkey)) return false;
  try { return (await queryProfile(identifier, options)).pubkey === pubkey.toLowerCase(); }
  catch { return false; }
}

export const nip05 = Object.freeze({ normalizeIdentifier, isValidIdentifier, queryProfile, verifyNip05 });
