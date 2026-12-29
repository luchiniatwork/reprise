# Lean Cedar selectors

This is an additive `statechart/1` feature of the Lean kernel, not a second interpreter or checkpoint format. The [TypeScript engine](../docs/typescript-engine.md) rejects charts with `selectors`. Existing charts retain their original source, fingerprint and semantics.

## Named selectors

The optional machine member `selectors` is a map of local names to pure declarations. Use `{ "selector": "name" }` as a whole transition guard or assignment RHS. It is not a public projection, worker request, companion predicate, computed property name or nested operand. Guards require a boolean. Assignments must match the destination base type. Every declaration must be used, directly or transitively. Cycles, missing names and unresolved references are compile errors. A child cannot see its parent's declarations.

A standalone Cedar value declaration has `op: "value"`, `body`, and optional `bind`. It evaluates once without item, index or accumulator. Its scalar result can be an assignment or, for booleans, a guard.

A collection declaration contains `op`, `from`, `maxItems`, `body`, optional `bind` and, **only for reduce**, `initial`. `from` is a reference to an `integers` context field or to another vector result (`$selectors.name`). `maxItems` is a required positive integer at most 256. It is a promise checked against the actual input before each stage, not a slice. Pipelines are linear and at most eight stages long. Selectors cannot call selectors inside Cedar. They cannot mutate state, invoke workers or call application functions.

`body` is a Cedar JSON expression (EST), **not** a policy and not an expression string evaluated at runtime. Use the [authoring helper](../formal/lean/cedar/README.md) to obtain it from a Cedar expression. For example, `context.item + context.acc`:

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

Cedar receives `context.item` (Long), `context.index` (zero-based Long in this stage), and for `reduce`, `context.acc`. A `bind` map adds named scalar captures by `$scope.field` reference. No implicit actor access. Captures obey [expression scopes](core.md#expressions-and-guards) at **every** use, including wildcard intersections and correlated worker results. The three iteration names are reserved. Null becomes an absent optional attribute, not a default value. Use Cedar `has` before reading it. Missing fields and incompatible types are rejected statically. Vector captures are not silently converted to sets. Explicitly bind `{"asSet":"$context.ids"}` for unordered membership tests, losing duplicates. Cedar has no application entity store or host-defined extensions here. Only `context` is bound; entity variables, hierarchy and tags are not available. The expression adapter accepts scalar literals, sets and records, attribute access and presence checks, conditionals, boolean, arithmetic and comparison operators, set methods, patterns and Cedar's decimal, IP, datetime and duration functions. The official Lean Cedar checker and evaluator operate on expressions; no policy combining, default-deny or skip-on-error rule is involved.

| Operator | Body | Result |
| --- | --- | --- |
| `map` | Long | Integer vector in input order, preserving duplicates |
| `filter` | Bool | Stable subsequence of the input |
| `any` | Bool | Stop at first true; empty is false |
| `all` | Bool | Stop at first false; empty is true |
| `reduce` | Same scalar type as literal initial value | Left fold; empty returns initial. Only Long, Bool and String accumulators. |

All input vectors are immutable. A later assignment map sees earlier writes, never sibling writes. There is no cross-revision cache. Only canonical data is stored in a definition: the compiler resolves names into a closed ordered plan at each use, retaining the original source for fingerprinting. Neither selectors nor scratch accumulators become persistent context implicitly.

## Limits and failure

Evaluation is bounded separately from the ordinary settlement budget. The compiler checks each pipeline's conservative structural cost (including all conditional arms); runtime charges that same per-item cost before each Cedar call. It is an abstract unit count, not wall-clock time. Each stage costs one plus its maximum cardinality times its body cost. The body charge is its JSON tree node count plus one per capture and one for iteration. Add 256 units once per explicit set capture. A standalone value has a cardinality of one. Each pipeline is limited to 16,384 units. Bodies have at most 256 JSON nodes and depth 32. Limit string literals, captured strings and accumulator strings to 1,024 UTF-8 bytes each; at most 16 captures per stage. Intermediate vectors cannot exceed their input lengths. Long arithmetic uses Cedar's checked 64-bit semantics; values crossing back into Reprise, including fold steps, must be safe integers. An evaluation error, out-of-range result, excess input or budget violation fails the entire decision with `type`. There is no partial result or fallback to another guard. Existing proposal and proof checkers do not certify arbitrary selector logic.
