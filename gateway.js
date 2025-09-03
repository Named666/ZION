import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'http';
import * as secp from './noble-secp256k1.js';
import { fromMnemonic, toMnemonic, isMnemonic, toHex } from './utils.js'
import { XRPC } from './lib/xrpc.js';

const _generatePrivateKey = () => {
  const privateKey = secp.utils.randomPrivateKey();
  return toHex(privateKey);
};

var serverPrivateKey = process.env.SERVER_PRIVATE_KEY || process.argv[3] || _generatePrivateKey();
// Make sure to convert serverPrivateKey to a Uint8Array
if (typeof serverPrivateKey === 'string') {
  // Check if it's a mnemonic, a hex, or something else
  if (isMnemonic(serverPrivateKey)) {
    serverPrivateKey = fromMnemonic(serverPrivateKey);
  } else if (/^[a-fA-F0-9]{64}$/.test(serverPrivateKey)) {
    serverPrivateKey = Uint8Array.from(Buffer.from(serverPrivateKey, 'hex'));
  } else {
    serverPrivateKey = secp.utils.randomPrivateKey();
  }

}
const serverPublicKey = await secp.getPublicKey(serverPrivateKey);
const serverIdBuffer = serverPublicKey.slice(0, 33);
const serverId = toHex(serverIdBuffer);

console.log('[Server Identity] ', serverId);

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

const wss = new WebSocketServer({ noServer: true });
const statsClients = new Set();
const infoHashes = new Map(); // infoHash -> Map of peerId -> { ws, lastSeen }
const xrpcs = new Map();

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

    ws.isAlive = true;

    const xrpc = new XRPC((msg) => {
        try {
            ws.send(JSON.stringify(msg));
        } catch (err) {
            console.error('[ZION] Error sending WebSocket message:', err);
        }
    }, serverId);
    // Announce self to the new peer
    xrpc.announce({ id: serverId, infoHash: serverId });

    // After the user receives the self announce
    // they can request more information about the server.
    // First they get metadata, the receive a profile.json

    const interval = setInterval(() => {
        if (!ws.isAlive) {
        return ws.terminate();
        }
        ws.isAlive = false;
        ws.ping();
    }, 60000);
});

wss.on('pong', () => {
    ws.isAlive = true;
});

wss.on('message', (data) => {
    let msg;
    try {
        msg = JSON.parse(data);
        console.log('[DHT] Received message:', msg.t, msg.q);
    } catch (e) {
        ws.send(JSON.stringify({ error: 'Invalid JSON' }));
        return;
    }
    if (!msg || typeof msg !== 'object'|| !msg.a) {
        ws.send(JSON.stringify({ error: 'Invalid message format' }));
        return;
    }

    const senderId = msg.a.id;
    let senderInfo = { ws, lastSeen: Date.now() };

    // Process the message
    switch (msg.t) {
        case 'announce':
            if (!senderId || !msg.a.infoHash) {
                ws.send(JSON.stringify({ error: `Missing id or infoHash ${JSON.stringify(msg)}` }));
                return;
            }
            const infoHash = msg.a.infoHash;

            if (!infoHashes.has(infoHash)) {
                infoHashes.set(infoHash, new Map());
            }
            const peersMap = infoHashes.get(infoHash);
            // store/update by id
            peersMap.set(senderId, senderInfo);

            // build list of other peer ids for this infoHash
            const otherPeerIds = Array.from(peersMap.keys()).filter(id => id !== senderId && id !== serverId);

            // notify other peers about this announcer
            for (const peerId of otherPeerIds) {
                const peer = peersMap.get(peerId);
                if (!peer || peer.ws.readyState !== WebSocket.OPEN) {
                // Remove this peer entry
                peersMap.delete(peerId);
                continue;
                }
                try {
                peer.ws.send(JSON.stringify({
                    t: msg.t,
                    y: 'announce',
                    a: {
                    id: senderId,
                    infoHash,
                    }
                }));
                } catch (e) {
                peersMap.delete(peerId);
                }
            }

            // respond to announcer with current peer ids (excluding self)
            ws.send(JSON.stringify({
                t: msg.t,
                y: 'announce',
                a: {
                id: senderId,
                infoHash,
                peers: otherPeerIds
                }
            }));
            break;
        case 'scrape':
            // Handle scrape messages
            break;
        default:
            ws.send(JSON.stringify({ error: 'Unknown action' }));
            return;
    }

    // cleanup on close/error: remove any entries that reference this ws
    ws.on('close', () => {
        clearInterval(interval);
        for (const [infoHash, peersMap] of infoHashes.entries()) {
            for (const [peerId, peer] of peersMap.entries()) {
            if (peer.ws === ws) {
                peersMap.delete(peerId);
            }
            }
            if (peersMap.size === 0) infoHashes.delete(infoHash);
        }
    });
    ws.on('error', () => {
        clearInterval(interval);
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

