import { expect, test } from 'bun:test';
import { compile } from '../src/compiler.ts';
import { initialize, step } from '../src/core.ts';
import { compileProperties } from '../src/verification.ts';
import { createActor, importJournal } from '../src/runtime.ts';

function chart(assign, values = [1, 2, 3]) {
  return {
    format: 'statechart/1', id: 'Vectors', version: '1',
    contextSchema: { xs: 'integers', n: 'integer?' }, context: { xs: values, n: null },
    initial: 'ready', events: { GO: {} }, states: { ready: { on: { GO: { assign } } } },
  };
}

async function run(assign, values) {
  const result = await compile(chart(assign, values));
  expect(result.ok).toBe(true);
  const definition = result.definition;
  const start = initialize(definition, {});
  expect(start.outcome).toBe('accepted');
  expect(Object.isFrozen(definition.context.xs)).toBe(false);
  expect(Object.isFrozen(start.snapshot.actors[0].context.xs)).toBe(true);
  const next = step(definition, start.snapshot, { kind: 'event', event: { type: 'GO' } });
  if (next.outcome === 'failed') expect(next.snapshot).toEqual(start.snapshot);
  return next;
}

test('vector size, depth, arity and nested types are checked before execution', async () => {
  const pack = { pack: Array(256).fill(0) };
  let n = 0;
  for (let i = 0; i < 32; i++) n = { add: [1, n] };
  const valid = await run({ n, xs: pack });
  expect(valid.snapshot.actors[0].context).toEqual({ n: 32, xs: pack.pack });
  for (const [machine, code] of [
    [chart({ n }, Array(257).fill(0)), 'type'], [chart({ n }, [0, null]), 'type'],
    [chart({ xs: { pack: [...pack.pack, 1] } }), 'shape'], [chart({ n: { add: [1, n] } }), 'shape'],
    [chart({ n: { at: ['$context.xs'] } }), 'shape'], [chart({ xs: { add: [1, 2] } }), 'type'],
    [chart({ n: { unknown: [] } }), 'unsupported'], [chart({ n: { length: ['$context.missing'] } }), 'reference'],
  ]) {
    const result = await compile(machine);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe(code);
  }
});

test('invalid operations are null, not wrapped indexes, implicit coercions or truncated vectors', async () => {
  for (const n of [{ at: ['$context.xs', -1] }, { at: ['$context.xs', 3] }, { mod: [-1, 3] },
    { max: [{ pack: [] }] }, { div: [1, 0] }, { add: ['$context.n', 1] }, { add: [Number.MIN_SAFE_INTEGER, -1] }]) {
    const next = await run({ n });
    expect(next.outcome).toBe('accepted');
    expect(next.snapshot.actors[0].context.n).toBeNull();
  }
  for (const xs of [{ put: ['$context.xs', 3, 7] }, { removeAt: ['$context.xs', -1] },
    { slice: ['$context.xs', 2, 1] }, { neighbors: ['$context.xs', '$context.xs'] }]) {
    expect((await run([{ n: 1 }, { xs }])).error).toBe('type');
  }
  expect((await run({ xs: { append: ['$context.xs', 0] } }, Array(256).fill(1))).error).toBe('type');
});

test('private vectors cannot escape via public schemas, worker requests or property operands', async () => {
  const base = chart({ n: 2 });
  for (const extra of [{ input: { v: 'integers' } }, { events: { GO: { v: 'integers' } } },
    { publicView: { v: '$context.xs' } }, { contextSchema: { xs: 'integers?', n: 'integer?' } }]) {
    expect((await compile({ ...base, ...extra })).ok).toBe(false);
  }
  const bindings = { format: 'bindings/1', workers: { 'call@1': { request: { v: 'integer' }, result: {}, error: {}, receipt: {} } } };
  for (const v of ['$context.xs', { length: ['$context.xs'] }]) {
    const worker = structuredClone(base);
    worker.states.ready.invoke = { id: 'task', src: 'call@1', input: { v }, onDone: { target: 'ready' }, onError: { target: 'ready' } };
    worker.recovery = { policies: { task: { mode: 'boundary', reason: 'test' } } };
    const rejected = await compile(worker, bindings);
    expect(rejected.diagnostics[0].path).toBe('/machine/states/ready/invoke/input/v');
    const { definition } = await compile(base);
    const property = { id: 'scalar', when: true, assert: { eq: [v, 3] } };
    expect((await compileProperties(definition, { machine: { id: base.id, version: '1' }, properties: [property] })).ok).toBe(false);
  }
});

test('immutable updates survive journal import and independent forks', async () => {
  const machine = chart({ xs: { append: ['$context.xs', 4] } });
  const actor = await createActor({ machine, timeline: 'vectors', input: {} });
  actor.send({ type: 'GO' });
  const restored = await importJournal(JSON.parse(JSON.stringify(await actor.export())));
  const fork = restored.fork(0, 'vectors/alternative');
  fork.send({ type: 'GO' });
  fork.send({ type: 'GO' });
  expect(restored.inspect().entries.at(-1).decision.snapshot.actors[0].context.xs).toEqual([1, 2, 3, 4]);
  expect(fork.inspect().entries.at(-1).decision.snapshot.actors[0].context.xs).toEqual([1, 2, 3, 4, 4]);
});
