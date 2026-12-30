import { createInterface } from 'node:readline';
import process from 'node:process';
import { withLean } from '../../src/lean.ts';
import { arimaa } from './game.mjs';
import { actionText, coord, formatRecord, piece, square, symbols } from './replay.mjs';

const help = `Gold (g) is at the bottom. Silver (s) is at the top. x = empty trap.
Setup:  place g E d2   or   setup g RRRRRRRRCDHMEHDC
        For setup supply 16 pieces from a1 to h2 (Gold) or a7 to h8 (Silver).
Play:   step g d2 d3   push g d3 d4 e4   pull g d3 d4 c3
        For push/pull give your piece, the enemy, then the first step's destination.
        undo g (last action, including a whole push/pull)   cancel g (entire draft)
        end g   resign g   board   log   help   quit`;

function draw(state, version) {
  const rows = [];
  for (let y = 7; y >= 0; y--) {
    const row = state.board.slice(y * 8, y * 8 + 8).map((v, x) =>
      !v && [18, 21, 42, 45].includes(y * 8 + x) ? 'x' : piece(v));
    rows.push(`${y + 1}  ${row.join(' ')}`);
  }
  rows.push('   a b c d e f g h');
  if (state.reason === 'draw') rows.push('Draw: neither player has a rabbit.');
  else if (state.winner) rows.push(`${state.winner} wins by ${state.reason}`);
  else if (state.phase === 'setup') rows.push(`${state.player} setup: ${state.remaining.map((n, i) => symbols[i].repeat(n)).join('')}`);
  else if (state.phase === 'revise') {
    const why = state.previousOccurrences >= 2 ? 'third occurrence' : 'unchanged board';
    rows.push(`Cannot end: ${why}. Use undo ${state.player} or cancel ${state.player}.`);
  } else {
    rows.push(`${state.player} to play: ${4 - state.steps} steps left, ${state.undoDepth} actions in draft`);
    if (state.previousOccurrences >= 2) {
      rows.push(version === '3' ? 'Third occurrence: continue, undo or cancel.' : 'Third occurrence: ending now loses.');
    }
  }
  console.log(rows.join('\n'));
}

function commands(text, state) {
  const [name, player, ...args] = text.split(/\s+/);
  const type = name.toUpperCase();
  if (!['g', 's'].includes(player)) throw Error('Specify g or s');
  if (type === 'SETUP' && args.length === 1) {
    const tiles = args[0].toUpperCase();
    if (state.phase !== 'setup' || state.remaining.slice(1).join('') !== '822211' ||
      [...tiles].sort().join('') !== 'CCDDEHHMRRRRRRRR') throw Error('Expected a fresh setup with 16 pieces');
    return [...tiles].map((p, i) => ({ type: 'PLACE', player, square: i + (player === 'g' ? 0 : 48), rank: symbols.indexOf(p) }));
  }
  if (type === 'PLACE' && args.length === 2 && /^[rcdhme]$/i.test(args[0])) {
    return [{ type, player, square: square(args[1]), rank: symbols.indexOf(args[0].toUpperCase()) }];
  }
  if (type === 'STEP' && args.length === 2) return [{ type, player, from: square(args[0]), to: square(args[1]) }];
  if (['PUSH', 'PULL'].includes(type) && args.length === 3) {
    return [{ type, player, from: square(args[0]), enemy: square(args[1]), to: square(args[2]) }];
  }
  if (['END', 'UNDO', 'CANCEL', 'RESIGN'].includes(type) && !args.length) return [{ type, player }];
  throw Error('Unknown command or argument count. Type help.');
}

await withLean(async kernel => {
  const factory = await arimaa(kernel, process.argv[2]);
  const game = await factory.create('arimaa/local');
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('Arimaa@' + factory.version, help);
    draw(game.state(), factory.version);
    for await (const raw of lines) {
      const text = raw.trim();
      if (text === 'quit') break;
      if (!text) continue;
      if (text === 'help') { console.log(help); continue; }
      if (text === 'log') { console.log(formatRecord((await game.replay()).entries)); continue; }
      if (text !== 'board') {
        let events;
        try { events = commands(text, game.state()); }
        catch (err) { console.error(err.message); continue; }
        for (const event of events) {
          const before = game.state();
          const { outcome, state } = await game.send(event);
          if (outcome === 'failed') throw Error('Native decision failed');
          if (outcome !== 'accepted') { console.log(outcome); break; }
          if ('from' in event) console.log(actionText(before, event, state));
          if (event.type === 'PLACE') console.log(piece(state.board[event.square]) + coord(event.square));
        }
      }
      draw(game.state(), factory.version);
      if (game.state().phase === 'finished') {
        console.log(formatRecord((await game.replay()).entries));
        break;
      }
    }
  } finally {
    lines.close();
    await game.close();
  }
});
