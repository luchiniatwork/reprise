# Cedar in the Lean kernel

[Named selectors](../../../specs/cedar.md) run synchronously inside the normal compiler and interpreter. [MedalReview](../../../examples/medals.machine.json) uses all five collection operators. This is not a service, authorization policy, JS callback or second checkpoint format.

## Build and try it

From the repository root in the [pinned shell](../README.md#build-and-check):

```sh
bun formal/lean/cedar/prepare.mjs
(cd formal/lean && lake build --wfail && lake build reprise --wfail)
bun - <<'JS'
import { withReprise } from './formal/lean/client.mjs';
import machine from './examples/medals.machine.json';
await withReprise(async kernel => {
  const result = await kernel.compile(machine);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const initial = await kernel.initialize(result.definition, {});
  const next = await kernel.step(result.definition, initial.snapshot, {
    kind: 'event', event: { type: 'COUNT', minimum: 2 },
  });
  console.log(next.outcome, next.projection.view.total); // accepted 16
});
JS
```

The chart selects `[3, 2, 3]`, doubles those awards, then sums them. A minimum of 9 denies the command. The Bun client only transports JSON. A Lean caller uses `Reprise.Compiler.compile`, `Reprise.Core.initialize` and `Reprise.Core.step` directly.

## Author expressions

The kernel consumes Cedar's [JSON expression syntax](https://docs.cedarpolicy.com/policies/syntax-json.html) (EST). For example, to obtain `body` for a fold from a readable expression:

```sh
(cd formal/lean/cedar && bun install --frozen-lockfile --ignore-scripts)
bun formal/lean/cedar/author.mjs 'context.acc + context.item'
bun formal/lean/tests/cedar.mjs
bun formal/lean/tests/selectors.mjs
```

[author.mjs](author.mjs) uses the official Rust/Wasm parser in `@cedar-policy/cedar-wasm` to extract one condition expression. It does not use a policy decision to stand in for a value. The package is scoped to this directory and needed only for text authoring and parser-backed tests. Ship JSON, not a callable or a Wasm module. Raw EST remains valid for named bodies. Use the machine tool below to retain source provenance. The compiler validates every use with `Cedar.Validation.typeOf`. The runtime calls `Cedar.Spec.evaluate` on the bounded immutable inputs. Cedar records, sets, checked arithmetic, optional attributes, comparisons, conditionals, patterns and the model's built-in extension functions are usable inside expressions. Selectors have no application entities, network, time or mutable function registry. The result must fit the declared Reprise type. See [the adapter](../Reprise/Selectors/Cedar.lean), [pipeline compiler](../Reprise/Compiler/Selectors.lean) and [execution loop](../Reprise/Selectors/Run.lean).

## Author a machine

After the [native build](#build-and-try-it) and frozen authoring install, try [Awards](../../../examples/awards.cedar.json). It is an authoring input, not a machine to send directly to a kernel. From the repository root:

```sh
mkdir -p build
bun formal/lean/cedar/machine.mjs examples/awards.cedar.json > build/awards.machine.json
bun formal/lean/cedar/machine.mjs --check examples/awards.cedar.json build/awards.machine.json
bun formal/lean/tests/authoring.mjs
```

For a machine with workers, append its bindings JSON path to both authoring commands. Use the same bindings when compiling the result. The first command emits canonical machine JSON **only after** native compilation succeeds. Check exit status before publishing. The second regenerates the entire machine, rejects drift and prints the native fingerprint. For Awards this is `sha256:c694514a444dc77429f4162f1e296a7688b97cb4e9141e20f64217abc452b264`. Neither generated files nor parser dependencies belong in source control.

To skip files, inside `withReprise` call `await author(kernel, source, bindings)` from [machine.mjs](machine.mjs). Success returns `{ok:true,machine,definition}`: use `machine` for journal creation and `definition` for initialize/step. On failure inspect `diagnostics`, never retry on another engine. The authoring tool accepts parsed data, not callbacks. Its CLI additionally checks duplicate keys and integer tokens before lowering. A parser trap (for example pathological nesting) invalidates that authoring process; restart with corrected input.

Awards uses `{"cedar":"context.item >= context.min"}` as a filter body, then a left fold. A direct Bool guard captures the resulting points. The `set` computes the new total; the next `insert` reads that updated value. With input `{}`, send `COUNT` with `minimum:2`, then `minimum:3`: history is `[16,28]`. A minimum of 9 denies the event. If a later insert exceeds its schema, the whole turn rolls back. For direct expressions place `bind` beside `cedar`; for selectors place it beside `body`. See [positions and limits](../../../specs/cedar.md#direct-expressions-and-text-authoring) and [legacy migration](../../../docs/typescript-engine.md#legacy-expression-migration).

**Trust and replay.** The pinned Rust/Wasm parser is used only for authoring. It parses a single condition inside a fixed policy wrapper, never an authorization decision. The wrapper ends line comments before its closing delimiter and rejects extra conditions. The authoring tool retains exact source, parser identity and EST in the private machine. These bytes participate in its fingerprint. Check regenerated output against reviewed source; the native compiler checks the parser identifier, EST, scopes and types but cannot attest that the text produced that EST. A fingerprint or archive seal is not a signature. Keep the reviewed machine and bindings, not just a compiled graph. Archive import recompiles that JSON, compares the **entire** definition and verifies evidence. It does not parse text, install dependencies or execute JS. The [authoring tests](../tests/authoring.mjs) pin complete historical archive digests, compare direct calls with hand-authored EST, and reject tampered archives. The [adapter bound](../Reprise/Proofs/Selectors.lean) proves that successful `runBody` results are scalar and within Reprise limits. It does not prove the parser, EST translation or equivalence of arbitrary expressions.

## Typed reads and nested calls

[Quote](../../../examples/quote.machine.json) stores a map of baskets. Initialize with `{"fee":2}`. Send `{"type":"QUOTE","customer":"Ada"}`. The first guard checks the customer key. A map over baskets keeps each customer key. Its `each.subtotal` selects the current order, then folds its SKU vector. Inside that fold `$local.item` means a SKU, not the basket. The `price` selector follows the SKU's pinned catalog reference. Both occurrences of tea count. The next assignment reads the freshly written totals: Ada owes 13 and Ben owes 7. Unknown customers are denied without computing totals.

Use `read` paths for exact fields, dynamic map keys and vector indices. Presence is structural: `exists` on a present null returns true. In Cedar alone, null instead becomes an absent optional attribute. Use `bind` for stage captures and `each` for item-dependent captures. Read complex fields with a named selector: Cedar record attributes expose only immediate scalar members. Use [the operator table](../../../specs/cedar.md#typed-reads) for the precise conversion, ordering and failure rules.

### Lean integration

- [Compiler](../Reprise/Compiler/Selectors.lean): `Compiler.Selector.source scopes {} credit ref pointer` returns a `Plan` with `result.field`, `stages` and worst-case `cost`. A direct reference has no stages. Keep the use site's schemas and local `Model`; do not combine event or worker scopes. Use `Selector.compile` for a whole named or direct selector and `Selector.compatible` for derived result types. Use `usedNames maxStages` on plan arrays and `operandNames` on compiled arguments when registering new use sites in `checkUses`.
- [Typed paths](../Reprise/Compiler/Paths.lean): `Selector.compilePath scopes rootField segments pointer credit` returns closed `steps`, a `fields` array starting with the root, `target` and `cost`. Each field retains its mutation policies. `pathOperands steps` extracts dynamic and literal operands. For a separate parameter use `Selector.operand` or `Selector.keyOperand` with `Selector.source scopes` and empty locals. Count each cost against remaining credit. Reading an address grants **no** write rights.
- [Runtime](../Reprise/Selectors/Reads.lean): construct `Selectors.Env` from `Core.actorScopes` and that actor's `definition.model`, with empty locals. Use `Selectors.position (Selectors.evaluate Selectors.maxStages) env step` for a typed address (`.field` carries a validated wire key, `.index` a signed integer). Use `Position.lookup` for existing data. Check insertion bounds separately. `Selectors.argument` evaluates compiled operands. Thread one `Eval` credit through all endpoints against the same pre-operation data. A successful read returns `some (some json, remaining)` or `some (none, remaining)` for Missing. Outer `none` is Error. Never reset credit inside traversal.
- [Executable path and budget test](../tests/Selectors.lean) and [order and credit proofs](../Reprise/Proofs/Selectors.lean) cover typed addresses, nested charging and the stable filter mask. These are not proofs of arbitrary authored predicates.

## Dependency and proof boundary

Before the first Lake build, [prepare.mjs](prepare.mjs) fetches fixed source archives for [Cedar](https://github.com/cedar-policy/cedar-spec/tree/031ba9512ee863f709a3497b19133da7186c64ab/cedar-lean) and [Batteries](https://github.com/leanprover-community/batteries/tree/18769424d1fbdc9c879be31a1c59d2f3aa5622b1), checks SHA-256, and stages the transitive Lean source files and notices under ignored `cedar/vendor/`. The only source patch imports `Batteries.Tactic.Init` for three upstream uses of `by_contra` on Lean 4.37.1. No upstream build scripts or precompiled objects are used. Subsequent preparation checks the local manifest; the prepared project builds offline. The native test and host build scripts run preparation automatically. Treat the checkout and local build tree as trusted; a local manifest is not authentication.

The full Lean suite checks the ordinary kernel proofs, the legacy portable corpus, and separate [selector cases](../tests/cedar.mjs), including a modified in-memory version of Castle Field v2. [Castle Field v3](../../../examples/toy-battle/README.md#native-v3) is a complete, separately authored example with [native tests](../tests/castle.mjs) and [transfer proofs](../tests/Castle.lean). The TypeScript reference engine deliberately does not run new charts. These checks do **not** prove the EST adapter or arbitrary domain rules correct. Changes to trusted sources invalidate separately reviewed custom proof pins. Do not update those pins without an independent review.
