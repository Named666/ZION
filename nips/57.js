// NIP-57 zap request, receipt, and LNURL discovery helpers.
import { bech32 } from '@scure/base';
import { verifyEvent } from '../nostr-core.mjs';

let requestFetch = globalThis.fetch?.bind(globalThis);
const hex32 = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
export function useFetchImplementation(fetchImplementation) {
    if (typeof fetchImplementation !== 'function') throw new TypeError('Expected fetch implementation');
    requestFetch = fetchImplementation;
}
export async function getZapEndpoint(metadata) {
    if (!metadata || metadata.kind !== 0 || typeof metadata.content !== 'string' || !requestFetch) return null;
    let profile;
    try { profile = JSON.parse(metadata.content); } catch { return null; }
    let endpoint;
    if (typeof profile.lud16 === 'string' && profile.lud16.includes('@')) {
        const [user, domain] = profile.lud16.split('@');
        endpoint = `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`;
    } else if (typeof profile.lud06 === 'string') {
        try {
            const decoded = bech32.decode(profile.lud06, 2000);
            if (decoded.prefix !== 'lnurl') return null;
            endpoint = new TextDecoder().decode(Uint8Array.from(bech32.fromWords(decoded.words)));
        } catch { return null; }
    } else return null;
    try {
        const response = await requestFetch(endpoint);
        if (!response.ok) return null;
        const data = await response.json();
        if (data?.allowsNostr !== true || typeof data.callback !== 'string') return null;
        const callback = new URL(data.callback);
        if (callback.protocol !== 'https:') return null;
        return callback.href;
    } catch { return null; }
}
export function makeZapRequest(params) {
    if (!params || !Number.isSafeInteger(params.amount) || params.amount <= 0 || !Array.isArray(params.relays) || !params.relays.length) throw new TypeError('Invalid zap request');
    const pubkey = 'pubkey' in params ? params.pubkey : params.event?.pubkey;
    if (!hex32(pubkey)) throw new TypeError('Expected zap recipient public key');
    const event = { kind: 9734, created_at: Math.floor(Date.now() / 1000), content: params.comment || '', tags: [['p', pubkey], ['amount', String(params.amount)], ['relays', ...params.relays]] };
    if ('event' in params) {
        const target = params.event;
        if (!hex32(target?.id) || !Number.isSafeInteger(target.kind)) throw new TypeError('Invalid zap target event');
        event.tags.push(['e', target.id]);
        if (target.kind === 0 || target.kind === 3 || target.kind >= 10000 && target.kind < 20000) event.tags.push(['a', `${target.kind}:${target.pubkey}:`]);
        else if (target.kind >= 30000 && target.kind < 40000) {
            const d = target.tags?.find(tag => tag[0] === 'd' && tag[1]);
            if (!d) throw new Error('Addressable zap target requires d tag');
            event.tags.push(['a', `${target.kind}:${target.pubkey}:${d[1]}`]);
        }
        event.tags.push(['k', String(target.kind)]);
    }
    return event;
}
export function validateZapRequest(json) {
    let event;
    try { event = JSON.parse(json); } catch { return 'Invalid zap request JSON.'; }
    if (!event || event.kind !== 9734 || !Array.isArray(event.tags) || typeof event.content !== 'string') return 'Zap request is not a valid Nostr event.';
    if (!verifyEvent(event)) return 'Invalid signature on zap request.';
    const p = event.tags.filter(tag => tag[0] === 'p');
    if (!p.length || !p[0][1]) return "Zap request doesn't have a 'p' tag.";
    if (!hex32(p[0][1])) return "Zap request 'p' tag is not valid hex.";
    if (p.length > 1) return "Zap request has more than one 'p' tag.";
    const e = event.tags.filter(tag => tag[0] === 'e');
    if (e[0]?.[1] && !hex32(e[0][1])) return "Zap request 'e' tag is not valid hex.";
    if (e.length > 1) return "Zap request has more than one 'e' tag.";
    if (!event.tags.some(tag => tag[0] === 'relays' && tag.length > 1)) return "Zap request doesn't have a 'relays' tag.";
    return null;
}
export function makeZapReceipt({ zapRequest, preimage, bolt11, paidAt }) {
    if (!(paidAt instanceof Date) || Number.isNaN(paidAt.getTime()) || typeof bolt11 !== 'string') throw new TypeError('Invalid zap receipt');
    const request = JSON.parse(zapRequest);
    const tags = request.tags.filter(tag => ['e', 'p', 'a'].includes(tag[0])).map(tag => [...tag]);
    tags.push(['P', request.pubkey], ['bolt11', bolt11], ['description', zapRequest]);
    if (preimage) tags.push(['preimage', preimage]);
    return { kind: 9735, created_at: Math.floor(paidAt.getTime() / 1000), content: '', tags };
}
export function getSatoshisAmountFromBolt11(invoice) {
    if (typeof invoice !== 'string' || invoice.length < 50) return 0;
    const hrp = invoice.slice(0, invoice.indexOf('1'));
    if (!hrp.startsWith('lnbc')) return 0;
    const amount = hrp.slice(4);
    const match = /^(\d+)([munp]?)$/.exec(amount);
    if (!match) return 0;
    const satsFactor = { '': 100000000, m: 100000, u: 100, n: 0.1, p: 0.0001 }[match[2]];
    return Math.floor(Number(match[1]) * satsFactor);
}
