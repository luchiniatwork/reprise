// Run with Bun after lake build. Test-only: TS is the independent oracle, not a Lean dependency.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createActor, importJournal, Divergence } from '../../../src/runtime.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { readCases, readSource } from '../../../tests/case-files.mjs';
import { bookingHistory, orderHistory, proofHistory } from '../../../examples/histories.ts';
import workers from '../../../tests/cases/tree-workers.case.json';
import clock from '../../../tests/cases/tree-clock.case.json';
import budget from '../../../tests/cases/tree-budget.case.json';
import booking from '../../../tests/cases/booking-admission.case.json';

const copy = value => JSON.parse(JSON.stringify(value));
const command = (op, arg, extra, id) => ({ op, arg, extra, id });
const programs = [];
const add = (label, ops) => programs.push({ label, ops: copy(ops) });
const send = (type, fields, id) => command('send', { type, ...fields }, undefined, id);
const fork = (revision, fresh, id) => command('fork', revision, fresh, id);
const replay = (arg, id) => command('replay', arg, undefined, id);
const archive = id => command('export', undefined, undefined, id);
const at = (revision, id) => command('at', revision, undefined, id);
const pending = (rev, outcome, id) => command('pending', rev, outcome, id);
const advance = (tick, id) => command('advance', tick, undefined, id);
const sample = (type, fields) => ({ recorded: { kind: 'event', event: { type, ...fields } } });
const search = (samples, options) => command('explore',
  { samples, maxDepth: 3, maxSteps: 80, maxStates: 30, ...options });

// Supply the current interpreter's own captures, never the other implementation's outputs.
function portable(actor, recorded) {
  const cause = { timeline: actor.timeline, recorded };
  const envelope = recorded.kind === 'deliver' ? recorded.recorded : recorded;
  const address = recorded.kind === 'deliver' ? recorded.actor : 0;
  if (['done', 'error', 'unknown'].includes(envelope.kind)) {
    cause.worker = { src: 'missing@1', request: {} };
    for (const { decision } of actor.inspect().entries) for (const intent of decision.intents) {
      if (intent.kind === 'invoke' && intent.actor === address && intent.id === envelope.id
        && intent.generation === envelope.generation) cause.worker = { src: intent.src, request: intent.request };
    }
  }
  return actor.record(cause);
}

async function oracle(ops) {
  const actors = new Map(), log = [], results = [];
  function install(name, a) {
    actors.set(name, a);
    return { timeline: a.timeline, sandbox: a.sandbox };
  }
  async function run({ op, arg, extra, id = 'root' }) {
    const a = actors.get(id);
    switch (op) {
      case 'create': return install(id, await createActor(arg));
      case 'import': return install(id, await importJournal(arg));
      case 'log': return copy(log);
      case 'fork': return install(extra, a.fork(arg, extra));
      case 'pending': return a.resolve(a.at(arg).pending[0], extra);
      case 'portable': return portable(a, arg);
      case 'observe': {
        const late = p => log.push(['late', p.revision]);
        const first = p => {
          const size = a.inspect().entries.length;
          let msg = 'unexpected write';
          try { a.send({ type: 'CONFIRM' }); } catch (e) { msg = e.message; }
          a.replay();
          a.fork(p.revision, `observed/${p.revision}`);
          log.push(['first', p, size, msg, true]);
          off();
          a.subscribe(late);
          throw new Error('observer failed');
        };
        a.subscribe(first);
        a.subscribe(first);
        const off = a.subscribe(p => log.push(['second', p]));
        return null;
      }
      default: return a[op](arg, extra);
    }
  }
  for (const cmd of ops) {
    try { results.push({ ok: await run(cmd) }); }
    catch (e) {
      if (e instanceof Divergence) {
        const { position, cause, path, recorded, computed } = e;
        results.push({ divergence: copy({ position, cause, path, recorded, computed }) });
      } else results.push({ error: e.message });
    }
  }
  return results;
}

let turns = 0;
for (const { path, fixture } of readCases()) {
  if (!fixture.turns) continue;
  const options = { timeline: path, machine: readSource(fixture.machine), input: fixture.turns[0].input,
    bindings: fixture.bindings && readSource(fixture.bindings) };
  const ops = [command('create', options), ...fixture.turns.slice(1).map(t => command('portable', t.input))];
  const saved = (await oracle(copy([...ops, archive()]))).at(-1).ok;
  assert.equal(saved.entries.length, fixture.turns.length, path);
  turns += saved.entries.length;
  add(path, [...ops, command('inspect'), replay(), archive(), command('import', saved), replay(), archive()]);
}
assert(turns > 0);

const book = await bookingHistory(), order = await orderHistory(), proof = await proofHistory();
const saved = await book.export();
const options = { timeline: book.timeline, machine: saved.machine, bindings: saved.bindings, input: saved.entries[0].cause.input };
const create = command('create', options);
const a1 = send('RESERVE', { seatId: 'A1' });
const success = { kind: 'done', result: { reservationId: 'R7' }, receipt: { reservationId: 'R7' } };
const notice = messageId => ({ kind: 'done', result: {}, receipt: { messageId } });
const history = [create, a1, pending(1, success), send('CONFIRM'), pending(3, notice('M8'))];
const intervals = [];
for (let from = 0; from <= 4; from++) for (let to = from; to <= 4; to++) {
  intervals.push(replay({ from: book.at(from), to }));
}
add('M8', [...history, ...intervals, archive()]);
add('M9', [...history.slice(0, -1), pending(3, notice('M9')), archive()]);
for (const [name, actor, events] of [
  ['Order', order, [send('PAYMENT_RECEIVED'), send('DISPATCHED')]],
  ['Proof', proof, [advance(5), send('REVIEW', { approved: false }), send('REVIEW', { approved: true })]],
]) {
  const { machine, bindings, entries } = actor.inspect();
  const create = command('create', { machine, bindings, timeline: actor.timeline, input: entries[0].cause.input });
  add(name, [create, ...events, archive(), command('import', await actor.export()),
    replay({ from: actor.at(1) }), command('getSnapshot'), archive()]);
  if (name === 'Order') add('Order history BFS', [create,
    search(['PAYMENT_RECEIVED', 'DISPATCHED', 'CANCEL'].map(type => sample(type))), at(0)]);
}

const old = book.at(1).pending[0];
const fresh = { ...old, timeline: 'A2', request: { ...old.request, seatId: 'A2' } };
add('forks', [...history, fork(0, 'A2'), send('RESERVE', { seatId: 'A2' }, 'A2'), at(1, 'A2'),
  ...[old, { ...old, timeline: 'A2' }, { ...fresh, src: 'wrong' }, { ...fresh, generation: 2 }]
    .map(ref => command('resolve', ref, success, 'A2')),
  pending(1, success, 'A2'), fork(2, 'nested', 'A2'), send('CONFIRM', {}, 'nested'), at(3, 'nested'),
  pending(3, notice('other'), 'nested'), archive('nested'), replay({}, 'nested'),
  fork(0, 'before', 'nested'), fork(0, 'twice', 'before'), archive('twice'), archive('A2'),
  fork(1, 'boundary'), command('resolve', old, success, 'boundary'),
  pending(1, { kind: 'error', error: { code: 'REFUSED' } }, 'boundary'), archive('boundary'), archive()]);
// Re-open an independent TS branch in Lean. Resume from a fork-boundary
// reference, then fork again before both boundaries to trim the discarded future.
const branch = book.fork(1, 'fresh');
branch.resolve(old, success);
branch.resolve(branch.at(1).pending[0], success);
const nested = branch.fork(2, 'nested');
nested.send({ type: 'CONFIRM' });
add('restore branch', [command('import', await nested.export()), replay({ from: nested.at(1) }),
  pending(3, notice('resumed')), replay(), fork(0, 'before'), archive('before'), archive()]);
add('bad forks', [...history, fork(1, 'fork'), fork(0, 'deep', 'fork'), fork(0, 'deep'),
  fork(0, book.timeline, 'deep'), fork(0, 'fork', 'deep'), fork(0, ''), fork(5, 'future'),
  replay({ from: book.fork(1, 'foreign').at(1) }), archive()]);
add('listeners', [create, command('observe'), send('CONFIRM'), a1, send('CONFIRM'), pending(1, success),
  pending(1, success), send('CONFIRM'), fork(1, 'silent'), pending(1, success, 'silent'), replay(),
  command('log'), command('getSnapshot'), archive()]);

const record = (recorded, rest) => command('record', { timeline: options.timeline, recorded, ...rest });
const done = booking.turns[2].input;
const worker = { src: old.src, request: old.request };
const unknown = { kind: 'unknown' };
add('refusals', [create, a1, command('send', done), advance(-1), pending(1, unknown),
  pending(1, { ...success, receipt: {} }), record(done), record(done, { worker: null }),
  record(done, { worker: { ...worker, request: null } }), record(done, { worker: { ...worker, extra: true } }),
  record(done, { timeline: 'elsewhere' }), record({ kind: 'advance', to: 0 }, { worker }),
  record({ kind: 'event', event: {} }, { worker }), record({ kind: 'event', extra: true }),
  record({ kind: 'deliver', actor: 'bad', recorded: done }, { worker }),
  record({ kind: 'deliver', actor: 0, recorded: done }, { worker }), pending(1, success),
  pending(1, success), at(1), at(2), replay({ from: book.at(1) }), replay({ to: 2 }), replay(), archive()]);
add('data', [create, command('send', { type: 'nonexistent', '😀': 1, '￿': ['\u0000'] }),
  command('send', { type: 'RESERVE', value: 1.5 }), advance(2 ** 53), a1, archive()]);
add('unsupported', [create, command('record', null), command('record', {}), record({}, { extra: true }),
  record({}, { timeline: '' }), record(null), record([]), record({ kind: 'timer' }),
  record({ kind: 'deliver', actor: 1, recorded: { kind: 'advance', to: 0 } }),
  record({ kind: 'deliver' }), command('resolve', {}, unknown), command('resolve', old, { kind: 'event' }),
  command('resolve', old, { ...success, id: null }), command('resolve', old, { ...unknown, generation: 2 }),
  command('inspect'), a1, archive()]);
add('invalid initialization', [command('create', { ...options, input: {} }), command('getSnapshot'),
  a1, at(0), fork(0, 'bad'), search([]), replay(), archive()]);
add('invalid options', [command('create', { ...options, adapters: {} }),
  command('create', { ...options, timeline: '' }), command('create', { ...options, bindings: null })]);
add('bad intervals', [...history, ...[-1, 1.5, 5, '1', null].map(r => at(r)), replay(null),
  replay({ from: 2 }), replay({ skip: 2 }), replay({ to: 9 }), replay({ from: book.at(2), to: 1 }),
  replay({ from: { ...book.at(1), extra: null } }), archive()]);

const samples = [sample('RESERVE', { seatId: 'A1' }), sample('RESERVE', { seatId: 'A2' }), { recorded: done, worker }];
add('BFS limits', [create, search(samples), ...[{ maxSteps: 0 }, { maxDepth: 1 }, { maxStates: 1 },
  { maxSteps: 1 }, { maxDepth: 0 }].map(opts => search(samples, opts)), search([], { maxDepth: 0 }), archive()]);
add('bad searches', [create, ...[{ maxSteps: -1 }, { maxDepth: 1.5 }, { maxStates: 0 }, { maxSteps: 2 ** 53 },
  { maxSteps: '1' }, { samples: [{ ...samples[0], timeline: 'old' }] }, { extra: true },
  { samples: [{ recorded: { kind: 'timer' } }] }].map(opts => search(samples, opts)), archive()]);
add('clock BFS', [command('create', { timeline: 'time', machine: clock.machine.inline, input: {} }),
  search([...[4, 5, 0].map(to => ({ recorded: { kind: 'advance', to } })), sample('BUY')]),
  advance(0), advance(5), send('BUY'), advance(4), replay(), archive()]);

const pulse = { timeline: 'budget', machine: budget.machine.inline, input: {} };
const previous = await createActor(pulse);
previous.advance(50);
add('trailing failure', [command('create', pulse), advance(50), advance(101), replay({ from: previous.at(1) }),
  replay({ to: 1 }), archive()]);

const regions = ['left', 'right'];
const both = { format: 'statechart/1', id: 'Both', version: '1', initial: 'p',
  recovery: { policies: Object.fromEntries(regions.map(id => [id, { mode: 'boundary', reason: 'manual' }])) },
  states: { p: { type: 'parallel', regions, states: Object.fromEntries(regions.map(id => [id, {
    initial: 'busy', states: { busy: { invoke: { id, src: 'work@1', input: { key: id },
      onDone: { target: 'end' }, onError: { target: 'busy' } } }, end: {} },
  }])) } } };
const replies = regions.map((id, i) => ({
  recorded: { kind: 'done', id, generation: i + 1, result: {}, receipt: { ref: id } },
  worker: { src: 'work@1', request: { key: id } },
}));
add('parallel worker BFS', [command('create', { timeline: 'parallel', machine: both, input: {},
  bindings: workers.bindings.inline }), search(replies), search([...replies].reverse()), archive()]);

const timed = { timeline: 'tree', machine: copy(workers.machine.inline), bindings: workers.bindings.inline, input: {} };
timed.machine.states.run.after = [{ delay: 5, target: 'run' }];
const tree = await createActor(timed);
tree.advance(1);
tree.send({ type: 'RESET' });
const initial = tree.at(2);
const ref = initial.pending[0];
const childDone = { kind: 'done', result: {}, receipt: { ref: 'manual' } };
add('tree', [command('create', timed), advance(1), send('RESET'), replay({ from: initial }),
  fork(2, 'branch'), at(2, 'branch'), command('resolve', ref, childDone, 'branch'),
  advance(5, 'branch'), advance(6, 'branch'), at(4, 'branch'),
  ...[{ actor: 2 }, { generation: 2 }, { id: 'old' }].map(change => command('resolve',
    { ...ref, timeline: 'branch', generation: 3, actor: 3, ...change }, childDone, 'branch')),
  pending(4, unknown, 'branch'), pending(4, childDone, 'branch'), advance(20, 'branch'), replay({}, 'branch'),
  archive('branch'), archive()]);

const treeSaved = await tree.export();
const edits = [s => s.mail.push({ kind: 'finish', actor: 1 }), s => s.actors[0].queue.push({ kind: 'raise', event: 'X' }),
  s => s.actors[1].incarnation = 0, s => s.actors[1].slot = 'other', s => s.actors[1].parent = 1,
  s => s.actors[1].fingerprint = s.fingerprint, s => s.actors[1].pending[0].request.key = 'Z',
  s => s.actors[1].history.busy = ['done'], s => s.timers[0].deadline = 0, s => s.timers[0].occurrence = 9,
  s => s.timers = [], s => s.occurrence = 0, s => s.generation = 100, s => s.time = -1];
const badPoints = [];
for (const edit of edits) {
  const from = tree.at(0);
  edit(from.decision.snapshot);
  badPoints.push(replay({ from }));
}
add('corrupt checkpoints', [command('import', treeSaved), ...badPoints, archive()]);
function corrupt(source, changes) {
  return changes.map(change => {
    const a = copy(source);
    change(a);
    return command('import', a);
  });
}
// New history keys follow deepest-first exit order. A later turn canonicalizes
// the existing keys, even when the same composite nodes exit again.
const reentry = await createActor({ timeline: 'nested-history', input: {}, machine: {
  format: 'statechart/1', id: 'Nested', version: '1', initial: 'a', events: { GO: {} },
  states: { a: { initial: 'b', states: { b: { initial: 'c', states: { c: {} } } }, on: { GO: { target: 'a' } } } },
} });
reentry.send({ type: 'GO' });
reentry.send({ type: 'GO' });
const nestedSaved = await reentry.export();
add('missing nested history', [command('import', nestedSaved), ...[1, 2].map(revision => {
  const from = reentry.at(revision);
  from.decision.snapshot.actors[0].history = {};
  return replay({ from });
})]);
add('corrupt archives', [
  ...corrupt(nestedSaved, [1, 2].map(p => a => { a.entries[p].decision.snapshot.actors[0].history = {}; })),
  ...corrupt(treeSaved, [...edits.map(edit => a => edit(a.entries[0].decision.snapshot)),
    a => a.definition.children.job.graph.nodes = [], a => a.machine.children.job.version = '10',
    a => a.definition.children.job.fingerprint = a.definition.fingerprint,
    a => a.definition.children.job.bindings.workers['work@1'].result.z = 'string']),
  ...corrupt(saved, [a => a.format = 'reprise-local/2', a => a.machine.format = 'statechart/2',
    a => a.definition.profile = 'reprise-core/2', a => a.bindings.workers['inventory.reserve@1'].receipt = {},
    a => a.definition.graph.transitions[0].target = 'draft', a => a.definition.recovery.order.reverse(),
    a => a.entries.splice(2, 1), a => a.entries.pop(), a => { a.entries.pop(); a.causes.pop(); },
    a => a.entries[1].cause = null, a => a.entries[2].cause = { redacted: true },
    a => a.entries[2].cause.recorded = { kind: 'migrate' }, a => a.entries[0].decision.snapshot = null,
    a => a.entries[0].timeline = 'changed', a => a.lineage.push({ timeline: 'new', after: 4 }),
    a => a.lineage[0].after = 0, a => a.lineage.push({ timeline: book.timeline, after: 1 }),
    a => a.lineage = [], a => a.lineage.push({ timeline: 'too-late', after: 5 }),
    a => a.entries[0]['extra~/'] = null, a => delete a.causes, a => a.seal = 'edited',
    a => a.causes[2] = null, a => a.causes[3] = 'changed', a => a.entries[2].decision = {},
    a => a.entries[0].decision.snapshot = {}, a => a.entries[0].decision.snapshot.actors[0] = {},
    a => a.entries[1].decision.snapshot.actors[0].pending[0] = {}, a => a.entries[1].decision.intents[0] = {},
    a => a.entries[1].decision.trace[0] = {}, a => a.entries[1].decision.projection = {},
    a => delete a.entries[2].decision.snapshot.time,
    a => a.entries[4].cause.recorded.receipt.messageId = 'M9',
    ...[a => a.entries[1].decision.snapshot.generation = 8, a => a.entries[1].decision.intents[0].request.seatId = 'Z',
      a => a.entries[3].decision.trace.reverse(), a => a.entries[1].cause.recorded.event.seatId = 'A2',
      a => a.entries[2].cause.recorded.receipt.reservationId = 'edited', a => a.entries[0].cause.input.customerId = 'X']
      .map(edit => a => { edit(a); a.entries[4].decision.snapshot.actors[0].status = 'bad'; })]),
  ...corrupt(await (await createActor({ ...options, input: {} })).export(),
    [a => a.lineage.push({ timeline: 'bad', after: 0 })]),
]);

function fingerprint(value) {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}
async function checkArchive(data) {
  const { seal, entries, causes, ...header } = data;
  assert.deepStrictEqual(causes, entries.map(e => fingerprint(e.cause)));
  assert.equal(seal, fingerprint({ ...header, causes }));
  const restored = await importJournal(copy(data));
  assert.deepStrictEqual(restored.replay().entries, entries);
  assert.equal(canonical(await restored.export()), canonical(data));
}

// Diagnostic prose is outside the compiler parity contract.
function normalized(result) {
  if (!result.error?.startsWith('Invalid definition: ')) return result;
  return { diagnostics: JSON.parse(result.error.slice('Invalid definition: '.length))
    .map(({ code, path }) => ({ code, path })) };
}

const run = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
  input: JSON.stringify(programs.map(p => p.ops)), cwd: `${import.meta.dir}/..`,
  stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
});
if (run.error) throw run.error;
assert.equal(run.status, 0, run.signal ?? 'Runtime.lean failed');
const lines = run.stdout.trimEnd().split('\n');
assert.equal(lines.length, programs.length);
let operations = 0, exportsChecked = 0, divergences = 0;
let m8;
for (const [idx, { label, ops }] of programs.entries()) {
  const actual = JSON.parse(lines[idx]);
  const expected = await oracle(ops);
  assert.equal(actual.length, ops.length, label);
  for (const [i, cmd] of ops.entries()) {
    const context = `${label} #${i}: ${cmd.op}`;
    assert.deepStrictEqual(normalized(actual[i]), normalized(expected[i]), context);
    operations++;
    if (actual[i].divergence) divergences++;
    if (cmd.op === 'export') {
      await checkArchive(actual[i].ok);
      exportsChecked++;
    }
    if (label.startsWith('tests/') || ['M8', 'M9', 'listeners', 'forks', 'tree',
      'trailing failure', 'parallel worker BFS', 'restore branch'].includes(label)) {
      assert('ok' in actual[i], context);
    }
    if (label === 'corrupt archives') assert(!('ok' in actual[i]), context);
  }
  if (label === 'M8') {
    m8 = actual.at(-1).ok;
    assert.deepStrictEqual(m8, saved);
  }
  if (label === 'M9') {
    const m9 = actual.at(-1).ok;
    assert.deepStrictEqual(m9.entries[4].decision, m8.entries[4].decision);
    assert.equal(m9.entries[4].cause.recorded.receipt.messageId, 'M9');
    assert.notEqual(m9.causes[4], m8.causes[4]);
    assert.notEqual(m9.seal, m8.seal);
  }
}
console.log('Runtime:', turns, 'portable turns,', operations, 'operations,', exportsChecked,
  'cross-checked archives,', divergences, 'divergences passed');
