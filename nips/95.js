export const NIP_STATUS = 'not-present-in-current-nips-repository';
export function dataChunkTemplate() {
    throw new Error('NIP-95 is not published in the current nostr-protocol/nips repository');
}
export function readDataChunk() { return null; }
