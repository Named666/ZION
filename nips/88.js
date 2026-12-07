export function pollTemplate(question, options = [], endTime, pollType = 'singlechoice', relays = []) {
    if (typeof question !== 'string' || !Array.isArray(options) || options.length < 2) throw new TypeError('Invalid poll');
    const tags = options.map((option, index) => ['option', String(index), String(option)]);
    if (!['singlechoice', 'multiplechoice'].includes(pollType)) throw new TypeError('Invalid poll type');
    tags.push(['polltype', pollType]);
    for (const relay of relays) tags.push(['relay', relay]);
    if (Number.isSafeInteger(endTime)) tags.push(['endsAt', String(endTime)]);
    return { kind: 1068, created_at: Math.floor(Date.now() / 1000), tags, content: question };
}
export function pollResponseTemplate(pollEventId, optionIds = []) {
    if (!/^[0-9a-f]{64}$/i.test(pollEventId)) throw new TypeError('Expected poll event id');
    return { kind: 1018, created_at: Math.floor(Date.now() / 1000),
        tags: [['e', pollEventId.toLowerCase()], ...optionIds.map(id => ['response', String(id)])], content: '' };
}
