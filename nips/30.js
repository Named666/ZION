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

export * from "../vendor/nostr-tools/nip30.js";
