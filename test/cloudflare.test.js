import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket as NodeWs } from 'ws';
import { createRemote } from '../adapter/remote.js';

// Runs against a live Worker: `CF_URL=http://127.0.0.1:8799 npm run test:cf` (see README).
// CF_ORIGIN is one browser origin the Worker allows (default https://angkat.netlify.app); everything else must be refused.
const base = process.env.CF_URL?.replace(/\/$/, '');
const allowedOrigin = process.env.CF_ORIGIN ?? 'https://angkat.netlify.app';
const skip = base ? false : 'set CF_URL to a running Worker';
const wsUrl = base?.replace(/^http/, 'ws') + '/ws';

function phone(options) {
  const ws = new NodeWs(wsUrl, options);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const m = JSON.parse(data.toString());
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  return {
    ws,
    opened: new Promise((resolve) => ws.on('open', resolve)),
    closed: new Promise((resolve) => ws.on('close', (code) => resolve(code))),
    send: (obj) => ws.send(JSON.stringify(obj)),
    next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))),
  };
}

function until(check, ms = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error(`timed out: ${check}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('worker serves health, the controller page, /skor, and 404 elsewhere', { skip }, async () => {
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  const page = await fetch(`${base}/?room=ABCD`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Kiri/);
  assert.equal((await fetch(`${base}/controller.js`)).status, 200);
  const skor = await fetch(`${base}/skor`);
  assert.equal(skor.status, 200);
  assert.match(await skor.text(), /Papan skor/);
  assert.equal((await fetch(`${base}/skor.js`)).status, 200);
  assert.equal((await fetch(`${base}/skor.css`)).status, 200);
  assert.equal((await fetch(`${base}/ws`)).status, 426);
});

test('scoreboard API works end-to-end on the live Worker', { skip }, async () => {
  const post = await fetch(`${base}/api/score`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: allowedOrigin },
    body: JSON.stringify({ mode: 'solo', place: 'halaman', names: ['CFTEST'], score: 250, wave: 4 }),
  });
  assert.equal(post.status, 200);
  assert.equal(post.headers.get('access-control-allow-origin'), allowedOrigin);
  const saved = await post.json();
  assert.equal(saved.ok, true);
  assert.ok(saved.best >= 250);

  const top = await (await fetch(`${base}/api/top?mode=solo&limit=10`)).json();
  assert.ok(Array.isArray(top.rows) && top.rows.length >= 1);

  const player = await (await fetch(`${base}/api/player?name=cftest`)).json();
  assert.equal(player.name, 'CFTEST');
  assert.ok(player.modes.solo.score >= 250);
  assert.ok(player.runs.length >= 1);
});

test('same protocol as the Node relay: create, join, input, rejoin, host leaves', { skip }, async () => {
  const remote = createRemote(wsUrl);
  await until(() => remote.code);
  assert.match(remote.code, /^[A-HJ-NP-Z]{4}$/);

  const p = phone();
  await p.opened;
  p.send({ type: 'join_room', code: remote.code.toLowerCase() });
  const joined = await p.next();
  assert.equal(joined.type, 'joined');
  assert.equal(joined.slot, 1);
  await until(() => remote.connected(1));

  p.send({ type: 'input', left: false, right: true, grab: true });
  await until(() => remote.read(1).grab);
  assert.deepEqual(remote.read(1), { left: false, right: true, grab: true });

  p.ws.close();
  await until(() => !remote.connected(1));
  const again = phone();
  await again.opened;
  again.send({ type: 'join_room', code: remote.code, token: joined.token });
  assert.deepEqual(await again.next(), { type: 'joined', slot: 1, token: joined.token });

  remote.close();
  assert.deepEqual(await again.next(), { type: 'room_closed', reason: 'host_left' });
  assert.equal(await again.closed, 4001);
});

test('errors, oversize payloads, and rate limit behave like the Node relay', { skip }, async () => {
  const p = phone();
  await p.opened;
  p.send({ type: 'join_room', code: 'ZZZZ' });
  assert.deepEqual(await p.next(), { type: 'error', reason: 'no_room' });
  p.send({ type: 'input', pad: 'x'.repeat(300) });
  assert.deepEqual(await p.next(), { type: 'error', reason: 'too_big' });
  p.send({ type: 'nope' });
  assert.deepEqual(await p.next(), { type: 'error', reason: 'unknown_type' });
  for (let i = 0; i < 80; i++) p.send({ type: 'input', left: true });
  assert.equal(await p.closed, 1008);
});

test('browser origins outside the allow list get 403; allowed and absent origins connect', { skip }, async () => {
  const bad = new NodeWs(wsUrl, { origin: 'https://evil.example' });
  bad.on('error', () => {});
  const status = await new Promise((resolve) => bad.on('unexpected-response', (_req, res) => resolve(res.statusCode)));
  bad.terminate();
  assert.equal(status, 403);

  for (const options of [{ origin: allowedOrigin }, {}]) {
    const ok = phone(options);
    await ok.opened;
    ok.ws.close();
  }
});
