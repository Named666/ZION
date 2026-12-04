export function isExpired(event, now = Math.floor(Date.now() / 1000)) {
    return event.tags.some(([key, value]) => key === 'expiration' &&
        typeof value === 'string' && /^\d+$/.test(value) && Number(value) <= now);
}
