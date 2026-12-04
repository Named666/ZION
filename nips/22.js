const key = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
function address(tag) {
    const [kind, pubkey, ...parts] = (tag[1] || '').split(':');
    if (!/^\d+$/.test(kind) || !key(pubkey)) return undefined;
    return { kind: Number(kind), pubkey, identifier: parts.join(':'), relays: tag[2] ? [tag[2]] : [] };
}
function pointer(tag) {
    const [name, value] = tag;
    if (name === 'e' || name === 'E') return key(value) ? { id: value, relays: tag[2] ? [tag[2]] : [], author: key(tag[3]) ? tag[3] : undefined } : undefined;
    if (name === 'a' || name === 'A') return address(tag);
    if (name === 'i' || name === 'I') return value ? { value, hint: tag[2] } : undefined;
}
const preferred = candidates => [...candidates].reverse().find(ref => ['A', 'a'].includes(ref.name))?.value ||
    [...candidates].reverse().find(ref => ['I', 'i'].includes(ref.name))?.value || [...candidates].reverse().find(ref => ['E', 'e'].includes(ref.name))?.value;
function quote(tag) {
    if (tag[1]?.includes(':')) return address(tag);
    return key(tag[1]) ? { id: tag[1], relays: tag[2] ? [tag[2]] : [], author: key(tag[3]) ? tag[3] : undefined } : undefined;
}
export function parse(event) {
    if (!event || !Array.isArray(event.tags)) throw new TypeError('Expected event tags');
    const result = { root: undefined, rootKind: undefined, reply: undefined, replyKind: undefined, mentions: [], quotes: [], profiles: [] };
    const roots = [], replies = [];
    for (const tag of event.tags) {
        if (!Array.isArray(tag)) continue;
        if (['E', 'A', 'I'].includes(tag[0])) { const value = pointer(tag); if (value) roots.push({ name: tag[0], value }); continue; }
        if (['e', 'a', 'i'].includes(tag[0])) { const value = pointer(tag); if (value) replies.push({ name: tag[0], value }); continue; }
        if (tag[0] === 'K') result.rootKind = Number.parseInt(tag[1], 10);
        else if (tag[0] === 'k') result.replyKind = Number.parseInt(tag[1], 10);
        else if (tag[0] === 'q') { const value = quote(tag); if (value) result.quotes.push(value); }
        else if (['P', 'p'].includes(tag[0]) && key(tag[1])) result.profiles.push({ pubkey: tag[1], relays: tag[2] ? [tag[2]] : [] });
    }
    result.root = preferred(roots); result.reply = preferred(replies);
    for (const ref of [result.root, result.reply, ...result.quotes]) {
        if (!ref || !ref.id || !ref.author) continue;
        const profile = result.profiles.find(item => item.pubkey === ref.author);
        if (profile) ref.relays = [...new Set([...(ref.relays || []), ...profile.relays])];
    }
    return result;
}
