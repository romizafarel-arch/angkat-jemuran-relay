const PLACE_LABEL = { halaman: 'Halaman', gang: 'Gang', atap: 'Atap' };
const MODE_LABEL = { solo: 'Solo', duo: 'Duo' };
const LIMIT = 20;

const $ = (id) => document.getElementById(id);

const displayName = (name) =>
  name.toLowerCase().replace(/(^|[ &])([a-z])/g, (_, before, ch) => before + ch.toUpperCase());

const placeLabel = (id) => PLACE_LABEL[id] ?? (id ? id[0].toUpperCase() + id.slice(1) : '');

const cleanInput = (raw) => {
  const s = raw.trim().replace(/\s+/g, ' ').toUpperCase();
  return /^[A-Z0-9][A-Z0-9 ]{0,5}$/.test(s) ? s : null;
};

const timeFmt = new Intl.DateTimeFormat('id-ID', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

let mode = 'solo';
let place = '';
let activePlayer = null;
let boardToken = 0;
let playerToken = 0;

function syncUrl() {
  const url = new URL(location.href);
  if (activePlayer) url.searchParams.set('nama', activePlayer);
  else url.searchParams.delete('nama');
  history.replaceState(null, '', url);
}

function makeNameCell(rawName) {
  const wrap = document.createElement('span');
  wrap.className = 'name-cell';
  const parts = rawName.split(' & ');
  parts.forEach((part, idx) => {
    if (idx > 0) wrap.append(' & ');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'name-btn';
    btn.textContent = displayName(part);
    btn.addEventListener('click', () => loadPlayer(part, true));
    wrap.append(btn);
  });
  return wrap;
}

function cell(text, cls = '') {
  const td = document.createElement('td');
  if (cls) td.className = cls;
  td.textContent = text;
  return td;
}

function renderBoard(rows) {
  const tbody = $('board-body');
  tbody.replaceChildren();
  const state = $('board-state');
  const retry = $('board-retry-wrap');
  const wrap = $('board-table-wrap');

  if (rows === null) {
    state.textContent = 'Papan skor tidak terjangkau.';
    state.hidden = false;
    retry.hidden = false;
    wrap.hidden = true;
    return;
  }
  retry.hidden = true;
  if (!rows.length) {
    state.textContent = 'Belum ada skor di sini.';
    state.hidden = false;
    wrap.hidden = true;
    return;
  }

  for (const row of rows) {
    const tr = document.createElement('tr');
    const parts = row.name.split(' & ');
    const isMine = activePlayer && parts.includes(activePlayer);
    if (isMine) tr.classList.add('is-mine');
    else if (row.rank === 1) tr.classList.add('top-one');

    tr.append(cell(isMine ? `→ ${row.rank}` : String(row.rank), 'num'));
    const nameTd = document.createElement('td');
    nameTd.append(makeNameCell(row.name));
    tr.append(nameTd);
    tr.append(cell(String(row.score), 'num'));
    tr.append(cell(String(row.wave), 'num'));
    tr.append(cell(placeLabel(row.place)));
    tr.append(cell(String(row.plays), 'num col-plays'));
    tbody.append(tr);
  }
  state.hidden = true;
  wrap.hidden = false;
}

let lastRows = undefined;

async function loadBoard() {
  const token = ++boardToken;
  lastRows = undefined;
  $('board-state').textContent = 'Memuat papan skor...';
  $('board-state').hidden = false;
  $('board-retry-wrap').hidden = true;
  $('board-table-wrap').hidden = true;

  const q = new URLSearchParams({ mode, limit: String(LIMIT) });
  if (place) q.set('place', place);
  try {
    const res = await fetch(`/api/top?${q}`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error('status');
    const body = await res.json();
    if (token !== boardToken) return;
    lastRows = Array.isArray(body?.rows) ? body.rows : null;
  } catch {
    if (token !== boardToken) return;
    lastRows = null;
  }
  renderBoard(lastRows);
}

function renderPlayer(data) {
  const state = $('player-state');
  const summary = $('player-summary');
  const runsWrap = $('player-runs-wrap');
  const tbody = $('player-runs');

  if (data === null) {
    state.textContent = 'Riwayat tidak terjangkau. Coba lagi sebentar.';
    state.hidden = false;
    summary.hidden = true;
    runsWrap.hidden = true;
    return;
  }
  const hasRuns = Array.isArray(data.runs) && data.runs.length > 0;
  if (!hasRuns) {
    state.textContent = `Belum ada catatan permainan untuk ${displayName(data.name)}.`;
    state.hidden = false;
    summary.hidden = true;
    runsWrap.hidden = true;
    return;
  }

  state.hidden = true;
  summary.replaceChildren();
  for (const m of ['solo', 'duo']) {
    const info = data.modes?.[m];
    const card = document.createElement('div');
    card.className = 'stat-card';
    const title = document.createElement('p');
    title.className = 'stat-mode';
    title.textContent = MODE_LABEL[m];
    card.append(title);

    if (info) {
      const score = document.createElement('p');
      score.className = 'stat-score';
      score.textContent = String(info.score);
      const meta = document.createElement('p');
      meta.className = 'stat-meta';
      meta.textContent = `Peringkat ${info.rank}, gel ${info.wave} di ${placeLabel(info.place)} (${info.plays} kali main)`;
      card.append(score, meta);
    } else {
      const empty = document.createElement('p');
      empty.className = 'stat-meta';
      empty.textContent = 'Belum pernah main di mode ini.';
      card.append(empty);
    }
    summary.append(card);
  }
  summary.hidden = false;

  tbody.replaceChildren();
  for (const r of data.runs) {
    const tr = document.createElement('tr');
    tr.append(cell(MODE_LABEL[r.mode] ?? r.mode));
    const teamTd = document.createElement('td');
    teamTd.append(makeNameCell(r.name));
    tr.append(teamTd);
    tr.append(cell(String(r.score), 'num'));
    tr.append(cell(String(r.wave), 'num'));
    tr.append(cell(placeLabel(r.place)));
    tr.append(cell(r.at ? timeFmt.format(new Date(r.at)) : '', 'col-time'));
    tbody.append(tr);
  }
  runsWrap.hidden = false;
}

async function loadPlayer(rawName, scrollToTop = false) {
  const clean = cleanInput(rawName);
  if (!clean) {
    $('search-err').textContent = 'Masukkan 1 sampai 6 huruf atau angka.';
    return;
  }
  $('search-err').textContent = '';
  activePlayer = clean;
  $('nama').value = displayName(clean);
  $('clear-btn').hidden = false;
  $('player-box').hidden = false;
  $('player-title').textContent = displayName(clean);
  $('player-state').textContent = 'Memuat riwayat...';
  $('player-state').hidden = false;
  $('player-summary').hidden = true;
  $('player-runs-wrap').hidden = true;
  syncUrl();
  if (lastRows !== undefined) renderBoard(lastRows);
  if (scrollToTop) $('player-box').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const token = ++playerToken;
  try {
    const res = await fetch(`/api/player?${new URLSearchParams({ name: clean })}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error('status');
    const body = await res.json();
    if (token !== playerToken) return;
    renderPlayer(body);
  } catch {
    if (token !== playerToken) return;
    renderPlayer(null);
  }
}

function clearPlayer() {
  playerToken += 1;
  activePlayer = null;
  $('nama').value = '';
  $('search-err').textContent = '';
  $('clear-btn').hidden = true;
  $('player-box').hidden = true;
  syncUrl();
  if (lastRows !== undefined) renderBoard(lastRows);
}

for (const btn of document.querySelectorAll('[data-mode]')) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.mode;
    if (next === mode) return;
    mode = next;
    for (const b of document.querySelectorAll('[data-mode]')) {
      b.setAttribute('aria-selected', String(b.dataset.mode === mode));
    }
    loadBoard();
  });
}

for (const btn of document.querySelectorAll('[data-place]')) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.place;
    if (next === place) return;
    place = next;
    for (const b of document.querySelectorAll('[data-place]')) {
      b.setAttribute('aria-pressed', String(b.dataset.place === place));
    }
    loadBoard();
  });
}

$('board-retry').addEventListener('click', loadBoard);
$('clear-btn').addEventListener('click', clearPlayer);
$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  loadPlayer($('nama').value);
});

const initial = new URLSearchParams(location.search).get('nama');
if (initial) loadPlayer(initial);
loadBoard();
