import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBlobSha256, uploadBlob, useFetchImplementation } from '../nips/b7.js';
import { createTorrent } from '../magnet.js';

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
