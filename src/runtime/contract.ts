import type { Bindings, Fields, Invocation } from '../contract.ts';
import type * as Single from '../contract.ts';
import type * as Tree from '../extended-contract.ts';

export const FORMAT = 'reprise-local/1';
export type Definition = Single.Definition | Tree.Definition;
export type Decision = Single.Decision | Tree.Decision;
export type Accepted = Extract<Decision, { outcome: 'accepted' }>;
export type Projection = Accepted['projection'];
export type Effect = Invocation & { timeline: string; actor: number };
export type Outcome = { kind: 'done'; result: Fields; receipt: Fields }
  | { kind: 'error'; error: Fields } | { kind: 'unknown' };
export type Sample = { recorded: Tree.Recorded; worker?: Pick<Invocation, 'src' | 'request'> };
export type Ingress = Sample & { timeline: string };
// Rejected payloads are evidence too. Narrow their data before rendering or reusing it.
export type Attempt = { timeline: string; recorded: { kind: Tree.Recorded['kind'] } & Record<string, unknown>; worker?: unknown };
export type Cause = { kind: 'initialize'; input: unknown } | Attempt;
export type Entry = {
  position: number;
  timeline: string;
  revision: number | null;
  cause: Cause;
  decision: Decision;
};
export type Checkpoint = {
  position: number;
  timeline: string;
  profile: Definition['profile'];
  revision: number;
  decision: Accepted;
  pending: Effect[];
};
export type Journal = {
  format: typeof FORMAT;
  machine: unknown;
  bindings: Bindings;
  definition: Definition;
  lineage: { timeline: string; after: number }[];
  entries: Entry[];
};
export type Archive = Journal & { causes: string[]; seal: string };
export type Interval = { from?: Checkpoint; to?: number };
export type Search = { samples: Sample[]; maxDepth: number; maxStates: number; maxSteps: number };
