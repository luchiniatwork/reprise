// bun examples/local.mjs [--lean] — recorded data only. No adapters or dispatch.
import { bookingHistory, orderHistory, reserve } from './histories.ts';

export { bookingHistory, orderHistory, reserve };

async function demo(original, shipped, restore, fakeBooking) {
  const saved = JSON.stringify(await original.export());
  const restored = await restore(JSON.parse(saved));
  for (const entry of (await restored.replay()).entries) {
    console.log(`r${entry.revision}`, entry.decision.projection.value, entry.cause.recorded?.receipt ?? '');
  }
  for (const revision of [1, 3]) {
    const from = await restored.at(revision);
    console.log(`r${revision} pending:`, from.pending[0].src, from.pending[0].request,
      '→ replay:', (await restored.replay({ from, to: 4 })).checkpoint.decision.projection.value);
  }
  const sandbox = await original.fork(0, 'sandbox/A2');
  await fakeBooking(sandbox, 'A2', 'fake-R', 'fake-M');
  console.log('sandbox:', (await sandbox.getSnapshot()).view, 'original:', (await original.getSnapshot()).view);
  if (saved !== JSON.stringify(await original.export())) throw new Error('Original history changed');

  const alternate = await shipped.fork(1, 'sandbox/cancel');
  await alternate.send({ type: 'CANCEL' });
  console.log('Order:', (await shipped.replay()).checkpoint.decision.projection.value, 'sandbox:', (await alternate.getSnapshot()).value);
  const search = await (await shipped.fork(0, 'sandbox/paths')).explore({
    samples: ['PAYMENT_RECEIVED', 'CANCEL', 'DISPATCHED'].map(type => ({ recorded: { kind: 'event', event: { type } } })),
    maxDepth: 3, maxStates: 10, maxSteps: 20,
  });
  for (const node of search.nodes) {
    console.log(node.decision.projection.value, 'via', node.path.map(i => search.samples[i].recorded.event.type));
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (!args.length) {
    const { importJournal } = await import('../src/runtime.ts');
    await demo(await bookingHistory(), await orderHistory(), importJournal, reserve);
  } else if (args.length === 1 && args[0] === '--lean') {
    const { withLean } = await import('../src/lean.ts');
    const { sharedExamples, reserveSeat } = await import('./lean-histories.ts');
    await withLean(async kernel => {
      const { booking, order } = await sharedExamples(kernel);
      await demo(booking, order, kernel.importJournal, reserveSeat);
    });
  } else throw new Error('Usage: bun examples/local.mjs [--lean]');
}
