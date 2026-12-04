export const AD_REGEX = /^(?:https?:\/\/)?((?:[\w-]+\.)+[\w-]+)(\/[^\s]*)?$/;
export const isWebAddress = value => typeof value === 'string' && AD_REGEX.test(value);
let fetchImplementation = globalThis.fetch?.bind(globalThis);
export function useFetchImplementation(implementation) {
    if (typeof implementation !== 'function') throw new TypeError('Expected fetch implementation');
    fetchImplementation = implementation;
}
export async function queryWebAddress(value) {
    if (typeof value !== 'string') return null;
    const match = AD_REGEX.exec(value);
    if (!match || !fetchImplementation) return null;
    const [, domain, path = '/'] = match;
    try {
        const endpoint = new URL('https://' + domain + '/.well-known/nostr.json');
        endpoint.searchParams.set('path', path);
        const response = await fetchImplementation(endpoint.href);
        if (!response.ok) return null;
        const data = await response.json();
        return data?.[path] ?? null;
    } catch { return null; }
}
