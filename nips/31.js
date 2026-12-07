export function altTag(description) {
    if (typeof description !== 'string' || !description) throw new TypeError('Expected alt description');
    return ['alt', description];
}
export function getAlt(event) { return event?.tags?.find(tag => tag[0] === 'alt')?.[1] ?? null; }
