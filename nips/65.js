// Pass a verified kind 10002 event selected for the intended author.
export function readRelayList(event) {
    if (event?.kind !== 10002 || !Array.isArray(event.tags)) {
        throw new TypeError('Expected a kind 10002 relay list');
    }
    const read = new Set();
    const write = new Set();
    for (const tag of event.tags) {
        if (!Array.isArray(tag)) continue;
        const [name, url, mode] = tag;
        if (name !== 'r' || typeof url !== 'string') continue;
        let parsed;
        try { parsed = new URL(url); } catch { continue; }
        if (!['ws:', 'wss:'].includes(parsed.protocol)) continue;
        if (mode === undefined || mode === 'read') read.add(url);
        if (mode === undefined || mode === 'write') write.add(url);
    }
    return { read: [...read], write: [...write] };
}
