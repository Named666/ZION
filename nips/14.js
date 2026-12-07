export function subject(subject) {
    if (typeof subject !== 'string') throw new TypeError('Expected subject');
    return ['subject', subject];
}
export function readSubject(event) {
    return event?.tags?.find(tag => tag[0] === 'subject')?.[1] ?? null;
}
