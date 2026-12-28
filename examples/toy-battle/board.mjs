// Photo orientation: red at the top, blue at the bottom. No path along the river.
export const players = ['red', 'blue'];
export const bridges = ['left', 'centre', 'right'];
export const castles = players.flatMap(p => [p + 'CastleL', p + 'CastleR']);
export const bases = [...bridges, ...castles];
export const regions = [];
const paths = [];
for (const p of players) {
  regions.push({ medals: 3, bases: [p + 'GateL', p + 'GateR', p + 'InnerL', p + 'InnerR', 'centre'] });
  for (const [side, bridge] of [['L', 'left'], ['R', 'right']]) {
    const gate = p + 'Gate' + side, inner = p + 'Inner' + side, castle = p + 'Castle' + side;
    bases.push(gate, inner);
    paths.push([p + 'HQ', gate], [gate, inner], [inner, castle], [castle, bridge],
      [inner, bridge], [inner, 'centre']);
    regions.push({ medals: 1, bases: [inner, castle, bridge] });
  }
}
for (const [side, bridge] of [['L', 'left'], ['R', 'right']]) {
  regions.push({ medals: 2, bases: ['redInner' + side, 'blueInner' + side, bridge, 'centre'] });
}
export const slots = [...bases, 'redHQ', 'blueHQ'];
export const adjacent = Object.fromEntries(slots.map(s => [s, []]));
for (const [a, b] of paths) {
  adjacent[a].push(b);
  adjacent[b].push(a);
}
