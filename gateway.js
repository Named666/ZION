import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { fromMnemonic, toMnemonic, isMnemonic, toHex } from './utils.js';
import { XRPC } from './lib/xrpc.js';
import { ZION } from './zion.js';  // Import ZION class to make gateway a peer

// Instead of manual private key handling, use ZION's constructor
const gatewayOpts = {
  privateKey: process.env.SERVER_PRIVATE_KEY || process.argv[3] || undefined,  // Pass to ZION
  gateway: null  // Gateway doesn't need an external gateway; it's the server
};
const gateway = new ZION(gatewayOpts);  // Instantiate ZION for peer functionality

// Override or extend for WebSocket server
gateway.serverId = gateway.id;  // Use ZION's ID
console.log('[Server Identity] ', gateway.serverId);

// initialize private key
const PORT = process.env.PORT || process.argv[2] || 8001;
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
            for (var i = 0; i < stats.infohashList.length; i++) {
              var r = stats.infohashList[i];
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

// WebSocket server setup
const wss = new WebSocketServer({ noServer: true });
const statsClients = new Set();

// Use ZION's DHT for infoHashes and peers (instead of manual Maps)
const infoHashes = gateway.dht.infoHashes || new Map();  // Leverage ZION's DHT if available

function getTrackerStats() {
  const infohashList = [];
  let uniquePeers = new Set();
  for (const [infoHash, peersMap] of infoHashes.entries()) {
    const ids = Array.from(peersMap.keys());
    ids.forEach(id => uniquePeers.add(id));
    infohashList.push({ infoHash, count: ids.length, ids });
  }
  // Count all unique peer IDs
  return {
    infoHashes: infoHashes.size,
    peers: uniquePeers.size,
    infohashList
  };
}

function broadcastStats() {
  const stats = getTrackerStats();
  for (const client of statsClients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(stats));
    }
  }
}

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



  // Use ZION's XRPC for messaging
  const xrpc = new XRPC((msg) => {
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      console.error('[ZION] Error sending WebSocket message:', err);
    }
  }, gateway.dht, () => ws.close());  // Pass DHT instance and close function

  // Announce Self to initiate session verification
  xrpc.announce({ id: gateway.serverId, infoHash: gateway.serverId });

  // Listen for verification
  xrpc.on('verified', (peerId) => {
    console.log('[Gateway] Peer verified:', peerId);
    ws.peerId = peerId;  // Store peerId on WebSocket for cleanup
    gateway.dht.infoHashes.set(peerId, new Map());
    gateway.dht.infoHashes.get(peerId).set(peerId, xrpc);
    broadcastStats();  // Broadcast updated stats to all stats clients
  });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
      console.log('[DHT] Received message:', msg.t, msg.y);
    } catch (e) {
      ws.send(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    if (!msg || typeof msg !== 'object' || !msg.a) {
      ws.send(JSON.stringify({ error: 'Invalid message format' }));
      return;
    }

    // Process via ZION's DHT/XRPC
    xrpc._handleMessage(msg);
    if (msg.t === 'announce') {
      broadcastStats();  // Broadcast updated stats after announce
    }
  });

  ws.isAlive = true;
  const interval = setInterval(() => {
    // Check if the connection is still alive
    if (!ws.isAlive) {
      return ws.terminate();
    }
    // ping the client and if it returns no pong, terminate the connection
    ws.isAlive = false;
    ws.ping();
  }, 6660);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // Cleanup using ZION's peer management
  ws.on('close', () => {
    clearInterval(interval);
    cleanupPeer(ws);  // Add a method in ZION/DHT to clean up
  });
  ws.on('error', () => {
    clearInterval(interval);
    cleanupPeer(ws);
  });

});


server.on('upgrade', (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
    });
});

server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});


function cleanupPeer(ws) {
  if (ws.peerId) {
    const peerId = ws.peerId;
    // Remove peer from all infoHashes
    for (const [infoHash, peers] of infoHashes.entries()) {
      peers.delete(peerId);
      // If no peers left, remove the infoHash entry
      if (peers.size === 0) {
        infoHashes.delete(infoHash);
      }
    }
    broadcastStats();  // Broadcast updated stats after cleanup
  }
}