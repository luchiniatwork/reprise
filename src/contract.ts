// Local JSON boundary. See specs/core.md for validation, ordering and semantics.
export const PROFILE = 'reprise-core/1';
export const WORK_LIMIT = 100;

export type Scalar = string | boolean | number | null;
export type Fields = Record<string, Scalar>;
type Base = 'id' | 'string' | 'boolean' | 'integer';
export type FieldType = Base | `${Base}?`;
export type Schema = Record<string, FieldType>;
export type Worker = { request: Schema; result: Schema; error: Schema; receipt: Schema };
export type Bindings = { format: 'bindings/1'; workers: Record<string, Worker> };

// Strings in expression positions retain their original $ or $$ syntax.
export type Expression = Scalar;
export type Expressions = Record<string, Expression>;
export type Guard =
  | boolean
  | { eq: [Expression, Expression] }
  | { gte: [Expression, Expression] }
  | { and: Guard[] }
  | { or: Guard[] }
  | { not: Guard }
  | { stateIn: string };

type Remedy = { with: string; input: Expressions; after?: string[] };
export type Policy =
  | { mode: 'boundary'; reason: string }
  | (Remedy & { mode: 'compensate' })
  | (Remedy & { mode: 'remedy'; residual: string });

export type Recovery = {
  policies: Record<string, Policy>;
  landing: Record<string, { from: string[]; restore: 'checkpoint' }>;
  order: string[];
};

export type Node = {
  id: string; // Absolute path, not the optional authored alias.
  alias: string | null;
  parent: string | null;
  initial: string | null;
  final: boolean;
  tags: string[];
  invoke: { id: string; src: string; input: Expressions } | null;
};

export type Transition = {
  id: string;
  source: string;
  trigger: 'on' | 'always' | 'onDone' | 'onError';
  event: string | null;
  guard: Guard | null;
  target: string | null;
  deny: boolean;
  assign: Expressions[];
  raise: string[];
};

export type PublicContract = {
  machine: string;
  version: string;
  events: Record<string, Schema>;
  view: Schema;
  indexes: string[];
  paths: string[];
  tags: string[];
};

export type Definition = {
  profile: typeof PROFILE;
  fingerprint: string;
  id: string;
  version: string;
  input: Schema;
  context: Fields;
  contextSchema: Schema;
  initial: string;
  bindings: Bindings;
  publicView: Record<string, string>;
  public: PublicContract;
  graph: { nodes: Node[]; transitions: Transition[] };
  sourceMap: Record<string, string>;
  recovery: Recovery;
};

export type Diagnostic = {
  code: 'unsupported' | 'shape' | 'duplicate' | 'reference' | 'type' | 'binding'
    | 'policy' | 'dependency' | 'landing' | 'cycle';
  path: string; // JSON Pointer rooted at { machine, bindings }.
  message: string;
};

export type CompileResult =
  | { ok: true; definition: Definition }
  | { ok: false; diagnostics: Diagnostic[] };

export type Correlation = { id: string; generation: number };
export type Invocation = Correlation & { src: string; request: Fields };
export type Intent =
  | ({ kind: 'invoke' } & Invocation)
  | ({ kind: 'stop' } & Correlation);

export type PublicEvent = { type: string } & Fields;
export type Recorded =
  | { kind: 'event'; event: PublicEvent }
  | ({ kind: 'done'; result: Fields; receipt: Fields } & Correlation)
  | ({ kind: 'error'; error: Fields } & Correlation)
  | ({ kind: 'unknown' } & Correlation);

type Position = { revision: number; status: 'active' | 'done'; value: string };
export type Snapshot = Position & {
  fingerprint: string;
  input: Fields;
  context: Fields;
  generation: number;
  pending: Invocation | null;
};

export type Projection = Position & {
  machine: string;
  version: string;
  paths: string[];
  tags: string[];
  view: Fields;
};

export type TraceEntry =
  | { kind: 'enter' | 'exit'; node: string }
  | { kind: 'guard'; transition: string; pass: boolean }
  | { kind: 'take' | 'deny'; transition: string }
  | { kind: 'dequeue'; event: string };

type Unchanged = {
  snapshot: Snapshot | null;
  projection: Projection | null;
  intents: [];
  trace: TraceEntry[];
};

export type Decision =
  | { outcome: 'accepted'; snapshot: Snapshot; projection: Projection; intents: Intent[]; trace: TraceEntry[] }
  | (Unchanged & { outcome: 'invalid' | 'denied' | 'unhandled' | 'stale' | 'unknown' })
  | (Unchanged & { outcome: 'failed'; error: 'type' | 'overflow' | 'limit' });

// Validate unknown JSON at ingress. Definition and Snapshot are trusted artifacts.
export type Compile = (machine: unknown, bindings?: unknown) => Promise<CompileResult>;
export type Initialize = (definition: Definition, input: unknown) => Decision;
export type Step = (definition: Definition, snapshot: Snapshot, recorded: unknown) => Decision;
