// Parse a magnet URL and return the infohash (hex string, including any prefix)
export function parseMagnet(magnetUrl) {
  if (typeof magnetUrl !== 'string') return null;
  const match = magnetUrl.match(/xt=urn:btih:([a-fA-F0-9]+)/);
  return match ? match[1] : null;
}
// Create a DHT chat room: hash room name, add 1-byte prefix, and build minimal metadata
export async function createRoom(roomName, opts = {}) {
  // Prefix 0x01 for chat room
  const prefix = opts.infoHashPrefix !== undefined ? opts.infoHashPrefix : 0x01;
  // Hash the room name as UTF-8
  const encoder = new TextEncoder();
  const nameBuf = encoder.encode(roomName);
  const hashBuf = await sha256(nameBuf);
  // Add prefix
  const paddedInfoHashBuf = new Uint8Array(1 + hashBuf.length);
  paddedInfoHashBuf[0] = prefix;
  paddedInfoHashBuf.set(hashBuf, 1);
  const infoHash = Array.from(paddedInfoHashBuf).map(b=>b.toString(16).padStart(2,'0')).join('');
  // Minimal metadata for a chat room
  const info = { name: roomName, type: 'chat' };
  const meta = {
    info,
    'creation date': opts.creationDate ? Math.floor(opts.creationDate/1000) : Math.floor(Date.now()/1000),
    'created by': opts.createdBy || 'Anonymous',
    encoding: 'UTF-8'
  };
  if (opts.comment) meta.comment = opts.comment;
  // Bencode the metadata (optional, for future use)
  // utils.bencode() returns a Uint8Array already; use it directly.
  const be = bencode(meta);
  const beBuf = be;
  // Build a magnet link for the room
  let magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(roomName)}&type=chat`;
  let trackers = [];
  if (opts.trackers && Array.isArray(opts.trackers)) {
    trackers = opts.trackers.flat();
    for (const tr of trackers) {
      magnet += `&tr=${encodeURIComponent(tr)}`;
    }
  }
  return { room: beBuf, infoHash, magnet };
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

// compute SHA‑256 for each piece
async function sha256(buf) {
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

// main create-torrent
export async function createTorrent(files, opts = {}, onProgress) {
  opts = {...opts};
  const name = opts.name || (files.length === 1 ? files[0].name : `File - ${Date.now()}`);
  const info = {};
  info.name = name;
  if (opts.private) info.private = 1;
  if (files.length === 1) info.length = files[0].size;
  else info.files = files.map(f => ({ length: f.size, path: [f.webkitRelativePath || f.name] }));
  const totalSize = files.reduce((a,f)=>a+f.size,0);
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
    'creation date': opts.creationDate ? Math.floor(opts.creationDate/1000) : Math.floor(Date.now()/1000),
    'created by': opts.createdBy || 'Anonymous',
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
  // Add 1-byte prefix for type designation (e.g., 0x00 for default)
  const prefix = opts.infoHashPrefix !== undefined ? opts.infoHashPrefix : 0x00;
  const paddedInfoHashBuf = new Uint8Array(1 + infoHashBuf.byteLength);
  paddedInfoHashBuf[0] = prefix;
  paddedInfoHashBuf.set(new Uint8Array(infoHashBuf), 1);
  const infoHash = Array.from(paddedInfoHashBuf).map(b=>b.toString(16).padStart(2,'0')).join('');
  // Build magnet link with trackers (&tr=)
  let magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name)}`;
  let trackers = [];
  if (opts.trackers && Array.isArray(opts.trackers)) {
    trackers = opts.trackers.flat();
    for (const tr of trackers) {
      magnet += `&tr=${encodeURIComponent(tr)}`;
    }
  }
  // Return metadata in the shape DHT expects
  const metaOut = { raw: beBuf, parsed: meta, pieceLength };
  return { torrent: beBuf, infoHash, magnet, trackers, meta: metaOut };
}