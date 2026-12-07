export function communityTemplate(identifier, name = '', description = '') {
    if (typeof identifier !== 'string') throw new TypeError('Expected community identifier');
    const tags = [['d', identifier], ...(name ? [['name', name]] : []), ...(description ? [['description', description]] : [])];
    return { kind: 34550, created_at: Math.floor(Date.now() / 1000), tags, content: '' };
}
export function communityApprovalTemplate(a, postPointer, postAuthor, postKind, postEvent = '') {
    if (typeof a !== 'string' || typeof postPointer !== 'string') throw new TypeError('Invalid community approval');
    const targetTag = postPointer.startsWith('e:') ? ['e', postPointer.slice(2)]
        : postPointer.startsWith('a:') ? ['a', postPointer.slice(2)]
        : /^[0-9a-f]{64}$/i.test(postPointer) ? ['e', postPointer] : ['a', postPointer];
    const tags = [['a', a], targetTag];
    if (postAuthor) tags.push(['p', postAuthor]);
    if (postKind !== undefined) tags.push(['k', String(postKind)]);
    return { kind: 4550, created_at: Math.floor(Date.now() / 1000), tags,
        content: typeof postEvent === 'string' ? postEvent : JSON.stringify(postEvent) };
}
