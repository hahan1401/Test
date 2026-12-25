import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT) || 3000;
const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;
const CLIENT_ID = /^[A-Za-z0-9-]{16,64}$/;

// STUN is enough for most home networks. Strict NATs/firewalls also need TURN.
const iceServers = [{ urls: process.env.STUN_URL || 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) {
  iceServers.push({
    urls: process.env.TURN_URL.split(','),
    username: process.env.TURN_USERNAME,
    credential: process.env.TURN_CREDENTIAL,
  });
}

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  const isRoom = path.startsWith('/r/') && ROOM_ID.test(path.slice(3));
  const file = FILES[isRoom ? '/' : path];
  if (!file) return res.writeHead(404).end('Not found');
  try {
    const body = await readFile(new URL(`./public/${file[0]}`, import.meta.url));
    res.writeHead(200, {
      'Content-Type': file[1],
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer', // the room link is the secret; don't leak it
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    }).end(body);
  } catch (err) {
    console.error(err);
    res.writeHead(500).end('Server error');
  }
});

/** roomId -> Map(clientId -> socket), never more than two entries */
const rooms = new Map();
let nextSession = 1;

const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 256 * 1024,
  // Only accept connections from pages served by this site.
  verifyClient: ({ origin, req }) => {
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  },
});

function join(ws, roomId, clientId) {
  const room = rooms.get(roomId) ?? new Map();
  const previous = room.get(clientId); // same page reconnecting after a network drop
  if (!previous && room.size >= 2) {
    send(ws, { type: 'full' });
    return ws.close();
  }
  room.set(clientId, ws);
  rooms.set(roomId, room);
  Object.assign(ws, { roomId, clientId });
  previous?.terminate();

  send(ws, { type: 'joined', iceServers });
  const other = [...room.values()].find((s) => s !== ws);
  if (other) {
    // The session number lets clients discard signals from an earlier pairing.
    const session = nextSession++;
    send(other, { type: 'peer-joined', session, polite: false });
    send(ws, { type: 'peer-joined', session, polite: true });
  }
}

function leave(ws) {
  const room = rooms.get(ws.roomId);
  if (room?.get(ws.clientId) !== ws) return; // already replaced by a reconnect
  room.delete(ws.clientId);
  if (room.size === 0) rooms.delete(ws.roomId);
  for (const other of room.values()) send(other, { type: 'peer-left' });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => {}); // 'close' always follows
  ws.on('close', () => leave(ws));
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return ws.close(1003);
    }
    if (msg?.type === 'join' && !ws.roomId) {
      if (!ROOM_ID.test(msg.room) || !CLIENT_ID.test(msg.clientId)) return ws.close(1008);
      join(ws, msg.room, msg.clientId);
    } else if (msg?.type === 'signal' && ws.roomId) {
      const room = rooms.get(ws.roomId);
      if (room?.get(ws.clientId) !== ws) return;
      for (const other of room.values()) if (other !== ws) send(other, msg);
    }
  });
});

// Drop dead connections so they don't hold a seat in a room.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) ws.terminate();
    else {
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 15_000);

server.listen(PORT, () => console.log(`Share Screen running at http://localhost:${PORT}`));
 
