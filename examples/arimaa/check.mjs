import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { withLean } from '../../src/lean.ts';
import { author } from '../../formal/lean/cedar/machine.mjs';
import source from '../arimaa-record.cedar.json';
import { moveLists } from './archive.mjs';
import { parsePosition, parseRecord } from './notation.mjs';

export async function compileRecord(kernel) {
  const result = await author(kernel, source);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result;
}

export async function checkRecord(kernel, definition, text) {
  const { moves } = parseRecord(text);
  const recorded = moves.map(({ event }) => ({ kind: 'event', event }));
  const [history] = await kernel.batch(definition, [{ input: {}, recorded }]);
  for (const [i, item] of history.entries()) {
    if (item.outcome === 'accepted') continue;
    if (i === 0 || !['denied', 'unhandled'].includes(item.outcome)) throw new Error(`kernel: ${item.outcome}`);
    const { number, side, ending } = history[i - 1].projection.view;
    const detail = ending ? 'record already closed' : `expected ${number}${side} ${number === 1 ? 'placement' : 'move'} or control marker`;
    throw new SyntaxError(`line ${moves[i - 1].line}: ${detail}`);
  }
  const { number, side, ending } = history.at(-1).projection.view;
  return { lines: moves.length, ending: ending || null, next: ending ? null : `${number}${side}` };
}

export async function checkArchive(kernel, definition, lines) {
  let records = 0, moves = 0, closed = 0;
  for await (const record of moveLists(lines)) {
    try {
      const summary = await checkRecord(kernel, definition, record.text);
      records++;
      moves += summary.lines;
      if (summary.ending) closed++;
    } catch (err) {
      throw new Error(`archive row ${record.row}, ${err.message}`, { cause: err });
    }
  }
  if (!records) throw new SyntaxError('no archive records');
  return { records, lines: moves, closed };
}

async function main([mode, path, ...rest]) {
  if (!path || rest.length || !['game', 'archive', 'position'].includes(mode)) {
    throw new Error('Usage: bun examples/arimaa/check.mjs <game|archive|position> <path>');
  }
  if (mode === 'position') return parsePosition(await readFile(path, 'utf8'));
  return withLean(async kernel => {
    const { definition } = await compileRecord(kernel);
    if (mode === 'game') return checkRecord(kernel, definition, await readFile(path, 'utf8'));
    const input = createReadStream(path);
    try {
      return await checkArchive(kernel, definition, createInterface({ input, crlfDelay: Infinity }));
    } finally { input.destroy(); }
  });
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
