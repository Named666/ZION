const categories = new Set(['package', 'emoji', 'audio', 'image', 'video', 'html', 'js', 'css', 'app', 'site', 'file', 'folder', 'other']);

export function typedObjectTag(category, handle) {
    if (!categories.has(category) || typeof handle !== 'string' || !handle.length) {
        throw new TypeError('Expected a ZIT-11 category and non-empty handle');
    }
    return ['type', category, handle];
}

export function readTypedObject(event) {
    if (event?.kind !== 30600) return null;
    const tags = event.tags.filter(tag => tag[0] === 'type');
    if (tags.length !== 1) return null;
    const [[, category, handle]] = tags;
    if (tags[0].length !== 3 || !categories.has(category) || typeof handle !== 'string' || !handle.length) return null;
    return { category, handle };
}
