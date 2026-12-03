// Parse a magnet URL and return the info_hash (hex string, including any prefix)
export function parseMagnet(magnetUrl) {
  if (typeof magnetUrl !== 'string') return null;
  try {
    const url = new URL(magnetUrl);
    if (url.protocol !== 'magnet:') return null;
    const match = /^urn:btih:([a-f0-9]{64})$/i.exec(url.searchParams.get('xt') || '');
    return match ? match[1].toLowerCase() : null;
  } catch { return null; }
}

// Minimal B‑encode serializer
// Full B‑encode serializer (returns string; we encode to Uint8Array below)
import { bencode } from './utils.js';

// join async iterators
async function* join (streams) {
  for (let it of streams) {
    for await (const chunk of it) yield chunk;
  }
}

// compute SHA‑1 for each piece (32 bytes, per .torrent spec)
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
    const reader = file.stream()[Symbol.asyncIterator]();
    while (true) {
      const { value, done } = await reader.next();
      if (done) break;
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
  // Hash the raw bencoded 'info' dictionary bytes
  const infoBencoded = bencode(info);
  const infoHashBuf = await sha256(infoBencoded);
  // Add 1-byte prefix for type designation (e.g., 0x00 for default Torrent, 0x02 and 0x03 for secp256k1/pubkey-based IDs for user profiles)
  const info_hash = Array.from(new Uint8Array(infoHashBuf), b => b.toString(16).padStart(2, '0')).join('');
  let magnet = `magnet:?xt=urn:btih:${info_hash}&dn=${encodeURIComponent(name)}`;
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
    return { info_hash, magnet: 'magnet:?xt=urn:btih:' + info_hash + '&dn=' + encodeURIComponent(roomName) + '&type=chat' };
}
