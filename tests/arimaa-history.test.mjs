import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveText, moveLists } from '../examples/arimaa/archive.mjs';
import { openResults, periods, records } from '../examples/arimaa/corpus.mjs';
import { agree } from '../examples/arimaa/audit.mjs';
import { prepare, screen, classify } from '../examples/arimaa/screen.mjs';

const setup = '1w Ra1 Rb1 Rc1 Rd1 Re1 Rf1 Rg1 Rh1 Ea2 Mb2 Hc2 Hd2 De2 Df2 Cg2 Ch2\\n' +
  '1b rh8 rg8 rf8 re8 rd8 rc8 rb8 ra8 eh7 mg7 hf7 he7 dd7 dc7 cb7 ca7';
const record = { id: '1', endts: 1750000000, result: 'b', termination: 'r', corrupt: '0', movelist: setup + '\\n2w resign\\n2b' };

test('archive-only normalization preserves step ordering and validates the final cursor', async () => {
  expect(archiveText(record.movelist)).toEqual({ text: setup.replace('\\n', '\n') + '\n2w resigns', cursor: '2b' });
  const rows = [];
  for await (const row of moveLists(['id\tmovelist', '1\t' + record.movelist])) rows.push(row);
  expect(rows[0].text).toBe(archiveText(record.movelist).text);
  expect(screen(record)).toMatchObject({ status: 'match', winner: 's', reason: 'resignation' });
  expect(screen({ ...record, result: 'w' }).status).toBe('victory');
  expect(prepare({ ...record, movelist: setup + '\\n3b' }).status).toBe('notation');
  expect(screen({ ...record, movelist: setup + '\\n2w Ea2n\\n2b takeback\\n2w resigns\\n2b' }).status).toBe('match');
});

test('classifications distinguish game rules, notation, historical evidence and server decisions', () => {
  const turn = body => screen({ ...record, movelist: setup + '\\n2w ' + body + '\\n2b' });
  expect(turn('Ea2e').status).toBe('illegal');
  expect(turn('Ea2n Ea3s').detail).toBe('null turn');
  expect(turn('Ea2n Rc3x').status).toBe('notation');
  expect(turn('Ea2z').status).toBe('notation');
  expect(turn('Ea2n').status).toBe('external'); // No invented resignation.
  expect(screen({ ...record, corrupt: '1', movelist: 'bad' }).status).toBe('corrupt');
  const goal = { ...record, termination: 'g' };
  const eliminated = { winner: 's', reason: 'elimination' };
  expect(classify(goal, eliminated, 3).status).toBe('victory');
  expect(classify({ ...goal, endts: 1213813799 }, eliminated, 3).status).toBe('historical');
  expect(classify({ ...goal, endts: 1213813800 }, eliminated, 3).status).toBe('victory');
  expect(classify({ ...goal, termination: 'm' }, { winner: 's', reason: 'repetition' }, 3).status).toBe('match');
  expect(classify({ ...goal, termination: 't' }, {}, 3).status).toBe('external');
  const matched = screen(record);
  expect(agree(matched, { ...matched, verified: true })).toBe(true);
  expect(agree(matched, { ...matched, verified: true, winner: 'g' })).toBe(false);
  expect(agree(matched, { ...matched, verified: false })).toBe(false);
  expect(agree(matched, { status: 'divergence' })).toBe(false);
});

test('cache pins period contents; progress is scoped by build and input, not game ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'reprise-history-'));
  const data = 'id\tendts\tresult\ttermination\tcorrupt\tmovelist\n1\t1\tw\tt\t0\t1w\n';
  const dir = join(root, '2002');
  mkdirSync(dir);
  const hash = createHash('sha256').update(data).digest('hex');
  writeFileSync(join(dir, 'source.json'), JSON.stringify({ rows: 1, movesSha256: hash }));
  writeFileSync(join(dir, 'moves.tsv'), data);
  const [part] = periods(root);
  const [row] = records(root, part);
  const db = openResults(root, 'engine-a');
  try {
    db.save(part, [{ row, check: { status: 'infrastructure' }, ms: 4 }]);
    expect(db.completed(part).size).toBe(0);
    expect(db.summary([part]).pending).toBe(1);
    db.save(part, [{ row, check: { status: 'external', verified: true }, ms: 15 }]);
    expect(db.completed(part).has(2)).toBe(true);
    expect(db.completed({ ...part, hash: 'new' }).size).toBe(0);
    expect(db.summary([part])).toMatchObject({ verifiedReplays: 1, pending: 0, counts: { external: 1 } });
    const changed = openResults(root, 'engine-b');
    try { expect(changed.completed(part).size).toBe(0); } finally { changed.close(); }
    writeFileSync(join(dir, 'moves.tsv'), data + 'x');
    expect(() => [...records(root, part)]).toThrow('Digest mismatch');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
