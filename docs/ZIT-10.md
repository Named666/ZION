# ZIT-10: MLS Group Messaging over Nostr

| Field | Value |
| --- | --- |
| ZIT | 10 |
| Status | Draft |
| Layer | Messaging and security |
| Requires | ZIT-01, ZIT-07 |
| Depends on | RFC 9420, NIP-01, NIP-09, NIP-17, NIP-42, NIP-44, NIP-59, NIP-65, Cordn specs 00–03 |

## Abstract

This document defines a draft profile for using Messaging Layer Security (MLS)
with Nostr relays. Clients create and process MLS state locally. Signed Nostr
events publish KeyPackages, carry encrypted group traffic, and deliver
Welcomes. The Nostr Chord DSHT selects the relay set for each group stream and
locates a user's KeyPackages. Relays store and forward events. They do not
manage MLS state or act as trusted coordinators.

The profile follows Cordn's MLS group metadata extension, Nostr-shaped
application envelope, and exporter-sealed group payload formats where those
are defined. It replaces Cordn's ContextVM coordinator transport with ordinary
Nostr relay operations and Chord DSHT routing. Nostr does not provide Cordn's
per-group coordinator cursor. This document defines client-side event
collection and deduplication and records the resulting availability and
ordering limits.

This is a research draft. The event-kind assignments below are provisional.
They require review and registration before independent implementations claim
interoperability.

## 1. Scope and design

This ZIT defines the Nostr transport binding and the profile choices needed to
interoperate with Cordn-style MLS groups. It does not replace RFC 9420 or
define a new group key agreement protocol.

The protocol boundary is:

1. MLS clients own KeyPackage generation, credential validation, group state,
   message processing, and key deletion.
2. Nostr relays accept, store, and serve signed events according to their local
   policies. They MUST treat group-event content as opaque.
3. The Chord DSHT supplies relay candidates for a 32-byte routing key. It does
   not authenticate group members, validate MLS messages, guarantee event
   storage, or establish a total order.
4. NIP-01 event signatures authenticate the outer Nostr event. MLS
   authentication establishes the identity and membership of a group-message
   sender.

This profile does not use ContextVM. Clients use NIP-01 `EVENT`, `REQ`, and
`CLOSE` messages with selected relays. A client MAY use NIP-42 when a relay
requires authentication.

## 2. MLS and identity profile

### 2.1 MLS version and ciphersuite

Groups MUST use MLS 1.0 as specified by [RFC 9420](https://www.rfc-editor.org/rfc/rfc9420.html).
The TLS presentation-language encodings defined by RFC 9420 are carried as
binary values. A Nostr `content` field carrying binary data uses standard
Base64 with padding.

Implementations MUST support ciphersuite `0x0001`,
`MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`. A group MAY use another RFC
9420 ciphersuite only when every member supports it and the group advertises
it in its KeyPackages.

### 2.2 Nostr identity in MLS credentials

The initial identity profile uses MLS `BasicCredential`.

- The credential `identity` field MUST contain the raw 32-byte x-only Nostr
  public key. It MUST NOT contain `npub` text or 64-character hexadecimal
  text.
- When represented in a NIP-01 event, that same identity MUST appear as the
  64-character lowercase hexadecimal `pubkey` value.
- An MLS leaf's signing key MUST be generated for MLS and MUST NOT be the
  account's Nostr identity key. The account key signs KeyPackage publication
  events. The MLS key signs MLS objects.
- A client MUST reject a KeyPackage publication if its Nostr event author does
  not match the raw identity in the contained KeyPackage credential.
- A client adding a member MUST validate the KeyPackage and its MLS signature
  according to RFC 9420. A valid Nostr event signature does not replace MLS
  validation.

Cordn spec 00 leaves the canonical BasicCredential encoding to be fixed by its
implementations. This ZIT resolves that choice to the raw 32-byte Nostr public
key, which gives all implementations one byte representation.

### 2.3 Self-contained Welcomes

For this profile, group creation MUST require the RFC 9420 `ratchet_tree`
GroupInfo extension, type `0x0002`, through `required_capabilities`. Every
KeyPackage used to add a member MUST advertise support for this extension.
Each Welcome MUST carry the ratchet tree in its GroupInfo so a joiner can
initialize MLS without trusting an unauthenticated tree fetched from a relay.

### 2.4 Group metadata extension

When a group uses shared Cordn presentation metadata, it MUST use the
`cordn_group_metadata` GroupContext extension from [Cordn spec 01](https://github.com/Cordn-msg/cordn/blob/master/spec/01.md)
with extension type `0xC04D` and its defined version 1 encoding. The extension
is optional. A group using it MUST ensure every member supports it through
the MLS capability rules. Implementations MUST preserve other active
GroupContext extensions when updating group metadata.

## 3. Cordn compatibility

This profile aims for the following compatibility with the linked Cordn
specifications.

| Cordn surface | ZIT-10 behavior |
| --- | --- |
| `spec/01.md` group metadata | Uses `cordn_group_metadata` `0xC04D` byte-for-byte when present. |
| `spec/02.md` application envelope | Uses its unsigned NIP-01-shaped JSON envelope and `id` calculation. |
| `spec/03.md` sealed payload | Uses exporter label `cordn`, context `group-payload`, 32-byte key, ChaCha20-Poly1305, a 12-byte nonce, empty AAD, and standard padded Base64. |
| `spec/00.md` identity and publication | Uses BasicCredential identity binding and signed KeyPackage publication. Nostr event signatures carry the publication proof. |
| `spec/00.md` coordinator API and cursors | Replaced by Nostr events and Chord relay selection. Nostr supplies no equivalent canonical per-group cursor. |

The delivery `gid` remains distinct from the MLS `group_id`. This ZIT defines
its derivation in Section 4. Applications MUST NOT treat Nostr event IDs or
relay timestamps as Cordn message cursors.

## 4. Group delivery identifier and Chord routing

### 4.1 Delivery identifier

An MLS group MUST use a 32-byte `group_id` generated with a cryptographically
secure random generator. The Nostr delivery group identifier `gid` is
calculated as:

```text
gid = SHA-256(UTF8("ZIT-10 gid v1") || 0x00 || group_id)
```

The `gid` is encoded as 64-character lowercase hexadecimal when carried in a
Nostr tag. It is a delivery address, not an MLS identity or secret. It MUST
NOT be substituted for the raw MLS `group_id` inside MLS messages.

Publishing `gid` makes group traffic linkable to observers that can see the
events. It does not reveal the random MLS `group_id`, but a party that learns
that value can calculate and recognize its `gid`.

### 4.2 Relay set

The Chord DSHT MUST use the ring and relay-identity rules in
[ZIT-07 §8](docs/ZIT-07.md#8-nostr-chord-dsht-integration). The lookup key for a
group is the 32 raw bytes of `gid`. A client MUST NOT hash the `gid` again for
ring placement.

For a converged global membership view, the group relay set is the first three
distinct eligible relay nodes in clockwise order, beginning with the Chord
successor of `gid`. A relay's NIP-11 `self` identity is its 32-byte node ID.
Duplicate node IDs and duplicate relay endpoints MUST be removed. If fewer
than three eligible nodes exist, the set contains all available nodes.

The `<36 ms`, `<72 ms`, and `<216 ms` nested views and global fallback in
ZIT-07 are lookup widening stages. They MUST NOT create a different ring
coordinate or a different placement rule. A client MUST continue to global
fallback when it cannot resolve the group relay set at a narrower tier. Relay
latency and event-fetch time are separate measurements.

The relay set is recomputed when the admitted DSHT membership changes. A
client SHOULD retain former group relays as read hints for history retrieval
while they remain available. A NIP-65 relay list, a relay URL in a Welcome,
or a user-configured relay MAY be used as an additional hint, subject to local
relay policy. A hint does not prove that the relay stores the event.

Three is the initial ZIT-10 replication target. It is a routing target, not a
Byzantine fault threshold or a durability guarantee. Each target's NIP-01
`OK` response describes only that relay's handling of the published event.

### 4.3 User KeyPackage routing

KeyPackage lookup and publication use the raw 32-byte account public key as
the Chord routing key, following ZIT-07's author-key coordinate. The resolved
relay set is used to publish and query KeyPackage events for that account.
Implementations MAY also publish to the account's NIP-65 write relays. A
KeyPackage lookup MUST verify the event and its MLS contents even when it is
returned by an admitted Chord relay.

## 5. Provisional Nostr event kinds

This draft assigns the following local event kinds:

| Kind | Use | NIP-01 behavior |
| --- | --- | --- |
| `8442` | Sealed MLS group message | Regular event |
| `8443` | KeyPackage publication | Regular event |
| `8444` | Unsigned Welcome rumor inside NIP-59 | Not published by itself |

Kinds `8442` and `8443` are in NIP-01's regular-event range and are expected
to be stored by relays. A ZIT-10 client MUST NOT publish a kind `8444` rumor
directly. It is carried only inside a standard NIP-59 gift wrap.

These assignments deliberately do not reuse kinds `443`–`445` from the
NIP-EE/Marmot family. NIP-EE is currently marked unrecommended and points to
the Marmot Protocol as its successor. Those transports use different event
shapes and exporter parameters. ZIT-10 does not claim wire interoperability
with NIP-EE or Marmot.

## 6. KeyPackage publication

A published KeyPackage is a NIP-01 event of kind `8443` with this shape:

```json
{
  "kind": 8443,
  "pubkey": "<account public key, 64 lowercase hex characters>",
  "created_at": 1700000000,
  "tags": [
    ["i", "<KeyPackageRef, lowercase hex>"],
    ["mls_protocol_version", "1.0"]
  ],
  "content": "<standard padded Base64 of TLS-serialized MLS KeyPackage>",
  "id": "<NIP-01 event id>",
  "sig": "<NIP-01 signature by the account key>"
}
```

The `i` tag MUST contain the MLS `KeyPackageRef` computed by the MLS
implementation, encoded as lowercase hexadecimal. The `content` MUST contain
the public MLS `KeyPackage` object. It MUST NOT contain a private
`KeyPackageBundle` or any private key material. The `mls_protocol_version`
tag MUST be `1.0`. Implementations MAY add tags needed for relay access
control, such as NIP-70's `-` tag, but MUST NOT change the meaning of the
required fields.

Before use, a receiving client MUST:

1. Verify the NIP-01 event ID and signature.
2. Decode the content using standard padded Base64 and parse exactly one MLS
   `KeyPackage` object.
3. Validate the MLS object and recompute its `KeyPackageRef`.
4. Compare the computed reference with the `i` tag.
5. Compare the KeyPackage BasicCredential identity with the event `pubkey`.

The KeyPackage is intended for one-time use unless its MLS extensions mark it
as a last-resort KeyPackage. Last-resort use and non-destructive retrieval
MUST follow Cordn spec 00 and RFC 9420.

An owner MAY remove a publication with a NIP-09 kind `5` deletion request
referencing its event ID. A client MUST NOT treat deletion as proof that every
relay removed its copy. An owner SHOULD publish replacement KeyPackages
before expected recipients need them.

## 7. Welcome delivery

Each MLS Welcome is delivered to each joining account using standard
[NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) gift-wrap
processing. The unsigned inner rumor is a kind `8444` Nostr-shaped event.

- Its `pubkey` is the inviter's Nostr account public key.
- Its `content` is standard padded Base64 of the TLS-serialized MLS `Welcome`
  message.
- It MUST contain exactly one `e` tag naming the signed kind `8443`
  KeyPackage event used for the invitation.
- It MUST contain exactly one `relays` tag listing the resolved group relay
  URLs as Welcome hints.
- It MUST have a valid NIP-01 event ID and MUST NOT have a `sig` field.

The sender MUST wait until the Commit that adds the new member has met the
publish rule in Section 10 before sending its Welcome. The sender MUST create
one NIP-59 kind `1059` gift wrap per joining account. It MUST publish to the
recipient's NIP-17 inbox relays when a kind `10050` list is available. If no
inbox relay is known or those relays are unavailable, it MUST attempt the
relay set resolved from the recipient's account key and MAY use other
configured hints. The sender MUST apply local privacy and relay-access policy
to all destinations.

The joining client MUST validate the NIP-59 layers and the Welcome rumor
before passing the Welcome to its MLS implementation. It MUST verify that the
verified kind `13` seal author matches the rumor `pubkey`. It MUST ensure the
`e` tag refers to a KeyPackage publication for its own Nostr identity and
that the KeyPackageRef used to process the Welcome matches that publication.
Welcome relay hints are advisory. The joining client MUST resolve the group
route through Chord DSHT or use another locally approved source before
publishing subsequent group messages.

The GroupInfo in a Welcome MUST contain the `ratchet_tree` extension required
by Section 2.3. A client MUST reject a Welcome that omits it.

## 8. Group-message event

All MLS Proposals, Commits, and Application messages are carried in signed
kind `8442` events. A group event has exactly one `h` tag and no other tag in
this draft:

```json
{
  "kind": 8442,
  "pubkey": "<fresh ephemeral Nostr public key>",
  "created_at": 1700000000,
  "tags": [["h", "<gid, 64 lowercase hex characters>"]],
  "content": "<standard padded Base64 of SealedPayload>",
  "id": "<NIP-01 event id>",
  "sig": "<NIP-01 signature by the fresh ephemeral key>"
}
```

The sender MUST generate a fresh Nostr keypair for every kind `8442` event
and MUST NOT reuse it. This event key does not establish the MLS sender
identity. A receiver MUST verify the outer event ID and signature before
attempting to decode or decrypt its content. The sender SHOULD erase the
ephemeral private key after signing the event.

### 8.1 Sealed payload

Let `M` be the TLS-serialized MLS `MLSMessage` bytes. The sender MUST derive
and seal the payload using the Cordn spec 03 parameters:

```text
key        = MLS-Exporter(epoch_secret, "cordn", UTF8("group-payload"), 32)
nonce      = 12 cryptographically random bytes
ciphertext = ChaCha20-Poly1305.encrypt(key, nonce, M, empty_bytes)
content    = Base64_standard_padded(nonce || ciphertext)
```

`ciphertext` includes the 16-byte authentication tag. A valid decoded payload
is at least 28 bytes. The nonce MUST NOT be reused with the same exporter key.
The receiver MUST reject malformed Base64, a short payload, or a payload that
fails AEAD verification.

Application messages and Proposals MUST use the exporter secret of the
sender's current epoch. A Commit MUST use the exporter secret of the epoch it
transitions from. The receiver MUST select the same epoch rules before
decrypting. No NIP-44 layer is applied to kind `8442` content.

The `h` tag, Nostr timestamp, event ID, and relay URL are not AEAD associated
data. They MUST NOT be used as evidence of MLS authorship, epoch order, or
message validity.

## 9. Application-message envelope

An MLS Application message payload MUST be the UTF-8 encoding of the
Nostr-shaped envelope in Cordn spec 02. It contains `id`, `pubkey`,
`created_at`, `kind`, `tags`, and `content`, and MUST NOT contain `sig`.

The receiver MUST recompute the NIP-01 event ID from the envelope fields and
reject a mismatch. The envelope `pubkey` MUST equal the account identity in
the authenticated MLS sender's BasicCredential. The envelope is not
self-authenticating. MLS provides sender authentication.

Applications SHOULD reuse Nostr kind and tag conventions when their meanings
fit. For example, clients may use kind `9` for chat messages, kind `1111`
for threaded replies, and kind `7` for reactions, as Cordn spec 02 describes.
The inner envelope MUST NOT include the `sig` field. The outer routing `h`
tag belongs to the kind `8442` event and MUST NOT be copied into the inner
envelope solely to identify its group.

## 10. Publication, fetch, and local ordering

### 10.1 Publishing group messages

Before publishing a group message, the client MUST resolve the group relay
set for `gid` and apply local relay policy. It SHOULD publish the same signed
kind `8442` event to all three resolved relays. Each relay response MUST be
tracked separately. A single `OK` proves acceptance only at the named relay.

A sender MUST NOT treat an event as published if every target rejects it or
times out. For a locally generated Commit, the sender MUST keep the Commit
pending and MUST NOT apply it to canonical group state until at least one
target returns an `OK` for the event. This follows RFC 9420's publish-before-
apply requirement. If some targets fail, the client SHOULD retry them and
report partial relay coverage. The sender MUST send associated Welcomes only
after the Commit's publish condition succeeds.

### 10.2 Fetching and deduplication

A client MUST subscribe to group events from the resolved group relay set
using a filter equivalent to:

```json
{"kinds": [8442], "#h": ["<gid>"]}
```

To reduce gaps during reconnect, clients SHOULD establish live subscriptions
and perform a backfill with overlapping time ranges. A `since` value MAY be
used as a backfill hint. It is not a durable cursor. Relays may prune events,
apply limits, or return partial history. `EOSE` means only that a relay has
finished its stored replay for that request.

Clients MUST verify every event, match it against the requested filter
locally, and deduplicate identical outer events by NIP-01 event ID. After
opening the sealed payload, clients MUST also deduplicate repeated MLS bytes
using:

```text
message_ref = SHA-256(UTF8("ZIT-10 message v1") || 0x00 || gid || M)
```

This inner reference prevents a republished copy of the same MLS message from
being applied twice when a sender wraps the same bytes in a fresh Nostr event.
Relay order, subscription arrival order, and `created_at` MUST NOT replace
MLS protocol validation.

### 10.3 Commit conflicts

RFC 9420 requires an application-defined way to resolve valid Commit messages
from the same prior epoch. The Nostr relay set does not provide a lock or
total order. ZIT-10 uses the following deterministic candidate rule for a
common set of valid candidate messages:

1. For each valid Commit `M` based on the same prior epoch, calculate
   `commit_ref = SHA-256(UTF8("ZIT-10 commit v1") || 0x00 || M)`.
2. The lexicographically smallest 32-byte `commit_ref` is the canonical
   candidate among those currently known to the client.
3. Event IDs, event timestamps, relay identities, and relay arrival order MUST
   NOT participate in this choice.
4. A client that discovers a lower-ranked candidate after applying another
   Commit MUST enter recovery, restore the retained predecessor state, and
   reprocess retained MLS input on the selected branch. If the required state
   is no longer available, the client MUST stop applying group messages and
   require a verified recovery or rejoin path.

This rule gives clients the same choice when they have the same candidate set.
It does not prove that the candidate set is complete. A relay may withhold an
event, and clients may temporarily observe different branches. Clients MUST
retain enough prior state to handle the configured recovery window and MUST
delete superseded secrets promptly once no longer needed. An application
MUST make unresolved conflicts visible as incomplete synchronization.

### 10.4 No coordinator cursors

Nostr does not provide Cordn's monotonic per-group coordinator cursor or
bounded snapshot pagination. Clients SHOULD persist observed event IDs and
perform overlapping backfills. They MUST NOT derive a cursor from a message
ID, relay timestamp, `EOSE`, or Chord position. A message's Cordn envelope
`id` remains its canonical application reference, and a relay-local cursor, if
offered by a relay, remains local to that relay.

## 11. Security and privacy considerations

- MLS confidentiality, sender authentication, forward secrecy, and
  post-compromise security depend on correct RFC 9420 processing, persistent
  MLS ratchet state, and timely Commit delivery. Nostr routing does not add
  those properties.
- Relays can observe `gid`, event timing, event size, relay destinations, and
  the fact that events belong to one pseudonymous stream. Fresh outer event
  keys reduce direct author linkage but do not hide network-level timing or
  IP metadata.
- The `gid` is a stable public routing identifier. Its hash derivation hides
  the raw MLS group ID from passive observers that do not know it, while
  still allowing traffic correlation.
- A valid outer signature proves only that the event was signed by its outer
  key. Membership and sender identity come from MLS after successful
  processing.
- Chord membership, NIP-11 identities, relay hints, and relay responses are
  not proof of honest storage or availability. Clients MUST apply relay
  allowlists, URL safety rules, size limits, retry limits, and local privacy
  policy.
- NIP-59 Welcomes reveal recipient routing metadata to relays that store or
  serve their gift wraps. Clients SHOULD prefer recipient inbox relays that
  protect gift-wrap access and support NIP-42 where required.
- KeyPackages are public and may be replayed or substituted by malicious
  relays. Event signature, KeyPackageRef, MLS signature, identity-binding,
  expiry, and last-resort checks remain mandatory.
- A relay can suppress or delay Commits. This can stall a group or cause
  different clients to observe different candidates. The deterministic
  Commit rule does not provide consensus across a partition.
- The extra Cordn exporter seal wraps an MLS message that is itself usually
  encrypted. It is retained for Cordn payload compatibility and does not
  remove the need for MLS validation.

## 12. Conformance requirements

A ZIT-10 implementation MUST:

1. Implement MLS 1.0 and ciphersuite `0x0001`.
2. Use raw 32-byte Nostr public keys in Cordn BasicCredential identities.
3. Verify NIP-01 event IDs and signatures before using outer event fields.
4. Publish and validate kind `8443` KeyPackage events without exposing private
   KeyPackage bundle material.
5. Route group traffic using the derived `gid` and the ZIT-07 Chord ring
   contract.
6. Seal and open kind `8442` payloads with the exact Cordn spec 03 exporter
   parameters, serialization, and epoch rules.
7. Preserve Cordn spec 02 envelope semantics and verify the inner event ID and
   sender identity binding.
8. Use NIP-59 for kind `8444` Welcome rumors and never publish the rumor by
   itself.
9. Treat relay acknowledgements, event history, and `EOSE` as relay-local
   evidence. Report partial routing or incomplete synchronization.
10. Implement RFC 9420 Commit conflict handling and the candidate rule in
    Section 10.3.

Before claiming interoperability, independent clients MUST exchange test
KeyPackages, add a member, deliver a NIP-59 Welcome, exchange all three MLS
message classes, and recover after duplicate events, event rewrapping, relay
loss, out-of-order delivery, a missing history page, and concurrent Commits.
Tests MUST include the `gid` derivation and exporter-seal byte vectors.

## 13. References and related protocols

- [RFC 9420, The Messaging Layer Security Protocol](https://www.rfc-editor.org/rfc/rfc9420.html)
- [NIP-01, Basic protocol flow and event kinds](https://github.com/nostr-protocol/nips/blob/master/01.md)
- [NIP-09, Event deletion](https://github.com/nostr-protocol/nips/blob/master/09.md)
- [NIP-17, Private direct messages](https://github.com/nostr-protocol/nips/blob/master/17.md)
- [NIP-42, Authentication of clients to relays](https://github.com/nostr-protocol/nips/blob/master/42.md)
- [NIP-44, Encrypted payloads](https://github.com/nostr-protocol/nips/blob/master/44.md)
- [NIP-59, Gift Wrap](https://github.com/nostr-protocol/nips/blob/master/59.md)
- [NIP-65, Relay list metadata](https://github.com/nostr-protocol/nips/blob/master/65.md)
- [Cordn spec 00, Coordinator and Identity Model](https://github.com/Cordn-msg/cordn/blob/master/spec/00.md)
- [Cordn spec 01, Group Metadata Extension](https://github.com/Cordn-msg/cordn/blob/master/spec/01.md)
- [Cordn spec 02, Nostr-Shaped Message Envelopes](https://github.com/Cordn-msg/cordn/blob/master/spec/02.md)
- [Cordn spec 03, Opaque Group Payloads](https://github.com/Cordn-msg/cordn/blob/master/spec/03.md)
- [ZIT-07, Nostr Chord DSHT integration](docs/ZIT-07.md#8-nostr-chord-dsht-integration)
- [NIP-EE, MLS over Nostr, marked unrecommended](https://github.com/nostr-protocol/nips/blob/master/EE.md)
- [Marmot Protocol](https://github.com/marmot-protocol/marmot)
