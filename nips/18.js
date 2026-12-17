import { isProtected } from 'zion/nip70';

export function repost(note, relay) {
    if (note.kind !== 1 || !/^wss?:$/.test(new URL(relay).protocol)) throw new TypeError('Expected note and relay');
    return {
        kind: 6, created_at: Math.floor(Date.now() / 1000),
        tags: [['e', note.id, relay], ['p', note.pubkey]],
        content: isProtected(note) ? '' : JSON.stringify(note)
    };
}

import { finalizeEvent } from 'zion/tools';
import { verifyEvent } from '../nostr-core.mjs';

export function finishRepostEvent(template, reposted, relayURL, secretKey) {
    if (!reposted || !/^[0-9a-f]{64}$/.test(reposted.id) || !/^[0-9a-f]{64}$/.test(reposted.pubkey)) throw new TypeError('Invalid repost target');
    const kind = reposted.kind === 1 ? 6 : 16;
    const tags = [...(template.tags || []), ['e', reposted.id, relayURL || ''], ['p', reposted.pubkey]];
    if (kind === 16) tags.push(['k', String(reposted.kind)]);
    const content = template.content === '' || isProtected(reposted) ? '' : JSON.stringify(reposted);
    return finalizeEvent({ kind, tags, content, created_at: template.created_at ?? Math.floor(Date.now() / 1000) }, secretKey);
}

export function getRepostedEventPointer(event) {
    if (![6, 16].includes(event?.kind) || !Array.isArray(event.tags)) return undefined;
    const e = [...event.tags].reverse().find(tag => tag[0] === 'e' && tag[1]);
    const p = [...event.tags].reverse().find(tag => tag[0] === 'p' && tag[1]);
    return e ? { id: e[1], relays: [e[2], p?.[2]].filter(Boolean), author: p?.[1] } : undefined;
}

export function getRepostedEvent(event, { skipVerification = false } = {}) {
    const pointer = getRepostedEventPointer(event);
    if (!pointer || !event.content) return undefined;
    try {
        const target = JSON.parse(event.content);
        if (target.id !== pointer.id || !skipVerification && !verifyEvent(target)) return undefined;
        return target;
    } catch { return undefined; }
}
