
export function normalizeIdentifier(name) {
    if (typeof name !== 'string') throw new TypeError('Expected wiki identifier');
    return Array.from(name.trim().toLowerCase().normalize('NFKC'))
        .map(char => /[\p{Letter}\p{Number}]/u.test(char) ? char : '-').join('');
}
