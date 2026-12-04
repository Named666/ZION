import { matchFilter as referenceMatch } from './vendor/nostr-tools/filter.js';
export { mergeFilters, getFilterLimit } from './vendor/nostr-tools/filter.js';

export function matchFilter(filter, event) {
    return referenceMatch(filter, event);
}

export function matchFilters(filters, event) {
    return filters.some(filter => matchFilter(filter, event));
}
