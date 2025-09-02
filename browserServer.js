// Minimal BrowserServer helper for the page to respond to the sw-webtorrent.js ServiceWorker
// Usage:
//   import { createBrowserServer, registerSW } from './browserServer.js'
//   await registerSW('/sw-webtorrent.js')
//   const server = createBrowserServer({ pathname: '/webtorrent' })
//   server.attachTorrent(torrent) // torrent is your Torrent instance from this repo

export function registerSW(swUrl) {
  if (!('serviceWorker' in navigator)) return Promise.reject(new Error('ServiceWorker unsupported'))
  return navigator.serviceWorker.register(swUrl)
}

export function createBrowserServer(opts = {}) {
  const pathname = opts.pathname || '/webtorrent'
  const pending = new Set()

  // Listen for ServiceWorker messages
  navigator.serviceWorker.addEventListener('message', async (ev) => {
    const data = ev.data
  console.debug && console.debug('[browserServer] sw message', data, 'ports=', ev.ports && ev.ports.length)
    if (!data || data.type !== 'webtorrent' || !ev.ports || !ev.ports.length) return
    const port = ev.ports[0]
    handleRequest(data, port).catch(err => {
      try { port.postMessage(null) } catch (e) {}
    })
  })

  // Map of active torrents by infoHash or file path
  const torrents = new Map()

  function attachTorrent(torrent, opts = {}) {
    // store by infoHash for lookup
    if (!torrent || !torrent.infoHash) throw new Error('Torrent must have infoHash')
    torrents.set(torrent.infoHash, { torrent, opts })
  }

  function detachTorrent(torrent) {
    if (!torrent) return
    torrents.delete(torrent.infoHash)
  }

  async function handleRequest(req, port) {
    // req.url will contain /webtorrent/<infoHash>/<path>
    try {
  console.debug && console.debug('[browserServer] handleRequest', req.url)
      const u = new URL(req.url)
  const rel = u.pathname.slice(pathname.length + 1) // strip prefix '/webtorrent/'
  const parts = rel.split('/').filter(Boolean)
  const infoHash = parts.shift()
  // parts.join will be percent-encoded (e.g. spaces -> %20). Decode to match file names stored in torrent.fileList
  const rawPath = parts.join('/')
  let filePath = rawPath
  try { filePath = decodeURIComponent(rawPath) } catch (e) { /* leave as-is if decode fails */ }

      const entry = torrents.get(infoHash)
  console.debug && console.debug('[browserServer] looking up torrent for', infoHash, 'found=', !!entry)
      if (!entry) {
        port.postMessage({ status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'NOTFOUND' })
        port.postMessage(null)
        return
      }

      const torrent = entry.torrent
      // Robustly find the file info inside the torrent matching filePath.
      // Try several strategies to tolerate percent-encoding, folder prefixes, and case differences.
      const list = Array.isArray(torrent.fileList) ? torrent.fileList : []
      let file = null
      // exact match by name
      file = list.find(f => (f.name || f.path || '') === filePath)
      // exact match by stored path
      if (!file) file = list.find(f => (f.path || f.name || '') === filePath)
      // try percent-decoded comparison (defensive)
      if (!file) {
        try { file = list.find(f => decodeURIComponent(f.name || f.path || '') === filePath) } catch (e) { /* ignore */ }
      }
      // match by last path segment (filename only)
      if (!file) {
        const wantLast = (filePath || '').split('/').pop()
        file = list.find(f => ((f.name || f.path || '').split('/').pop() === wantLast))
      }
      // case-insensitive fallback
      if (!file) {
        const wantLower = (filePath || '').toLowerCase()
        file = list.find(f => (f.name || f.path || '').toLowerCase() === wantLower)
      }

      if (!file) {
        // Debug-friendly 404: include up to 20 available file names to aid diagnosis
        const available = list.slice(0, 20).map(f => (f.name || f.path || '<unnamed>')).join('\n')
        const body = 'NOTFOUND\nrequested: ' + String(filePath) + '\navailable files:\n' + available
        port.postMessage({ status: 404, headers: { 'Content-Type': 'text/plain' }, body })
        port.postMessage(null)
        return
      }

  // Build headers similar to serveFile
  function getMime(name) {
        if (!name) return 'application/octet-stream'
        const n = name.toLowerCase()
        if (n.endsWith('.mp4') || n.endsWith('.m4v')) return 'video/mp4'
        if (n.endsWith('.webm')) return 'video/webm'
        if (n.endsWith('.ogg') || n.endsWith('.ogv')) return 'video/ogg'
        if (n.endsWith('.mp3')) return 'audio/mpeg'
        if (n.endsWith('.m4a') || n.endsWith('.aac')) return 'audio/mp4'
        if (n.endsWith('.wav')) return 'audio/wav'
        if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg'
        if (n.endsWith('.png')) return 'image/png'
        return 'application/octet-stream'
      }

  const contentType = torrent.mimeType || getMime(file.name || file.path || filePath)
      // Common response headers
      const headers = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Expires': '0',
        'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0'
      }
      if (typeof file.length === 'number') headers['X-File-Length'] = String(file.length)
      // Content-Disposition inline by default
      headers['Content-Disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(file.name || file.path || filePath)}`

      // Parse Range header (support open-ended and suffix ranges: 'bytes=START-', 'bytes=-SUFFIX')
      const rangeHeader = (req.headers && (req.headers.range || req.headers.Range)) || null
      let range = null
      const totalLength = (typeof file.length === 'number') ? file.length : null
      function parseSingleRange(total, header) {
        if (!header) return null
        // Support multiple ranges; only use the first
        const raw = header.split(',')[0].trim()
        const v = raw
        // bytes=START-END or bytes=START- or bytes=-SUFFIX
        const m = /^bytes=(\d+)-(\d+)?$/.exec(v)
        if (m) {
          const start = Number(m[1])
          // If end is missing, we can use total-1 when total is provided
          const end = (typeof m[2] !== 'undefined' && m[2] !== null) ? Number(m[2]) : (Number.isFinite(total) ? (total - 1) : null)
          if (!Number.isFinite(start)) return null
          if (end === null) {
            // open-ended range with unknown total
            return { start, end: null }
          }
          if (Number.isFinite(end) && start >= 0 && end >= start && (typeof total !== 'number' || end < total)) return { start, end }
          // if end equals or exceeds total, clamp
          if (Number.isFinite(end) && Number.isFinite(total) && start >= 0 && end >= start && end >= total) return { start, end: total - 1 }
          return null
        }
        const m2 = /^bytes=-(\d+)$/.exec(v)
        if (m2) {
          const suffix = Number(m2[1])
          if (!Number.isFinite(suffix) || suffix <= 0) return null
          if (!Number.isFinite(total)) return null
          const start = Math.max(0, total - suffix)
          const end = total - 1
          return { start, end }
        }
        return null
      }

      // ensure we have a usable totalLength if possible
      if (totalLength == null && typeof file.length === 'number') {
        totalLength = file.length
      }

      // try parse range even if totalLength is unknown; parseSingleRange will return end:null in that case
      if (rangeHeader) {
        range = parseSingleRange(totalLength, rangeHeader)
      }

      // If Range is specified, compute the final end and content-length carefully.
      // Only set Content-Range when we have a concrete end and total.
      let statusForResponse = 200
      if (range && typeof range.start === 'number') {
        // If end is null (open-ended) and we know totalLength, set end to total-1
        if ((range.end === null || typeof range.end !== 'number') && Number.isFinite(totalLength)) {
          range.end = totalLength - 1
        }

        if (typeof range.end === 'number') {
          // Validate and clamp against totalLength if available
          if (Number.isFinite(totalLength)) {
            if (range.start >= totalLength) {
              // invalid range: start beyond EOF -> respond 416 Range Not Satisfiable
              headers['Content-Range'] = `bytes */${totalLength}`
              port.postMessage({ status: 416, headers })
              port.postMessage(null)
              return
            }
            if (range.end >= totalLength) range.end = totalLength - 1
          }

          // Now we have a concrete end
          headers['Content-Range'] = `bytes ${range.start}-${range.end}/${Number.isFinite(totalLength) ? totalLength : '*'}`
          headers['Content-Length'] = String(range.end - range.start + 1)
          statusForResponse = 206
        } else {
          // open-ended range and unknown totalLength: we can only set Content-Length if we can compute it later
          // Fall back to not setting Content-Range/Length here; stream will send whole file or pieces until closed
          // Keep status 200 to avoid sending malformed 206 with unknown ranges
          statusForResponse = 200
        }
      } else if (totalLength != null) {
        headers['Content-Length'] = String(totalLength)
      }

      // If this is a HEAD request, reply headers only and close stream
      const method = (req.method || 'GET').toUpperCase()
      if (method === 'HEAD') {
        port.postMessage({ status: statusForResponse, headers })
        port.postMessage(null)
        return
      }

      // Signal initial response headers to SW
  console.debug && console.debug('[browserServer] sending initial headers for', filePath, 'range=', range)
  port.postMessage({ status: statusForResponse, headers })

      // Ensure file.offset exists. Some Torrent implementations expose fileList
      // entries with only name/length. Compute offsets in-place from the list
      // order if missing, so piece calculations are correct.
      if (Array.isArray(list) && list.length && typeof list[0].offset === 'undefined') {
        let running = 0
        for (let i = 0; i < list.length; i++) {
          const f = list[i]
          f.offset = running
          running += (typeof f.length === 'number') ? f.length : 0
        }
      }

      // Prefer async iterator if the Torrent exposes fileStream. However some
      // torrents may not have metadata yet (so fileStream cannot compute ranges
      // or will return untrimmed data). Wait a short time for metadata to arrive
      // and then prefer fileStream to ensure the response respects file byte
      // boundaries (important for non-fragmented MP4s where moov atom is at end).
      let usedIterator = false
      if (typeof torrent.fileStream === 'function') {
        try {
          // If metadata isn't ready, wait up to 1500ms for it.
          if (!torrent.metadataReady && typeof torrent._metadataPromise === 'object' && typeof torrent._resolveMetadata === 'function') {
            try { await Promise.race([torrent._metadataPromise, new Promise(r => setTimeout(r, 1500))]) } catch (e) {}
          }
          const iterator = torrent.fileStream(file.name, range)
          if (iterator && typeof iterator[Symbol.asyncIterator] === 'function') {
            usedIterator = true
            for await (const chunk of iterator) {
              if (!chunk) continue
              console.debug && console.debug('[browserServer] sending chunk len=', chunk && chunk.length)
              try { port.postMessage(chunk) } catch (e) { try { port.postMessage(chunk) } catch (err) {} }
            }
          }
        } catch (e) {
          // fall back to piece-based streaming if iterator fails
          console.debug && console.debug('[browserServer] fileStream iterator failed, falling back to pieces', e)
        }
      }
      if (!usedIterator) {
        // Stream pieces: use torrent.pieces Map which stores Uint8Array chunks by relIndex
        // Compute start/end piece indices for the file
        const startPiece = Math.floor(file.offset / torrent.pieceLength) - (torrent.filePieceRange?.start || 0)
        const endPiece = Math.ceil((file.offset + file.length) / torrent.pieceLength) - 1 - (torrent.filePieceRange?.start || 0)

        for (let i = startPiece; i <= endPiece; i++) {
          const chunk = torrent.pieces.get(i)
          if (chunk) {
            // Post chunk to worker (structured clone)
            console.debug && console.debug('[browserServer] posting piece', i, 'len=', chunk.length)
            try { port.postMessage(chunk) } catch (e) {
              try { port.postMessage(chunk) } catch (err) {}
            }
          } else {
            // If missing, wait until piece arrives or torrent done
            await waitForPiece(torrent, i)
            const c = torrent.pieces.get(i)
            if (c) {
              console.debug && console.debug('[browserServer] posting awaited piece', i, 'len=', c.length)
              try { port.postMessage(c) } catch (e) { try { port.postMessage(c) } catch (err) {} }
            }
          }
        }
      }

      // end stream
      port.postMessage(null)
    } catch (e) {
      try { port.postMessage(null) } catch (err) {}
    }
  }

  function waitForPiece(torrent, index) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        resolve()
      }, 30000)
      const onPiece = (relIndex) => {
        if (relIndex === index) {
          clearTimeout(timeout)
          torrent.node.off('download', downloadHandler)
          resolve()
        }
      }
      const downloadHandler = (pieceIndex, data, totalPieces, ih) => {
        // normalize signature like torrent._downloadHandler does
        let abs
        if (typeof pieceIndex === 'number') abs = pieceIndex
        else if (pieceIndex && typeof pieceIndex === 'object' && pieceIndex.index) abs = pieceIndex.index
        // Map abs to rel
        const rel = abs - (torrent.filePieceRange ? torrent.filePieceRange.start : 0)
        if (rel === index) onPiece(rel)
      }
      try { torrent.node.on('download', downloadHandler) } catch (e) { resolve() }
    })
  }

  return { pathname, attachTorrent, detachTorrent }
}
