export function liveActivityTemplate(identifier, title = '', content = '', extraTags = []) {
    if (typeof identifier !== 'string') throw new TypeError('Expected live activity identifier');
    return { kind: 30311, created_at: Math.floor(Date.now() / 1000),
        tags: [['d', identifier], ...(title ? [['title', title]] : []),
            ...extraTags.map(tag => [...tag])], content };
}
export function liveChatMessage(activityAddress, content, extraTags = []) {
    if (typeof content !== 'string') throw new TypeError('Expected live chat content');
    if (typeof activityAddress !== 'string') throw new TypeError('Expected activity address');
    return { kind: 1311, created_at: Math.floor(Date.now() / 1000),
        tags: [['a', activityAddress], ...extraTags.map(tag => [...tag])], content };
}
