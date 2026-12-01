// Runs, validation and ranking. No network or Cloudflare code, so Node tests can run it on node:sqlite.
export const MODES = Object.freeze(['solo', 'duo']);
export const SCORE_RULES = Object.freeze({
  maxWave: 200,
  // Best case per wave is about 700 (10 clothes and 2 sheets at x4 plus the clear bonus); this leaves room.
  maxScorePerWave: 700,
  topMax: 50,
  historyMax: 100,
});

const PLACE_RE = /^[a-z]{1,12}$/;

// Arcade-style names: upper-case letters, digits and single spaces, 1 to 6 characters.
export function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ').toUpperCase();
  return /^[A-Z0-9][A-Z0-9 ]{0,5}$/.test(name) ? name : null;
}

export function parseRun(body) {
  const { mode, place, names, score, wave } = body ?? {};
  if (!MODES.includes(mode)) return { error: 'bad_mode' };
  if (typeof place !== 'string' || !PLACE_RE.test(place)) return { error: 'bad_place' };
  if (!Array.isArray(names) || names.length !== (mode === 'duo' ? 2 : 1)) return { error: 'bad_names' };
  const clean = names.map(cleanName);
  if (clean.includes(null) || new Set(clean).size !== clean.length) return { error: 'bad_names' };
  if (!Number.isInteger(wave) || wave < 1 || wave > SCORE_RULES.maxWave) return { error: 'bad_wave' };
  if (!Number.isInteger(score) || score < 0 || score > wave * SCORE_RULES.maxScorePerWave) return { error: 'bad_score' };
  // Sorted, so "RINA & BUDI" and "BUDI & RINA" are the same pair.
  const [p1, p2 = ''] = clean.sort();
  return { run: { mode, place, p1, p2, score, wave } };
}

const label = (r) => (r.p2 ? `${r.p1} & ${r.p2}` : r.p1);

/** exec(sql, ...binds) runs one statement and returns an array of row objects. */
export function createStore(exec, now = Date.now) {
  exec(`CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mode TEXT NOT NULL, place TEXT NOT NULL,
    p1 TEXT NOT NULL, p2 TEXT NOT NULL,
    score INTEGER NOT NULL, wave INTEGER NOT NULL, at INTEGER NOT NULL)`);
  exec('CREATE INDEX IF NOT EXISTS runs_p1 ON runs(p1)');
  exec('CREATE INDEX IF NOT EXISTS runs_p2 ON runs(p2)');

  // Rank counts teams by their best score, so ties share a rank.
  const rankOf = (mode, place, score) => {
    const [row] = exec(
      `SELECT COUNT(*) AS n FROM (SELECT MAX(score) AS s FROM runs WHERE mode = ?${place ? ' AND place = ?' : ''} GROUP BY p1, p2) WHERE s > ?`,
      ...(place ? [mode, place] : [mode]),
      score,
    );
    return row.n + 1;
  };

  const teamBest = (r, place) => {
    const [row] = exec(
      `SELECT MAX(score) AS s FROM runs WHERE mode = ? AND p1 = ? AND p2 = ?${place ? ' AND place = ?' : ''}`,
      ...[r.mode, r.p1, r.p2, ...(place ? [place] : [])],
    );
    return row.s;
  };

  return {
    add(r) {
      exec('INSERT INTO runs (mode, place, p1, p2, score, wave, at) VALUES (?, ?, ?, ?, ?, ?, ?)', r.mode, r.place, r.p1, r.p2, r.score, r.wave, now());
      const best = teamBest(r, null);
      return { best, rank: rankOf(r.mode, null, best), rankPlace: rankOf(r.mode, r.place, teamBest(r, r.place)) };
    },

    // `wave` and `place` come from each team's best run: SQLite takes bare columns from the MAX() row.
    top({ mode, place = null, limit = 10 }) {
      const rows = exec(
        `SELECT p1, p2, MAX(score) AS score, wave, place, at, COUNT(*) AS plays FROM runs
         WHERE mode = ?${place ? ' AND place = ?' : ''} GROUP BY p1, p2 ORDER BY score DESC, at ASC LIMIT ?`,
        ...(place ? [mode, place] : [mode]),
        limit,
      );
      let rank = 0;
      return rows.map((r, i) => {
        if (i === 0 || r.score !== rows[i - 1].score) rank = i + 1;
        return { rank, name: label(r), score: r.score, wave: r.wave, place: r.place, plays: r.plays };
      });
    },

    player(name) {
      const best = exec(
        'SELECT mode, MAX(score) AS score, wave, place, COUNT(*) AS plays FROM runs WHERE p1 = ? OR p2 = ? GROUP BY mode',
        name,
        name,
      );
      const modes = {};
      for (const b of best) {
        modes[b.mode] = { score: b.score, wave: b.wave, place: b.place, plays: b.plays, rank: rankOf(b.mode, null, b.score) };
      }
      const runs = exec(
        'SELECT mode, place, p1, p2, score, wave, at FROM runs WHERE p1 = ? OR p2 = ? ORDER BY at DESC, id DESC LIMIT ?',
        name,
        name,
        SCORE_RULES.historyMax,
      ).map((r) => ({ mode: r.mode, place: r.place, name: label(r), score: r.score, wave: r.wave, at: r.at }));
      return { name, modes, runs };
    },
  };
}
