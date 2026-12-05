// NIP-11 relay information document, fetched independently of the socket.
let suppliedFetch;
export function useFetchImplementation(request) { suppliedFetch = request; }
export async function fetchRelayInformation(relayURL, { signal, fetch: request = suppliedFetch ?? globalThis.fetch } = {}) {
    const url = new URL(relayURL);
    const protocols = { 'ws:': 'http:', 'wss:': 'https:', 'http:': 'http:', 'https:': 'https:' };
    if (!Object.hasOwn(protocols, url.protocol)) throw new TypeError('Expected a relay URL');
    url.protocol = protocols[url.protocol];
    const response = await request(url.href, {
        headers: { Accept: 'application/nostr+json' },
        signal
    });
    if (!response.ok) throw new Error('Relay information request failed (HTTP ' + response.status + ')');
    const document = await response.json();
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw new TypeError('Expected a relay information document');
    }
    return document;
}

export const fetch = fetchRelayInformation;

export function relayIdentity(info) {
    for (const key of [info?.self, info?.pubkey]) {
        if (typeof key === 'string' && /^[0-9a-f]{64}$/i.test(key)) return key.toLowerCase();
    }
    return null;
}
