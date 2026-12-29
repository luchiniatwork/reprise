// The wire profile is shared. Private Lean data can contain richer values and opaque plans.
import type { Actions as SharedActions, Actor, Decision, Definition, Diagnostic, Edge, Scalar, Snapshot, State } from '../contract.ts';
import type { Checkpoint, Entry, Journal } from '../runtime/contract.ts';
import type { Site } from '../verification/request-sites.ts';
import type { Counterexample, Coverage, InvalidProperties, SearchDomain, SearchPropertyResult } from '../verification/contract.ts';

export type Json = Scalar | Json[] | { [key: string]: Json };
type Context = Record<string, Json>;
type Actions = Omit<SharedActions, 'assign'> & { assign: Context[]; mutate?: Json[] };
export type LeanDefinition = Omit<Definition, 'graph' | 'context' | 'contextSchema' | 'children'> & {
  context: Context;
  contextSchema: Context;
  schemas?: Context;
  catalogs?: Context;
  graph: {
    nodes: (Omit<State, 'entry' | 'exit'> & { entry?: Actions; exit?: Actions })[];
    transitions: (Omit<Edge, 'guard' | 'assign'> & Actions & { guard: Json })[];
  };
  children: Record<string, LeanDefinition>;
};
export type Compilation = { ok: true; definition: LeanDefinition } | { ok: false; diagnostics: Diagnostic[] };
export type LeanSnapshot = Omit<Snapshot, 'actors'> & { actors: (Omit<Actor, 'context'> & { context: Context })[] };
type WithSnapshot<T extends Decision> = T extends Decision
  ? Omit<T, 'snapshot'> & { snapshot: T['outcome'] extends 'accepted' ? LeanSnapshot : LeanSnapshot | null } : never;
export type LeanDecision = WithSnapshot<Decision>;
export type LeanEntry = Omit<Entry, 'decision'> & { decision: LeanDecision };
export type LeanCheckpoint = Omit<Checkpoint, 'decision'> & { decision: Extract<LeanDecision, { outcome: 'accepted' }> };
export type LeanJournal = Omit<Journal, 'definition' | 'entries'> & { definition: LeanDefinition; entries: LeanEntry[] };
export type LeanArchive = LeanJournal & { causes: string[]; seal: string };
export type LeanWitness = Omit<Counterexample, 'archive'> & { archive: LeanArchive };
export type LeanSearchResult = Exclude<SearchPropertyResult, { status: 'Violated' }> |
  { status: 'Violated'; sampleIndexes: number[]; counterexample: LeanWitness } & LeanWitness['rule'];
export type LeanRequestRead = Omit<Site, 'state'> & { fault: 'null' | 'invalid-id' | null };
export type RequestFailure = { position: number; reads: LeanRequestRead[]; sampleIndexes: number[]; suffix: LeanDecision[] };
export type RequestScan = {
  sites: Site[];
  results: { triggers: number; failure: RequestFailure | null }[];
  stats: Pick<SearchDomain, 'states' | 'depth' | 'steps' | 'limits' | 'outcomes'>;
};
export type Scan = InvalidProperties | {
  ok: true;
  results: (Coverage & { sampleIndexes?: number[]; suffix?: LeanDecision[] })[];
  stats: Pick<SearchDomain, 'states' | 'depth' | 'steps' | 'limits' | 'outcomes'> | null;
};
