// Exercise the same private client through the guarded native and real Wasm transports.
import assert from 'node:assert/strict';
import { verificationExample } from '../../../../examples/counterexamples.mjs';
import { diagnostics, printing } from '../../../../tests/requests.fixture.mjs';

export async function reads(k) {
  assert(k.capabilities.features.includes('requests'));
  const printer = printing();
  printer.start.machine.input.code = 'id?';
  printer.start.input.code = null;
  const { results: [initial] } = await k.searchRequests(printer.start, printer.search, 'read-test');
  assert.deepEqual([initial.status, initial.firstFailure.position, initial.firstFailure.revision,
    initial.firstFailure.fault, initial.sampleIndexes], ['Violated', 0, null, 'null', []]);
  assert.equal(initial.archive.entries[0].decision.snapshot, null);

  const { start, search } = verificationExample('cleared-booking', { requests: true });
  const report = await k.searchRequests(start, search, 'read-test');
  assert.equal(report.evidence.executionModel, 'lean/reprise-local/1');
  const [failure] = report.results.filter(r => r.status === 'Violated');
  assert.equal(failure.id, '/machine/states/notifying/invoke/input/reservationId');
  assert.deepEqual(failure.sampleIndexes, [0, 2, 3]);
  const actor = await k.importJournal(failure.archive);
  const { entries } = await actor.inspect();
  const { decision, position, revision } = entries[3];
  assert.deepEqual([position, revision, decision.outcome, decision.error, decision.intents], [3, 2, 'failed', 'type', []]);
  assert.equal(entries[2].decision.snapshot.actors[0].context.reservationId, 'R7');
  assert.deepEqual(decision.snapshot, entries[2].decision.snapshot);
  // The speculative clear is invisible in the settled state. Both reads still occurred.
  assert.deepEqual((await actor.reads())[3], [
    { worker: 'notice', src: 'mail.confirm@1', field: 'customerId', fault: null },
    { worker: 'notice', src: 'mail.confirm@1', field: 'reservationId', fault: 'null' },
  ]);
  await actor.close();
  for (const [{ start, search }, position, assignment, kind] of diagnostics(true)) {
    const result = await k.searchRequests(start, search, 'read-test');
    const failed = result.results.find(r => r.status === 'Violated');
    assert.deepEqual([failed.firstFailure.position, failed.firstFailure.revision], [position, position === 0 ? null : 2]);
    assert.equal(failed.derivation.structural, true);
    const write = failed.derivation.writes.find(w => w.assignment === assignment);
    assert.deepEqual(write.from, { kind });
    if (assignment.endsWith('/entry/mutate/1')) {
      assert.deepEqual(failed.derivation.writes[0].from, { kind: 'literal' });
      assert.deepEqual(failed.firstFailure.route[0].assignments,
        ['/machine/states/printing/entry/mutate/0', assignment]);
    }
    assert(failed.firstFailure.route.some(row => row.position === position && row.assignments.includes(assignment)));
    assert.doesNotMatch(JSON.stringify([failed.derivation, failed.firstFailure]), /private-|readId|\$selectors|\$context/);
  }
  console.log('Request reads: failed initialization and ordered reads through rollback');
}
