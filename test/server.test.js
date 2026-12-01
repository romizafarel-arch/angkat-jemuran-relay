import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket as NodeWs } from 'ws';
import { clientIp, startServer } from '../src/server.js';
import { createRemote } from '../adapter/remote.js';

let server;
let base;

before(async () => {
  server = await startServer({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${server.port}`;
});
after(() => server.close());

function phone() {
  const ws = new WebSocket(`ws://${base}/ws`);
  const queue = [];
  const waiters = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  const opened = new Promise((resolve) => ws.addEventListener('open', resolve));
  return {
    ws,
    opened,
    send: (obj) => ws.send(JSON.stringify(obj)),
    next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))),
    closed: new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e.code))),
  };
}

function until(check, ms = 2000, label = check.toString()) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error(`timed out: ${label}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test('serves the controller page and nothing outside the whitelist', async () => {
  const page = await fetch(`http://${base}/?room=ABCD`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /Kiri/);
  assert.equal((await fetch(`http://${base}/controller.js`)).status, 200);
  assert.equal((await fetch(`http://${base}/../package.json`)).status, 404);
  assert.equal((await fetch(`http://${base}/%2e%2e/src/relay.js`)).status, 404);
  assert.equal((await fetch(`http://${base}/healthz`)).status, 200);
});

test('remote.js adapter end to end: room, join, input, latch, reconnect, leave', async () => {
  const events = [];
  const remote = createRemote(`ws://${base}/ws`, {
    onRoom: (c) => events.push(['room', c]),
    onJoin: (s) => events.push(['join', s]),
    onLeave: (s) => events.push(['leave', s]),
  });
  await until(() => remote.code);
  assert.match(remote.code, /^[A-HJ-NP-Z]{4}$/);

  const p1 = phone();
  await p1.opened;
  p1.send({ type: 'join_room', code: remote.code });
  const joined = await p1.next();
  assert.equal(joined.slot, 1);
  await until(() => remote.connected(1));

  p1.send({ type: 'input', left: false, right: true, grab: true });
  await until(() => remote.read(1).grab);
  assert.deepEqual(remote.read(1), { left: false, right: true, grab: true });
  assert.deepEqual(remote.read(2), { left: false, right: false, grab: false });

  remote.latch();
  assert.deepEqual(remote.read(1), { left: false, right: false, grab: false });
  p1.send({ type: 'input', left: false, right: false, grab: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(remote.read(1).right, false);
  assert.equal(remote.read(1).grab, false, 'still held since the latch');
  p1.send({ type: 'input', left: false, right: false, grab: false });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(remote.read(1).grab, false, 'release clears the latch');
  p1.send({ type: 'input', left: false, right: false, grab: true });
  await until(() => remote.read(1).grab);

  p1.ws.close();
  await until(() => !remote.connected(1));

  const again = phone();
  await again.opened;
  again.send({ type: 'join_room', code: remote.code, token: joined.token });
  assert.deepEqual(await again.next(), { type: 'joined', slot: 1, token: joined.token });
  await until(() => remote.connected(1));
  assert.deepEqual(remote.read(1), { left: false, right: false, grab: false }, 'rejoin starts idle');

  assert.deepEqual(events.map((e) => e[0]), ['room', 'join', 'leave', 'join']);

  remote.close();
  assert.deepEqual(await again.next(), { type: 'room_closed', reason: 'host_left' });
  assert.equal(await again.closed, 4001);
});

test('oversized frames are cut by the transport', async () => {
  const p = phone();
  await p.opened;
  p.send({ type: 'input', pad: 'x'.repeat(2000) });
  assert.equal(await p.closed, 1009);
});

const closeCode = (ws) => new Promise((resolve) => ws.on('close', resolve));

test('browser origins outside the allow list are refused; same-host and no-origin pass', async () => {
  const s = await startServer({ port: 0, host: '127.0.0.1', allowedOrigins: ['https://angkat.netlify.app'] });
  const url = `ws://127.0.0.1:${s.port}/ws`;
  try {
    assert.equal(await closeCode(new NodeWs(url, { origin: 'https://evil.example' })), 1008);

    const good = new NodeWs(url, { origin: 'https://angkat.netlify.app' });
    await new Promise((resolve) => good.on('open', resolve));
    good.send(JSON.stringify({ type: 'create_room' }));
    const reply = JSON.parse(await new Promise((resolve) => good.once('message', resolve)));
    assert.equal(reply.type, 'room_created');
    good.close();

    const bare = new NodeWs(url);
    await new Promise((resolve) => bare.on('open', resolve));
    bare.close();
  } finally {
    await s.close();
  }
});

test('connections per IP are capped and freed when sockets close', async () => {
  const s = await startServer({ port: 0, host: '127.0.0.1', maxPerIp: 2 });
  const url = `ws://127.0.0.1:${s.port}/ws`;
  const open = async () => {
    const ws = new NodeWs(url);
    await new Promise((resolve) => ws.on('open', resolve));
    return ws;
  };
  try {
    const a = await open();
    const b = await open();
    assert.equal(await closeCode(new NodeWs(url)), 1013);
    a.close();
    await closeCode(a);
    const c = await open();
    c.close();
    b.close();
  } finally {
    await s.close();
  }
});

test('clientIp trusts X-Forwarded-For only when told to', () => {
  const req = { headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientIp(req, false), '10.0.0.1');
  assert.equal(clientIp(req, true), '9.9.9.9');
});

test('remote.js treats a silent phone as released after 3.5 s', async () => {
  let t = 1_000;
  const remote = createRemote(`ws://${base}/ws`, { now: () => t });
  await until(() => remote.code);
  const p = phone();
  await p.opened;
  p.send({ type: 'join_room', code: remote.code });
  await p.next();
  p.send({ type: 'input', left: false, right: true, grab: false });
  await until(() => remote.read(1).right);

  t += 3_000;
  assert.equal(remote.read(1).right, true, 'inside the heartbeat window');
  t += 600;
  assert.equal(remote.read(1).right, false, 'stalled phone must not keep walking');

  p.send({ type: 'input', left: false, right: true, grab: false });
  await until(() => remote.read(1).right);
  remote.close();
});
