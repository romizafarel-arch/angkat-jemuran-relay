import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay, normalizeCode, originAllowed, parseMessage, randomCode, CODE_ALPHABET } from '../src/relay.js';

function fakeConn() {
  return {
    sent: [],
    closed: null,
    send(s) { this.sent.push(JSON.parse(s)); },
    close(code, reason) { this.closed = { code, reason }; },
    last() { return this.sent.at(-1); },
  };
}

function setup(opts = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const relay = createRelay({ now: clock.now, ...opts });
  const join = () => {
    const conn = fakeConn();
    return { conn, c: relay.connect(conn) };
  };
  const say = (who, obj) => relay.message(who.c, JSON.stringify(obj));
  const host = join();
  say(host, { type: 'create_room' });
  const code = host.conn.last().code;
  return { relay, clock, join, say, host, code };
}

test('room codes use 4 letters without O, 0, I, or 1', () => {
  assert.ok(!/[OI01]/.test(CODE_ALPHABET));
  for (let i = 0; i < 500; i++) assert.match(randomCode(), /^[A-HJ-NP-Z]{4}$/);
  assert.equal(normalizeCode(' abcd '), 'ABCD');
  assert.equal(normalizeCode('ABIO'), null);
  assert.equal(normalizeCode('AB1D'), null);
  assert.equal(normalizeCode('ABCDE'), null);
  assert.equal(normalizeCode(1234), null);
});

test('parseMessage rejects oversized, non-JSON, and typeless payloads', () => {
  assert.deepEqual(parseMessage('x'.repeat(300), 256), { error: 'too_big' });
  assert.deepEqual(parseMessage('{nope'), { error: 'bad_json' });
  assert.deepEqual(parseMessage('[1]'), { error: 'bad_json' });
  assert.deepEqual(parseMessage('{"a":1}'), { error: 'bad_json' });
  assert.deepEqual(parseMessage(null), { error: 'bad_json' });
  assert.deepEqual(parseMessage(Buffer.from('{"type":"input"}')), { msg: { type: 'input' } });
});

test('create, join, and forward input to the host', () => {
  const { join, say, host, code } = setup();
  assert.match(code, /^[A-HJ-NP-Z]{4}$/);

  const p = join();
  say(p, { type: 'join_room', code: code.toLowerCase() });
  const joined = p.conn.last();
  assert.equal(joined.type, 'joined');
  assert.equal(joined.slot, 1);
  assert.equal(typeof joined.token, 'string');
  assert.deepEqual(host.conn.last(), { type: 'player_joined', slot: 1 });

  say(p, { type: 'input', left: false, right: true, grab: 'yes', extra: 'x'.repeat(10) });
  assert.deepEqual(host.conn.last(), { type: 'player_input', slot: 1, left: false, right: true, grab: false });
});

test('auto-assigns slots 1 then 2, then reports the room full', () => {
  const { join, say, code } = setup();
  const a = join(); say(a, { type: 'join_room', code });
  const b = join(); say(b, { type: 'join_room', code });
  const c = join(); say(c, { type: 'join_room', code });
  assert.equal(a.conn.last().slot, 1);
  assert.equal(b.conn.last().slot, 2);
  assert.deepEqual(c.conn.last(), { type: 'error', reason: 'room_full' });
});

test('explicit slot requests are validated', () => {
  const { join, say, code } = setup();
  const a = join(); say(a, { type: 'join_room', code, slot: 2 });
  assert.equal(a.conn.last().slot, 2);
  const b = join(); say(b, { type: 'join_room', code, slot: 2 });
  assert.deepEqual(b.conn.last(), { type: 'error', reason: 'slot_taken' });
  say(b, { type: 'join_room', code, slot: 3 });
  assert.deepEqual(b.conn.last(), { type: 'error', reason: 'bad_slot' });
  say(b, { type: 'join_room', code, slot: '1' });
  assert.deepEqual(b.conn.last(), { type: 'error', reason: 'bad_slot' });
});

test('join errors: bad code, unknown room, joining twice, input before join', () => {
  const { join, say, host, code } = setup();
  const p = join();
  say(p, { type: 'input', left: true });
  assert.deepEqual(p.conn.last(), { type: 'error', reason: 'not_joined' });
  say(p, { type: 'join_room', code: 'O0I1' });
  assert.deepEqual(p.conn.last(), { type: 'error', reason: 'bad_code' });
  say(p, { type: 'join_room', code: code === 'ZZZZ' ? 'YYYY' : 'ZZZZ' });
  assert.deepEqual(p.conn.last(), { type: 'error', reason: 'no_room' });
  say(p, { type: 'join_room', code });
  say(p, { type: 'join_room', code });
  assert.deepEqual(p.conn.last(), { type: 'error', reason: 'already_joined' });
  say(host, { type: 'create_room' });
  assert.deepEqual(host.conn.last(), { type: 'error', reason: 'already_joined' });
  say(p, { type: 'dance' });
  assert.deepEqual(p.conn.last(), { type: 'error', reason: 'unknown_type' });
});

test('reconnect with token returns to the same slot and keeps it reserved', () => {
  const { relay, clock, join, say, host, code } = setup();
  const a = join(); say(a, { type: 'join_room', code });
  const { token } = a.conn.last();
  relay.disconnect(a.c);
  assert.deepEqual(host.conn.last(), { type: 'player_left', slot: 1 });

  const stranger = join(); say(stranger, { type: 'join_room', code });
  assert.equal(stranger.conn.last().slot, 2, 'slot 1 stays reserved for its token');

  clock.advance(30_000);
  const back = join(); say(back, { type: 'join_room', code, token, slot: 2 });
  assert.deepEqual(back.conn.last(), { type: 'joined', slot: 1, token });
  assert.deepEqual(host.conn.last(), { type: 'player_joined', slot: 1 });
});

test('reconnect while the old socket still looks alive replaces it', () => {
  const { relay, join, say, host, code } = setup();
  const a = join(); say(a, { type: 'join_room', code });
  const { token } = a.conn.last();
  const b = join(); say(b, { type: 'join_room', code, token });
  assert.equal(b.conn.last().slot, 1);
  assert.equal(a.conn.closed.code, 4002);
  const before = host.conn.sent.length;
  relay.disconnect(a.c);
  assert.equal(host.conn.sent.length, before, 'stale socket closing must not announce player_left');
});

test('reserved slot frees up after the reserve window', () => {
  const { relay, clock, join, say, code } = setup({ limits: { slotReserveMs: 1000 } });
  const a = join(); say(a, { type: 'join_room', code, slot: 1 });
  relay.disconnect(a.c);
  clock.advance(1001);
  const b = join(); say(b, { type: 'join_room', code, slot: 1 });
  assert.equal(b.conn.last().slot, 1);
  assert.notEqual(b.conn.last().token, a.conn.sent[0].token);
});

test('host leaving closes the room for everyone', () => {
  const { relay, join, say, host, code } = setup();
  const a = join(); say(a, { type: 'join_room', code });
  relay.disconnect(host.c);
  assert.deepEqual(a.conn.last(), { type: 'room_closed', reason: 'host_left' });
  assert.equal(a.conn.closed.code, 4001);
  const late = join(); say(late, { type: 'join_room', code });
  assert.deepEqual(late.conn.last(), { type: 'error', reason: 'no_room' });
  assert.equal(relay.stats().rooms, 0);
});

test('idle rooms expire; controller input keeps them alive', () => {
  const { relay, clock, join, say, host, code } = setup({ limits: { roomIdleMs: 1000 } });
  const a = join(); say(a, { type: 'join_room', code });
  clock.advance(900);
  say(a, { type: 'input', left: false, right: false, grab: false });
  clock.advance(900);
  relay.sweep();
  assert.equal(relay.stats().rooms, 1);
  clock.advance(200);
  relay.sweep();
  assert.equal(relay.stats().rooms, 0);
  assert.deepEqual(host.conn.last(), { type: 'room_closed', reason: 'idle' });
});

test('sockets that never create or join are closed', () => {
  const { relay, clock, join } = setup({ limits: { unjoinedMs: 1000 } });
  const lurker = join();
  clock.advance(1001);
  relay.sweep();
  assert.equal(lurker.conn.closed.code, 4003);
});

test('active room count is capped', () => {
  const { join, say } = setup({ limits: { maxRooms: 1 } });
  const h2 = join(); say(h2, { type: 'create_room' });
  assert.deepEqual(h2.conn.last(), { type: 'error', reason: 'too_many_rooms' });
});

test('code collisions retry instead of overwriting a room', () => {
  let n = 0;
  const seq = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  const { join, say, code } = setup({ rng: () => seq[n++ % seq.length] });
  assert.equal(code, 'AAAA');
  const h2 = join(); say(h2, { type: 'create_room' });
  assert.equal(h2.conn.last().code, 'BBBB');
});

test('message floods are rate limited and the socket is closed', () => {
  const { join, say, host, code } = setup({ limits: { rateBurst: 5, ratePerSec: 1 } });
  const p = join(); say(p, { type: 'join_room', code });
  for (let i = 0; i < 4; i++) say(p, { type: 'input', left: true });
  const forwarded = host.conn.sent.filter((m) => m.type === 'player_input').length;
  assert.equal(forwarded, 4);
  say(p, { type: 'input', left: true });
  assert.deepEqual(p.conn.sent.at(-1), { type: 'error', reason: 'rate_limited' });
  assert.equal(p.conn.closed.code, 1008);
  say(p, { type: 'input', left: true });
  assert.equal(host.conn.sent.filter((m) => m.type === 'player_input').length, 4);
});

test('oversized messages are rejected without forwarding', () => {
  const { join, say, host, code } = setup();
  const p = join(); say(p, { type: 'join_room', code });
  const before = host.conn.sent.length;
  say(p, { type: 'input', left: true, pad: 'x'.repeat(300) });
  assert.deepEqual(p.conn.last(), { type: 'error', reason: 'too_big' });
  assert.equal(host.conn.sent.length, before);
});

test('one IP can host only a few rooms; other IPs are unaffected', () => {
  const relay = createRelay({ limits: { roomsPerIp: 2 } });
  const open = (ip) => {
    const conn = fakeConn();
    const c = relay.connect(conn, ip);
    relay.message(c, JSON.stringify({ type: 'create_room' }));
    return conn.last();
  };
  assert.equal(open('1.1.1.1').type, 'room_created');
  assert.equal(open('1.1.1.1').type, 'room_created');
  assert.deepEqual(open('1.1.1.1'), { type: 'error', reason: 'too_many_rooms' });
  assert.equal(open('2.2.2.2').type, 'room_created');
});

test('originAllowed: open without a list, same host always, otherwise the list', () => {
  const list = ['https://angkat.netlify.app'];
  assert.equal(originAllowed('https://evil.example', 'relay.app', []), true);
  assert.equal(originAllowed(undefined, 'relay.app', list), true);
  assert.equal(originAllowed('https://relay.app', 'relay.app', list), true);
  assert.equal(originAllowed('https://angkat.netlify.app', 'relay.app', list), true);
  assert.equal(originAllowed('https://evil.example', 'relay.app', list), false);
  assert.equal(originAllowed('not a url', 'relay.app', list), false);
});
