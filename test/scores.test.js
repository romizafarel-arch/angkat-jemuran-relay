import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cleanName, parseRun, createStore } from '../src/scores.js';
import { createApi } from '../src/api.js';

function setup({ allowed = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  let t = 1000;
  const now = () => t;
  const store = createStore((q, ...a) => db.prepare(q).all(...a), () => t++);
  const api = createApi({ store, allowed, now });
  const call = (path, { method = 'GET', body, origin, ip = '1.1.1.1' } = {}) => {
    const headers = { 'cf-connecting-ip': ip };
    if (origin) headers.origin = origin;
    if (body !== undefined) headers['content-type'] = 'application/json';
    return api(new Request(`https://relay.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  };
  const post = (body, opts) => call('/api/score', { method: 'POST', body, ...opts });
  return { store, call, post, tick: (ms) => (t += ms) };
}

test('names are trimmed, upper-cased and limited to 6 arcade characters', () => {
  assert.equal(cleanName('  rina '), 'RINA');
  assert.equal(cleanName('a  b'), 'A B');
  assert.equal(cleanName('budi01'), 'BUDI01');
  for (const bad of ['', '   ', 'tujuhhh', 'rína', 'a|b', '<b>', null, 7]) assert.equal(cleanName(bad), null, String(bad));
});

test('runs are validated per mode, and duo pairs are order-free', () => {
  assert.deepEqual(parseRun({ mode: 'duo', place: 'gang', names: ['rina', 'budi'], score: 90, wave: 3 }).run, {
    mode: 'duo', place: 'gang', p1: 'BUDI', p2: 'RINA', score: 90, wave: 3,
  });
  assert.equal(parseRun({ mode: 'solo', place: 'gang', names: ['rina'], score: 10, wave: 1 }).run.p2, '');
  const base = { mode: 'solo', place: 'halaman', names: ['rina'], score: 50, wave: 2 };
  assert.equal(parseRun({ ...base, mode: 'party' }).error, 'bad_mode');
  assert.equal(parseRun({ ...base, place: 'Gang!' }).error, 'bad_place');
  assert.equal(parseRun({ ...base, names: ['a', 'b'] }).error, 'bad_names');
  assert.equal(parseRun({ ...base, mode: 'duo', names: ['rina', 'RINA'] }).error, 'bad_names');
  assert.equal(parseRun({ ...base, wave: 0 }).error, 'bad_wave');
  assert.equal(parseRun({ ...base, score: -1 }).error, 'bad_score');
  assert.equal(parseRun({ ...base, score: 1401 }).error, 'bad_score');
  assert.equal(parseRun({ ...base, score: 1.5 }).error, 'bad_score');
  assert.equal(parseRun(null).error, 'bad_mode');
});

test('top ranks each team by its best run, ties share a rank, solo and duo never mix', async () => {
  const { post, call } = setup();
  const solo = (name, score, place = 'halaman') => post({ mode: 'solo', place, names: [name], score, wave: 5 });
  await solo('rina', 300);
  await solo('rina', 410, 'gang');
  await solo('budi', 290);
  await solo('sari', 410);
  await post({ mode: 'duo', place: 'halaman', names: ['rina', 'budi'], score: 900, wave: 5 });

  const top = await (await call('/api/top?mode=solo')).json();
  assert.deepEqual(top.rows, [
    { rank: 1, name: 'RINA', score: 410, wave: 5, place: 'gang', plays: 2 },
    { rank: 1, name: 'SARI', score: 410, wave: 5, place: 'halaman', plays: 1 },
    { rank: 3, name: 'BUDI', score: 290, wave: 5, place: 'halaman', plays: 1 },
  ]);

  const halaman = await (await call('/api/top?mode=solo&place=halaman&limit=2')).json();
  assert.deepEqual(halaman.rows.map((r) => [r.name, r.score]), [['SARI', 410], ['RINA', 300]]);

  const duo = await (await call('/api/top?mode=duo')).json();
  assert.deepEqual(duo.rows.map((r) => r.name), ['BUDI & RINA']);
});

test('posting returns the team best and its rank overall and in the place', async () => {
  const { post } = setup();
  await post({ mode: 'solo', place: 'gang', names: ['sari'], score: 500, wave: 5 });
  const first = await (await post({ mode: 'solo', place: 'halaman', names: ['rina'], score: 200, wave: 4 })).json();
  assert.deepEqual(first, { ok: true, best: 200, rank: 2, rankPlace: 1 });
  const worse = await (await post({ mode: 'solo', place: 'halaman', names: ['rina'], score: 100, wave: 2 })).json();
  assert.deepEqual(worse, { ok: true, best: 200, rank: 2, rankPlace: 1 });
});

test('player history shows solo and duo apart, newest first, with ranks', async () => {
  const { post, call } = setup();
  await post({ mode: 'solo', place: 'halaman', names: ['rina'], score: 120, wave: 3 });
  await post({ mode: 'solo', place: 'gang', names: ['budi'], score: 300, wave: 5 });
  await post({ mode: 'duo', place: 'atap', names: ['budi', 'rina'], score: 640, wave: 6 });
  await post({ mode: 'solo', place: 'gang', names: ['rina'], score: 90, wave: 2 });

  const p = await (await call('/api/player?name=rina')).json();
  assert.equal(p.name, 'RINA');
  assert.deepEqual(p.modes, {
    solo: { score: 120, wave: 3, place: 'halaman', plays: 2, rank: 2 },
    duo: { score: 640, wave: 6, place: 'atap', plays: 1, rank: 1 },
  });
  assert.deepEqual(p.runs.map((r) => [r.mode, r.name, r.score]), [
    ['solo', 'RINA', 90],
    ['duo', 'BUDI & RINA', 640],
    ['solo', 'RINA', 120],
  ]);

  const nobody = await (await call('/api/player?name=zz')).json();
  assert.deepEqual(nobody, { name: 'ZZ', modes: {}, runs: [] });
  assert.equal((await call('/api/player?name=')).status, 400);
});

test('bad input, wrong method, unknown path, oversize body', async () => {
  const { call, post } = setup();
  assert.equal((await post({ mode: 'solo', place: 'halaman', names: ['rina'], score: 99999, wave: 1 })).status, 400);
  const raw = await call('/api/score', { method: 'POST', body: 'x'.repeat(600) });
  assert.equal(raw.status, 413);
  assert.equal((await call('/api/score')).status, 405);
  assert.equal((await call('/api/top?mode=party')).status, 400);
  assert.equal((await call('/api/top?mode=solo&place=GANG')).status, 400);
  assert.equal((await call('/api/nope')).status, 404);
});

test('posts are rate limited per IP and the window resets', async () => {
  const { post, tick } = setup();
  const run = { mode: 'solo', place: 'halaman', names: ['rina'], score: 10, wave: 1 };
  for (let i = 0; i < 12; i++) assert.equal((await post(run)).status, 200);
  assert.equal((await post(run)).status, 429);
  assert.equal((await post(run, { ip: '2.2.2.2' })).status, 200);
  tick(60_000);
  assert.equal((await post(run)).status, 200);
});

test('origins: allowed ones get CORS headers, others 403, same host and scripts pass', async () => {
  const { call } = setup({ allowed: ['https://angkat-jemuran.netlify.app'] });
  const ok = await call('/api/top?mode=solo', { origin: 'https://angkat-jemuran.netlify.app' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://angkat-jemuran.netlify.app');

  const pre = await call('/api/score', { method: 'OPTIONS', origin: 'https://angkat-jemuran.netlify.app' });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-methods'), /POST/);

  assert.equal((await call('/api/top?mode=solo', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/api/top?mode=solo', { origin: 'https://relay.test' })).status, 200);
  const script = await call('/api/top?mode=solo');
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('access-control-allow-origin'), null);
});
