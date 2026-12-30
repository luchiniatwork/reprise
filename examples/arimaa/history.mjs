import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { buildId, openResults, periods, records } from './corpus.mjs';
import { screen } from './screen.mjs';
import { archiveVersion } from './versions.mjs';

const positive = (value, name) => {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid ${name}`);
  return Number(value);
};

function options() {
  const { positionals: [mode, path, ...rest], values } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      period: { type: 'string', multiple: true }, jobs: { type: 'string', default: '1' },
      limit: { type: 'string' }, id: { type: 'string' }, sample: { type: 'string' },
      report: { type: 'boolean' }, force: { type: 'boolean' }, flagged: { type: 'boolean' },
    },
  });
  if (!['screen', 'replay'].includes(mode) || !path || rest.length) {
    throw new Error('Usage: bun examples/arimaa/history.mjs screen|replay DIR [--jobs N] [--period YYYYMM] [--sample N | --limit N | --id ID] [--flagged] [--report] [--force]');
  }
  const jobs = positive(values.jobs, 'jobs');
  if (jobs > 16 || (jobs > 1 && (values.id || values.limit))) throw new Error('Use 1–16 jobs; --limit and --id require a single job');
  if ([values.id, values.limit, values.sample].filter(v => v !== undefined).length > 1) throw new Error('Choose one selection mode');
  if (values.id !== undefined) positive(values.id, 'id');
  if (values.flagged && (mode !== 'replay' || values.id || values.limit)) {
    throw new Error('--flagged requires replay, optionally with --sample');
  }
  return { ...values, mode, path: resolve(path), jobs,
    limit: values.limit === undefined ? Infinity : positive(values.limit, 'limit'),
    sample: values.sample === undefined ? Infinity : positive(values.sample, 'sample') };
}

// Prioritize discrepancies, not entire pre-2008 periods. Reading the independent
// screen never supplies a decision or an expected input to the engine.
function flags(root, parts) {
  const screenBuild = buildId('screen');
  const db = new Database(resolve(root, 'regression.sqlite'), { readonly: true });
  try {
    const count = db.prepare("SELECT count(*) AS n FROM checks WHERE build=? AND period=? AND hash=? AND status <> 'infrastructure'");
    const review = db.prepare("SELECT row FROM checks WHERE build=? AND period=? AND hash=? AND status IN ('illegal', 'victory', 'notation', 'divergence')");
    const rows = new Map();
    for (const { period, hash, rows: n } of parts) {
      const key = [screenBuild, period, hash];
      if (count.get(...key).n !== n) throw new Error(`Complete screen first: ${period}`);
      rows.set(period, new Set(review.values(...key).flat()));
    }
    return rows;
  } finally { db.close(); }
}

async function execute(db, parts, opt, check) {
  const targets = opt.flagged && flags(opt.path, parts);
  let tested = 0, matched = false;
  for (const part of parts) {
    if (tested >= opt.limit) break;
    const done = db.completed(part), batch = [];
    const flagged = targets && targets.get(part.period);
    const sample = flagged && !Number.isFinite(opt.sample) ? 0 : opt.sample;
    let index = 0;
    try {
      for (const row of records(opt.path, part)) {
        if (tested >= opt.limit) break;
        if (++index > sample) {
          if (!flagged) break;
          if (!flagged.has(row.row)) continue;
        }
        if (opt.id && row.id !== opt.id) continue;
        matched = true;
        if (done.has(row.row) && !opt.force && !opt.id) continue;
        const start = performance.now();
        let result;
        try {
          result = opt.mode === 'screen' ? check(row) : await check(row, part.period);
        } catch (error) {
          // Never relabel a crash, protocol failure or timeout as an illegal move.
          batch.push({ row, check: { status: 'infrastructure' }, ms: performance.now() - start });
          throw new Error(`Infrastructure failure at ${part.period}:${row.row}: ${error.name}`);
        }
        const ms = performance.now() - start;
        if (opt.id) console.log(JSON.stringify({ id: opt.id, period: part.period, row: row.row, version: archiveVersion(row.endts), ...result, ms }));
        batch.push({ row, check: result, ms });
        tested++;
        if (opt.mode === 'replay' || batch.length >= 100) db.save(part, batch.splice(0));
      }
    } finally {
      if (batch.length) db.save(part, batch);
    }
  }
  if (opt.id && !matched) throw new Error('ID not in selection');
  return tested;
}

async function parallel(parts, opt) {
  const groups = Array.from({ length: Math.min(opt.jobs, parts.length) }, () => ({ rows: 0, args: [] }));
  for (const part of [...parts].sort((a, b) => b.rows - a.rows)) {
    const group = groups.reduce((a, b) => a.rows <= b.rows ? a : b);
    group.args.push('--period', part.period);
    group.rows += Math.min(part.rows, opt.sample);
  }
  const jobs = groups.map(({ args }) => new Promise((yes, no) => {
    if (opt.force) args.push('--force');
    if (opt.flagged) args.push('--flagged');
    if (Number.isFinite(opt.sample)) args.push('--sample', String(opt.sample));
    const child = spawn(process.execPath, [import.meta.path, opt.mode, opt.path, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('error', no);
    child.once('exit', code => code === 0 ? yes() : no(new Error('Archive worker failed')));
  }));
  const settled = await Promise.allSettled(jobs);
  const failure = settled.find(s => s.status === 'rejected');
  if (failure) throw failure.reason;
}

async function main(opt) {
  process.umask(0o077);
  const wanted = new Set(opt.period), parts = periods(opt.path).filter(p => !wanted.size || wanted.has(p.period));
  if (!parts.length || (wanted.size && parts.length !== wanted.size)) throw new Error('Missing requested archive period(s)');
  const start = performance.now(), db = openResults(opt.path, buildId(opt.mode));
  try {
    if (!opt.report) {
      if (opt.jobs > 1) await parallel(parts, opt);
      else if (opt.mode === 'screen') await execute(db, parts, opt, screen);
      else {
        const { withReplay } = await import('./historical-replay.mjs');
        await withReplay(check => execute(db, parts, opt, check));
      }
    }
    const elapsed = (performance.now() - start) / 1000;
    console.log(JSON.stringify({ mode: opt.mode, ...db.summary(parts), invocationSeconds: Number(elapsed.toFixed(3)) }));
  } finally { db.close(); }
}

if (import.meta.main) {
  try { await main(options()); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
