import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createRelay, originAllowed } from './relay.js';

// Fixed list so a request path can never reach other files on disk.
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/controller.js': ['controller.js', 'text/javascript; charset=utf-8'],
  '/controller.css': ['controller.css', 'text/css; charset=utf-8'],
};

const MAX_CONNECTIONS = 1000;
const MAX_PER_IP = 30;
const HEARTBEAT_MS = 15_000;

// Behind Fly or Render the socket address is the proxy, so the real client comes from X-Forwarded-For.
// Only turn trustProxy on when a proxy you control sets that header.
export function clientIp(req, trustProxy) {
  const forwarded = trustProxy ? req.headers['x-forwarded-for'] : null;
  return (forwarded ? String(forwarded).split(',')[0].trim() : req.socket.remoteAddress) ?? '';
}

export async function startServer({
  port = 8787,
  host = '0.0.0.0',
  limits,
  now,
  allowedOrigins = [],
  trustProxy = false,
  maxPerIp = MAX_PER_IP,
} = {}) {
  const relay = createRelay({ limits, now });
  const perIp = new Map();

  const http = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname;
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    const file = STATIC[path];
    if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    const body = await readFile(new URL(`../public/${file[0]}`, import.meta.url));
    res.writeHead(200, {
      'content-type': file[1],
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });

  // ws hard-closes anything past maxPayload; the relay answers smaller oversize with too_big.
  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 1024 });

  wss.on('connection', (ws, req) => {
    if (!originAllowed(req.headers.origin, req.headers.host, allowedOrigins)) return ws.close(1008, 'origin');
    const ip = clientIp(req, trustProxy);
    if (wss.clients.size > MAX_CONNECTIONS || (perIp.get(ip) ?? 0) >= maxPerIp) return ws.close(1013, 'busy');
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    const client = relay.connect({
      send: (s) => ws.readyState === ws.OPEN && ws.send(s),
      close: (code, reason) => ws.close(code, reason),
    }, ip);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data, isBinary) => relay.message(client, isBinary ? null : data));
    ws.on('close', () => {
      relay.disconnect(client);
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left > 0) perIp.set(ip, left);
      else perIp.delete(ip);
    });
    ws.on('error', () => ws.terminate());
  });

  // Phones that lose WiFi never send a close frame; missed pongs catch them.
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    relay.sweep();
  }, HEARTBEAT_MS);

  await new Promise((resolve) => http.listen(port, host, resolve));

  return {
    port: http.address().port,
    relay,
    async close() {
      clearInterval(timer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { port } = await startServer({
    port: Number(process.env.PORT) || 8787,
    host: process.env.HOST || '0.0.0.0',
    allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    trustProxy: process.env.TRUST_PROXY === '1',
  });
  console.log(`Relay jalan di port ${port}`);
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) {
        console.log(`  Controller HP: http://${a.address}:${port}/   Relay: ws://${a.address}:${port}/ws`);
      }
    }
  }
}
