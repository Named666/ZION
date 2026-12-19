/* Service Worker for ZION BrowserServer
   - Intercepts requests to /info_hash/* and forwards them to the client page via MessageChannel
   - Expects the page to reply with an initial message containing { status, headers }
     and then subsequent messages containing ArrayBuffer chunks. A final null closes the stream.
*/

self.addEventListener('install', event => {
  // Skip waiting to become active immediately
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', event => {
  // Take control of all clients immediately (critical for streaming to work on first load)
  event.waitUntil(
    self.clients.claim().then(() => {
      console.log('[sw-zion] ServiceWorker activated and claimed all clients')
    })
  )
})

// Listen for explicit claim requests from the page (for first-load scenarios)
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'ZION_CLAIM_CLIENTS') {
    console.log('[sw-zion] Received explicit claim request from page')
    self.clients.claim().then(() => {
      console.log('[sw-zion] Claimed clients via explicit request')
      // Notify the requesting client that claim is complete
      if (event.source) {
        event.source.postMessage({ type: 'ZION_CLAIM_COMPLETE' })
      }
    }).catch(err => {
      console.error('[sw-zion] Failed to claim clients:', err)
      if (event.source) {
        event.source.postMessage({ type: 'ZION_CLAIM_FAILED', error: err.message })
      }
    })
  }
})

const streamPath = new URL('info_hash', self.registration.scope).pathname

self.addEventListener('fetch', event => {
  try {
    const url = new URL(event.request.url)
    
    if (url.origin !== self.location.origin || !url.pathname.startsWith(streamPath + '/')) return

    // Simple endpoints used for probes
    if (url.pathname.endsWith('/keepalive/') || url.pathname.endsWith('/keepalive')) {
      event.respondWith(new Response('OK', { status: 200 }))
      return
    }
    if (url.pathname.endsWith('/cancel/') || url.pathname.endsWith('/cancel')) {
      event.respondWith(new Response('', { status: 200 }))
      return
    }

    // Build a minimal request object to send to the client
    const req = {
      type: 'info_hash',
      url: event.request.url,
      method: event.request.method,
      headers: Object.fromEntries(event.request.headers.entries()),
      destination: event.request.destination || 'document',
    }

    // Send request to all clients, each with their own MessageChannel
    // Use a race condition - whoever responds first controls the stream
    // This follows WebTorrent's pattern in lib/worker-server.js
    event.respondWith(
      (async () => {
        const requestingClient = event.clientId && await self.clients.get(event.clientId)
        const clientList = requestingClient ? [requestingClient] : await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        if (!clientList.length) {
          return new Response('No active ZION client', { status: 503 })
        }

        // Create a promise that resolves when any client responds with initial headers
        const [initialData, winningPort] = await new Promise((resolve, reject) => {
          let resolved = false
          
          // Timeout in case no client responds
          const timeout = setTimeout(() => {
            if (!resolved) {
              resolved = true
              reject(new Error('ZION ServiceWorker timeout'))
            }
          }, 30000)

          // Send to each client with a unique MessageChannel
          for (const client of clientList) {
            const messageChannel = new MessageChannel()
            const { port1, port2 } = messageChannel

            port1.onmessage = (ev) => {
              const msg = ev.data
              if (!msg || typeof msg !== 'object' || (!msg.status && msg.status !== 0)) {
                // ignore bad messages
                return
              }
              if (resolved) {
                // Another client already won, close this port
                try { port1.close() } catch (e) {}
                return
              }
              resolved = true
              clearTimeout(timeout)
              resolve([msg, port1])
            }
            port1.start && port1.start()

            client.postMessage(req, [port2])
          }
        }).catch(err => {
          return [null, null]
        })

        if (!initialData || !winningPort) {
          return new Response('ZION ServiceWorker timeout', { status: 504 })
        }

        const headers = new Headers(initialData.headers || {})
        const status = initialData.status || 200

        // Create a ReadableStream fed by the winning port
        const rs = new ReadableStream({
          start(controller) {
            winningPort.onmessage = async (m) => {
              const chunk = m.data
              if (!chunk) {
                try { controller.close() } catch (e) {}
                winningPort.close()
                return
              }
              // Support ArrayBuffer/Uint8Array/Blob
              try {
                // Preserve exact typed-array views so subarray offsets/lengths are kept.
                if (chunk instanceof Uint8Array) {
                  controller.enqueue(chunk)
                } else if (chunk instanceof ArrayBuffer) {
                  controller.enqueue(new Uint8Array(chunk))
                } else if (chunk && chunk.buffer instanceof ArrayBuffer) {
                  // Handle other typed arrays / subarrays: use byteOffset/byteLength
                  try {
                    const ta = new Uint8Array(chunk.buffer, chunk.byteOffset || 0, chunk.byteLength || chunk.buffer.byteLength)
                    controller.enqueue(ta)
                  } catch (e) {
                    // Fallback: copy full buffer if view construction fails
                    controller.enqueue(new Uint8Array(chunk.buffer))
                  }
                } else if (chunk instanceof Blob) {
                  const buf = await chunk.arrayBuffer()
                  controller.enqueue(new Uint8Array(buf))
                } else if (typeof chunk === 'string') {
                  controller.enqueue(new TextEncoder().encode(chunk))
                }
              } catch (e) {
                try { controller.error(e) } catch (err) {}
              }
            }
          },
          cancel() {
            // Client aborted the request
            try { winningPort.postMessage({ cancel: true }); winningPort.close() } catch (e) {}
          }
        })

        return new Response(rs, { status, headers })
      })()
    )
  } catch (e) {
    // Let browser handle the request normally
  }
})
