import { bech32 } from '@scure/base';

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
function encode(prefix, value) {
    if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('Expected a 32-byte hex key');
    const bytes = Uint8Array.from(value.match(/../g), v => parseInt(v, 16));
    return bech32.encode(prefix, bech32.toWords(bytes));
}
export const nip19 = {
    npubEncode: value => encode('npub', value),
    nsecEncode: value => encode('nsec', value),
    noteEncode: value => encode('note', value),
    decode(value) {
        const { prefix, words } = bech32.decode(value, 5000);
        if (!['npub', 'nsec', 'note'].includes(prefix)) throw new Error('Unsupported NIP-19 type');
        const bytes = Uint8Array.from(bech32.fromWords(words));
        if (bytes.length !== 32) throw new Error('Expected a 32-byte identifier');
        return { type: prefix, data: prefix === 'nsec' ? bytes : hex(bytes) };
    }
};
