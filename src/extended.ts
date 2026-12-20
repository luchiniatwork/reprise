import { canonical, compare, Invalid, manifest } from './compiler/data.ts';
import { treeDefinition } from './compiler/definition.ts';
import { Failure } from './core/evaluate.ts';
import { readInput } from './core/ingress.ts';
import { increment, initial, type Draft } from './core/tree.ts';
import { Turn } from './core/turn.ts';
import { PROFILE, type CompileResult, type Decision, type Definition, type Snapshot } from './extended-contract.ts';

export * from './extended-contract.ts';

export async function compile(machine: unknown, bindings: unknown = { format: 'bindings/1', workers: {} }): Promise<CompileResult> {
  try {
    const source = JSON.parse(canonical({ machine, bindings }));
    const definition = await treeDefinition(source.machine, manifest(source.bindings));
    return { ok: true, definition };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    const diagnostics = error.diagnostics.sort((a, b) => compare(a.path, b.path) || compare(a.code, b.code));
    return { ok: false, diagnostics };
  }
}

function publish(decision: Decision): Decision {
  const stack: unknown[] = [decision];
  while (stack.length) {
    const next = stack.pop();
    if (next && typeof next === 'object' && !Object.isFrozen(next)) {
      Object.freeze(next);
      for (const item of Object.values(next)) stack.push(item);
    }
  }
  return decision;
}

// Compatibility, not authentication. Hosts must supply trusted, settled data.
function compatible(definition: Definition, snapshot: Snapshot) {
  if (definition.profile !== PROFILE || snapshot.profile !== PROFILE || snapshot.fingerprint !== definition.fingerprint) return false;
  const definitions = new Map<number, Definition>();
  for (const actor of snapshot.actors) {
    const machine = actor.incarnation === 0 ? definition : definitions.get(actor.parent!)?.children[actor.slot!];
    if (!machine || machine.profile !== PROFILE || machine.fingerprint !== actor.fingerprint) return false;
    definitions.set(actor.incarnation, machine);
  }
  return true;
}

function run(definition: Definition, draft: Draft, previous: Snapshot | null, recorded?: unknown): Decision {
  const turn = new Turn(definition, draft);
  const root = turn.chart(0);
  const { trace, intents } = turn;
  const unchanged = () => ({
    snapshot: previous, projection: previous && root.project(previous.actors[0], previous.revision), trace, intents: [] as [],
  });
  try {
    if (previous) {
      const outcome = turn.step(recorded);
      if (outcome) return publish({ outcome, ...unchanged() });
      draft.revision = increment(previous.revision);
    } else turn.initialize();
    return publish({
      outcome: 'accepted', snapshot: { ...draft, profile: PROFILE },
      projection: root.project(draft.actors[0], draft.revision), intents, trace,
    });
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return publish({ outcome: 'failed', error: error.code, ...unchanged() });
  }
}

export function initialize(definition: Definition, input: unknown): Decision {
  const fields = definition.profile === PROFILE && readInput(input, definition.input);
  if (!fields) return publish({ outcome: 'invalid', snapshot: null, projection: null, intents: [], trace: [] });
  return run(definition, initial(definition, fields), null);
}

export function step(definition: Definition, snapshot: Snapshot, recorded: unknown): Decision {
  // Never freeze caller data, including on rejection after a JSON round trip.
  const encoded = canonical(snapshot);
  const previous: Snapshot = JSON.parse(encoded);
  if (!compatible(definition, previous)) {
    return publish({ outcome: 'invalid', snapshot: previous, projection: null, intents: [], trace: [] });
  }
  return run(definition, JSON.parse(encoded), previous, recorded);
}
