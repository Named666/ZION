import { EventEmitter } from 'events';
import { File } from './file.js';

export class Package extends EventEmitter {
    /**
     * @param {string} identifier - The unique identifier for the package (infoHash).
     * @param {ZION} client - The ZION instance to use for networking.
     * @param {object} opts - Options for the package.
     */
    constructor(identifier, client, opts) {
        super();
        this.identifier = identifier;
        this.client = client;
        this.infoHash = opts.infoHash;
        this.magnet = opts.magnet;
        this.trackers = opts.trackers || [];
        this.raw = opts.meta.raw; // Bencoded metadata
        this.parsed = opts.meta.parsed; // Parsed metadata

        // Info dictionary
        const info = opts.meta.parsed.info;
        this.name = info.name || 'Unnamed Package';
        this.private = !!info.private;
        this.pieceLength = info['piece length'];
        this.pieces = info.pieces; // Uint8Array of concatenated SHA-256 hashes

        // Files
        this.files = [];
        this.length = 0;

        if (info.files) {
            // Multi-file package
            let offset = 0;
            for (const fileInfo of info.files) {
                const file = new File(fileInfo, this);
                file.offset = offset;
                this.files.push(file);
                offset += fileInfo.length;
            }
            this.length = offset;
        } else if (info.length) {
            // Single file package
            const fileInfo = { path: [info.name], length: info.length };
            const file = new File(fileInfo, this);
            file.offset = 0;
            this.files.push(file);
            this.length = info.length;
        }

        // For compatibility with browserServer
        this.fileList = this.files.map(f => ({
            name: f.name,
            path: f.getPath(),
            length: f.length,
            offset: f.offset
        }));
    }

    /**
     * Get a file by path
     * @param {string} path - File path
     * @returns {File|null}
     */
    getFile(path) {
        return this.files.find(f => f.getPath() === path) || null;
    }

    /**
     * Get all files
     * @returns {File[]}
     */
    getFiles() {
        return this.files;
    }

    /**
     * Get total length
     * @returns {number}
     */
    getLength() {
        return this.length;
    }

    /**
     * Get piece count
     * @returns {number}
     */
    getPieceCount() {
        return Math.ceil(this.length / this.pieceLength);
    }

    /**
     * Placeholder for future methods
     */
    // TODO: Add methods for downloading, verifying pieces, etc.
}