export function authTemplate(relay, challenge) {
    if (typeof challenge !== 'string' || !challenge.length) throw new Error('Missing relay challenge');
    return {
        kind: 22242, created_at: Math.floor(Date.now() / 1000), content: '',
        tags: [['relay', relay], ['challenge', challenge]]
    };
}

export function makeAuthEvent(relayURL, challenge) {
    if (typeof relayURL !== 'string' || !/^wss?:\/\//i.test(relayURL)) throw new TypeError('Expected relay WebSocket URL');
    if (typeof challenge !== 'string' || !challenge.length) throw new TypeError('Expected relay challenge');
    return authTemplate(relayURL, challenge);
}
