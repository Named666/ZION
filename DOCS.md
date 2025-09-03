## Zero-trust Identity Oriented Network

ZION is an identity oriented peer to peer content distribution network. It identifies content and users with 33 bytes that can represent an secp256k1 elliptic curve point or the sha256 hash of the content metadata. Like traditional DHTs such as BitTorrent, it shares the same advantages over plain cloud based content distribution methods, namely that it's possible for content to support large numbers of downloaders with minimal increase in its load by downloading concurrently from multiple seeders.


# Metainfo and URL format
'author' : Contains the Peer ID (pubkey) of the author.
'info' : Contains the content metadata, including title, description, and other relevant information.

- Info Dictionary (parity with Bittorrent / WebTorrent)
'author' : The Peer ID (pubkey) of the author. (Optional)
'name' : The title of the content.
'description' : A brief summary of the content.
'created_at' : The timestamp when the content was created.
'updated_at' : The timestamp when the content was last updated.
'files' : A list of files included in the content package, each with its own metadata.
    - 'path' : The file path within the package.
    - 'length' : The size of the file in bytes.
    - 'type' : The MIME type of the file. (Optional)
    - 'hash' : The SHA-256 hash of the file for integrity verification. (Optional)
'piece_length' : The length of each piece in bytes (for streaming).
'pieces' : A concatenated string of SHA-256 hashes for each piece of the content (for integrity verification).
'metadata' : Additional metadata about the content, such as tags, categories, or custom fields. (Optional)
'version' : The version of the content package (for mutability).
'identifier' : Contains the SHA-256 infohash of the content metadata, or a secp256k1 public key for mutable content.
'infoHash' : Contains the SHA-256 hash of the content metadata.
'announce' : Contains the IP address (or traditional ICANN domain name) of the Gateway. [IP addresses become associated with bootstrapping]


# Peers and Gateways

The role of the Gateway is to fascilitate the peers discovery by relaying offers/answers. Clients connect via WebSocket, announce themselves and requests metadata or a peer, exchanges SDPs and metadata like a peer.

Maintain metadata about peers/files:
- Author: Peer ID (pubkey)
- File hash (content ID)
- Package display name
- Number of peers serving it
- Last announced timestamp (recency)
- Peer locality (for Coral-style grouping)

Content Persistence
- Hub can cache limited data (user-defined quota).
- Uses recency + rarity heuristic: Least peers first → keep rarest content alive
- Drop popular files immediately, and old files when quota is reached.

Job Management
- Sidequest queues ensure background tasks run smoothly:
- Prune old metadata
- Replicate rare content opportunistically
- Push updates to peers about content
- Apply quotas per user/node

Identity Verification
- Each user/node must prove they own their BTC public key by signing a challenge.
- Successful verification grants access to the network and its resources.
- Can optionally provide additional proof of identity, such as government-issued ID attestation (zKp), a social media profile, email address, or phone number.
- Gateways and peers can control what information is shared and with whom by using dynamic access control lists (ACLs). (i.e. filter wallets with 0 BTC, require a minimum balance, must have verified email or phone, real name verification, etc.)



# XRPC (eXtended Remote Procedure Call)
The XRPC protocol enables seamless communication between clients and the ZION network. It is designed to be lightweight and efficient, allowing for quick interactions without the overhead of traditional RPC mechanisms.

## XRPC Message format
- `t`: Transaction ID (a unique identifier for the request/response pair).
- `a`: Arguments (the parameters to be passed to the method).
- `y`: Yield (the expected method to be called / response format).

In contrast to traditional RPC, XRPC makes the realization that communication can be more efficient by using the transaction ID (t) to match queries and responses rather than explicitly defining the response format as 'query' or 'response'.

When a request is sent, the transaction ID (t) is included in the message. When the response is received, it will also include the same transaction ID (t), allowing the client to easily match the response to the original request.

The arguments (a) can include any necessary parameters for the method being called. This allows for greater flexibility and reduces the need for multiple message types.

The yield (y) field specifies the expected response format or method to be called in response to the request.

## XRPC Methods
- `challenge`: Sends a challenge for the peer to prove their identity.

The challenge message is used to initiate the identity verification process between peers. The peer receiving the challenge must respond with a signed message, using the same transaction ID, thereby proving their identity. When the challenge is successfully answered, the initiating peer's callback will be triggered. The callback function can then handle the verification of the challenge.

Challenge message format:
```json
{
  "t": "<Unique 2-byte ID>",
  "a": {
    "from": "<peer_id>",
    "to": "<peer_id>",
    "challenge": "<challenge_string>"
  },
  "y": "challenge"
}
```

- `signed`: Sends a signed message.

The signed message is used to prove the identity of a peer. By signing the message with their private key, the peer can demonstrate ownership of the corresponding public key. This is a crucial step in the identity verification process.

Signed message format:
```json
{
  "t": "<Unique 2-byte ID>",
  "a": {
    "from": "<peer_id>",
    "to": "<peer_id>",
    "message": "<signed_message>"
  },
  "y": "signed"
}
```

* `ping`: Check the availability and latency of a peer.

Ping message format:
```json
{
  "t": "<Unique 2-byte ID>",
  "a": {
    "from": "<peer_id>",
    "to": "<peer_id>"
  },
  "y": "ping"
}
```

Response to receiving a ping:
```json
{
  "t": "<Same 2-byte ID>",
  "a": {
    "from": "<peer_id>",
    "to": "<peer_id>"
  },
  "y": "pong"
}
```

The user who sent the ping will receive the ping response that will trigger the `ping` callback  based on "t" which will match the original request.



* `find_peer`: Locate a specific peer by their ID.

Find peer message format:
```json
{
  "t": "<Unique 2-byte ID>",
  "a": {
    "from" : "<requesting_peer>",
    "peer_id": "<target_peer>"
  },
  "y": "find_peer"
}
```

The middleman (Peer or Gateway) will receive the find_peer request and will look for the peer. If found, it will relay the message to the target peer so they can create an offer to be relayed to the requesting peer.
```json
{
    "t": "<Same 2-byte ID>",
    "a": {
        "from": "<requesting_peer>",
        "peer_id": "<target_peer>"
    },
    "y": "find_peer"
}
```

* `announce`: Announce the presence of a new content package to the network.

* `get_peers`: Retrieve a list of peers currently sharing a specific content package.

* `offer`: WebRTC offer for peer-to-peer connection establishment.

* `answer`: ICE answer.

* `candidate`: ICE candidate.