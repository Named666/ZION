// Minimal BrowserServer helper for the page to respond to the sw-zion.js ServiceWorker
// Usage:
//   import { createBrowserServer, registerSW } from './browserServer.js'
//   import { getDefaultServiceWorkerURL } from './index.js'
//   await registerSW(getDefaultServiceWorkerURL())
//   const server = createBrowserServer({ pathname: '/info_hash' })
//   server.attachTorrent(torrent) // torrent is your Torrent instance from this repo

export function registerSW(swUrl) {
  if (!('serviceWorker' in navigator)) return Promise.reject(new Error('ServiceWorker unsupported'))
  return navigator.serviceWorker.register(swUrl)
}

export function createBrowserServer(opts = {}) {
  const pathname = opts.pathname || '/info_hash'

  // Listen for ServiceWorker messages
  navigator.serviceWorker.addEventListener('message', async (ev) => {
    const data = ev.data
    console.debug && console.debug('[browserServer] sw message', data, 'ports=', ev.ports && ev.ports.length)
    if (!data || data.type !== 'info_hash' || !ev.ports || !ev.ports.length) return
    const port = ev.ports[0]
    const controller = new AbortController()
    port.onmessage = ({ data }) => { if (data?.cancel) controller.abort() }
    handleRequest(data, port, controller.signal).catch(err => {
      console.error('[browserServer] handleRequest error:', err)
      try { port.postMessage(null) } catch (e) {}
    }).finally(() => port.close?.())
  })

  // Map of active torrents by info_hash or file path
  const torrents = new Map()

  function attachTorrent(torrent, opts = {}) {
    // store by info_hash for lookup
    if (!torrent || !torrent.info_hash) throw new Error('Torrent must have info_hash')
    torrents.set(torrent.info_hash, { torrent, opts })
  }

  function detachTorrent(torrent) {
    if (!torrent) return
    torrents.delete(torrent.info_hash)
  }

  async function handleRequest(req, port, signal) {
    // req.url will contain /info_hash/<info_hash>/<path>
    try {
      console.debug && console.debug('[browserServer] handleRequest', req.url)
      const u = new URL(req.url)
      const rel = u.pathname.slice(pathname.length + 1) // strip prefix '/info_hash/'
      const parts = rel.split('/').filter(Boolean)
      const info_hash = parts.shift()
      // parts.join will be percent-encoded (e.g. spaces -> %20). Decode to match file names
      const rawPath = parts.join('/')
      let filePath = rawPath
      try { filePath = decodeURIComponent(rawPath) } catch (e) { /* leave as-is if decode fails */ }

      const entry = torrents.get(info_hash)
      console.debug && console.debug('[browserServer] looking up torrent for', info_hash, 'found=', !!entry)
      if (!entry) {
        port.postMessage({ status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'NOTFOUND' })
        port.postMessage(null)
        return
      }

      const torrent = entry.torrent
      
      // IMPORTANT: Use torrent.files (File instances with iterators) not torrent.fileList (plain objects)
      const fileObjects = Array.isArray(torrent.files) ? torrent.files : []
      let file = null
      
      // Try multiple strategies to find the file
      // exact match by name
      file = fileObjects.find(f => f.name === filePath)
      // exact match by path
      if (!file) file = fileObjects.find(f => f.getPath?.() === filePath || f.path?.join?.('/') === filePath)
      // try percent-decoded comparison
      if (!file) {
        try { 
          file = fileObjects.find(f => decodeURIComponent(f.name || '') === filePath || 
                                       decodeURIComponent(f.getPath?.() || '') === filePath) 
        } catch (e) { /* ignore */ }
      }
      // match by last path segment (filename only)
      if (!file) {
        const wantLast = (filePath || '').split('/').pop()
        file = fileObjects.find(f => f.name === wantLast || (f.path?.[f.path.length - 1]) === wantLast)
      }
      // case-insensitive fallback
      if (!file) {
        const wantLower = (filePath || '').toLowerCase()
        file = fileObjects.find(f => (f.name || '').toLowerCase() === wantLower || 
                                     (f.getPath?.() || '').toLowerCase() === wantLower)
      }

      if (!file) {
        // Debug-friendly 404: include available file names
        const available = fileObjects.slice(0, 20).map(f => f.name || f.getPath?.() || '<unnamed>').join('\n')
        const body = 'NOTFOUND\nrequested: ' + String(filePath) + '\navailable files:\n' + available
        port.postMessage({ status: 404, headers: { 'Content-Type': 'text/plain' }, body })
        port.postMessage(null)
        return
      }
      if (opts.allowFile && !opts.allowFile(file)) {
        port.postMessage({ status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'NOTFOUND' })
        port.postMessage(null)
        return
      }

      // Build headers similar to WebTorrent's serveFile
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
        if (n.endsWith('.gif')) return 'image/gif'
        if (n.endsWith('.webp')) return 'image/webp'
        if (n.endsWith('.mkv')) return 'video/x-matroska'
        if (n.endsWith('.avi')) return 'video/x-msvideo'
        if (n.endsWith('.mov')) return 'video/quicktime'
        return 'application/octet-stream'
      }

      // Use file.type if available (File instances have type from getMimeType)
      const contentType = file.type || getMime(file.name || filePath)
      const totalLength = typeof file.length === 'number' ? file.length : null
      
      // Common response headers
      const headers = {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
        'Expires': '0',
        'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0'
      }
      if (totalLength != null) headers['X-File-Length'] = String(totalLength)
      // Content-Disposition inline by default
      headers['Content-Disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(file.name || filePath)}`

      // Parse Range header (support open-ended and suffix ranges: 'bytes=START-', 'bytes=-SUFFIX')
      const rangeHeader = (req.headers && (req.headers.range || req.headers.Range)) || null
      let range = null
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
          if (Number.isFinite(end) && start >= 0 && end < start) {
            return { unsatisfiable: true }
          }
          if (!m[2] && Number.isFinite(total) && start >= total) {
            return { start, end }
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

      // try parse range even if totalLength is unknown; parseSingleRange will return end:null in that case
      if (rangeHeader) {
        range = parseSingleRange(totalLength, rangeHeader)
      }

      if (range && range.unsatisfiable) {
        headers['Content-Range'] = `bytes */${Number.isFinite(totalLength) ? totalLength : '*'}`
        headers['Content-Length'] = '0'
        port.postMessage({ status: 416, headers })
        port.postMessage(null)
        return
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
              headers['Content-Length'] = '0'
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

      // Stream file data using the File's async iterator
      // This is the key difference from before - we use the actual File object's iterator
      // which properly handles piece selection, waiting for pieces, and byte-accurate ranges
      try {
        // Build iterator options for range requests
        const iterOpts = entry.opts.signal ? { signal: AbortSignal.any([signal, entry.opts.signal]) } : {}
        if (range && typeof range.start === 'number') {
          iterOpts.start = range.start
          if (typeof range.end === 'number') {
            iterOpts.end = range.end
          }
        }
        
        console.debug && console.debug('[browserServer] starting file iteration with opts=', iterOpts)
        
        // Use the File's Symbol.asyncIterator which handles:
        // - Piece selection with priority
        // - Waiting for pieces to be verified
        // - Proper byte slicing within pieces
        for await (const chunk of file[Symbol.asyncIterator](iterOpts)) {
          if (!chunk || !chunk.length) continue
          console.debug && console.debug('[browserServer] sending chunk len=', chunk.length)
          try { 
            // IMPORTANT: Copy the chunk before posting!
            // chunk is often a subarray (view) of a larger ArrayBuffer.
            // postMessage serializes the entire underlying buffer, losing the
            // view's byteOffset/byteLength. Copying ensures we send exactly
            // the bytes we intend.
            const copy = chunk.slice()
            port.postMessage(copy, [copy.buffer])
          } catch (e) { 
            console.warn('[browserServer] error posting chunk:', e)
            break
          }
        }
      } catch (e) {
        console.error('[browserServer] streaming error:', e)
      }

      // end stream
      port.postMessage(null)
    } catch (e) {
      console.error('[browserServer] handleRequest error:', e)
      try { port.postMessage(null) } catch (err) {}
    }
  }

  return { pathname, attachTorrent, detachTorrent }
}
