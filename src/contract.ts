// Local JSON boundary. See specs/core.md for validation, ordering and semantics.
export const PROFILE = 'reprise-core/1';
export const TREE_LIMIT = 32;
export const WORK_LIMIT = 100;

export const VECTOR_LIMIT = 256;
export const EXPRESSION_LIMIT = 32;

export type Scalar = string | boolean | number | null;
export type Value = Scalar | number[];
export type Fields = Record<string, Scalar>;
export type Context = Record<string, Value>;
type Base = 'id' | 'string' | 'boolean' | 'integer';
export type FieldType = Base | `${Base}?` | 'integers';
export type Schema = Record<string, FieldType>;
export type Worker = { request: Schema; result: Schema; error: Schema; receipt: Schema };
export type Bindings = { format: 'bindings/1'; workers: Record<string, Worker> };

// Strings in expression positions retain their original $ or $$ syntax.
export type Operation = 'pack' | 'add' | 'div' | 'mod' | 'length' | 'max' | 'indexOf' | 'at' | 'append'
  | 'removeAt' | 'put' | 'slice' | 'indices' | 'unique' | 'intersect' | 'except' | 'neighbors';
export type Expression = Scalar | { [op in Operation]?: Expression[] };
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

export type Child = { child: string; input: Expressions };
export type Actions = {
  assign: Expressions[];
  raise: string[];
  stop?: string;
  spawn?: Child;
  sendTo?: { to: string; event: string; payload: Expressions }[];
};

export type State = {
  regions?: string[];
  entry?: Actions;
  exit?: Actions;
  child?: Child;
  id: string; // Absolute path, not the optional authored alias.
  alias: string | null;
  parent: string | null;
  initial: string | null;
  final: boolean;
  tags: string[];
  invoke: { id: string; src: string; input: Expressions } | null;
};

export type Edge = Actions & {
  id: string;
  source: string;
  trigger: 'on' | 'always' | 'onDone' | 'onError' | 'after' | 'complete' | 'childDone';
  event: string | null;
  guard: Guard | null;
  target: string | null;
  deny: boolean;
  history?: 'deep' | 'shallow';
  delay?: number;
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
  context: Context;
  contextSchema: Schema;
  initial: string;
  bindings: Bindings;
  publicView: Record<string, string>;
  public: PublicContract;
  graph: { nodes: State[]; transitions: Edge[] };
  children: Record<string, Definition>;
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
export type Intent = { actor: number } & (
  | ({ kind: 'invoke' } & Invocation)
  | ({ kind: 'stop' } & Correlation)
);

export type PublicEvent = { type: string } & Fields;
export type Envelope =
  | { kind: 'event'; event: PublicEvent }
  | ({ kind: 'done'; result: Fields; receipt: Fields } & Correlation)
  | ({ kind: 'error'; error: Fields } & Correlation)
  | ({ kind: 'unknown' } & Correlation);

export type Recorded = Envelope | { kind: 'advance'; to: number }
  | { kind: 'deliver'; actor: number; recorded: Envelope };
export type Timer = { actor: number; node: string; transition: string; occurrence: number; deadline: number };
export type Message =
  | { kind: 'start' | 'finish'; actor: number }
  | { kind: 'message'; actor: number; from: number; event: PublicEvent };
export type Actor = {
  incarnation: number;
  parent: number | null;
  slot: string | null;
  owner: string | null;
  fingerprint: string;
  status: 'active' | 'done';
  value: string[];
  input: Fields;
  context: Context;
  history: Record<string, string[]>;
  pending: Invocation[];
  queue: ({ kind: 'raise'; event: string } | { kind: 'complete'; node: string })[];
};
export type Snapshot = {
  profile: typeof PROFILE;
  fingerprint: string;
  revision: number;
  time: number;
  generation: number;
  occurrence: number;
  incarnation: number;
  actors: Actor[];
  timers: Timer[];
  mail: Message[];
};

export type Projection = {
  revision: number;
  status: Actor['status'];
  value: string[];
  machine: string;
  version: string;
  paths: string[];
  tags: string[];
  view: Fields;
};

export type Trace = { actor: number } & (
  | { kind: 'enter' | 'exit'; node: string }
  | { kind: 'guard'; transition: string; pass: boolean }
  | { kind: 'take' | 'deny'; transition: string }
  | { kind: 'dequeue'; event: string }
  | { kind: 'complete'; node: string }
  | { kind: 'schedule' | 'cancel' | 'fire'; transition: string; occurrence: number; deadline: number }
  | { kind: 'spawn' | 'invokeChild' | 'stopChild'; child: number; slot: string }
  | { kind: 'start' | 'finish' | 'drop' }
  | { kind: 'send'; to: number | null; event: string }
  | { kind: 'message'; from: number; event: string }
);

type Unchanged = { snapshot: Snapshot | null; projection: Projection | null; intents: []; trace: Trace[] };
export type Decision =
  | { outcome: 'accepted'; snapshot: Snapshot; projection: Projection; intents: Intent[]; trace: Trace[] }
  | (Unchanged & { outcome: 'invalid' | 'stale' | 'unknown' | 'unhandled' | 'denied' })
  | (Unchanged & { outcome: 'failed'; error: 'limit' | 'type' | 'overflow' });

// Validate unknown JSON at ingress. Definition and Snapshot are trusted artifacts.
export type Compile = (machine: unknown, bindings?: unknown) => Promise<CompileResult>;
export type Initialize = (definition: Definition, input: unknown) => Decision;
export type Step = (definition: Definition, snapshot: Snapshot, recorded: unknown) => Decision;
