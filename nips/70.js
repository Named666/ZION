export function isProtected(event) {
    return event.tags.some(tag => tag[0] === '-');
}
