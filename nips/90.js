export function isJobRequestKind(kind) { return Number.isInteger(kind) && kind >= 5000 && kind < 6000; }
export function isJobResultKind(kind) { return Number.isInteger(kind) && kind >= 6000 && kind < 7000; }
export function jobRequest(kind, input = [], options = {}) {
    if (!isJobRequestKind(kind)) throw new TypeError('Invalid job request kind');
    if (!Array.isArray(input)) throw new TypeError('Expected job input');
    const tags = input.map(value => {
        if (Array.isArray(value)) return ['i', ...value.map(item => String(item))];
        return ['i', String(value), 'text'];
    });
    if (options.output) tags.push(['output', String(options.output)]);
    for (const param of options.params || []) {
        if (Array.isArray(param) && param.length >= 2) tags.push(['param', String(param[0]), String(param[1])]);
    }
    if (Number.isFinite(options.bid)) tags.push(['bid', String(options.bid)]);
    for (const relay of options.relays || []) tags.push(['relays', relay]);
    for (const pubkey of options.providers || []) tags.push(['p', pubkey]);
    if (options.encrypted) tags.push(['encrypted']);
    return { kind, created_at: Math.floor(Date.now() / 1000),
        tags,
        content: '' };
}
export function jobResult(request, output, options = {}) {
    if (!request || !isJobRequestKind(request.kind)) throw new TypeError('Invalid job request');
    return { kind: request.kind + 1000, created_at: Math.floor(Date.now() / 1000),
        tags: [['request', JSON.stringify(request)],
            ...(options.eventId ? [['e', options.eventId, options.relay || '', 'reply']] : []),
            ...(options.customerPubkey ? [['p', options.customerPubkey]] : []),
            ...(options.inputs || []).map(input => Array.isArray(input) ? ['i', ...input] : ['i', String(input)]),
            ...(Number.isFinite(options.amount) ? [['amount', String(options.amount), options.invoice || '']] : []),
            ...(options.encrypted ? [['encrypted']] : [])],
        content: String(output) };
}
