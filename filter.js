const replaceable = kind => kind === 0 || kind === 3 || kind >= 10000 && kind < 20000;
const addressable = kind => kind >= 30000 && kind < 40000;

export function matchFilter(filter, event) {
    if (filter.ids && !filter.ids.includes(event.id)) return false;
    if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
    if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
    for (const [key, values] of Object.entries(filter)) {
        if (key.startsWith('#') && Array.isArray(values) && !event.tags.some(([name, value]) => name === key.slice(1) && values.includes(value))) return false;
    }
    if (filter.since && event.created_at < filter.since) return false;
    if (filter.until && event.created_at > filter.until) return false;
    // NIP-50 search algorithms belong to the relay. A literal substring check
    // here would discard valid ranked, tokenized, or extension-based results.
    // Applications can verify precision when querying unknown relays.
    return true;
}
export function matchFilters(filters, event) { return filters.some(filter => matchFilter(filter, event)); }
export function mergeFilters(...filters) {
    const merged = {};
    for (const filter of filters) {
        for (const [key, values] of Object.entries(filter)) {
            if (['ids', 'authors', 'kinds'].includes(key) || key.startsWith('#')) {
                merged[key] ??= [];
                for (const value of values || []) if (!merged[key].includes(value)) merged[key].push(value);
            }
        }
        if (filter.limit && (!merged.limit || filter.limit > merged.limit)) merged.limit = filter.limit;
        if (filter.until && (!merged.until || filter.until > merged.until)) merged.until = filter.until;
        if (filter.since && (!merged.since || filter.since < merged.since)) merged.since = filter.since;
    }
    return merged;
}
export function getFilterLimit(filter) {
    for (const key of ['ids', 'authors', 'kinds']) if (filter[key] && !filter[key].length) return 0;
    for (const [key, value] of Object.entries(filter)) if (key.startsWith('#') && Array.isArray(value) && !value.length) return 0;
    return Math.min(Math.max(0, filter.limit ?? Infinity), filter.ids?.length ?? Infinity,
        filter.authors?.length && filter.kinds?.every(replaceable) ? filter.authors.length * filter.kinds.length : Infinity,
        filter.authors?.length && filter.kinds?.every(addressable) && filter['#d']?.length ? filter.authors.length * filter.kinds.length * filter['#d'].length : Infinity);
}
