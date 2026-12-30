import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'bun:test';
import { connect, sessionFeatures } from '../src/lean/client.ts';

const registry = readFileSync('docs/capabilities.md', 'utf8');

test('registry covers each negotiated feature exactly once with evidence', () => {
  // docs.test.mjs separately checks that every linked path and anchor exists.
  const features = [];
  for (const line of registry.split('\n')) {
    if (!line.startsWith('| ') || /^\| (Need|Feature|---) /.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map(s => s.trim());
    assert.equal(cells.length, 6, line);
    const [name, status, spec, implementation, example, check] = cells;
    assert.match(status, /^(Implemented|Partial|Experimental) · .+/);
    assert.match(spec, /\]\(\.\.\/specs\//);
    assert.match(implementation, /\]\(\.\.\/(formal|src)\/.+\.(lean|ts)\)/);
    assert.match(example, /\]\(\.\.\/(examples|src|tests\/cases)\//);
    assert.match(check, /\]\(\.\.\/.+\.(lean|mjs|py|sh)\)/);
    if (name.startsWith('`')) features.push(name.slice(1, -1));
  }
  assert.deepEqual(features.sort(), [...sessionFeatures].sort());
});

test('rich discovery is optional and fails closed on incompatible replies', async () => {
  const calls = [];
  const client = await connect({ local: async method => {
    calls.push(method);
    if (method === 'capabilities') return { value: { kernel: 'lean', format: 'statechart/1', profile: 'reprise-core/1',
      journal: 'reprise-local/1', properties: 'reprise-properties/1', features: sessionFeatures } };
    if (method === 'create') return { value: { handle: 1, timeline: 'test', sandbox: false } };
    if (method === 'explore') return { value: { edges: [], limits: ['maxSteps'], nodes: [{ decision: { snapshot: { revision: 0 } } }] } };
    return { value: {} };
  } });
  assert.deepEqual(calls, ['capabilities']);
  await assert.rejects(client.describe(), /Incompatible Lean description/);
  const writer = await client.createActor({});
  await assert.rejects(writer.checkEvents(Array(257).fill({ type: 'X' })), /at most 256/);
  await assert.rejects(writer.checkEvents([{ type: 'X' }]), /Incomplete command exploration/);
  assert.deepEqual(calls, ['capabilities', 'describe', 'create', 'explore']);
});
