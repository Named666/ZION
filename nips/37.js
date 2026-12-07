export function draftTemplate(identifier, encryptedDraft, draftKind, expiresAt) {
    if (typeof identifier !== 'string' || typeof encryptedDraft !== 'string' ||
        !Number.isSafeInteger(draftKind)) throw new TypeError('Invalid draft');
    const tags = [['d', identifier], ['k', String(draftKind)]];
    if (expiresAt !== undefined) tags.push(['expiration', String(expiresAt)]);
    return { kind: 31234, created_at: Math.floor(Date.now() / 1000),
        tags, content: encryptedDraft };
}
export function readDraft(event) {
    if (event?.kind !== 31234) return null;
    return { identifier: event.tags?.find(tag => tag[0] === 'd')?.[1] ?? '', content: event.content, tags: event.tags };
}
