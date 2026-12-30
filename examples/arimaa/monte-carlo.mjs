import assert from 'node:assert/strict';
import process from 'node:process';
import { withLean } from '../../src/lean.ts';
import { arimaa } from './game.mjs';
import { actions, apply, pastCount, verdict } from './oracle.mjs';

function random(seed) {
  return n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
}
const bump = (map, key) => map[key] = (map[key] ?? 0) + 1;

async function play(factory, seed, stats, limit) {
  const rand = random(seed), game = await factory.create(`random/${seed}`);
  const commands = [];
  let board = Array(64).fill(0), steps = 0, player = 'g';
  const send = async (event, outcome = 'accepted') => {
    commands.push(event);
    const before = game.state();
    const result = await game.send(event);
    assert.equal(result.outcome, outcome, JSON.stringify(event));
    if (outcome !== 'accepted') assert.deepEqual(result.state, before);
    bump(stats.outcomes, outcome);
    return result.state;
  };
  try {
    for (const color of ['g', 's']) {
      const bag = [1,1,1,1,1,1,1,1,2,2,3,3,4,4,5,6];
      for (let i = 0; i < 16; i++) {
        const square = color === 'g' ? i : 63 - i, rank = bag.splice(rand(bag.length), 1)[0];
        board[square] = color === 'g' ? rank : -rank;
        const state = await send({ type: 'PLACE', player: color, square, rank });
        assert.deepEqual(state.board, board);
      }
    }
    const history = [{ player, board }];
    for (let i = 0; i < limit; i++) {
      const other = player === 'g' ? 's' : 'g';
      const prior = pastCount(history, board, other);
      const canStop = steps && prior < 2 && board.some((v, j) => history.at(-1).board[j] !== v);
      const options = actions(board, player, 4 - steps);
      if (!steps) await send({ type: 'END', player }, 'denied');
      const ending = canStop && verdict(history, board, player);
      if (canStop && (ending || options.length === 0 || rand(6) === 0)) {
        const state = await send({ type: 'END', player });
        assert.deepEqual(state.board, board);
        if (ending) {
          assert.equal(state.winner, ending.winner);
          assert.equal(state.reason, ending.reason);
          bump(stats.ends, state.reason);
          await send({ type: 'END', player }, 'unhandled');
          if (stats.games % 10 === 0) { await game.replay(); stats.replays++; }
          stats.games++;
          return;
        }
        player = other;
        steps = 0;
        assert.equal(state.player, player);
        assert.equal(state.phase, 'turn');
        assert.equal(state.ply, history.length);
        history.push({ player, board });
      } else if (!options.length) {
        assert.ok(steps, 'unreported immobilization');
        const state = await send({ type: 'CANCEL', player });
        board = history.at(-1).board;
        steps = 0;
        assert.deepEqual(state.board, board);
      } else {
        // Bias some choices toward a finish. Other moves exercise displacements.
        const advances = options.filter(a => a.type === 'STEP' && Math.abs(board[a.from]) === 1 && Math.abs(a.from - a.to) === 8);
        const pairs = options.filter(a => a.type !== 'STEP');
        let choices = options;
        if (advances.length && rand(3)) choices = advances;
        else if (pairs.length && rand(2)) choices = pairs;
        const action = choices[rand(choices.length)];
        if (rand(4) === 0) {
          const bad = { ...action, from: rand(64), to: rand(64) };
          if (!options.some(a => a.type === bad.type && a.from === bad.from && a.to === bad.to && a.enemy === bad.enemy)) {
            await send(bad, 'denied');
          }
        }
        const expected = apply(board, action);
        const state = await send(action);
        board = expected.board;
        steps += expected.cost;
        const blocked = steps === 4 && (pastCount(history, board, other) >= 2 ||
          board.every((v, j) => history.at(-1).board[j] === v));
        assert.equal(state.phase, blocked ? 'revise' : 'turn');
        assert.equal(state.player, player);
        assert.equal(state.steps, steps);
        assert.equal(state.previousOccurrences, pastCount(history, board, other));
        assert.deepEqual(state.board, board);
        assert.deepEqual(state.losses.filter(s => s >= 0), expected.losses);
        bump(stats.actions, action.type);
        stats.captures += expected.losses.length;
      }
    }
    throw Error('simulation budget exhausted; not a draw');
  } catch (error) {
    error.record = { seed, commands };
    throw error;
  } finally { await game.close(); }
}

export async function simulate(factory, count = 1, seed = 1, limit = 1500) {
  const stats = { games: 0, seed, replays: 0, outcomes: {}, actions: {}, ends: {}, captures: 0 };
  for (let i = 0; i < count; i++) await play(factory, (seed + i) >>> 0, stats, limit);
  return stats;
}

if (import.meta.main) {
  try {
    const [count = '10', seed = '1', ...extra] = process.argv.slice(2);
    if (extra.length || !Number(count) || ![count, seed].every(s => /^\d+$/.test(s) && Number(s) <= 0xffffffff)) {
      throw Error('Usage: bun examples/arimaa/monte-carlo.mjs [games [firstSeed]]');
    }
    console.log(JSON.stringify(await withLean(async k => simulate(await arimaa(k), Number(count), Number(seed)))));
  } catch (err) {
    if (err.record) console.error(JSON.stringify(err.record));
    console.error(err.stack);
    process.exitCode = 1;
  }
}
