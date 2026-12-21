// Bounded, non-fixture differential checks. Only requests go to the native process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { compile } from '../../../src/compiler.ts';
import { initialize, step } from '../../../src/core.ts';
import { createActor } from '../../../src/runtime.ts';
import { withReprise } from '../client.mjs';

const base = { format: 'statechart/1', version: '1' };
const event = (type, fields) => ({ kind: 'event', event: { type, ...fields } });
const advance = to => ({ kind: 'advance', to });
const deliver = (actor, recorded) => ({ kind: 'deliver', actor, recorded });

// Reverse the region order independently of the history mode. Both deadlines tie;
// returning through shallow history must not reuse a remembered leaf or timer.
function parallel(regions, history) {
  const region = {
    initial: 'idle', states: {
      idle: { on: {
        'job.task.run': { guard: { eq: ['$event.n', -1] }, deny: true },
        'job.task.*': { guard: { gte: ['$event.n', 1] }, target: 'busy' },
        'job.*': { deny: true },
        '*': { guard: { eq: ['$event.type', 'jobless.run'] }, deny: true },
      } },
      busy: { after: [{ delay: 3, target: 'done' }] },
      done: { type: 'final' },
    },
  };
  return { ...base, id: `Race_${history}_${regions[0]}`, initial: 'live',
    events: { 'job.task.run': { n: 'integer' }, 'job.task.retry': { n: 'integer' },
      'jobless.run': {}, PAUSE: {}, RESUME: {} },
    states: {
      live: { type: 'parallel', regions, states: { left: region, right: region },
        on: { PAUSE: { target: 'away' } }, onDone: { target: 'end' } },
      away: { on: { RESUME: { target: 'live', history } } },
      end: { type: 'final' },
    } };
}

const bindings = { format: 'bindings/1', workers: {
  'audit.work@1': { request: { key: 'id' }, result: { answer: 'id' }, receipt: { ref: 'id' }, error: {} },
} };
const child = { ...base, id: 'Task', initial: 'working', input: { key: 'id', missing: 'id?' },
  contextSchema: { answer: 'id' }, context: { answer: 'none' }, events: { FAIL: {}, PING: {} },
  recovery: { policies: { run: { mode: 'boundary', reason: 'manual' } } },
  states: {
    working: {
      invoke: { id: 'run', src: 'audit.work@1', input: { key: '$input.key' },
        onDone: { target: 'done', assign: { answer: '$result.answer' } }, onError: { target: 'working' } },
      after: [{ delay: 5, target: 'working' }], on: { FAIL: { target: 'bad' } },
    },
    bad: { entry: { assign: { answer: '$input.missing' } } },
    done: { type: 'final', entry: { sendTo: [
      { to: '$parent', event: 'ACK', payload: { answer: '$context.answer' } },
    ] } },
  } };
const spawn = { child: 'background', input: { key: 'bg', missing: null } };
const family = { ...base, id: 'Family', initial: 'active', children: { background: child, owned: child },
  contextSchema: { last: 'id?' }, context: { last: null }, events: { RESET: {}, ACK: { answer: 'id' } },
  states: {
    active: {
      entry: { spawn }, exit: { sendTo: [{ to: 'owned', event: 'PING', payload: {} }] },
      invoke: { child: 'owned', input: { key: 'fg', missing: null }, onDone: { target: 'idle' } },
      on: { RESET: { stop: 'background', target: 'active' }, ACK: { assign: { last: '$event.answer' } } },
    },
    idle: {},
  } };
const done = generation => ({ kind: 'done', id: 'run', generation, result: { answer: '東京' }, receipt: { ref: 'R' } });

let decisions = 0;
async function run(native, machine, inputs, manifest) {
  const ts = await compile(machine, manifest);
  assert.equal(ts.ok, true, JSON.stringify(ts.diagnostics));
  const lean = await native.compile(machine, manifest);
  assert.deepStrictEqual(lean, ts, machine.id);
  let expected = initialize(ts.definition, {});
  let actual = await native.initialize(lean.definition, {});
  assert.deepStrictEqual(actual, expected, `${machine.id} init`);
  assert.equal(actual.outcome, 'accepted');
  decisions++;
  const results = [actual];
  for (const [recorded, outcome = 'accepted'] of inputs) {
    const where = `${machine.id} #${results.length}: ${JSON.stringify(recorded)}`;
    expected = step(ts.definition, expected.snapshot, recorded);
    actual = await native.step(lean.definition, actual.snapshot, recorded);
    assert.deepStrictEqual(actual, expected, where);
    assert.equal(actual.outcome, outcome, where);
    results.push(actual);
    decisions++;
  }
  return results;
}

await withReprise(async native => {
  for (const regions of [['right', 'left'], ['left', 'right']]) {
    for (const history of ['deep', 'shallow']) {
      const machine = parallel(regions, history);
      const results = await run(native, machine, [
        [event('job.task.run', { n: -1 }), 'denied'], [event('job.task.run', { n: 0 }), 'denied'],
        [event('jobless.run'), 'denied'], [event('job.task.retry', { n: 1 })],
        [advance(1)], [event('PAUSE')], [advance(8)], [event('RESUME')],
        [advance(7), 'invalid'], [advance(11)],
      ]);
      const resumed = results[8].snapshot;
      const busy = regions.map(r => `live.${r}.busy`);
      assert.deepStrictEqual(resumed.actors[0].history.live, busy);
      assert.deepStrictEqual(resumed.timers.map(t => [t.node, t.deadline, t.occurrence]),
        history === 'deep' ? busy.map((path, i) => [path, 11, i + 3]) : []);
      assert.equal(results.at(-1).projection.status, history === 'deep' ? 'done' : 'active');
    }
  }

  const results = await run(native, family, [
    [deliver(2, event('FAIL')), 'failed'], [event('RESET')],
    [deliver(2, null), 'stale'], [deliver(4, null), 'invalid'], [deliver(4, done(3)), 'stale'],
    [deliver(4, { kind: 'unknown', id: 'run', generation: 4 }), 'unknown'],
    [deliver(4, { ...done(4), receipt: {} }), 'invalid'], [deliver(4, done(4))], [advance(5)],
  ], bindings);
  const [start, failed, reset] = results;
  assert.equal(failed.error, 'type');
  assert.deepStrictEqual(failed.snapshot, start.snapshot);
  assert.deepStrictEqual(failed.intents, []);
  assert(failed.trace.some(t => t.kind === 'cancel'));
  assert(reset.trace.some(t => t.kind === 'drop' && t.actor === 2));
  const { actors } = results.at(-1).snapshot;
  assert.deepStrictEqual(actors.map(a => a.incarnation), [0, 3]);
  assert.equal(actors[0].context.last, '東京');
  assert.equal(actors[1].pending[0].generation, 5);

  // Require every diagnostic, including ordering and nested pointers, not just failure.
  for (const [mutate, problems] of [
    [m => { m.states.active.on.RESET.stop = 'owned'; }, [['reference', '/machine/states/active/on/RESET/stop']]],
    [m => { m.children.owned.states.done.entry.sendTo[0].event = 'OTHER'; },
      [['reference', '/machine/children/owned/states/done/entry/sendTo/0/event']]],
    [m => { m.events['bad/~'] = {}; m.events.x = { type: 'id' }; },
      [['shape', '/machine/events/bad~1~0'], ['shape', '/machine/events/x/type']]],
  ]) {
    const m = JSON.parse(JSON.stringify(family)); // Independent copies of the two child sources.
    mutate(m);
    for (const result of [await compile(m, bindings), await native.compile(m, bindings)]) {
      assert.equal(result.ok, false);
      assert(!Object.hasOwn(result, 'definition'));
      assert.deepStrictEqual(result.diagnostics.map(d => [d.code, d.path]), problems);
    }
  }
});

// The local journal has no production bridge endpoint. Drive the test-only Lean
// adapter with the same causes, including a failure between the cut and reset.
const options = { timeline: 'audit', machine: family, bindings, input: {} };
const actor = await createActor(options);
const from = actor.at(0);
const causes = [deliver(2, event('FAIL')), event('RESET'), advance(5), advance(4)]
  .map(recorded => ({ timeline: options.timeline, recorded }));
const entries = causes.map(cause => actor.record(cause));
const suffix = actor.replay({ from });
assert.deepStrictEqual(suffix.entries, entries);
assert.deepStrictEqual(entries.map(e => e.revision), [0, 1, 2, 2]);
const commands = [{ op: 'create', arg: options }, ...causes.map(arg => ({ op: 'record', arg })),
  { op: 'replay', arg: { from } }, { op: 'export' }];
const proc = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
  cwd: import.meta.dir + '/..', input: JSON.stringify([commands]), encoding: 'utf8', timeout: 30_000,
});
if (proc.error) throw proc.error;
assert.equal(proc.status, 0, proc.stderr);
const expected = [{ timeline: options.timeline, sandbox: false }, ...entries, suffix, await actor.export()];
assert.deepStrictEqual(JSON.parse(proc.stdout), expected.map(ok => ({ ok })));
console.log(`Audit: 5 generated charts, 3 rejects, ${decisions} native decisions, ${commands.length} journal operations passed`);
