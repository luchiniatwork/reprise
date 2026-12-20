import { canonical, pointer } from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import { record } from '../core/ingress.ts';
import { FORMAT, type Accepted, type Archive, type Checkpoint, type Entry, type Interval, type Journal } from './contract.ts';
import { checkTimeline, compileSource, copy, decide, keys, pending, requireData } from './decision.ts';

export class Divergence extends Error {
  constructor(readonly position: number, readonly cause: unknown, readonly path: string,
    readonly recorded: unknown, readonly computed: unknown) {
    super(`Replay diverged at position ${position}: ${path}`);
    this.name = 'Divergence';
  }
}

// Walk only mismatches. Evidence must not give the caller a mutable reference to the journal.
function compare(position: number, cause: unknown, path: string, recorded: unknown, computed: unknown) {
  if (canonical(recorded) === canonical(computed)) return;
  const stack = [{ path, recorded, computed }];
  while (stack.length) {
    const item = stack.pop()!;
    const { recorded: a, computed: b } = item;
    if (a === b) continue;
    if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
      const names = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of [...names].reverse()) {
        stack.push({ path: pointer(item.path, key), recorded: Object.getOwnPropertyDescriptor(a, key)?.value,
          computed: Object.getOwnPropertyDescriptor(b, key)?.value });
      }
    } else {
      throw new Divergence(position, copy(cause), item.path, a === undefined ? a : copy(a), b === undefined ? b : copy(b));
    }
  }
  throw new Divergence(position, copy(cause), path, copy(recorded), copy(computed));
}

export function writer(journal: Journal) {
  return journal.lineage[journal.lineage.length - 1].timeline;
}

function point(journal: Journal, position: number, decision: Accepted): Checkpoint {
  const timeline = writer(journal);
  return { position, timeline, profile: journal.definition.profile, revision: decision.snapshot.revision,
    decision, pending: pending(decision.snapshot, timeline) };
}

export function checkpoint(journal: Journal, revision: number): Checkpoint {
  const accepted = journal.entries.find(entry => entry.revision === revision);
  requireData(accepted?.decision.outcome === 'accepted', 'Unavailable revision');
  return point(journal, accepted.position, accepted.decision);
}

// Use the previous recomputed decision, not the recorded evidence. This is also the
// validation of all private checkpoint fields, including queues, counters and history.
function verify(journal: Journal, previous: Accepted | null, position: number): Entry {
  const expected = journal.entries[position];
  requireData(record(expected) && expected.position === position && record(expected.cause),
    `Missing or unavailable journal position ${position}`);
  const timeline = journal.lineage.findLast(part => part.after < position)!.timeline;
  const entry = decide(journal.definition, previous, timeline, position, expected.cause);
  compare(position, entry.cause, '', expected, entry);
  return entry;
}

export function replay(journal: Journal, interval: Interval) {
  requireData(record(interval), 'Invalid replay interval');
  const { from, to } = interval;
  const names = ['from', 'to'].filter(key => Object.hasOwn(interval, key));
  requireData(keys(interval, ...names), 'Unsupported replay option');
  let current: Checkpoint | null = null;
  if (from !== undefined) {
    requireData(record(from), 'Invalid checkpoint');
    current = checkpoint(journal, from.revision);
    compare(current.position, journal.entries[current.position].cause, '/checkpoint', from, current);
  }
  const last = to === undefined ? journal.entries.length - 1 : checkpoint(journal, to).position;
  requireData(!current || last >= current.position, 'Reversed replay interval');
  const entries: Entry[] = [];
  for (let position = (current?.position ?? -1) + 1; position <= last; position++) {
    const entry = verify(journal, current?.decision ?? null, position);
    entries.push(entry);
    if (entry.decision.outcome === 'accepted') current = point(journal, position, entry.decision);
  }
  return { entries, checkpoint: current };
}

function checkLineage({ lineage, entries }: Journal) {
  requireData(Array.isArray(lineage) && lineage.length, 'Missing timeline lineage');
  const seen = new Set<string>();
  let last = 0;
  for (const part of lineage) {
    requireData(keys(part, 'timeline', 'after'), 'Invalid timeline lineage');
    const { timeline, after } = part;
    checkTimeline(timeline);
    requireData(!seen.has(timeline), 'Duplicate timeline');
    requireData(seen.size === 0 ? after === -1
      : Number.isSafeInteger(after) && after >= last && after < entries.length, 'Invalid fork position');
    last = Math.max(after, 0);
    seen.add(timeline);
  }
}

// Hash causes separately: e.g. a receipt-only edit can leave the entire decision unchanged.
export async function archive(journal: Journal): Promise<Archive> {
  const { entries, ...header } = copy(journal);
  const causes = await Promise.all(entries.map(entry => fingerprint(canonical(entry.cause))));
  return { ...header, entries, causes, seal: await fingerprint(canonical({ ...header, causes })) };
}

export async function restore(value: unknown): Promise<Journal> {
  // Take ownership before the first await. No externally supplied definition or state enters step().
  const data = copy(value) as Archive;
  requireData(keys(data, 'format', 'machine', 'bindings', 'definition', 'lineage', 'entries', 'causes', 'seal')
    && data.format === FORMAT, 'Unsupported or incomplete journal format');
  const { entries, causes, seal, ...header } = data;
  requireData(Array.isArray(entries) && entries.length && Array.isArray(causes), 'Missing journal history');
  const definition = await compileSource(data.machine, data.bindings);
  requireData(canonical(definition) === canonical(data.definition), 'Compiled artifact or profile mismatch');
  checkLineage(data);
  const journal: Journal = { ...header, definition, entries };
  let previous: Accepted | null = null;
  for (let position = 0; position < entries.length; position++) {
    requireData(typeof causes[position] === 'string', `Missing cause digest at position ${position}`);
    const entry = verify(journal, previous, position);
    compare(position, entry.cause, '/causeDigest', causes[position], await fingerprint(canonical(entry.cause)));
    entries[position] = entry;
    if (entry.decision.outcome === 'accepted') previous = entry.decision;
    else requireData(!journal.lineage.some(part => part.after === position), 'Fork requires an accepted checkpoint');
  }
  requireData(entries.length === causes.length, 'Truncated journal history');
  requireData(seal === await fingerprint(canonical({ ...header, causes })), 'Journal seal mismatch');
  return journal;
}
