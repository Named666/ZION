export function authTemplate(relay, challenge) {
    if (typeof challenge !== 'string' || !challenge.length) throw new Error('Missing relay challenge');
    return {
        kind: 22242, created_at: Math.floor(Date.now() / 1000), content: '',
        tags: [['relay', relay], ['challenge', challenge]]
    };
}

export * from "../vendor/nostr-tools/nip42.js";
