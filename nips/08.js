export function mentionIndex(text, tagIndex) {
    if (typeof text !== 'string' || !Number.isInteger(tagIndex) || tagIndex < 0) {
        throw new TypeError('Expected text and a nonnegative tag index');
    }
    return text.replaceAll(`#[${tagIndex}]`, `#[${tagIndex}]`);
}
export function parseMentions(text) {
    if (typeof text !== 'string') throw new TypeError('Expected text');
    return [...text.matchAll(/#\[(\d+)\]/g)].map(match => ({ tagIndex: Number(match[1]), offset: match.index }));
}
export function replaceMentions(text, tags, renderer) {
    if (typeof text !== 'string' || !Array.isArray(tags) || typeof renderer !== 'function') {
        throw new TypeError('Expected text, tags, and renderer');
    }
    return text.replace(/#\[(\d+)\]/g, (match, index) => {
        const tag = tags[Number(index)];
        return tag && (tag[0] === 'e' || tag[0] === 'p') ? renderer(tag) : match;
    });
}
