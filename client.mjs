// Compatibility entry point for applications that previously awaited connect().
import { NostrDSHT } from './index.js';

export async function connect(url, options) {
    const client = NostrDSHT(url, options);
    if (await client._ensureRelayReady()) return client;
    client.close();
    throw new Error('Relay unavailable');
}
