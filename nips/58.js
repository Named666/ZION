const isUrl = value => { try { return ['https:', 'http:'].includes(new URL(value).protocol); } catch { return false; } };
const validAddress = value => /^\d+:[0-9a-f]{64}:.+$/.test(value);

export function generateBadgeDefinitionEventTemplate({ d, description, image, name, thumbs = [] }) {
    if (typeof d !== 'string' || !d.length) throw new TypeError('Badge definition requires a d identifier');
    const tags = [['d', d]];
    if (name) tags.push(['name', name]);
    if (description) tags.push(['description', description]);
    if (image) {
        if (!Array.isArray(image) || image.length !== 2 || !isUrl(image[0])) throw new TypeError('Invalid badge image');
        tags.push(['image', image[0], image[1]]);
    }
    for (const thumb of thumbs) {
        if (!Array.isArray(thumb) || thumb.length !== 2 || !isUrl(thumb[0])) throw new TypeError('Invalid badge thumbnail');
        tags.push(['thumb', thumb[0], thumb[1]]);
    }
    return { kind: 30009, created_at: Math.floor(Date.now() / 1000), tags, content: '' };
}
export function validateBadgeDefinitionEvent(event) {
    return event?.kind === 30009 && Array.isArray(event.tags) && event.tags.some(tag => tag[0] === 'd' && !!tag[1]) && typeof event.content === 'string';
}
export function generateBadgeAwardEventTemplate({ a, p }) {
    if (!validAddress(a) || !Array.isArray(p) || p.some(tag => !Array.isArray(tag) || tag[0] !== 'p' || !/^[0-9a-f]{64}$/.test(tag[1]))) throw new TypeError('Invalid badge award');
    return { kind: 8, created_at: Math.floor(Date.now() / 1000), tags: [['a', a], ...p.map(tag => [...tag])], content: '' };
}
export function validateBadgeAwardEvent(event) {
    return event?.kind === 8 && Array.isArray(event.tags) && event.tags.some(tag => tag[0] === 'a' && validAddress(tag[1])) && event.tags.some(tag => tag[0] === 'p' && /^[0-9a-f]{64}$/.test(tag[1]));
}
export function generateProfileBadgesEventTemplate({ badges }) {
    if (!Array.isArray(badges)) throw new TypeError('Expected badge list');
    const tags = [['d', 'profile_badges']];
    for (const badge of badges) {
        if (!validAddress(badge.a) || !Array.isArray(badge.e) || badge.e.length < 1) throw new TypeError('Invalid profile badge entry');
        tags.push(['a', badge.a], ['e', ...badge.e]);
    }
    return { kind: 30008, created_at: Math.floor(Date.now() / 1000), tags, content: '' };
}
export function validateProfileBadgesEvent(event) {
    if (event?.kind !== 30008 || !Array.isArray(event.tags) || !event.tags.some(tag => tag[0] === 'd' && tag[1] === 'profile_badges')) return false;
    return event.tags.filter(tag => tag[0] === 'a').every(tag => validAddress(tag[1]));
}
