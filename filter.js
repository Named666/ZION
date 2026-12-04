import { matchFilter as referenceMatch } from './vendor/nostr-tools/filter.js';
export { mergeFilters, getFilterLimit } from './vendor/nostr-tools/filter.js';

export function matchFilter(filter, event) {
    // A Unix epoch bound is valid even though zero is falsy.
    if (filter.until === 0 && event.created_at > 0) return false;
    if (filter.since === 0 && event.created_at < 0) return false;
    return referenceMatch(filter, event);
}

export function matchFilters(filters, event) {
    return filters.some(filter => matchFilter(filter, event));
}
