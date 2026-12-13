# ZION design review: subscription setup and diagrams

## Problem and rationale

ZION’s module boundaries are already small and legible: `index.js` exposes the toolkit; `dht.js` coordinates relay, peer, session, and torrent state; `tools.js` supplies relay/pool primitives; `signaling.js` creates event templates; `webrtc.js` manages channels; `wire.js` frames messages; `torrent.js` tracks metadata and pieces; and `file.js` streams verified pieces. The design review should preserve those boundaries, avoid adding layers without need, and document the active data path in a source-grounded, maintainable form.

Direct source inspection confirms a small consolidation opportunity in `dht.js`: setup paths repeatedly invoke the same pair, `subscribeSignaling()` and `_subscribeOwnAnnouncements()`, from initial relay setup, delayed identity setup, `setRelays()`, and `setRelay()`. Consolidate only this repeated orchestration into one private helper, retaining each caller’s existing readiness and `autoSubscribe` conditions. Do not fold in subscription internals or change their policies.

Existing documentation has inline SVG diagrams in `docs/architecture.html`, while `docs/index.html` has a separate overview diagram. Replace neither page as part of this work. Add one linked Markdown guide with Mermaid architecture and transfer-flow diagrams, keeping the claims aligned with source.

## Scope

### In scope

- Add focused regression coverage for the subscription paths and their `autoSubscribe` behavior.
- Make at most one DHT refactor: extract the repeated pair of subscription calls into a private orchestration helper, if the behavior tests confirm the current contracts.
- Add `docs/design-map.md` with two Mermaid diagrams: module architecture and the main seed-to-download flow.
- Link the new guide from `README.md`.

### Out of scope

- Any public API, event, relay, signaling, WebRTC, WIRE, torrent, or file-streaming behavior changes.
- Reworking subscription internals, retry/cleanup policies, or other DHT duplication.
- Broader audits, cleanup, or architectural layering.
- Replacing or editing existing HTML diagrams.
- New transfer, RTC, WIRE, or browser behavior tests; those areas are unchanged.

## Acceptance criteria

Each criterion maps to a future focused test or review check.

### Focused test commands

- **Red (subscription behavior):** `node --test --test-name-pattern="relay|identity|subscription|subscription replacement|destruction" tests/relay-subscription-paths.mjs`
- **Green (subscription behavior):** the same command after implementation, followed by `node --test tests/relay-subscription-paths.mjs`.
- **Red/green (documentation):** `node --test --test-name-pattern="README|Mermaid|design map|relay" tests/design-docs.mjs`
- **Final suite:** `npm test` after the focused red/green checks pass.

The two focused test files are the only behavioral/doc-test targets added by this spec.

1. **Single relay setup.** Given a DHT with a connected single relay and a ready identity, when relay setup completes with automatic subscriptions enabled, then the active signaling subscription uses kind `21600` and the local-announcement subscription uses kind `30600` filtered to the local author.  
   **Future test:** `tests/relay-subscription-paths.mjs` — `single relay setup subscribes to signaling and own announcements`.

2. **Pooled relay setup.** Given a DHT configured with a pool and relay URLs, when automatic subscription setup completes, then both subscription types are made through the pool for the configured relays with their respective filters.  
   **Future test:** `tests/relay-subscription-paths.mjs` — `pool setup subscribes to signaling and own announcements`.

3. **Delayed identity.** Given a signer whose public key resolves after relay setup, when identity setup completes and automatic subscriptions are enabled, then both subscriptions use the resolved public key; no subscription is attempted with a missing identity.  
   **Future test:** `tests/relay-subscription-paths.mjs` — `delayed identity starts subscriptions after the key resolves`.

4. **Automatic subscriptions disabled.** Given `autoSubscribe: false`, when initialization and delayed identity setup complete, then neither automatic subscription is created.  
   **Future test:** `tests/relay-subscription-paths.mjs` — `autoSubscribe false suppresses initialization subscriptions`.

5. **Explicit relay change.** Given `autoSubscribe: false`, when the caller explicitly invokes `setRelay()` or `setRelays()`, then the configured relay path continues to create both subscriptions as it does today. The refactor must not turn the initialization option into a blanket prohibition on explicit relay changes.  
   **Future test:** `tests/relay-subscription-paths.mjs` — `explicit relay changes subscribe when autoSubscribe is false`.

6. **No contract drift.** Given any covered setup path, when the orchestration is consolidated, then existing subscription replacement, own-subscription idempotence, relay readiness, and destruction guards remain unchanged; no public export or method signature changes.
   **Test assertions in `tests/relay-subscription-paths.mjs`:**
   - **Relay readiness:** with a pending `_relayReadyPromise`, call `_ensureIdentity()` or the initialization path and assert neither `_signalingSub` nor `_ownAnnouncementSub` is created before the relay promise resolves. After resolution, assert the active final subscriptions use the resolved relay state and resolved public key, and that no subscription is created with a missing/invalid public key. Do not assert an exact intermediate call count across readiness races.
   - **Subscription replacement:** call `subscribeSignaling()` twice with a fake relay/pool. Assert the first signaling subscription is closed through `close()` or `unsub()`, removed from `_subscriptions`, and no longer assigned to `_signalingSub`; assert the second subscription becomes `_signalingSub` and remains in `_subscriptions`. Calling `_subscribeOwnAnnouncements()` twice before/after ready must retain the same `_ownAnnouncementSub` and must not create a second own-announcement subscription.
   - **Destruction guards:** mark a setup path destroyed before relay/identity completion and assert completion does not create or return an active subscription. Assert `destroy()` closes every entry in `_subscriptions`, closes `_signalingSub`/`_ownAnnouncementSub` as applicable, sets `_destroyed`, and clears `_signalingSub`/`_ownAnnouncementSub`; a subsequent `destroy()` call is idempotent.
   - **Public contract review assertion:** compare the exported DHT constructor/factory surface and `setRelay()`, `setRelays()`, `subscribeSignaling()`, and `_subscribeOwnAnnouncements()` method presence/signatures against the exact source-confirmed baseline below; assert no public export or method signature changes.
   - **Exact public baseline (verified from `dht.js` and `index.js`):**
     - Exported constructors/factories: `export class DHT extends EventEmitter` has `constructor(npub, opts = {})`; `export function NostrDSHT(input, options)` returns `new NostrClient(input, options)`; `export class ZION extends NostrClient` has no declared constructor and inherits `NostrClient.constructor(input, options = {})`.
     - `async setRelay(relay)`; parameter type contract: `Relay|string`.
     - `async setRelays(relayInput)`; parameter type contract: `Relay|SimplePool|string|Array<string|Relay>`.
     - `subscribeSignaling()`; no parameters; its source-confirmed return shape is a subscription, `null`, or an unchanged rejection result.
     - `_subscribeOwnAnnouncements()`; no parameters; it is private DHT orchestration and its source-confirmed return shape is the existing own-announcement subscription or `null`.

7. **Maintainable, linked diagrams.** Given the documentation update, when a reader follows the link from `README.md`, then `docs/design-map.md` contains exactly the architecture and transfer-flow Mermaid diagrams and describes the relay as the discovery/signaling path, not the content-data path. It must show the source-confirmed module roles and main flow: seed hashes/imports pieces before kind-30600 announcement; download uses DHT discovery by `#d`, signed kind-21600 signaling, WebRTC/WIRE exchange, and SHA-256 block validation.  
   **Future test:** `tests/design-docs.mjs` — `README links the source-grounded Mermaid design map`; source-claim accuracy is additionally checked against the named modules during review.

## Public contracts and behavior constraints

- The change is private to DHT orchestration; do not alter exported names, constructor options, method signatures, event shapes, or wire formats.
- `INDEX.md`, `learnings.md`, and `tasks.md` remain unchanged by this work.
- Preserve the distinct existing gates: initial setup and delayed identity honor `autoSubscribe !== false`; explicit `setRelay()` / `setRelays()` continue to subscribe when called, including when that option is false.
- Preserve single-relay and pool routing, configured relay lists, the signaling filter (`kinds: [21600]`, recipient `#p`), and the own-announcement filter (`kinds: [30600]`, local author).
- Preserve `subscribeSignaling()` replacement/cleanup and `_subscribeOwnAnnouncements()` idempotence. Do not impose a new exact call-count guarantee across asynchronous readiness races.
- Do not claim that relay events carry torrent bytes, that the WebRTC link guarantees peer trust, or that the ZION-specific 64-hex magnet is standard BitTorrent v1.

## Edge cases and non-goals

- Cover one relay, a pool/multiple configured relays, identity arriving after relay readiness, and `autoSubscribe: false`.
- Keep behavior during relay connection failure, destruction, stale-announcement cleanup, and concurrent readiness consistent with the existing implementation; no new policy is proposed for them.
- Do not add tests for unchanged transfer, RTC, WIRE, or browser behavior.
- Mermaid documentation must distinguish control-plane rendezvous from the direct data plane and avoid implying that every application uses every module.

## Delivery slices and dependencies

1. **Capture subscription behavior with focused tests** in `tests/relay-subscription-paths.mjs`. Cover criteria 1–5 against the existing entry points. This slice is first so the current behavior is recorded before refactoring.
2. **Extract the private subscription orchestration helper** in `dht.js`, preserving every caller’s conditions and sequencing. Depends on slice 1; run the focused tests and `npm test`.
3. **Document the architecture and transfer flow** in `docs/design-map.md`, link it from `README.md`, and validate the link/diagram landmarks with `tests/design-docs.mjs`. Independent of slices 1–2; verify each statement against the implementation modules.

## Evidence reviewed

- `dht.js`: `_initRelays()`, `_ensureIdentity()`, `setRelays()`, `setRelay()`, `subscribeSignaling()`, and `_subscribeOwnAnnouncements()`.
- `index.js`, `tools.js`, `signaling.js`, `webrtc.js`, `wire.js`, `torrent.js`, and `file.js`: module boundaries and the seed/download flow summarized above.
- Existing regression tests: `tests/stale-announcement-deletion.mjs` and `tests/publish-routing.mjs`; package test command: `node --test tests/*.mjs`.
- Existing diagrams: `docs/architecture.html` and `docs/index.html`; neither needs modification for the proposed Markdown guide.
