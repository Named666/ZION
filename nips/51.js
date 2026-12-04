export function appendPublicItem(list, tag, createdAt = Math.floor(Date.now() / 1000)) {
    if (!Array.isArray(tag) || tag.length < 2 || !tag.every(value => typeof value === 'string')) {
        throw new TypeError('Expected a list item tag');
    }
    return { kind: list.kind, content: list.content, created_at: createdAt,
        tags: [...list.tags.map(item => [...item]), [...tag]] };
}
