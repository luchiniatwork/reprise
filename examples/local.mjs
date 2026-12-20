// bun examples/local.mjs — recorded data only. No adapters or dispatch.
import { importJournal } from '../src/runtime.ts';
import { bookingHistory, orderHistory, reserve } from './histories.ts';

export { bookingHistory, orderHistory, reserve };

if (import.meta.main) {
  const original = await bookingHistory();
  const saved = JSON.stringify(await original.export());
  const restored = await importJournal(JSON.parse(saved));
  for (const entry of restored.replay().entries) {
    console.log(`r${entry.revision}`, entry.decision.projection.value, entry.cause.recorded?.receipt ?? '');
  }
  for (const revision of [1, 3]) {
    const from = restored.at(revision);
    console.log(`r${revision} pending:`, from.pending[0].src, from.pending[0].request,
      '→ replay:', restored.replay({ from, to: 4 }).checkpoint.decision.projection.value);
  }
  const sandbox = original.fork(0, 'sandbox/A2');
  reserve(sandbox, 'A2', 'fake-R', 'fake-M');
  console.log('sandbox:', sandbox.getSnapshot().view, 'original:', original.getSnapshot().view);
  if (saved !== JSON.stringify(await original.export())) throw new Error('Original history changed');

  const shipped = await orderHistory();
  const alternate = shipped.fork(1, 'sandbox/cancel');
  alternate.send({ type: 'CANCEL' });
  console.log('Order:', shipped.replay().checkpoint.decision.projection.value, 'sandbox:', alternate.getSnapshot().value);
  const search = shipped.fork(0, 'sandbox/paths').explore({
    samples: ['PAYMENT_RECEIVED', 'CANCEL', 'DISPATCHED'].map(type => ({ recorded: { kind: 'event', event: { type } } })),
    maxDepth: 3, maxStates: 10, maxSteps: 20,
  });
  for (const node of search.nodes) {
    console.log(node.decision.projection.value, 'via', node.path.map(i => search.samples[i].recorded.event.type));
  }
}
