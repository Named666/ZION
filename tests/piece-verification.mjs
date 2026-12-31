import test from 'node:test';
import assert from 'node:assert/strict';
import { Torrent } from '../torrent.js';

for (const [width, hex] of [[20,'a9993e364706816aba3e25717850c26c9cd0d89d'],[32,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad']]) {
  test('piece verification width '+width, async () => {
    const torrent = Object.create(Torrent.prototype);
    torrent.pieceHashLength = width;
    const hash = Uint8Array.from(hex.match(/../g), x => parseInt(x,16));
    torrent.pieceHashes = torrent._splitPieceHashes(hash);
    torrent._pieceSize = () => 3;
    let stored = 0;
    torrent._storePiece = () => stored++;
    const data = new TextEncoder().encode('abc');
    await torrent._verifyAndStorePiece(0,data);
    await torrent._finalizePiece(0,data);
    await assert.rejects(torrent._verifyAndStorePiece(0,new TextEncoder().encode('abd')), /hash mismatch/);
    await assert.rejects(torrent._finalizePiece(0,new TextEncoder().encode('abd')), /hash mismatch/);
    assert.equal(stored,2);
    assert.throws(() => torrent._splitPieceHashes(hash.subarray(1)), /length/);
    if (width === 20) {
      await assert.rejects(torrent._verifyAndStorePiece(1,data), /Invalid BitTorrent piece/);
      await assert.rejects(torrent._verifyAndStorePiece(0,data.subarray(1)), /Invalid BitTorrent piece/);
    }
  });
}
