// Phone controllers through the Angkat Jemuran relay. Copy to src/input/remote.js in the game.
// Relay slot N is player N. Inputs are reported as held, edge detection stays with the caller.

const IDLE = Object.freeze({ left: false, right: false, grab: false });
// The controller repeats its state every 2 s; silence past this means the phone is gone or stalled.
const STALE_MS = 3500;

export function createRemote(url, { onRoom, onJoin, onLeave, onError, onClose, now = Date.now } = {}) {
  const held = new Map();
  const seen = new Map();
  const blocked = new Map();
  let code = null;

  const ws = new WebSocket(url);
  ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'create_room' })));
  ws.addEventListener('message', (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'room_created') {
      code = m.code;
      onRoom?.(code);
    } else if (m.type === 'player_joined') {
      held.set(m.slot, IDLE);
      seen.set(m.slot, now());
      onJoin?.(m.slot);
    } else if (m.type === 'player_left') {
      held.delete(m.slot);
      seen.delete(m.slot);
      onLeave?.(m.slot);
    } else if (m.type === 'player_input' && held.has(m.slot)) {
      held.set(m.slot, { left: m.left === true, right: m.right === true, grab: m.grab === true });
      seen.set(m.slot, now());
    } else if (m.type === 'error') {
      onError?.(m.reason);
    }
  });
  ws.addEventListener('close', () => {
    held.clear();
    code = null;
    onClose?.();
  });

  return {
    get code() { return code; },
    connected(slot) { return held.has(slot); },
    read(slot) {
      const fresh = now() - (seen.get(slot) ?? 0) <= STALE_MS;
      const state = fresh ? (held.get(slot) ?? IDLE) : IDLE;
      const block = blocked.get(slot);
      if (!block) return { ...state };
      const out = { ...state };
      for (const key of block) {
        if (!state[key]) block.delete(key);
        else out[key] = false;
      }
      return out;
    },
    // Same contract as createInput().latchHeld: buttons held across a scene change stay silent until released.
    latch() {
      blocked.clear();
      for (const [slot, state] of held) {
        blocked.set(slot, new Set(Object.keys(state).filter((k) => state[k])));
      }
    },
    close() { ws.close(); },
  };
}
