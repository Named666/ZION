export function article(identifier, title, content) {
    if (![identifier, title, content].every(value => typeof value === 'string')) throw new TypeError('Expected article strings');
    return { kind: 30023, created_at: Math.floor(Date.now() / 1000), tags: [['d', identifier], ['title', title]], content };
}
