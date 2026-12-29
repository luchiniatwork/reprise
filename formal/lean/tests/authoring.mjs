// Lean-only. The authoring process produces data, never a decision.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withReprise } from '../client.mjs';
import { cedar, parser } from '../cedar/author.mjs';
import { author } from '../cedar/machine.mjs';
import { canonical } from '../../../src/compiler/data.ts';
import { compile as portable } from '../../../src/compiler.ts';
import awards from '../../../examples/awards.cedar.json';
import medals from '../../../examples/medals.machine.json';
import stockroom from '../../../examples/stockroom.machine.json';
import legacy from '../../../tests/cases/value-operations.case.json';

const root = import.meta.dir + '/..';
const command = (type, fields = {}) => ({ kind: 'event', event: { type, ...fields } });
const expr = (cedar, bind = {}) => ({ cedar, bind });
const example = (action, context = { n: 1 }, contextSchema = { n: 'integer' }) => ({
  format: 'statechart/1', id: 'Author', version: '1', initial: 'ready', events: { GO: {} },
  context, contextSchema, states: { ready: { on: { GO: action } } },
});
const base = '/machine/states/ready/on/GO';
const reverse = value => Array.isArray(value) ? value.map(reverse) : !value || typeof value !== 'object' ? value :
  Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)]));

assert.equal(parser, '@cedar-policy/cedar-wasm@4.16.0');
assert.deepEqual(cedar('9007199254740991 // trailing comment'), { Value: Number.MAX_SAFE_INTEGER });
assert.deepEqual(cedar('"true }; //"'), { Value: 'true }; //' });
for (const source of ['', 'context.', 'true }; //', 'true } unless { false', 'true } when { true',
  'true }; permit(principal,action,resource) when { true', '"' + 'é'.repeat(2048) + '"']) {
  assert.throws(() => cedar(source), e => e.diagnostics[0].code === 'shape');
}
for (const source of ['9007199254740992', '-9223372036854775808', 'if true then 0 else 9007199254740993']) {
  assert.throws(() => cedar(source), e => e.diagnostics[0].code === 'type');
}

const artifact = await withReprise(async api => {
  async function build(source, bindings) {
    const result = await author(api, source, bindings);
    assert.ok(result.ok, JSON.stringify(result.diagnostics));
    return result;
  }
  async function reject(source, code, path, bindings) {
    const result = await author(api, source, bindings);
    assert.deepEqual(Object.keys(result).sort(), ['diagnostics', 'ok']);
    assert.equal(result.ok, false);
    const d = result.diagnostics.find(d => d.code === code && d.path === path);
    assert.ok(d, JSON.stringify(result.diagnostics));
    return d;
  }
  async function run(source, event = command('GO'), expected = 'accepted') {
    const { definition } = await build(source);
    const start = await api.initialize(definition, {});
    assert.equal(start.outcome, 'accepted');
    const turn = await api.step(definition, start.snapshot, event);
    assert.equal(turn.outcome, expected);
    if (expected === 'failed') {
      assert.equal(turn.error, 'type');
      assert.deepEqual(turn.intents, []);
      assert.deepEqual(turn.snapshot, start.snapshot);
      assert.deepEqual(turn.projection, start.projection);
    }
    return turn;
  }

  const built = await build(awards);
  assert.deepEqual(built, await build(reverse(awards)));
  assert.equal(built.definition.fingerprint, 'sha256:c694514a444dc77429f4162f1e296a7688b97cb4e9141e20f64217abc452b264');
  assert.equal(awards.selectors.selected.body.est, undefined);
  assert.equal(built.machine.selectors.selected.body.parser, parser);
  assert(!canonical(built.definition.graph).includes('"cedar"'));
  assert.deepEqual(await api.compile(JSON.parse(canonical(built.machine))), { ok: true, definition: built.definition });
  assert.equal((await api.compile(awards)).ok, false); // no runtime text parsing
  const edited = structuredClone(awards);
  edited.selectors.points.body.cedar += ' ';
  const spaced = await build(edited);
  assert.deepEqual(spaced.definition.graph, built.definition.graph);
  assert.notEqual(spaced.definition.fingerprint, built.definition.fingerprint);
  const badPin = structuredClone(built.machine);
  badPin.selectors.points.body.parser = 'other';
  const mismatch = await api.compile(badPin);
  assert.equal(mismatch.diagnostics[0].path, '/machine/selectors/points/body/parser');
  await reject(built.machine, 'unsupported', '/machine/selectors/points/body/parser');
  const direct = example({ guard: expr('true'), assign: { n: expr('2') } });
  assert.equal((await portable((await build(direct)).machine)).ok, false);
  assert.equal((await run(awards, command('COUNT', { minimum: 2 }))).projection.view.total, 16);
  await run(awards, command('COUNT', { minimum: 9 }), 'denied');

  const broken = example([{ guard: false, deny: true }, { guard: expr('"é" ==\n)'), deny: true }]);
  const parent = example({ deny: true });
  parent.children = { child: broken };
  const d = await reject(parent, 'shape', `/machine/children/child/states/ready/on/GO/1/guard/cedar`);
  assert.deepEqual([d.start, d.end], [8, 9]); // UTF-8, no synthetic wrapper bytes
  parent.children.child = direct;
  const child = await build(parent);
  assert.equal(child.definition.children.child.fingerprint, (await build(direct)).definition.fingerprint);
  const guard = g => example({ guard: g, deny: true });
  for (const source of ['principal == resource', 'context in [1]']) {
    await reject(guard(expr(source)), 'shape', `${base}/guard/cedar`);
  }
  for (const source of ['1', 'context.missing', '{ k: true }']) {
    await reject(guard(expr(source)), 'type', `${base}/guard/cedar`);
  }
  await reject(guard({ not: expr('true') }), 'unsupported', `${base}/guard/not/cedar`);
  await reject(guard(expr('true', { item: '$context.n' })), 'shape', `${base}/guard/bind/item`);
  const wildcard = guard(expr('context.x > 0', { x: '$event.x' }));
  wildcard.events = { A: { x: 'integer' }, B: { x: 'integer?' } };
  wildcard.states.ready.on = { '*': wildcard.states.ready.on.GO };
  await reject(wildcard, 'reference', '/machine/states/ready/on/*/guard/bind/x');
  const unbound = structuredClone(awards);
  unbound.selectors.selected.body.cedar = 'context.item > context.unknown';
  await reject(unbound, 'type', '/machine/selectors/selected/body/cedar');
  const worker = example({ deny: true });
  const bindings = { format: 'bindings/1', workers: { 'count@1': {
    request: {}, result: { n: 'integer' }, error: { n: 'integer' }, receipt: {},
  } } };
  worker.recovery = { policies: { work: { mode: 'boundary', reason: 'final' } } };
  const done = { target: 'end', assign: { n: expr('context.n + 1', { n: '$result.n' }) } };
  worker.states.end = { type: 'final' };
  worker.states.ready.invoke = { id: 'work', src: 'count@1', input: {}, onDone: done, onError: { target: 'end' } };
  const { definition: w } = await build(worker, bindings);
  const init = await api.initialize(w, {});
  const result = await api.step(w, init.snapshot, { kind: 'done', id: 'work', generation: 1, result: { n: 7 }, receipt: {} });
  assert.equal(result.snapshot.actors[0].context.n, 8);
  done.assign.n.bind.n = '$error.n';
  await reject(worker, 'reference', '/machine/states/ready/invoke/onDone/assign/n/bind/n', bindings);

  // Compare against an independently written named EST for both decisions
  // and errors. A Cedar error in a nullable destination is never legacy null.
  const plus = expr('if context has x then context.x + 1 else 7', { x: '$context.n' });
  const ctx = { Var: 'context' };
  const body = { 'if-then-else': { if: { has: { left: ctx, attr: 'x' } },
    then: { '+': { left: { '.': { left: ctx, attr: 'x' } }, right: { Value: 1 } } }, else: { Value: 7 } } };
  for (const n of [null, -2, 0, Number.MAX_SAFE_INTEGER]) {
    const plain = example({ assign: { n: plus } }, { n }, { n: 'integer?' });
    const named = example({ assign: { n: { selector: 'inc' } } }, { n }, { n: 'integer?' });
    named.selectors = { inc: { op: 'value', bind: plus.bind, body } };
    const outcome = n === Number.MAX_SAFE_INTEGER ? 'failed' : 'accepted';
    const a = await run(plain, command('GO'), outcome);
    const b = await run(named, command('GO'), outcome);
    assert.equal(a.snapshot.actors[0].context.n, n === null ? 7 : outcome === 'failed' ? n : n + 1);
    const evidence = t => ({ ...t, snapshot: { ...t.snapshot, fingerprint: '',
      actors: t.snapshot.actors.map(actor => ({ ...actor, fingerprint: '' })) } });
    assert.deepEqual(evidence(a), evidence(b));
  }
  await reject(example({ assign: { n: expr('context.x', plus.bind) } }, { n: null }, { n: 'integer?' }),
    'type', `${base}/assign/n/cedar`);
  const overflow = '9007199254740991 * 2048 > 0';
  const fault = await run(example([{ guard: expr(overflow), deny: true }, { assign: { n: 8 } }]), command('GO'), 'failed');
  assert.deepEqual(fault.trace, []);
  const add = expr('context.n + 1', { n: '$context.n' });
  const set = value => ({ op: 'set', at: { root: 'n' }, value });
  const ordered = example({ assign: { n: add, old: add }, mutate: [set(add), set(add)] },
    { n: 1, old: 0 }, { n: 'integer', old: 'integer' });
  assert.deepEqual((await run(ordered)).snapshot.actors[0].context, { n: 4, old: 2 });
  const writes = ordered.states.ready.on.GO.mutate;
  writes[1] = set(expr('9007199254740991 + 1'));
  await run(ordered, command('GO'), 'failed');
  writes[1] = set(expr('false'));
  await reject(ordered, 'type', `${base}/mutate/1/value/cedar`);
  ordered.contextSchema.n = { type: 'integer', mutations: [] };
  delete ordered.states.ready.on.GO.assign;
  await reject(ordered, 'type', `${base}/mutate/0/at`);
  const protectedInsert = structuredClone(awards);
  protectedInsert.contextSchema.history = { type: '@History', mutations: ['move'] };
  await reject(protectedInsert, 'type', '/machine/states/ready/on/COUNT/0/mutate/1/at');
  const refined = structuredClone(awards);
  refined.schemas.Score.max = 15;
  await run(refined, command('COUNT', { minimum: 2 }), 'failed');
  const insert = refined.states.ready.on.COUNT[0].mutate[1];
  insert.value = expr('true');
  await reject(refined, 'type', '/machine/states/ready/on/COUNT/0/mutate/1/value/cedar');
  const charged = set(expr('1', { ids: { asSet: '$context.xs' } }));
  const costly = example({ mutate: Array(64).fill(charged) }, { n: 0, xs: [] }, { n: 'integer', xs: 'integers' });
  await reject(costly, 'shape', `${base}/mutate/62/value/bind/ids`);
  costly.states.ready.on.GO.mutate.length = 62;
  await run(costly);
  const deep = guard(expr('context.ok', { ok: '$selectors.s7' }));
  deep.selectors = { s0: { op: 'value', body: { cedar: 'true' } } };
  for (let i = 1; i <= 7; i++) deep.selectors['s' + i] = { op: 'value', body: { cedar: 'context.x' },
    bind: { x: '$selectors.s' + (i - 1) } };
  await reject(deep, 'shape', '/machine/selectors/s1/bind/x');
  const nested = example({ mutate: [set(expr('context.a + 2', { a: '$selectors.fromRow' }))] });
  nested.context.row = { a: 6 };
  nested.contextSchema.row = '@Row';
  nested.schemas = { Row: { type: 'record', fields: { a: 'integer' } } };
  nested.selectors = { fromRow: { op: 'read', from: '$context.row', path: [{ field: 'a' }] } };
  assert.equal((await run(nested)).snapshot.actors[0].context.n, 8);
  const lifecycle = example({ target: 'end' });
  lifecycle.states.ready.entry = { assign: { n: add } };
  lifecycle.states.ready.exit = { mutate: [set(add)] };
  lifecycle.states.end = { after: [{ delay: 1, guard: expr('context.n == 3', add.bind), mutate: [set(add)] }] };
  const { definition: timer } = await build(lifecycle);
  const start = await api.initialize(timer, {});
  const go = await api.step(timer, start.snapshot, command('GO'));
  const tick = await api.step(timer, go.snapshot, { kind: 'advance', to: 1 });
  assert.equal(tick.snapshot.actors[0].context.n, 4);
  const opaque = example({ assign: { data: { literal: { cedar: 'bad syntax!' } } } },
    { data: { cedar: 'true }; //' } }, { data: '@Data' });
  opaque.schemas = { Data: { type: 'record', fields: { cedar: 'string' } } };
  assert.equal((await run(opaque)).snapshot.actors[0].context.data.cedar, 'bad syntax!');
  return built.machine;
});

// Text attribution requires fresh parsing. A supplied source/EST pair is not
// evidence, even when the replacement is independently well typed.
const dir = mkdtempSync(join(tmpdir(), 'reprise-author-'));
try {
  const file = join(dir, 'machine.json');
  const cli = (...args) => spawnSync(process.execPath, ['cedar/machine.mjs', ...args], { cwd: root, encoding: 'utf8' });
  const input = '../../examples/awards.cedar.json';
  const built = cli(input);
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout, canonical(artifact) + '\n');
  writeFileSync(file, JSON.stringify(reverse(artifact)));
  assert.equal(cli('--check', input, file).status, 0);
  const stale = structuredClone(artifact);
  stale.states.ready.on.COUNT[0].guard.est = { Value: false };
  writeFileSync(file, JSON.stringify(stale));
  assert.notEqual(cli('--check', input, file).status, 0);
  for (const text of ['{"a":1,"\\u0061":1}', '{"x":1.00000000000000001}',
    JSON.stringify(example({ guard: expr('true }; //'), deny: true }))]) {
    writeFileSync(file, text);
    const bad = cli(file);
    assert.notEqual(bad.status, 0);
    assert.equal(bad.stdout, '');
  }
} finally { rmSync(dir, { recursive: true }); }

// A fresh Lean process receives only JSON. No Wasm or JS parser on restore.
function journal(commands) {
  const p = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
    cwd: root, input: JSON.stringify([commands]), encoding: 'utf8',
  });
  assert.equal(p.status, 0, p.stderr || p.stdout);
  return JSON.parse(p.stdout);
}
function archive(machine, events) {
  const ops = [{ op: 'create', arg: { machine, timeline: 'frozen', input: {} } },
    ...events.map(arg => ({ op: 'send', arg })), { op: 'export' }];
  const results = journal(ops);
  for (const result of results) assert.ok('ok' in result, JSON.stringify(result));
  return results.at(-1).ok;
}
// Whole canonical archive digests recorded with M3 c58d3a9 before editing.
for (const [machine, events, digest] of [
  [legacy.machine.inline, legacy.turns.slice(1).map(t => t.input.event), '87ac2c1b9a64d6b9b1ae57e6a94ea595f1fca7440d433dc9ddb7c89010d3535a'],
  [medals, [{ type: 'COUNT', minimum: 2 }], '1ce280b92d691d3ef2f28036f47d111e2396a151d0e6ac28b5e7d608684c9be2'],
  [stockroom, [], '587cf4d71b08a1a613121db59310053b3cd705a4cd905cecd73964ea66b10cf3'],
]) {
  const saved = archive(machine, events);
  assert.equal(createHash('sha256').update(canonical(saved)).digest('hex'), digest);
  const [restored, replay, exported] = journal([{ op: 'import', arg: saved }, { op: 'replay' }, { op: 'export' }]);
  assert.ok(restored.ok && replay.ok);
  assert.deepEqual(exported.ok, saved);
}
const saved = archive(artifact, [{ type: 'COUNT', minimum: 2 }, { type: 'COUNT', minimum: 3 }]);
const [, replay, , branch, original] = journal([{ op: 'import', arg: saved }, { op: 'replay' },
  { op: 'fork', arg: 0, extra: 'other' }, { op: 'send', id: 'other', arg: { type: 'COUNT', minimum: 3 } }, { op: 'export' }]);
assert.ok(replay.ok);
assert.deepEqual(branch.ok.decision.snapshot.actors[0].context.history, [12]);
assert.deepEqual(original.ok, saved);
assert.deepEqual(saved.entries.at(-1).decision.snapshot.actors[0].context.history, [16, 28]);
for (const change of [a => { a.machine.selectors.points.body.cedar += ' '; },
  a => { a.machine.states.ready.on.COUNT[0].guard.est = { Value: false }; },
  a => { a.definition.graph.transitions[0].guard.selector[0].body = { Value: false }; }]) {
  const altered = structuredClone(saved);
  change(altered);
  assert.match(journal([{ op: 'import', arg: altered }])[0].error, /Compiled artifact or profile mismatch/);
}
console.log('Cedar authoring: parser, provenance, typed plans, charged writes, rollback and exact archive compatibility passed');
