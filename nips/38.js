export function statusTemplate(statusType, expiration, content = '', extraTags = []) {
    if (!statusType || typeof statusType !== 'string') throw new TypeError('Expected status type');
    const tags = [['d', statusType], ...extraTags.map(tag => [...tag])];
    if (Number.isSafeInteger(expiration)) tags.push(['expiration', String(expiration)]);
    return { kind: 30315, created_at: Math.floor(Date.now() / 1000), tags, content };
}
export function readStatus(event) {
    if (event?.kind !== 30315) return null;
    return { status: event.tags?.find(tag => tag[0] === 'l')?.[1] ?? '', content: event.content,
        expiration: event.tags?.find(tag => tag[0] === 'expiration')?.[1] };
}
