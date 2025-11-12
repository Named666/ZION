// zion.js

import { EventEmitter } from 'events';
import { createPackage, parseMagnet } from "./lib/magnet.js";
import { fromMnemonic, toMnemonic, isMnemonic, fromHex, toHex } from './utils.js';
import * as secp from '@noble/secp256k1';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { DHT } from './lib/dht.js';

if (!secp.utils || !secp.utils.sha256) {
    // direct sha256 function used by noble
    secp.utils.sha256 = sha256;
    // provide a simple hmac wrapper expected by some noble internals
    secp.utils.hmacSha256Sync = (key, ...msgs) => {
        const msg = msgs.length === 1 ? msgs[0] : Uint8Array.from(msgs.reduce((acc, m) => acc.concat(Array.from(m)), []));
        return hmac(sha256, key)(msg);
    };
}

export class ZION extends EventEmitter {

    /**
     * @param {Uint8Array|string} [opts.privateKey] - Optional 32-byte or mnemonic seed
     * @param {string[]} [opts.gateways] - Optional WebSocket tracker URLs
     */
    constructor (opts = {}) {
        super();

        // ------ Identity ------
        this.privateKey = opts.privateKey || this._generatePrivateKey();
        this.mnemonic = toMnemonic(this.privateKey);
        this.publicKey = this._derivePublicKey(this.privateKey);
        this.id = this._derivepeerId(this.publicKey);
        this.idBuffer = this.publicKey.slice(0, 33);

        // Secure signing function (encapsulates private key)
        // Explicitly hash messages with sha256 and normalize signature/public key formats
        this.signFunction = async (message) => {
            const msgBytes = (message instanceof Uint8Array) ? message : new TextEncoder().encode(String(message));
            const hash = sha256(msgBytes);
            const sig = await secp.signAsync(hash, this.privateKey);
            return sig;
        };

        this.verifyFunction = async (message, signature, publicKey) => {
            const msgBytes = (message instanceof Uint8Array) ? message : new TextEncoder().encode(String(message));
            const hash = sha256(msgBytes);
            const sigArr = (signature instanceof Uint8Array) ? signature : new Uint8Array(signature);
            const sig64 = (sigArr.length > 64) ? sigArr.slice(0, 64) : sigArr;
            const pub = (publicKey instanceof Uint8Array) ? publicKey : new Uint8Array(publicKey);
            return secp.verifyAsync(sig64, hash, pub);
        };

        // ------ Networking ------
        this.dht = new DHT(this.id, null, () => {
            // DHT is ready
        }, {
            gateways: opts.gateways,
            reconnectInterval: opts.reconnectInterval,
            signFunction: this.signFunction,  // Pass signing function (not private key)
            verifyFunction: this.verifyFunction, // Pass verification function
            publicKey: this.publicKey,        // Public key is safe to pass
            wrtcCallbacks: {
                onDataChannel: (id, dc) => {
                    // Handle new data channel
                },
                onStateChange: (id, state) => {
                    // Handle state changes
                }
            }
        });
        if (opts.gateways && opts.gateways.length > 0) {
            this.dht.connectToGateway();
        }

        // ----- Package Management -----
        this.packages = new Map();

    }

    seed(files, opts = {}, onProgress) {
        // Create the package
        createPackage(files, opts, onProgress).then(pkg => {
            // Announce the new package to the DHT via sxrpc
            this.dht.announce({ from: this.id, eid: pkg.infoHash });
        });
    }

    fetch(magnet, onProgress) {
        const info_hash = parseMagnet(magnet);

        this.dht.announce({ from: this.id, eid: info_hash }, (err, res) => {
            if (err) {
                console.error('Error announcing to DHT:', err);
                return;
            }
            // Start fetching the package
        });

        // For simplicity, we create a dummy package object here
        const pkg = {
            infoHash: info_hash,
            files: [], // This would be populated as files are fetched
        };
        this.packages.set(info_hash, pkg);
    }

    peer(peerId) {
        this.dht.find_peer(peerId);
    }

    _generatePrivateKey() {
        this.privateKey = crypto.getRandomValues(new Uint8Array(32));
        this.mnemonic = toMnemonic(this.privateKey);
        return this.privateKey;
    }

    _derivePublicKey(privateKey) {
        // ensure compressed (33 bytes) public key for consistent transport/verification
        // noble-secp256k1: getPublicKey(privateKey, isCompressed = true)
        try {
            this.publicKey = secp.getPublicKey(privateKey, true);
        } catch (e) {
            // fallback if library signature differs
            this.publicKey = secp.getPublicKey(privateKey);
        }
        return this.publicKey;
    }

    _derivepeerId(publicKey) {
        this.idBuffer = publicKey.slice(0, 33);
        this.id = toHex(this.idBuffer);
        return this.id;
    }

}