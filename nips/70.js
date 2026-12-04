export function isProtected(event) {
    return Array.isArray(event?.tags) && event.tags.some(tag => Array.isArray(tag) && tag[0] === '-');
}

// NIP-70 marks events that relays must not republish via clients.
export function canRepublish(event) {
    return !isProtected(event);
}
