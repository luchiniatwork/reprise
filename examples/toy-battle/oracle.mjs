// Independent test oracle, never imported by the machine. Share only the printed
// board. Use a flood fill and ordinary arrays rather than chart guards and links.
import { adjacent, bases, castles, players, regions, slots } from './board.mjs';
import assert from 'node:assert/strict';

export const colour = id => id === undefined ? undefined : id < 24 ? 'red' : 'blue';
export const strength = id => Math.floor((id % 24) / 3);
const top = (game, s) => game.stacks[s].at(-1);
const owner = (game, s) => colour(top(game, s));
const other = p => p === 'red' ? 'blue' : 'red';

export function start(input) {
  const game = { turn: input.redStarts ? 'red' : 'blue', castles: input.castles, claims: regions.map(() => ''),
    stacks: Object.fromEntries(slots.map(s => [s, []])), discards: [], pending: [], phase: 'turn',
    winner: '', reason: '', last: null };
  for (const p of players) {
    const deck = Array.from({ length: 20 }, (_, i) => input[p + i]);
    game[p] = { deck, rack: deck.splice(0, game.turn === p ? 3 : 4), score: 0 };
  }
  return game;
}

function placements(game) {
  const { turn } = game;
  const connected = new Set();
  const queue = [turn + 'HQ'];
  for (const here of queue) {
    for (const next of adjacent[here]) {
      if (connected.has(next)) continue;
      connected.add(next);
      if (owner(game, next) === turn) queue.push(next);
    }
  }
  const moves = [];
  for (const tile of game[turn].rack) {
    const rank = strength(tile);
    for (const slot of slots) {
      if (slot === turn + 'HQ') continue;
      if (!connected.has(slot) && !(rank === 4 && bases.includes(slot))) continue;
      const old = top(game, slot);
      if (colour(old) === other(turn) && rank && strength(old) >= rank) continue;
      moves.push({ type: 'PLACE', tile, slot });
    }
  }
  return moves;
}

function moves(game) {
  const { phase, turn, last } = game;
  const { rack, deck } = game[turn];
  switch (phase) {
    case 'turn': case 'captain': {
      const legal = placements(game);
      if (phase === 'turn' && deck.length && rack.length < 8) legal.push({ type: 'DRAW' });
      return legal;
    }
    case 'star': case 'skully': return deck.length && rack.length < 8 ? [{ type: 'USE' }] : [];
    case 'jumbo': return adjacent[last].filter(s => owner(game, s) === other(turn)).map(slot => ({ type: 'DISCARD', slot }));
    case 'xb42': return game[other(turn)].rack.length ? [{ type: 'USE' }] : [];
    case 'retreat': {
      const legal = [];
      if (rack.length < 8) for (const source of game.pending) {
        if (!castles.some(s => top(game, s) === source)) continue;
        for (const slot of bases) if (owner(game, slot) === turn && top(game, slot) !== source) {
          legal.push({ type: 'RETREAT', source, slot });
        }
      }
      return legal;
    }
    case 'won': case 'random': return [];
    default: throw Error('Unknown phase: ' + phase);
  }
}

export function legal(game) {
  const options = moves(game);
  if (options.length && game.phase !== 'turn') options.push({ type: 'SKIP' });
  return options.map(m => ({ ...m, player: game.turn }));
}

function win(game, winner, reason) {
  Object.assign(game, { phase: 'won', winner, reason });
}
function score(game) {
  for (const [i, region] of regions.entries()) {
    if (game.claims[i]) continue;
    const p = owner(game, region.bases[0]);
    if (p && region.bases.every(s => owner(game, s) === p)) {
      game.claims[i] = p;
      game[p].score += region.medals;
    }
  }
  for (const p of players) if (game[p].score >= 7) win(game, p, 'medals');
}

// Advance the reference game only after the chosen legal command (or trusted
// random result). Never use the machine's next phase to decide what should happen.
export function apply(game, command) {
  const { turn, phase } = game, opponent = other(turn);
  const { rack, deck } = game[turn];
  const { type, tile, slot, source } = command;
  game.phase = 'retreat';
  if (phase === 'random') {
    game.discards.push(...game[opponent].rack.splice(command.result.index, 1));
  } else if (type === 'PLACE') {
    rack.splice(rack.indexOf(tile), 1);
    game.stacks[slot].push(tile);
    if (slot.endsWith('HQ')) return win(game, turn, 'hq');
    game.last = slot;
    if (game.castles && castles.includes(slot)) game.pending.push(tile);
    game.phase = ['retreat', 'skully', 'captain', 'jumbo', 'retreat', 'xb42', 'star', 'retreat'][strength(tile)];
    score(game);
  } else if (type === 'USE' && phase === 'xb42') {
    game.phase = 'random';
    return;
  } else if (type === 'DRAW' || type === 'USE') {
    rack.push(...deck.splice(0, Math.min(phase === 'star' ? 1 : 2, 8 - rack.length)));
  } else if (type === 'DISCARD') {
    game.discards.push(game.stacks[slot].pop());
    score(game);
  } else if (type === 'RETREAT') {
    game.pending.splice(game.pending.indexOf(source), 1);
    rack.push(game.stacks[slot].pop());
    score(game);
  } else if (type === 'SKIP' && phase === 'retreat') game.pending = [];
  if (game.winner || moves(game).length) return;
  game.phase = 'retreat';
  if (moves(game).length) return;
  game.pending = [];
  game.turn = opponent;
  game.phase = 'turn';
  if (!moves(game).length) {
    const margin = game[turn].score - game[opponent].score;
    win(game, margin >= 0 ? turn : opponent, margin === 0 ? 'tie' : 'blocked');
  }
}

// Compare all physical locations, including hidden order and unused links.
export function verify(game, decision) {
  const actor = decision.snapshot.actors[0], ctx = actor.context;
  const field = (key, expected) => assert.equal(ctx[key], expected, key);
  assert.equal(actor.value[0] === 'turn' && ctx.extra ? 'captain' : actor.value[0], game.phase, 'phase');
  assert.equal(actor.status, game.winner ? 'done' : 'active');
  for (const k of ['turn', 'winner', 'reason']) field(k, game[k]);
  field('enemy', other(game.turn));
  assert.equal(actor.pending.length, Number(game.phase === 'random'));
  if (actor.pending.length) assert.equal(actor.pending[0].request.size, game[other(game.turn)].rack.length);
  const inventory = [...game.discards];
  for (const p of players) {
    const active = p === game.turn;
    const { rack, deck, score } = game[p];
    assert.ok(rack.length <= 8);
    inventory.push(...rack, ...deck);
    field(p, score);
    assert.deepEqual(ctx[active ? 'hand' : 'other'], rack);
    assert.deepEqual(ctx[active ? 'deck' : 'reserve'], deck);
  }
  const links = Array(48).fill(-1);
  for (const id of game.discards) links[id] = -2;
  for (const s of slots) {
    const stack = game.stacks[s];
    inventory.push(...stack);
    for (let i = 1; i < stack.length; i++) links[stack[i]] = stack[i - 1];
    if (bases.includes(s)) assert.equal(ctx.tops[slots.indexOf(s)], stack.at(-1) ?? -1, s);
  }
  field('captured', top(game, 'redHQ') ?? top(game, 'blueHQ') ?? -1);
  assert.equal(inventory.length, 40);
  assert.equal(new Set(inventory).size, 40, 'duplicate tile');
  assert.deepEqual(ctx.below, links);
  assert.deepEqual(ctx.claims, game.claims.map(p => players.indexOf(p)));
  if (!game.winner) assert.deepEqual(ctx.bonuses, game.pending);
}
