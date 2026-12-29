# Typed context mutations

This Lean-only addition uses the same [statechart/1 actions](extended.md#source-and-graph), [model](model.md), [selectors](cedar.md) and `reprise-core/1` checkpoints. See [Stockroom](../examples/stockroom.machine.json). The TypeScript engine rejects this syntax.

## Authoring

`mutate` is a nonempty array of at most 256 operations on a branch, `entry` or `exit`. Never use it on a denial. All objects are closed. The only operations are:

```json
{
  "mutate": [
    {"op":"set", "at":{"root":"total"}, "value":"$selectors.newTotal"},
    {"op":"insert", "at":{"root":"log", "index":0}, "value":{"literal":{"note":"$notCode"}}},
    {"op":"remove", "at":{"root":"labels", "member":"$event.label"}},
    {"op":"move", "from":{"root":"stock", "index":"$selectors.position"},
     "to":{"root":"users", "path":[{"key":"$event.user"},{"field":"rack"}]}}
  ]
}
```

Each address requires `root`, one declared context field **name**, and optionally `path`, an array of [typed read segments](cedar.md#typed-reads) (default `[]`). No dynamic root, dotted path, writable catalog, selector result, input or payload. `field` is static. `key` and `index` take typed operands. Require every traversal step to exist. A present null is data, not a missing position. Never descend through null or into a set element. Use `set` on an existing path to replace its value; it takes no additional address members.

`value` and `member` accept a selector operand (scalar literal, `$$` escape, or source such as `$selectors.next`, `$event.n` or `$context.row`) or `{"literal":data}` for uninterpreted typed data. Check selector dependencies under the exact assignment scopes at the use site. For `set` and `insert` only, `value` also accepts a [direct Cedar expression](cedar.md#direct-expressions-and-text-authoring). Compute arithmetic with Cedar. The expression uses the same pre-operation scopes, permissions, destination checks and shared credit as a named selector. Address operands, including `member`, do not gain inline expressions. No increment/decrement, callback, source-string evaluation or legacy operation tree in these operands.

For `insert` and `remove`, `at` addresses a collection. For `move`, `from` and `to` address the source and destination collections. The following are the **additional address members**:

| Collection | `remove` or `from` | `insert` or `to` |
| --- | --- | --- |
| Vector | Required `index` in `[0,length)` | Optional `index` in `[0,length]`, default append. Insert before this index; shift the suffix. |
| Set | Required `member` by normalized equality | None. Insert the supplied or transferred value. |
| Map | Required `key` of the declared key type | `insert` requires `key`. `to` forbids `key`: transfer the original entry unchanged. |

`insert` requires `value`. An existing set member is a successful no-op **even at capacity**. Never overwrite a map entry (including present null) on insert or move. Removing an absent item fails. Compare normalized data using the model's equality rules; retain vector order and duplicates unless `unique` is true. Never silently drop occurrences.

## Transfers and permissions

`move` has no `value`. Transfer exactly one occurrence, preserving the entire value. Map entries include their keys: move only map to map with the same key type. Vectors and sets may exchange members. Require identical declared element types (ignoring nullability); the actual value must fit. Reject a destination set collision even at capacity. Check uniqueness, references, capacities, size and other refinements on the resulting fields, including all enclosing collections. Reject a strict ancestor/descendant pair of collections. For the same resolved container, allow only vector reordering: remove first, then use the **shortened** vector's insertion bounds. Equal positions are a successful no-op. No temporary capacity increase. Reject same-map and same-set moves. Compare resolved addresses, not operand spelling or container contents.

Check [mutation permissions](model.md#local-schemas) even for unreachable branches and no-ops. Require the operation on each exact target (`move` on both ends). Descending requires `set` on each ancestor and, on collection ancestors, permission for the operation too. This prevents editing an element of a transfer-only collection. A replacement (including legacy `assign`), insertion, removal or transfer must not replace, create, discard or relocate a subtree containing a field without `set`. This check follows the declared types, even through empty or nullable containers. A `mutations:["move"]` endpoint may exchange items only with another such endpoint, not via an unrestricted staging field. Read permissions are unchanged. These are write constraints, not confidentiality controls.

## Order, conflicts and failure

Run ordinary `assign` maps first, then `mutate` in array order, then raises, stops, spawns and sends. Siblings in one assignment map still read the same pre-map context. Each operation reads the result of previous operations. Resolve **all** its addresses and arguments once against the same immutable pre-operation context, including the destination of a move. Stage both updates together. Validate after each operation, not after the whole list. Never expose intermediate values to guards, workers or callers. Existing exit, action, entry, invocation, trace and intent ordering and settlement charges do not change. An accepted no-op still takes the transition and advances the revision normally.

Apply the [parallel ambiguity check](extended.md#selection-and-reaction) to every touched root, including both ends of a move and ordinary assignments. Reject potentially concurrent writers to the same root at compile time (`shape`), even for different subpaths or apparently disjoint guards. Sequential writes within an action remain legal.

Share one [selector allowance](cedar.md#limits-and-failure) of 16,384 units across a `mutate` list. Charge one per operation, path step and explicit address slot, plus all operand plans, counting repeated uses. Reserve each collection endpoint's cardinality for insert/remove/move, including both ends of a reorder (declared maximum at compile time, actual size before traversal at runtime). Bounded schema validation is separate. Reject statically excessive costs. Report invalid structure, types, permissions and references at their authored JSON Pointers. Dynamic faults, including Missing, bad bounds, collisions and selector errors, fail the decision with `type`: keep the attempted trace, original snapshot and projection, and no intents. No new checkpoint fields, alternate execution mode or service calls. Preserve omitted `mutate` in older compiled graphs; retain closed plans only on the relevant compiled actions. Fingerprint the authored machine as usual.
