import { canonical } from '../compiler/data.ts';
import { step } from '../core.ts';
import { importJournal, type Archive, type Journal } from '../runtime.ts';
import { copy, keys, requireData } from '../runtime/decision.ts';
import { COUNTEREXAMPLE, type Companion, type Counterexample } from './contract.ts';
import { checkRun } from './run.ts';

// Both discovery and opening a file require an independent, complete replay.
export async function reproduce(archive: Archive, companion: unknown, id: string) {
  const actor = await importJournal(archive);
  const journal = actor.inspect();
  const checked = await checkRun(journal, companion);
  requireData(checked.ok, 'Invalid counterexample properties');
  const rule = checked.results.find(rule => rule.id === id);
  requireData(rule?.status === 'Violated', 'Counterexample did not reproduce');
  const artifact: Counterexample = {
    format: COUNTEREXAMPLE, archive, companion: companion as Companion,
    identity: checked.identity, journalDigest: checked.digest, rule,
  };
  return { actor, journal, artifact };
}

function portableInputs({ entries, definition, machine, bindings }: Journal, rule: Counterexample['rule']) {
  const turns: { input: unknown }[] = [];
  const omittedPositions: number[] = [];
  for (const { position, cause, decision } of entries) {
    if (position > rule.firstFailure.position) break;
    if ('input' in cause) {
      turns.push({ input: cause.input });
      continue;
    }
    // The core has neither timeline nor request capture checks. Dropping the
    // wrapper could change a refusal into a successful (history-changing) step.
    if (decision.outcome !== 'accepted') {
      const bare = step(definition, entries[position - 1].decision.snapshot!, cause.recorded);
      if (canonical(decision) !== canonical(bare)) {
        omittedPositions.push(position);
        continue;
      }
    }
    turns.push({ input: cause.recorded });
  }
  const draft = {
    format: 'statechart-case/1', name: `${definition.id}: ${rule.id}`,
    machine: { inline: machine }, bindings: { inline: bindings }, turns,
  };
  return { draft, omittedPositions };
}

export async function openCounterexample(value: unknown) {
  const data = copy(value) as Counterexample;
  requireData(keys(data, 'format', 'archive', 'companion', 'identity', 'journalDigest', 'rule')
    && data.format === COUNTEREXAMPLE && typeof data.rule?.id === 'string', 'Invalid counterexample document');
  const { actor, journal, artifact } = await reproduce(data.archive, data.companion, data.rule.id);
  requireData(canonical(data) === canonical(artifact), 'Counterexample metadata mismatch');
  const { rule, companion, identity, journalDigest } = artifact;
  const { revision } = rule.firstFailure;
  const previous = revision === 0 ? null : { position: actor.at(revision - 1).position, revision: revision - 1 };
  return { actor, rule, companion, identity, journalDigest, previous, ...portableInputs(journal, rule) };
}

export type OpenCounterexample = Awaited<ReturnType<typeof openCounterexample>>;
