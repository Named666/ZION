# ZIT-08 — Optional Encryption and Browser Serving

| Field | Value |
| --- | --- |
| ZIT | 08 |
| Title | Optional Encryption and Browser Serving |
| Status | Experimental / Optional |
| Layer | Optional application profiles |
| Requires | ZIT-01, ZIT-04 |
| Depends on | ZIT-01, ZIT-02, ZIT-04 |
| Supersedes | — |

## Abstract

This document covers two optional features that are not required for core ZION
interoperability: a shared-key encryption helper for application payloads, and a
browser serving profile that exposes verified torrent files over HTTP through a
service worker.

Neither feature changes the wire protocol in ZIT-01 through ZIT-07. A peer that
does not implement this document can still discover, signal, and exchange
content with a peer that does, because the core does not negotiate either
feature.

> **Status warning.** The encryption helpers are experimental and are not used by
> the reference signaling or WIRE paths. The browser serving profile is a local
> HTTP mapping, not a ZION wire protocol. Implementations that require
> confidentiality or HTTP compatibility must treat this document as a profile
> they opt into explicitly.

## 1. Encryption helper

### 1.1 Scope

The helper provides:

- an ECDH shared secret between two Nostr identities;
- a 32-byte symmetric key derived from that secret;
- AES-256-GCM encryption and decryption with an optional additional-authenticated-
  data (AAD) value.

It does **not** provide:

- a negotiated cipher suite;
- a wire envelope;
- replay protection;
- identity binding;
- forward secrecy;
- protection of WebRTC SDP or ICE candidates.

The relay still sees signaling metadata. WIRE still sees plaintext unless an
application wraps payloads itself.

### 1.2 Key agreement

Given a local 32-byte secp256k1 secret key `a` and a peer's 32-byte Nostr
x-only public key `B`:

```text
P        = lift_x_even(B)          # BIP-340 x-only lift, even-y point
S        = P * a                   # secp256k1 scalar multiplication
shared   = compressed(S)[1..33]    # 32-byte x-coordinate of S
key      = SHA-256(shared)         # 32-byte AES-256 key
```

`lift_x_even` interprets the 32-byte value as an x-coordinate and selects the
point with even y, as BIP-340 does. The shared point MUST NOT be the point at
infinity. The private scalar MUST be in `[1, n-1]` where `n` is the secp256k1
curve order.

The same key results from either side:

```text
SHA-256(x(a * lift_x_even(B))) == SHA-256(x(b * lift_x_even(A)))
```

because both compute the same shared point up to sign, and the x-coordinate is
sign-independent.

The helper returns both values:

```text
deriveSharedKey(privateKey, peerPublicKey) -> { sharedSecret, key }
```

`sharedSecret` is the 32-byte x-coordinate. `key` is `SHA-256(sharedSecret)`.
Applications SHOULD use `key` and treat `sharedSecret` as internal key material.

> **Reference implementation defect.** At the time of this draft, the helper
> parses the 32-byte x-only public key with a SEC1 point decoder
> (`Point.fromHex(toHex(peerPublicKey))`). With the pinned
> `@noble/secp256k1` version, that decoder expects a 33-byte compressed or
> 65-byte uncompressed point and throws for ordinary 32-byte Nostr keys. A
> conforming implementation MUST perform the BIP-340 x-only lift explicitly
> (for example by prefixing `0x02` before decoding) and MUST NOT rely on the
> current helper for interoperability until this is corrected.

### 1.3 AEAD parameters

| Parameter | Value |
| --- | --- |
| Cipher | AES-256-GCM |
| Key | 32 bytes from §1.2 |
| Nonce | exactly 12 bytes |
| Tag | 16 bytes, appended by GCM |
| AAD | optional byte string |
| Plaintext | arbitrary bytes or UTF-8 string |

The helper API is:

```text
encryptWithSharedKey({ message, privateKey, peerPublicKey, sharedKey, nonce, additionalData })
  -> { ciphertext, nonce, key, additionalData }

decryptWithSharedKey({ ciphertext, privateKey, peerPublicKey, sharedKey, nonce, additionalData })
  -> { plaintext, key, additionalData }
```

A caller supplies either `sharedKey` or both `privateKey` and `peerPublicKey`.
If no nonce is supplied, the encryptor generates 12 random bytes. A decryptor
MUST require a nonce; it MUST NOT generate one.

`ciphertext` includes the 16-byte GCM tag. The nonce is not included in the
ciphertext and MUST be transmitted or derived separately. An implementation
MUST reject a nonce whose length is not 12 bytes.

### 1.4 Nonce management

AES-GCM fails catastrophically if the same key and nonce encrypt different
plaintexts. The static ECDH key is long-lived, so nonce uniqueness is the
caller's responsibility.

- A sender MUST use a fresh random 12-byte nonce for every message under a
  given key, or a deterministic counter that never repeats.
- A sender MUST NOT reuse a nonce after a failed or retried send with different
  plaintext.
- A receiver SHOULD cache recent `(sender, nonce)` pairs and reject duplicates
  within the replay window it needs.
- A random 96-bit nonce has a birthday bound; after roughly `2^32` messages
  under one key, the collision risk becomes significant. Long-lived sessions
  SHOULD rotate keys or use a counter.

### 1.5 Optional envelope (not implemented)

If an application needs to put an encrypted blob into a Nostr event, a WIRE
extension, or a file, this document defines an experimental envelope:

```text
+---------+----------------+---------------------------+
| version | nonce (12)     | ciphertext || GCM tag (16) |
+---------+----------------+---------------------------+
| 1 byte  | 12 bytes       | variable                  |
+---------+----------------+---------------------------+
```

`version` is `0x01`. The version byte is not encrypted and MUST be checked
before decryption.

The recommended AAD binds the ciphertext to its context:

```text
AAD = "ZION-ENC-1" || 0x00
      || info_hash (32 bytes)
      || sender_pubkey (32 bytes)
      || recipient_pubkey (32 bytes)
      || message_type (1 byte)
      || session_id (32 bytes, optional)
```

`message_type` is application-defined. A receiver MUST reconstruct the exact
same AAD; otherwise decryption fails. This binding prevents an attacker from
moving a valid ciphertext to a different torrent, peer, or message type.

The envelope is a proposal. The reference implementation does not create or
parse it. Two implementations that use it MUST agree on the AAD layout and the
meaning of `message_type` out of band or in a future ZIT extension.

### 1.6 Security properties and limits

- **Authentication.** GCM authenticates ciphertext and AAD under the shared key.
  It does not authenticate the peer's long-term identity. Identity comes from
  the signed Nostr signaling session.
- **Key compromise.** Static ECDH has no forward secrecy. If either private key
  leaks, every message encrypted under the derived key can be decrypted.
- **Unknown key share.** A peer can claim any public key in signaling only if it
  can sign with the corresponding secret key. Do not accept a public key from
  an unsigned field.
- **Relay visibility.** Encrypting WIRE payloads does not hide the fact that two
  public keys are signaling, nor the content identifier in a discovery
  subscription.
- **Metadata leakage.** Ciphertext length leaks plaintext length. Pad messages
  if length privacy matters.
- **No downgrade protection.** The core has no encrypted/plaintext negotiation.
  An application that requires encryption must reject plaintext explicitly; the
  absence of an envelope must not silently mean "plaintext is acceptable."

## 2. Browser serving profile

### 2.1 Purpose

A browser tab can serve verified torrent files to the same origin over HTTP.
This lets a video element, an image tag, or a download link read content from
the ZION swarm without a native HTTP server.

The profile has three parts:

1. A service worker intercepts requests under a path prefix.
2. The page implements a small message protocol over `MessageChannel`.
3. The page maps the requested path to a file in a tracked torrent and streams
   verified bytes.

This is an application profile. It does not change ZION discovery, signaling,
WIRE, or piece verification.

### 2.2 Registration and scope

The service worker script is registered with the browser:

```js
await navigator.serviceWorker.register(swUrl)
```

The reference helper `getDefaultServiceWorkerURL()` resolves `sw-zion.js`
relative to the module that imports it. A service worker can only control
clients in its registration scope. A serving page should therefore be served
from the same origin and under a scope that covers the content URLs.

The service worker:

- calls `skipWaiting()` on install and `clients.claim()` on activate;
- accepts an explicit `{ type: "ZION_CLAIM_CLIENTS" }` message and replies with
  `{ type: "ZION_CLAIM_COMPLETE" }` or `{ type: "ZION_CLAIM_FAILED", error }`;
- intercepts `fetch` events that are same-origin and whose path starts with
  the stream prefix followed by `/`;
- does not intercept any other path, including a cross-origin request.

Since commit `9c6ad7a`, the stream prefix is `info_hash` resolved relative to
the service worker's registration scope
(`new URL('info_hash', self.registration.scope).pathname`). With the default
scope `/`, the prefix is `/info_hash`, as before. With a scope such as
`/app/`, the prefix is `/app/info_hash`. Since commit `9c6ad7a`, the bare
prefix with no trailing `/` is no longer intercepted; earlier commits
accepted `pathname === '/info_hash'`. §2.3 requires the bare prefix to be
accepted, so this is a non-normative implementation gap. The page helper's
`pathname` option still does not change what the service worker intercepts.

### 2.3 URL mapping

A request has the form:

```text
/info_hash/<info-hash>/<file-path>
```

- `<info-hash>` is the 64-hex ZIT-02 torrent identifier, compared as a string. Lowercase
  is RECOMMENDED; the reference helper does not lowercase it.
- `<file-path>` is one or more path segments. Percent-encoded segments are
  decoded before matching.
- The query string and fragment are not part of the file identity.
- A bare `/info_hash` request, with no trailing `/` or path, MUST always be
  accepted alongside `/info_hash/...`. The service worker MUST intercept it
  and either redirect it to `/info_hash/` or resolve it directly to the
  default entry or directory listing.

Two probe endpoints are handled directly by the service worker without reaching
the page:

| Path suffix | Response |
| --- | --- |
| `/keepalive` or `/keepalive/` | `200 OK`, body `OK` |
| `/cancel` or `/cancel/` | `200 OK`, empty body |

These exist so a media element or player can probe or cancel without waking a
torrent. They are not part of the content identity.

### 2.4 Service-worker to page protocol

For a content request, the service worker:

1. Calls `clients.matchAll({ type: "window", includeUncontrolled: true })`.
2. If no client exists, returns `503` with `No active ZION client`.
3. Creates a separate `MessageChannel` for each client.
4. Posts this message to each client with the port transferred:

```json
{
  "type": "info_hash",
  "url": "https://example.test/info_hash/<hash>/<path>",
  "method": "GET",
  "headers": { "range": "bytes=0-" },
  "destination": "video"
}
```

5. Waits up to 30 seconds for the first client to reply with an object whose
   `status` is a number (including `0`).
6. Uses that object's `status` and `headers` to construct the HTTP response.
7. Streams subsequent messages from the winning port until `null` closes the
   stream.

If no client replies within 30 seconds, the service worker returns `504` with
`ZION ServiceWorker timeout`. Clients that lose the race have their ports
ignored and closed.

After the initial response object, the page sends:

| Message | Meaning |
| --- | --- |
| `ArrayBuffer` | Binary chunk |
| `Uint8Array` | Binary chunk, preserving `byteOffset`/`byteLength` |
| Other typed array | Treated as a byte view |
| `Blob` | Converted to bytes asynchronously |
| `string` | UTF-8 encoded |
| `null` | End of stream |

The service worker builds a `ReadableStream` from these messages. If the
consumer cancels the stream, the service worker posts `{ cancel: true }` to
the page and closes the port, and the page aborts the file iterator.

The service worker forwards a request only to the window client that made it
when `event.clientId` identifies one; otherwise it asks all window clients, as
before.

The initial response object is:

```json
{
  "status": 200,
  "headers": {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": "12345"
  }
}
```

The `status` field is required. The `headers` field is optional but should be an
object of HTTP header names to string values.

### 2.5 Page-side server

`createBrowserServer({ pathname = "/info_hash", allowFile })` returns:

```text
{ pathname, attachTorrent(torrent, opts?), detachTorrent(torrent) }
```

- `attachTorrent` requires `torrent.info_hash` and stores the torrent in a map
  keyed by that string. Attaching the same hash again replaces the entry.
- `detachTorrent` removes the entry for `torrent.info_hash`.
- The page listens for service-worker `message` events with `type === "info_hash"`
  and handles each transferred port.
- `allowFile(file)` is optional. When set, a matched file for which it returns
  a falsy value is answered with `404`, `text/plain`, body `NOTFOUND`.
- When the service worker reports that the consumer cancelled the response, it
  posts `{ cancel: true }` on the port. The page aborts the file read for that
  request. If the torrent was attached with `opts.signal`, either signal aborts
  the read. The port is closed when handling finishes.


A page SHOULD create one browser server per origin. Multiple servers all receive
the same request, and the first valid response wins, so a request can be served
by the wrong server if several are active.

### 2.6 Request handling

The page parses the request URL, strips the prefix, and takes the first segment
as the info hash. The remaining segments form the file path. It percent-decodes
the path and looks up the torrent.

The reference helper matches a file by, in order:

1. exact `file.name`;
2. exact `file.getPath()` or `file.path.join("/")`;
3. percent-decoded `file.name` or path;
4. last path segment;
5. case-insensitive name or path.

This is permissive. A conforming implementation SHOULD normalize and compare the
full relative path and SHOULD reject ambiguous matches (two files with the same
name) rather than serving the first. The permissive fallbacks exist for
compatibility with older file wrappers.

If no torrent is found, the response is `404` with `text/plain` and a body
starting with `NOTFOUND`. If a torrent exists but no file matches, the response
is `404` with the requested path and up to 20 available file names. This is
diagnostic output; a production server SHOULD avoid listing file names to
untrusted callers if the torrent inventory is sensitive.

### 2.7 Response headers

The reference helper emits:

| Header | Value |
| --- | --- |
| `Content-Type` | Media type from the file or extension |
| `X-Content-Type-Options` | `nosniff` (since commit `9c6ad7a`) |
| `Accept-Ranges` | `bytes` |
| `Expires` | `0` |
| `Cache-Control` | `no-cache, no-store, must-revalidate, max-age=0` |
| `Content-Disposition` | `inline; filename*=UTF-8''<encoded name>` |
| `X-File-Length` | File length when known |
| `Content-Length` | Full or range length when known |
| `Content-Range` | `bytes <start>-<end>/<total>` on `206` |

The media type table covers common video, audio, image, and archive extensions;
unknown extensions fall back to `application/octet-stream`.

A serving implementation MUST set `Accept-Ranges: bytes`. It SHOULD set
`Content-Length` when the file length is known. It SHOULD NOT cache content that
may still be downloading.

### 2.8 Range requests

The helper supports a single byte range. If a request contains multiple ranges,
only the first is used.

| Request | Result |
| --- | --- |
| `bytes=0-99` | `206`, bytes 0 through 99 inclusive |
| `bytes=100-` | `206`, bytes 100 through the end |
| `bytes=-500` | `206`, the last 500 bytes |
| `bytes=0-` with known length | `206`, whole file |
| `bytes=100-50` | `416` |
| `bytes=<start>-<end>` with start beyond EOF | `416` |
| malformed range | ignored; full `200` response |

A `416` response carries `Content-Range: bytes */<total>` and
`Content-Length: 0`.

If the total length is unknown and the range is open-ended, the helper returns
`200` without a `Content-Range` header and streams until the file iterator
ends. An implementation that knows the length SHOULD always produce a correct
`206`.

The range bounds are inclusive, as required by HTTP. A file iterator is called
with `{ start, end }` and must yield exactly those bytes.

### 2.9 Methods and streaming

- `GET` streams the file or range.
- `HEAD` returns the same status and headers with no body, then closes.
- Other methods are handled as `GET` by the reference helper. A production
  server SHOULD reject unsupported methods with `405`.

The page streams through the torrent file's async iterator. The iterator is
responsible for selecting pieces, waiting for verified pieces, and slicing
bytes within a piece. The server MUST NOT emit bytes that have not been
verified by the torrent layer (ZIT-05).

The helper copies each chunk before posting it because a chunk may be a view
into a larger `ArrayBuffer`; posting the view without copying can transfer the
whole backing buffer and change the apparent byte length.

### 2.10 Error behavior

| Condition | Response |
| --- | --- |
| No active page client | `503` |
| No page replies within 30 s | `504` |
| Unknown info hash | `404`, body `NOTFOUND` |
| Unknown file | `404`, diagnostic body |
| File rejected by `allowFile` | `404`, body `NOTFOUND` |
| Unsatisfiable range | `416` |
| File iterator throws after headers | stream ends; the HTTP status cannot change |
| Malformed request URL | request falls through or returns `404` |

Once the initial headers have been sent, the server cannot change the status.
An implementation SHOULD validate the torrent, file, and range before sending
the initial response.

### 2.11 Security and privacy

- **Same-origin access.** Any script running on the same origin can request
  `/info_hash/<hash>/<path>` and read the response, subject to the service
  worker's control. Do not serve private content from an origin that runs
  untrusted scripts.
- **Path traversal.** Metadata file paths are untrusted. Normalize the request
  path, reject `..`, empty segments, backslashes, NUL bytes, and absolute
  paths, and only match against the torrent's own file list. Do not map a
  request directly to a filesystem path.
- **Ambiguous names.** The reference helper's last-segment and case-insensitive
  fallbacks can serve the wrong file when names collide. Prefer exact relative
  paths.
- **Directory listing.** The `404` body can reveal file names. Disable the
  diagnostic list in production if that is sensitive.
- **Range abuse.** A client can issue many overlapping ranges. Bound concurrent
  streams and rate-limit range requests.
- **Resource exhaustion.** Each stream holds a port and may hold piece buffers.
  Close ports on cancel and cap concurrent streams.
- **Service-worker lifetime.** The browser can terminate an idle service worker.
  The page must remain open to serve content; a closed tab produces `503`.
- **Content authenticity.** HTTP serving does not add trust. The torrent layer
  verifies pieces; the browser serving layer must not bypass that verification.
- **Caching.** `no-store` prevents a partially downloaded or stale file from
  being cached. Do not weaken it while content is mutable.
- **Encryption.** Browser serving is plaintext HTTP over the origin. Encrypting
  WIRE payloads does not make the served HTTP response confidential from
  same-origin scripts or browser extensions.

## 3. Conformance

An implementation claiming this optional profile:

1. MUST implement §1.2 key agreement with an explicit BIP-340 x-only lift, or
   clearly state that its encryption helper is not interoperable.
2. MUST use AES-256-GCM with a 12-byte nonce and MUST NOT reuse a nonce under
   the same key.
3. MUST require an explicit nonce for decryption.
4. MUST bind ciphertext to its context with AAD if it uses the §1.5 envelope.
5. MUST NOT claim that the core protocol negotiates encryption.
6. MUST register a service worker whose scope covers the served URLs.
7. MUST implement the `/info_hash/<hash>/<path>` mapping, MUST accept a bare
   `/info_hash` request (§2.3), and MUST implement the
   service-worker/page message protocol in §2.4.
8. MUST support `GET`, `HEAD`, and single byte ranges.
9. MUST verify every byte through the torrent layer before serving it.
10. MUST bound concurrent streams and normalize paths before matching files.
11. SHOULD return `405` for unsupported methods.
12. SHOULD reject ambiguous file matches instead of using the reference
    helper's permissive fallbacks.

## 4. Test vectors

### 4.1 Key agreement and AES-GCM

Inputs:

```text
private key A = 0000000000000000000000000000000000000000000000000000000000000003
private key B = 0000000000000000000000000000000000000000000000000000000000000005
public key A  = f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9
public key B  = 2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4
nonce         = 000102030405060708090a0b
plaintext     = "hello" (UTF-8: 68656c6c6f)
```

Using the BIP-340 even-y lift for both public keys:

```text
shared secret = d7924d4f7d43ea965a465ae3095ff41131e5946f3c85f79e44adbcf8e27e080e
AES-256 key   = dd6a73ed4a28f014e1d68cfe3e68fa2690de275bbb46fe365e4a62a6cb341d85
ciphertext    = 8c6d426a7b8d99af65ed4884d715f2874aa0f1740d
```

The ciphertext includes the 16-byte GCM tag. Decrypting it with the same key and
nonce MUST return `68656c6c6f`.

### 4.2 Encrypted envelope

For the same plaintext with empty AAD and a one-byte message type `0x01`:

```text
envelope = 01 000102030405060708090a0b 8c6d426a7b8d99af65ed4884d715f2874aa0f1740d
```

With the AAD from §1.5, the ciphertext changes; the key and nonce stay the same.
An implementation MUST derive the AAD exactly as specified before comparing
test vectors.

### 4.3 Browser request

```text
GET /info_hash/12ba520afc9977a77a3d9042c9f8022abfa7c9a8efcc8e1637cda69130cbcc64/hello.txt
Range: bytes=0-4
```

A correct response is `206` with:

```text
Content-Range: bytes 0-4/17
Content-Length: 5
Content-Type: text/plain
Accept-Ranges: bytes
```

and the body bytes `48656c6c6f`.

A `HEAD` request for the same URL returns the same headers with no body.

## 5. References

- ZIT-01: ZION Protocol Core.
- ZIT-02: Content Metadata and Magnet Links.
- ZIT-04: WIRE Data-Channel Protocol.
- ZIT-05: Swarm and Piece Exchange.
- BIP-340: Schnorr Signatures for secp256k1 (x-only public keys).
- NIST SP 800-38D: Galois/Counter Mode (GCM).
- RFC 9110: HTTP Semantics (range requests, `206`, `416`).
- Service Workers: W3C Service Workers Working Draft.
