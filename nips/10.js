export function threadReferences(note) {
    const refs = note.tags.filter(tag => tag[0] === 'e' && /^[a-f0-9]{64}$/.test(tag[1]));
    const marked = refs.some(tag => tag[3]);
    const root = marked ? refs.find(tag => tag[3] === 'root') : refs[0];
    const parent = marked ? refs.find(tag => tag[3] === 'reply') ?? root : refs.at(-1);
    return { root: root?.[1], parent: parent?.[1] };
}

export * from "../vendor/nostr-tools/nip10.js";
