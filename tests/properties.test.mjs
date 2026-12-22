import { expect, test } from 'bun:test';
import { compile } from '../src/compiler.ts';
import { compileProperties, verifyJournal } from '../src/verification.ts';
import { createActor } from '../src/runtime.ts';
import order from '../examples/order.machine.json';
import companion from '../examples/order.properties.json';

const { machine, properties } = companion;
const rule = properties[0];
const checking = assertion => ({ machine, properties: [{ ...rule, assert: assertion }] });

test('reject malformed declarations with companion-relative diagnostics and no partial program', async () => {
  const { definition } = await compile(order);
  for (const [value, code, path] of [
    [null, 'shape', ''],
    [{ properties }, 'shape', '/machine'],
    [{ machine }, 'shape', '/properties'],
    [{ ...companion, 'a/b~': true }, 'unsupported', '/a~1b~0'],
    [{ machine: { ...machine, alias: true }, properties }, 'unsupported', '/machine/alias'],
    [{ machine: { id: 'Different', version: '2' }, properties }, 'reference', '/machine/id'],
    [{ machine: { ...machine, version: '1' }, properties }, 'reference', '/machine/version'],
    [{ machine: { ...machine, version: 2 }, properties }, 'shape', '/machine/version'],
    [{ machine, properties: [] }, 'shape', '/properties'],
    [{ machine, properties: [rule, rule] }, 'duplicate', '/properties/1/id'],
    [{ machine, properties: [{ ...rule, extra: 1 }] }, 'unsupported', '/properties/0/extra'],
    [{ machine, properties: [{ ...rule, id: '' }] }, 'shape', '/properties/0/id'],
    [{ machine, properties: [{ id: 'incomplete', assert: true }] }, 'shape', '/properties/0/when'],
    [{ machine, properties: [{ id: 'incomplete', when: true }] }, 'shape', '/properties/0/assert'],
    [{ machine, properties: [{ ...rule, when: { stateIn: 'shiped' } }] }, 'reference', '/properties/0/when/stateIn'],
  ]) {
    const result = await compileProperties(definition, value);
    expect(result).toMatchObject({ ok: false, diagnostics: [{ code, path }] });
    expect(result).not.toHaveProperty('program');
  }
  const errors = await compileProperties(definition, { machine, properties: [
    { ...rule, when: { previouslyIn: 'nearly' } }, { ...rule, id: 'broken', assert: { typo: 1 } },
  ] });
  expect(errors.diagnostics.map(d => d.path)).toEqual(['/properties/0/when/previouslyIn', '/properties/1/assert/typo']);
});

test('check all guard operands and branches; resolve only absolute nodes and exact root events', async () => {
  const { definition } = await compile(order);
  for (const [condition, code, suffix] of [
    ['true', 'type', ''], [{}, 'shape', ''], [{ and: [] }, 'shape', '/and'],
    [{ and: true }, 'shape', '/and'], [{ not: null }, 'type', '/not'],
    [{ or: [true, { 'ex/tra': 1 }] }, 'unsupported', '/or/1/ex~1tra'],
    [{ not: false, previouslyIn: 'shipped' }, 'shape', ''],
    [{ previouslyAccepted: 'PAYMENT' }, 'reference', '/previouslyAccepted'],
    [{ previouslyAccepted: '*' }, 'reference', '/previouslyAccepted'],
    [{ previouslyAccepted: 'toString' }, 'reference', '/previouslyAccepted'],
    [{ previouslyAccepted: 0 }, 'reference', '/previouslyAccepted'],
    [{ previouslyIn: 'readyToShip' }, 'reference', '/previouslyIn'],
    [{ stateIn: '#shipped' }, 'reference', '/stateIn'],
    [{ stateIn: 'previouslyAccepted:PAYMENT_RECEIVED' }, 'reference', '/stateIn'],
    [{ and: [false, { previouslyIn: 'OPEN' }] }, 'reference', '/and/1/previouslyIn'],
    [{ eq: [true] }, 'shape', '/eq'], [{ eq: [{ previouslyIn: 'open' }, true] }, 'type', '/eq/0'],
    [{ gte: ['$input.customerId', 0] }, 'type', '/gte/0'], [{ gte: [0, null] }, 'type', '/gte/1'],
    [{ eq: [0, 1.2] }, 'type', '/eq/1'], [{ eq: ['$', 0] }, 'reference', '/eq/0'],
    ...['event.type', 'result.id', 'error.code', 'receipt.id', 'request.id', 'draft.value', 'input.missing', 'context.x']
      .map(field => [{ or: [true, { eq: [`$${field}`, null] }] }, 'reference', '/or/1/eq/0']),
  ]) {
    expect(await compileProperties(definition, checking(condition))).toMatchObject({ ok: false,
      diagnostics: [{ code, path: `/properties/0/assert${suffix}` }] });
  }
  for (const operator of ['previouslyIn', 'previouslyAccepted']) {
    const changed = structuredClone(order);
    changed.states.open.on.CANCEL.guard = { [operator]: operator === 'previouslyIn' ? 'open' : 'CANCEL' };
    expect(await compile(changed)).toMatchObject({ ok: false, diagnostics: [{ code: 'unsupported' }] });
  }
});

test('copy declarations and definitions before yielding; never call accessors or serialization hooks', async () => {
  const actor = await createActor({ machine: order, input: { customerId: 'C7' }, timeline: 'unsafe' });
  const archive = await actor.export();
  let calls = 0;
  const trap = () => { calls++; };
  const accessor = Object.defineProperty({}, 'not', { enumerable: true, get: trap });
  for (const invalid of [accessor, { toJSON: trap }, { eq: [undefined, true] }]) {
    expect(await verifyJournal(archive, checking(invalid), 'test')).toMatchObject({ ok: false, diagnostics: [{ code: 'shape' }] });
  }
  expect(calls).toBe(0);
  const rules = structuredClone(companion);
  const compiling = compileProperties(archive.definition, rules);
  rules.properties[0].assert.previouslyAccepted = 'OTHER';
  archive.definition.sourceMap.open = 'CHANGED';
  const compiled = await compiling;
  expect(compiled).toStrictEqual(await compileProperties(actor.inspect().definition, companion));
  expect(companion.properties[0].assert).toEqual({ previouslyAccepted: 'PAYMENT_RECEIVED' });
});
