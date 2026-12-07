export function highlightTemplate(content, context = '', sourceTags = [], comment) {
    if (typeof content !== 'string') throw new TypeError('Expected highlight content');
    return { kind: 9802, created_at: Math.floor(Date.now() / 1000),
        tags: [...sourceTags.map(tag => [...tag]), ...(context ? [['context', context]] : []),
            ...(comment ? [['comment', comment]] : [])], content };
}
