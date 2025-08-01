// wss.js
// Production-ready WebSocket signaling server for DHT/WebTorrent-style peer discovery
// Usage: node wss.js [port]


import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { devlog } from './utils.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const PORT = process.env.PORT || process.argv[2] || 8000;
const server = createServer((req, res) => {
  let url = req.url.split('?')[0];
  if (url === '/' || url === '/stats') {
    // Serve a live stats page with WebSocket client
    const html = `<!DOCTYPE html><html><head><title>WebTracker Stats</title>
      <style>body{font-family:sans-serif;}table{border-collapse:collapse;}td,th{border:1px solid #ccc;padding:4px;}</style>
      </head><body>
      <h1>WebSocket Tracker Stats</h1>
      <div id="stats">Connecting...</div>
      <script>
        function connectStats() {
          var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/stats-ws');
          ws.onmessage = function(e) {
            var stats = JSON.parse(e.data);
            var html = '<p>infoHashes: ' + stats.infoHashes + ' | Peers: ' + stats.peers + '</p>';
            html += '<table><thead><tr><th>InfoHash</th><th>Peer Count</th><th>Peer IDs</th></tr></thead><tbody>';
            for (var i = 0; i < stats.roomList.length; i++) {
              var r = stats.roomList[i];
              html += '<tr><td>' + r.infoHash + '</td><td>' + r.count + '</td><td>' + r.ids.join(', ') + '</td></tr>';
            }
            html += '</tbody></table>';
            document.getElementById('stats').innerHTML = html;
          };
          ws.onclose = function() {
            document.getElementById('stats').innerHTML = 'Disconnected from server.';
            reconnect();
          };
          ws.onerror = function() {
            document.getElementById('stats').innerHTML = 'Error connecting to server.';
          };
       }
        connectStats();
        function reconnect() {
          setTimeout(connectStats, 1000);
        }
      </script>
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
  let uniquePeers = new Set();
  for (const [infoHash, set] of infoHashes.entries()) {
    const ids = Array.from(set).map(p => p.id);
    ids.forEach(id => uniquePeers.add(id));
    roomList.push({ infoHash, count: ids.length, ids });
  }
  // Count all unique peer IDs
  return {
    infoHashes: infoHashes.size,
    peers: uniquePeers.size,
    roomList
  };
}
const wss = new WebSocketServer({ server });
// Stats page WebSocket clients
const statsClients = new Set();

// Maps infoHash => Set of peer objects { id, ws, lastSeen, ip }
const infoHashes = new Map();

function now() { return Date.now(); }

wss.on('connection', (ws, req) => {
  // Check if this is a stats page client
  if (req.url === '/stats-ws') {
    statsClients.add(ws);
    ws.send(JSON.stringify(getTrackerStats()));
    ws.on('close', () => {
      statsClients.delete(ws);
    });
    ws.on('error', () => {
      statsClients.delete(ws);
    });
    return;
  }
  devlog('[DHT] New WebSocket connection');
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
      devlog('[DHT] Received message:', msg.t, msg.q);
    } catch (e) {
      ws.send(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    let statsChanged = false;
    if (msg.y && (msg.y === 'q' || msg.y === 'r' || msg.y === 'e')) {
      // KRPC support: handle KRPC queries and responses
      // msg should have 'y' (type), 'q' (query), 'a' (args), 't' (transaction id), etc.
      // Find the sender peer
      let senderInfo = { id: msg.a && msg.a.id, ws, lastSeen: now(), ip: req.socket.remoteAddress };
      let fromNodeId = senderInfo ? senderInfo.id : undefined;
      // For queries, route to the correct peer(s) or handle locally
      if (msg.y === 'q') {
        switch (msg.q) {
          case 'ping': {
            ws.send(JSON.stringify({ t: msg.t, y: 'r', r: { id: fromNodeId } }));
            break;
          }
          case 'announce': {  
            if (!msg.a.id || !msg.a.info_hash) {
              ws.send(JSON.stringify({ error: `Missing id or infoHash ${JSON.stringify(msg)}` }));
              return;
            }

            if (!infoHashes.has(msg.a.info_hash)) {
              infoHashes.set(msg.a.info_hash, new Set());
            }
            // Accept announce and add to infoHashes
            const info_hash = msg.a && msg.a.info_hash;
            if (info_hash && senderInfo) {
              const set = infoHashes.get(info_hash);
              // check of peer already exists by id
              if (!Array.from(set).some(p => p.id === fromNodeId)) {
                set.add(senderInfo);
                statsChanged = true;
                devlog(`[KRPC] Peer ${fromNodeId} announced for info_hash ${info_hash}`);
              } else {
                devlog(`[KRPC] Peer ${fromNodeId} already exists for info_hash ${info_hash}`);
              }
            }
            // Respond with current peer list (excluding self)
            const peerList = Array.from(infoHashes.get(info_hash) || [])
              .filter(p => p.id !== fromNodeId) // Exclude self

            for (let peer of peerList) {
              if (peer.ws.readyState === WebSocket.OPEN && infoHashes.has(msg.a.info_hash)) {

                // krpc format 
                peer.ws.send(JSON.stringify({
                  t: msg.t,
                  y: 'q',
                  q: 'offer_request',
                  a: {
                    id: msg.a.id,
                    info_hash: msg.a.info_hash,
                  }
                  
                }));
              }
            }
            ws.send(JSON.stringify({
              t: msg.t,
              y: 'r',
              q: 'announce',
              a: {
                id: fromNodeId,
                info_hash: msg.a.info_hash,
                peers: peerList.map(p => ({ id: p.id, ip: p.ip }))
              }
            }));
            break;
          }
          case 'relay_offer': {
            if (!msg.a || !msg.a.id || !msg.a.offer) {
              ws.send(JSON.stringify({ error: 'Missing id or offer' }));
              return;
            }
            const targetId = msg.a.id;
            const offer = msg.a.offer;
            // Find the target peer by id
            let targetPeer = null;
            for (const [infoHash, set] of infoHashes.entries()) {
              for (const peer of set) {
                if (peer.id === targetId) {
                  targetPeer = peer;
                  break;
                }
              }
              if (targetPeer) break;
            }
            if (!targetPeer) {
              ws.send(JSON.stringify({ error: 'Unknown target peer' }));
              return;
            }
            // Relay the offer to the target peer
            targetPeer.ws.send(JSON.stringify({
              t: msg.t,
              y: 'q',
              q: 'answer_request',
              a: {
                id: offer.id,
                offer
              }
            }));
            ws.send(JSON.stringify({
              t: msg.t,
              y: 'r',
              r: { id: fromNodeId, status: 'offer relayed' }
            }));
            break;
          }
          case 'relay_answer': {
            if (!msg.a || !msg.a.id || !msg.a.answer) {
              ws.send(JSON.stringify({ error: 'Missing id or answer' }));
              return;
            }
            const targetId = msg.a.id;
            const answer = msg.a.answer;
            // Find the target peer by id
            let targetPeer = null;
            for (const [infoHash, set] of infoHashes.entries()) {
              for (const peer of set) {
                if (peer.id === targetId) {
                  targetPeer = peer;
                  break;
                }
              }
              if (targetPeer) break;
            }
            if (!targetPeer) {
              ws.send(JSON.stringify({ error: 'Unknown target peer' }));
              return;
            }
            // Relay the answer to the target peer
            targetPeer.ws.send(JSON.stringify({
              t: msg.t,
              y: 'q',
              q: 'candidate',
              a: { id: msg.a.answer.id, answer: msg.a.answer }
            }));
            break;
          }
          default:
            ws.send(JSON.stringify({ t: msg.t, y: 'e', e: [202, 'Unknown query'] }));
        }
      } else if (msg.y === 'r' || msg.y === 'e') {
        // For responses/errors, you may want to route to the correct peer or handle callbacks
        // For now, just log them
        devlog('[KRPC] Response/Error:', msg);
      }
    } else {
      ws.send(JSON.stringify({ error: 'Unknown action' }));
    }
    // If stats changed, broadcast to stats clients
    if (statsChanged) {
      const stats = JSON.stringify(getTrackerStats());
      for (const client of statsClients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(stats);
        }
      }
    }
  });

  ws.on('close', () => {
    cleanupPeer(ws);
    // Broadcast stats update on disconnect
    const stats = JSON.stringify(getTrackerStats());
    for (const client of statsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(stats);
      }
    }
  });
  ws.on('error', () => {
    cleanupPeer(ws);
    // Broadcast stats update on error/disconnect
    const stats = JSON.stringify(getTrackerStats());
    for (const client of statsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(stats);
      }
    }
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

}, 30000);

server.listen(PORT, () => {
  devlog(`WebSocket signaling server running on port ${PORT}`);
});

function cleanupPeer(ws) {
  // Remove peer from all infoHashes
  for (const [infoHash, set] of infoHashes.entries()) {
    for (const peer of set) {
      if (peer.ws === ws) {
        set.delete(peer);
        break;
      }
    }
    // If no peers left, remove the infoHash entry
    if (set.size === 0) {
      infoHashes.delete(infoHash);
    }
  }
}

