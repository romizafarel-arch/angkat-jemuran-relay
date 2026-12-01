// Web Crypto only (Node and Workers both have it), so this file runs unchanged on either.
function randomInt(n) {
  const buf = new Uint32Array(1);
  const limit = 2 ** 32 - (2 ** 32 % n);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// No I or O, so codes never get confused with 1 or 0 when read off a TV.
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_RE = /^[A-HJ-NP-Z]{4}$/;

export const LIMITS = {
  maxRooms: 200,
  roomsPerIp: 3,
  slots: 2,
  maxMessageBytes: 256,
  rateBurst: 60,
  ratePerSec: 30,
  roomIdleMs: 15 * 60_000,
  slotReserveMs: 2 * 60_000,
  unjoinedMs: 30_000,
};

export function randomCode(rng = randomInt) {
  let code = '';
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[rng(CODE_ALPHABET.length)];
  return code;
}

export function normalizeCode(code) {
  if (typeof code !== 'string') return null;
  const up = code.trim().toUpperCase();
  return CODE_RE.test(up) ? up : null;
}

// Browsers always send Origin on WebSocket upgrades; scripts without one pass.
// With no allow list set, everything passes (LAN and local tests).
export function originAllowed(origin, host, allowed = []) {
  if (!allowed.length || !origin) return true;
  try {
    if (new URL(origin).host === host) return true;
  } catch {
    return false;
  }
  return allowed.includes(origin);
}

export function parseMessage(raw, maxBytes = LIMITS.maxMessageBytes) {
  const isText = typeof raw === 'string';
  if (!isText && !(raw instanceof Uint8Array)) return { error: 'bad_json' };
  const size = isText ? new TextEncoder().encode(raw).length : raw.byteLength;
  if (size > maxBytes) return { error: 'too_big' };
  let msg;
  try {
    msg = JSON.parse(isText ? raw : new TextDecoder().decode(raw));
  } catch {
    return { error: 'bad_json' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
    return { error: 'bad_json' };
  }
  return { msg };
}

/**
 * Room bookkeeping without any network code. A conn is anything with
 * send(string) and close(code, reason); the server wraps a ws socket.
 */
export function createRelay({ limits = {}, now = Date.now, rng = randomInt } = {}) {
  const L = { ...LIMITS, ...limits };
  const rooms = new Map();
  const clients = new Set();

  const send = (c, obj) => {
    if (!c.closed) c.conn.send(JSON.stringify(obj));
  };
  const fail = (c, reason) => send(c, { type: 'error', reason });
  const kick = (c, code, reason) => {
    if (c.closed) return;
    c.closed = true;
    c.conn.close(code, reason);
  };

  function allow(c) {
    const t = now();
    c.tokens = Math.min(L.rateBurst, c.tokens + ((t - c.lastAt) * L.ratePerSec) / 1000);
    c.lastAt = t;
    if (c.tokens < 1) return false;
    c.tokens -= 1;
    return true;
  }

  function slotFree(room, slot) {
    const entry = room.slots.get(slot);
    return !entry || (!entry.client && now() - entry.leftAt > L.slotReserveMs);
  }

  function closeRoom(room, reason) {
    rooms.delete(room.code);
    for (const entry of room.slots.values()) {
      if (!entry.client) continue;
      send(entry.client, { type: 'room_closed', reason });
      entry.client.room = null;
      kick(entry.client, 4001, reason);
    }
    room.host.room = null;
    send(room.host, { type: 'room_closed', reason });
    kick(room.host, 4001, reason);
  }

  function createRoom(c) {
    if (c.role) return fail(c, 'already_joined');
    if (rooms.size >= L.maxRooms) return fail(c, 'too_many_rooms');
    if (c.ip && [...rooms.values()].filter((r) => r.host.ip === c.ip).length >= L.roomsPerIp) {
      return fail(c, 'too_many_rooms');
    }
    let code;
    for (let i = 0; i < 20 && (!code || rooms.has(code)); i++) code = randomCode(rng);
    if (rooms.has(code)) return fail(c, 'too_many_rooms');

    const room = { code, host: c, slots: new Map(), activeAt: now() };
    rooms.set(code, room);
    c.role = 'host';
    c.room = room;
    send(c, { type: 'room_created', code });
  }

  function joinRoom(c, m) {
    if (c.role) return fail(c, 'already_joined');
    const code = normalizeCode(m.code);
    if (!code) return fail(c, 'bad_code');
    const room = rooms.get(code);
    if (!room) return fail(c, 'no_room');

    let slot = 0;
    if (typeof m.token === 'string') {
      for (const [s, entry] of room.slots) if (entry.token === m.token) slot = s;
    }
    const rejoin = slot > 0;
    if (rejoin) {
      const old = room.slots.get(slot).client;
      if (old) {
        old.room = null;
        kick(old, 4002, 'replaced');
      }
    } else if (m.slot != null) {
      if (!Number.isInteger(m.slot) || m.slot < 1 || m.slot > L.slots) return fail(c, 'bad_slot');
      if (!slotFree(room, m.slot)) return fail(c, 'slot_taken');
      slot = m.slot;
    } else {
      for (let s = 1; s <= L.slots && !slot; s++) if (slotFree(room, s)) slot = s;
      if (!slot) return fail(c, 'room_full');
    }

    const token = rejoin ? m.token : randomToken();
    room.slots.set(slot, { token, client: c, leftAt: 0 });
    room.activeAt = now();
    c.role = 'controller';
    c.room = room;
    c.slot = slot;
    send(c, { type: 'joined', slot, token });
    send(room.host, { type: 'player_joined', slot });
  }

  function input(c, m) {
    if (c.role !== 'controller' || !c.room) return fail(c, 'not_joined');
    c.room.activeAt = now();
    send(c.room.host, {
      type: 'player_input',
      slot: c.slot,
      left: m.left === true,
      right: m.right === true,
      grab: m.grab === true,
    });
  }

  return {
    connect(conn, ip = '') {
      const c = { conn, ip, role: null, room: null, slot: 0, closed: false, tokens: L.rateBurst, lastAt: now(), connectedAt: now() };
      clients.add(c);
      return c;
    },

    message(c, raw) {
      if (c.closed) return;
      if (!allow(c)) {
        fail(c, 'rate_limited');
        return kick(c, 1008, 'rate_limited');
      }
      const { msg, error } = parseMessage(raw, L.maxMessageBytes);
      if (error) return fail(c, error);
      if (msg.type === 'create_room') return createRoom(c);
      if (msg.type === 'join_room') return joinRoom(c, msg);
      if (msg.type === 'input') return input(c, msg);
      fail(c, 'unknown_type');
    },

    disconnect(c) {
      c.closed = true;
      clients.delete(c);
      const room = c.room;
      if (!room) return;
      c.room = null;
      if (c.role === 'host') return closeRoom(room, 'host_left');
      const entry = room.slots.get(c.slot);
      if (entry?.client !== c) return;
      entry.client = null;
      entry.leftAt = now();
      send(room.host, { type: 'player_left', slot: c.slot });
    },

    sweep() {
      const t = now();
      for (const room of [...rooms.values()]) {
        if (t - room.activeAt > L.roomIdleMs) closeRoom(room, 'idle');
      }
      for (const c of clients) {
        if (!c.role && t - c.connectedAt > L.unjoinedMs) kick(c, 4003, 'idle');
      }
    },

    stats() {
      return { rooms: rooms.size, clients: clients.size };
    },
  };
}
