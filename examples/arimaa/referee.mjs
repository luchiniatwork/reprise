// Trusted, deterministic history queries. Only the native chart can accept an
// action. Never use the test oracle or a parsed move list to supply a verdict.
const key = (player, board) => `${player}:${board.join(',')}`;
export const root = snapshot => snapshot.actors[0];

export function visits() {
  const counts = new Map();
  let lastPly = -1;
  return {
    observe(decision) {
      if (decision.outcome !== 'accepted') return;
      const { context, value } = root(decision.snapshot);
      // Initial full setup, then each committed handoff. A worker reply,
      // CANCEL or rejected attempt cannot record a second visit for this ply.
      if (!['turn', 'survey'].includes(value[0]) || context.ply === lastPly) return;
      if (context.used !== 0 || context.ply !== lastPly + 1) throw Error('Missing turn boundary');
      lastPly = context.ply;
      const id = key(context.player, context.board);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    },
    count(player, board) {
      const visitsFor = side => counts.get(key(side, board)) ?? 0;
      return player === 'either' ? visitsFor('g') + visitsFor('s') : visitsFor(player);
    },
  };
}

// A superset: include frozen pieces, weak attackers and backwards steps. The
// graph and occupancy prune impossible addresses, not strength or turn rules.
function* candidates({ player, sign, board, used }, edges) {
  const own = board.flatMap((v, i) => v * sign > 0 ? [i] : []);
  for (const from of own) {
    for (const to of edges[from]) if (!board[to]) yield { type: 'STEP', player, from, to };
  }
  if (used > 2) return;
  for (const from of own) {
    for (const enemy of edges[from]) {
      if (board[enemy] * sign >= 0) continue;
      for (const to of edges[enemy]) if (!board[to]) yield { type: 'PUSH', player, from, enemy, to };
      for (const to of edges[from]) if (!board[to]) yield { type: 'PULL', player, from, enemy, to };
    }
  }
}

const done = (snapshot, result) => {
  const { id, generation } = root(snapshot).pending[0];
  return { kind: 'done', id, generation, result, receipt: {} };
};

function accepted(decision) {
  if (decision.outcome !== 'accepted') throw Error(`Referee probe failed: ${decision.error ?? decision.outcome}`);
  return decision.snapshot;
}

// Every probe uses a fresh immutable checkpoint. No speculative decision,
// including the optimistic opening of the next turn, is appended to the writer.
export function referee(kernel, definition, history) {
  const step = (snapshot, recorded) => kernel.step(definition, snapshot, recorded);
  const count = actor => ({ count: history.count(actor.pending[0].request.next, actor.context.board) });

  async function tryEvent(snapshot, event) {
    const decision = await step(snapshot, { kind: 'event', event });
    if (decision.outcome === 'denied') return null;
    const next = accepted(decision);
    const actor = root(next);
    if (actor.value[0] !== 'counting') return next;
    return accepted(await step(next, done(next, count(actor))));
  }

  async function survey(snapshot) {
    const first = accepted(await step(snapshot, done(snapshot, { canAct: true, canEnd: true })));
    const seen = new Map();
    let canAct = false;
    async function search(current) {
      const { context } = root(current);
      const id = key(context.player, context.board);
      // The current player and starting board are fixed. A path arriving
      // with fewer steps spent covers every continuation of a longer path.
      if ((seen.get(id) ?? 5) <= context.used) return false;
      seen.set(id, context.used);
      for (const command of candidates(context, definition.catalogs.edges.value)) {
        const next = await tryEvent(current, command);
        if (!next) continue;
        canAct = true;
        if (await tryEvent(next, { type: 'END', player: context.player })) return true;
        if (root(next).context.used < 4 && await search(next)) return true;
      }
      return false;
    }
    const canEnd = await search(first);
    return { canAct, canEnd };
  }
  return {
    tryEvent,
    async answer(snapshot) {
      const actor = root(snapshot);
      switch (actor.value[0]) {
        case 'counting': return done(snapshot, count(actor));
        case 'survey': return done(snapshot, await survey(snapshot));
        default: throw Error('Unexpected referee request');
      }
    },
  };
}
