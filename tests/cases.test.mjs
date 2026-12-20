import { expect, test } from 'bun:test';
import schema from '../specs/case.schema.json';
import { readCases, readSource } from './case-files.mjs';

// Check the corpus itself without loading a compiler or running any charts.
const pointer = new RegExp(schema.$defs.pointer.pattern);
const codes = schema.properties.compile.properties.diagnostics.items.properties.code.enum;
const outcomes = schema.properties.turns.items.properties.expect.properties['/outcome'].enum;

test('conformance cases have portable sources and cover every diagnostic and outcome', () => {
  const names = new Set();
  const diagnostics = new Set();
  const decisions = new Set();
  for (const { path, fixture } of readCases()) {
    const { name, compile, turns } = fixture;
    expect(fixture.format, path).toBe(schema.properties.format.const);
    expect(name, path).toBeString();
    expect(name.length, path).toBeGreaterThan(0);
    expect(names.has(name), path).toBe(false);
    names.add(name);

    const sources = [fixture.machine];
    if (fixture.bindings !== undefined) sources.push(fixture.bindings);
    for (const source of sources) {
      expect(() => readSource(source), path).not.toThrow();
    }

    expect(compile.ok, path).toBeBoolean();
    if (!compile.ok) {
      expect(turns, path).toBeUndefined();
      expect(compile.diagnostics.length, path).toBeGreaterThan(0);
      for (const diagnostic of compile.diagnostics) {
        expect(diagnostic.path, path).toMatch(pointer);
        expect(codes, path).toContain(diagnostic.code);
        diagnostics.add(diagnostic.code);
      }
      continue;
    }
    for (const key of Object.keys(compile.checks ?? {})) expect(key, path).toMatch(pointer);
    if (turns === undefined) continue;
    expect(turns.length, path).toBeGreaterThan(0);
    for (const { expect: checks } of turns) {
      for (const key of Object.keys(checks)) expect(key, path).toMatch(pointer);
      expect(checks['/intents'], path).toBeArray();
      expect(outcomes, path).toContain(checks['/outcome']);
      decisions.add(checks['/outcome']);
    }
    if (turns[0].expect['/outcome'] !== 'accepted') expect(turns, path).toHaveLength(1);
  }
  expect(diagnostics).toEqual(new Set(codes));
  expect(decisions).toEqual(new Set(outcomes));
});
