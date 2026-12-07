export async function fetchServerInfo(serverUrl, { fetch: fetcher = globalThis.fetch, signal } = {}) {
    if (typeof fetcher !== 'function') throw new Error('Fetch is unavailable');
    const url = new URL('/.well-known/nostr/nip96.json', serverUrl);
    const response = await fetcher(url, { headers: { Accept: 'application/json' }, signal });
    if (!response.ok) throw new Error(`NIP-96 server info failed (${response.status})`);
    return response.json();
}
export async function uploadFile(apiUrl, file, options = {}) {
    if (typeof FormData === 'undefined') throw new Error('FormData is unavailable');
    const form = new FormData();
    form.append('file', file);
    for (const key of ['caption', 'expiration', 'size', 'alt', 'media_type', 'content_type', 'no_transform']) {
        if (options[key] != null) form.append(key, String(options[key]));
    }
    const response = await (options.fetch || globalThis.fetch)(apiUrl, {
        method: 'POST', body: form, headers: options.headers, signal: options.signal
    });
    let body;
    try { body = await response.json(); } catch { throw new Error(`NIP-96 upload failed (${response.status})`); }
    if (!response.ok) throw new Error(body.message || `NIP-96 upload failed (${response.status})`);
    return body;
}
