export function handlerFilter(kind) {
    if (!Number.isInteger(kind) || kind < 0 || kind > 65535) throw new RangeError('Invalid event kind');
    return { kinds: [31990], '#k': [String(kind)] };
}
