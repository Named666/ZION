export function searchFilter(query, filter = {}) {
    if (typeof query !== 'string' || !query.trim()) throw new TypeError('Expected search expression');
    return { ...filter, search: query };
}
