// Notation only. Never infer a board change or a match result from a token.
const pieces = 'EMHDCRemhdcr';
const side = { g: 'g', s: 's', w: 'g', b: 's' };
const delimiter = '-=+=-';
const linesOf = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');

function invalid(line, detail) {
  throw new SyntaxError(`line ${line}: ${detail}`);
}

function header(text, line) {
  const [label, ...tokens] = text.trim().split(/\s+/);
  const match = /^([1-9]\d*)([gswb])$/.exec(label);
  if (!match || !Number.isSafeInteger(Number(match[1]))) invalid(line, 'invalid move label');
  return { number: Number(match[1]), side: side[match[2]], tokens };
}

function steps(tokens, line) {
  let count = 0;
  for (const token of tokens) {
    if (!/^[EMHDCRemhdcr][a-h][1-8][neswx]$/.test(token)) invalid(line, 'invalid step or removal');
    if (token.endsWith('x')) {
      if (!count) invalid(line, 'removal before a step');
    } else if (++count > 4) invalid(line, 'more than four steps');
  }
}

function move(text, line) {
  const { number, side, tokens } = header(text, line);
  if (!tokens.length) invalid(line, 'missing move body');
  const body = tokens.join(' ');
  let kind;
  if (['takeback', 'resigns', 'lost'].includes(body)) kind = body;
  else if (tokens.every(t => /^[EMHDCRemhdcr][a-h][1-8]$/.test(t))) kind = 'placement';
  else {
    steps(tokens, line);
    kind = 'steps';
  }
  return { line, event: { type: 'LINE', number, side, kind, text: body } };
}

export function parseRecord(text) {
  const lines = linesOf(text);
  const tags = new Map(), moves = [];
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    if (!lines[i].trim()) continue;
    const tag = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!tag) {
      moves.push(move(lines[i], line));
      continue;
    }
    if (moves.length) invalid(line, 'tag after moves');
    const name = tag[1] === 'White' ? 'Gold' : tag[1] === 'Black' ? 'Silver' : tag[1];
    if (tags.has(name)) invalid(line, 'duplicate tag');
    let value = tag[2];
    if (value === delimiter) {
      const start = i + 1;
      while (++i < lines.length && !lines[i].startsWith(delimiter)) { /* keep embedded blank lines */ }
      if (i === lines.length) invalid(line, 'unterminated multiline tag');
      value = lines.slice(start, i).join('\n');
    }
    tags.set(name, value);
  }
  if (!moves.length) invalid(lines.length, 'no moves');
  return { tags, moves };
}

export function parsePosition(text) {
  const lines = linesOf(text.trimEnd());
  const { number, side, tokens } = header(lines[0], 1);
  steps(tokens, 1);
  if (lines.length !== 12) invalid(1, 'expected a header, framed board and file labels');
  const squares = {};
  for (const i of [1, 10]) {
    if (!/^\+?-{17}\+?$/.test(lines[i].trim())) invalid(i + 1, 'invalid board frame');
  }
  if (lines[11].trim().split(/\s+/).join(' ') !== 'a b c d e f g h') invalid(12, 'invalid file labels');
  for (let i = 2; i < 10; i++) {
    const row = /^([1-8])\| ((?:. ){8})\|$/.exec(lines[i].trim());
    if (!row || Number(row[1]) !== 10 - i) invalid(i + 1, 'invalid rank or spacing');
    for (let file = 0; file < 8; file++) {
      const square = 'abcdefgh'[file] + row[1], piece = row[2][file * 2];
      if (piece === ' ') continue;
      if ('xX'.includes(piece) && /^[cf][36]$/.test(square)) continue;
      if (!pieces.includes(piece)) invalid(i + 1, 'invalid board symbol');
      squares[square] = piece;
    }
  }
  return { number, side, steps: tokens, squares };
}
