# Zero-trust Identity Oriented Network

ZION is an identity oriented peer to peer content distribution network. It identifies content and users with 33 bytes that can represent an secp256k1 elliptic curve point or the sha256 hash of the content metadata prepended with an extra byte. Like traditional DHTs such as BitTorrent, it shares the same advantages over plain cloud based content distribution methods, namely that it's possible for content to support large numbers of downloaders with minimal increase in its load by downloading concurrently from multiple seeders.

## A Package file distribution consists of these elements:
* A Gateway node.
* An 'info' dictionary containing metadata about the package.
* An original author.

There are multiple users involved in the content distribution process, including:

* Seeders: Users who share the content by uploading it to the network.
* Leechers: Users who download the content from the network.
* Gateways: Nodes that facilitate communication between users and the network.

## To start serving, a host goes through the following steps:
1. Start running a Gateway node (or connect to an existing one).
2. Generate a unique content identifier (CID) for the Package file by hashing the 'info' dictionary. This also creates a magnet link.
3. Announce the content to the Gateway (or to peers), providing the CID and the 'info' dictionary.
4. Start sharing the content with other users. Send the magnet link to interested peers.

## To start downloading, a user does the following:
1. Obtain the magnet link for the content they want to download.
2. Connect to a Gateway node (or a peer) that is serving the content.
3. Request the content using the magnet link. (ZION.add())
4. Start receiving the content pieces from peers.


## Metainfo and URL format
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
'eid' : Contains the SHA-256 hash of the content metadata prepended with an extra byte, or a secp256k1 public key for mutable content (33 bytes).
'announce' : Contains the IP address (or traditional ICANN domain name) of the Gateway. [IP addresses become associated with bootstrapping]


## Peers and Gateways

The role of the Gateway is to fascilitate the peers discovery by relaying offers/answers. Clients connect via WebSocket, announce themselves and requests metadata or a peer, exchanges SDPs and metadata like a peer.

Maintain metadata about peers/files:
- Author: Peer ID (pubkey)
- File hash (content ID or eid)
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



