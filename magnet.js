import { sha256 as digestSha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { bencode, blobChunks } from 'zion/utils.js';

// Parse native SHA-256 and conventional BitTorrent v1 identities.
export function parseMagnet(magnetUrl) {
  if (typeof magnetUrl !== 'string') return null;
  try {
    const url = new URL(magnetUrl);
    if (url.protocol !== 'magnet:') return null;
    const match = /^urn:(?:256ih|btih):([a-f0-9]{64})$/i.exec(url.searchParams.get('xt') || '');
    if (match) return match[1].toLowerCase();
    const legacy = /^urn:btih:([a-f0-9]{40}|[a-z2-7]{32})$/i.exec(url.searchParams.get('xt') || '');
    if (!legacy) return null;
    if (legacy[1].length === 40) return legacy[1].toLowerCase();
    let acc = 0, bits = 0, out = '';
    for (const char of legacy[1].toUpperCase()) {
      acc = (acc << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
      bits += 5;
      if (bits >= 8) { bits -= 8; out += ((acc >>> bits) & 255).toString(16).padStart(2, '0'); }
    }
    return out;
  } catch { return null; }
}


// NIP-NT still uses a SHA-256 xt. Only the optional WebSocket trackers and
// publisher hint affect discovery. Never forward credentials or local endpoints.
export function publicRelay(value) {
  if (typeof value !== 'string' || value.length > 512) return null;
  try {
    const url = new URL(value);
    if (!['wss:', 'ws:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const host = url.hostname.replace(/\.$/, '');
    if (/^(?:localhost|0\.|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[(?:::|f[cd]|fe[89ab]))/i.test(host)
        || /\.(?:localhost|local|internal|lan)$/i.test(host)) return null;
    return url.href.replace(/\/$/, '');
  } catch { return null; }
}

export function relayHints(values) {
  const urls = new Set();
  for (const value of values) {
    const url = publicRelay(value);
    if (url) urls.add(url);
    if (urls.size === 4) break;
  }
  return [...urls];
}

export function parseTorrentMagnet(input) {
  if (input?.kind === 2003 && Array.isArray(input.tags)) {
    const hashes = input.tags.filter(t => t[0] === 'x');
    if (hashes.length !== 1 || !/^[a-f0-9]{40}$/i.test(hashes[0][1])) return null;
    return { hash: hashes[0][1].toLowerCase(), format: 'bittorrent-v1', relays: [],
      trackers: input.tags.filter(t => t[0] === 'tracker' && typeof t[1] === 'string').map(t => t[1]) };
  }
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (/^[0-9a-f]{64}$/i.test(value)) return { hash: value.toLowerCase(), relays: [] };
  const hash = parseMagnet(value);
  if (!hash) return null;
  const params = new URL(value).searchParams;
  if (hash.length === 40) return { hash, format: 'bittorrent-v1', relays: [], trackers: params.getAll('tr') };
  const key = params.get('pubkey');
  return {
    hash, relays: relayHints([...params.getAll('tr'), ...params.getAll('relay')]),
    author: /^[0-9a-f]{64}$/i.test(key || '') ? key.toLowerCase() : undefined
  };
}

export function torrentMagnet(hash, { name, author, relays = [] } = {}) {
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw new TypeError('Expected a SHA-256 infohash');
  let link = 'magnet:?xt=urn:256ih:' + hash.toLowerCase();
  if (name && name !== hash) link += '&dn=' + encodeURIComponent(name);
  for (const url of relayHints(relays)) link += '&tr=' + encodeURIComponent(url);
  if (/^[0-9a-f]{64}$/i.test(author || '')) link += '&pubkey=' + author.toLowerCase();
  return link;
}

// A torrent ID commits to its canonical info dictionary, including piece digests.
export function computeTorrentInfoHash(info) {
  return bytesToHex(digestSha256(bencode(info)));
}

// join async iterators
async function* join (streams) {
  for (let it of streams) {
    for await (const chunk of it) yield chunk;
  }
}

// ZION piece digests are 32-byte SHA-256 values.
export async function sha256(buf) {
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return new Uint8Array(hash);
}

// chunk and hash
async function buildPieces(files, pieceLength, onProgress) {
  let total = files.reduce((sum,f)=>sum+f.size, 0);
  let soFar=0, pieceBuffers = [], buffer=[];
  let rem = 0;
  for (const file of files) {
    for await (const value of blobChunks(file)) {
      buffer.push(value);
      rem += value.length;
      while (rem >= pieceLength) {
        const toHash = new Uint8Array(pieceLength);
        let offset=0;
        while (offset < pieceLength) {
          const chunk = buffer[0];
          const take = Math.min(chunk.length, pieceLength-offset);
          toHash.set(chunk.subarray(0,take), offset);
          if (take < chunk.length) buffer[0] = chunk.subarray(take);
          else buffer.shift();
          offset += take;
        }
        const hash = await sha256(toHash);
        pieceBuffers.push(hash);
        rem -= pieceLength;
      }
      soFar += value.length;
      onProgress && onProgress(soFar, total);
    }
  }
  if (rem > 0) {
    const leftover = new Uint8Array(rem);
    let off=0;
    for (const chunk of buffer) {
      leftover.set(chunk, off);
      off += chunk.length;
    }
    const h = await sha256(leftover);
    pieceBuffers.push(h);
  }
  return { pieces: pieceBuffers, length: total };
}

// main create torrent function
export async function createTorrent(files, opts = {}, onProgress) {
  opts = {...opts};
  const name = opts.name || (files.length === 1 ? files[0].name : `File - ${Date.now()}`);
  const info = {};
  info.name = name;
  if (opts.private) info.private = 1;
  if (files.length === 1) info.length = files[0].size;
  else info.files = files.map(f => ({ path: [f.webkitRelativePath || f.name], length: f.size }));
  // Set a default piece length of 16 KiB
  const DEFAULT_PIECE_LENGTH = 16384; // 16 KiB
  const pieceLength = opts.pieceLength || DEFAULT_PIECE_LENGTH;
  info['piece length'] = pieceLength;

  const { pieces, length } = await buildPieces(files, pieceLength, onProgress);
  // Store pieces as a single concatenated byte string of 32-byte SHA-256 hashes
  const piecesConcat = new Uint8Array(pieces.length * 32);
  for (let i = 0; i < pieces.length; i++) {
    piecesConcat.set(pieces[i], i * 32);
  }
  info.pieces = piecesConcat;

  const meta = {
    info,
    'created': opts.creationDate ? Math.floor(opts.creationDate/1000) : Math.floor(Date.now()/1000),
    'author': opts.author || 'Anonymous',
    encoding: 'UTF-8'
  };
  if (opts.comment) meta.comment = opts.comment;
  // If trackers were provided, populate announce and announce-list per .torrent spec
  if (opts.trackers) {
    const trackers = Array.isArray(opts.trackers) ? opts.trackers.flat() : [opts.trackers];
    if (trackers.length > 0) {
      meta.announce = trackers[0];
      if (trackers.length > 1) meta['announce-list'] = trackers.map(t => [t]);
    }
  }

  // bencode() returns a Uint8Array; use it directly as the torrent bytes.
  const be = bencode(meta);
  const beBuf = be;
  const info_hash = computeTorrentInfoHash(info);
  let magnet = `magnet:?xt=urn:256ih:${info_hash}&dn=${encodeURIComponent(name)}`;
  let trackers = [];
  if (opts.trackers && Array.isArray(opts.trackers)) {
    trackers = opts.trackers.flat();
    for (const tr of trackers) {
      magnet += `&tr=${encodeURIComponent(tr)}`;
    }
  }
  // Return metadata in the shape DHT expects
  const metaOut = { raw: beBuf, parsed: meta, pieceLength };
  return { torrent: beBuf, info_hash, magnet, trackers, meta: metaOut };
}

export async function createRoom(roomName) {
    if (typeof roomName !== 'string' || !roomName.length) throw new Error('Room name required');
    const info_hash = Array.from(await sha256(new TextEncoder().encode(roomName)), b => b.toString(16).padStart(2, '0')).join('');
    return { info_hash, magnet: 'magnet:?xt=urn:256ih:' + info_hash + '&dn=' + encodeURIComponent(roomName) + '&type=chat' };
}
