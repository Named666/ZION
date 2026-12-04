const types = new Set(['nudity', 'malware', 'profanity', 'illegal', 'spam', 'impersonation', 'other']);
export function report({ pubkey, id, type, reason = '' }) {
    const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    if (!hex(pubkey) || (id !== undefined && !hex(id)) || !types.has(type) || typeof reason !== 'string') {
        throw new TypeError('Invalid report');
    }
    const tags = id ? [['p', pubkey], ['e', id, type]] : [['p', pubkey, type]];
    return { kind: 1984, created_at: Math.floor(Date.now() / 1000), tags, content: reason };
}
