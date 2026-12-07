export function tradeTemplate({ d, type, currency, bitcoinAmount = '0', fiatAmount,
    status = 'pending', paymentMethods = [], extraTags = [] }) {
    if (!d || !['buy', 'sell'].includes(type) || !currency || !status) throw new TypeError('Invalid P2P trade');
    const tags = [['d', d], ['k', type], ['f', currency], ['s', status],
        ['amt', String(bitcoinAmount)], ['fa', String(fiatAmount)],
        ['pm', ...paymentMethods.map(method => String(method))],
        ['z', 'order'], ...extraTags.map(tag => [...tag])];
    return { kind: 38383, created_at: Math.floor(Date.now() / 1000), tags, content: '' };
}
export function parseTrade(event) {
    if (event?.kind !== 38383) return null;
    const tag = name => event.tags?.find(item => item[0] === name)?.[1];
    const pm = event.tags?.find(item => item[0] === 'pm');
    return { d: tag('d'), type: tag('k'), currency: tag('f'), status: tag('s'),
        bitcoinAmount: tag('amt'), fiatAmount: tag('fa'),
        paymentMethods: pm ? pm.slice(1) : [],
        expiresAt: tag('expires_at'), expiration: tag('expiration'),
        platform: tag('y'), document: tag('z') };
}
