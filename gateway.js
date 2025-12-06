import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { fromMnemonic, toMnemonic, isMnemonic, toHex } from './lib/utils.js';
import { SXRPC } from './lib/sxrpc.js';
import { ZION } from './index.js';  // Import ZION class to make gateway a peer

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
            var html = '<p>EIDs: ' + stats.eids + ' | Peers: ' + stats.peers + '</p>';
            html += '<table><thead><tr><th>EID</th><th>Peer Count</th><th>Peer IDs</th></tr></thead><tbody>';
            for (var i = 0; i < stats.eidList.length; i++) {
              var r = stats.eidList[i];
              html += '<tr><td>' + r.eid + '</td><td>' + r.count + '</td><td>' + r.ids.join(', ') + '</td></tr>';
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

// Use ZION's DHT for active EID records (instead of manual Maps)
const eidRegistry = gateway.dht.activeEids || new Map();  // Leverage ZION's DHT if available

function getTrackerStats() {
  const eidList = [];
  const uniquePeers = new Set();
  for (const [eid, record] of eidRegistry.entries()) {
    let peerSet = record?.peers;
    if (!(peerSet instanceof Set)) {
      peerSet = new Set(peerSet || []);
      if (record) {
        record.peers = peerSet;
      }
    }
    const ids = Array.from(peerSet);
    ids.forEach(id => {
      if (id) uniquePeers.add(id);
    });
    eidList.push({ eid, count: ids.length, ids });
  }
  // Count all unique peer IDs
  return {
    eids: eidRegistry.size,
    peers: uniquePeers.size,
    eidList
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

  // Use ZION's SXRPC for messaging
  const sxrpc = new SXRPC((msg) => {
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      console.error('[ZION] Error sending WebSocket message:', err);
    }
  }, gateway.dht, () => ws.close());  // Pass DHT instance and close function

  // Announce self to initiate session verification
  sxrpc.announce({ from: gateway.serverId, eid: gateway.serverId });

  // Listen for verification
  sxrpc.on('verified', (peerId) => {
    console.log('[Gateway] Peer verified:', peerId);
    ws.peerId = peerId;  // Store peerId on WebSocket for cleanup
    sxrpc.peerId = peerId;
    gateway.dht.peerSXRPC.set(peerId, sxrpc);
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

    // Process via ZION's DHT/SXRPC
    sxrpc._handleMessage(msg);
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
    // Remove peer from all known EIDs
    for (const [eid, record] of eidRegistry.entries()) {
      let peerSet = record?.peers;
      if (!(peerSet instanceof Set)) {
        peerSet = new Set(peerSet || []);
        if (record) {
          record.peers = peerSet;
        }
      }
      if (!peerSet.delete(peerId)) {
        continue;
      }
      // If no peers left and we are not the local owner, remove the eid entry
      if (peerSet.size === 0 && !record?.local) {
        eidRegistry.delete(eid);
      }
    }
    gateway.dht.peerSXRPC.delete(peerId);
    broadcastStats();  // Broadcast updated stats after cleanup
  }
}