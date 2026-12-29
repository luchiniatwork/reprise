// Authored expectations. Use only the native compiler, interpreter and journal.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import inventory from '../../../examples/inventory.machine.json';
import { withReprise } from '../client.mjs';

const copy = x => JSON.parse(JSON.stringify(x));
function reverse(x) {
  if (Array.isArray(x)) return x.map(reverse);
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, reverse(v)]));
  return x;
}
const event = (type, payload = {}) => ({ kind: 'event', event: { type, ...payload } });
const save = event('SAVE', { points: 19 });
const clear = event('CLEAR');
const restore = event('RESTORE');
const verify = event('VERIFY');
const context = decision => decision.snapshot.actors[0].context;
const noCatalog = data => assert.doesNotMatch(JSON.stringify(data), /Amber inlay|"catalogs"|"schemas"/);
const tiny = (schemas, type, value) => ({
  format: 'statechart/1', id: 'Case', version: '1', initial: 'ready', states: { ready: {} },
  schemas, contextSchema: { x: type }, context: { x: value },
});
const vector = (items, maxItems = 256) => ({ type: 'vector', items, maxItems });
const set = items => ({ type: 'set', items, maxItems: 32 });

await withReprise(async k => {
  async function compile(machine) {
    const r = await k.compile(machine);
    assert.ok(r.ok, JSON.stringify(r.diagnostics));
    return r.definition;
  }
  async function reject(machine, code, path) {
    const r = await k.compile(machine);
    assert.equal(r.ok, false, JSON.stringify(machine).slice(0, 200));
    assert.ok(!('definition' in r));
    assert.ok(r.diagnostics.some(d => d.code === code && d.path === path && d.message),
      `expected ${code} at ${path}; got ${JSON.stringify(r.diagnostics)}`);
  }
  async function invalid(change, code, path) {
    const m = copy(inventory);
    change(m);
    await reject(m, code, '/machine/' + path);
  }
  const d = await compile(inventory);
  assert.deepEqual(await compile(reverse(inventory)), d);
  assert.equal(d.profile, 'reprise-core/1');
  assert.deepEqual(d.context.players.p1.labels, ['guest', 'new']);
  assert.deepEqual(d.context.players.p1.rack, ['b', 'a']);
  assert.deepEqual(d.context.players.p2.badge, '$guest');
  assert.deepEqual(d.context.stacks, { 2: ['c', 'c'], 10: [] });
  assert.deepEqual(d.catalogs.tiles.value.a.labels, ['light', 'warm']);
  assert.deepEqual(d.public.view, { round: 'integer' });
  noCatalog(d.public);
  const different = copy(inventory);
  different.catalogs.tiles.value.a.labels.reverse();
  const changed = await compile(different);
  assert.deepEqual(d.catalogs, changed.catalogs);
  assert.notEqual(d.fingerprint, changed.fingerprint); // fingerprint the original arrays
  const init = await k.initialize(copy(d), {});
  assert.equal(init.outcome, 'accepted');
  assert.deepEqual(context(init), d.context);
  assert.deepEqual(init.projection.view, { round: 0 });
  noCatalog(init);
  assert.equal((await k.initialize(d, { players: {} })).outcome, 'invalid');
  const step = (prev, input) => k.step(reverse(d), reverse(prev.snapshot), input);
  const saved = await step(init, save);
  assert.equal(saved.outcome, 'accepted');
  assert.deepEqual(context(saved).saved, context(init).players);
  assert.equal(context(saved).bonus, 20);
  const cleared = await step(saved, clear);
  assert.deepEqual(context(cleared).players, {});
  assert.deepEqual(context(cleared).saved, context(init).players);
  assert.equal((await step(cleared, verify)).outcome, 'unhandled');
  const restored = await step(cleared, restore);
  assert.deepEqual(context(restored), context(saved));
  assert.equal((await step(restored, verify)).projection.status, 'done');
  for (const input of [restore, event('SAVE', { points: 20 }), event('SAVE', { points: -2 })]) {
    const failed = await step(init, input);
    assert.equal(failed.error, 'type');
    assert.equal(failed.outcome, 'failed');
    assert.deepEqual(failed.snapshot, init.snapshot);
    assert.deepEqual(failed.projection, init.projection);
    assert.deepEqual(failed.intents, []);
    assert.equal(failed.trace[0].kind, 'take');
  }
  const forged = copy(d);
  forged.graph.transitions.find(t => t.event === 'CLEAR').assign = [{ stacks: { literal: {} } }];
  assert.equal((await k.step(forged, init.snapshot, clear)).error, 'type');
  assert.equal((await k.step(changed, init.snapshot, save)).outcome, 'invalid');
  for (const edit of [
    c => c.players.p1.labels.reverse(), c => c.players.p1.labels.push('new'),
    c => delete c.players.p1.badge, c => c.players.p1.rack.push('absent'),
    c => c.stacks['02'] = [], c => c.bonus = 21, c => c.players = [], c => c.catalogs = {},
  ]) {
    const prior = copy(init);
    edit(context(prior));
    const refused = await step(prior, clear);
    assert.equal(refused.outcome, 'invalid');
    assert.equal(refused.projection, null);
    assert.deepEqual(refused.snapshot, prior.snapshot);
  }
  const badDefinition = copy(d);
  delete badDefinition.catalogs.tiles.value.a;
  await assert.rejects(k.initialize(badDefinition, {}), /context/);

  // Exercise the same table through a child with a distinct local fingerprint.
  const parent = {
    format: 'statechart/1', id: 'Parent', version: '1', initial: 'open', children: { slot: inventory },
    states: { open: { entry: { spawn: { child: 'slot', input: {} } } } },
  };
  const p = await compile(parent);
  const first = await k.initialize(p, {});
  const next = await k.step(p, first.snapshot, { kind: 'deliver', actor: 1, recorded: save });
  assert.equal(next.snapshot.actors[1].fingerprint, d.fingerprint);
  assert.deepEqual(next.snapshot.actors[1].context, context(saved));
  noCatalog(next);
  const absent = copy(parent);
  absent.catalogs = inventory.catalogs;
  absent.schemas = inventory.schemas;
  delete absent.children.slot.catalogs;
  await reject(absent, 'reference', '/machine/children/slot/schemas/Code/catalog');

  await invalid(m => delete m.context.players.p1.badge, 'type', 'context/players/p1/badge');
  await invalid(m => m.context.players.p1.extra = 1, 'type', 'context/players/p1/extra');
  await invalid(m => m.context.players.p1.rack = null, 'type', 'context/players/p1/rack');
  await invalid(m => m.context.players.p1.rack.push('a'), 'duplicate', 'context/players/p1/rack/2');
  await invalid(m => m.context.players.p1.labels.push('new'), 'duplicate', 'context/players/p1/labels/2');
  await invalid(m => m.context.players.p1.rack.push('z'), 'reference', 'context/players/p1/rack/2');
  await invalid(m => m.schemas.Rack.maxItems = 1, 'type', 'context/players/p1/rack');
  await invalid(m => m.schemas.Players.maxItems = 1, 'type', 'context/players');
  for (const key of ['01', '-0', '+1', '1.0', '9007199254740992', '2/~']) {
    await invalid(m => m.context.stacks[key] = [], 'type', 'context/stacks/' + key.replace('~', '~0').replace('/', '~1'));
  }
  await invalid(m => m.schemas.Stack.maxItems = 257, 'shape', 'schemas/Stack/maxItems');
  await invalid(m => m.schemas.Stack.maxItems = 0, 'shape', 'schemas/Stack/maxItems');
  await invalid(m => m.schemas.Stack.items = '@Other', 'reference', 'schemas/Stack/items');
  await invalid(m => m.schemas.Stack.items = '@Stack?', 'cycle', 'schemas/Stack/items');
  await invalid(m => m.schemas.Labels.unique = false, 'unsupported', 'schemas/Labels/unique');
  await invalid(m => m.schemas.Stack.keys = 'id', 'unsupported', 'schemas/Stack/keys');
  await invalid(m => m.schemas.Stacks.keys = 'id?', 'type', 'schemas/Stacks/keys');
  await invalid(m => m.schemas.Points.min = 21, 'shape', 'schemas/Points/max');
  await invalid(m => m.catalogs.tiles.value.a.points = 21, 'type', 'catalogs/tiles/value/a/points');
  await invalid(m => m.catalogs.tiles.extra = {}, 'unsupported', 'catalogs/tiles/extra');
  await invalid(m => m.catalogs.tiles.schema = '@Labels', 'type', 'catalogs/tiles/schema');
  await invalid(m => m.schemas.Code.type = 'integer', 'type', 'schemas/Code/catalog');
  await invalid(m => m.schemas.Code.catalog = 'other', 'reference', 'schemas/Code/catalog');
  await invalid(m => m.schemas.Tile.fields.other = '@Code?', 'cycle', 'schemas/Tile/fields/other');
  await invalid(m => m.contextSchema.stacks.mutations = ['move', 'move'], 'shape', 'contextSchema/stacks/mutations/1');
  await invalid(m => m.contextSchema.bonus = { type: '@Points', mutations: ['insert'] }, 'shape', 'contextSchema/bonus/mutations/0');
  await invalid(m => m.states.ready.on.CLEAR.assign = { stacks: { literal: {} } }, 'type', 'states/ready/on/CLEAR/assign/stacks');
  await invalid(m => m.schemas.Player.fields.rack = { type: '@Rack', mutations: ['move'] }, 'type', 'states/ready/on/CLEAR/assign/players');
  await invalid(m => m.states.ready.on.CLEAR.assign = { bonus: 21 }, 'type', 'states/ready/on/CLEAR/assign/bonus');
  await invalid(m => m.states.ready.on.CLEAR.assign = { bonus: { literal: 21 } }, 'type', 'states/ready/on/CLEAR/assign/bonus/literal');
  await invalid(m => m.states.ready.on.CLEAR.assign = { players: '$context.stacks' }, 'type', 'states/ready/on/CLEAR/assign/players');
  await invalid(m => m.states.ready.on.VERIFY.guard.eq[0] = '$context.stacks', 'type', 'states/ready/on/VERIFY/guard/eq');
  await invalid(m => m.publicView.players = '$context.players', 'type', 'publicView/players');
  await invalid(m => m.publicView.secret = '$catalogs.tiles', 'reference', 'publicView/secret');
  await invalid(m => m.input = { data: '@Players' }, 'unsupported', 'input/data');
  await invalid(m => m.events.CLEAR = { data: '@Players' }, 'unsupported', 'events/CLEAR/data');
  await invalid(m => m.states.ready.on.CLEAR.assign = { tiles: '$catalogs.tiles' }, 'reference', 'states/ready/on/CLEAR/assign/tiles');

  // A key reference can constrain another map's keys as well as its values.
  const chained = tiny({
    Keys: { type: 'map', keys: 'integer', values: 'string?', maxItems: 2 },
    Ref: { type: 'integer', catalog: 'keys' },
    Edges: { type: 'map', keys: '@Ref', values: '@List', maxItems: 2 },
    List: vector('@Ref'),
  }, '@Ref', 0);
  chained.catalogs = {
    edges: { schema: '@Edges', value: { 0: [1, 0] } },
    keys: { schema: '@Keys', value: { 0: null, 1: 'second' } },
  };
  chained.events = { SELECT: { n: 'integer' } };
  chained.states.ready.on = { SELECT: { assign: { x: '$event.n' } } };
  const refDef = await compile(chained);
  const start = await k.initialize(refDef, {});
  assert.equal(context(await k.step(refDef, start.snapshot, event('SELECT', { n: 1 }))).x, 1);
  const dangling = await k.step(refDef, start.snapshot, event('SELECT', { n: 2 }));
  assert.equal(dangling.error, 'type');
  assert.deepEqual(dangling.snapshot, start.snapshot);
  chained.catalogs.edges.value[0].push(2);
  await reject(chained, 'reference', '/machine/catalogs/edges/value/0/2');
  chained.catalogs.edges.value = { 2: [] };
  await reject(chained, 'reference', '/machine/catalogs/edges/value/2');

  const sets = { Tags: set('integer'), Record: { type: 'record', fields: { id: 'id', tags: '@Tags' } }, R: set('@Record') };
  const item = { id: 'one', tags: [2, 10] };
  const chart = tiny(sets, '@R', [item]);
  assert.deepEqual((await compile(chart)).context.x, [{ id: 'one', tags: [10, 2] }]);
  chart.context.x.push({ tags: [10, 2], id: 'one' });
  await reject(chart, 'duplicate', '/machine/context/x/1');
  const integers = tiny({ Numbers: set('integer') }, '@Numbers', [2, 10]);
  integers.events = { CHANGE: {} };
  integers.states.ready.on = { CHANGE: { assign: { x: { literal: [21, 12] } } } };
  const numbers = await compile(integers);
  assert.deepEqual(numbers.context.x, [10, 2]);
  assert.deepEqual(context(await k.step(numbers, (await k.initialize(numbers, {})).snapshot,
    event('CHANGE'))).x, [12, 21]);
  integers.states.ready.on.CHANGE.assign.x = '$context.missing';
  await reject(integers, 'reference', '/machine/states/ready/on/CHANGE/assign/x');
  integers.contextSchema.i = 'integer';
  integers.context.i = 0;
  integers.states.ready.on.CHANGE.assign = { i: { length: ['$context.x'] } };
  await reject(integers, 'type', '/machine/states/ready/on/CHANGE/assign/i/length/0');
  const text = tiny({ Id: { type: 'id', maxBytes: 4 } }, '@Id', '😀');
  await compile(text);
  text.context.x += 'a';
  await reject(text, 'type', '/machine/context/x');
  const large = tiny({ A: vector('string') }, '@A', Array(64).fill('x'.repeat(1024)));
  await reject(large, 'type', '/machine/context/x');
  const many = tiny({ A: vector('boolean'), B: vector('@A') }, '@B', Array(16).fill(Array(256).fill(true)));
  await reject(many, 'type', '/machine/context/x');
  const deep = tiny({}, '@A1', []);
  for (let i = 15; i > 0; --i) deep.schemas['A' + i] = vector(i === 15 ? 'string' : '@A' + (i + 1));
  await compile(deep);
  deep.schemas.A0 = vector('@A1');
  await reject(deep, 'shape', '/machine/schemas/A0/items');
});

function journal(...commands) {
  const r = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
    cwd: import.meta.dir + '/..', input: JSON.stringify([commands]), encoding: 'utf8', maxBuffer: 8 << 20,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}
function ok(results) {
  for (const result of results) assert.ok('ok' in result, JSON.stringify(result));
  return results.map(r => r.ok);
}
const [, saved, point, failed, cleared, archive] = ok(journal(
  { op: 'create', arg: { machine: inventory, timeline: 'original', input: {} } },
  { op: 'send', arg: save.event }, { op: 'at', arg: 1 },
  { op: 'send', arg: { type: 'SAVE', points: 20 } }, { op: 'send', arg: clear.event }, { op: 'export' },
));
noCatalog([saved, point, failed, cleared, archive.entries]);
assert.equal(failed.decision.error, 'type');
const [, replay, suffix, , branch, original, alternative] = ok(journal(
  { op: 'import', arg: reverse(archive) }, { op: 'replay' }, { op: 'replay', arg: { from: point } },
  { op: 'fork', arg: 1, extra: 'branch' }, { op: 'send', id: 'branch', arg: verify.event },
  { op: 'replay' }, { op: 'replay', id: 'branch' },
));
assert.deepEqual(replay.entries, archive.entries);
assert.deepEqual(suffix.entries, [failed, cleared]);
assert.deepEqual(original, replay);
assert.equal(branch.decision.projection.status, 'done');
assert.deepEqual(alternative.entries.at(-1), branch);
assert.deepEqual(context(branch.decision), context(saved.decision));
assert.deepEqual(context(cleared.decision).players, {});
const changed = copy(archive);
changed.machine.catalogs.tiles.value.a.points++;
const corrupt = copy(archive);
context(corrupt.entries[1].decision).players.p1.rack.reverse();
const [badPin, badEntry] = journal({ op: 'import', arg: changed }, { op: 'import', arg: corrupt });
assert.match(badPin.error, /artifact/);
assert.ok(badEntry.divergence);
console.log('Private model: schemas, catalogs, constraints, canonical order, Cedar rollback, child scopes, replay and fork passed');
