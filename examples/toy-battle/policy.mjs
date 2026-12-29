// Seeded scenario selection, shared by both *clients*. No engine dependencies.
import { slots } from './board.mjs';
import { strength } from './oracle.mjs';

// Mulberry32, with rejection sampling for bounded integers (including XB-42).
export function random(seed) {
  return n => {
    let x;
    do {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      x = (t ^ (t >>> 14)) >>> 0;
    } while (x >= 2 ** 32 - (2 ** 32 % n));
    return x % n;
  };
}
export function deal(rand, castles = true) {
  const input = { redStarts: !!rand(2), castles };
  for (const p of ['red', 'blue']) {
    const ids = Array.from({ length: 24 }, (_, i) => i + (p === 'red' ? 0 : 24));
    for (let i = 0; i < 20; i++) input[p + i] = ids.splice(rand(ids.length), 1)[0];
  }
  return input;
}
export function event(command) {
  const payload = { ...command };
  if ('slot' in payload) payload.slot = slots.indexOf(command.slot);
  return { kind: 'event', event: payload };
}
export function command(recorded) {
  if (!recorded.event) return recorded;
  const action = { ...recorded.event };
  if ('slot' in action) action.slot = slots[action.slot];
  return action;
}
const pick = (rand, list) => list.length ? list[rand(list.length)] : undefined;

// Mix uniform play with expansion (capture/region races) and effect-heavy play.
export function choose(game, options, rand, policy) {
  if (policy === 0) return pick(rand, options);
  if (game.phase !== 'turn' && rand(5)) options = options.filter(m => m.type !== 'SKIP');
  if (game.phase === 'turn' && rand(5) === 0 && options.some(m => m.type === 'DRAW')) return { type: 'DRAW', player: game.turn };
  const plays = options.filter(m => m.type === 'PLACE');
  if (!plays.length) return pick(rand, options);
  if (policy === 1) {
    const capture = plays.find(m => m.slot.endsWith('HQ'));
    if (capture) return capture;
    const expand = plays.filter(m => !game.stacks[m.slot].length);
    if (expand.length) return pick(rand, expand);
  } else {
    const special = plays.filter(m => m.slot.includes('Castle') || [2, 3, 5].includes(strength(m.tile)));
    if (special.length) return pick(rand, special);
  }
  return pick(rand, options);
}

// Include well-shaped but illegal moves, not just malformed envelopes. Reject
// accidental legal mutations using the oracle's complete list, never the chart.
export function probe(game, options, rand) {
  const player = game.turn;
  const wrong = { ...pick(rand, options), player: player === 'red' ? 'blue' : 'red' };
  const slot = pick(rand, slots);
  const mutant = pick(rand, [wrong, { type: 'DRAW', player }, { type: 'USE', player }, { type: 'SKIP', player },
    { ...pick(rand, options), slot: 'missing' }, { type: 'PLACE', player, tile: -1, slot },
    { type: 'PLACE', player, slot: player + 'HQ', tile: game[player].rack[0] ?? -1 },
    { type: 'PLACE', player, slot, tile: pick(rand, game[player].rack) ?? -1 },
    { type: 'PLACE', player, slot, tile: rand(50) - 1 }, { type: 'DISCARD', player, slot },
    { type: 'RETREAT', player, slot, source: pick(rand, game.pending) ?? -1 },
    { type: 'PLACE', player, tile: 1 }, { type: 'done', player }, { type: 'DRAW', player, extra: true }]);
  return event(options.some(m => Bun.deepEquals(m, mutant)) ? wrong : mutant);
}
