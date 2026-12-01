import { originAllowed } from './relay.js';
import { MODES, SCORE_RULES, cleanName, parseRun } from './scores.js';

const MAX_BODY = 512;
const WINDOW_MS = 60_000;
// One laptop and its phones share an IP at a venue, so these stay generous.
const MAX_POSTS = 12;
const MAX_READS = 120;

/** Request in, Response out: the same handler runs in the Durable Object and in Node tests. */
export function createApi({ store, allowed = [], now = Date.now }) {
  const hits = new Map();
  const take = (ip, kind, max) => {
    const key = `${kind}:${ip}`;
    const t = now();
    let h = hits.get(key);
    if (!h || t >= h.resetAt) {
      if (hits.size > 1000) hits.clear();
      h = { count: 0, resetAt: t + WINDOW_MS };
      hits.set(key, h);
    }
    return ++h.count <= max;
  };

  return async function handle(request) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (!originAllowed(origin, url.host, allowed)) return new Response('origin', { status: 403 });

    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    if (origin) {
      headers['access-control-allow-origin'] = origin;
      headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
      headers['access-control-allow-headers'] = 'content-type';
      headers['access-control-max-age'] = '600';
      headers.vary = 'Origin';
    }
    const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
    const fail = (status, error) => reply(status, { error });

    if (request.method === 'OPTIONS') return reply(204);
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const q = url.searchParams;

    if (url.pathname === '/api/score') {
      if (request.method !== 'POST') return fail(405, 'method');
      if (!take(ip, 'post', MAX_POSTS)) return fail(429, 'rate_limited');
      if (Number(request.headers.get('content-length')) > MAX_BODY) return fail(413, 'too_big');
      const text = await request.text();
      if (text.length > MAX_BODY) return fail(413, 'too_big');
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return fail(400, 'bad_json');
      }
      const { run, error } = parseRun(body);
      if (error) return fail(400, error);
      return reply(200, { ok: true, ...store.add(run) });
    }

    if (request.method !== 'GET') return fail(405, 'method');
    if (url.pathname === '/api/top') {
      if (!take(ip, 'read', MAX_READS)) return fail(429, 'rate_limited');
      const mode = q.get('mode');
      if (!MODES.includes(mode)) return fail(400, 'bad_mode');
      const place = q.get('place') || null;
      if (place && !/^[a-z]{1,12}$/.test(place)) return fail(400, 'bad_place');
      const limit = Math.min(Math.max(parseInt(q.get('limit'), 10) || 10, 1), SCORE_RULES.topMax);
      return reply(200, { mode, place, rows: store.top({ mode, place, limit }) });
    }
    if (url.pathname === '/api/player') {
      if (!take(ip, 'read', MAX_READS)) return fail(429, 'rate_limited');
      const name = cleanName(q.get('name'));
      if (!name) return fail(400, 'bad_names');
      return reply(200, store.player(name));
    }
    return fail(404, 'not_found');
  };
}
