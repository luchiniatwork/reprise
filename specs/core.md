# Local statechart contract

This is the **local contract** implemented by the [compiler and interpreter](../src/README.md) for the first [roadmap](../docs/roadmap.md) milestone, not the whole [framework](framework.md). The [types](../src/contract.ts), [binding schemas](../examples/booking.bindings.json) and [worked case](../tests/cases/order-cancel.case.json) describe data. The [local inspector](../README.md#open-the-local-inspector) uses the same interpreter with simulated worker outcomes.

Implementations expose these named exports. The types in `src/contract.ts` specify the exact JSON fields.

- `src/compiler.ts`: `await compile(machine, bindings?)` → `CompileResult`. The compiler receives **values**, not paths. No adapter registry.
- `src/core.ts`: `initialize(definition, input)` and `step(definition, snapshot, recorded)` → synchronous `Decision`. Only `step` takes a trusted recorded envelope. Wrap a public command as `{kind:"event", event:command}`; never let a public caller choose the envelope.

Treat arguments as immutable. A JSON round trip of any valid input, compiled artifact, checkpoint or decision must preserve behavior. No closures in data, hidden state, XState, I/O, wall clock, randomness or service capabilities. Intents describe work; the core cannot perform it. The [local journal](runtime.md) wraps this interpreter. The core itself has no journal, host, live recovery, SDK or query engine.

## Format versioning

- **Machine format:** `statechart/1` is the only supported JSON format. Every chart, including each inline child, uses the same compiler, interpreter and checkpoint shape (`reprise-core/1`).
- **Business definition:** `id` and `version` identify a particular machine definition. For example, [Order](../examples/order.machine.json) has `version: "2"` and `format: "statechart/1"`.

Never use either version to select features or an execution model. Parallel regions, history, children and timers are part of the same language.

Reserve a new format version for an incompatible change to the authored JSON, such as changing the meaning of an existing field. Before introducing one, document the incompatibility here and specify how the compiler handles older definitions. Cover both cases in the [conformance tests](#language-neutral-cases).

## Source language

Inputs are parsed JSON trees. Producers must use unique object keys. Strings contain Unicode scalar values; compare exactly, without normalization or locale rules. Numbers are integers from −9007199254740991 through 9007199254740991; treat −0 as 0. Use own properties only. Object member order never matters. Sort keys by ascending UTF-16 code units where order is needed. Arrays retain order.

Before checking the chart or binding schemas, the compiler checks the data domain. A fractional, unsafe or non-finite number or a string value with an unpaired surrogate produces `type` at that value. An unpaired surrogate in an object key produces `shape` at that member. This check applies even in unsupported members. The compiler sees parsed values; it cannot recover duplicate keys or rounding lost during parsing.

Objects have **only** the members below. A name matches `[A-Za-z_][A-Za-z0-9_-]*` in full, excluding `__proto__`, `prototype` and `constructor`. Use names for machine IDs, states, aliases, invocation IDs, tags and field keys. Dotted names consist of one or more names separated by single dots. Versions are strings matching `[1-9][0-9]*`. A worker key is a dotted name plus `@` and a version.

A schema maps field names to `id` (nonempty string), `string`, `boolean` or `integer`, optionally suffixed by `?`. Every field is required. `?` admits **null**, not absence. Neither extra fields nor coercions are allowed. Payloads are flat records of these scalars. An empty schema requires `{}`. Only `contextSchema` additionally admits `integers`, a required private vector of 0–256 safe integers. Its initial value is a JSON array. Do not project vector fields, use them as indexes, or declare them in inputs, commands, or bindings.

- The Lean compiler additionally accepts [structured private context and catalogs](model.md), [Cedar selectors and direct expressions](cedar.md) and [typed mutations](mutations.md). These are not available in the TypeScript engine. The rest of this document describes the shared contract.
- Machine: `format:"statechart/1"`, `id`, `version`, `initial`, `states`. Optional: `input` schema, `events` map of dotted event names to schemas, `context` and `contextSchema` **together** (literal initial record and its schema), `publicView`, `indexes`, `recovery`, `children`. Omitted optional maps default to `{}`, lists to `[]` (preserve omitted `after` in policies). Event schemas cannot declare the envelope field `type`.
- `states` is a nonempty name → node map. `initial` names an immediate child. Each node has optional `id` (globally unique node alias), `tags` (distinct names), `on` and `always`. A compound node adds both `states` and `initial`. An ordinary leaf can add one `invoke`. A final node has `type:"final"` and may have only `id`, `tags`, `entry` and `exit` in addition. See [tree semantics](extended.md) for parallel nodes, actions, delays, child invocations and completion. The machine itself is not a node.
- `on` maps a descriptor to one branch or a nonempty array of alternatives. A descriptor is an exact event name, `prefix.*` (a dotted prefix followed by at least one more segment) or `*`. Each must match at least one declared event. Match prefixes on whole segments: `cart.*` matches `cart.item.add`, not `cart` or `cartoon.add`. `always` takes the same branch form, without a descriptor. An unguarded branch must be last. A literal `true` is still an explicit guard.
- A branch has optional `guard` and at least one of `target`, `assign`, `raise`, `stop`, `spawn`, `sendTo`. Alternatively, **only on `on`**, use `{deny:true}` with an optional `guard` and no actions or target. No string shorthand. `assign` is one nonempty map from context fields to expressions, or a nonempty array of such maps. `raise` is a nonempty list of declared event names with empty schemas; repeats are meaningful. It cannot synthesize an outcome.
- Worker `invoke` has `id` (unique among invocations), `src` (worker key), `input` (request expression map), `onDone` and `onError` (each one unguarded branch with a target). No other worker lifecycle hooks.
- `publicView` maps field names to `$input` or `$context` field references. `indexes` lists distinct keys of that view. Only these keys are public index dimensions.

Example `on` member (with declared integer fields and an empty `CHECK` schema):

```json
{
  "SET": [
    { "guard": { "gte": ["$event.n", 0] }, "assign": [{ "n": "$event.n" }, { "copy": "$context.n" }], "raise": ["CHECK"] },
    { "deny": true }
  ]
}
```

### Expressions and guards

An expression is a scalar literal, exactly `$scope.field`, or (only in machine guards and assignments) a bounded operation below. In expression positions `$$` at the start removes **one** dollar and stops interpretation: `$$event.n` means the string `$event.n`. Reject any other leading-dollar syntax. Context initializers and incoming records are data, not expressions.

| Position | Available records |
| --- | --- |
| Assignments, guards, invocation requests, public view | `input`, `context` |
| Also in `on` guards and assignments | `event`, including `type:id`; a wildcard can read only fields with identical types across **all** matched schemas |
| Also in `onDone` / `onError` assignments | `result` / `error` respectively, from that invocation's worker |
| Remedy input only | `request`, `receipt` of that policy's forward worker, **not** current context |

Check scope, field existence and destination schemas at compile time. For assignments check only the named fields; for requests require all fields exactly. Literals must fit. References require the same base type or `id` → `string`. A nullable source can feed a required field (as in booking); check its actual value at use. A null there fails the decision, not the worker. Infer view schemas from the referenced fields, including nullability.

A guard is a boolean literal or a single-key object:

- `eq:[expr,expr]` compares scalars by type and value (`null` equals only `null`). `gte:[expr,expr]` accepts integer literals and integer references only. Allow nullable integer references; return false if either evaluates to null.
- `and:[guard,…]` and `or:[guard,…]` use nonempty arrays with left-to-right short circuit. `not:guard` negates. `stateIn:"open"` tests an absolute node path against the active paths.

No arbitrary code, dynamic property traversal or truthiness. Reject unsupported syntax even in unreachable nodes and alternatives.

### Bounded value operations

Use a single-key object with an array of operands, at most 32 operators deep per expression. Check every operand statically, including its base type (ignoring nullability). `v`, `w` are `integers`; other operands are integers. Vector-producing expressions are valid assignment values for `integers`, and can be nested or compared by `eq` (equal lengths and elements in order). Keep the authored expression in the compiled graph. The scalar-only request, public and verification-property languages do not gain operation syntax. Use an assignment to prepare a scalar request field.

| Syntax | Result |
| --- | --- |
| `add:[a,b]`, `div:[a,b]`, `mod:[a,b]` | Exact safe sum, or quotient rounded down and remainder for nonnegative dividend and positive divisor. |
| `pack:[a,…]` | A new vector of up to 256 operands, possibly empty. |
| `length:[v]`, `max:[v]` | Size, or largest element (null for empty). |
| `at:[v,i]`, `indexOf:[v,a]` | Element at zero-based index, or first index of value (`-1` if absent), respectively. |
| `put:[v,i,a]`, `removeAt:[v,i]`, `append:[v,a]` | Copy with one existing index replaced or deleted, or one value appended. |
| `slice:[v,i,j]` | Copy from inclusive start to exclusive end, requiring `0 ≤ i ≤ j ≤ length`. |
| `indices:[v,lo,hi]` | Increasing indexes of elements in the inclusive interval. |
| `unique:[v]`, `intersect:[v,w]`, `except:[v,w]` | Distinct elements in first occurrence order from `v`, respectively all, those also in `w`, or those absent from `w`. |
| `neighbors:[v,w]` | `v` is a flat list of undirected endpoint pairs. Return distinct opposite endpoints of vertices in `w` in pair order (forward then reverse). Odd length is invalid. |

All operations are pure. A null operand, invalid index or arithmetic domain, unsafe sum or oversized result produces null, never a truncated value. Normal destination checks apply: writing null to a required field fails the whole decision with `type`. Unknown operators are `unsupported`, wrong arity or nesting limit `shape`, incompatible operands or destinations `type`. This does not change the 100-operation settlement budget. See [Castle Field](toy-battle.md).

## Bindings and recovery declarations

A `bindings/1` manifest has exactly `format` and `workers`. Each worker key maps to four schemas: `request`, `result`, `error`, `receipt`. Omission of the entire argument means `{"format":"bindings/1","workers":{}}`. Validate all entries. The [booking manifest](../examples/booking.bindings.json) includes forward **and** remedy workers. A remedy worker is a schema reference, not a second chart invocation.

`recovery` contains `policies` and `landing` maps (each defaults to `{}`). Require exactly one policy per worker invocation ID and no others:

- `mode:"boundary"` requires only a nonempty string `reason` in addition.
- `mode:"compensate"` requires `with` (worker key) and `input` (expression map for that worker's request). `mode:"remedy"` also requires a nonempty string `residual`. Both may specify `after`, a list of distinct prerequisite policy IDs.
- Prerequisites must be non-boundary policies. Reject self-dependencies and cycles. Derive `order` over **all non-boundaries**: repeatedly remove the lexicographically smallest ID whose prerequisites have all been removed. Keep the original declarations, not just this ordering.
- A landing key is an absolute leaf path. Its value is `{from:[path,…], restore:"checkpoint"}`. Require a nonempty, distinct source list. Target and sources must each be nonfinal leaves that identify one idle root configuration. Exclude paths with parallel ancestors, invocations, `after` or `always`. Reject landing maps in inline children or if the root uses `spawn` anywhere: a spawned child can outlive its starting state. No implicit landings.

Booking therefore orders `reserve` before `notice` (release R7 before correcting M8). Preserve the residual text and the `entry` admission boundary. Only `reserved` and `confirmed` declare a return to `draft`. These are declarations, **not** authority to send, compensate, restore or cross a boundary.

## Compilation

A path is the dot-joined sequence of state keys from the top level. It is also the stable node ID. An ordinary target is a dotted path relative to the **declaring node's parent**, not the active leaf. `#alias` resolves a node's explicit `id` anywhere, never a path fallback. Keep the target node itself in the graph. When entering a compound target, follow its initial children to a leaf. For Order, `readyToShip` from `open.awaitingPayment` means `open.readyToShip`; `cancelled` from `open` and `#shipped` from its child are top-level.

The fingerprint is `sha256:` plus 64 lowercase hex digits of SHA-256 over the UTF-8 canonical JSON of `{profile:"reprise-core/1", machine, bindings}`. Use the **authored** objects (including omissions and all supplied worker schemas), except insert the empty default manifest if absent. Recursively sort object keys as above, including numeric-looking keys; preserve array order. Use compact JSON with ECMAScript `JSON.stringify` escaping for individual strings, decimal integers and no whitespace or BOM. No paths on disk, adapters, generated data or execution inputs participate. Include inline children in the parent fingerprint and compile each child with the same manifest and its own subtree fingerprint. The format is experimental; there is no migration or backward compatibility guarantee.

On success return `{ok:true, definition}` as follows:

- Keep `profile`, `fingerprint`, machine `id`, `version`, `input`, initial `context`, `contextSchema`, root `initial`, compiled `children`, `bindings`, `publicView` and `recovery` (including `order`). Use defaults for omitted fields. The public contract `public` contains `machine` (ID), `version`, event schemas `events`, inferred schema `view`, declared `indexes`, and all node `paths` and distinct `tags` sorted ascending. No private fields or outcomes in that contract.
- `graph.nodes` lists every node by ascending path. Store `id`, `alias`, `parent`, `initial` (immediate child path), `final` (boolean), local `tags` in declared order and `invoke` (`id`, `src`, `input` only). Use null for absent alias, parent, initial or invoke.
- `graph.transitions` lists every branch in node order, then trigger order `on`, `always`, `onDone`, `onError`, `childDone`, `complete`, `after`. Within `on`, sort descriptors ascending. Within a group retain array order. ID: `source:on:descriptor:index` or `source:trigger:index`, decimal zero-based index, including `0` for a single branch. Store `source`, `trigger`, `event` (descriptor or null), `guard` (or null), `target` (resolved path or null), `deny` (default false), `assign` (normalize map to singleton list), `raise`. Preserve expression syntax, including escapes.
- `sourceMap` maps **each** node and transition ID to its authored JSON Pointer (RFC 6901, relative to `{machine,bindings}`). For example `open:on:CANCEL:0` → `/machine/states/open/on/CANCEL`. Append `/0` only for an authored array. Invocation branches include `/invoke/onDone` or `/invoke/onError`.

On error return `{ok:false, diagnostics}` with no definition. Report at least the primary defect. Sort by `path`, then `code`. Include a human `message` (not compared). Point to the offending value or extra key, or the expected location of a missing key. Prefer the specific codes below to `shape` for a known defect. Do not drop unknown fields or approximate features.

| Code | Primary defect and location |
| --- | --- |
| `unsupported` | Other format, unknown member, operator, schema keyword or node type |
| `shape` | Missing/ill-formed structure or identifier; unguarded non-last branch (at that branch); duplicate list item (at the repeat) |
| `duplicate` | Duplicate alias or invocation ID (later node in graph order, at `id`) |
| `reference` | Bad initial, target, event, state, index, scope, field or dollar expression, including bad assignment key |
| `type` | Literal, payload shape, expression or guard operand incompatible with its declared schema |
| `binding` | Worker absent at `src` or `with` |
| `policy` | Missing or extra policy at `/machine/recovery/policies/<id>`; invalid policy mode or missing mode-specific member at that member |
| `dependency` | Unknown, boundary or self prerequisite at `after/i`; longer cycle at `after` of the smallest ID in a cycle |
| `landing` | Ineligible or unknown landing path at its map entry or `from/i`; unsupported restore at `restore` |
| `cycle` | Forced eventless cycle at the smallest transition ID on a cycle, using its source pointer |

For the static cycle check, consider every nonfinal leaf. Find the nearest active node with `always` (leaf first). Add one edge only if its first branch has **no** guard. Its destination is the entered leaf, or the same leaf if targetless. Reject cycles in these edges. Do not infer a forced branch through parallel descent, history or a guard, even literal `true`; bound such cycles at runtime.

## Decisions

A checkpoint is the private, settled `Snapshot`. It stores the [actor tree, clock and counters](extended.md#ingress-checkpoint-and-budgets). Even a chart without children stores its root at `actors[0]` with `pending:[]` when idle. Use only valid compiled artifacts and their own settled checkpoints. No deserialization hooks. `revision` and `generation` are nonnegative local integers, not protocol strings. The public `projection` contains only `machine` (ID), `version`, `revision`, `status`, `value` (ordered array of active leaf paths), `paths` (all active paths from outermost to innermost in entry order), `tags` (sorted union including ancestors) and `view` (evaluated public fields). This supplies [machine filters](protocol.md#machine-scoped-queries) without exposing context, pending work or receipts.

1. **Initialize.** Validate the raw record against `input`. Start at revision 0, generation 0, declared context, no pending work. Enter the initial path outside in. Settle before returning.
2. **Step.** Use one envelope below. For a selected public branch or correlated completion, apply it and settle. An accepted step advances revision **once**, even for a targetless action. Never increment on rejection. Set `status:"done"` at a top-level final (even on initialization), otherwise `status:"active"`.
3. **Return.** `accepted` includes the new snapshot, projection, ordered intents and trace. All other outcomes return the original snapshot and projection (both null on initialization), `intents:[]` and the attempted trace. `failed` adds `error` (`type`, `overflow` or `limit`). A checkpoint fingerprint mismatch is `invalid` before selection; preserve the checkpoint but return null projection. A failure discards *all* tentative changes, including generation allocations.

### Envelope validation and disposition

- Public: `{kind:"event", event:{type,…fields}}`. Validate the declared name and exact payload before selection. Malformed records, including undeclared events and forged outcomes in public data, are `invalid` even with `*`. A valid event without a passing branch is `unhandled`, including after final. An explicit refusal is `denied`.
- Trusted: `{kind:"done",id,generation,result,receipt}`, `{kind:"error",id,generation,error}` or `{kind:"unknown",id,generation}`. Require exact keys, invocation name, positive integer generation and record payloads where shown. The [advance and child delivery envelopes](extended.md#ingress-checkpoint-and-budgets) handle time and child inputs. Other envelopes or malformed initialization are `invalid`. Compare both correlation fields with `pending` **before** checking worker-specific fields. No match, including a duplicate, a stopped generation or a result after final, is `stale`. Correlation is local to this instance; the [host](protocol.md#one-process-first) must also check identity and epoch and reconcile late facts.
- A matching `unknown` returns `unknown` with the invocation still pending. It is not a timeout transition, failure or retry. For a match validate all supplied records against the worker schemas (`invalid` on mismatch). `done` takes `onDone`; `error` means **confirmed no change** and takes `onError`. Consume the matching pending invocation before exit; do not issue a stop. Never route these envelopes via `on` or wildcards. Results and receipts remain in the recorded input, not the projection.

### Selection, order and trace

Every trace entry and intent includes `actor` (0 for the root), omitted below for readability. These steps describe one active leaf; apply the [selection and reaction rules](extended.md#selection-and-reaction) across regions and actors. The trace starts empty for each call. Append **only** the records specified here, in processing order. `transition` is a transition ID; `node` is a node ID.

1. Search leaf first, then each ancestor. At each node try exact, matching `prefix.*` longest first, then `*`. For each group test alternatives in order on the same current configuration. Append `{kind:"guard",transition,pass}` once per explicit guard tested, not per subexpression. A miss continues to the next alternative, descriptor or ancestor. First pass wins. A passing denial appends `{kind:"deny",transition}` and ends this event with no fallback. For eventless selection use only `always` at each level.
2. Append `{kind:"take",transition}` for the selected non-denial, including a completion. Targetless actions preserve the entire active path and invocation. With a target, retain only common ancestors **strictly above both** the declaring node and resolved target. Exit the remainder inside out. Append `{kind:"exit",node}` per node. If exiting the pending owner, append `{kind:"stop",id,generation}` to intents and remove that invocation. A stop is not a reversal.
3. Apply assignment maps in array order. Within a map evaluate keys in sorted order against its **pre-map** context, then update together. Append raised events to a FIFO in listed order. Enter the remaining target path outside in, including initial descent. Explicit self-targets therefore re-enter. Append `{kind:"enter",node}` per node, also on initialization. On entering an invoking leaf evaluate its request with the updated context. Increment `generation`, append `{id,src,generation,request}` to `pending` and `{kind:"invoke",id,src,generation,request}` to intents. Never reuse a generation within a committed history. The request is an immutable capture, not a live view. Keep even an invoke and stop in the same decision, in that order.
4. Settle: on top-level final, discard queued internal work and finish. Otherwise select `always` before each dequeue. If enabled, apply it and repeat. If none passes and the queue is nonempty, pop the oldest event, append `{kind:"dequeue",event}` (`event` is the name), select using `{type:event}`, then repeat. An unhandled or denied internal event is consumed without rejecting the external input. Finish only when stable. Do not run settlement again for rejected external inputs.
5. Allow **100 total** takes, dequeues, mailbox items and timer firings per call. Charge one immediately before each operation, including the external take. Before a 101st, fail with `limit` without appending that record. Keep earlier trace entries, including guard tests. A null in a required assignment or request field fails with `type`. Check `generation` before allocating and `revision` after settling; exceeding the safe range fails with `overflow`. No failure publishes a partial snapshot or intents.

### Reference paths through the examples

[Booking](../examples/booking.machine.json), input `{"showId":"S9","customerId":"C7"}`. In this table `id/n` denotes invocation ID and generation, not a worker name.

| Revision | Input | Leaf | New invocation or success records |
| --- | --- | --- | --- |
| 0 | initialize | `draft` | none; both context fields null |
| 1 | `RESERVE` seatId A1 | `reserving` | `reserve/1` request `{showId:"S9",seatId:"A1"}` |
| 2 | done `reserve/1` | `reserved` | result and receipt both `{reservationId:"R7"}` |
| 3 | `CONFIRM` | `notifying` | `notice/2` request `{customerId:"C7",reservationId:"R7"}`; mail **requested** |
| 4 | done `notice/2` | `confirmed` | result `{}`, receipt `{messageId:"M8"}` |
| 5 | `ADMIT` | `admitting` | `entry/3` request `{reservationId:"R7"}` |
| 6 | done `entry/3` | `admitted` | result `{}`, receipt `{admissionId:"G9"}`; done |

Instead of each success, `error:{code:"REFUSED"}` on the matching error envelope returns to `draft` (clear seat), `reserved` or `confirmed`, respectively. Each consumes that generation; retry by a later public event starts a fresh one. A duplicate outcome is stale. An unknown result keeps the same revision, state and pending generation for later resolution.

[Order](../examples/order.machine.json) with customer C7 starts at `open.awaitingPayment`. `PAYMENT_RECEIVED` enters `open.readyToShip`. Both paths include `open` and inherit tag `open`; both take the parent's `CANCEL` to `cancelled`. Only the paid child handles `DISPATCHED` to `#shipped`. Both finals have no open tag or open path and retain the public customer field.

## Language-neutral cases

A [case](../tests/cases/order-cancel.case.json) is one JSON document (`*.case.json`). The [JSON Schema](case.schema.json) defines its envelope, not the validity of the chart or inputs under test. Expectations are authored independently, never generated by the compiler or core. Use these exact fields:

- `format:"statechart-case/1"`, nonempty `name`, `machine`, optional `bindings`. Each source is either `{file:"examples/…"}` (repository-relative `.json` file matching the schema's portable path pattern; no absolute paths or `..`) or `{inline:...}` (the JSON value, even for negative cases). Omit bindings to exercise the default.
- `compile:{ok:false, diagnostics:[{code,path},…]}` requires at least those diagnostic pairs and no definition. Omit `turns`. Otherwise use `compile:{ok:true, checks?:...}`. Checks address the returned **definition**. Omit `turns` for compile-only tests.
- `turns`, when present, is a nonempty ordered list of `{input,expect}`. First input goes to `initialize`; every subsequent input is a complete `step` envelope against the previous returned snapshot. An initialization with a null snapshot must be the last turn. `expect` addresses the **decision** and must include `/outcome` and `/intents`.
- `checks` and `expect` are nonempty maps of JSON Pointer → exact JSON value. Require each path to exist. Compare the entire value there (object order immaterial, no extra fields, exact array order); no patterns or implicit nulls. The empty pointer checks the whole value. Include `/trace` and `/projection` to pin them in full. Each non-null snapshot fingerprint must match the compiled definition.
- The [Bun runner](../tests/conformance.test.mjs) repeats each case across JSON round trips and with recursively reordered source object keys. It compares complete decisions, including all traces and intents, without dispatching work. The [fixture checks](../tests/cases.test.mjs) separately check the corpus without executing charts.

Portable cases start at initialization. They cannot seed a near-overflow counter or a checkpoint with a mismatched fingerprint. [Focused core tests](../tests/core.test.mjs) exercise those boundaries separately.
