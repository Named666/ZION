export const isParameterizedReplaceableKind = kind => Number.isInteger(kind) && kind >= 30000 && kind < 40000;
export function dTag(identifier) {
    if (typeof identifier !== 'string') throw new TypeError('Expected d identifier');
    return ['d', identifier];
}
export function readDTag(event) { return event?.tags?.find(tag => tag[0] === 'd')?.[1] ?? ''; }
export function addressPointer(event) {
    if (!isParameterizedReplaceableKind(event?.kind)) return null;
    const d = readDTag(event);
    return d ? `${event.kind}:${event.pubkey}:${d}` : null;
}
