// NIP-06 BIP-39 mnemonic accounts at m/44'/1237'/<account>'/0/0.
import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const accountNode = (words, passphrase = '', accountIndex = 0) => {
    if (!validateMnemonic(words, wordlist)) throw new Error('Invalid BIP-39 mnemonic');
    if (!Number.isInteger(accountIndex) || accountIndex < 0) throw new RangeError('Invalid Nostr account index');
    return HDKey.fromMasterSeed(mnemonicToSeedSync(words, passphrase)).derive(`m/44'/1237'/${accountIndex}'`);
};
const publicKey = node => {
    if (!node.publicKey) throw new Error('Unable to derive public key');
    return bytesToHex(node.publicKey.subarray(1));
};
export function privateKeyFromSeedWords(words, passphrase, accountIndex = 0) {
    const key = accountNode(words, passphrase, accountIndex).deriveChild(0).deriveChild(0).privateKey;
    if (!key) throw new Error('Unable to derive private key');
    return key;
}
export function accountFromSeedWords(words, passphrase, accountIndex = 0) {
    const node = accountNode(words, passphrase, accountIndex).deriveChild(0).deriveChild(0);
    if (!node.privateKey) throw new Error('Unable to derive private key');
    return { privateKey: node.privateKey, publicKey: publicKey(node) };
}
export function extendedKeysFromSeedWords(words, passphrase, accountIndex = 0) {
    const node = accountNode(words, passphrase, accountIndex);
    return { privateExtendedKey: node.privateExtendedKey, publicExtendedKey: node.publicExtendedKey };
}
export function accountFromExtendedKey(value, accountIndex = 0) {
    if (typeof value !== 'string' || !Number.isInteger(accountIndex) || accountIndex < 0) throw new TypeError('Invalid extended key or account index');
    const node = HDKey.fromExtendedKey(value).deriveChild(0).deriveChild(accountIndex);
    const result = { publicKey: publicKey(node) };
    if (value.startsWith('xprv')) {
        if (!node.privateKey) throw new Error('Unable to derive private key');
        result.privateKey = node.privateKey;
    }
    return result;
}
export function generateSeedWords() { return generateMnemonic(wordlist); }
export function validateWords(words) { return typeof words === 'string' && validateMnemonic(words, wordlist); }
