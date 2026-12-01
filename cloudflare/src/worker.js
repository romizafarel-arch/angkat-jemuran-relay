import { DurableObject } from 'cloudflare:workers';
import { createRelay, originAllowed } from '../../src/relay.js';

const SWEEP_MS = 15_000;
// Workers cannot send ping frames; the controller repeats its state every 2 s, so silence means it is gone.
const STALE_MS = 20_000;
const MAX_PER_IP = 30;

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.relay = createRelay();
    this.sockets = new Map();
    this.perIp = new Map();
    setInterval(() => this.sweep(), SWEEP_MS);
  }

  fetch(request) {
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const { 0: peer, 1: ws } = new WebSocketPair();
    ws.accept();

    if ((this.perIp.get(ip) ?? 0) >= MAX_PER_IP) {
      ws.close(4013, 'busy');
      return new Response(null, { status: 101, webSocket: peer });
    }
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);

    const client = this.relay.connect(
      {
        send: (s) => {
          try { ws.send(s); } catch { /* socket already closed */ }
        },
        close: (code, reason) => {
          try { ws.close(code, reason); } catch { ws.close(); }
        },
      },
      ip,
    );
    const entry = { client, lastAt: Date.now(), ws };
    this.sockets.set(ws, entry);

    ws.addEventListener('message', (e) => {
      entry.lastAt = Date.now();
      this.relay.message(client, e.data);
    });
    const gone = () => {
      if (!this.sockets.delete(ws)) return;
      this.relay.disconnect(client);
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left > 0) this.perIp.set(ip, left);
      else this.perIp.delete(ip);
    };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);

    return new Response(null, { status: 101, webSocket: peer });
  }

  sweep() {
    this.relay.sweep();
    const now = Date.now();
    for (const { client, lastAt, ws } of this.sockets.values()) {
      if (client.role === 'controller' && now - lastAt > STALE_MS) ws.close(4004, 'stale');
    }
  }
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return new Response('ok');
    if (url.pathname !== '/ws') return new Response('not found', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });

    const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!originAllowed(request.headers.get('Origin'), url.host, allowed)) return new Response('origin', { status: 403 });

    return env.HUB.get(env.HUB.idFromName('main')).fetch(request);
  },
};
