// Independent reference for tests only. Do not import chart data or the referee.
const neighbors = Array.from({ length: 64 }, (_, i) => {
  const file = i % 8, rank = Math.floor(i / 8);
  return [[file - 1, rank], [file + 1, rank], [file, rank - 1], [file, rank + 1]]
    .filter(([x, y]) => x >= 0 && x < 8 && y >= 0 && y < 8).map(([x, y]) => y * 8 + x);
});
const opposite = player => player === 'g' ? 's' : 'g';
const friendly = (a, b) => a !== 0 && Math.sign(a) === Math.sign(b);

export function actions(board, player, remaining, onlyFrom) {
  if (remaining < 1) return [];
  const side = player === 'g' ? 1 : -1, options = [];
  const sources = onlyFrom === undefined ? board.keys() : [onlyFrom];
  for (const from of sources) {
    const rank = board[from];
    if (Math.sign(rank) !== side) continue;
    const around = neighbors[from];
    const enemies = around.filter(i => Math.sign(board[i]) === -side);
    if (!around.some(i => friendly(rank, board[i])) && enemies.some(i => Math.abs(board[i]) > Math.abs(rank))) continue;
    const empty = around.filter(i => board[i] === 0);
    for (const to of empty) {
      if (Math.abs(rank) === 1 && Math.sign(to - from) !== side && Math.abs(to - from) === 8) continue;
      options.push({ type: 'STEP', player, from, to });
    }
    if (remaining < 2) continue;
    for (const enemy of enemies) {
      if (Math.abs(rank) <= Math.abs(board[enemy])) continue;
      for (const to of empty) options.push({ type: 'PULL', player, from, enemy, to });
      for (const to of neighbors[enemy]) if (board[to] === 0) options.push({ type: 'PUSH', player, from, enemy, to });
    }
  }
  return options;
}

export function apply(board, { type, from, to, enemy }) {
  const next = [...board], losses = [], drops = [];
  function step(a, b) {
    let drop = -1;
    next[b] = next[a];
    next[a] = 0;
    for (const trap of [18, 21, 42, 45]) {
      if (next[trap] !== 0 && !neighbors[trap].some(i => friendly(next[trap], next[i]))) {
        drop = trap;
        losses.push(trap);
        next[trap] = 0;
      }
    }
    drops.push(drop);
  }
  if (type === 'PUSH') { step(enemy, to); step(from, enemy); }
  else { step(from, to); if (type === 'PULL') step(enemy, from); }
  return { board: next, losses, drops: drops.length === 1 ? [-1, ...drops] : drops, cost: drops.length };
}

export function pastCount(history, board, player) {
  return history.filter(row => row.player === player && row.board.every((p, i) => board[i] === p)).length;
}

export function verdict(history, board, mover, version = '3', prior = 0) {
  const player = opposite(mover);
  const goal = p => p === 'g' ? board.slice(56).includes(1) : board.slice(0, 8).includes(-1);
  for (const winner of [mover, player]) if (goal(winner)) return { winner, reason: 'goal' };
  if (version === '3') {
    for (const loser of [player, mover]) {
      if (!board.includes(loser === 'g' ? 1 : -1)) return { winner: opposite(loser), reason: 'elimination' };
    }
  } else {
    if (!board.some(piece => Math.abs(piece) === 1)) return { winner: '', reason: 'draw' };
    if (prior >= 2) return { winner: player, reason: 'repetition' };
  }
  const first = actions(board, player, 4);
  if (!first.length) return { winner: mover, reason: 'immobilization' };
  if (version !== '3') return null;
  function reply(state, moves, left) {
    return moves.some(action => {
      const next = apply(state, action);
      if (next.board.some((p, i) => p !== board[i]) && pastCount(history, next.board, mover) < 2) return true;
      return left > next.cost && reply(next.board, actions(next.board, player, left - next.cost), left - next.cost);
    });
  }
  return reply(board, first, 4) ? null : { winner: mover, reason: 'repetition' };
}
