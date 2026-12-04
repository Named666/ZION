// Build an unsigned native-event reaction for client.publish().
export function reaction(target, content = '+', relay = '') {
    const key = /^[0-9a-f]{64}$/;
    if (!key.test(target?.id) || !key.test(target?.pubkey) ||
        !Number.isSafeInteger(target.kind) || typeof content !== 'string' ||
        typeof relay !== 'string') throw new TypeError('Invalid reaction arguments');
    const tags = [
        ['e', target.id, relay, target.pubkey],
        ['p', target.pubkey, relay],
        ['k', String(target.kind)]
    ];
    if (target.kind >= 30000 && target.kind < 40000) {
        const identifier = target.tags?.find(tag => tag[0] === 'd')?.[1] ?? '';
        tags.push(['a', [target.kind, target.pubkey, identifier].join(':'), relay, target.pubkey]);
    }
    return { kind: 7, content, tags, created_at: Math.floor(Date.now() / 1000) };
}

export * from "../vendor/nostr-tools/nip25.js";
