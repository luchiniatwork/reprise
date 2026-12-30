import { expect, test } from 'bun:test';
import { parsePosition, parseRecord } from '../examples/arimaa/notation.mjs';
import { moveLists } from '../examples/arimaa/archive.mjs';

test('score sheets normalize historical labels without changing the sequence of annotations', () => {
  const input = ['White: A', 'Black: B', 'Chat: -=+=-', '2s Black: hello', '', '2s White: hi', '-=+=-',
    '', '1w Ha2', '1b rb7', '2g rb3e rc3x Hb2n Ha1n Ha2n'].join('\r\n');
  const { tags, moves } = parseRecord(input);
  expect([...tags]).toEqual([['Gold', 'A'], ['Silver', 'B'], ['Chat', '2s Black: hello\n\n2s White: hi']]);
  expect(moves.map(m => m.event.side)).toEqual(['g', 's', 'g']);
  expect(moves[2]).toEqual({ line: 11, event: {
    type: 'LINE', number: 2, side: 'g', kind: 'steps', text: 'rb3e rc3x Hb2n Ha1n Ha2n',
  } });
});

test('notation rejects malformed input rather than silently skipping it', () => {
  for (const text of ['1g ...', '0s ra7', '1g', '1g Qi9', '2s ra7n Ma2', '2g Md2x', '2g ra7s ra6s ra5s ra4s ra3s',
    'Gold: A\nWhite: B\n1g Ra2', 'Chat: -=+=-\n1g Ra2', '1g Ra2\nDate: 2001']) {
    expect(() => parseRecord(text)).toThrow(/line [0-9]+:/);
  }
});

test('position parser keeps in-progress steps and the orientation of the board', () => {
  const frame = ' +-----------------+';
  const rows = ['.......r', '........', '..x..X..', '........', '........', '..R..x..', '........', 'E.......'];
  const text = ['7w Da1n Cc1n', frame, ...rows.map((row, i) =>
    (8 - i) + '| ' + [...row.replaceAll('.', ' ')].join(' ') + ' |'), frame, '   a b c d e f g h'].join('\n');
  expect(parsePosition(text)).toEqual({ number: 7, side: 'g', steps: ['Da1n', 'Cc1n'], squares: { h8: 'r', c3: 'R', a1: 'E' } });
  expect(() => parsePosition(text.replace('7|', '6|'))).toThrow('rank');
  expect(() => parsePosition(text.replace('E', 'x'))).toThrow('symbol');
});

async function extract(lines) {
  const out = [];
  for await (const row of moveLists(lines)) out.push(row);
  return out;
}

test('archive reader accepts escaped and quoted newlines and drops unrelated fields', async () => {
  const rows = ['id\tmovelist\tchat', '42\t1g Ra2\\n1s rh7\tprivate', '43\t"1w Ra2', '1b rh7"\t"private\tchat"'];
  expect(await extract(rows)).toEqual([{ row: 2, text: '1g Ra2\n1s rh7' }, { row: 3, text: '1w Ra2\n1b rh7' }]);
  await expect(extract(['id\tresult'])).rejects.toThrow('movelist');
  await expect(extract(['id\tmovelist', 'a'])).rejects.toThrow('row 2');
  await expect(extract(['movelist', '"1g Ra2'])).rejects.toThrow('unterminated');
});
