export function readFollows(event) {
    if (event.kind !== 3) throw new TypeError('Expected follow list');
    return event.tags.filter(tag => tag[0] === 'p' && /^[a-f0-9]{64}$/.test(tag[1]))
        .map(([, pubkey, relay = '', petname = '']) => ({ pubkey, relay, petname }));
}
