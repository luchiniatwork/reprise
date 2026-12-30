// Fast independent screen, NEVER a substitute for a native Reprise replay.
import { archiveText } from './archive.mjs';
import { parseRecord } from './notation.mjs';
import { actionText, alternatives, owner, square, symbols } from './moves.mjs';
import { actions, apply, verdict } from './oracle.mjs';

// Howdah's empirical cutover. Only flag differences consistent with the rule
// change; a malformed move from an old game is still a malformed move.
const old = row => row.endts > 0 && row.endts < 1213813800;
const opposite = p => p === 'g' ? 's' : 'g';
const code = p => ({ w: 'g', b: 's', g: 'g', s: 's' })[p];
const failure = (status, detail, line) => ({ status, detail, line });

export function classify(row, state, line) {
  const { winner, reason } = state;
  const expected = code(row.result);
  const outcome = { winner: winner || null, reason: reason || null };
  const kind = row.termination;
  if (old(row) && (kind === 'p' || kind === 'n' || (reason === 'elimination' && kind !== 'e'))) {
    return { ...outcome, ...failure('historical', 'legacy ending candidate', line) };
  }
  const byRule = { g: 'goal', e: 'elimination', m: 'immobilization', r: 'resignation' }[kind];
  if (!winner && (!byRule || kind === 'r')) return { ...outcome, status: 'external', detail: kind };
  if (!expected || winner !== expected) return { ...outcome, ...failure('victory', 'winner differs', line) };
  if (reason !== byRule && !(kind === 'm' && reason === 'repetition')) {
    return { ...outcome, ...failure('victory', 'termination differs', line) };
  }
  return { ...outcome, status: 'match' };
}

export function prepare(row) {
  if (!/^\d+$/.test(row.id) || row.corrupt !== '0') return failure('corrupt', row.corrupt === '1' ? 'server flag' : 'malformed row');
  if (!/^[gwbsdu]$/.test(row.result) || !/^[a-z]$/.test(row.termination)) return failure('corrupt', 'invalid outcome metadata');
  const { text, cursor } = archiveText(row.movelist);
  if (!text && cursor && /^1[gw]$/.test(cursor) && !['g', 'm', 'e'].includes(row.termination)) {
    return failure('external', 'no moves');
  }
  let moves;
  try { ({ moves } = parseRecord(text)); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return failure('notation', 'invalid score sheet', Number(/^line (\d+)/.exec(error.message)?.[1]));
  }
  let next = 0;
  for (const { line, event } of moves) {
    if (2 * (event.number - 1) + Number(event.side === 's') !== next) return failure('notation', 'move label', line);
    next += event.kind === 'takeback' ? -1 : 1;
    if (next < 0) return failure('notation', 'takeback underflow', line);
  }
  if (cursor && 2 * (Number(cursor.slice(0, -1)) - 1) + Number(code(cursor.at(-1)) === 's') !== next) {
    return failure('notation', 'server cursor', moves.at(-1).line + 1);
  }
  return { text, moves };
}

function setup(board, player, body) {
  const next = [...board], stock = [0, 8, 2, 2, 2, 1, 1];
  const tokens = body.split(' ');
  if (tokens.length !== 16) return null;
  for (const token of tokens) {
    const i = square(token.slice(1)), rank = symbols.indexOf(token[0].toUpperCase());
    if (owner(token) !== player || next[i] || (player === 'g' ? i >= 16 : i < 48) || --stock[rank] < 0) return null;
    next[i] = player === 'g' ? rank : -rank;
  }
  return next;
}

function playTurn(start, player, body) {
  let mismatched = false;
  for (const commands of alternatives(player, body)) {
    let board = start, remaining = 4;
    const tokens = [];
    for (const cmd of commands) {
      if (!actions(board, player, remaining, cmd.from).some(a =>
        a.type === cmd.type && a.enemy === cmd.enemy && a.to === cmd.to)) break;
      const result = apply(board, cmd);
      tokens.push(actionText({ board }, cmd, { losses: result.drops }));
      remaining -= result.cost;
      board = result.board;
    }
    if (tokens.length !== commands.length) continue;
    if (tokens.join(' ') === body) return { board };
    mismatched = true;
  }
  return mismatched ? { error: 'notation' } : { error: 'illegal' };
}

export function screen(row, parsed = prepare(row)) {
  if (!parsed.moves) return parsed;
  const stack = [{ board: Array(64).fill(0) }], history = [], counts = new Map();
  let marked = false;
  for (const { event, line } of parsed.moves) {
    const { side: player, number, text, kind } = event;
    const current = stack.at(-1);
    if (marked) return failure('notation', 'after marker', line);
    if (kind === 'takeback') {
      const undone = stack.pop();
      if (undone.key) {
        counts.set(undone.key, counts.get(undone.key) - 1);
        history.pop();
      }
      continue;
    }
    if (kind === 'lost') {
      if (current.winner !== opposite(player)) return failure('victory', 'unconfirmed loss', line);
      marked = true;
      continue;
    }
    if (current.winner) {
      const legacy = old(row) && current.reason === 'elimination';
      return { ...failure(legacy ? 'historical' : 'victory', 'play after ' + current.reason, line),
        winner: current.winner, reason: current.reason };
    }
    if (kind === 'resigns' && number > 1) {
      stack.push({ winner: opposite(player), reason: 'resignation' });
      marked = true;
      continue;
    }
    let board;
    if (kind === 'placement' && number === 1) {
      board = setup(current.board, player, text);
      if (!board) return failure('illegal', 'setup', line);
    } else if (kind === 'steps' && number > 1) {
      const result = playTurn(current.board, player, text);
      if (result.error) return failure(result.error, result.error === 'notation' ? 'piece or capture' : 'movement', line);
      board = result.board;
      if (board.every((v, i) => v === current.board[i])) return failure('illegal', 'null turn', line);
    } else return failure('notation', 'unexpected kind', line);
    const next = opposite(player);
    let key;
    if (number > 1 || player === 's') {
      key = next + ':' + board.join(',');
      const visits = counts.get(key) ?? 0;
      if (visits >= 2) return failure(old(row) ? 'historical' : 'illegal', 'third occurrence', line);
      counts.set(key, visits + 1);
      history.push({ board, player: next });
    }
    stack.push({ board, key, ...(number > 1 ? verdict(history, board, player) : null) });
  }
  return classify(row, stack.at(-1), parsed.moves.at(-1).line);
}
