export function parseOkMessage(message) {
    if (!Array.isArray(message) || message[0] !== 'OK') return null;
    return { eventId: message[1], accepted: message[2] === true, message: message[3] || '' };
}
export function isOkPrefixMessage(message) { return parseOkMessage(message) !== null; }
