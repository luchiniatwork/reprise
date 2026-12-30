const offsets = { n: 8, s: -8, e: 1, w: -1 };
const directions = new Map(Object.entries(offsets).map(([d, n]) => [n, d]));
export const symbols = '.RCDHME';
export function piece(rank) {
  return rank < 0 ? symbols[-rank].toLowerCase() : symbols[rank];
}
export function square(name) {
  if (!/^[a-h][1-8]$/.test(name)) throw Error('Expected a square from a1 to h8');
  return name.charCodeAt(0) - 97 + (Number(name[1]) - 1) * 8;
}
export const coord = i => 'abcdefgh'[i % 8] + (1 + Math.floor(i / 8));

// Format from the chart's reported loss squares, never infer trap safety here.
export function actionText(before, command, after) {
  const { type, from, to, enemy } = command;
  const paths = type === 'STEP' ? [[from, to]] : type === 'PUSH' ? [[enemy, to], [from, enemy]] : [[from, to], [enemy, from]];
  const capture = type === 'STEP' ? after.losses.slice(1) : after.losses;
  const board = [...before.board], tokens = [];
  for (const [i, [src, dst]] of paths.entries()) {
    tokens.push(piece(board[src]) + coord(src) + directions.get(dst - src));
    board[dst] = board[src];
    board[src] = 0;
    if (capture[i] >= 0) {
      tokens.push(piece(board[capture[i]]) + coord(capture[i]) + 'x');
      board[capture[i]] = 0;
    }
  }
  return tokens.join(' ');
}

export function owner(token) { return token[0] === token[0].toUpperCase() ? 'g' : 's'; }

// An own/enemy/own sequence can mean pull + step or step + push. Enumerate
// complete partitions, not a greedy interpretation of the first two tokens.
function* partitions(steps, player, i = 0) {
  if (i === steps.length) { yield []; return; }
  const a = steps[i], b = steps[i + 1];
  if (a.side === player) {
    for (const rest of partitions(steps, player, i + 1)) {
      yield [{ type: 'STEP', player, from: a.from, to: a.to }, ...rest];
    }
  }
  if (b && b.side !== a.side && b.to === a.from) {
    const [ours, theirs] = a.side === player ? [a, b] : [b, a];
    const type = a.side === player ? 'PULL' : 'PUSH';
    for (const rest of partitions(steps, player, i + 2)) {
      yield [{ type, player, from: ours.from, enemy: theirs.from, to: a.to }, ...rest];
    }
  }
}

export function alternatives(player, body) {
  const steps = body.split(' ').filter(t => !t.endsWith('x')).map(t => {
    const from = square(t.slice(1, 3));
    return { from, to: from + offsets[t[3]], side: owner(t) };
  });
  return partitions(steps, player);
}
