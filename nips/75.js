export function generateGoalEventTemplate({ amount, content, relays, a, closedAt, image, r, summary, zapTags = [] }) {
    if (typeof amount !== 'string' || !/^\d+$/.test(amount) || typeof content !== 'string' || !Array.isArray(relays) || !relays.length) throw new TypeError('NIP-75 goals require amount, description and relay URLs');
    const tags = [['relays', ...relays], ['amount', amount]];
    if (closedAt !== undefined) tags.push(['closed_at', String(closedAt)]);
    if (image) tags.push(['image', image]);
    if (summary) tags.push(['summary', summary]);
    if (r) tags.push(['r', r]);
    if (a) tags.push(['a', a]);
    for (const tag of zapTags) if (Array.isArray(tag) && tag[0] === 'zap') tags.push([...tag]);
    return { kind: 9041, created_at: Math.floor(Date.now() / 1000), tags, content };
}
export function validateZapGoalEvent(event) {
    if (event?.kind !== 9041 || !Array.isArray(event.tags) || typeof event.content !== 'string') return false;
    const amount = event.tags.find(tag => tag[0] === 'amount');
    const relays = event.tags.find(tag => tag[0] === 'relays');
    return !!amount && /^\d+$/.test(amount[1] || '') && !!relays && relays.length > 1 && relays.slice(1).every(value => /^wss?:\/\//.test(value));
}
