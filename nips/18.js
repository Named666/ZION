export function repost(note, relay) {
    if (note.kind !== 1 || !/^wss?:$/.test(new URL(relay).protocol)) throw new TypeError('Expected note and relay');
    return {
        kind: 6, created_at: Math.floor(Date.now() / 1000),
        tags: [['e', note.id, relay], ['p', note.pubkey]],
        content: note.tags.some(tag => tag[0] === '-') ? '' : JSON.stringify(note)
    };
}
