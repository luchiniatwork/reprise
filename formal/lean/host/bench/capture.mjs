// Private fixture generation, outside all timing regions. Reuse the incumbent
// scripts, including their expectations for refusals, worker captures and cuts.
import assert from 'node:assert/strict';
import { inputs } from '../../bench/inputs.mjs';

function commands({ journal: { entries, definition } }) {
  return entries.map(({ position, timeline: ref, revision, cause, decision }) => {
    if (position && cause.recorded.kind !== 'event') return null;
    const commandId = 'turn-' + position;
    const request = position === 0
      ? { v: 1, op: 'create', ref, version: definition.version, commandId, input: cause.input }
      : { v: 1, op: 'send', ref, epoch: '1', expectedRevision: String(entries[position - 1].revision),
          commandId, event: cause.recorded.event };
    const response = { v: 1, op: 'receipt', commandId, epoch: '1', revision: String(revision),
      ...(decision.outcome === 'accepted' ? { outcome: 'committed' }
        : { outcome: 'rejected', reason: decision.outcome }) };
    return { request, response };
  });
}

const flags = process.argv.slice(2);
assert.ok(!flags.length || (flags.length === 1 && flags[0] === '--lean-inputs'));
const cases = await inputs(flags.length === 1);
assert.deepEqual(cases.map(({ name, flow, expected }) =>
  [name, expected.journal.entries.length, flow.revision, expected.suffix.entries.length]), [
  ['booking', 5, 2, 2], ['order', 3, 1, 1], ['proof', 4, 1, 2], ['retry', 14, 3, 10],
]);
console.log(JSON.stringify(cases.map(({ name, flow, expected }) => ({
  name, timeline: flow.timeline, input: flow.input, causes: flow.causes, revision: flow.revision,
  journal: expected.journal, genesis: expected.genesis, suffix: expected.suffix, commands: commands(expected),
}))));
