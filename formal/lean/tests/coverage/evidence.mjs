import assert from 'node:assert/strict';
import { Divergence } from '../../../../src/lean.ts';
import { verificationExample } from '../../../../examples/counterexamples.mjs';
import { hash } from './portable.mjs';

const build = 'test-only';
const event = type => ({ recorded: { kind: 'event', event: { type } } });
const verdict = ({ status, observations, triggers }) => [status, observations, triggers];
const bounded = { maxDepth: 2, maxStates: 16, maxSteps: 48 };

// Frozen whole witnesses from the old TS CLI. Prove neither the rule nor its reachability.
const failures = [
  ['broken-order', 'shipped', '/machine/states/open/on/DISPATCHED', [0],
    '85912917193807aa6227dba76b1df8d6228a1809ae4c658cfeda754abf6cb9f1'],
  ['broken-booking', 'reserved', '/machine/states/reserving/invoke/onError', [0, 1],
    '3bb041e917163d82a4a8bf18407acb59cffba0683fe97ec85cceb44531308b1b'],
];

async function examples(k) {
  for (const [demo, state, pointer, path, digest] of failures) {
    const { start, companion, search } = verificationExample(demo);
    const report = await k.searchProperties(start, companion, search, build);
    const [result] = report.results;
    const { counterexample: witness } = result;
    assert.equal(report.evidence.executionModel, 'lean/reprise-local/1');
    assert.equal(result.status, 'Violated');
    assert.deepEqual(result.sampleIndexes, path);
    assert.equal(result.triggers, 2);
    const position = path.length;
    const failure = { position, revision: position, assertion: '/properties/0/assert', cause: `/entries/${position}/cause`,
      states: [`/machine/states/${state}`], transitions: [pointer] };
    assert.deepEqual(result.firstFailure, failure);
    assert.equal(hash(witness), digest);
    const opened = await k.openCounterexample(witness);
    assert.deepEqual(opened.previous, { position: position - 1, revision: position - 1 });
    assert.deepEqual(opened.rule.firstFailure, failure);
    assert.deepEqual(verdict(opened.rule), ['Violated', position + 1, 1]);
    assert.deepEqual(opened.draft.turns.map(t => t.input), [start.input, ...path.map(i => search.samples[i].recorded)]);
    assert.ok(!('send' in opened.actor));
    const alternate = await opened.actor.fork(position - 1, 'alternative');
    if (demo === 'broken-order') {
      await alternate.send({ type: 'PAYMENT_RECEIVED' });
      await alternate.send({ type: 'DISPATCHED' });
    } else {
      await alternate.record({ timeline: alternate.timeline, ...search.samples[2] });
      const failed = await opened.actor.fork(2, 'rollback');
      const { decision } = await failed.send({ type: 'CONFIRM' });
      assert.deepEqual([decision.outcome, decision.error, decision.intents, decision.snapshot.revision], ['failed', 'type', [], 2]);
      await failed.advance(1);
      const checked = await k.verifyJournal(await failed.export(), { ...companion, properties: [
        { id: 'no-fault', when: { previouslyAccepted: 'CONFIRM' }, assert: false },
      ] }, build);
      assert.deepEqual(verdict(checked.results[0]), ['Bounded', 4, 0]);
    }
    const check = await k.verifyJournal(await alternate.export(), companion, build);
    assert.deepEqual(verdict(check.results[0]), ['Bounded', 3, 1]);
    assert.deepEqual((await opened.actor.replay()).entries, witness.archive.entries);
    for (const mutate of [
      w => { w.rule.status = 'Proved'; }, w => { w.rule.firstFailure.transitions = []; },
      w => { w.rule.firstFailure.position = 0; }, w => { w.identity.fingerprint = 'other'; },
      w => { w.companion.properties[0].assert = true; }, w => { w.journalDigest = ''; },
      w => { w.archive.entries.at(-1).decision.trace = []; }, w => { w.archive.definition.sourceMap[state] = '/forged'; },
    ]) {
      const edited = structuredClone(witness);
      mutate(edited);
      await assert.rejects(k.openCounterexample(edited));
    }
    const fixed = verificationExample(demo.slice(7));
    const clean = await k.searchProperties(fixed.start, fixed.companion, fixed.search, build);
    assert.deepEqual(verdict(clean.results[0]), ['Bounded', demo === 'broken-order' ? 5 : 4, 1]);
  }
}

async function history(k) {
  // Equal private checkpoints behind two distinct histories; payment on the
  // shipping edge is too late. Check before dedup, including the state-cap edge.
  const { start, companion } = verificationExample('order');
  const { awaitingPayment, readyToShip } = start.machine.states.open.states;
  awaitingPayment.on.CANCEL = { target: 'readyToShip' };
  readyToShip.on.PAYMENT_RECEIVED = { target: '#shipped' };
  const search = { ...bounded, samples: ['PAYMENT_RECEIVED', 'CANCEL'].map(event) };
  const actor = await k.createActor(start);
  const graph = await actor.explore(search);
  assert.deepEqual(graph.edges.slice(0, 2).map(e => e.to), [1, 1]);
  for (const [samples, expected] of [[search.samples, [1, 0]], [search.samples.toReversed(), [0, 1]]]) {
    const report = await k.searchProperties(start, companion, { ...search, samples }, build);
    assert.deepEqual(report.results[0].sampleIndexes, expected);
    assert.equal(report.results[0].triggers, 2);
    assert.equal(report.results[0].firstFailure.position, 2);
  }
  const broken = verificationExample('broken-order');
  for (const [limit, status, observations, steps] of [['maxStates', 'Violated', 2, 2], ['maxSteps', 'Bounded', 1, 1]]) {
    const capped = await k.searchProperties(broken.start, companion,
      { ...bounded, [limit]: 1, samples: [event('INVALID'), event('DISPATCHED')] }, build);
    assert.deepEqual(capped.evidence.domain.limits, [limit]);
    assert.equal(capped.evidence.domain.steps, steps);
    assert.deepEqual(verdict(capped.results[0]), [status, observations, observations - 1]);
  }
  const init = { ...companion, properties: [{ id: 'init', when: true, assert: false }] };
  const first = await k.searchProperties(start, init, search, build);
  assert.deepEqual(first.results[0].sampleIndexes, []);
  assert.equal((await k.openCounterexample(first.results[0].counterexample)).previous, null);
  const invalid = await k.searchProperties({ ...start, input: {} }, init, search, build);
  assert.deepEqual(verdict(invalid.results[0]), ['Unknown', 0, 0]);
  const badRule = { id: 'hidden', when: true, assert: { or: [true, { previouslyIn: 'missing' }] } };
  const bad = await k.searchProperties(start, { ...companion, properties: [badRule] }, search, build);
  assert.equal(bad.ok, false);
  assert.equal(bad.diagnostics[0].path, '/properties/0/assert/or/1/previouslyIn');
}

async function proofTree(k, proof) {
  const parent = await k.importJournal(proof);
  const initial = (await parent.at(0)).pending[0];
  const waiting = await parent.at(1);
  const branch = await parent.fork(1, 'replacement');
  const effect = { timeline: branch.timeline, actor: 2, generation: 2, id: 'render',
    src: 'layout.render@1', request: { issue: 'December' } };
  assert.deepEqual((await branch.at(1)).pending, [effect]);
  const success = { kind: 'done', result: {}, receipt: { proofId: 'P' } };
  const work = { recorded: { kind: 'deliver', actor: 2, recorded: { ...success, id: 'render', generation: 2 } },
    worker: { src: effect.src, request: effect.request } };
  const approval = { recorded: { kind: 'event', event: { type: 'REVIEW', approved: true } } };
  const family = await branch.explore({ ...bounded, samples: [work, approval] });
  assert.deepEqual(family.nodes.map(n => n.path), [[], [0], [1], [0, 1]]);
  assert.deepEqual(family.edges.filter(e => e.to === 3).map(e => [e.from, e.sample]), [[1, 1], [2, 0]]);
  assert.deepEqual(family.nodes[3].decision.projection.value, ['ready']);
  const store = cause => branch.record({ timeline: branch.timeline, ...cause });
  const attempts = [
    await branch.resolve({ ...initial, timeline: branch.timeline }, success), // stopped child
    await branch.resolve(waiting.pending[0], success), // foreign timeline, current child
    await branch.resolve({ ...effect, request: { issue: 'wrong' } }, success),
    await store({ recorded: work.recorded }),
    await branch.resolve(effect, { kind: 'unknown' }),
    await branch.send({ type: 'REVIEW', approved: false }),
  ];
  assert.deepEqual(attempts.map(e => e.decision.outcome), ['stale', 'stale', 'stale', 'invalid', 'unknown', 'denied']);
  for (const { revision, decision } of attempts) {
    assert.equal(revision, 1);
    assert.deepEqual(decision.snapshot, waiting.decision.snapshot);
    assert.deepEqual(decision.intents, []);
  }
  await store(approval);
  const archive = await branch.export();
  const companion = { machine: { id: 'Proof', version: '1' }, properties: [
    { id: 'before', when: { stateIn: 'preparing.editorial.approved' }, assert: { and: [
      { previouslyIn: 'preparing.layout' }, { stateIn: 'preparing' }, { not: { previouslyAccepted: 'REVIEW' } },
    ] } },
    { id: 'stop', when: { stateIn: 'ready' }, assert: false },
  ] };
  const prefix = { archive, revision: 2, timeline: 'child' };
  const scan = await k.searchProperties(prefix, companion, { ...bounded, maxDepth: 1, samples: [work] }, build);
  assert.deepEqual(scan.results.map(verdict), [['Bounded', 4, 1], ['Violated', 4, 1]]);
  const witness = scan.results[1].counterexample;
  const opened = await k.openCounterexample(witness);
  assert.equal(opened.rule.firstFailure.position, 9);
  assert.deepEqual(opened.previous, { position: 8, revision: 2 });
  assert.deepEqual(opened.omittedPositions, [3, 4, 5]);
  assert.deepEqual(opened.draft.turns.map(t => t.input), [proof.entries[0].cause.input, { kind: 'advance', to: 5 },
    attempts[0].cause.recorded, attempts[4].cause.recorded, attempts[5].cause.recorded, approval.recorded, work.recorded]);
  assert.deepEqual(witness.archive.entries[9].cause, { timeline: 'child/witness/1', ...work });
  const copy = structuredClone(witness);
  copy.archive.entries[9].cause.recorded.recorded.receipt.proofId = 'other';
  await assert.rejects(k.openCounterexample(copy), e => e instanceof Divergence && e.position === 9 && e.path === '/causeDigest');
  const later = await branch.advance(10);
  assert.deepEqual(later.decision.snapshot.actors.map(a => a.incarnation), [0, 3]);
  assert.deepEqual(later.decision.trace.filter(t => t.kind === 'fire').map(t => t.deadline), [10]);
  assert.deepEqual(await parent.export(), proof);
}

async function corruptions(k, archives) {
  const saved = archives.get('tree-clock');
  const actor = await k.importJournal(saved);
  for (const field of ['position', 'revision']) {
    const point = await actor.at(2);
    point[field]++;
    await assert.rejects(actor.replay({ from: point }));
  }
  const rules = { machine: { id: 'Clock', version: '1' }, properties: [{ id: 'always', when: true, assert: true }] };
  assert.deepEqual(verdict((await k.verifyJournal(saved, rules, build)).results[0]), ['Bounded', 5, 5]);
  for (const mutate of [
    x => { x.entries.at(-1).decision.outcome = 'accepted'; }, x => { x.entries.pop(); },
    x => { x.entries[4].decision.trace.reverse(); }, x => { x.entries[2].decision.snapshot.timers.reverse(); },
    x => { x.lineage[0].after = 0; }, x => { x.seal = 'forged'; }, x => { x.machine.initial = 'late'; },
    x => { x.definition.graph.nodes[0].final = true; }, x => { x.causes.pop(); },
  ]) {
    const copy = structuredClone(saved);
    mutate(copy);
    await assert.rejects(k.importJournal(copy));
    await assert.rejects(k.verifyJournal(copy, rules, build));
    await assert.rejects(k.searchProperties({ archive: copy, revision: 0, timeline: 'discard' }, rules,
      { ...bounded, samples: [] }, build));
  }
  const tree = structuredClone(archives.get('tree-workers'));
  tree.definition.children.job.sourceMap.busy = '/changed';
  await assert.rejects(k.importJournal(tree));
  const attempt = structuredClone(archives.get('tree-workers'));
  attempt.entries[1].decision.intents.reverse();
  await assert.rejects(k.importJournal(attempt), e => e instanceof Divergence && e.position === 1 && e.path.startsWith('/decision/intents'));
}

export async function evidence(k, archives, proof) {
  await examples(k);
  await history(k);
  await proofTree(k, proof);
  await corruptions(k, archives);
  console.log('Evidence: strict history, caps, 2 pinned witnesses, child correlation, parallel orders and archive faults');
}
