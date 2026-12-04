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

import { finalizeEvent } from '../tools.js';

export function finishReactionEvent(template, reacted, secretKey) {
    if (!reacted || !/^[0-9a-f]{64}$/.test(reacted.id) || !/^[0-9a-f]{64}$/.test(reacted.pubkey)) throw new TypeError('Invalid reaction target');
    const inherited = (reacted.tags || []).filter(tag => tag.length >= 2 && ['e', 'p'].includes(tag[0])).map(tag => [...tag]);
    return finalizeEvent({ ...template, kind: 7, created_at: template.created_at ?? Math.floor(Date.now() / 1000),
        tags: [...(template.tags || []), ...inherited, ['e', reacted.id], ['p', reacted.pubkey]], content: template.content ?? '+' }, secretKey);
}

export function getReactedEventPointer(event) {
    if (event?.kind !== 7 || !Array.isArray(event.tags)) return undefined;
    const e = [...event.tags].reverse().find(tag => tag[0] === 'e' && tag[1]);
    const p = [...event.tags].reverse().find(tag => tag[0] === 'p' && tag[1]);
    return e && p ? { id: e[1], relays: [e[2], p[2]].filter(value => value !== undefined), author: p[1] } : undefined;
}
