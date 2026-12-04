export function emojiMap(event) {
    const images = new Map();
    for (const [tag, shortcode, image] of event.tags) {
        if (tag !== 'emoji' || typeof shortcode !== 'string' || !/^[\w-]+$/.test(shortcode)) continue;
        try {
            const url = new URL(image);
            if (['https:', 'http:'].includes(url.protocol)) images.set(shortcode, url.href);
        } catch { continue; }
    }
    return images;
}

export const EMOJI_SHORTCODE_REGEX = /:(\w+):/;
export function regex() { return new RegExp(`\\B${EMOJI_SHORTCODE_REGEX.source}\\B`, 'g'); }
export function* matchAll(content) {
    if (typeof content !== 'string') throw new TypeError('Expected text');
    for (const match of content.matchAll(regex())) yield {
        shortcode: match[0], name: match[1], start: match.index, end: match.index + match[0].length
    };
}
export function replaceAll(content, replacer) {
    if (typeof content !== 'string' || typeof replacer !== 'function') throw new TypeError('Expected text and replacer');
    return content.replaceAll(regex(), (shortcode, name, offset) => replacer({ shortcode, name, start: offset, end: offset + shortcode.length }));
}
