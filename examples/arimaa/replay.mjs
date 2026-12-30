import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { withLean } from '../../src/lean.ts';
import { catalog } from './game.mjs';
import { archiveVersion } from './versions.mjs';
import { moveLists } from './archive.mjs';
import { parseRecord } from './notation.mjs';
import { actionText, alternatives, owner, piece, square, symbols, coord } from './moves.mjs';
export { actionText, piece, square, symbols, coord };

// Convert verified journal entries into a score sheet. Worker responses,
// refusals, cancelled drafts and incomplete turns are not moves. Use a native
// archive, not this lossy presentation, for restoring or auditing a game.
export function formatRecord(entries) {
  const lines = [];
  let body = [], previous;
  for (const { cause, decision } of entries) {
    if (decision.outcome !== 'accepted') continue;
    const { context } = decision.snapshot.actors[0];
    const event = cause.recorded?.event;
    if (event?.type === 'PLACE') {
      body.push(piece(context.board[event.square]) + coord(event.square));
      if (body.length === 16) {
        lines.push('1' + event.player + ' ' + body.join(' '));
        body = [];
      }
    } else if (event && ['STEP', 'PUSH', 'PULL'].includes(event.type)) {
      body.push(actionText(previous, event, { losses: [context.firstLoss, context.loss] }));
    } else if (event?.type === 'UNDO') {
      body.pop();
    } else if (event?.type === 'CANCEL') {
      body = [];
    } else if (event?.type === 'END' || event?.type === 'RESIGN') {
      const label = String(2 + Math.floor(previous.ply / 2)) + event.player;
      lines.push(label + ' ' + (event.type === 'RESIGN' ? 'resigns' : body.join(' ')));
      body = [];
    }
    previous = context;
  }
  return lines.join('\n');
}

// Known data mismatches are distinct from native, transport or journal faults.
export class RecordMismatch extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function decodeTurn(game, player, body) {
  if (game.state().phase !== 'turn') throw new RecordMismatch('illegal', 'not in a playing turn');
  let annotation = false;
  for (const actions of alternatives(player, body)) {
    const commands = [...actions, { type: 'END', player }];
    const states = await game.preview(commands);
    if (!states) continue;
    const text = actions.map((a, i) => actionText(i ? states[i - 1] : game.state(), a, states[i])).join(' ');
    if (text === body) return commands;
    annotation = true;
  }
  throw new RecordMismatch(annotation ? 'notation' : 'illegal', annotation ? 'piece or capture' : 'movement');
}

async function send(game, event) {
  const result = await game.send(event);
  if (result.outcome === 'denied' || result.outcome === 'unhandled') {
    if (event.type === 'END' && result.state.previousOccurrences >= 2) throw new RecordMismatch('illegal', 'third occurrence');
    throw new RecordMismatch('illegal', event.type === 'PLACE' ? 'setup' : 'movement');
  }
  if (result.outcome !== 'accepted') throw new Error(`Native ${event.type} ${result.outcome}`);
  return result.state;
}

// The importer owns a private, disposable writer. Only ambiguous partitions
// need speculative replay; check unambiguous moves as they are appended.
async function appendTurn(game, player, body) {
  const options = [...alternatives(player, body)];
  if (options.length !== 1) {
    for (const command of await decodeTurn(game, player, body)) await send(game, command);
    return;
  }
  const rendered = [];
  for (const command of options[0]) {
    const before = game.state();
    const after = await send(game, command);
    rendered.push(actionText(before, command, after));
  }
  if (rendered.join(' ') !== body) throw new RecordMismatch('notation', 'piece or capture');
  await send(game, { type: 'END', player });
}

// A takeback creates a sandbox at the beginning of the retracted line. The
// retained journal, including the visit index, is the only history of that fork.
export async function replayRecord(factory, text, timeline = 'record') {
  const { moves } = parseRecord(text);
  let game = await factory.create(timeline);
  const starts = [];
  let line, closed = false;
  try {
    for (const row of moves) {
      line = row.line;
      const { number, side: player, kind, text: body } = row.event;
      if (closed || 2 * (number - 1) + Number(player === 's') !== starts.length) throw new RecordMismatch('notation', 'unexpected move label');
      if (kind === 'takeback') {
        if (!starts.length) throw new RecordMismatch('notation', 'no previous move');
        const old = game;
        game = await old.fork(starts.pop(), `${timeline}/undo-${line}`);
        await old.close();
        continue;
      }
      const state = game.state();
      if (state.phase === 'finished' && kind !== 'lost') throw new RecordMismatch('victory', 'play after ' + state.reason);
      starts.push(state.revision);
      if (kind === 'lost') {
        if (!state.winner || state.winner === player) throw new RecordMismatch('victory', 'loss not established by the chart');
        closed = true;
      } else if (kind === 'resigns') {
        await send(game, { type: 'RESIGN', player });
        closed = true;
      } else if (number === 1 && kind === 'placement') {
        const tiles = body.split(' ');
        if (tiles.length !== 16) throw new RecordMismatch('illegal', 'expected 16 placements');
        for (const token of tiles) {
          if (owner(token) !== player) throw new RecordMismatch('illegal', 'incorrect placement color');
          await send(game, { type: 'PLACE', player, square: square(token.slice(1)), rank: symbols.indexOf(token[0].toUpperCase()) });
        }
      } else if (number > 1 && kind === 'steps') {
        await appendTurn(game, player, body);
      } else throw new RecordMismatch('notation', 'unexpected notation for this turn');
    }
    await game.replay();
    return game.state();
  } catch (error) {
    throw new Error(`line ${line}: ${error.message}`, { cause: error });
  } finally { await game.close(); }
}

if (import.meta.main) {
  try {
    const [mode, path, version = '3', ...extra] = process.argv.slice(2);
    if (!path || !['game', 'archive'].includes(mode) || !['1', '2', '3'].includes(version) || extra.length) {
      throw new Error('Usage: bun examples/arimaa/replay.mjs <game|archive> <file> [undated-version]');
    }
    await withLean(async kernel => {
      const load = catalog(kernel);
      if (mode === 'game') {
        console.log(JSON.stringify(await replayRecord(await load(version), await readFile(path, 'utf8'))));
        return;
      }
      const input = createReadStream(path);
      let games = 0, finished = 0;
      try {
        for await (const { text, row, endts } of moveLists(createInterface({ input, crlfDelay: Infinity }))) {
          try {
            const selected = endts === undefined ? version : archiveVersion(endts);
            if (!selected) throw new Error('Invalid end timestamp');
            const result = await replayRecord(await load(selected), text, `archive/${row}`);
            games++;
            if (result.phase === 'finished') finished++;
          } catch (error) { throw Error(`row ${row}, ${error.message}`); }
        }
      } finally { input.destroy(); }
      if (!games) throw Error('no archive records');
      console.log(JSON.stringify({ games, finished }));
    });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
