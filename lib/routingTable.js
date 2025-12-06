// routingTable.js
import { toBuffer } from './utils.js';
import { Point } from '@noble/secp256k1';

// Get secp256k1 curve order (n) - the number of valid points on the curve
const CURVE = Point.CURVE();

export class RoutingTable {
    constructor() {
        this.groups = {
            group1: new Map(), // <33ms (fast/local)
            group2: new Map(), // ≥33ms and <72ms (medium)
            group3: new Map()  // ≥72ms or unknown (slow/remote)
        };
        // Curve order for chord distance calculations
        this.curveOrder = CURVE.n;
    }

    /**
     * Calculate chord distance between two node IDs within the secp256k1 finite field.
     * Distance is computed as clockwise distance on the ring modulo the curve order.
     * @param {Uint8Array|string} a - First node ID
     * @param {Uint8Array|string} b - Second node ID
     * @returns {BigInt} - Chord distance
     */
    chordDistance(a, b) {
        const bufA = (a instanceof Uint8Array) ? a : toBuffer(a);
        const bufB = (b instanceof Uint8Array) ? b : toBuffer(b);
        // Pad to 32 bytes (256 bits)
        const arrA = new Uint8Array(32);
        const arrB = new Uint8Array(32);
        arrA.set(bufA, 32 - bufA.length);
        arrB.set(bufB, 32 - bufB.length);
        // Convert to BigInt
        let bigA = 0n;
        let bigB = 0n;
        for (let i = 0; i < 32; i++) {
            bigA = (bigA << 8n) + BigInt(arrA[i]);
            bigB = (bigB << 8n) + BigInt(arrB[i]);
        }
        // Clockwise distance on the ring (mod curve order)
        return bigA >= bigB 
            ? bigA - bigB 
            : this.curveOrder - (bigB - bigA);
    }

    /**
     * Proximity-based Neighbor Selection (PNS) for finger table stabilization.
     * For a given targetId (the logical finger), find the logical successor, then
     * collect EXPANSION nodes before and after the successor, and select the one with lowest latency.
     * @param {Uint8Array|string} targetId - The finger's logical target.
     * @param {number} expansion - Number of nodes before/after to consider (default 2).
     * @returns {object|null} The peerInfo of the selected neighbor, or null if none found.
     */
    selectProximityNeighbor(targetId, expansion = 2) {
        // Sort groups by latency: group1 (lowest), group2, group3 (highest/unknown)
        const groupOrder = [this.groups.group1, this.groups.group2, this.groups.group3];
        let allPeers = [];
        for (const group of groupOrder) {
            allPeers = allPeers.concat([...group.values()]);
        }
        if (allPeers.length === 0) return null;
        // Sort by nodeId (ring order, as unsigned bigints)
        allPeers.sort((a, b) => {
            const bufA = (a.nodeId instanceof Uint8Array) ? a.nodeId : (typeof a.nodeId === 'string' ? toBuffer(a.nodeId) : new Uint8Array(a.nodeId));
            const bufB = (b.nodeId instanceof Uint8Array) ? b.nodeId : (typeof b.nodeId === 'string' ? toBuffer(b.nodeId) : new Uint8Array(b.nodeId));
            for (let i = 0; i < Math.max(bufA.length, bufB.length); i++) {
                const byteA = bufA[i] || 0;
                const byteB = bufB[i] || 0;
                if (byteA !== byteB) return byteA - byteB;
            }
            return 0;
        });
        // Find the true ring successor: first node >= targetId, or wrap to smallest
        let successorIdx = allPeers.findIndex(peer => {
            const bufPeer = (peer.nodeId instanceof Uint8Array) ? peer.nodeId : (typeof peer.nodeId === 'string' ? toBuffer(peer.nodeId) : new Uint8Array(peer.nodeId));
            const bufTarget = (targetId instanceof Uint8Array) ? targetId : (typeof targetId === 'string' ? toBuffer(targetId) : new Uint8Array(targetId));
            for (let i = 0; i < Math.max(bufPeer.length, bufTarget.length); i++) {
                const bytePeer = bufPeer[i] || 0;
                const byteTarget = bufTarget[i] || 0;
                if (bytePeer > byteTarget) return true;
                if (bytePeer < byteTarget) return false;
            }
            return true; // equal
        });
        if (successorIdx === -1) successorIdx = 0; // wrap-around
        // Collect unique candidates around the successor
        const candidates = [];
        const seen = new Set();
        for (let i = -expansion; i <= expansion; i++) {
            const idx = (successorIdx + i + allPeers.length) % allPeers.length;
            const candidate = allPeers[idx];
            if (candidate && !seen.has(candidate.nodeId)) {
                candidates.push(candidate);
                seen.add(candidate.nodeId);
            }
        }
        // Prefer lower-latency candidates if chord distance is equal or close
        candidates.sort((a, b) => {
            const distA = this.chordDistance(a.nodeId, targetId);
            const distB = this.chordDistance(b.nodeId, targetId);
            if (distA !== distB) return distA - distB;
            return (a.latency || Infinity) - (b.latency || Infinity);
        });
        return candidates[0] || null;
    }

    addPeer(peerInfo) {
        const { nodeId, latency } = peerInfo;
        this.removePeer(nodeId);
        if (latency !== undefined && latency < 33) {
            this.groups.group1.set(nodeId, peerInfo);
        } else if (latency !== undefined && latency < 72) {
            this.groups.group2.set(nodeId, peerInfo);
        } else {
            this.groups.group3.set(nodeId, peerInfo);
        }
    }

    removePeer(nodeId) {
        this.groups.group1.delete(nodeId);
        this.groups.group2.delete(nodeId);
        this.groups.group3.delete(nodeId);
    }

    updateClusters() {
        for (const group of ["group1", "group2", "group3"]) {
            for (const [nodeId, peerInfo] of this.groups[group]) {
                this.addPeer(peerInfo);
            }
        }
    }

    findNextHop(targetId) {
        // First, check if targetId is already in the routing table
        const groupOrder = [this.groups.group1, this.groups.group2, this.groups.group3];
        for (const group of groupOrder) {
            if (group.has(targetId)) {
                return group.get(targetId);
            }
        }
        // If not found, proceed to find the closest peer by chord distance
        for (const group of groupOrder) {
            const peers = Array.from(group.values());
            if (peers.length === 0) continue;
            let closest = null;
            let closestDist = null;
            for (const peer of peers) {
                const dist = this.chordDistance(peer.nodeId, targetId);
                if (closest === null || dist < closestDist) {
                    closest = peer;
                    closestDist = dist;
                }
            }
            if (closest) return closest;
        }
        return null;
    }

    // Returns the immediate successor of targetId, cycling through groups by latency
    getSuccessor(targetId) {
        const groupOrder = [this.groups.group1, this.groups.group2, this.groups.group3];
        for (const group of groupOrder) {
            const peers = Array.from(group.values());
            if (peers.length === 0) continue;
            let closest = null;
            let closestDist = null;
            for (const peer of peers) {
                const dist = this.chordDistance(peer.nodeId, targetId);
                if (closest === null || dist < closestDist) {
                    closest = peer;
                    closestDist = dist;
                }
            }
            if (closest) return closest;
        }
        return null;
    }

    // Returns p parallel hops: successor + p-1 closest predecessors, preferring lower-latency groups
    getParallelHops(targetId, p = 3) {
        const groupOrder = [this.groups.group1, this.groups.group2, this.groups.group3];
        let allPeers = [];
        for (const group of groupOrder) {
            allPeers = allPeers.concat([...group.values()]);
        }
        if (allPeers.length === 0) return [];
        // Sort by nodeId (ring order)
        allPeers.sort((a, b) => {
            const bufA = (a.nodeId instanceof Uint8Array) ? a.nodeId : (typeof a.nodeId === 'string' ? toBuffer(a.nodeId) : new Uint8Array(a.nodeId));
            const bufB = (b.nodeId instanceof Uint8Array) ? b.nodeId : (typeof b.nodeId === 'string' ? toBuffer(b.nodeId) : new Uint8Array(b.nodeId));
            for (let i = 0; i < Math.max(bufA.length, bufB.length); i++) {
                const byteA = bufA[i] || 0;
                const byteB = bufB[i] || 0;
                if (byteA !== byteB) return byteA - byteB;
            }
            return 0;
        });
        // Find the true ring successor
        let successorIdx = allPeers.findIndex(peer => {
            const bufPeer = (peer.nodeId instanceof Uint8Array) ? peer.nodeId : (typeof peer.nodeId === 'string' ? toBuffer(peer.nodeId) : new Uint8Array(peer.nodeId));
            const bufTarget = (targetId instanceof Uint8Array) ? targetId : (typeof targetId === 'string' ? toBuffer(targetId) : new Uint8Array(targetId));
            for (let i = 0; i < Math.max(bufPeer.length, bufTarget.length); i++) {
                const bytePeer = bufPeer[i] || 0;
                const byteTarget = bufTarget[i] || 0;
                if (bytePeer > byteTarget) return true;
                if (bytePeer < byteTarget) return false;
            }
            return true;
        });
        if (successorIdx === -1) successorIdx = 0;
        // Collect up to p unique hops: successor and predecessors
        const hops = [];
        const seen = new Set();
        for (let i = 0; i < Math.min(p, allPeers.length); i++) {
            const idx = (successorIdx - i + allPeers.length) % allPeers.length;
            const candidate = allPeers[idx];
            if (candidate && !seen.has(candidate.nodeId)) {
                hops.push(candidate);
                seen.add(candidate.nodeId);
            }
        }
        return hops;
    }

    evictStaleEntries(maxAgeMs = 60000) {
        const now = Date.now();
        for (const group of ["group1", "group2", "group3"]) {
            for (const [nodeId, peerInfo] of this.groups[group]) {
                // Remove if lastSeen is missing or too old
                if (!peerInfo.lastSeen || now - peerInfo.lastSeen > maxAgeMs) {
                    this.groups[group].delete(nodeId);
                }
            }
        }
    }
}
