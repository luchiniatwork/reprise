import assert from 'node:assert/strict';
import { withLean } from '../../../src/lean.ts';
import { compileRecord, checkArchive, checkRecord } from '../../../examples/arimaa/check.mjs';
import { parseRecord } from '../../../examples/arimaa/notation.mjs';

await withLean(async kernel => {
  const { definition, machine } = await compileRecord(kernel);
  const check = text => checkRecord(kernel, definition, text);
  const prefix = '1w Ra2\n1b ra7\n2g Ra2n\n2s ra7s';
  assert.deepEqual(await check(prefix), { lines: 4, ending: null, next: '3g' });
  const revised = prefix + '\n3g takeback\n2s takeback\n2g Ra2e\n2s resigns';
  assert.deepEqual(await check(revised), { lines: 8, ending: 'resigns', next: null });
  await assert.rejects(check(revised + '\n3g Ra2n'), /line 9: record already closed/);
  await assert.rejects(check('1g takeback'), /line 1:/);
  await assert.rejects(check('1g Ra2\n1g Rh2'), /line 2: expected 1s/);
  await assert.rejects(check('1g Ra2n'), /line 1: expected 1g placement/);
  await assert.rejects(check(prefix + '\n3g Ra2'), /line 5: expected 3g move/);
  assert.deepEqual(await checkArchive(kernel, definition, ['id\tmovelist', 'a\t1g Ra2\\n1s rh7', 'b\t1g Ra2\\n1s lost']),
    { records: 2, lines: 4, closed: 1 });
  await assert.rejects(checkArchive(kernel, definition, ['movelist', '1s ra7']), /archive row 2, line 1:/);

  const actor = await kernel.createActor({ timeline: 'notation/sample', machine, input: {} });
  for (const { event } of parseRecord(revised).moves) assert.equal((await actor.send(event)).decision.outcome, 'accepted');
  const restored = await kernel.importJournal(await actor.export());
  assert.deepEqual((await restored.replay()).entries, (await actor.inspect()).entries);
  const alternate = await restored.fork(4, 'notation/alternate');
  await alternate.send(parseRecord('3g lost').moves[0].event);
  assert.equal((await alternate.getSnapshot()).view.ending, 'lost');
  assert.equal((await restored.getSnapshot()).view.ending, 'resigns');
});
console.log('Arimaa records: chronology, takebacks, archive rows, journal replay and fork passed');
