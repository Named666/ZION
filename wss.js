// wss.js
// Production-ready WebSocket signaling server for DHT/WebTorrent-style peer discovery
// Usage: node wss.js [port]


import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const PORT = process.env.PORT || process.argv[2] || 8000;
const server = createServer((req, res) => {
  // Serve index.html and stats.html
  let url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    try {
      const html = readFileSync(resolve(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html);
    } catch (e) {
      res.writeHead(404);
      res.end('index.html not found');
    }
  } else if (url === '/stats') {
    // Serve a live stats page
    const stats = getTrackerStats();
    const html = `<!DOCTYPE html><html><head><title>WebTracker Stats</title>
      <meta http-equiv="refresh" content="5">
      <style>body{font-family:sans-serif;}table{border-collapse:collapse;}td,th{border:1px solid #ccc;padding:4px;}</style>
      </head><body>
      <h1>WebSocket Tracker Stats</h1>
      <p>Rooms: ${stats.rooms} | Peers: ${stats.peers}</p>
      <table><thead><tr><th>InfoHash</th><th>Peer Count</th><th>Peer IDs</th></tr></thead><tbody>
      ${stats.roomList.map(r => `<tr><td>${r.infoHash}</td><td>${r.count}</td><td>${r.ids.join(', ')}</td></tr>`).join('')}
      </tbody></table>
      </body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

function getTrackerStats() {
  const roomList = [];
  for (const [infoHash, set] of rooms.entries()) {
    roomList.push({ infoHash, count: set.size, ids: Array.from(set).map(p => p.id) });
  }
  return {
    rooms: rooms.size,
    peers: peers.size,
    roomList
  };
}
const wss = new WebSocketServer({ server });

// Maps infoHash => Set of peer objects { id, ws, lastSeen }
const rooms = new Map();
// Maps ws => peerInfo { id, infoHashes: Set, lastSeen }
const peers = new Map();

function now() { return Date.now(); }
function cleanupPeer(ws) {
  const info = peers.get(ws);
  if (!info) return;
  for (const infoHash of info.infoHashes) {
    const set = rooms.get(infoHash);
    if (set) {
      set.delete(info);
      if (set.size === 0) rooms.delete(infoHash);
    }
  }
  peers.delete(ws);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      ws.send(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    if (msg.action === 'announce') {
      // { action: 'announce', id, infoHash }
      if (!msg.id || !msg.infoHash) {
        ws.send(JSON.stringify({ error: 'Missing id or infoHash' }));
        return;
      }
      let info = peers.get(ws);
      if (!info) {
        info = { id: msg.id, infoHashes: new Set(), ws, lastSeen: now() };
        peers.set(ws, info);
      }
      info.infoHashes.add(msg.infoHash);
      info.lastSeen = now();
      let set = rooms.get(msg.infoHash);
      if (!set) {
        set = new Set();
        rooms.set(msg.infoHash, set);
      }
      set.add(info);
      // Respond with current peer list (excluding self)
      const peerList = Array.from(set).filter(p => p !== info).map(p => ({ id: p.id }));
      ws.send(JSON.stringify({ action: 'peers', infoHash: msg.infoHash, peers: peerList }));
    } else if (msg.action === 'signal') {
      // { action: 'signal', to, from, infoHash, data }
      // data: { type: 'offer'|'answer'|'candidate', ... }
      if (!msg.to || !msg.from || !msg.infoHash || !msg.data || !msg.data.type) {
        ws.send(JSON.stringify({ error: 'Missing fields for signal (to, from, infoHash, data.type)' }));
        return;
      }
      // Find peer by id in the room
      const set = rooms.get(msg.infoHash);
      if (!set) return;
      for (const peer of set) {
        if (peer.id === msg.to) {
          // Always include type in data for clarity
          peer.ws.send(JSON.stringify({ action: 'signal', from: msg.from, infoHash: msg.infoHash, data: msg.data }));
          break;
        }
      }
    } else if (msg.action === 'leave') {
      // { action: 'leave', id, infoHash }
      const info = peers.get(ws);
      if (info && msg.infoHash && info.infoHashes.has(msg.infoHash)) {
        info.infoHashes.delete(msg.infoHash);
        const set = rooms.get(msg.infoHash);
        if (set) {
          set.delete(info);
          if (set.size === 0) rooms.delete(msg.infoHash);
        }
      }
    } else if (msg.action === 'heartbeat') {
      ws.send(JSON.stringify({ action: 'heartbeat', time: now() }));
    } else {
      ws.send(JSON.stringify({ error: 'Unknown action' }));
    }
  });

  ws.on('close', () => {
    cleanupPeer(ws);
  });
  ws.on('error', () => {
    cleanupPeer(ws);
  });
});

// Periodic cleanup and keepalive
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.terminate();
      cleanupPeer(ws);
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
  // Remove stale peers (not seen in 60s)
  const cutoff = now() - 60000;
  for (const [ws, info] of peers.entries()) {
    if (info.lastSeen < cutoff) {
      ws.terminate();
      cleanupPeer(ws);
    }
  }
}, 30000);

server.listen(PORT, () => {
  console.log(`WebSocket signaling server running on port ${PORT}`);
});


