const $ = (sel) => document.querySelector(sel);
const CODE_RE = /^[A-HJ-NP-Z]{4}$/;
const HEARTBEAT_MS = 2000;
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

const ERRORS = {
  bad_code: 'Kode harus 4 huruf, tanpa O dan I.',
  no_room: 'Room tidak ditemukan. Cek kode di layar game.',
  room_full: 'Room sudah penuh, dua pemain sudah masuk.',
  slot_taken: 'Posisi pemain itu sudah dipakai HP lain.',
  bad_slot: 'Nomor pemain tidak dikenal.',
};
const CLOSED = {
  host_left: 'Game ditutup. Minta kode baru di layar game.',
  idle: 'Room ditutup karena lama tidak dipakai.',
};

const params = new URLSearchParams(location.search);
const wantedSlot = Number(params.get('slot')) || undefined;

let ws = null;
let code = null;
let slot = 0;
let online = false;
let stayConnected = false;
let retries = 0;
let heartbeat = 0;
let wakeLock = null;

const sent = { left: false, right: false, grab: false };
const pointers = new Map();
const keysHeld = new Set();
const KEY_FOR = { KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right', KeyW: 'grab', Space: 'grab', Enter: 'grab' };

const saved = (c) => {
  try { return JSON.parse(sessionStorage.getItem(`aj-room-${c}`)); } catch { return null; }
};
const save = (c, data) => sessionStorage.setItem(`aj-room-${c}`, JSON.stringify(data));
const forget = (c) => sessionStorage.removeItem(`aj-room-${c}`);

function setStatus(text) {
  $('#status').textContent = text;
  $('#pad').classList.toggle('offline', !online);
}

function showJoin(message = '') {
  $('#pad').hidden = true;
  $('#join').hidden = false;
  $('#join-msg').textContent = message;
  if (code) $('#code').value = code;
  $('#code').focus();
}

function showPad() {
  $('#join').hidden = true;
  $('#pad').hidden = false;
  $('#room').textContent = code;
}

function sendInput() {
  if (!online || ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'input', ...sent }));
}

function refresh() {
  const next = { left: false, right: false, grab: false };
  for (const key of pointers.values()) if (key) next[key] = true;
  for (const k of keysHeld) next[KEY_FOR[k]] = true;
  let changed = false;
  for (const key of Object.keys(next)) {
    if (next[key] === sent[key]) continue;
    sent[key] = next[key];
    changed = true;
    const el = document.querySelector(`[data-key="${key}"]`);
    el.classList.toggle('on', next[key]);
    el.setAttribute('aria-pressed', String(next[key]));
  }
  if (changed) sendInput();
}

function releaseAll() {
  pointers.clear();
  keysHeld.clear();
  refresh();
}

async function keepAwake() {
  // wakeLock only exists on HTTPS; on plain LAN HTTP the note tells players instead.
  if (!('wakeLock' in navigator)) {
    $('#awake').hidden = false;
    return;
  }
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    $('#awake').hidden = true;
  } catch {
    $('#awake').hidden = false;
  }
}

function connect() {
  clearInterval(heartbeat);
  online = false;
  setStatus(retries ? 'Terputus. Menyambung lagi...' : 'Menghubungkan...');
  ws = new WebSocket(WS_URL);

  ws.onopen = () => {
    const prev = saved(code);
    const claim = prev ? { token: prev.token } : { slot: wantedSlot };
    ws.send(JSON.stringify({ type: 'join_room', code, ...claim }));
  };

  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'joined') {
      slot = m.slot;
      online = true;
      retries = 0;
      save(code, { slot, token: m.token });
      $('#slot').textContent = `P${slot}`;
      setStatus('Tersambung');
      showPad();
      keepAwake();
      sendInput();
      heartbeat = setInterval(sendInput, HEARTBEAT_MS);
    } else if (m.type === 'error' && ERRORS[m.reason]) {
      stop(ERRORS[m.reason]);
    } else if (m.type === 'room_closed') {
      stop(CLOSED[m.reason] ?? 'Room ditutup.');
    }
  };

  ws.onclose = () => {
    clearInterval(heartbeat);
    online = false;
    if (!stayConnected) return;
    retries++;
    setStatus('Terputus. Menyambung lagi...');
    setTimeout(connect, Math.min(500 * 2 ** retries, 5000));
  };
}

function stop(message) {
  stayConnected = false;
  online = false;
  forget(code);
  ws?.close();
  releaseAll();
  wakeLock?.release().catch(() => {});
  showJoin(message);
}

function start(raw) {
  const c = String(raw ?? '').trim().toUpperCase();
  if (!CODE_RE.test(c)) return showJoin(ERRORS.bad_code);
  code = c;
  stayConnected = true;
  retries = 0;
  $('#slot').textContent = 'P?';
  showPad();
  connect();
}

$('#join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  start($('#code').value);
});

$('#code').addEventListener('input', (e) => {
  e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
});

// Each finger owns whatever button is under it, so sliding from Kiri to Kanan switches direction.
const buttons = $('.buttons');
const keyAt = (x, y) => document.elementFromPoint(x, y)?.closest('[data-key]')?.dataset.key ?? null;
const track = (e) => {
  e.preventDefault();
  pointers.set(e.pointerId, keyAt(e.clientX, e.clientY));
  refresh();
};
const untrack = (e) => {
  pointers.delete(e.pointerId);
  refresh();
};
// Capture on the container so a finger lifted outside the buttons still reports pointerup.
buttons.addEventListener('pointerdown', (e) => {
  buttons.setPointerCapture(e.pointerId);
  track(e);
});
buttons.addEventListener('pointermove', (e) => pointers.has(e.pointerId) && track(e));
buttons.addEventListener('pointerup', untrack);
buttons.addEventListener('pointercancel', untrack);
buttons.addEventListener('lostpointercapture', untrack);
document.addEventListener('contextmenu', (e) => e.preventDefault());

addEventListener('keydown', (e) => {
  if ($('#pad').hidden || !KEY_FOR[e.code]) return;
  e.preventDefault();
  keysHeld.add(e.code);
  refresh();
});
addEventListener('keyup', (e) => {
  keysHeld.delete(e.code);
  refresh();
});
addEventListener('blur', releaseAll);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') releaseAll();
  else if (online) keepAwake();
});

const fromLink = params.get('room');
if (fromLink) start(fromLink);
else showJoin();
