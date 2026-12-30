// Profile one game without publishing its inputs. Time the live score-sheet
// path separately from two ways to re-execute its already resolved ingress.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { withLean } from '../../src/lean.ts';
import { periods, records } from './corpus.mjs';
import { arimaa } from './game.mjs';
import { archiveVersion } from './versions.mjs';
import { replayRecord } from './replay.mjs';
import { prepare } from './screen.mjs';

const bytes = obj => Buffer.byteLength(JSON.stringify(obj));
const now = () => performance.now();

async function profile(kernel, row) {
  const { text } = prepare(row);
  if (!text) throw new Error('Choose a nonempty, parseable record');
  let definition, entries, replayMs, probeMs = 0;
  const probes = [];
  function timedActor(actor) {
    return {
      ...actor,
      fork: async (...args) => timedActor(await actor.fork(...args)),
      async replay() {
        const start = now();
        const result = await actor.replay();
        replayMs = now() - start;
        entries = result.entries;
        return result;
      },
    };
  }
  const version = archiveVersion(row.endts);
  const factory = await arimaa({
    ...kernel,
    async compile(...args) {
      const result = await kernel.compile(...args);
      definition = result.definition;
      return result;
    },
    createActor: async args => timedActor(await kernel.createActor(args)),
    async step(def, snapshot, recorded) {
      const start = now();
      const result = await kernel.step(def, snapshot, recorded);
      probeMs += now() - start;
      probes.push({ snapshot, recorded });
      return result;
    },
  }, version);
  const start = now();
  await replayRecord(factory, text, 'profile');
  const wallMs = now() - start;
  const probeBytes = probes.reduce((n, p) => n + bytes({ v: 1, op: 'step', definition, ...p }) + 1, 0);
  const recorded = entries.slice(1).map(e => e.cause.recorded);
  const expected = entries.map(e => e.decision);
  const single = async () => {
    const decisions = [await kernel.initialize(definition, {})];
    for (const input of recorded) decisions.push(await kernel.step(definition, decisions.at(-1).snapshot, input));
    return decisions;
  };
  const batch = async () => (await kernel.batch(definition, [{ input: {}, recorded }]))[0];
  const timings = { single: [], batch: [] };
  for (let i = 0; i < 3; i++) {
    for (const run of i % 2 ? [batch, single] : [single, batch]) {
      const before = now();
      const actual = await run();
      timings[run.name].push(Math.round(now() - before));
      assert.deepEqual(actual, expected);
    }
  }
  return { id: row.id, version, decisions: entries.length, definitionBytes: bytes(definition), journalEntryBytes: bytes(entries),
    live: { wallMs, probeMs, replayMs, probes: probes.length, probeBytes }, resolvedIngressMs: timings };
}

const [root, period, id] = process.argv.slice(2);
if (!root || !period || !id) throw new Error('Usage: bun examples/arimaa/profile.mjs DIR PERIOD ID');
const part = periods(root).find(p => p.period === period);
if (!part) throw new Error('Period not found');
const row = [...records(root, part)].find(r => r.id === id);
if (!row) throw new Error('ID not found');
console.log(JSON.stringify(await withLean(k => profile(k, row))));
