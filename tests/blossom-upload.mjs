import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBlobSha256, uploadBlob, useFetchImplementation } from '../nips/b7.js';
import { createTorrent, createRoom, parseMagnet, parseTorrentMagnet, torrentMagnet } from '../magnet.js';

test('Blossom and torrent hashes agree across reader-only and async iterable streams', async () => {
  const blob = new Blob([new Uint8Array(40000), 'test']);
  const readerOnly = { size: blob.size, stream: () => ({ getReader: () => blob.stream().getReader() }) };
  assert.equal(await computeBlobSha256(readerOnly), await computeBlobSha256(blob));
  const id = async file => (await createTorrent([file], {name:'test.png'})).info_hash;
  assert.equal(await id(readerOnly), await id(blob));
});

test('Blossom errors expose HTTP status and X-Reason without parsing the response body', async () => {
  useFetchImplementation(async () => new Response(null, {status:403, headers:{'X-Reason':'Quota reached'}}));
  await assert.rejects(uploadBlob('https://files.test', new Blob(['bytes'])), {
    status:403, reason:'Quota reached', message:'Blossom request failed (403)'
  });
});

test('legacy and canonical SHA-256 magnets parse; generators emit only 256ih', async () => {
  const hash = 'ab'.repeat(32);
  for (const urn of ['btih', '256ih']) {
    const link = 'magnet:?xt=urn:' + urn + ':' + hash.toUpperCase();
    assert.equal(parseMagnet(link), hash);
    assert.equal(parseTorrentMagnet(link).hash, hash);
    assert.equal(parseMagnet('magnet:?xt=urn:' + urn + ':' + 'ab'.repeat(20)), urn === 'btih' ? 'ab'.repeat(20) : null);
  }
  assert.equal(parseMagnet('magnet:?xt=urn:unknown:' + hash), null);
  assert.equal(torrentMagnet(hash), 'magnet:?xt=urn:256ih:' + hash);
  for (const result of [await createRoom('test'), await createTorrent([new Blob(['test'])], {name:'test'})]) {
    assert.ok(result.magnet.startsWith('magnet:?xt=urn:256ih:'));
    assert.equal(parseMagnet(result.magnet), result.info_hash);
  }
});

test('conventional BTIH and NIP-35 input normalization', () => {
  const hash = '00'.repeat(20);
  assert.equal(parseMagnet('magnet:?xt=urn:btih:' + 'A'.repeat(32)), hash);
  assert.equal(parseTorrentMagnet({kind:2003,tags:[['x',hash],['tracker','wss://tracker.example']]}).hash, hash);
});
