const get = (event, name, required = false) => {
    const values = event.tags.filter(tag => tag[0] === name);
    if (required && !values.length) throw new Error(`Missing ${name} tag`);
    return values[0]?.slice(1);
};
export function validateEvent(event) {
    try { parseEvent(event); return true; } catch { return false; }
}
export function parseEvent(event) {
    if (event?.kind !== 30402 || !Array.isArray(event.tags)) throw new TypeError('Expected NIP-99 classified listing');
    const title = get(event, 'title', true)?.[0];
    const summary = get(event, 'summary', true)?.[0];
    const publishedAt = get(event, 'published_at', true)?.[0];
    const location = get(event, 'location')?.[0] || '';
    const priceTag = get(event, 'price');
    const images = event.tags.filter(tag => tag[0] === 'image').map(([, url, dimensions]) => ({ url, ...(dimensions ? { dimensions } : {}) }));
    const hashtags = event.tags.filter(tag => tag[0] === 't').map(tag => tag[1]);
    const additionalTags = {};
    for (const [name, value] of event.tags) if (!['d', 'title', 'summary', 'published_at', 'location', 'price', 'image', 't'].includes(name)) {
        additionalTags[name] = additionalTags[name] ? [...[].concat(additionalTags[name]), value] : value;
    }
    return { isDraft: event.kind === 30402 && !publishedAt, title, summary, content: event.content, publishedAt, location,
        price: { amount: priceTag?.[0] || '', currency: priceTag?.[1] || '', ...(priceTag?.[2] ? { frequency: priceTag[2] } : {}) },
        images, hashtags, additionalTags };
}
export function generateEventTemplate(listing) {
    if (!listing || typeof listing !== 'object') throw new TypeError('Expected classified listing');
    const tags = [['d', listing.d || 'listing-' + Date.now()], ['title', listing.title], ['summary', listing.summary], ['published_at', listing.publishedAt || String(Math.floor(Date.now() / 1000))]];
    if (listing.location) tags.push(['location', listing.location]);
    if (listing.price?.amount) tags.push(['price', listing.price.amount, listing.price.currency || '', ...(listing.price.frequency ? [listing.price.frequency] : [])]);
    for (const image of listing.images || []) tags.push(['image', image.url, ...(image.dimensions ? [image.dimensions] : [])]);
    for (const hashtag of listing.hashtags || []) tags.push(['t', hashtag]);
    for (const [name, values] of Object.entries(listing.additionalTags || {})) for (const value of [].concat(values)) tags.push([name, value]);
    return { kind: 30402, created_at: Math.floor(Date.now() / 1000), tags, content: listing.content || '' };
}
