import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readCases, readSource } from '../../../../tests/case-files.mjs';
import booking from '../../../../tests/cases/booking-admission.case.json';

// Trusted parsed fixture data only. Independent of both engines' canonicalizers.
export function encode(value) {
  if (Array.isArray(value)) return '[' + value.map(encode).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + encode(value[k])).join(',') + '}';
}
export const hash = data => createHash('sha256').update(encode(data)).digest('hex');
const fingerprint = data => 'sha256:' + hash(data);

// TS createActor/record/export at 13f8af6, one whole archive per executable case.
// Compatibility anchors, not the source of the authored decisions below.
const frozen = {
  'booking-admission': '01fb7d9e1b65f2d6ffa041780662e9f57cbf832ac93fc8c108f993f78f70f13e',
  'booking-correlation': '6befde17a04ec8dd9b0b6cb02669c166772e91b7601beebf0d14b981038a2bf4',
  'booking-invalid-input': 'c7b1108ba4d3e16923975e70d3a727e23a2b0a9907c80e09111d481f5111b195',
  'booking-retry': '13b3e0018318633e6899f5ba6c95062802e39c755033b8d87a9bb772536b6ed4',
  'guarded-cycle': '0b4885d38c2a6a9f97083c097b2c060bff582c09b744bf9f8565d8f3db824063',
  'initialization-limit': 'ca7b1925948cf6a1e5de73a4cf2afa44505acb372a52c9f7b44e92774277bccc',
  'invocation-lifetime': 'd213b8fb11628f3f404884d6a9adbb3a061c751228e6b8dca9d11311a5af1a26',
  'order-cancel-paid': '3fa31ae91b1a089bfb7a5f84ff2f21391a2df699fd4bb5b3879059cfec923ecd',
  'order-cancel': '40790cb18bf556b6cc21a594154d60072e370b655ffb8c37600b438438b1d476',
  'order-ship': '3bf044d5c094aaa9c75bbba752de91c1a1ce9f3546c6f9653ad8572f697ec579',
  selection: 'c7d7a21aee057b4c22366e3ba7e4f26602ee338c0c8119f99e02d43f485941d4',
  settlement: 'be8d158cf4d38d9d8457a716bbb0d799704804da9bdb135956b87ad2ec96a1a1',
  'toy-battle': '1c5f8f43ca91ba1b74246ddf14d3fed267ad7bf72c810006227ae1cacb04b41b',
  'tree-budget': 'af8386043a273645b8d9da0f36e6a6aae2f514e4f254d74bc6c22a0688f62404',
  'tree-children': '9434f900374183c679e408f78c9f0b2ebc317ae521d9f68dedc55dd1d2d645d6',
  'tree-clock': 'd0114bc84ac27009398b2ba8379076f88ad7640750f68f62e992289193c4ed17',
  'tree-conflict': '73c12f5b8d59bbbebe266fd34908cb67184577b9d1c63af2cfb13ea15342ca73',
  'tree-history': '4b852198c913c6b94ef8faf6a14265db10adcef612ab7f4b4bc4f0a1525e7e7e',
  'tree-parallel': '0826ee0114d8eb209394e47cc4e934a93df33ac7b184be7c402b31b91f414b62',
  'tree-workers': 'b28e0a5da794fcec8296e31954ad9b130ebac451977139983f5cdc3689e3cfec',
  'value-operations': '8a3a10c6ba6524d20ef6f4bbc44ce5b4cfd74f4995b3bd46ab281eb27ac0c7e3',
  'work-budget': 'd356aad0619500ceabf7962475acef625ed81d8407a7c63861d96182c42cd7ef',
};

function check(value, pointers, where) {
  for (const [pointer, expected] of Object.entries(pointers)) {
    let actual = value;
    for (const segment of pointer.split('/').slice(1)) {
      const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
      assert.ok(actual !== null && typeof actual === 'object' && Object.hasOwn(actual, key), `${where}: missing ${pointer}`);
      actual = actual[key];
    }
    assert.deepEqual(actual, expected, `${where}: ${pointer}`);
  }
}

function pins(definition, machine, bindings) {
  const profile = 'reprise-core/1';
  assert.equal(definition.profile, profile);
  assert.equal(definition.fingerprint, fingerprint({ profile, machine, bindings }));
  assert.deepEqual(definition.bindings, bindings);
  assert.deepEqual(Object.keys(definition.children).sort(), Object.keys(machine.children ?? {}).sort());
  for (const [slot, child] of Object.entries(machine.children ?? {})) pins(definition.children[slot], child, bindings);
}

function compilation(result, expected, sources, path) {
  assert.equal(result.ok, expected.ok, path);
  if (!expected.ok) {
    assert.ok(!Object.hasOwn(result, 'definition'));
    for (const pair of expected.diagnostics) {
      assert.ok(result.diagnostics.some(d => d.code === pair.code && d.path === pair.path), `${path}: ${pair.code} ${pair.path}`);
    }
    return;
  }
  pins(result.definition, sources.machine, sources.bindings ?? { format: 'bindings/1', workers: {} });
  check(result.definition, expected.checks ?? {}, path);
}

// Captures and revisions come from authored expectations, not the implementation.
function script(path, turns) {
  let revision = null;
  const workers = new Map();
  return turns.map(({ input, expect }, position) => {
    assert.ok(Object.hasOwn(expect, '/outcome') && Array.isArray(expect['/intents']));
    const cause = position ? { timeline: path, recorded: input } : { kind: 'initialize', input };
    const reply = input?.kind === 'deliver' ? input.recorded : input;
    if (position && ['done', 'unknown', 'error'].includes(reply?.kind)) {
      const actor = input.kind === 'deliver' ? input.actor : 0;
      cause.worker = workers.get(`${actor}:${reply.id}:${reply.generation}`) ?? { src: 'missing@1', request: {} };
    }
    if (expect['/outcome'] === 'accepted') revision = position ? revision + 1 : 0;
    for (const { kind, actor, id, generation, src, request } of expect['/intents']) {
      if (kind === 'invoke') workers.set(`${actor}:${id}:${generation}`, { src, request });
    }
    return { cause, revision, position, timeline: path };
  });
}

function verifyTurns(entries, turns, plan, where) {
  assert.equal(entries.length, turns.length, where);
  let last = { snapshot: null, projection: null };
  for (const [i, { decision, ...header }] of entries.entries()) {
    assert.deepEqual(header, plan[i], `${where}: header ${i}`);
    check(decision, turns[i].expect, `${where} p${i}`);
    if (decision.outcome === 'accepted') {
      assert.equal(decision.snapshot.revision, header.revision);
      assert.equal(decision.projection.revision, header.revision);
      last = decision;
    } else {
      assert.deepEqual(decision.snapshot, last.snapshot, `${where}: rollback ${i}`);
      assert.deepEqual(decision.projection, last.projection);
      assert.deepEqual(decision.intents, []);
    }
  }
}

async function recording(k, sources, path, turns, definition, direct) {
  const plan = script(path, turns);
  const name = path.split('/').at(-1).replace(/\.case\.json$/, '');
  const header = { format: 'reprise-local/1', machine: sources.machine,
    bindings: sources.bindings ?? { format: 'bindings/1', workers: {} }, definition,
    lineage: [{ timeline: path, after: -1 }], causes: plan.map(p => fingerprint(p.cause)) };
  // Check the full raw stream against the historical TS pin too. This is only
  // valid for the portable inputs; never strip wrappers from a local refusal.
  if (Object.hasOwn(frozen, name)) {
    const entries = plan.map((p, i) => ({ ...p, decision: direct[i] }));
    assert.equal(hash({ ...header, entries, seal: fingerprint(header) }), frozen[name], `${path}: raw stream`);
  }
  const writer = await k.createActor({ ...sources, timeline: path, input: turns[0].input });
  for (const { cause } of plan.slice(1)) await writer.record(cause);
  const saved = await writer.export();
  await writer.close();
  const { entries, seal, ...recorded } = saved;
  verifyTurns(entries, turns, plan, path);
  assert.deepEqual(recorded, header);
  assert.equal(seal, fingerprint(header));
  if (Object.hasOwn(frozen, name)) assert.equal(hash(saved), frozen[name], path);
  const reader = await k.importJournal(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(await reader.export(), saved, path);
  const full = await reader.replay();
  verifyTurns(full.entries, turns, plan, path);
  assert.deepEqual(full.entries, entries, path);
  let suffixes = 0;
  for (const { position, revision } of plan) {
    if (turns[position].expect['/outcome'] !== 'accepted') continue;
    const from = await reader.at(revision);
    assert.equal(from.position, position);
    const suffix = await reader.replay({ from });
    assert.deepEqual(suffix.entries, entries.slice(position + 1), path);
    assert.deepEqual(suffix.checkpoint, full.checkpoint);
    suffixes++;
  }
  await reader.close();
  return { name, saved, suffixes };
}

async function boundaries(k) {
  const machine = readSource(booking.machine), bindings = readSource(booking.bindings);
  const result = await k.compile(machine, bindings);
  const { definition } = result;
  const start = await k.initialize(definition, booking.turns[0].input);
  const reserve = booking.turns[1];
  for (const field of ['revision', 'generation']) {
    const checkpoint = { ...start.snapshot, [field]: Number.MAX_SAFE_INTEGER };
    const failure = await k.step(definition, checkpoint, reserve.input);
    assert.deepEqual([failure.outcome, failure.error, failure.intents, failure.snapshot], ['failed', 'overflow', [], checkpoint]);
    assert.equal(failure.trace[0].transition, 'draft:on:RESERVE:0');
  }
  const bad = await k.step(definition, { ...start.snapshot, fingerprint: 'other' }, reserve.input);
  assert.deepEqual([bad.outcome, bad.projection, bad.intents, bad.trace], ['invalid', null, [], []]);
  // The oracles must reject a changed artifact, a lost diagnostic and a lost invocation.
  const edit = structuredClone(result);
  edit.definition.fingerprint = 'sha256:' + '0'.repeat(64);
  assert.throws(() => compilation(edit, booking.compile, { machine, bindings }, 'pin'), assert.AssertionError);
  assert.throws(() => compilation({ ok: false, diagnostics: [] }, {
    ok: false, diagnostics: [{ code: 'binding', path: '/machine/states/reserving/invoke/src' }],
  }, {}, 'missing'), /missing: binding/);
  const turn = await k.step(definition, start.snapshot, reserve.input);
  check(turn, reserve.expect, 'invoke');
  assert.throws(() => check({ ...turn, intents: [] }, reserve.expect, 'lost'), /lost: \/intents/);
}

export async function portable(k) {
  const archives = new Map();
  let compiled = 0, rejected = 0, turns = 0, suffixes = 0;
  for (const { path, fixture } of readCases()) {
    const sources = { machine: readSource(fixture.machine) };
    if (fixture.bindings) sources.bindings = readSource(fixture.bindings);
    const result = await k.compile(sources.machine, sources.bindings);
    compilation(result, fixture.compile, sources, path);
    compiled++;
    if (!result.ok) { rejected++; continue; }
    if (!fixture.turns) continue;
    const direct = [];
    for (const [i, turn] of fixture.turns.entries()) {
      const decision = i ? await k.step(result.definition, direct.at(-1).snapshot, turn.input)
        : await k.initialize(result.definition, turn.input);
      check(decision, turn.expect, `${path} raw p${i}`);
      if (decision.snapshot) assert.equal(decision.snapshot.fingerprint, result.definition.fingerprint);
      direct.push(decision);
      turns++;
    }
    const run = await recording(k, sources, path, fixture.turns, result.definition, direct);
    archives.set(run.name, run.saved);
    suffixes += run.suffixes;
  }
  for (const name of Object.keys(frozen)) assert.ok(archives.has(name), `Missing portable history: ${name}`);
  assert.ok(rejected >= 12);
  await boundaries(k);
  console.log(`Portable: ${compiled} compiles (${rejected} negative), ${turns} authored turns, ${archives.size} archives, ${suffixes} suffixes`);
  return archives;
}
