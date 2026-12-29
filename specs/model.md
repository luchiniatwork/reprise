# Structured context and immutable catalogs

This is a Lean-only extension of [statechart/1](core.md#source-language). No change to `reprise-core/1`, the scalar payload boundary, or the existing private `integers` type. See the [inventory example](../examples/inventory.machine.json). The TypeScript engine must reject this syntax, not approximate it.

## Local schemas

`schemas` and `catalogs` are optional machine objects, each with at most 64 entries keyed by [names](core.md#source-language). Each child has its own namespace. Validate even unused declarations. A type use is a string: `integer`, `boolean`, `id`, `string`, `integers` or `@Name` referring to a schema. A single trailing `?` permits null except on `integers`. This does not make fields optional: records are exact and every field must be present. Missing map keys and indexes are **absent**, not null; a present null is data. No implicit conversions or implicit defaults.

Each schema is one of the following closed objects. Only the indicated members are allowed. All members except those marked optional are required.

| `type` | Other members | Value |
| --- | --- | --- |
| `record` | `fields`: field name → field declaration | JSON object, at most 256 fields with potentially different types |
| `map` | `keys`, `values`: type uses; `maxItems` | JSON object with typed keys and homogeneous values |
| `vector` | `items`: type use; `maxItems`; optional `unique`: boolean (default false) | JSON array in authored order |
| `set` | `items`: type use; `maxItems` | JSON array of distinct elements in canonical order |
| `integer` | optional inclusive safe `min`, `max` and optional `catalog` name | Safe integer in the specified range |
| `string`, `id` | optional `maxBytes` and optional `catalog` name | Unicode scalar string; nonempty for `id` |
| `boolean` | none | Boolean |

`maxItems` is an integer in 1–256; zero elements are always allowed. `maxBytes` is in 1–1,024 (default 1,024), measured in UTF-8. A map key must have a non-nullable `id`, `string` or `integer` type, including named constraints. Integer keys use their exact decimal spelling (`0`, not `-0`, `00`, `+0` or `0.0`). Exclude `__proto__`, `prototype` and `constructor` as keys. As elsewhere the input is **parsed** JSON: producers must reject duplicate object members before creating the tree. Distinct spellings cannot alias an integer key. Order map keys by ascending UTF-16 code units of their wire strings, even for integer keys.

A `contextSchema` or record field declaration is a type use or `{ "type": "@Rack", "mutations": ["move"] }` with any type use in `type`. The wrapper always requires a distinct list of allowed mutation kinds. Omission of the wrapper allows all applicable kinds: `set` on any field; also `insert`, `remove`, `move` on maps, vectors and sets. Reject inapplicable or unknown kinds. An empty list freezes the field. The restrictions also protect descendants: do not replace an ancestor to bypass a restricted field. Whole-field `assign` requires `set` on the field and every nested record field, even through a collection, independent of the current data. [Typed mutations](mutations.md) apply these permissions to nested paths and both ends of a transfer.

Use at most 16 levels along any type path (count each container and leaf once; names and field wrappers add no level). Reject unknown references, cycles, inverted ranges, extra members and bad declarations at their JSON Pointers. A structured machine has at most 64 root context fields. Each new private field or catalog value has at most 4,096 JSON value nodes (count containers and scalar values, not keys) and 65,536 bytes in [canonical JSON](core.md#compilation). Limit nested strings and map keys to 1,024 UTF-8 bytes. The limits on new types do not apply to existing bare scalar or `integers` context fields.

## Values and assignments

Normalize integers, recursively normalize members, and sort sets by ascending UTF-16 code units of each element's canonical JSON. Reject duplicates **after** normalization in sets and `unique` vectors, at the repeated index. Never reorder a vector or silently remove a duplicate. For one declared type, equality is equality of normalized data: object member order is irrelevant, array order matters after set normalization. Never infer set vs vector or map vs record from an empty value. `eq` between structured references requires the same type use (ignoring nullability); comparing to null is allowed.

Initial context is data. In `assign`, use `{ "literal": value }` to replace a new private field with data (no interpretation of `$`, selector names or operator keys inside it), or copy a `$context.field` with the same type use. Named scalar destinations also accept ordinary scalar expressions of a compatible base type. Compatible [Cedar selectors](cedar.md) can supply scalar or structured destinations. Check literals at compile time and actual values at each write, including range, cardinality, uniqueness, nullability and catalog membership. A failed write yields `failed/type` with normal atomic rollback. Do not pass new private declarations through legacy public, index, worker, child, event or input schemas. In particular an integer array declared as a set is not an `integers` expression.

## Immutable reference data

Each catalog is exactly `{ "schema": "@Tiles", "value": {...} }` where the non-nullable named type is a map. Its values can themselves be records, collections, nullable values or references. A scalar schema's `catalog` names the target map. Require matching key base types and an existing key for every non-null reference (including key and element uses). Reject dependency cycles, including indirect catalog cycles through schemas. A reference is the scalar key, never a copy of its target. Lookups are pure, local to the definition and distinguish an unknown catalog or wrong key type from a missing key and a present null.

The [fingerprint](core.md#compilation) includes all authored schemas and catalogs **before** normalization; authored array permutations still change it. Keep nonempty `schemas` and `catalogs` in the private compiled definition, with normalized catalog data. Never store them in actors, checkpoints, public contracts, projections, intents or per-turn evidence. Only source and compiled headers retain them for replay. Do not put credentials in machine files. Catalogs are not assignment scopes or public references. As with any compiled artifact, use trusted compiler output: the private step API is not a signature verifier. Archive import recompiles and compares the complete definition. Check checkpoint context against each actor's pinned local schema on resume; reject noncanonical sets rather than repairing history. Forks reuse the immutable definition and have independent context.
