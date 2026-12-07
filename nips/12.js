export const searchableTagPrefixes = null;
export function tagFilter(tags = []) {
    if (!Array.isArray(tags)) throw new TypeError('Expected tags');
    const result = {};
    for (const tag of tags) {
        if (!Array.isArray(tag) || typeof tag[0] !== 'string') continue;
        result[`#${tag[0]}`] = [...(result[`#${tag[0]}`] || []), tag[1]];
    }
    return result;
}
