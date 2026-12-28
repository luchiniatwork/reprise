import type { Definition, Diagnostic, Guard, Scalar } from '../contract.ts';
import type { Archive, Decision, Options, Search } from '../runtime.ts';

// These leaves extend conditions only. They are not scalar expressions or machine guards.
export type Condition =
  | boolean | { stateIn: string } | { eq: [Scalar, Scalar] } | { gte: [Scalar, Scalar] }
  | { and: Condition[] }
  | { or: Condition[] }
  | { not: Condition }
  | { previouslyIn: string }
  | { previouslyAccepted: string };

export type Property<C = Condition> = { id: string; when: C; assert: C };
export type Companion = { machine: Pick<Definition, 'id' | 'version'>; properties: Property[] };

export const SEMANTICS = 'reprise-properties/1';
export type Identity = {
  machine: Companion['machine'];
  profile: Definition['profile'];
  fingerprint: string;
  artifactDigest: string;
  semantics: typeof SEMANTICS;
  propertiesDigest: string;
};

export type PropertyProgram = {
  identity: Identity;
  properties: Property<Guard>[];
  facts: string[];
  sourceMap: Definition['sourceMap'];
};

export type InvalidProperties = { ok: false; diagnostics: Diagnostic[] };
export type PropertyCompilation = { ok: true; program: PropertyProgram } | InvalidProperties;

export type Failure = {
  position: number;
  revision: number;
  assertion: string;
  cause: string;
  states: string[];
  transitions: string[];
};

export type Coverage = {
  id: string;
  path: string;
  observations: number;
  triggers: number;
  firstFailure: Failure | null;
};

export type PropertyResult = Coverage & (
  | { status: 'Bounded'; firstFailure: null }
  | { status: 'Violated'; firstFailure: Failure }
  | { status: 'Unknown'; firstFailure: null; reason: 'no-accepted-initialization' }
);

export type JournalDomain = { kind: 'journal'; entries: number; digest: string };

export type Evidence<Domain = JournalDomain> = Identity & {
  verifierBuild: string;
  executionModel: string;
  assumptions: string[];
  domain: Domain;
};

export type VerificationResult = { ok: true; evidence: Evidence; results: PropertyResult[] } | InvalidProperties;

export type SearchStart = Options | { archive: unknown; revision: number; timeline: string };
export type SearchDomain = Search & {
  kind: 'search';
  start: { kind: 'initialize' | 'prefix'; position: number; revision: number | null; digest: string };
  limits: ('maxDepth' | 'maxStates' | 'maxSteps')[];
  states: number;
  depth: number;
  steps: number;
  outcomes: Partial<Record<Decision['outcome'], number>>;
};

export const COUNTEREXAMPLE = 'reprise-counterexample/1';
type Violation = Extract<PropertyResult, { status: 'Violated' }>;
export type Counterexample = {
  format: typeof COUNTEREXAMPLE;
  archive: Archive;
  companion: Companion;
  identity: Identity;
  journalDigest: string;
  rule: Violation;
};

export type SearchPropertyResult =
  | Exclude<PropertyResult, Violation>
  | (Violation & { sampleIndexes: number[]; counterexample: Counterexample });

export type SearchResult = {
  ok: true;
  evidence: Evidence<SearchDomain>;
  results: SearchPropertyResult[];
} | InvalidProperties;
