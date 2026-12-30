// Read-only coverage and agreement check. A stable discrepancy against the
// archive is still a discrepancy, even when the two rule implementations agree.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { buildId, periods, records } from './corpus.mjs';

const flagged = new Set(['illegal', 'victory', 'notation', 'divergence']);
const hash = () => createHash('sha256');

export function agree(a, b) {
  if (a.status !== b.status || a.line !== b.line || ['divergence', 'infrastructure'].includes(b.status)) return false;
  if (b.verified) return a.winner === b.winner && a.reason === b.reason;
  return flagged.has(b.status) || ['historical', 'corrupt'].includes(b.status) || b.detail === 'no moves';
}

export function audit(root, all = false) {
  const ids = readFileSync(join(root, 'seen.txt'));
  if (hash().update(ids).digest('hex') !== '37f5050673581387c4d9c0c40aeedf5dc1f2caf5794eff6298fd0a8138d678d6') {
    throw new Error('Wrong reference snapshot');
  }
  const needed = new Set(ids.toString().split(/\r?\n/).filter(s => /^\d+$/.test(s)));
  const db = new Database(join(root, 'regression.sqlite'), { readonly: true });
  const lookup = db.prepare('SELECT row,id,status,detail,line,winner,reason,verified FROM checks WHERE build=? AND period=? AND hash=? ORDER BY row');
  const fast = buildId('screen'), native = buildId('replay'), corpus = hash(), outcomes = hash();
  const stats = { total: 0, outsideReferenceOrDuplicate: 0, missing: 0, unscreened: 0,
    required: 0, requiredMissing: 0, compared: 0, verifiedReplays: 0, disagreements: 0, examples: [] };
  try {
    for (const part of periods(root)) {
      corpus.update(`${part.period}:${part.hash}\n`);
      const results = key => new Map(lookup.all(key, part.period, part.hash).map(row => [row.row, row]));
      const screened = results(fast), replayed = results(native);
      for (const row of records(root, part)) {
        stats.total++;
        if (!needed.delete(row.id)) stats.outsideReferenceOrDuplicate++;
        const a = screened.get(row.row), b = replayed.get(row.row);
        if (!a || a.id !== row.id || a.status === 'infrastructure') { stats.unscreened++; continue; }
        outcomes.update(JSON.stringify([part.period, row.row, a.id, a.status, a.detail, a.line, a.winner, a.reason]) + '\n');
        const required = all || row.row === 2 || flagged.has(a.status);
        if (required) stats.required++;
        if (!b || b.id !== row.id) {
          if (required) stats.requiredMissing++;
          continue;
        }
        stats.compared++;
        stats.verifiedReplays += b.verified;
        if (!agree(a, b)) {
          stats.disagreements++;
          if (stats.examples.length < 10) stats.examples.push({ period: part.period, id: row.id, screen: a.status, replay: b.status });
        }
      }
    }
  } finally { db.close(); }
  stats.missing = needed.size;
  return { ...stats, corpusSha256: corpus.digest('hex'), screenSha256: outcomes.digest('hex') };
}

if (import.meta.main) {
  const [root, selection, ...extra] = process.argv.slice(2);
  if (!root || extra.length || (selection && selection !== '--all')) throw new Error('Usage: bun examples/arimaa/audit.mjs DIR [--all]');
  const report = audit(root, selection === '--all');
  console.log(JSON.stringify(report));
  if (report.outsideReferenceOrDuplicate || report.missing || report.unscreened || report.requiredMissing || report.disagreements) process.exitCode = 1;
}
