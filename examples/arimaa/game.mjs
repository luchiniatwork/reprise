import { author } from '../../formal/lean/cedar/machine.mjs';
import original from '../arimaa-v1.cedar.json';
import revised from '../arimaa-v2.cedar.json';
import current from '../arimaa.cedar.json';
import bindings from '../arimaa.bindings.json';
import { referee, root, visits } from './referee.mjs';

function describe(snapshot) {
  const { context: c, value } = root(snapshot);
  return {
    revision: snapshot.revision, phase: value[0], player: c.player, ply: c.ply, steps: c.used,
    board: [...c.board], remaining: [...c.stock], previousOccurrences: c.prior, undoDepth: c.draft.length,
    losses: [c.firstLoss, c.loss], winner: c.winner, reason: c.reason,
  };
}

// One trusted local writer. Give players send/state only, not the kernel,
// journal, forks, worker replies or private checkpoints.
async function attach(kernel, definition, actor) {
  const journal = await actor.inspect();
  if (journal.definition.fingerprint !== definition.fingerprint) {
    await actor.close();
    throw Error('Wrong Arimaa definition');
  }
  const history = visits();
  for (const entry of journal.entries) history.observe(entry.decision);
  const judge = referee(kernel, definition, history);
  let snapshot = journal.entries.at(-1).decision.snapshot;
  let busy = false;

  async function settle() {
    const pending = root(snapshot).pending;
    if (!pending.length) return;
    const { result, receipt } = await judge.answer(snapshot);
    const effect = { ...pending[0], timeline: actor.timeline, actor: 0 };
    const { decision } = await actor.resolve(effect, { kind: 'done', result, receipt });
    if (decision.outcome !== 'accepted') throw Error(`Referee reply: ${decision.outcome}`);
    snapshot = decision.snapshot;
    history.observe(decision);
  }
  await settle(); // A verified prefix can end just before a local reply.

  return Object.freeze({
    state: () => describe(snapshot),
    async send(event) {
      if (busy) throw Error('Finish the current command before sending another');
      busy = true;
      try {
        await settle();
        const { decision } = await actor.send(event);
        if (decision.outcome === 'accepted') {
          snapshot = decision.snapshot;
          history.observe(decision);
          await settle();
        }
        return { outcome: decision.outcome, state: describe(snapshot) };
      } finally { busy = false; }
    },
    // Read-only notation disambiguation. END is the last command of a preview.
    async preview(actions) {
      let cursor = snapshot;
      const states = [];
      for (const action of actions) {
        cursor = await judge.tryEvent(cursor, action);
        if (!cursor) return null;
        states.push(describe(cursor));
      }
      return states;
    },
    async fork(revision, timeline) {
      return attach(kernel, definition, await actor.fork(revision, timeline));
    },
    replay: () => actor.replay(),
    export: () => actor.export(),
    close: () => actor.close(),
  });
}

// Scope the cache to one supervised process. Never substitute the current
// definition for a missing version or try another chart after rejection.
export function catalog(kernel) {
  const factories = new Map();
  return async version => {
    if (!factories.has(version)) {
      factories.set(version, await arimaa(kernel, version));
    }
    return factories.get(version);
  };
}

export async function arimaa(kernel, version = '3') {
  const source = [original, revised, current].find(chart => chart.version === version);
  if (!source) throw new Error('Unknown Arimaa rules version');
  const result = await author(kernel, source, bindings);
  if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
  return Object.freeze({
    version,
    async create(timeline) {
      const actor = await kernel.createActor({ timeline, input: {}, machine: result.machine, bindings });
      return attach(kernel, result.definition, actor);
    },
    async restore(archive) {
      return attach(kernel, result.definition, await kernel.importJournal(archive));
    },
  });
}
