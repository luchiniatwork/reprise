// Local research only. SQLite checkpoints contain identifiers, verdicts and
// counters; they never store the move text, tags, player identities or journals.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const digest = data => createHash('sha256').update(data).digest('hex');
const files = ['corpus.mjs', 'versions.mjs', 'archive.mjs', 'notation.mjs', 'moves.mjs', 'oracle.mjs', 'screen.mjs'];

// A new oracle or native executable must not inherit old passing verdicts.
export function buildId(mode) {
  const paths = mode === 'screen' ? files : [...files, 'history.mjs', 'historical-replay.mjs', 'replay.mjs',
    'game.mjs', 'referee.mjs', '../arimaa-v1.cedar.json', '../arimaa-v2.cedar.json', '../arimaa.cedar.json', '../arimaa.bindings.json',
    '../../formal/lean/cedar/bun.lock', '../../formal/lean/cedar/machine.mjs', '../../formal/lean/cedar/author.mjs',
    '../../formal/lean/client.mjs', '../../src/lean.ts', '../../src/lean/client.ts', '../../formal/lean/.lake/build/bin/reprise'];
  const hashes = paths.map(path => digest(readFileSync(join(import.meta.dir, path))));
  return digest(JSON.stringify([mode, process.versions.bun, hashes]));
}

export function periods(root) {
  return readdirSync(root).filter(x => /^\d{4}(?:\d{2})?$/.test(x)).sort().map(period => {
    let data;
    try { data = JSON.parse(readFileSync(join(root, period, 'source.json'), 'utf8')); }
    catch (cause) { throw new Error(`Cannot read metadata for ${period}`, { cause }); }
    if (!Number.isSafeInteger(data.rows) || data.rows < 1 || !/^[0-9a-f]{64}$/.test(data.movesSha256)) {
      throw new Error(`Bad source metadata: ${period}`);
    }
    return { period, rows: data.rows, hash: data.movesSha256 };
  });
}

export function* records(root, { period, hash, rows }) {
  const bytes = readFileSync(join(root, period, 'moves.tsv'));
  if (digest(bytes) !== hash) throw new Error(`Digest mismatch: ${period}`);
  const lines = bytes.toString('utf8').split('\n');
  if (lines[0] !== 'id\tendts\tresult\ttermination\tcorrupt\tmovelist' || lines.length !== rows + 2 || lines.at(-1) !== '') {
    throw new Error(`Invalid projection: ${period}`);
  }
  for (let i = 1; i <= rows; i++) {
    const cols = lines[i].split('\t');
    if (cols.length !== 6) throw new Error(`Invalid projection: ${period}:${i + 1}`);
    const [id, endts, result, termination, corrupt, movelist] = cols;
    yield { id, endts: Number(endts), result, termination, corrupt, movelist, row: i + 1 };
  }
}

export function openResults(root, build) {
  const db = new Database(join(root, 'regression.sqlite'), { create: true });
  db.run('PRAGMA busy_timeout=30000');
  db.run('PRAGMA journal_mode=WAL');
  db.run(`CREATE TABLE IF NOT EXISTS checks (
    build TEXT, period TEXT, hash TEXT, row INTEGER, id TEXT, expected TEXT, termination TEXT,
    status TEXT, detail TEXT, line INTEGER, winner TEXT, reason TEXT, elapsed REAL, verified INTEGER,
    PRIMARY KEY (build,period,hash,row)
  ) WITHOUT ROWID`);
  const save = db.prepare('INSERT OR REPLACE INTO checks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const done = db.prepare("SELECT row FROM checks WHERE build=? AND period=? AND hash=? AND status <> 'infrastructure'");
  const aggregate = db.prepare(`SELECT status, count(*) AS n, sum(elapsed) AS ms, max(elapsed) AS slowest,
    sum(verified) AS verified FROM checks WHERE build=? AND period=? AND hash=? GROUP BY status`);
  return {
    completed({ period, hash }) { return new Set(done.values(build, period, hash).flat()); },
    save: db.transaction((part, batch) => {
      for (const { row, check, ms } of batch) {
        save.run(build, part.period, part.hash, row.row, /^\d+$/.test(row.id) ? row.id : null,
          /^[gswbdu]$/.test(row.result) ? row.result : null, /^[a-z]$/.test(row.termination) ? row.termination : null,
          check.status, check.detail ?? null, check.line ?? null, check.winner ?? null,
          check.reason ?? null, ms, Number(check.verified === true));
      }
    }),
    summary(parts) {
      const counts = {}, result = { build, periods: parts.length, rows: 0, classified: 0, verifiedReplays: 0, counts,
        workSeconds: 0, slowestMs: 0 };
      for (const { period, hash, rows } of parts) {
        result.rows += rows;
        for (const row of aggregate.all(build, period, hash)) {
          counts[row.status] = (counts[row.status] ?? 0) + row.n;
          result.classified += row.n;
          result.workSeconds += row.ms / 1000;
          result.slowestMs = Math.max(result.slowestMs, row.slowest);
          result.verifiedReplays += row.verified;
        }
      }
      result.pending = result.rows - result.classified + (counts.infrastructure ?? 0);
      result.workSeconds = Number(result.workSeconds.toFixed(3));
      result.slowestMs = Number(result.slowestMs.toFixed(3));
      return result;
    },
    close() { db.close(); },
  };
}
