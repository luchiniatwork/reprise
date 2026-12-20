import { expect, test } from 'bun:test';
import schema from '../specs/case.schema.json';
import { compile } from '../src/compiler.ts';
import * as single from '../src/core.ts';
import * as tree from '../src/extended.ts';
import { readCases, readSource } from './case-files.mjs';

const pointerPattern = new RegExp(schema.$defs.pointer.pattern);

function atPointer(value, pointer, label) {
  if (!pointerPattern.test(pointer)) throw new Error(`${label}: invalid JSON Pointer`);
  for (const token of pointer.split('/').slice(1)) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)
      || (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))) {
      throw new Error(`${label}: missing at token ${JSON.stringify(token)}`);
    }
    value = value[key];
  }
  return value;
}

function check(value, checks, where) {
  for (const [pointer, expected] of Object.entries(checks)) {
    const label = `${where} pointer ${JSON.stringify(pointer)}`;
    expect(atPointer(value, pointer, label), label).toStrictEqual(expected);
  }
}

function freeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
}

function checkFailure(result, required, where) {
  expect('definition' in result, where).toBe(false);
  const pairs = result.diagnostics.map(({ code, path }) => ({ code, path }));
  for (const diagnostic of required) {
    expect(pairs, `${where} ${diagnostic.code} at ${diagnostic.path}`).toContainEqual(diagnostic);
  }
  return pairs;
}

const json = value => JSON.parse(JSON.stringify(value));

// Each run advances its own checkpoint. Serializing the whole decision also reloads
// the checkpoint used for the next turn, including after an unsuccessful step.
async function run(sources, { compile: expected, turns = [] }, where, copy = value => value) {
  const prepare = value => freeze(copy(value));
  const extended = sources[0]?.format === 'statechart/2';
  const { initialize, step } = extended ? tree : single;
  const result = await (extended ? tree.compile : compile)(...prepare(sources));
  expect(result.ok, `${where} compile: ${JSON.stringify(result.diagnostics ?? [])}`).toBe(expected.ok);
  if (!result.ok) return { diagnostics: checkFailure(result, expected.diagnostics, where) };

  const definition = prepare(result.definition);
  expect(definition.fingerprint, `${where} /fingerprint`).toMatch(/^sha256:[0-9a-f]{64}$/);
  check(definition, expected.checks ?? {}, `${where} definition`);

  const decisions = [];
  let snapshot = null;
  for (const [index, turn] of turns.entries()) {
    const label = `${where} turn ${index}`;
    const input = prepare(turn.input);
    const decision = index === 0 ? initialize(definition, input) : step(prepare(definition), snapshot, input);
    check(decision, turn.expect, label);
    const saved = prepare(decision);
    decisions.push(saved);
    snapshot = saved.snapshot;
    if (snapshot === null) {
      expect(index === 0 && turns.length === 1 && decision.outcome !== 'accepted', `${label} /snapshot`).toBe(true);
    } else {
      check(saved, { '/snapshot/fingerprint': definition.fingerprint }, label);
    }
  }
  return { definition, decisions };
}

function compare(actual, original, where) {
  if (original.diagnostics) {
    expect(actual.diagnostics, `${where} diagnostics`).toStrictEqual(original.diagnostics);
    return;
  }
  expect(actual.definition, `${where} definition`).toStrictEqual(original.definition);
  for (const [index, decision] of original.decisions.entries()) {
    expect(actual.decisions[index], `${where} turn ${index} pointer ""`).toStrictEqual(decision);
  }
}

for (const { path, fixture } of readCases()) {
  test(`${path}: ${fixture.name}`, async () => {
    const sources = [readSource(fixture.machine)];
    if (Object.hasOwn(fixture, 'bindings')) sources.push(readSource(fixture.bindings));
    const original = await run(sources, fixture, path);
    const reloaded = `${path} (JSON round trip)`;
    compare(await run(sources, fixture, reloaded, json), original, reloaded);
    const shuffled = `${path} (reversed source keys)`;
    compare(await run(reverseKeys(sources), fixture, shuffled), original, shuffled);
  });
}

test('pointers distinguish null, missing members, array indices and escaped keys', () => {
  const value = { '': { 'a/b': [null, { '~1': 'text' }] }, '01': false };
  check(value, { '': { '01': false, '': value[''] }, '//a~1b/0': null, '//a~1b/1/~01': 'text' }, 'pointer');
  for (const pointer of ['missing', '/~2', '/missing', '/toString', '//a~1b/0/x', '//a~1b/1/~01/0',
    '//a~1b/01', '//a~1b/-', '//a~1b/length', '//a~1b/2']) {
    expect(() => check(value, { [pointer]: null }, 'pointer')).toThrow(JSON.stringify(pointer));
  }
  expect(() => check(value, { '': { '01': false } }, 'extra member')).toThrow();
  expect(() => check([1, 2], { '': [2, 1] }, 'array order')).toThrow();
});

test('sources allow inline null but reject non-portable paths before reading', () => {
  expect(readSource({ inline: null })).toBeNull();
  for (const file of ['/tmp/a.json', '../a.json', 'examples/../a.json', 'a\\b.json', 'a.ts']) {
    expect(() => readSource({ file })).toThrow('Invalid repository-relative source');
  }
});
