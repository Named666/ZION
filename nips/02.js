export function readFollows(event) {
    if (event?.kind !== 3) throw new TypeError('Expected follow list');
    return (Array.isArray(event.tags) ? event.tags : [])
        .filter(tag => tag?.[0] === 'p' && /^[a-f0-9]{64}$/i.test(tag[1] || ''))
        .map(([, pubkey, relay = '', petname = '']) => ({ pubkey: pubkey.toLowerCase(), relay, petname }));
}

export function createFollowList(follows = []) {
    const seen = new Set();
    const tags = [];
    for (const follow of follows) {
        const pubkey = typeof follow === 'string' ? follow : follow?.pubkey;
        if (!/^[a-f0-9]{64}$/i.test(pubkey || '') || seen.has(pubkey.toLowerCase())) continue;
        seen.add(pubkey.toLowerCase());
        const relay = typeof follow === 'string' ? '' : String(follow.relay || '');
        const petname = typeof follow === 'string' ? '' : String(follow.petname || '');
        tags.push(['p', pubkey.toLowerCase(), relay, petname]);
    }
    return { kind: 3, tags, content: '' };
}
