// NIP-45 COUNT filters and HyperLogLog helpers for relay-side estimates.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const REGISTERS = 256;
const isHex32 = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
export function getCountManyFilter(target, directive) {
    const definitions = {
        reactions: ['#e', [7]], reposts: ['#e', [6]], quotes: ['#q', [1, 1111]],
        replies: ['#e', [1]], comments: ['#E', [1111]], followers: ['#p', [3]]
    };
    const def = definitions[directive];
    if (!def) throw new TypeError('Unknown NIP-45 count directive');
    return { [def[0]]: [target], kinds: def[1] };
}
export function newHll() { return new Uint8Array(REGISTERS); }
export function hllDecode(value) {
    if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${REGISTERS * 2}}$`).test(value)) return undefined;
    return Uint8Array.from({ length: REGISTERS }, (_, i) => Number.parseInt(value.slice(i * 2, i * 2 + 2), 16));
}
export function hllEncode(registers) {
    if (!(registers instanceof Uint8Array) || registers.length !== REGISTERS) throw new RangeError('Expected 256 HLL registers');
    return bytesToHex(registers);
}
export function computeOffset(value) {
    if (typeof value !== 'string' || !value.length) throw new TypeError('Expected a filter tag value');
    let id = value;
    if (!isHex32(id)) {
        const components = value.split(':');
        id = components.length === 3 && isHex32(components[1]) ? components[1] : bytesToHex(sha256(new TextEncoder().encode(value)));
    }
    return Number.parseInt(id[32], 16) + 8;
}
export function getFilterFirstTagValue(filter) {
    for (const [key, values] of Object.entries(filter)) if (key.startsWith('#') && Array.isArray(values) && typeof values[0] === 'string') return values[0];
}
export function feedPubkey(registers, pubkey, offset) {
    if (!isHex32(pubkey) || !Number.isInteger(offset) || offset < 0 || offset > 24) throw new TypeError('Invalid HLL key or offset');
    registers = registers.length === 0 ? newHll() : registers;
    if (!(registers instanceof Uint8Array) || registers.length !== REGISTERS) throw new RangeError('Expected 256 HLL registers');
    const bytes = Uint8Array.from(pubkey.match(/../g), pair => Number.parseInt(pair, 16));
    const index = bytes[offset];
    let rank = 1;
    for (let i = offset + 1; i < offset + 8 && rank < 64; i++) {
        const byte = bytes[i];
        if (byte === 0) { rank += 8; continue; }
        rank += Math.clz32(byte) - 24;
        break;
    }
    if (rank > registers[index]) registers[index] = rank;
    return registers;
}
export function feedEvent(registers, event, offset) { return feedPubkey(registers, event.pubkey, offset); }
export function mergeHll(target, source) {
    target = target.length === 0 ? newHll() : target;
    if (target.length !== REGISTERS || source.length !== REGISTERS) throw new RangeError('Expected 256 HLL registers');
    for (let i = 0; i < REGISTERS; i++) if (source[i] > target[i]) target[i] = source[i];
    return target;
}
export function estimateCount(registers) {
    if (registers.length === 0) return 0;
    if (registers.length !== REGISTERS) throw new RangeError('Expected 256 HLL registers');
    let inverseSum = 0, zeroes = 0;
    for (const rank of registers) { inverseSum += 2 ** -rank; if (rank === 0) zeroes++; }
    const linear = zeroes ? REGISTERS * Math.log(REGISTERS / zeroes) : Infinity;
    const estimate = 0.7182725932495458 * REGISTERS * REGISTERS / inverseSum;
    if (zeroes && linear <= 220) return Math.floor(linear);
    if (estimate <= REGISTERS * 3 && zeroes) return Math.floor(linear);
    return Math.floor(estimate);
}
