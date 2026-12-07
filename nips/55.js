export const SIGNER_METHODS = Object.freeze([
    'get_public_key', 'sign_event', 'nip04_encrypt', 'nip04_decrypt',
    'nip44_encrypt', 'nip44_decrypt', 'decrypt_zap_event'
]);
export function createSignerUri(method, payload = '', params = {}) {
    if (!SIGNER_METHODS.includes(method)) throw new TypeError(`Unknown signer method: ${method}`);
    const url = new URL(`nostrsigner:${payload}`);
    url.searchParams.set('type', method);
    for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, String(value));
    return url.toString();
}
export function parseSignerCallback(callbackUrl, key = 'result') {
    if (typeof callbackUrl !== 'string') throw new TypeError('Expected callback URL');
    const url = new URL(callbackUrl);
    return { result: url.searchParams.get(key), rejected: url.searchParams.get('rejected') === 'true' };
}
