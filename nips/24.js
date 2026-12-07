export function parseExtraMetadata(event) {
    if (!event || typeof event.content !== 'string') return {};
    let content;
    try { content = JSON.parse(event.content); } catch { return {}; }
    const result = {};
    for (const key of ['display_name', 'website', 'banner', 'bot', 'birthday']) {
        if (Object.prototype.hasOwnProperty.call(content, key)) result[key] = content[key];
    }
    return result;
}
export function metadataTemplate(metadata = {}) {
    return { kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify(metadata) };
}
