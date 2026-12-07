export function videoTemplate(identifier, title, content = '', kind = 21, extraTags = []) {
    if (!new Set([21, 22, 34235, 34236]).has(kind) || typeof title !== 'string') throw new TypeError('Invalid video event');
    if (kind >= 30000 && typeof identifier !== 'string') throw new TypeError('Addressable video events require an identifier');
    const addressable = kind >= 30000;
    return { kind, created_at: Math.floor(Date.now() / 1000),
        tags: [...(addressable ? [['d', identifier]] : []), ...(title ? [['title', title]] : []),
            ...extraTags.map(tag => [...tag])], content };
}
export function isVideoEvent(event) { return new Set([21, 22, 34235, 34236]).has(event?.kind); }
