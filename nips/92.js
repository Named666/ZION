export function mediaAttachments(event) {
    const attachments = [];
    for (const [tag, ...entries] of event.tags) {
        if (tag !== 'imeta') continue;
        const fields = new Map();
        for (const entry of entries) {
            const split = entry.indexOf(' ');
            if (split <= 0 || split === entry.length - 1) continue;
            const key = entry.slice(0, split);
            if (!fields.has(key)) fields.set(key, []);
            fields.get(key).push(entry.slice(split + 1));
        }
        if (fields.get('url')?.length === 1 && fields.size > 1) attachments.push(fields);
    }
    return attachments;
}
