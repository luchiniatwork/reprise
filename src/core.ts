import { PROFILE, type Decision, type Definition, type Fields, type Snapshot, type TraceEntry } from './contract.ts';
import { Failure } from './core/evaluate.ts';
import { readInput } from './core/ingress.ts';
import { increment, initial } from './core/tree.ts';
import { Turn } from './core/turn.ts';

// V1 remains a single actor with a scalar leaf, at most one worker and no tree
// metadata. Share the reaction algorithm, not the persisted format or profile.
function run(definition: Definition, input: Fields, previous: Snapshot | null, recorded?: unknown): Decision {
  const draft = initial(definition, { ...input });
  const actor = draft.actors[0];
  if (previous) {
    const { context, status, value, pending, generation } = previous;
    actor.context = { ...context };
    actor.status = status;
    actor.value = [value];
    if (pending) actor.pending.push({ ...pending, request: Object.freeze({ ...pending.request }) });
    draft.generation = generation;
  }
  const turn = new Turn(definition, draft);
  const project = (revision: number) => ({ ...turn.chart(0).project(actor, revision), value: actor.value[0] });
  const projection = previous && project(previous.revision);
  const trace = () => turn.trace.map(({ actor: _id, ...entry }) => entry as TraceEntry);
  const unchanged = () => ({ snapshot: previous, projection, intents: [] as [], trace: trace() });
  try {
    if (previous) {
      const outcome = turn.step(recorded);
      if (outcome) return { outcome, ...unchanged() };
    } else turn.initialize();
    const revision = previous ? increment(previous.revision) : 0;
    const snapshot = {
      fingerprint: definition.fingerprint, revision, status: actor.status, value: actor.value[0],
      input: actor.input, context: actor.context, generation: draft.generation, pending: actor.pending[0] ?? null,
    };
    const intents = turn.intents.map(({ actor: _id, ...intent }) => intent);
    return { outcome: 'accepted', snapshot, projection: project(revision), intents, trace: trace() };
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { outcome: 'failed', error: error.code, ...unchanged() };
  }
}

export function initialize(definition: Definition, input: unknown): Decision {
  const fields = definition.profile === PROFILE && readInput(input, definition.input);
  if (!fields) return { outcome: 'invalid', snapshot: null, projection: null, intents: [], trace: [] };
  return run(definition, fields, null);
}

export function step(definition: Definition, snapshot: Snapshot, recorded: unknown): Decision {
  if (definition.profile !== PROFILE || snapshot.fingerprint !== definition.fingerprint) {
    return { outcome: 'invalid', snapshot, projection: null, intents: [], trace: [] };
  }
  return run(definition, snapshot.input, snapshot, recorded);
}
