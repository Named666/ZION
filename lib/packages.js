import { EventEmitter } from 'events';


export class Package extends EventEmitter {
    /**
     * @param {string} id - The unique identifier for the package.
     * @param {ZION} client - The ZION instance to use for networking.
     * @param {object} opts - Options for the package.
     */
    constructor(identifier, client, opts) {
        super();
        this.identifier = identifier;
        this.client = client;
        this.name = opts.meta.info.name || 'Unnamed Package';
        this.magnet = opts.magnet;
        this.pieces = opts.meta.info.pieces; // Uint8Array of concatenated SHA-256 hashes
    }
}