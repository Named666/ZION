// utils.js
import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';

export function toBase64Url(str) {
    return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str) {
    str = str.replace(/-/g, '+').replace(/_/g, '/');
    while (str.length % 4) str += '=';
    return atob(str);
}

export function toBuffer(val) {
    if (typeof val === "string") {
        if (/^[0-9a-fA-F]+$/.test(val) && val.length % 2 === 0) {
            // hex
            return Uint8Array.from(val.match(/.{1,2}/g).map(x => parseInt(x, 16)));
        } else if (/^[A-Za-z0-9\-_]+$/.test(val)) {
            // base64url
            return Uint8Array.from(atob(val.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
        } else {
            // utf-8
            return Uint8Array.from(val.split('').map(c => c.charCodeAt(0)));
        }
    }
    return val;
}

// secp256k1 curve order as BigInt
const SECP256K1_ORDER = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');

export function chordDistance(a, b) {
    const bufA = (a instanceof Uint8Array) ? a : toBuffer(a);
    const bufB = (b instanceof Uint8Array) ? b : toBuffer(b);
    // Pad to 32 bytes
    const arrA = new Uint8Array(32);
    const arrB = new Uint8Array(32);
    arrA.set(bufA, 32 - bufA.length);
    arrB.set(bufB, 32 - bufB.length);
    // Convert to BigInt
    let bigA = BigInt(0);
    let bigB = BigInt(0);
    for (let i = 0; i < 32; i++) {
        bigA = (bigA << BigInt(8)) + BigInt(arrA[i]);
        bigB = (bigB << BigInt(8)) + BigInt(arrB[i]);
    }
    // Distance in the field
    let dist = (bigA >= bigB) ? (bigA - bigB) : (SECP256K1_ORDER - (bigB - bigA));
    return dist;
}

// Helper: full bdecode (for .torrent metadata, supports nested dicts, lists, ints, and byte strings)
export function bdecode(buf) {
  let i = 0;
  const textDecoder = new TextDecoder();
  function parse() {
    if (buf[i] === 0x64) { // 'd'
      i++;
      const obj = {};
      while (buf[i] !== 0x65) {
        const key = parse();
        obj[key] = parse();
      }
      i++;
      return obj;
    } else if (buf[i] === 0x6C) { // 'l'
      i++;
      const arr = [];
      while (buf[i] !== 0x65) arr.push(parse());
      i++;
      return arr;
    } else if (buf[i] === 0x69) { // 'i'
      i++;
      let end = buf.indexOf(0x65, i);
      if (end === -1) throw new Error('bdecode: unterminated int at ' + i);
      const num = parseInt(textDecoder.decode(buf.slice(i, end)), 10);
      i = end + 1;
      return num;
    } else if (buf[i] >= 0x30 && buf[i] <= 0x39) { // '0'-'9'
      let colon = buf.indexOf(0x3A, i);
      if (colon === -1) throw new Error('bdecode: unterminated string length at ' + i);
      const len = parseInt(textDecoder.decode(buf.slice(i, colon)), 10);
      i = colon + 1;
      const strBytes = buf.slice(i, i + len);
      i += len;
      // Try to decode as UTF-8, fallback to bytes if not valid
      try {
        return textDecoder.decode(strBytes);
      } catch {
        return strBytes;
      }
    }
    throw new Error('bdecode: unknown type at ' + i);
  }
  const result = parse();
  if (i !== buf.length) throw new Error('bdecode: trailing data at ' + i);
  return result;
}

export function bencode(data) {
  if (typeof data === 'number') {
    if (!Number.isInteger(data)) throw new Error('Bencode only supports integers');
    if (!Number.isFinite(data)) throw new Error('Bencode does not support Infinity or NaN');
    return new TextEncoder().encode(`i${data}e`);
  }
  if (typeof data === 'string') {
    const str = new TextEncoder().encode(data);
    return concatUint8Arrays([
      new TextEncoder().encode(`${str.length}:`),
      str
    ]);
  }
  if (data instanceof Uint8Array) {
    return concatUint8Arrays([
      new TextEncoder().encode(`${data.length}:`),
      data
    ]);
  }
  if (Array.isArray(data)) {
    const items = data.map(bencode);
    return concatUint8Arrays([
      new TextEncoder().encode('l'),
      ...items,
      new TextEncoder().encode('e')
    ]);
  }
  if (typeof data === 'object' && data !== null) {
    // Sort keys by their UTF-8 byte encoding
    const keys = Object.keys(data).sort((a, b) => {
      const aBytes = new TextEncoder().encode(a);
      const bBytes = new TextEncoder().encode(b);
      for (let i = 0; i < Math.min(aBytes.length, bBytes.length); i++) {
        if (aBytes[i] !== bBytes[i]) return aBytes[i] - bBytes[i];
      }
      return aBytes.length - bBytes.length;
    });
    const items = [];
    for (const k of keys) {
      items.push(bencode(k));
      items.push(bencode(data[k]));
    }
    return concatUint8Arrays([
      new TextEncoder().encode('d'),
      ...items,
      new TextEncoder().encode('e')
    ]);
  }
  if (data === null || data === undefined) {
    throw new Error('Bencode does not support null or undefined');
  }
  throw new Error('Unsupported type in bencode');
}

// Helper to concatenate Uint8Arrays
function concatUint8Arrays(arrays) {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

// Minimal custom EventEmitter
export class EventEmitter {
    constructor() {
        this._events = {};
    }
    on(event, listener) {
        if (!this._events[event]) this._events[event] = [];
        this._events[event].push(listener);
        return this;
    }
    off(event, listener) {
        if (!this._events[event]) return this;
        this._events[event] = this._events[event].filter(l => l !== listener);
        return this;
    }
    emit(event, ...args) {
        if (!this._events[event]) return false;
        for (const listener of this._events[event]) {
            try { listener(...args); } catch (e) { setTimeout(() => { throw e; }); }
        }
        return true;
    }
    once(event, listener) {
        const wrapper = (...args) => {
            this.off(event, wrapper);
            listener(...args);
        };
        this.on(event, wrapper);
        return this;
    }
}

// Display DHT node info
export function toHex(arr) {
    if (!arr) return '';
    if (typeof arr === 'string') return arr;
    if (arr instanceof Uint8Array || Array.isArray(arr)) {
        return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    // Handle objects with only numeric keys (array-like)
    if (typeof arr === 'object' && arr !== null) {
        // Check if all keys are numeric and values are numbers
        const keys = Object.keys(arr);
        if (keys.length && keys.every(k => !isNaN(k)) && keys.every(k => typeof arr[k] === 'number')) {
            // Convert to array in key order
            const ordered = keys.map(k => arr[k]);
            return ordered.map(b => b.toString(16).padStart(2, '0')).join('');
        }
    }
    if (arr && arr.toString) return arr.toString('hex');
    return String(arr);
}

export function fromHex(hex) {
    if (!hex) return new Uint8Array();
    if (typeof hex === 'string') {
        if (/^[0-9a-fA-F]+$/.test(hex)) {
            // Valid hex string
            const arr = new Uint8Array(hex.length / 2);
            for (let i = 0; i < hex.length; i += 2) {
                arr[i / 2] = parseInt(hex.slice(i, i + 2), 16);
            }
            return arr;
        } else {
            throw new Error('Invalid hex string');
        }
    }
    if (hex instanceof Uint8Array || Array.isArray(hex)) return new Uint8Array(hex);
    throw new Error('Unsupported type for fromHex');
}

export function toMnemonic(seed) {
  // seed will be a Uint8Array
  const mnemonic = bip39.entropyToMnemonic(seed, wordlist);
  return mnemonic;
}

export function fromMnemonic(mnemonic) {
  const seed = bip39.mnemonicToEntropy(mnemonic, wordlist);
  return seed;
}

export function isMnemonic(candidate_string) {
  return bip39.validateMnemonic(candidate_string, wordlist);
}

export function devlog(...args) {
  if (typeof window !== 'undefined' && window.devlogEnabled) {
      console.log(...args);
  }
}

// Parse a bencoded value from the start of the buffer and return both value and bytes consumed.
// Useful for messages that append binary payload after a bencoded dictionary.
export function bdecodePrefix(buf, start = 0) {
  let i = start >>> 0;
  const textDecoder = new TextDecoder();
  function parse() {
    if (buf[i] === 0x64) { // 'd'
      i++;
      const obj = {};
      while (buf[i] !== 0x65) {
        const key = parse();
        obj[key] = parse();
      }
      i++;
      return obj;
    } else if (buf[i] === 0x6C) { // 'l'
      i++;
      const arr = [];
      while (buf[i] !== 0x65) arr.push(parse());
      i++;
      return arr;
    } else if (buf[i] === 0x69) { // 'i'
      i++;
      let end = buf.indexOf(0x65, i);
      if (end === -1) throw new Error('bdecodePrefix: unterminated int at ' + i);
      const num = parseInt(textDecoder.decode(buf.slice(i, end)), 10);
      i = end + 1;
      return num;
    } else if (buf[i] >= 0x30 && buf[i] <= 0x39) { // '0'-'9'
      let colon = buf.indexOf(0x3A, i);
      if (colon === -1) throw new Error('bdecodePrefix: unterminated string length at ' + i);
      const len = parseInt(textDecoder.decode(buf.slice(i, colon)), 10);
      i = colon + 1;
      const strBytes = buf.slice(i, i + len);
      i += len;
      try {
        return textDecoder.decode(strBytes);
      } catch {
        return strBytes;
      }
    }
    throw new Error('bdecodePrefix: unknown type at ' + i);
  }
  const value = parse();
  return { value, lengthConsumed: i - start };
}