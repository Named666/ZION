// ZION-owned Blossom HTTP helpers (Blossom protocol, NIP-01 auth events).
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { blobChunks } from '../utils.js';
export const now = () => Math.floor(Date.now()/1000);
export const oneHour = () => now()+3600;
const hex64 = value => typeof value==='string' && /^[0-9a-f]{64}$/i.test(value);
const normalize = value => { const url=new URL(value.includes('://')?value:`https://${value}`); url.pathname='/'; url.search=''; url.hash=''; return url.toString(); };
export const normalizeServerTag = server => { if(server instanceof URL) return server.hostname.toLowerCase(); try { return new URL(server).hostname.toLowerCase(); } catch { return String(server).toLowerCase(); } };
export const areServersEqual = (a,b) => normalizeServerTag(a)===normalizeServerTag(b);
export const getBlobSize = blob => blob?.size ?? blob?.byteLength ?? 0;
export const getBlobType = blob => blob?.type || '';
// Blossom addresses the exact blob bytes. Use the same value across mirrors.
export async function computeBlobSha256(blob) {
  if (blob instanceof Uint8Array) return bytesToHex(sha256(blob));
  const digest = sha256.create();
  for await (const chunk of blobChunks(blob)) digest.update(chunk);
  return bytesToHex(digest.digest());
}

export function formatBlossomURI(hash, extension = 'bin', params) {
  if (!hex64(hash) || !/^[a-z0-9]+$/i.test(extension)) throw new TypeError('Invalid Blossom blob reference');
  const query = new URLSearchParams(params).toString();
  return `blossom:${hash.toLowerCase()}.${extension.toLowerCase()}${query ? '?' + query : ''}`;
}
export const getHashFromURL = value => { try { const part=new URL(value,'https://invalid/').pathname.split('/').pop().split('.')[0]; return hex64(part)?part.toLowerCase():null; } catch { return null; } };
export const getBlobTypeFromURL = value => { try { return value.pathname.split('.').pop() || ''; } catch { return ''; } };
export const getExtension = mime => ({'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','video/mp4':'mp4','audio/mpeg':'mp3'})[String(mime).toLowerCase()] || '';
export const getMIMEType = ext => ({jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',mp4:'video/mp4',mp3:'audio/mpeg'})[String(ext).replace(/^\./,'').toLowerCase()] || '';
export const blossomURIToURL = uri => { const parsed=parseBlossomURI(uri); return parsed ? `https://${parsed.server}/${parsed.hash}${parsed.extension?'.'+parsed.extension:''}` : null; };
export const blossomURIFromURL = url => { const parsed=parseBlossomURI(url); return parsed ? `blossom://${parsed.server}/${parsed.hash}${parsed.extension?'.'+parsed.extension:''}` : null; };
export function parseBlossomURI(value) { try { const url=new URL(value.replace(/^blossom:/,'https:')); const hash=getHashFromURL(url); if(!hash) return null; const ext=url.pathname.split('/').pop().split('.').slice(1).join('.'); return {server:normalize(url.origin),hash,extension:ext||undefined}; } catch { return null; } }
export function buildBlossomURI({server,hash,extension}) { if(!hex64(hash)) throw new TypeError('Expected SHA-256 hash'); return `blossom://${new URL(normalize(server)).host}/${hash.toLowerCase()}${extension?'.'+extension.replace(/^\./,''):''}`; }
export const getBlobSizeFromHeaders = headers => Number(headers?.get?.('content-length') || 0);
export const getBlobTypeFromHeaders = headers => headers?.get?.('content-type') || '';
export const getServersFromServerListEvent = event => (event?.tags||[]).filter(tag=>tag[0]==='server'&&tag[1]).map(tag=>normalize(tag[1]));
export const getAuthTagValues = (event,name) => (event?.tags||[]).filter(tag=>tag[0]===name).map(tag=>tag[1]);
export const getAuthExpiration = event => { const value=getAuthTagValues(event,'expiration')[0]; return value && Number.isFinite(Number(value)) ? Number(value) : undefined; };
export const isAuthExpired = (event,timestamp=now()) => { const expiration=getAuthExpiration(event); return expiration!==undefined && expiration<=timestamp; };
export function encodeAuthorizationHeader(event) { const bytes=new TextEncoder().encode(JSON.stringify(event)); let binary=''; for(const byte of bytes) binary+=String.fromCharCode(byte); return `Nostr ${btoa(binary)}`; }
export async function createAuthEvent(signer, action, options={}) { const tags=[['t',action],['expiration',String(options.expiration ?? oneHour())]]; if(options.blobs){const seen=new Set();for(const blob of (Array.isArray(options.blobs)?options.blobs:[options.blobs])){const hash=typeof blob==='string'?blob:await computeBlobSha256(blob);if(!seen.has(hash)){tags.push(['x',hash]);seen.add(hash);}}} if(options.servers) for(const server of [...new Set((Array.isArray(options.servers)?options.servers:[options.servers]).map(normalizeServerTag))]) tags.push(['server',server]); return signer({kind:24242,created_at:now(),tags,content:options.message||''}); }
export async function createUploadAuth(signer,blobs,options={}) { return createAuthEvent(signer,options.type||'upload',{message:'Upload Blob',...options,blobs}); }
export async function createDeleteAuth(signer,hash,options={}) { return createAuthEvent(signer,'delete',{message:'Delete Blob',...options,blobs:[hash]}); }
export async function createDownloadAuth(signer,hash,options={}) { return createAuthEvent(signer,'get',{message:'Download Blob',...options,blobs:[hash]}); }
export async function createListAuth(signer,options={}) { return createAuthEvent(signer,'list',{message:'List Blobs',...options}); }
export async function createMirrorAuth(signer,hash,options={}) { return createAuthEvent(signer,'upload',{message:'Mirror Blob',...options,blobs:[hash]}); }
const defaultFetch = globalThis.fetch?.bind(globalThis);
let fetcher = defaultFetch;
export function useFetchImplementation(fn) { if(typeof fn!=='function') throw new TypeError('Expected fetch implementation'); fetcher=fn; }
async function call(server, path, init = {}, request = fetcher) {
  if (!request) throw new Error('fetch is unavailable');
  const response = await request(new URL(path, normalize(server)), init);
  if (!response.ok) {
    const error = new Error(`Blossom request failed (${response.status})`);
    error.status = response.status;
    error.reason = response.headers?.get?.('X-Reason') || '';
    throw error;
  }
  return response;
}
// Fetch cannot report bytes transmitted. Keep the existing transport for
// injected clients, non-browser runtimes and callers that don't need progress.
function uploadWithProgress(url, { method, body, headers, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    xhr.open(method, url.href);
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    xhr.upload.onprogress = event => onProgress(event.loaded, event.lengthComputable ? event.total : body.size);
    xhr.onload = () => resolve({
      status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300,
      headers: { get: name => xhr.getResponseHeader(name) },
      json: () => JSON.parse(xhr.responseText)
    });
    xhr.onerror = () => reject(new TypeError('Network error during upload.'));
    xhr.onabort = () => reject(signal?.reason ?? new DOMException('Upload cancelled', 'AbortError'));
    xhr.onloadend = cleanup;
    signal?.addEventListener('abort', abort, { once: true });
    try { xhr.send(body); } catch (error) { cleanup(); reject(error); }
  });
}

export async function uploadBlob(server, blob, { authorization, signal, onProgress } = {}) {
  const hash = await computeBlobSha256(blob);
  signal?.throwIfAborted();
  const headers = { 'X-SHA-256': hash, 'Content-Type': getBlobType(blob) || 'application/octet-stream' };
  if (authorization) headers.Authorization = encodeAuthorizationHeader(authorization);
  const request = onProgress && fetcher === defaultFetch && typeof XMLHttpRequest === 'function'
    ? uploadWithProgress : fetcher;
  const res = await call(server, '/upload', { method:'PUT', headers, body:blob, signal, onProgress }, request);
  return res.json();
}
export async function downloadBlob(server,hash,opts={}) { if(!hex64(hash)) throw new TypeError('Expected SHA-256 hash'); const headers=opts.authorization?{Authorization:encodeAuthorizationHeader(opts.authorization)}:{}; return call(server,`/${hash}${opts.extension?'.'+String(opts.extension).replace(/^\./,''):''}`,{headers,signal:opts.signal}); }
export async function listBlobs(server,pubkey,opts={}) { const url=new URL(`/list/${pubkey}`,normalize(server)); for(const k of ['cursor','limit','since','until']) if(opts[k]!=null) url.searchParams.set(k,String(opts[k])); const response=await call(server,url.pathname+url.search,{signal:opts.signal}); return response.json(); }
export async function* iterateBlobs(server,pubkey,opts={}) { let cursor=opts.cursor; while(true) { const page=await listBlobs(server,pubkey,{...opts,cursor}); if(!page.length) return; yield page; if(opts.limit&&page.length<opts.limit) return; cursor=page.at(-1)?.sha256; if(!cursor) return; } }
export async function deleteBlob(server,hash,opts={}) { if(!hex64(hash)) throw new TypeError('Expected SHA-256 hash'); const headers=opts.authorization?{Authorization:encodeAuthorizationHeader(opts.authorization)}:{}; const res=await call(server,`/${hash}`,{method:'DELETE',headers,signal:opts.signal}); return res.ok; }
export async function hasBlob(server,hash,opts={}) { try { return (await fetcher(new URL(`/${hash}`,normalize(server)),{method:'HEAD',signal:opts.signal})).status!==404; } catch { return false; } }
export async function mirrorBlob(server,blob,opts={}) { const headers={'Content-Type':'application/json','X-SHA-256':blob.sha256}; if(opts.authorization) headers.Authorization=encodeAuthorizationHeader(opts.authorization); return (await call(server,'/mirror',{method:'PUT',headers,body:JSON.stringify({url:blob.url}),signal:opts.signal})).json(); }
export async function reportBlobs(servers,event,opts={}) { if(event?.kind!==1984||!event.tags?.some(tag=>tag[0]==='x'&&tag[1])) throw new Error('Invalid blob report event'); const results=new Map(); for(const server of servers) try { await call(server,'/report',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(event),signal:opts.signal}); results.set(server,true); } catch(error) { results.set(server,false); opts.onError?.(server,error); } return results; }
export class BlossomClient { constructor(server,signer) { this.mediaserver=normalize(server); this.signer=signer; } upload(blob,opts){return uploadBlob(this.mediaserver,blob,opts)} download(hash,opts){return downloadBlob(this.mediaserver,hash,opts)} list(pubkey,opts){return listBlobs(this.mediaserver,pubkey,opts)} delete(hash,opts){return deleteBlob(this.mediaserver,hash,opts)} has(hash,opts){return hasBlob(this.mediaserver,hash,opts)} mirror(blob,opts){return mirrorBlob(this.mediaserver,blob,opts)} }
