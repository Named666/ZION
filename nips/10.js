export function threadReferences(note) {
    const refs = note.tags.filter(tag => tag[0] === 'e' && /^[a-f0-9]{64}$/.test(tag[1]));
    const marked = refs.some(tag => tag[3]);
    const root = marked ? refs.find(tag => tag[3] === 'root') : refs[0];
    const parent = marked ? refs.find(tag => tag[3] === 'reply') ?? root : refs.at(-1);
    return { root: root?.[1], parent: parent?.[1] };
}

const isKey = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);

export function parse(event) {
    if (!event || !Array.isArray(event.tags)) throw new TypeError('Expected event with tags');
    const result = { reply: undefined, root: undefined, mentions: [], profiles: [], quotes: [] };
    let legacyParent;
    let legacyRoot;
    for (let i = event.tags.length - 1; i >= 0; i--) {
        const tag = event.tags[i];
        if (!Array.isArray(tag)) continue;
        if (tag[0] === 'p' && isKey(tag[1])) result.profiles.push({ pubkey: tag[1], relays: tag[2] ? [tag[2]] : [] });
        if (tag[0] === 'q' && isKey(tag[1])) result.quotes.push({ id: tag[1], relays: tag[2] ? [tag[2]] : [] });
        if (tag[0] !== 'e' || !isKey(tag[1])) continue;
        const ref = { id: tag[1], relays: tag[2] ? [tag[2]] : [], author: isKey(tag[4]) ? tag[4] : undefined };
        if (tag[3] === 'root') result.root = ref;
        else if (tag[3] === 'reply') result.reply = ref;
        else if (tag[3] === 'mention') result.mentions.push(ref);
        else if (!legacyParent) legacyParent = ref;
        else legacyRoot = ref;
        if (!["root", "reply", "mention"].includes(tag[3])) result.mentions.push(ref);
    }
    result.root ??= legacyRoot ?? legacyParent ?? result.reply;
    result.reply ??= legacyParent ?? result.root;
    result.mentions = result.mentions.filter(ref => ref !== result.reply && ref !== result.root);
    for (const ref of [...result.mentions, result.reply, result.root]) {
        if (!ref?.author) continue;
        const profile = result.profiles.find(item => item.pubkey === ref.author);
        if (profile) ref.relays = [...new Set([...ref.relays, ...profile.relays])];
    }
    return result;
}
