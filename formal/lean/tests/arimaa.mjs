import assert from 'node:assert/strict';
import { Divergence, withLean } from '../../../src/lean.ts';
import { nativeCheck } from '../../../examples/arimaa/historical-replay.mjs';
import { author } from '../cedar/machine.mjs';
import original from '../../../examples/arimaa-v1.cedar.json';
import revised from '../../../examples/arimaa-v2.cedar.json';
import chart from '../../../examples/arimaa.cedar.json';
import bindings from '../../../examples/arimaa.bindings.json';
import { arimaa } from '../../../examples/arimaa/game.mjs';
import { referee, root } from '../../../examples/arimaa/referee.mjs';
import { actionText, formatRecord, replayRecord, square } from '../../../examples/arimaa/replay.mjs';
import { simulate } from '../../../examples/arimaa/monte-carlo.mjs';

const step = (from, to, player = 'g') => ({ type: 'STEP', player, from: square(from), to: square(to) });
const pair = (type, from, enemy, to) => ({ ...step(from, to), type, enemy: square(enemy) });
const end = player => ({ type: 'END', player });
const cancel = player => ({ type: 'CANCEL', player });
const undo = player => ({ type: 'UNDO', player });
const sample = `1w Ra1 Rb1 Rc1 Rd1 Re1 Rf1 Rg1 Rh1 Ea2 Mb2 Hc2 Hd2 De2 Df2 Cg2 Ch2
1b rh8 rg8 rf8 re8 rd8 rc8 rb8 ra8 eh7 mg7 hf7 he7 dd7 dc7 cb7 ca7
2g Ea2n Ea3n Ea4n Ea5n
2s dc7s dc6x
3g Ea6e ca7s ca6s Eb6w`;

// Only tests start in sparse positions. Author a different definition with its
// own fingerprint rather than offering a public board replacement or mutating
// a checkpoint. All actions and victory checks still use the real chart.
async function position(k, pieces, { used = 0, history = { count: () => 0 }, phase = 'turn', rules = chart } = {}) {
  const source = structuredClone(rules);
  source.initial = phase;
  for (const [name, rank] of Object.entries(pieces)) source.context.board[square(name)] = rank;
  source.context.before = [...source.context.board];
  source.context.used = used;
  const result = await author(k, source, bindings);
  assert.ok(result.ok, JSON.stringify(result.diagnostics));
  const { definition } = result;
  const judge = referee(k, definition, history);
  let current = await k.initialize(definition, {});
  async function settle() {
    if (!root(current.snapshot).pending.length) return;
    current = await k.step(definition, current.snapshot, await judge.answer(current.snapshot));
    assert.equal(current.outcome, 'accepted');
  }
  await settle();
  return {
    view: () => current.projection.view,
    board: () => root(current.snapshot).context.board,
    async send(event, expected = 'accepted') {
      const previous = current;
      current = await k.step(definition, current.snapshot, { kind: 'event', event });
      assert.equal(current.outcome, expected, JSON.stringify(event));
      if (expected !== 'accepted') assert.deepEqual(current.snapshot, previous.snapshot);
      await settle();
      return root(current.snapshot).context;
    },
  };
}

await withLean(async k => {
  const factory = await arimaa(k);
  const v1 = await arimaa(k, '1'), v2 = await arimaa(k, '2');
  assert.equal(factory.version, '3');
  await assert.rejects(arimaa(k, '4'), /Unknown Arimaa/);
  for (const rules of [original, revised]) {
    const oneSide = await position(k, { b3: 1, a1: 6, h7: -1 }, { rules });
    await oneSide.send(step('b3','c3'));
    const ongoing = await oneSide.send(end('g'));
    assert.equal(ongoing.reason, '');
    assert.equal(ongoing.player, 's');
    const both = await position(k, { b3: 1, h7: -6 }, { rules });
    await both.send(step('b3','c3'));
    const draw = await both.send(end('g'));
    assert.equal(draw.reason, 'draw');
    assert.equal(draw.winner, '');
    await both.send(undo('g'), 'unhandled');
    const repeated = await position(k, { a2: 6, h7: -1 }, { rules, history: { count: () => 2 } });
    for (const [a,b] of [['a2','a3'],['a3','a4'],['a4','a5'],['a5','a6']]) await repeated.send(step(a,b));
    await repeated.send(undo('g'));
    await repeated.send(step('a5','a6'));
    const loss = await repeated.send(end('g'));
    assert.equal(loss.reason, 'repetition');
    assert.equal(loss.winner, 's');
  }
  // The opening recurs with Silver to move and then Gold. Only v1 counts both.
  const moves = ['Ea2n','eh7s','Ea3n','eh6n','Ea4s Ea3s','eh7s','Ea2n','eh6s','Ea3s','eh5n eh6n'];
  const sheet = turns => [...sample.split('\n').slice(0, 2),
    ...turns.map((t,i) => (2 + Math.floor(i / 2)) + (i % 2 ? 'b ' : 'w ') + t)].join('\n');
  // Keep a copy of the v1 journal so that a fork can resume *before* the
  // last count reply and must rebuild the board-only index from its prefix.
  const initial = await v1.create('history/board');
  const boardOnly = await replayRecord({ create: () => ({ ...initial, close: () => {} }) }, sheet(moves));
  assert.equal(boardOnly.reason, 'repetition');
  assert.equal(boardOnly.winner, 'g');
  const saved = await initial.export();
  await initial.close();
  await assert.rejects(v2.restore(saved), /Wrong Arimaa definition/);
  const archived = await v1.restore(saved);
  assert.deepEqual(archived.state(), boardOnly);
  const pending = await archived.fork(boardOnly.revision - 2, 'history/board/fork');
  assert.equal(pending.state().previousOccurrences, 2);
  assert.deepEqual((await pending.send(end('s'))).state, boardOnly);
  await pending.replay();
  await pending.close();
  await archived.close();
  assert.equal((await replayRecord(v2, sheet(moves), 'history/side')).phase, 'turn');
  const loop = ['Ea2n','eh7s','Ea3s','eh6n'];
  const historic = { row: 2, id: '1', endts: 1213814999, result: 'w', termination: 'p', corrupt: '0', movelist: sheet([...loop,...loop]) };
  assert.deepEqual(await nativeCheck(v2, historic, 'fixture'), {
    status: 'match', winner: 'g', reason: 'repetition', verified: true,
  });
  await assert.rejects(nativeCheck(factory, historic, 'fixture'), /Wrong Arimaa rules/);
  const modern = await nativeCheck(factory, { ...historic, endts: 1213815000 }, 'fixture');
  assert.equal(modern.status, 'illegal');
  assert.equal(modern.line, 10);
  const game = await factory.create('rules');
  const send = async (event, expected = 'accepted') => {
    const before = game.state();
    const result = await game.send(event);
    assert.equal(result.outcome, expected, JSON.stringify(event));
    if (expected !== 'accepted') assert.deepEqual(result.state, before);
    return result.state;
  };
  const place = (square, rank, player = 'g') => ({ type: 'PLACE', player, square, rank });
  await send(step('a1', 'a2'), 'unhandled');
  await send(undo('g'), 'unhandled');
  for (const bad of [place(55, 6, 's'), place(16, 1), place(-1, 1), place(0, 0), place(1, 7)]) await send(bad, 'denied');
  const order = [6,5,4,4,3,3,2,2,1,1,1,1,1,1,1,1];
  for (const [i, rank] of order.entries()) {
    await send(place(i < 8 ? i + 8 : i - 8, rank));
    if (!i) { await send(place(8, 5), 'denied'); await send(place(9, 6), 'denied'); }
  }
  assert.equal(game.state().player, 's');
  for (const [i, rank] of order.entries()) await send(place(i < 8 ? 55 - i : 71 - i, rank, 's'));
  assert.equal(game.state().phase, 'turn');
  const opening = game.state();
  await send(undo('g'), 'denied');
  await send(place(1, 1), 'unhandled');
  await send(end('g'), 'denied');
  await send({ type: 'done', count: 0 }, 'invalid');
  await send(step('a2', 'a3', 's'), 'denied');
  await send(step('h2', 'a3'), 'denied');
  await send(step('a2', 'a3'));
  await send(step('a3', 'a2'));
  await send(end('g'), 'denied');
  await send(cancel('g'));
  await send(undo('g'), 'denied');
  // A null fourth step is an editable draft, not a committed turn.
  for (const [a, b] of [['a2','a3'], ['a3','a4'], ['a4','a3']]) await send(step(a, b));
  const three = game.state();
  const fourth = await send(step('a3','a2'));
  assert.equal(fourth.phase, 'revise');
  assert.equal(fourth.undoDepth, 4);
  assert.equal(fourth.ply, 0);
  assert.deepEqual(fourth.board, opening.board);
  for (const command of [undo('s'), cancel('s'), end('g'), step('a2','a3'), { type: 'RESIGN', player: 'g' }]) {
    await send(command, 'denied');
  }
  const edit = await game.fork(fourth.revision, 'rules/revise');
  const undone = await send(undo('g'));
  assert.deepEqual(undone, { ...three, revision: fourth.revision + 1 });
  assert.equal(edit.state().phase, 'revise');
  const reset = await edit.send(cancel('g'));
  assert.deepEqual(reset.state, { ...opening, revision: fourth.revision + 1 });
  await edit.close();
  await send(undo('g'));
  await send(undo('g'));
  await send(undo('g'));
  assert.deepEqual(game.state().board, opening.board);
  await send(undo('g'), 'denied');
  for (const [a, b] of [['a2','a3'], ['a3','a4'], ['a4','a5'], ['a5','a6']]) await send(step(a, b));
  await send(step('a6', 'b6'), 'denied');
  await send(cancel('g'));

  // Two round trips reach the third occurrence of the initial side + board.
  const cycle = [step('a2','a3'), step('h7','h6','s'), step('a3','a2'), step('h6','h7','s')];
  let forkAt;
  for (let i = 0; i < 8; i++) {
    const event = cycle[i % 4];
    const after = await send(event);
    if (i === 0) {
      // Undo without cancelling: only the surviving step belongs on the score sheet.
      await send(step('a3', 'a4'));
      const corrected = await send(undo('g'));
      assert.deepEqual(corrected, { ...after, revision: after.revision + 3 });
    }
    assert.equal(after.previousOccurrences, Math.floor((i + 1) / 4));
    if (i === 3) forkAt = after.revision - 1; // the pending count, before its reply
    await send(end(event.player), i === 7 ? 'denied' : 'accepted');
  }
  const branch = await game.fork(forkAt, 'rules/earlier');
  assert.equal(branch.state().previousOccurrences, 1);
  assert.equal((await branch.send(end('s'))).outcome, 'accepted');
  assert.equal(branch.state().undoDepth, 0);
  assert.equal((await branch.send(undo('g'))).outcome, 'denied');
  assert.equal(game.state().previousOccurrences, 2);
  await branch.close();
  const archive = await game.export();
  assert.deepEqual((await game.replay()).entries, archive.entries);
  await game.close();
  await assert.rejects(v1.restore(archive), /Wrong Arimaa definition/);
  await assert.rejects(v2.restore(archive), /Wrong Arimaa definition/);
  const reader = await k.importJournal(archive);
  assert.deepEqual(await reader.eventTypes(fourth.revision), ['CANCEL', 'UNDO']);
  const snapshot = await reader.fork(fourth.revision, 'rules/discovery');
  const candidates = [undo('g'), undo('s'), end('g'), cancel('g')];
  assert.deepEqual((await snapshot.checkEvents(candidates)).accepted, [undo('g'), cancel('g')]);
  assert.equal((await snapshot.getSnapshot()).revision, fourth.revision);
  await snapshot.close();
  await reader.close();
  const restored = await factory.restore(archive);
  assert.equal((await restored.send(end('s'))).outcome, 'denied');
  assert.equal((await restored.send(step('h7', 'h6', 's'))).outcome, 'accepted');
  assert.equal((await restored.send(end('s'))).outcome, 'denied'); // null turn
  const back = await restored.send(undo('s'));
  assert.equal(back.state.previousOccurrences, 2);
  assert.equal(back.state.steps, 1);
  assert.equal((await restored.send(end('s'))).outcome, 'denied');
  await restored.send(cancel('s'));
  await restored.send(step('h6', 'g6', 's'));
  assert.equal((await restored.send(end('s'))).outcome, 'accepted');
  const log = formatRecord((await restored.replay()).entries);
  const roundTrip = await replayRecord(factory, log, 'roundtrip');
  assert.deepEqual(roundTrip.board, restored.state().board);
  assert.equal(roundTrip.ply, restored.state().ply);
  assert.equal(roundTrip.player, restored.state().player);
  assert.equal(log.split('\n')[2], '2g Ea2n');
  await restored.close();

  const repeated = await position(k, { a2: 6, e2: 1, h7: -1 }, { history: { count: () => 2 } });
  for (const [a, b] of [['a2','a3'], ['a3','a4'], ['a4','a5'], ['a5','a6']]) await repeated.send(step(a, b));
  await repeated.send(end('g'), 'denied');
  const previous = await repeated.send(undo('g'));
  assert.equal(previous.board[square('a5')], 6);
  assert.equal(previous.prior, 2);
  assert.equal(previous.used, 3);
  await repeated.send(end('g'), 'denied');
  assert.equal((await repeated.send(cancel('g'))).draft.length, 0);

  const frozen = await position(k, { d4: 3, d5: -4, e4: -1 });
  await frozen.send(step('d4','c4'), 'denied');
  await frozen.send(pair('PUSH','d4','e4','f4'), 'denied');
  const friendly = await position(k, { d4: 3, d5: -4, e4: -1, d3: 2 });
  await friendly.send(pair('PULL','d4','d5','c4'), 'denied');
  await friendly.send(step('d4','c4'));
  const equal = await position(k, { d4: 4, d5: -4 });
  await equal.send(pair('PUSH','d4','d5','d6'), 'denied');
  const short = await position(k, { d4: 4, d5: -1 }, { used: 3 });
  await short.send(pair('PULL','d4','d5','c4'), 'denied');
  const rabbit = await position(k, { a2: 1, h7: -1 });
  await rabbit.send(step('a2','a1'), 'denied');
  await rabbit.send(step('a2','b3'), 'denied');
  await rabbit.send(step('a2','b2'));
  await rabbit.send(end('g'));
  await rabbit.send(step('h7','h8','s'), 'denied');

  const pull = await position(k, { b3: 6, b4: -1 });
  const beforePull = pull.board();
  const pulled = await pull.send(pair('PULL','b3','b4','c3'));
  assert.equal(pulled.firstLoss, square('c3'));
  assert.equal(pulled.board[square('b3')], -1);
  assert.equal(pulled.board[square('c3')], 0);
  const undoPull = await pull.send(undo('g'));
  assert.deepEqual(undoPull.board, beforePull);
  assert.equal(undoPull.used, 0);
  assert.equal(undoPull.firstLoss, -1);
  const push = await position(k, { b2: 4, b3: -1 });
  const before = push.board();
  const action = pair('PUSH','b2','b3','c3');
  const pushed = await push.send(action);
  assert.equal(pushed.used, 2);
  assert.equal(actionText({ board: before }, action, { losses: [pushed.firstLoss, pushed.loss] }), 'rb3e rc3x Hb2n');
  assert.equal(pushed.board[square('b3')], 4);
  await push.send(step('b3','b4'));
  const backToCapture = await push.send(undo('g'));
  assert.equal(backToCapture.firstLoss, square('c3'));
  assert.equal(backToCapture.loss, -1);
  assert.equal(backToCapture.used, 2);
  const undoPush = await push.send(undo('g'));
  assert.deepEqual(undoPush.board, before);
  assert.equal(undoPush.used, 0);
  await push.send(undo('g'), 'denied');
  const defend = await position(k, { c2: 6, c3: 1, d3: 2 });
  await defend.send(step('c2','b2'));
  assert.equal(defend.board()[18], 1);
  await defend.send(step('d3','e3'));
  assert.equal(defend.board()[18], 0);
  await defend.send(undo('g'));
  assert.equal(defend.board()[18], 1);
  assert.equal(defend.view().steps, 1);

  // Opposing goal can be undone before END. A forced rabbit may also retreat.
  const rescue = await position(k, { a2: 1, d3: 6, d2: -1, h7: -1 });
  await rescue.send(pair('PUSH','d3','d2','d1'));
  assert.equal(rescue.view().winner, '');
  await rescue.send(pair('PULL','d2','d1','e2'));
  await rescue.send(end('g'));
  assert.equal(rescue.view().winner, '');
  const both = await position(k, { a7: 1, d3: 6, d2: -1 });
  await both.send(pair('PUSH','d3','d2','d1'));
  await both.send(step('a7','a8'));
  await both.send(end('g'));
  assert.equal(both.view().winner, 'g');
  assert.equal(both.view().reason, 'goal');
  await both.send(end('g'), 'unhandled');
  const ownGoal = await position(k, { a2: 1, d3: 6, d2: -1 });
  await ownGoal.send(pair('PUSH','d3','d2','d1'));
  await ownGoal.send(end('g'));
  assert.equal(ownGoal.view().winner, 's');
  const elimination = await position(k, { c2: 1, b5: 6, b6: -1 });
  await elimination.send(step('c2','c3'));
  await elimination.send(pair('PUSH','b5','b6','c6'));
  await elimination.send(end('g'));
  assert.equal(elimination.view().winner, 'g');
  assert.equal(elimination.view().reason, 'elimination');

  const blocked = await position(k, { a2: 1, b2: -6, h7: -1 }, { phase: 'survey' });
  assert.equal(blocked.view().reason, 'immobilization');
  const onlyPush = await position(k, { a1: 6, b1: -2, a2: -2, h2: 1, h3: -2, g7: -1 }, { phase: 'survey' });
  assert.equal(onlyPush.view().reason, '');
  const noEnd = await position(k, { a2: 1, h7: -1 }, { phase: 'survey', history: { count: () => 2 } });
  assert.equal(noEnd.view().reason, 'repetition');
  const later = await position(k, { a2: 1, h7: -1 }, {
    phase: 'survey', history: { count: (_, board) => board[square('a6')] === 1 ? 0 : 2 },
  });
  assert.equal(later.view().reason, ''); // first non-repeated ending requires four steps

  assert.equal((await replayRecord(factory, sample + '\n3s resigns', 'import')).winner, 'g');
  const redo = await replayRecord(factory, sample + '\n3s takeback\n3g takeback\n2s eh7s', 'edit');
  assert.equal(redo.board[square('c7')], -3);
  await assert.rejects(replayRecord(factory, sample.replace(' dc6x',''), 'missing'), /line 4:/);
  await assert.rejects(replayRecord(factory, sample.replace('dc6x','rc6x'), 'wrong'), /line 4:/);
  await assert.rejects(replayRecord(factory, sample + '\n3s lost', 'lie'), /not established/);
  await assert.rejects(replayRecord(factory, '1g Ra1', 'short'), /16 placements/);
  const row = { row: 1, id: '1', result: 'w', termination: 'r', corrupt: '0', endts: 1710000000,
    movelist: (sample + '\n3s resign\n4w').replaceAll('\n', '\\n') };
  const verified = await nativeCheck(factory, row, 'example');
  assert.deepEqual(verified, { status: 'match', winner: 'g', reason: 'resignation', verified: true });
  const wrong = await nativeCheck(factory, { ...row, result: 'b' }, 'wrong-result');
  assert.equal(wrong.status, 'victory');
  assert.equal(wrong.verified, true);
  const diverges = { version: '3', create: async () => { throw new Divergence(7, {}, '/outcome', 'a', 'b'); } };
  assert.deepEqual(await nativeCheck(diverges, row, 'failure'), { status: 'divergence', detail: 'journal position 7' });
  await assert.rejects(nativeCheck({ version: '3', create: async () => { throw new Error('offline'); } }, row, 'offline'), /offline/);
  const stats = await simulate(factory, 3);
  assert.equal(stats.games, 3);
  assert.ok(stats.captures && stats.actions.PUSH && stats.actions.PULL && stats.outcomes.denied);
});
console.log('Arimaa: three rule versions, native play, referee, precedence, repetition, notation, replay, forks and seeded oracle passed');
