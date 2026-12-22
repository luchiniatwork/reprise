import type { Definition, Diagnostic, Guard } from '../contract.ts';

// These leaves extend conditions only. They are not scalar expressions or machine guards.
export type Condition =
  | Exclude<Guard, { and: Guard[] } | { or: Guard[] } | { not: Guard }>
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

export type Evidence = Identity & {
  verifierBuild: string;
  executionModel: string;
  assumptions: string[];
  domain: { kind: 'journal'; entries: number; digest: string };
};

export type VerificationResult = { ok: true; evidence: Evidence; results: PropertyResult[] } | InvalidProperties;
