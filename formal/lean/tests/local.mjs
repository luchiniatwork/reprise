// Private session regression. The shared corpus remains independently checked in harness/.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withLean, Divergence } from '../../../src/lean.ts';
import { connect } from '../../../src/lean/client.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { searchProperties } from '../../../src/verification.ts';
import { bookingHistory, orderHistory, proofHistory } from '../../../examples/histories.ts';
import { verificationExample } from '../../../examples/counterexamples.mjs';
import medals from '../../../examples/medals.machine.json';
import quote from '../../../examples/quote.machine.json';
import { withReprise } from '../client.mjs';
import { replayNative, replay, build } from '../../../examples/toy-battle/monte-carlo.mjs';
import { scenario } from '../../../examples/toy-battle/native.mjs';

const digest = data => createHash('sha256').update(canonical(data)).digest('hex');
const event = type => ({ recorded: { kind: 'event', event: { type } } });
const search = { samples: ['A', 'B'].map(event), maxDepth: 3, maxStates: 10, maxSteps: 20 };
const rules = (machine, when, assertion) => ({ machine: { id: machine.id, version: machine.version },
  properties: [{ id: 'check', when, assert: assertion }] });

await assert.rejects(connect({ local: async () => ({ value: { kernel: 'lean' } }) }), /Incompatible/);
await withReprise(async raw => {
  const { value: { handle } } = await raw.local('create', [{ machine: medals, input: {}, timeline: 'x' }]);
  assert.ok((await raw.local('send', [handle, {}, 'extra'])).invalid);
  assert.equal((await raw.local('inspect', [handle])).value.entries.length, 1);
});

const recording = scenario(1);
const legacy = replay(await build(), recording);
assert.ok(Bun.deepEquals(await replayNative(recording), legacy), 'v2 replay mismatch');

let escaped;
await withLean(async k => {
  assert.equal(k.capabilities.kernel, 'lean');
  assert.ok(k.capabilities.features.includes('cedar'));
  const description = await k.describe();
  assert.deepEqual(description.capabilities, k.capabilities);
  assert.equal(description.execution.durable, false);
  assert.equal(description.discovery.generatesPayloads, false);
  assert.equal(description.exploration.strategy, 'breadth-first');
  assert.equal(description.limits.settlement, 100);
  const compiled = await k.compile(medals);
  assert.ok(compiled.ok);
  const count = minimum => ({ type: 'COUNT', minimum });
  const start = await k.initialize(compiled.definition, {});
  const denied = await k.step(compiled.definition, start.snapshot, { kind: 'event', event: count(9) });
  assert.equal(denied.outcome, 'denied');
  const runs = [{ input: {}, recorded: [9, 2].map(n => ({ kind: 'event', event: count(n) })) }];
  const [run] = await k.batch(compiled.definition, runs);
  assert.deepEqual(run.slice(0, 2), [start, denied]);
  assert.equal(run[2].projection.view.total, 16);
  await assert.rejects(k.batch(compiled.definition, [{ ...runs[0], snapshot: start.snapshot }]));
  const actor = await k.createActor({ machine: medals, input: {}, timeline: 'awards' });
  escaped = actor;
  assert.deepEqual(await actor.eventTypes(0), ['COUNT']);
  const notifications = [];
  let nested;
  const listener = view => {
    notifications.push(view.revision);
    view.view.total = 99;
    nested = assert.rejects(actor.send(count(2)), /Reentrant/);
    throw new Error('Observers cannot veto a write');
  };
  const unsubscribe = actor.subscribe(listener);
  actor.subscribe(listener);
  const candidates = [count(9), count(2), count(2), { type: 'COUNT' }, { kind: 'advance', to: 1 }];
  assert.deepEqual(await actor.checkEvents(candidates), {
    revision: 0, outcomes: ['denied', 'accepted', 'accepted', 'invalid', 'invalid'], accepted: [count(2), count(2)],
  });
  assert.deepEqual(await actor.checkEvents([]), { revision: 0, outcomes: [], accepted: [] });
  assert.equal((await actor.inspect()).entries.length, 1);
  assert.deepEqual(notifications, []);
  assert.deepEqual((await actor.send(count(9))).decision, denied);
  const command = count(2);
  const pending = actor.send(command);
  command.minimum = 9;
  await assert.rejects(actor.inspect(), /busy/);
  assert.deepEqual((await pending).decision, run[2]);
  await nested;
  assert.deepEqual(notifications, [1]);
  assert.deepEqual(await actor.checkEvents([count(2)]), { revision: 1, outcomes: ['unhandled'], accepted: [] });
  unsubscribe();
  let touched = false;
  const bad = { get type() { touched = true; return 'COUNT'; } };
  await assert.rejects(actor.send(bad));
  await assert.rejects(actor.send(count(Infinity)));
  assert.equal(touched, false);
  assert.equal((await actor.inspect()).entries.length, 3);
  const branch = await actor.fork(0, 'alternative');
  await assert.rejects(actor.fork(0, branch.timeline));
  assert.equal((await branch.send(count(3))).decision.projection.view.total, 12);
  assert.equal((await actor.getSnapshot()).view.total, 16);
  assert.equal((await actor.replay({ from: await actor.at(0) })).entries.length, 2);
  const corrupt = await actor.export();
  corrupt.entries[2].decision.projection.view.total++;
  await assert.rejects(k.importJournal(corrupt), Divergence);
  await branch.close();
  await assert.rejects(branch.getSnapshot(), /Unknown writer/);
  assert.equal((await actor.getSnapshot()).revision, 1);

  // These seals and witness digests predate the migration (f51070c).
  for (const [build, seal, journalDigest] of [
    [bookingHistory, '11094c0b66a55f4520007ee494d3dc688e2cefc21f57d43596ca8e11259929a4',
      'df8fa3a74efa4298f1a34a86d0e29819dac358972b24790a383df09319e77438'],
    [orderHistory, '2bbb03421dfcd4a239f373cb31ae79b3ab387f1079b56e5f958b6ea5df40dec1',
      '7c14245e6b1c2d74027bad611ab63de900d7f2c93f323a8177345d31d3321847'],
    [proofHistory, '2ae6373aa09d55afaf1c5ee55023b5e737b4326ed83136cfbb79467216362f3b',
      '77f33ccec5d7cfb27986673a90c55caed4e97a58ccb229fdf8743d1eaf9a88a7'],
  ]) {
    const reference = await build();
    const archive = await reference.export();
    assert.equal(archive.seal, 'sha256:' + seal);
    const restored = await k.importJournal(archive);
    assert.equal(digest(await restored.inspect()), journalDigest);
    assert.deepEqual(await restored.export(), archive);
    assert.deepEqual(await restored.replay(), reference.replay());
    assert.deepEqual(await restored.replay({ from: await restored.at(1) }), reference.replay({ from: reference.at(1) }));
    if (build === bookingHistory) {
      const fork = await restored.fork(1, 'fake');
      const pending = (await fork.at(1)).pending[0];
      assert.equal(pending.timeline, 'fake');
      assert.equal((await fork.resolve(reference.at(1).pending[0], { kind: 'unknown' })).decision.outcome, 'stale');
      assert.equal((await fork.resolve(pending, { kind: 'unknown' })).decision.outcome, 'unknown');
      const done = { kind: 'done', result: { reservationId: 'test' }, receipt: { reservationId: 'test' } };
      assert.equal((await fork.resolve(pending, done)).decision.outcome, 'accepted');
      assert.deepEqual(await restored.export(), archive);
      archive.entries[2].cause.recorded.receipt.reservationId = 'edit';
      await assert.rejects(k.importJournal(archive), error => error instanceof Divergence && error.path === '/causeDigest');
    }
  }
  for (const [demo, hash] of [
    ['broken-order', '85912917193807aa6227dba76b1df8d6228a1809ae4c658cfeda754abf6cb9f1'],
    ['broken-booking', '3bb041e917163d82a4a8bf18407acb59cffba0683fe97ec85cceb44531308b1b'],
  ]) {
    const { start, companion, search } = verificationExample(demo);
    const reference = await searchProperties(start, companion, search, 'legacy');
    const native = await k.searchProperties(start, companion, search, 'native');
    assert.equal(native.evidence.executionModel, 'lean/reprise-local/1');
    assert.deepEqual(native.evidence.domain, reference.evidence.domain);
    assert.deepEqual(native.results, reference.results);
    const witness = reference.results[0].counterexample;
    assert.equal(digest(witness), hash);
    const { actor: reader, previous, draft } = await k.openCounterexample(witness);
    assert.ok(!('send' in reader));
    assert.equal(draft.turns.length, previous.position + 2);
    assert.equal((await reader.fork(previous.revision, 'fix')).sandbox, true);
    witness.rule.triggers++;
    await assert.rejects(k.openCounterexample(witness), /metadata/);
  }

  // A and B both loop without changing private data. Only history distinguishes their successors.
  const machine = { format: 'statechart/1', id: 'Remember', version: '1', initial: 'x', events: { A: {}, B: {} },
    states: { x: { on: { A: { target: 'x' }, B: { target: 'x' } } } } };
  const options = { machine, input: {}, timeline: 'history' };
  const companion = rules(machine, { previouslyAccepted: 'A' }, false);
  const root = await k.createActor(options);
  assert.equal((await root.explore(search)).nodes.length, 1);
  const report = await k.searchProperties(options, companion, search, 'native');
  assert.deepEqual(report.results[0].sampleIndexes, [0, 0]);
  assert.equal(report.evidence.domain.states, 2);
  assert.equal(report.results[0].observations, 5);
  assert.equal(report.results[0].triggers, 2);
  const limited = await k.searchProperties(options, rules(machine, true, false), { ...search, maxSteps: 1 }, 'test');
  assert.deepEqual(limited.results[0].sampleIndexes, []);
  assert.deepEqual(limited.evidence.domain.limits, ['maxSteps']);
  await root.record({ timeline: 'foreign', ...event('A') });
  await root.send({ type: 'B' });
  const prefix = { archive: await root.export(), revision: 1, timeline: 'prefix' };
  const fromPrefix = await k.searchProperties(prefix, companion, search, 'test');
  assert.equal(fromPrefix.results[0].firstFailure.position, 4);
  assert.deepEqual((await k.openCounterexample(fromPrefix.results[0].counterexample)).omittedPositions, [1]);
  const invalid = await k.searchProperties({ ...options, input: null }, companion, search, 'test');
  assert.equal(invalid.results[0].status, 'Unknown');
  assert.equal(invalid.evidence.domain.steps, 0);
  const rich = await k.createActor({ machine: quote, timeline: 'quote', input: { fee: 2 } });
  await rich.send({ type: 'QUOTE', customer: 'Ada' });
  const archived = await rich.export();
  const checked = await k.verifyJournal(archived, rules(quote, true, { gte: ['$input.fee', 2] }), 'test');
  assert.equal(checked.results[0].observations, 2);
  for (const condition of [{ previouslyIn: 'missing' }, { previouslyAccepted: '*' },
    { eq: ['$context.baskets', null] }, { gte: [true, 0] }, { and: [false, { eq: ['$event.x', 1] }] }]) {
    const check = await k.verifyJournal(archived, rules(quote, condition, true), 'test');
    assert.equal(check.ok, false);
    assert.ok(check.diagnostics[0].path.startsWith('/properties/0/when'));
  }
});
await assert.rejects(escaped.inspect(), /closed/);
console.log('Lean session: native journal, forks, search, three pinned archives and two verified witnesses passed');
