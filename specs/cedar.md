# Lean Cedar selectors

This additive `statechart/1` feature uses the ordinary Lean compiler and `reprise-core/1` interpreter. The [TypeScript engine](../docs/typescript-engine.md) rejects `selectors` and direct Cedar expressions. The [model contract](model.md) defines private types, normalization, equality, catalog references and ordering. See [MedalReview](../examples/medals.machine.json), [Quote](../examples/quote.machine.json) and the [authoring guide](../formal/lean/cedar/README.md).

## Names and scopes

`selectors` maps machine-local names to pure declarations. Use `{ "selector": "name" }` as a whole guard (Bool) or assignment RHS. [Typed mutations](mutations.md) use `$selectors.name` in operands. Neither form grants replacement rights. Scalar types must match the destination base (`id` can supply `string`). A collection keeps its kind; computed collections must match element types and map keys. Check refinements, uniqueness, capacity and nullability on write. Selectors are not worker requests, public references, recovery inputs, companion predicates or arbitrary nested core expressions.

A source `from` is a `$scope.field` reference, `$catalog.name` for an immutable local map, or `$selectors.name` for a derived result. Check **all** dependencies at **each** use under the [ordinary scopes](core.md#expressions-and-guards). Input and context are always available. Event fields require `on` (intersection for wildcards). Only correlated worker completion assignments add `result` or `error`, respectively. Children have independent declarations and catalogs. Reject unknown, recursive and unused declarations, including cycles through operands and captures. Type-check even unreachable branches. Resolve forward references into closed plans, never embed catalog contents. Fingerprint the original source.

At runtime evaluate only reached guards and actions. No selector result cache: each use reads that actor's immutable inputs and current pre-map context. All parallel guards share one configuration. Later actions and maps see preceding writes, not simultaneous sibling writes. Neither scratch values nor plans enter checkpoints. No mutable traversal, callbacks, external lookups or clock access.

## Typed reads

Every structural declaration has `op`, `from` and only the extra members below. An operand is a source reference or a scalar literal. Escape a leading `$` with `$$`. A path is an array of up to 16 single-member segments: `{ "field": "declaredName" }` for records, `{ "key": operand }` for maps, `{ "index": operand }` for vectors. Keys use their declared type, not wire spelling; indices are zero-based integers. Data is never reinterpreted as a path.

```json
{
  "rack": { "op": "read", "from": "$context.players", "path": [{ "key": "$event.player" }, { "field": "rack" }] },
  "code": { "op": "first", "from": "$selectors.rack" },
  "tile": { "op": "deref", "from": "$selectors.code" },
  "available": { "op": "exists", "from": "$selectors.tile" }
}
```

| Operator | Extra members and result |
| --- | --- |
| `read` | `path` as above. An empty path returns the source. |
| `deref` | A scalar with a declared `catalog` → its referenced value. For arbitrary keys use a `key` segment on `$catalog.name`. |
| `first`, `last` | Vector → element, Missing if empty. |
| `slice` | Vector and `start`, `end` operands → vector in `[start,end)`. Require `0 ≤ start ≤ end ≤ size`; never clamp. |
| `indexOf` | Vector and `value` operand → first matching index by normalized equality, or −1. |
| `size` | Vector, set or map → cardinality. |
| `keys`, `values`, `entries` | Map → vector of typed keys, values (including duplicates) or `{key,value}` records, aligned in ascending UTF-16 **wire key** order. |
| `hasKey` | Map and `key` operand → Bool. A present null counts. |
| `exists` | Value → true, Missing → false. Never catch Error. |
| `asSet` | Vector → canonical set, explicitly losing order and duplicates. No implicit conversion. |

**Value** includes JSON null. **Missing** means an absent key or out-of-range index. Propagate Missing through derived sources and structural paths without evaluating later steps. A null parent, invalid key, invalid slice, missing required operand or capture, Cedar fault or exceeded bound is **Error**. Neither Missing nor Error can be assigned (even to a nullable field) or used directly as a guard. Both fail the entire decision with `type`, without fallback, partial writes, intents or counter changes. A present null may be assigned to a nullable field. These rules do not change [shared value operations](core.md#bounded-value-operations).

## Direct expressions and text authoring

Author a single Cedar expression as `{"cedar":"context.n + 1","bind":{"n":"$context.count"}}`. Use this object as a **whole** guard, assignment RHS or [set/insert value](mutations.md#authoring). Only `cedar` is required. For a named Cedar stage use `"body":{"cedar":"context.item > context.min"}`, keeping captures on the stage. No other text positions, substitution or implicit scope. In particular, do not scan literal data, request fields, address operands or legacy operator trees for code.

A direct expression is an anonymous `value` stage. Apply all the same dependency, scope, capture, type, cost and result checks, counting the anonymous stage toward the depth and unit limits. Require Bool for guards. Validate writes against the actual scalar destination, including refinements, without granting any permissions. Evaluate on the same snapshot and shared credit as the equivalent named stage. A fault is **not** a false guard or null value.

Before native compilation the [authoring tool](../formal/lean/cedar/README.md#author-a-machine) parses each tagged expression with the pinned official parser. Source input cannot supply generated fields. Limit each expression to 4,096 UTF-8 bytes. Require exactly one condition expression, not policy text. Reject unsafe EST numbers before serializing, including rounded Wasm results. Report parser failures at the authored `/cedar` JSON Pointer, with zero-based UTF-8 byte offsets relative to the expression when available. Lean checks the lowered machine including all uses and inline children before publication. Return diagnostics and no machine on failure.

The resulting machine keeps the exact `cedar` text and adds **both** `"parser":"@cedar-policy/cedar-wasm@4.16.0"` and `est` (the parsed expression) on that object. For example:

```json
{"cedar":"true","parser":"@cedar-policy/cedar-wasm@4.16.0","est":{"Value":true}}
```

This lowered `statechart/1` machine is the [fingerprint input](core.md#compilation) and archived source. Text (including whitespace), parser identity, EST and bindings all participate. Neither build paths nor time participate. Require reproducibility by regenerating from reviewed source and comparing the entire canonical machine before trusting a textual attribution. The kernel validates the envelope and checks **EST**, not text/EST equivalence. Do not accept an independently supplied pair as proof of origin. Only EST and resolved operands enter executable stages. Replay and forks use pinned data without a parser. No changes to historical EST bodies, shared operators, fingerprints or compiled representations.

## Cedar bodies

`value` has `body` and optional `bind` only. It runs once. Collection declarations have `op`, `from`, `maxItems`, `body`, optional `bind` and `each`, and **only for reduce** a required scalar literal `initial`. All bodies return a scalar. `body` is Cedar JSON expression syntax (EST) or the tagged expression above, never a policy or a bare source string. The official Lean Cedar checker and evaluator use only `context`; no entities, host extensions, skip-on-error or policy combining. For example:

```json
{
  "sum": {
    "op": "reduce", "from": "$context.values", "maxItems": 8, "initial": 0,
    "body": { "+": {
      "left": { ".": { "left": { "Var": "context" }, "attr": "item" } },
      "right": { ".": { "left": { "Var": "context" }, "attr": "acc" } }
    } }
  }
}
```

`bind` captures references once per reached stage. `each` captures references for each visited element before its Cedar call. In `each` and its transitive dependencies, `$local.item`, `$local.index`, `$local.key` (maps) and `$local.acc` (reduce) refer to that iteration. A nested loop shadows the outer iteration; use its `bind` to capture outer values. Captures run in sorted name order, not on demand inside Cedar branches. Both maps support `{ "asSet": source }` for explicit vector conversion. No duplicate capture names or shadowing of iteration attributes.

Cedar sees scalar captures, sets of non-nullable scalars and the immediate scalar fields of records. Null is absent **only at the Cedar boundary**; guard optional reads with `has`. Use structural selectors for other fields. Each iteration binds `context.index` (stage-local Long), `context.item` when representable as above, `context.key` on maps and `context.acc` on reduce. Use `each` to derive scalar attributes from complex items. Vectors and maps are never Cedar sets by default.

| Operator | Contract |
| --- | --- |
| `map` | Transform each value, never keys. Return a vector in input order with duplicates, a map with the same keys, or a canonical deduplicated set. |
| `filter` | Bool predicate. Return a stable subsequence or the matching map entries/set members. |
| `any`, `all` | Bool predicates. Stop at the first true/false respectively; empty returns false/true. |
| `reduce` | Vector only. Left fold with Long, Bool or String seed and same-typed result at every step. Empty returns the seed. |

Visit vectors in order, maps in wire-key order and sets in canonical element order. The adapter supports Cedar scalar literals, records, sets, attribute reads, presence checks, conditionals, boolean operations, comparisons, checked Long arithmetic, set operations, patterns and the model's decimal, IP, datetime and duration functions.

## Limits and failure

At most eight declarations on any dependency path. Limit each use to 16,384 abstract units, independent of the 100-operation settlement limit. Count repeated dependencies separately. Bound compile-time expansion before copying subplans. Every stage costs one setup unit plus its dependencies. Charge structural path segments individually and reserve the source cardinality bound for collection scans or copies. Charge 256 units for each explicit `asSet` capture. For each Cedar call charge one plus the full EST node count (including conditional arms), capture count and projected record/set work. Multiply call and `each` dependency costs by `maxItems` (one for `value`). `maxItems` is a promise in 1–256; check it against the input before traversal, even for short circuits. Runtime reserves traversal units for all rows before materialization, converts fixed projections once, and charges the remaining body and per-item work only for visited rows. Structural scans reserve the actual input size. No inner budget reset.

At most 16 captures total per stage, 256 EST nodes, depth 32, 1,024 UTF-8 bytes per string and safe integers crossing the Cedar boundary, including accumulator steps. Bound collection intermediates by source cardinality (at most 256); count entries and nested values against [private value limits](model.md#local-schemas) before retaining output, even for discarded or deduplicated results. A statically excessive plan is rejected; dynamic faults roll back the turn. The proof checkers do not certify arbitrary Cedar expressions or domain rules.
