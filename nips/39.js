let fetchImplementation = globalThis.fetch?.bind(globalThis);
export function useFetchImplementation(implementation) {
    if (typeof implementation !== 'function') throw new TypeError('Expected fetch implementation');
    fetchImplementation = implementation;
}
export async function validateGithub(pubkey, username, proof) {
    if (!/^[0-9a-f]{64}$/i.test(pubkey) || typeof username !== 'string' || !/^[\w-]+$/.test(username) || typeof proof !== 'string' || !/^[0-9a-f]{20,64}$/i.test(proof) || !fetchImplementation) return false;
    try {
        const response = await fetchImplementation(`https://gist.github.com/${encodeURIComponent(username)}/${encodeURIComponent(proof)}/raw`);
        if (!response.ok) return false;
        const text = (await response.text()).trim();
        return text === `Verifying that I control the following Nostr public key: ${pubkey}`;
    } catch { return false; }
}
